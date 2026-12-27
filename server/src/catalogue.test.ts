import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { alternateNames, cleanTitle, parseRelease } from './titleInfo.js';
import { Pacer, RateLimited } from './wikimedia.js';
import { mapCategory } from './normalize.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-catalogue-'));
const TITLES = [
  '[Grp] Some Show S01E02 1080p WEB-DL (Aru Bangumi, Multi-Subs)',
  'Some.Show.S01E02.720p.HDTV',
  '[Sub] Aru Bangumi - 03 [1080p]',
  'Some.Show.S01E03.720p.HDTV',
  'An Artist - Some Album (2020) [FLAC]',
];

let app: FastifyInstance;
let db: typeof import('./db.js').db;
let catalogue: typeof import('./catalogue.js');

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('CATALOGUE', '0'); // no background lookups
  const items = TITLES.map((t, i) => `<item><title>${t}</title><link>magnet:?xt=urn:btih:${String(i).repeat(40)}</link></item>`).join('');
  vi.stubGlobal('fetch', async () => new Response(`<rss><channel>${items}</channel></rss>`));
  ({ db } = await import('./db.js'));
  catalogue = await import('./catalogue.js');
  const { pollSource } = await import('./ingest.js');
  const { registerRoutes } = await import('./routes.js');
  app = Fastify();
  registerRoutes(app);
  db.prepare(`INSERT INTO sources (name, url) VALUES ('Feed', 'http://feeds.test/a')`).run();
  await pollSource(1);
});

afterAll(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const list = async () => (await app.inject('/items?state=new,sent')).json().items as any[];
const byTitle = async (start: string) => (await list()).find((i) => i.title.startsWith(start));

describe('names', () => {
  it.each([
    ['An Artist - Some Album (2020) [FLAC 24-96]', 'An Artist - Some Album (2020)'],
    ['Some.Program.v2.1080p.WEB-DL', 'Some Program v2'],
    ['D&ograve;n - Song', 'Dòn - Song'],
    ['[2026] Something', 'Something'],
    ['[Only A Tag]', '[Only A Tag]'],
  ])('cleans %s', (raw, want) => expect(cleanTitle(raw)).toBe(want));

  it('reads batches and seasons given in words', () => {
    expect(parseRelease('Show S01E01-E07 1080p', 'TV')).toMatchObject({ season: 1, episode: 1, episode_end: 7 });
    expect(parseRelease('[G] Show (01-24) (1080p) [Batch]', 'Anime')).toMatchObject({ season: null, episode: 1, episode_end: 24 });
    expect(parseRelease('[G] Show S02 / Other - 25 [1080P]', 'Anime')).toMatchObject({ season: 2, episode: 25 });
    expect(parseRelease('[G] Show 2nd Season - 05 [1080p]', 'Anime')).toMatchObject({ name: 'Show', season: 2, episode: 5 });
    expect(parseRelease('Show S01E02 1080p', 'TV')).toMatchObject({ episode: 2, episode_end: null });
  });

  it('finds the other names of a show', () => {
    expect(alternateNames(TITLES[0])).toEqual(['Aru Bangumi']);
    expect(alternateNames('Show S01E01 (1080p) [Batch] [HEVC 10bit]')).toEqual([]);
  });

  it('files anime apart, and adult videos under NSFW', () => {
    expect(mapCategory('Anime / Subbed', 'x')).toBe('Anime');
    expect(mapCategory('XXX / Video', 'x')).toBe('NSFW');
  });
});

describe('lookups', () => {
  const show = { id: 7, name: 'Some Show', premiered: '2020-01-01', rating: { average: 8.1 }, genres: ['Drama'], image: { original: 'https://img.example/p.jpg' } };
  const get = async (url: string) => {
    if (url.includes('/search/')) return [{ show }];
    if (url.endsWith('/akas')) return [{ name: 'Aru Bangumi' }];
    return { ...show, _embedded: { images: [{ type: 'background', main: true, resolutions: { original: { url: 'https://img.example/b.jpg' } } }], cast: [{ person: { name: 'A' } }, { person: { name: 'A' } }] } };
  };
  const tv = (query: string, alternates: string[] = []) => catalogue.lookupEntry({ kind: 'tv', query, query_year: null, alternates }, get);

  it('accepts a listed alias but not a near miss', async () => {
    expect(await tv('Aru Bangumi')).toMatchObject({ ref: 'tvmaze:7', name: 'Some Show', rating: 8.1, cast: ['A'], poster_url: 'https://img.example/p.jpg', backdrop_url: 'https://img.example/b.jpg' });
    expect(await tv('Some Shows')).toBeNull();
    expect(await tv('Unknown', ['Aru Bangumi'])).toMatchObject({ ref: 'tvmaze:7' });
  });

  it('takes the film from the right year, with its plot', async () => {
    const pages = [
      { index: 1, pageid: 1, title: 'Twin (1980 film)', description: '1980 film', extract: 'Old one.' },
      { index: 2, pageid: 2, title: 'Twin (2020 film)', description: '2020 film by X', extract: 'New one.', thumbnail: { source: 'https://img.example/t.jpg' } },
    ];
    const film = (query_year: number) => catalogue.lookupEntry({ kind: 'movie', query: 'Twin', query_year, alternates: [] }, async () => ({ metas: [], batchcomplete: true, query: { pages } }));
    expect(await film(2020)).toMatchObject({ ref: 'wikipedia:2', name: 'Twin', summary: '<p>New one.</p>', poster_url: 'https://img.example/t.jpg' });
    expect(await film(1999)).toBeNull();
    const reply = (json: object) => catalogue.lookupEntry({ kind: 'movie', query: 'Twin', query_year: 2020, alternates: [] }, async () => ({ metas: [], ...json }));
    expect(await reply({ batchcomplete: true })).toBeNull();
    await expect(reply({ error: { code: 'ratelimited' } })).rejects.toThrow('ratelimited');
    await expect(reply({ continue: { excontinue: 1 }, query: { pages: [{ index: 1, title: 'Twin (2020 film)' }] } })).rejects.toThrow('excontinue');
  });

  it('asks Cinemeta for films first, then Wikipedia', async () => {
    const metas = [
      { id: 'tt1', name: 'Twin', releaseInfo: '2019' },
      { id: 'tt2', name: 'Twin', releaseInfo: '2020' },
      { id: 'tt3', name: 'Twins', releaseInfo: '2020' },
      { id: 'tt5', name: 'Saga: The Lost Twin', releaseInfo: '2020' },
      { id: 'tt4', name: 'The Late Adventures of Jo Doe', releaseInfo: '2020' },
    ];
    const meta = { name: 'Old name', imdbRating: '7.4', genres: ['Sci-Fi'], cast: ['A'], description: 'A <b> plot' };
    const pages = [{ index: 1, pageid: 9, title: 'The Late Adventures of Jo Doe', description: '2020 film', extract: 'Plot.' }];
    const film = (query: string, query_year: number, cinemeta: () => object = () => ({ metas })) =>
      catalogue.lookupEntry({ kind: 'movie', query, query_year, alternates: [] }, async (url) => (url.includes('wikipedia') ? { batchcomplete: true, query: { pages } } : url.includes('/meta/') ? { meta } : cinemeta()));
    const down = () => {
      throw new Error('down');
    };
    expect(await film('Twin', 2020)).toMatchObject({ ref: 'imdb:tt2', name: 'Twin', rating: 7.4, genres: ['Science-Fiction'], cast: ['A'], summary: '<p>A &lt;b&gt; plot</p>' });
    expect(await film('Twin', 1999)).toBeNull();
    expect(await film('The Lost Twin', 2020)).toMatchObject({ ref: 'imdb:tt5' });
    // A working title is found on Wikipedia, and tied to the film's other releases.
    expect(await film('Untitled Jo Doe Movie', 2020)).toMatchObject({ ref: 'imdb:tt4' });
    expect(await film('Untitled Jo Doe Movie', 2020, down)).toMatchObject({ ref: 'wikipedia:9' });
    await expect(film('Twin', 2020, down)).rejects.toThrow('down');
  });

  it('picks the main colour of a poster, and none for a grey one', async () => {
    const png = (background: any) => sharp({ create: { width: 60, height: 90, channels: 3, background } }).png().toBuffer();
    expect(await catalogue.mainColor(await png({ r: 200, g: 40, b: 40 }))).toBe('0 80');
    expect(await catalogue.mainColor(await png({ r: 90, g: 90, b: 90 }))).toBeNull();
  });
});

describe('items', () => {
  it('groups versions of one episode, and spellings the catalogue ties together', async () => {
    const [a, b, c, d, album] = await Promise.all(TITLES.map((t) => byTitle(t)));
    expect(a).toMatchObject({ name: 'Some Show', season: 1, episode: '2' });
    expect(a.group).toBe(b.group);
    expect(d.group).not.toBe(a.group);
    expect(album).toMatchObject({ name: 'An Artist - Some Album (2020)', group: null, poster: null });

    expect(c.group).not.toBe(a.group);
    db.prepare(`UPDATE titles SET ref = 'tvmaze:7', status = 'ok', name = 'Some Show', poster = 1, color = '10 50'`).run();
    const detail = (await app.inject(`/items/${a.id}`)).json();
    expect(detail.releases.map((r: any) => r.id)).toEqual([a.id, b.id]);
    expect(detail.poster).toMatch(/^\/api\/art\/\d+\/poster$/);
    expect((await byTitle(TITLES[2])).group.startsWith('tvmaze:7')).toBe(true);
  });

  it('hides every unsent version together, and restores them', async () => {
    const [a, b] = await Promise.all(TITLES.map((t) => byTitle(t)));
    const hide = (id: number, payload?: object) => app.inject({ method: 'POST', url: `/items/${id}/hide`, payload });
    expect((await hide(a.id, { group: true })).json().ids.sort()).toEqual([a.id, b.id]);
    expect((await list()).map((i) => i.id)).not.toContain(b.id);
    for (const id of [a.id, b.id]) await app.inject({ method: 'POST', url: `/items/${id}/restore` });

    db.prepare(`UPDATE items SET state = 'sent' WHERE id = ?`).run(b.id);
    expect((await hide(a.id, { group: true })).json().ids).toEqual([a.id]);
    expect((await byTitle(TITLES[1])).state).toBe('sent');
    await app.inject({ method: 'POST', url: `/items/${a.id}/restore` });
    db.prepare(`UPDATE items SET state = 'new' WHERE id = ?`).run(b.id);
    expect((await hide(a.id)).json().ids).toEqual([a.id]);
  });

  it('gives away no artwork colour for NSFW items', async () => {
    await app.inject({ method: 'PATCH', url: '/sources/1', payload: { nsfw: true } });
    expect(await byTitle(TITLES[1])).toMatchObject({ nsfw: true, color: null, art_pending: false });
  });

  it('forgets titles that no item uses', async () => {
    db.prepare('DELETE FROM items').run();
    catalogue.pruneTitles();
    expect(db.prepare('SELECT COUNT(*) AS n FROM titles').get()).toEqual({ n: 0 });
  });
});

describe('staying within Wikipedia\'s limit', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it('makes at most 10 requests in any minute', async () => {
    const pacer = new Pacer();
    const times: number[] = [];
    for (let i = 0; i < 40; i++) void pacer.turn(i % 5 === 0).then(() => times.push(Date.now()));
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(times).toHaveLength(40);
    for (const t of times) expect(times.filter((u) => u >= t && u < t + 60_000).length).toBeLessThanOrEqual(10);
  });

  it('lets an opened item go first, and waits out a refusal', async () => {
    const pacer = new Pacer();
    const done: string[] = [];
    for (let i = 0; i < 5; i++) void pacer.turn().then(() => done.push('background'));
    await vi.advanceTimersByTimeAsync(0);
    void pacer.turn(true).then(() => done.push('opened'));
    await vi.advanceTimersByTimeAsync(0);
    expect(done).toEqual(['background', 'background', 'opened']);

    pacer.block(60);
    await expect(pacer.turn(true)).rejects.toThrow(RateLimited);
    await vi.advanceTimersByTimeAsync(59_000);
    expect(done).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(done).toHaveLength(6);
  });
});
