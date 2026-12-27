import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-log-'));
vi.stubEnv('DATA_DIR', dir);
vi.stubEnv('CATALOGUE', '0');
const { db } = await import('./db.js');
const { log, logStart, logStop, readLog, redact } = await import('./log.js');
const { registerRoutes } = await import('./routes.js');
const { pollSource } = await import('./ingest.js');
const { enqueueDetails } = await import('./details.js');
const app = Fastify();
registerRoutes(app);

beforeEach(() => void db.exec('DELETE FROM log'));
afterAll(async () => {
  await app.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
const messages = () => readLog({ limit: 100 }).map((e) => `${e.level} ${e.about ?? '-'}: ${e.message}`);

it('blanks keys in addresses', () => {
  expect(redact('GET http://me:pw@host/api?t=search&apikey=abc123&q=x failed')).toBe('GET http://•••@host/api?t=search&apikey=•••&q=x failed');
});

it('counts repeats, filters, and keeps only the latest', async () => {
  for (let i = 0; i < 3; i++) log('Feeds', 'info', 'same', { about: 'A' });
  log('Images', 'error', 'bad');
  expect(readLog({ area: 'Feeds', limit: 10 })).toMatchObject([{ message: 'same', times: 3 }]);
  const body = (await app.inject('/log?problems=1')).json();
  expect(body.entries).toMatchObject([{ area: 'Images', message: 'bad', nsfw: false }]);
  expect(body.ahead).toMatchObject({ state: 'done', waiting: 0 });
  db.transaction(() => {
    for (let i = 0; i < 5300; i++) log('Titles', 'info', `n${i}`);
  })();
  expect(db.prepare('SELECT COUNT(*) FROM log').pluck().get()).toBeLessThan(5150);
});

it('notices a run that ended without shutting down', () => {
  logStart('one');
  logStop();
  logStart('two');
  expect(messages().filter((m) => m.startsWith('warn'))).toEqual([]);
  logStart('three');
  expect(messages().filter((m) => m.startsWith('warn'))).toHaveLength(1);
});

it('logs feed checks and item visits, keeping NSFW titles out of the message', async () => {
  const id = Number(db.prepare(`INSERT INTO sources (name, url, nsfw) VALUES ('Feed', 'http://feed.test/', 1)`).run().lastInsertRowid);
  vi.stubGlobal('fetch', async () => new Response(`<rss><channel><item><title>Secret Name</title><link>magnet:?xt=urn:btih:${'a'.repeat(40)}</link></item></channel></rss>`));
  await pollSource(id);
  vi.stubGlobal('fetch', async () => new Response('no', { status: 500 }));
  await pollSource(id);
  vi.unstubAllGlobals();
  enqueueDetails(Number(db.prepare('SELECT id FROM items').pluck().get()));
  await vi.waitFor(() => expect(readLog({ area: 'Images', limit: 5 })).toHaveLength(1));
  expect(readLog({ area: 'Feeds', limit: 5 }).map((e) => [e.level, e.about])).toEqual([['error', 'Feed'], ['info', 'Feed']]);
  const [visit] = readLog({ area: 'Images', limit: 5 });
  expect(visit).toMatchObject({ about: 'Secret Name', nsfw: 1 });
  expect(visit.message).toMatch(/^no images, no description/);
});
