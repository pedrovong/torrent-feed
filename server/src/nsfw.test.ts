import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-nsfw-'));
const rss = (...hashes: string[]) =>
  `<rss><channel>${hashes.map((h) => `<item><title>Item ${h[0]}</title><link>magnet:?xt=urn:btih:${h}</link></item>`).join('')}</channel></rss>`;
const labelled = (entries: Array<[string, string]>) =>
  `<rss><channel>${entries.map(([h, label]) => `<item><title>Item ${h[0]}</title><category>${label}</category><link>magnet:?xt=urn:btih:${h}</link></item>`).join('')}</channel></rss>`;
let mixed = '';
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

let app: FastifyInstance;
let db: typeof import('./db.js').db;
let pollSource: typeof import('./ingest.js').pollSource;

beforeAll(async () => {
  // A database from before the nsfw column existed, to cover the upgrade path.
  const old = new Database(path.join(dir, 'torrent-feed.db'));
  old.exec(`CREATE TABLE sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, url TEXT NOT NULL, type TEXT NOT NULL DEFAULT 'rss', category_default TEXT,
    enabled INTEGER NOT NULL DEFAULT 1, interval_min INTEGER NOT NULL DEFAULT 15, headers_json TEXT, detail_headers_json TEXT,
    include_regex TEXT, exclude_regex TEXT, last_fetched_at INTEGER, last_attempt_at INTEGER, last_status TEXT, last_error TEXT,
    fail_count INTEGER NOT NULL DEFAULT 0, item_count INTEGER NOT NULL DEFAULT 0);
    INSERT INTO sources (name, url) VALUES ('General', 'http://feeds.test/general'), ('Adult', 'http://feeds.test/adult');`);
  old.close();

  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('CATALOGUE', '0'); // no lookups
  vi.stubGlobal('fetch', async (url: string) => new Response(url.endsWith('/mixed') ? mixed : url.endsWith('/general') ? rss(A, B) : rss(B)));
  ({ db } = await import('./db.js'));
  ({ pollSource } = await import('./ingest.js'));
  const { registerRoutes } = await import('./routes.js');
  app = Fastify();
  registerRoutes(app);
});

afterAll(async () => {
  await app.close();
  db.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const flags = async () => {
  const { items } = (await app.inject('/items?sort=title')).json();
  return Object.fromEntries(items.map((i: any) => [i.title, i.nsfw]));
};
const mark = (id: number, nsfw: boolean) => app.inject({ method: 'PATCH', url: `/sources/${id}`, payload: { nsfw } });

it('flags items from any NSFW source, including ones another source ingested first', async () => {
  const sources = (await app.inject('/sources')).json();
  expect(sources.map((s: any) => s.nsfw)).toEqual([false, false]);

  await pollSource(1);
  await pollSource(2);
  expect(await flags()).toEqual({ 'Item a': false, 'Item b': false });

  expect((await mark(2, true)).json().nsfw).toBe(true);
  expect(await flags()).toEqual({ 'Item a': false, 'Item b': true });
  const b = db.prepare('SELECT id FROM items WHERE info_hash = ?').get(B) as { id: number };
  expect((await app.inject(`/items/${b.id}`)).json().nsfw).toBe(true);

  await mark(2, false);
  await mark(1, true);
  expect(await flags()).toEqual({ 'Item a': true, 'Item b': true });
});

it('saves the flag when a source is created', async () => {
  const res = await app.inject({ method: 'POST', url: '/sources', payload: { name: 'New', url: 'http://feeds.test/adult', nsfw: true } });
  expect(res.statusCode).toBe(201);
  expect(res.json().nsfw).toBe(true);
});

describe('default category', () => {
  const [C, D, E] = ['c', 'd', 'e'].map((c) => c.repeat(40));
  const item = (h: string) => db.prepare('SELECT id, category, feed_category FROM items WHERE info_hash = ?').get(h) as { id: number; category: string; feed_category: string | null };
  const setDefault = (id: number, category_default: string | null) => app.inject({ method: 'PATCH', url: `/sources/${id}`, payload: { category_default } });
  const cats = () => [C, D, E].map((h) => item(h).category);
  let id: number;

  beforeAll(() => {
    mixed = labelled([[C, 'Stuff'], [D, 'TV'], [E, 'XXX / Video']]);
    id = Number(db.prepare(`INSERT INTO sources (name, url) VALUES ('Mixed', 'http://feeds.test/mixed')`).run().lastInsertRowid);
  });

  it('moves items that are already stored, but keeps labels from the feed', async () => {
    await pollSource(id);
    expect(cats()).toEqual(['Other', 'TV', 'NSFW']);
    await setDefault(id, 'Movies');
    expect(cats()).toEqual(['Movies', 'TV', 'NSFW']);
    await pollSource(id);
    expect(cats()).toEqual(['Movies', 'TV', 'NSFW']);
    await setDefault(id, null);
    expect(cats()).toEqual(['Other', 'TV', 'NSFW']);
  });

  it('filters the list and the new count by category', async () => {
    const titles = async (query: string) => (await app.inject(`/items?${query}`)).json().items.map((i: any) => i.title);
    const count = async (query: string) => (await app.inject(`/status?since=1${query}`)).json().new_since;
    expect(await titles('category=TV')).toEqual(['Item d']);
    expect(await titles('category=Linux')).toEqual([]);
    expect(await titles('category=')).toHaveLength(5);
    expect([await count('&category=TV'), await count('&category=Linux'), await count('&category=')]).toEqual([1, 0, 5]);

    // Items A and B come from sources marked NSFW, E is labelled so: only the NSFW filter shows them.
    const [nsfw, all] = ['category=NSFW&sort=title&order=asc', 'category=All&sort=title&order=asc'];
    expect(await titles(nsfw)).toEqual(['Item a', 'Item b', 'Item e']);
    expect(await titles(all)).toEqual(['Item c', 'Item d']);
    expect([await count('&category=NSFW'), await count('&category=All')]).toEqual([3, 2]);
    await mark(id, true);
    expect([await titles('category=TV'), await titles(all)]).toEqual([[], []]);
    await mark(id, false);
  });

  it('puts the whole feed under NSFW, hides its previews, and can be undone', async () => {
    const nsfw = async (h: string) => (await app.inject(`/items/${item(h).id}`)).json().nsfw;
    expect([await nsfw(C), await nsfw(E)]).toEqual([false, true]);
    await setDefault(id, 'NSFW');
    expect(cats()).toEqual(['NSFW', 'NSFW', 'NSFW']);
    expect(await nsfw(D)).toBe(true);
    await setDefault(id, 'Other');
    expect(cats()).toEqual(['Other', 'TV', 'NSFW']);
  });

  it('corrects items stored before labels were kept', async () => {
    db.prepare(`UPDATE items SET feed_category = NULL, category = 'Movies' WHERE info_hash IN (?, ?)`).run(D, E);
    db.prepare(`UPDATE items SET feed_category = NULL WHERE info_hash = ?`).run(C);
    await setDefault(id, 'Music');
    expect(cats()).toEqual(['Music', 'Movies', 'Movies']);
    await pollSource(id);
    expect(cats()).toEqual(['Music', 'TV', 'NSFW']);
  });

  it('takes a missing label from another feed, without the two overruling each other', async () => {
    mixed = labelled([[A, 'Anime'], [D, 'Movies']]);
    const other = Number(db.prepare(`INSERT INTO sources (name, url) VALUES ('Other', 'http://feeds.test/mixed')`).run().lastInsertRowid);
    await pollSource(other);
    expect([item(A).category, item(D).category]).toEqual(['Anime', 'TV']);
    await pollSource(1);
    expect(item(A).category).toBe('Anime');
  });
});
