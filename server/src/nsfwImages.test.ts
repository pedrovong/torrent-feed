import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { afterAll, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-nsfw-images-'));
vi.stubEnv('DATA_DIR', dir);
vi.stubEnv('ALLOW_PRIVATE_HOSTS', '1'); // makes safeFetch use the stand-in below
const { db, setSetting } = await import('./db.js');
const { enqueueDetails } = await import('./details.js');

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);

afterAll(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const source = db.prepare(`INSERT INTO sources (name, url, nsfw) VALUES ('Adult', 'http://feed.test/', 1)`).run().lastInsertRowid;
async function visit(title: string, hash: string) {
  agent.get('http://page.test').intercept({ path: '/item' }).reply(403, 'Just a moment...');
  const id = Number(
    db.prepare(`INSERT INTO items (source_id, title, info_hash, category, details_url, published_at, created_at) VALUES (?, ?, ?, 'NSFW', 'http://page.test/item', 1, 1)`).run(source, title, hash).lastInsertRowid,
  );
  enqueueDetails(id);
  const row = () => db.prepare('SELECT details_status, details_error, poster_source FROM items WHERE id = ?').get(id) as { details_status: string; details_error: string; poster_source: string | null };
  await vi.waitFor(() => expect(row().details_status).not.toBe('pending'), 5000);
  return { ...row(), images: db.prepare(`SELECT source_url, status FROM item_images WHERE item_id = ?`).all(id) };
}

it("finds the performer when the uploader's page is blocked, and reports the block when nobody is found", async () => {
  setSetting('stashdb_key', 'test');
  const photo = await sharp({ create: { width: 8, height: 8, channels: 3, background: 'red' } }).png().toBuffer();
  agent.get('https://img.test').intercept({ path: '/jane.png' }).reply(200, photo, { headers: { 'content-type': 'image/png' } });
  const jane = { name: 'Jane Doe', aliases: [], age: 30, images: [{ url: 'https://img.test/jane.png', width: 8, height: 8 }] };
  agent
    .get('https://stashdb.org')
    .intercept({ path: '/graphql', method: 'POST' })
    .reply(200, ({ body }) => JSON.stringify({ data: String(body).includes('searchScenes') ? { searchScenes: { scenes: [] } } : { searchPerformers: { performers: [jane] } } }))
    .persist();

  expect(await visit('Jane Doe - Holiday Surprise [MP4-1080p]', 'a'.repeat(40))).toMatchObject({
    details_status: 'ok',
    details_error: expect.stringContaining('Blocked'),
    poster_source: 'StashDB (Jane Doe)',
    images: [{ source_url: 'https://img.test/jane.png', status: 'ok' }],
  });
  expect(await visit('Somebody Else - Holiday Surprise [MP4-1080p]', 'b'.repeat(40))).toMatchObject({ details_status: 'failed', details_error: expect.stringContaining('Blocked'), images: [] });
}, 15_000);
