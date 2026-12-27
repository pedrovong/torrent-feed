import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { alternateNames, cleanTitle, parseRelease } from './titleInfo.js';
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

  it('files anime apart, and adult videos under Other', () => {
    expect(mapCategory('Anime / Subbed', 'x')).toBe('Anime');
    expect(mapCategory('XXX / Video', 'x')).toBe('Other');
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
