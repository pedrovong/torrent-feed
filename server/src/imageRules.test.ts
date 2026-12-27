import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { MockAgent, setGlobalDispatcher } from 'undici';
import { afterAll, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-rules-'));
vi.stubEnv('DATA_DIR', dir);
vi.stubEnv('ALLOW_PRIVATE_HOSTS', '1');
const { imageRule, labelsBlock, textBlocks } = await import('./imageRules.js');
const { db, setSetting } = await import('./db.js');
const { removeBlockedImages } = await import('./details.js');
const { registerRoutes } = await import('./routes.js');
const { pollSource } = await import('./ingest.js');
const app = Fastify();
registerRoutes(app);

// Any request that isn't answered here fails, and is noted.
const asked: string[] = [];
const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
const page = '<div id="description">A text about it <img src="http://img.test/1.png"></div>';
agent.get('http://page.test').intercept({ path: /.*/ }).reply(200, page, { headers: { 'content-type': 'text/html' } }).persist();
for (const host of ['http://img.test', 'https://stashdb.org', 'https://query.wikidata.org', 'https://api.tvmaze.com', 'https://v3-cinemeta.strem.io'])
  for (const method of ['GET', 'POST']) agent.get(host).intercept({ path: /.*/, method }).reply(() => (asked.push(host), { statusCode: 500, data: '' })).persist();

afterAll(async () => {
  await app.close();
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

it.each([
  ['[Someone] A Title [English].zip', 1],
  ['題名', 1],
  ['Some Site Teens At Home', 1],
  ['SomeTeens - A Title', 1],
  ['A Title 17yo', 1],
  ['High.School.Title', 1],
  ['Some Hentai Title', 2],
  ['Jane Doe - A Title [MP4-1080p]', 0],
  ['SomeSite 26 12 27 Jane Doe Eighteen And Nineteen XXX 1080p', 0],
])('judges %s', (title, rule) => expect(imageRule(title, null)).toBe(rule));

it('goes by the site, the labels and the description too', () => {
  expect(imageRule('A Title', 'https://www.tokyotosho.info/details.php?id=1')).toBe(1);
  expect([labelsBlock('XXX / Hentai', true), labelsBlock('XXX / Video', true), labelsBlock('Anime', false), labelsBlock('', true)]).toEqual([1, 0, 0, null]);
  expect([textBlocks('Two schoolgirls'), textBlocks('A video of 19 minutes')]).toEqual([true, false]);
});

const source = db.prepare(`INSERT INTO sources (name, url, nsfw, type) VALUES ('Adult', 'http://feed.test/', 1, 'knaben')`).run().lastInsertRowid;
let n = 0;
function add(title: string, blocked: number | null, url = 'http://page.test/x') {
  const id = Number(db.prepare(`INSERT INTO items (source_id, title, info_hash, category, details_url, images_blocked, published_at, created_at) VALUES (?, ?, ?, 'NSFW', ?, ?, ?, 1)`).run(source, title, String(n++).padStart(40, '0'), url, blocked, Date.now()).lastInsertRowid);
  const image = Number(db.prepare(`INSERT INTO item_images (item_id, source_url, status) VALUES (?, 'http://img.test/old.png', 'ok')`).run(id).lastInsertRowid);
  const file = path.join(dir, 'images', `${image}.webp`);
  fs.writeFileSync(file, 'x');
  db.prepare('UPDATE item_images SET local_path = ? WHERE id = ?').run(`${image}.webp`, image);
  return { id, image, file };
}
const get = async (url: string) => (await app.inject(url)).json();

it('never shows or looks for images of a blocked item, on any path', async () => {
  setSetting('stashdb_key', 'test');
  for (const item of [add('Jane Doe Teens', 0), add('[Someone] A Title.zip', 0), add('Labelled as drawn', 1), add('Not labelled yet', null)]) {
    expect((await app.inject(`/images/${item.image}`)).statusCode).toBe(404);
    expect(await get(`/items/${item.id}/cover`)).toEqual({ url: null, pending: false });
    expect(await get(`/items/${item.id}`)).toMatchObject({ images: [], poster: null, images_blocked: true });
    await vi.waitFor(async () => expect((await get(`/items/${item.id}`)).details_status).toBe('ok'), 5000);
    expect(db.prepare('SELECT COUNT(*) FROM item_images WHERE item_id = ?').pluck().get(item.id)).toBe(0);
    expect(fs.existsSync(item.file)).toBe(false);
  }
  expect(asked).toEqual([]);
  const fine = add('Jane Doe At Home', 0);
  expect((await app.inject(`/images/${fine.image}`)).statusCode).toBe(200);
}, 15_000);

it('deletes what was saved before, but waits for labels of older items', () => {
  const [blocked, unknown, fine] = [add('Jane Doe Teens', 0), add('Not labelled yet', null), add('Jane Doe At Home', 0)];
  removeBlockedImages();
  expect([blocked, unknown, fine].map((i) => fs.existsSync(i.file))).toEqual([false, true, true]);
});

it("keeps the feed's label with the item", async () => {
  const hit = (title: string, category: string, c: string) => ({ title, category, hash: c.repeat(40), date: new Date().toISOString() });
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ hits: [hit('One', 'XXX / Hentai', 'a'), hit('Two', 'XXX / Video', 'b')] })));
  expect(await pollSource(Number(source))).toMatchObject({ added: 2 });
  vi.unstubAllGlobals();
  expect(db.prepare(`SELECT title, images_blocked FROM items WHERE title IN ('One', 'Two') ORDER BY title`).all()).toEqual([
    { title: 'One', images_blocked: 1 },
    { title: 'Two', images_blocked: 0 },
  ]);
});
