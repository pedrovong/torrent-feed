import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-picks-'));
const DAY = 86_400_000;

let app: FastifyInstance;
let db: typeof import('./db.js').db;
let store: typeof import('./picks/store.js');
let engine: typeof import('./picks/engine.js');
let taste: typeof import('./picks/taste.js');
let jellyfin: typeof import('./picks/jellyfin.js');

// Stand-ins for Transmission, Jellyfin and Ollama.
const world = {
  added: [] as string[],
  removed: [] as string[],
  held: [] as Array<{ hashString: string; name: string }>,
  freeGb: 5000,
  transmissionDown: false,
  transcoding: false,
  jellyfinItems: [] as any[],
  embedCalls: [] as Array<{ input: string[]; keep_alive: unknown }>,
};
const THEMES = ['space', 'garden', 'crime'];

function fakeFetch(input: any, init: any = {}): Promise<Response> {
  const url = new URL(String(input));
  const body = init.body ? JSON.parse(init.body) : {};
  const json = (v: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(v), { status }));
  if (url.host === 'transmission') {
    if (world.transmissionDown) return Promise.reject(new Error('down'));
    const ok = (a: unknown) => json({ result: 'success', arguments: a });
    if (body.method === 'torrent-add') {
      const hash = /btih:(\w+)/.exec(body.arguments.filename)![1];
      world.added.push(hash);
      return ok({ 'torrent-added': { hashString: hash } });
    }
    if (body.method === 'torrent-remove') return world.removed.push(...body.arguments.ids), ok({});
    if (body.method === 'torrent-get') return ok({ torrents: world.held });
    if (body.method === 'free-space') return ok({ 'size-bytes': world.freeGb * 1024 ** 3 });
    return ok({ 'download-dir': '/downloads' });
  }
  if (url.host === 'jellyfin') {
    if (init.headers.authorization !== 'MediaBrowser Token="key"') return json({}, 401);
    if (url.pathname === '/Users') return json([{ Id: 'old', Name: 'Old' }, { Id: 'me', Name: 'Me', LastActivityDate: '2026-12-01' }]);
    if (url.pathname === '/Sessions') return json(world.transcoding ? [{ NowPlayingItem: {}, TranscodingInfo: { IsVideoDirect: false } }] : [{ NowPlayingItem: {}, TranscodingInfo: { IsVideoDirect: true } }]);
    expect(url.searchParams.get('userId')).toBe('me');
    const start = Number(url.searchParams.get('startIndex'));
    return json({ Items: world.jellyfinItems.slice(start, start + 500) });
  }
  if (url.host === 'ollama') {
    world.embedCalls.push(body);
    return json({ embeddings: body.input.map((t: string) => [...THEMES.map((w) => (t.toLowerCase().includes(w) ? 1 : 0.05)), 0.3]) });
  }
  return Promise.reject(new Error(`unexpected request to ${url}`));
}

let n = 0;
/** Adds a feed item; returns its id. */
function add(title: string, over: Record<string, unknown> = {}): number {
  const hash = (++n).toString(16).padStart(40, '0');
  const row = { info_hash: hash, title, category: 'TV', tags_json: '["1080p"]', resolution: 1080, size_bytes: 1024 ** 3, seeders: 50, origin: 'Nyaa', magnet: `magnet:?xt=urn:btih:${hash}`, at: Date.now(), source_id: 1, ...over };
  return Number(
    db.prepare(`INSERT INTO items (source_id, info_hash, title, category, tags_json, resolution, size_bytes, seeders, origin, magnet, published_at, created_at)
                VALUES (@source_id, @info_hash, @title, @category, @tags_json, @resolution, @size_bytes, @seeders, @origin, @magnet, @at, @at)`).run(row).lastInsertRowid,
  );
}
const item = (id: number) => db.prepare('SELECT * FROM items WHERE id = ?').get(id) as any;
const post = (url: string) => app.inject({ method: 'POST', url });
const send = async (id: number) => expect((await post(`/items/${id}/download`)).statusCode).toBe(200);
const actions = () => (db.prepare('SELECT action, auto FROM choices ORDER BY id').all() as any[]).map((r) => r.action + (r.auto ? '*' : ''));
const put = (payload: object) => app.inject({ method: 'PUT', url: '/picks/settings', payload });
const overview = async () => (await app.inject('/picks')).json();

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('CATALOGUE', '0');
  vi.stubGlobal('fetch', fakeFetch);
  ({ db } = await import('./db.js'));
  // Choices made before this feature existed.
  db.prepare(`INSERT INTO sources (name, url) VALUES ('General', 'http://feeds.test/a'), ('Adult', 'http://feeds.test/b')`).run();
  db.prepare('UPDATE sources SET nsfw = 1 WHERE id = 2').run();
  db.prepare(`UPDATE items SET state = 'sent', sent_at = 5 WHERE id = ?`).run(add('Old Show S01E01 1080p'));
  db.prepare(`UPDATE items SET state = 'hidden' WHERE id = ?`).run(add('Dull Show S01E01 1080p'));
  store = await import('./picks/store.js');
  engine = await import('./picks/engine.js');
  taste = await import('./picks/taste.js');
  jellyfin = await import('./picks/jellyfin.js');
  const { setSetting } = await import('./db.js');
  setSetting('transmission_url', 'http://transmission');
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

describe('choice log', () => {
  it('starts from what was already sent and hidden', () => {
    expect(store.decisions().map((d) => [d.title, d.liked])).toEqual([
      ['Dull Show S01E01 1080p', false],
      ['Old Show S01E01 1080p', true],
    ]);
  });

  it('records each choice, ignores undone ones, and survives the item and source going away', async () => {
    db.exec('DELETE FROM choices; DELETE FROM items');
    const id = add('Kept Show S01E01 1080p');
    await post(`/items/${id}/opened`);
    await post(`/items/${id}/opened`);
    await post(`/items/${id}/hide`);
    await post(`/items/${id}/restore`);
    expect(actions()).toEqual(['open', 'hide', 'undo_hide']);
    expect(store.decisions()).toEqual([]);
    await send(id);
    // Clearing a sent item away is not a dislike.
    await post(`/items/${id}/hide`);
    expect(actions().slice(3)).toEqual(['send', 'dismiss_sent']);
    db.exec('DELETE FROM items');
    expect(store.decisions()).toMatchObject([{ title: 'Kept Show S01E01 1080p', liked: true }]);
  });

  it('does not record a send that failed', async () => {
    db.exec('DELETE FROM choices');
    world.transmissionDown = true;
    expect((await post(`/items/${add('X S01E01')}/download`)).statusCode).toBe(502);
    world.transmissionDown = false;
    expect(actions()).toEqual([]);
  });
});

describe('scoring', () => {
  const thing = (title: string, over = {}) => ({ info_hash: title, title, category: 'TV' as const, tags: ['1080p'], origin: 'Nyaa', title_key: store.titleKey(title, 'TV', title), ...over });
  const judged = (title: string, liked: boolean) => ({ ...thing(title), liked });
  const lib = (over: object) => ({ ext_id: 'x', kind: 'series' as const, name: 'Dark Matter', year: 2024, season: null, episode: null, signal: 1.1, why: 'You watch this in Jellyfin', about: null, ...over });

  it('ranks followed shows first and hidden ones last, with reasons', () => {
    const p = taste.buildProfile(
      [judged('Good Show S01E01 1080p', true), judged('Good.Show.S01E02.1080p', true), judged('Good Show S01E03', true), judged('Bad Show S01E01', false), judged('Bad Show S01E02', false)],
      [lib({})],
      Array.from({ length: 100 }, (_, i) => thing(`Filler ${i} S01E01 1080p`)),
    );
    const good = taste.scoreItem(thing('Good Show S01E04 1080p'), p);
    expect(good.reason).toBe("You've downloaded 3 episodes of this show");
    expect(good.score).toBeGreaterThanOrEqual(taste.PICK_SCORE);
    expect(taste.scoreItem(thing('Dark.Matter.S02E01.1080p'), p)).toMatchObject({ reason: 'You watch this in Jellyfin' });
    expect(taste.scoreItem(thing('Dark.Matter.S02E01.1080p'), p).score).toBeGreaterThanOrEqual(taste.PICK_SCORE);
    const unknown = taste.scoreItem(thing('Unknown Show S01E01 1080p'), p).score;
    expect(unknown).toBeLessThan(taste.PICK_SCORE);
    expect(taste.scoreItem(thing('Bad Show S01E03'), p).score).toBeLessThan(unknown);
  });

  it('does not suggest what is already there, in any release', () => {
    const p = taste.buildProfile(
      [judged('Good Show S01E01 1080p', true), judged('Pack Show S02 1080p', true)],
      [lib({ kind: 'episode', season: 1, episode: 2, signal: 0 }), lib({ kind: 'movie', name: 'Dune: Part Two', year: 2024 }), lib({ kind: 'torrent', ext_id: 'h', name: 'Held.Show.S01E01.720p' })],
      [],
    );
    for (const t of ['Good.Show.S01E01.2160p', 'Dark Matter S01E02', 'Dark Matter S01 1080p', 'Pack Show S02E03', 'Held Show S01E01 1080p']) expect(taste.scoreItem(thing(t), p), t).toMatchObject({ have: true, score: 5 });
    const film = 'Dune.Part.Two.2023.1080p.BluRay';
    expect(taste.scoreItem({ ...thing(film), category: 'Movies', title_key: store.titleKey(film, 'Movies', film) }, p).have).toBe(true);
    // The very torrent that was sent isn't a duplicate of itself, e.g. after an Undo.
    expect(taste.scoreItem(thing('Good Show S01E01 1080p'), p).have).toBe(false);
    expect(taste.scoreItem(thing('Good Show S01E02 1080p'), p).have).toBe(false);
  });

  it('gives everything the same middling score when nothing is known', () => {
    const p = taste.buildProfile([], [], [thing('A S01E01'), thing('B S01E01')]);
    expect(taste.scoreItem(thing('C S01E01'), p)).toEqual({ score: 27, reason: null, have: false });
  });

  it('does not take a few hidden items as praise for everything else', () => {
    const feed = Array.from({ length: 100 }, (_, i) => thing(`Filler${i} Something${i} S01E01`, { origin: `Site ${i % 5}` }));
    const p = taste.buildProfile(Array.from({ length: 8 }, (_, i) => judged(`Nope${i} S01E01`, false)), [], feed);
    expect(taste.scoreItem(thing('Entirely Different Words S01E01'), p).score).toBeLessThan(40);
    expect(taste.scoreItem(thing('Entirely Different Words S01E01'), p).reason).toBeNull();
  });

  it('counts versions hidden together once, and not at all when one of them was sent', () => {
    const versions = [720, 1080, 2160].map((r) => judged(`Same Show S01E01 ${r}p`, false));
    const feed = Array.from({ length: 50 }, (_, i) => thing(`Filler${i} S01E01`));
    expect(taste.buildProfile(versions, [], feed).totals.hidden).toBeCloseTo(1);
    const tidied = taste.buildProfile([judged('Same Show S01E01 480p', true), ...versions], [], feed);
    expect(tidied.totals).toMatchObject({ liked: 1, hidden: 0 });
    expect(taste.scoreItem(thing('Same Show S01E02'), tidied).reason).toBe("You've downloaded this show before");
  });

  it('reads liking and abandonment out of Jellyfin', () => {
    const now = Date.parse('2026-12-27');
    const ep = (SeriesId: string, IndexNumber: number, UserData = {}, over = {}) => ({ Id: `${SeriesId}${IndexNumber}`, Type: 'Episode', SeriesId, SeriesName: SeriesId, ParentIndexNumber: 1, IndexNumber, UserData, ...over });
    const movie = (Name: string, UserData: object) => ({ Id: Name, Type: 'Movie', Name, ProductionYear: 2020, UserData });
    const out = jellyfin.toLibrary(
      [
        { Id: 'Loved', Type: 'Series', Name: 'Loved', Genres: ['Drama'], Overview: 'Text' },
        ...[1, 2, 3].map((i) => ep('Loved', i, { Played: true })),
        ep('Loved', 4, {}, { IndexNumberEnd: 5 }),
        ep('Loved', 6, {}, { LocationType: 'Virtual' }),
        { Id: 'Dropped', Type: 'Series', Name: 'Dropped' },
        ep('Dropped', 1, { Played: true, LastPlayedDate: '2026-01-01T00:00:00Z' }),
        ep('Dropped', 2),
        movie('Seen (2020)', { Played: true, PlayCount: 1 }),
        movie('Half', { PlayedPercentage: 20, LastPlayedDate: '2026-01-01T00:00:00Z' }),
        movie('Unwatched', {}),
      ],
      now,
    );
    const signal = Object.fromEntries(out.filter((e) => e.kind !== 'episode').map((e) => [e.name, e.signal]));
    expect(signal).toEqual({ Loved: 1.1, Dropped: -0.7, Seen: 1, Half: -0.7, Unwatched: 0.2 });
    expect(out.filter((e) => e.kind === 'episode' && e.name === 'Loved').map((e) => e.episode)).toEqual([1, 2, 3, 4, 5]);
    expect(out.find((e) => e.name === 'Loved' && e.kind === 'series')!.about).toBe('Loved. Drama. Text');
  });
});

describe('engine', () => {
  beforeEach(() => {
    db.exec('DELETE FROM choices; DELETE FROM items; DELETE FROM picks; DELETE FROM library; DELETE FROM embeddings');
    Object.assign(world, { added: [], removed: [], held: [], freeGb: 5000, transcoding: false, jellyfinItems: [], embedCalls: [] });
  });

  it('uses the model for likeness, frees it afterwards, and waits while Jellyfin transcodes', async () => {
    expect((await put({ jellyfin_url: 'http://jellyfin', jellyfin_key: 'key', ollama_url: 'http://ollama' })).json()).toMatchObject({ jellyfin_key_set: true });
    expect((await app.inject('/picks/jellyfin-users')).json().users[0].name).toBe('Me');
    world.jellyfinItems = Array.from({ length: 6 }, (_, i) => ({ Id: `m${i}`, Type: 'Movie', Name: `Film ${i}`, ProductionYear: 2000 + i, Overview: 'A space story', UserData: { Played: true, PlayCount: 1 } }));
    const film = (t: string) => add(t, { category: 'Movies' });
    const space = film('Deep Space Dawn 2026 1080p');
    const garden = film('Quiet Garden 2026 1080p');
    for (let i = 0; i < 25; i++) film(`${['Garden', 'Crime'][i % 2]} Tale ${String.fromCharCode(97 + i)} 2026 1080p`);

    world.transcoding = true;
    await engine.runPicks({ sync: true });
    expect(world.embedCalls).toEqual([]);
    expect((await overview()).gpu.state).toBe('waiting');
    expect(item(space).score).toBe(item(garden).score); // still scored, just without it

    world.transcoding = false;
    await engine.runPicks();
    expect(world.embedCalls.at(-1)!.keep_alive).toBe(0);
    expect(item(space).score).toBeGreaterThan(item(garden).score);
    expect(item(space).score_reason).toMatch(/^Similar to Film \d$/);
    const calls = world.embedCalls.length;
    await engine.runPicks();
    expect(world.embedCalls.length).toBe(calls);

    const list = (await app.inject('/items?sort=score&limit=2')).json();
    expect(list.items[0]).toMatchObject({ id: space, score: item(space).score });
    const next = (await app.inject(`/items?sort=score&limit=100&cursor=${list.next_cursor}`)).json();
    expect(new Set([...list.items, ...next.items].map((i: any) => i.id)).size).toBe(27);
    await put({ ollama_url: '', jellyfin_url: '', jellyfin_key: '' });
  });

  /** A season of a show the user follows, plus the next episode. */
  async function follow(): Promise<number> {
    for (let e = 1; e <= 6; e++) await send(add(`Good Show S01E0${e} 1080p`));
    world.added = [];
    return add('Good Show S01E07 1080p');
  }
  /** Practice picks from last week that the user then sent, or hid. */
  function history(right: number, wrong: number) {
    for (let i = 0; i < right + wrong; i++) {
      const id = add(`Past ${i} S01E01`, { at: Date.now() - 20 * DAY });
      const it = item(id);
      db.prepare(`INSERT INTO picks (at, item_id, info_hash, title, title_key, category, size_bytes, score) VALUES (?, ?, ?, ?, ?, 'TV', 1, 80)`).run(Date.now() - 7 * DAY, id, it.info_hash, it.title, `k${i}`);
      store.recordChoice(id, i < right ? 'send' : 'hide');
    }
  }

  it('only practises until the record is good enough', async () => {
    const id = await follow();
    history(10, 0);
    expect((await put({ auto_categories: ['TV'] })).statusCode).toBe(409);
    await engine.runPicks();
    expect(world.added).toEqual([]);
    expect((await overview()).picks[0]).toMatchObject({ item_id: id, auto: false, outcome: 'waiting' });
    // The same episode in another release is the same pick, and sending that one proves it right.
    const other = add('Good.Show.S01E07.2160p');
    await engine.runPicks();
    expect((await overview()).picks.filter((p: any) => p.title.includes('E07') || p.title.includes('Show.S01E07'))).toHaveLength(1);
    await send(other);
    expect((await overview()).picks[0]).toMatchObject({ outcome: 'right' });
  });

  it('records every version when a whole group is hidden', async () => {
    const { assignTitle } = await import('./catalogue.js');
    const ids = ['Group Show S01E01 1080p', 'Group.Show.S01E01.720p'].map((t) => {
      const id = add(t);
      assignTitle(id, t, 'TV');
      return id;
    });
    const res = await app.inject({ method: 'POST', url: `/items/${ids[0]}/hide`, payload: { group: true } });
    expect(res.json().ids.sort()).toEqual(ids);
    expect(actions()).toEqual(['hide', 'hide']);
  });

  it('counts being passed over as a miss, but not days away from the app', async () => {
    const id = await follow();
    await engine.runPicks();
    db.prepare('UPDATE picks SET at = ?').run(Date.now() - 5 * DAY);
    db.prepare('UPDATE choices SET at = ?').run(Date.now() - 6 * DAY);
    expect((await overview()).picks[0].outcome).toBe('waiting');
    await post(`/items/${add('Whatever S01E01')}/hide`);
    expect((await overview()).picks[0]).toMatchObject({ item_id: id, outcome: 'wrong', note: 'You passed on it' });
  });

  it('downloads by itself once proven, within limits, and learns from an Undo', async () => {
    history(18, 2);
    expect((await put({ auto_categories: ['TV'], auto_max_per_day: 2 })).statusCode).toBe(200);
    const id = await follow();
    const adult = add('Good Show S01E08 1080p', { source_id: 2 });
    const pack = add('Good Show S02 1080p');
    const dead = add('Good Show S01E09 1080p', { seeders: 1 });
    const blurry = add('Good Show S01E13 480p', { resolution: 480 });
    const huge = add('Good Show S01E10 1080p', { size_bytes: 900 * 1024 ** 3 });
    world.freeGb = 50;
    await engine.runPicks();
    expect(world.added).toEqual([]);
    expect((await overview()).auto.error).toMatch(/free disk space/);

    world.freeGb = 5000;
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20 * 60_000);
    await engine.runPicks();
    vi.restoreAllMocks();
    expect(world.added).toEqual([item(id).info_hash]);
    expect([adult, pack, dead, blurry, huge].map((i) => item(i).state)).toEqual(Array(5).fill('new'));
    expect((await overview()).picks[0]).toMatchObject({ item_id: id, auto: true, can_undo: true, outcome: 'waiting' });
    // Its own download is not counted as the user's taste.
    expect(store.decisions().some((d) => d.info_hash === item(id).info_hash)).toBe(false);

    add('Good Show S01E11 1080p');
    add('Good Show S01E12 1080p');
    await engine.runPicks();
    expect(world.added).toHaveLength(2);

    await post(`/items/${id}/restore?remove_from_client=1`);
    expect(world.removed).toEqual([item(id).info_hash]);
    expect(store.decisions().find((d) => d.info_hash === item(id).info_hash)).toMatchObject({ liked: false });
    await engine.runPicks();
    expect(world.added).toHaveLength(2);
    expect((await overview()).picks.find((p: any) => p.item_id === id)).toMatchObject({ outcome: 'wrong', note: 'You undid it' });

    await put({ auto_categories: [], auto_max_per_day: 50 });
    await engine.runPicks();
    expect(world.added).toHaveLength(2);
  });

  it('goes back to practising when the record slips', async () => {
    history(18, 2);
    await put({ auto_categories: ['TV'], auto_max_per_day: 50 });
    db.exec('DELETE FROM picks; DELETE FROM choices');
    history(10, 10);
    await follow();
    await engine.runPicks();
    expect(world.added).toEqual([]);
    expect((await overview()).auto.track[0]).toMatchObject({ category: 'TV', proven: false });
  });
});
