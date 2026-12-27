import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { afterAll, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-ahead-'));
vi.stubEnv('DATA_DIR', dir);
vi.stubEnv('ALLOW_PRIVATE_HOSTS', '1');
vi.stubEnv('CATALOGUE', '0');
const { db, setSetting } = await import('./db.js');
const { aheadWaiting, fetchNextAhead } = await import('./ahead.js');
const { backgroundIdle } = await import('./details.js');

const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
agent.get('http://page.test').intercept({ path: /.*/ }).reply(403, 'Just a moment...').persist();

afterAll(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const DAY = 86_400_000;
const source = db.prepare(`INSERT INTO sources (name, url) VALUES ('Feed', 'http://feed.test/')`).run().lastInsertRowid;
let n = 0;
const add = (title: string, category: string, { age = 0, state = 'new', url = 'http://page.test/x' } = {}) =>
  db.prepare(`INSERT INTO items (source_id, title, info_hash, category, details_url, state, images_blocked, published_at, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 1)`).run(source, title, String(n++).padStart(40, '0'), category, url, state, Date.now() - age * DAY);
const fetched = () => db.prepare(`SELECT title FROM items WHERE details_status != 'none' ORDER BY title`).pluck().all();

it("goes through the feed's items newest first, but leaves drawn adult work, hidden and old ones alone", async () => {
  add('B older', 'TV', { age: 2 });
  add('A newest', 'NSFW', { age: 1 });
  add('Drawn [English].zip', 'NSFW');
  add('Unmarked drawing', 'NSFW', { url: 'https://www.tokyotosho.info/details.php?id=1' });
  add('Hidden', 'TV', { state: 'hidden' });
  add('Last month', 'TV', { age: 30 });
  expect(aheadWaiting()).toBe(2);

  setSetting('prefetch_details', '0');
  fetchNextAhead();
  expect([fetched(), aheadWaiting()]).toEqual([[], null]);
  setSetting('prefetch_details', '1');

  fetchNextAhead();
  fetchNextAhead(); // still busy with the first
  expect(fetched()).toEqual(['A newest']);
  await vi.waitFor(() => expect(backgroundIdle()).toBe(true));
  fetchNextAhead();
  expect(fetched()).toEqual(['A newest', 'B older']);
  await vi.waitFor(() => expect(backgroundIdle()).toBe(true));
  expect(aheadWaiting()).toBe(0);

  // Without a picture they get another try the next day.
  db.prepare('UPDATE items SET details_fetched_at = details_fetched_at - ?').run(DAY);
  expect(aheadWaiting()).toBe(2);
});
