import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-translate-'));
vi.stubEnv('DATA_DIR', dir);
vi.stubEnv('CATALOGUE', '0');
vi.stubEnv('OLLAMA_URL', 'http://ollama');

// A stand-in for Ollama that answers from a list, or with "EN(...)".
const ANSWERS: Record<string, string> = { 'Фильм о любви': "I'm sorry, I can't help with that.", 'Вечеринка у бассейна': 'Teen pool party' };
const world = { asked: [] as string[], unloaded: 0, pulled: [] as string[], hasModel: true, broken: false, transcoding: false };
vi.stubGlobal('fetch', async (input: string, init: { body: string }) => {
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (String(input).startsWith('http://jellyfin')) return json([{ NowPlayingItem: {}, TranscodingInfo: world.transcoding ? { IsVideoDirect: false } : null }]);
  const body = JSON.parse(init.body);
  if (input.endsWith('/api/pull')) return (world.pulled.push(body.model), (world.hasModel = true), json({ status: 'success' }));
  if (!body.messages.length) return (world.unloaded++, json({}));
  if (world.broken) return json({ error: 'out of memory' }, 500);
  if (!world.hasModel) return json({ error: 'model not found' }, 404);
  const text = body.messages[0].content.split('\n\n\n')[1];
  world.asked.push(text);
  return json({ message: { content: ANSWERS[text] ?? `EN(${text.length})` }, done_reason: 'stop' });
});

const { db, setSetting } = await import('./db.js');
const { registerRoutes } = await import('./routes.js');
const { cleanAnswer, needsTranslation, retryTranslating, translateStatus, translateWaiting } = await import('./translate.js');
const app = Fastify();
registerRoutes(app);

afterAll(() => {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const source = db.prepare(`INSERT INTO sources (name, url) VALUES ('Feed', 'http://feed.test/')`).run().lastInsertRowid;
let n = 0;
const add = (title: string, category = 'Other', { age = 0, html = null as string | null } = {}) =>
  Number(
    db
      .prepare(`INSERT INTO items (source_id, title, info_hash, category, description_html, details_status, details_fetched_at, images_blocked, published_at, created_at) VALUES (?, ?, ?, ?, ?, 'ok', ?, 0, ?, 1)`)
      .run(source, title, String(n++).padStart(40, '0'), category, html, Date.now(), Date.now() - age * 86_400_000 - n).lastInsertRowid,
  );
const list = async (category = 'All') => Object.fromEntries((await app.inject(`/items?category=${category}`)).json().items.map((i: any) => [i.title, i.translation]));

beforeEach(() => {
  db.exec('DELETE FROM items; DELETE FROM translations; DELETE FROM log;');
  Object.assign(world, { asked: [], unloaded: 0, pulled: [], hasModel: true, broken: false, transcoding: false });
  setSetting('translate', '1');
  retryTranslating();
});

it('tells which text is not in English', () => {
  for (const t of ['148-種族優勢,身材反差', '薬屋のひとりごと 第01-15巻', 'Мастер и Маргарита', '이상한 변호사 우영우', 'El laberinto del fauno', 'Le Fabuleux Destin et la vie', 'Das Leben der Anderen'])
    expect([t, needsTranslation(t)]).toEqual([t, true]);
  for (const t of ['The Man from La Mancha', '[字幕组] Frieren Beyond Journeys End S02E05', 'Amélie', 'ubuntu-26.04-desktop-amd64.iso', 'Die Hard', '2160p', '', 'Los Angeles in the Rain'])
    expect([t, needsTranslation(t)]).toEqual([t, false]);
});

it('keeps only answers that are a translation', () => {
  expect(cleanAnswer('"The Apothecary Diaries"\n\nNote: official title', '薬屋のひとりごと', true)).toBe('The Apothecary Diaries');
  for (const bad of ['', 'I cannot provide translations of this.', "I'm sorry, but no.", '薬屋のひとりごと', 'word '.repeat(100)]) expect(cleanAnswer(bad, '薬屋のひとりごと', true)).toBe('');
});

it('translates titles first, then descriptions, once each', async () => {
  const id = add('薬屋のひとりごと 資料集', 'Other', { html: '<p>これは公式の資料集です。</p><p>Scanned at 600 dpi.</p>' });
  add('Мастер и Маргарита', 'Other', { age: 1 });
  add('Старый фильм', 'Other', { age: 30 });
  add('Big Buck Bunny');
  await translateWaiting();
  expect(world.asked).toEqual(['薬屋のひとりごと 資料集', 'Мастер и Маргарита', 'これは公式の資料集です。']);
  expect(world.unloaded).toBe(1);
  expect(await list()).toMatchObject({ '薬屋のひとりごと 資料集': 'EN(12)', 'Мастер и Маргарита': 'EN(18)', 'Big Buck Bunny': null, 'Старый фильм': null });
  expect((await app.inject(`/items/${id}`)).json()).toMatchObject({ translation: 'EN(12)', description_en: ['EN(12)', null], translating: false });
  await translateWaiting();
  expect(world.asked).toHaveLength(3);

  setSetting('translate', '0');
  expect((await list())['Мастер и Маргарита']).toBeNull();
});

it('an opened item is translated even when it is old', async () => {
  const id = add('Старый фильм', 'Other', { age: 30 });
  expect((await app.inject(`/items/${id}`)).json()).toMatchObject({ translation: null, translating: true });
  await vi.waitFor(async () => expect((await app.inject(`/items/${id}`)).json()).toMatchObject({ translation: 'EN(12)', translating: false }));
});

it('never translates adult text that may be about someone under 18', async () => {
  add('女子高生の動画', 'NSFW', { html: '<p>これは説明です。</p>' });
  add('熟女の動画', 'NSFW', { html: '<p>制服の説明です。</p>' });
  add('Видео школьницы', 'NSFW');
  add('女子高生の無駄づかい', 'Anime');
  const revealed = add('Вечеринка у бассейна', 'NSFW');
  await translateWaiting();
  expect(world.asked.sort()).toEqual(['Вечеринка у бассейна', '女子高生の無駄づかい', '熟女の動画'].sort());
  expect(await list('NSFW')).toMatchObject({ '女子高生の動画': null, 'Вечеринка у бассейна': null, '熟女の動画': 'EN(5)' });
  expect(db.prepare('SELECT images_blocked FROM items WHERE id = ?').pluck().get(revealed)).toBe(1);
});

it('shows nothing for a refusal, and does not ask again', async () => {
  add('Фильм о любви');
  await translateWaiting();
  await translateWaiting();
  expect(world.asked).toHaveLength(1);
  expect((await list())['Фильм о любви']).toBeNull();
});

it('downloads a missing model, waits for Jellyfin, and pauses after an error', async () => {
  add('Мастер и Маргарита');
  world.hasModel = false;
  await translateWaiting();
  await vi.waitFor(() => expect(translateStatus()?.state).toBe('ready'));
  expect(world.pulled).toEqual(['gemma4:e4b']);

  setSetting('picks_jellyfin_url', 'http://jellyfin');
  setSetting('picks_jellyfin_key', 'key');
  world.transcoding = true;
  await translateWaiting();
  expect([translateStatus()?.state, world.asked.length]).toEqual(['waiting', 0]);
  world.transcoding = false;

  world.broken = true;
  await translateWaiting();
  expect(translateStatus()).toEqual({ state: 'error', detail: 'Ollama: out of memory' });
  world.broken = false;
  await translateWaiting(); // still paused
  expect(world.asked).toHaveLength(0);
  retryTranslating();
  await translateWaiting();
  expect((await list())['Мастер и Маргарита']).toBe('EN(18)');
});
