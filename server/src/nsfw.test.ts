import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-nsfw-'));
const rss = (...hashes: string[]) =>
  `<rss><channel>${hashes.map((h) => `<item><title>Item ${h[0]}</title><link>magnet:?xt=urn:btih:${h}</link></item>`).join('')}</channel></rss>`;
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
  vi.stubGlobal('fetch', async (url: string) => new Response(url.endsWith('/general') ? rss(A, B) : rss(B)));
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
