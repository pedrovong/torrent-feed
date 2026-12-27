import { describe, expect, it } from 'vitest';
import { hashFromMagnet, mapCategory, parseSize, parseTags } from './normalize.js';
import { parseKnaben } from './sources/knaben.js';
import { parseRss } from './sources/rss.js';
import { htmlToParagraphs, parseDetailPage, saysMoreThanTitle } from './detailParser.js';
import { lookupTitle, parseRelease } from './titleInfo.js';
import { fetchPirateBay, pirateBayId, pirateBayTextToHtml } from './pirateBay.js';
import { filesFromTorrent } from './torrentFile.js';
import { hostMatches, isPrivateIp, safeFetch } from './safeFetch.js';
import { createGuessLimiter } from './guessLimit.js';
import { detailHeaderSites } from './sources/index.js';

describe('normalize', () => {
  it('parses quality tags and resolution', () => {
    const r = parseTags('Show.S01E01.2160p.WEB-DL.DDP5.1.HDR.x265-GRP');
    expect(r.resolution).toBe(2160);
    expect(r.tags).toEqual(expect.arrayContaining(['2160p', 'x265', 'HDR', 'WEB-DL']));
  });
  it('maps categories', () => {
    expect(mapCategory('TV / HD', 'x')).toBe('TV');
    expect(mapCategory('Movies / UHD', 'x')).toBe('Movies');
    expect(mapCategory('Audio / Lossless', 'x')).toBe('Music');
    expect(mapCategory('PC / Linux', 'x')).toBe('Linux');
  });
  it('extracts hex and base32 hashes from magnets', () => {
    expect(hashFromMagnet('magnet:?xt=urn:btih:CAC5D7AE139B8E6DA94C6B0F7D78754A5DC096FA&dn=x')).toBe('cac5d7ae139b8e6da94c6b0f7d78754a5dc096fa');
    expect(hashFromMagnet('magnet:?xt=urn:btih:VBXRJQF4N7WNS6DRQN2I5ALKHHQ2KBQZ')).toHaveLength(40);
  });
  it('parses sizes', () => {
    expect(parseSize('4.5 GB')).toBe(Math.round(4.5 * 1024 ** 3));
  });
});

describe('sources', () => {
  it('parses Knaben JSON, using live seeders when higher', () => {
    const items = parseKnaben({
      hits: [{ title: 'A S01E01 1080p', bytes: 100, category: 'TV / HD', date: '2026-10-03T04:55:00+00:00', hash: 'ABCD'.repeat(10), seeders: 0, liveSeeders: 58, peers: 0, livePeers: 70, magnetUrl: 'magnet:?xt=urn:btih:x', tracker: '1337x', details: 'https://example.com/d' }],
    });
    expect(items[0]).toMatchObject({ info_hash: 'abcd'.repeat(10), seeders: 58, leechers: 12, category: 'TV', origin: '1337x', details_url: 'https://example.com/d' });
  });
  it('rejects unexpected Knaben payloads', () => {
    expect(() => parseKnaben({ nope: 1 })).toThrow();
  });
  it('parses RSS with torznab attrs', () => {
    const xml = `<?xml version="1.0"?><rss xmlns:torznab="http://torznab.com/schemas/2015/feed"><channel><item>
      <title>Ubuntu 24.04 ISO</title><link>https://t.example/1</link><pubDate>Fri, 02 Oct 2026 10:00:00 GMT</pubDate>
      <enclosure url="https://t.example/1.torrent" length="123" type="application/x-bittorrent"/>
      <torznab:attr name="infohash" value="AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"/><torznab:attr name="seeders" value="9"/><torznab:attr name="peers" value="12"/>
    </item></channel></rss>`;
    const [it] = parseRss(xml);
    expect(it).toMatchObject({ info_hash: 'a'.repeat(40), seeders: 9, leechers: 3, size_bytes: 123, torrent_url: 'https://t.example/1.torrent' });
  });
});

describe('details', () => {
  it('extracts description, images and files from a detail page', () => {
    const html = `<html><body><div id="description"><p>Hello <b>world</b></p><img src="/p/poster.jpg"><script>x()</script><p>Second</p></div>
      <div id="files"><ul><li>a/b.mkv (1.5 GB)</li><li>c.nfo (2 KB)</li></ul></div></body></html>`;
    const d = parseDetailPage(html, 'https://site.example/t/1');
    expect(d.image_urls).toEqual(['https://site.example/p/poster.jpg']);
    expect(htmlToParagraphs(d.description_html)).toEqual(['Hello world', 'Second']);
    expect(d.files).toHaveLength(2);
    expect(d.files[0]).toMatchObject({ path: 'a/b.mkv' });
  });
  it('strips script and event handlers', () => {
    const d = parseDetailPage('<div id="description"><p onclick="x()">hi</p><script>bad()</script></div>', 'https://a.example/');
    expect(d.description_html).not.toMatch(/script|onclick/);
  });
});

describe('real page layouts', () => {
  it('reads Nyaa markdown descriptions and nested file lists', () => {
    const d = parseDetailPage(
      `<meta property="og:image" content="/static/img/avatar/default.png"><div markdown-text id="torrent-description">**Specs:** 1080p&#10;&#10;![shot](https://img.example/a.png)&#10;&#10;<script>x</script></div>
       <div class="torrent-file-list"><ul><li><a class="folder">Extras</a><ul><li><i></i>a.mkv <span class="file-size">(1.6 GiB)</span></li><li>b.txt <span>(12 Bytes)</span></li></ul></li></ul></div>`,
      'https://nyaa.example/view/1',
    );
    expect(d.image_urls).toEqual(['https://img.example/a.png']);
    expect(htmlToParagraphs(d.description_html)).toEqual(['Specs: 1080p']);
    expect(d.files).toEqual([{ path: 'Extras/a.mkv', size_bytes: Math.round(1.6 * 1024 ** 3) }, { path: 'Extras/b.txt', size_bytes: 12 }]);
  });
  it('treats "No description." as empty', () => {
    expect(parseDetailPage('<meta property="og:description" content="Site blurb"><div markdown-text id="torrent-description">#### No description.</div>', 'https://a.example/').description_html).toBeFalsy();
  });
  it('reads the Tokyo Toshokan comment and skips N/A', () => {
    const page = (c: string) => `<div class="details"><ul><li class="detailsleft">Website:</li><li class="detailsright">N/A</li><li class="detailsleft">Comment:</li><li class="detailsright">${c}</li></ul></div>`;
    expect(htmlToParagraphs(parseDetailPage(page('Batch 1-12'), 'https://t.example/').description_html)).toEqual(['Batch 1-12']);
    expect(parseDetailPage(page('N/A'), 'https://t.example/').description_html).toBeNull();
  });
  it('uses the guid as the page when an RSS link is the .torrent', () => {
    const [it] = parseRss('<rss><channel><item><title>A</title><link>https://n.example/download/1.torrent</link><guid>https://n.example/view/1</guid></item></channel></rss>');
    expect(it).toMatchObject({ torrent_url: 'https://n.example/download/1.torrent', details_url: 'https://n.example/view/1' });
  });
});

describe('pirate bay', () => {
  const hash = 'ab'.repeat(20);
  const missing = { id: 0, name: 'Torrent does not exsist.', descr: 'Torrent does not exsist.', info_hash: '0'.repeat(40) };
  const get = (t: unknown, f: unknown) => async (url: string) => (url.includes('/t.php') ? t : f);
  it('recognises only Pirate Bay item pages', () => {
    expect(pirateBayId('https://knaben.xyz/thepiratebay/description.php?id=85466836')).toBe('85466836');
    expect(pirateBayId('https://thepiratebay.org/description.php?id=1')).toBe('1');
    for (const u of [null, 'https://knaben.xyz/other/description.php?id=1', 'https://notknaben.xyz/thepiratebay/description.php?id=1', 'https://knaben.xyz/thepiratebay/description.php?id=1%26x'])
      expect(pirateBayId(u)).toBeNull();
  });
  it('reads the description, image links and files', async () => {
    const d = await fetchPirateBay('5', hash, get({ id: 5, info_hash: hash.toUpperCase(), descr: 'Title\r\n\r\nAbout <b> & more\r\n[img]https://img.example/a.jpg[/img]' }, [{ name: ['a.iso'], size: [7] }, { name: { 0: 'b.txt' }, size: { 0: 2 } }]));
    expect(d.error).toBeNull();
    expect(htmlToParagraphs(d.description_html)).toEqual(['Title', 'About <b> & more\nhttps://img.example/a.jpg']);
    expect(d.image_urls).toEqual(['https://img.example/a.jpg']);
    expect(d.files).toEqual([{ path: 'a.iso', size_bytes: 7 }, { path: 'b.txt', size_bytes: 2 }]);
  });
  it('keeps the file list when the torrent is not listed yet', async () => {
    const d = await fetchPirateBay('5', hash, get(missing, [{ name: ['a.iso'], size: [7] }]));
    expect(d.description_html).toBeNull();
    expect(d.files).toHaveLength(1);
    expect(d.error?.message).toMatch(/yet/);
  });
  it('ignores another torrent and an empty file list', async () => {
    const other = await fetchPirateBay('5', hash, get({ id: 5, info_hash: 'cd'.repeat(20), descr: 'x' }, [{ name: ['a'], size: [1] }]));
    expect(other).toMatchObject({ description_html: null, files: [] });
    expect((await fetchPirateBay('5', hash, get(missing, [{ name: { 0: 'Filelist not found' }, size: { 0: 0 } }]))).files).toEqual([]);
  });
  it('does not let a description inject markup', () => {
    expect(pirateBayTextToHtml('<script>x</script> https://a.example/"onclick=1')).not.toMatch(/<script|onclick="/);
  });
});

describe('filler descriptions', () => {
  it('ignores an uploader line plus the repeated title', () => {
    expect(saysMoreThanTitle('Uploader: Anonymous<br>Toto - Toto IV (1982) [FLAC 24-44]', 'Toto - Toto IV (1982) [FLAC 24-44]')).toBe(false);
    expect(saysMoreThanTitle('Uploader: Anonymous<br>Remastered from the original tapes', 'Toto - Toto IV')).toBe(true);
    expect(saysMoreThanTitle(null, 'Toto')).toBe(false);
  });
});

describe('torrent files', () => {
  it('lists files and rejects junk', () => {
    expect(filesFromTorrent(Buffer.from('d4:infod5:filesld6:lengthi5e4:pathl3:sub5:a.mkveeee4:name1:xee'))).toEqual([{ path: 'sub/a.mkv', size_bytes: 5 }]);
    expect(filesFromTorrent(Buffer.from('d4:infod6:lengthi7e4:name5:b.isoee'))).toEqual([{ path: 'b.iso', size_bytes: 7 }]);
    for (const bad of ['<html>', 'd4:info', 'l'.repeat(100), '999:x']) expect(() => filesFromTorrent(Buffer.from(bad))).toThrow();
  });
});

describe('ssrf guard', () => {
  it.each(['127.0.0.1', '10.1.2.3', '192.168.1.1', '172.20.0.1', '169.254.169.254', '::1', 'fd00::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:10a', '64:ff9b::7f00:1', '2002:7f00:1::', '100.64.0.1', '0.0.0.0', 'junk'])('blocks %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(true);
  });
  it.each(['8.8.8.8', '1.1.1.1', '2606:4700::1111'])('allows %s', (ip) => {
    expect(isPrivateIp(ip)).toBe(false);
  });
});

describe('safe fetch', () => {
  it.each(['http://127.0.0.1:8081/', 'http://[::ffff:127.0.0.1]:8081/', 'http://2130706433:8081/', 'http://localhost:8081/'])('refuses %s', async (url) => {
    await expect(safeFetch(url)).rejects.toThrow('Blocked private address');
  });
  it('knows which sites may get saved headers', () => {
    expect(hostMatches('www.site.example', ['site.example'])).toBe(true);
    expect(hostMatches('evilsite.example', ['site.example'])).toBe(false);
    expect(detailHeaderSites({ url: 'https://rss.site.example/feed', detail_headers_sites: null })).toEqual(['site.example']);
    expect(detailHeaderSites({ url: 'https://api.org/feed', detail_headers_sites: null })).toEqual(['api.org']);
    expect(detailHeaderSites({ url: 'https://a.example/', detail_headers_sites: 'b.example, c.example' })).toEqual(['b.example', 'c.example']);
  });
});

describe('guess limit', () => {
  it('limits each address, then everyone except addresses that signed in before', () => {
    let now = 1000;
    const g = createGuessLimiter(() => now);
    g.succeeded('owner');
    for (let i = 0; i < 10; i++) g.failed('a');
    expect([g.blocked('a'), g.blocked('b')]).toEqual([true, false]);
    for (let i = 0; i < 90; i++) g.failed(`ip${i}`);
    expect([g.blocked('b'), g.blocked('owner')]).toEqual([true, false]);
    now += 60_001;
    expect([g.blocked('a'), g.blocked('b')]).toEqual([false, false]);
  });
});

describe('hostile or unusual feeds', () => {
  it('refuses markup nested deep enough to stall the server', () => {
    const deep = '<div>'.repeat(50_000);
    const started = Date.now();
    expect(() => parseDetailPage(`<div id="description">${deep}`, 'https://a.example/')).toThrow('nested too deeply');
    expect(htmlToParagraphs(deep)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    expect(htmlToParagraphs('<p>line<br>'.repeat(3000)).length).toBe(3000);
  });
  it('reads numeric categories', () => {
    const item = (cats: string) => `<rss><channel><item><title>x</title>${cats}</item></channel></rss>`;
    expect(parseRss(item('<category>5040</category>'))[0].category).toBe('TV');
    expect(parseRss(item('<category>100027</category><category>2040</category>'))[0].category).toBe('Movies');
    expect(parseRss(item('<torznab:attr name="category" value="3010"/><torznab:attr name="category" value="100101"/>'))[0].category).toBe('Music');
    expect(parseRss(item('<category>4000</category>'))[0].category).toBe('Other');
    expect(parseRss(item('<category>2000</category><category>6040</category>'))[0].category).toBe('NSFW');
  });
  it('ignores links that are not magnets or web addresses', () => {
    const [it] = parseKnaben({ hits: [{ title: 'x', magnetUrl: '/etc/passwd', link: 'file:///etc/passwd' }] });
    expect(it).toMatchObject({ magnet: null, torrent_url: null });
  });
});

describe('title lookup', () => {
  it.each([
    ['Some.Show.S02E05.1080p.WEB-DL', 'TV', { kind: 'tv', name: 'Some Show', season: 2, episode: 5 }],
    ['[Grp] Some Show (2019) - 1x07 [720p]', 'Other', { kind: 'tv', name: 'Some Show', year: 2019, season: 1, episode: 7 }],
    ['[Grp] - Some Show - S01E03 [2160p]', 'TV', { kind: 'tv', name: 'Some Show', season: 1, episode: 3 }],
    ['Some Show Season 3 Complete', 'TV', { kind: 'tv', name: 'Some Show', season: 3, episode: null }],
    ['Blade.Runner.2049.2017.2160p.BluRay', 'Movies', { kind: 'movie', name: 'Blade Runner 2049', year: 2017 }],
    ['[Grp] Some Show - 115 [4K HEVC]', 'Other', { kind: 'tv', name: 'Some Show', season: null, episode: 115 }],
    ['Some Film (2024) [1080p]', 'Movies', { kind: 'movie', name: 'Some Film', year: 2024 }],
  ] as const)('parses %s', (title, category, want) => {
    expect(parseRelease(title, category)).toMatchObject(want);
  });
  it('does not guess for uncategorised or undated releases', () => {
    expect(parseRelease('Some Private Video 2024 1080p', 'Other')).toBeNull();
    expect(parseRelease('Some Film 1080p', 'Movies')).toBeNull();
  });
  it('uses the exact show, not a fuzzy neighbour', async () => {
    const get = async (url: string) =>
      url.includes('/search/')
        ? [{ show: { id: 1, name: 'Exact Shows' } }, { show: { id: 2, name: 'Exact Show', summary: '<p>About</p>', image: { original: 'https://img.example/p.jpg' } } }]
        : { name: 'Pilot', summary: '<p>Starts</p>' };
    const info = await lookupTitle('Exact.Show.S01E01.720p', 'TV', get);
    expect(info).toMatchObject({ source: 'TVmaze', image_urls: ['https://img.example/p.jpg'] });
    expect(htmlToParagraphs(info!.description_html)).toEqual(['Pilot', 'Starts', 'About']);
    expect(await lookupTitle('Exact.Sho.S01E01.720p', 'TV', get)).toBeNull();
  });
  it('rejects a same-named film from another year', async () => {
    const get = async () => ({ query: { pages: [
      { index: 1, title: 'Twin (1980 film)', description: '1980 film', extract: 'Old one.' },
      { index: 2, title: 'Twin (2020 film)', description: '2020 film by X', extract: 'New one.', thumbnail: { source: 'https://img.example/t.jpg' } },
    ] } });
    expect(await lookupTitle('Twin 2020 1080p', 'Movies', get)).toMatchObject({ source: 'Wikipedia', description_html: '<p>New one.</p>' });
    expect(await lookupTitle('Twin 1999 1080p', 'Movies', get)).toBeNull();
  });
});
