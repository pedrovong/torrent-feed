import { db, getSetting, IS_NSFW } from '../db.js';
import { key } from '../titleInfo.js';
import type { Category } from '../normalize.js';
import { log } from '../log.js';
import { sendItem } from '../send.js';
import { rpc } from '../transmission.js';
import { dot, dropUnusedVectors, embedMissing, embeddingsConfigured, storedVectors } from './embed.js';
import { fetchLibrary, jellyfinConfigured } from './jellyfin.js';
import { AUTO_CATEGORIES, autoCategories, decisions, pickSetting, titleKey, type AutoCategory } from './store.js';
import { AUTO_SCORE, buildProfile, cleanName, scoreItem, type Judged, type LibraryEntry, type Profile, type Scorable, type Similar } from './taste.js';

const DAY = 86_400_000;
const GB = 1024 ** 3;
const SYNC_EVERY = 3 * 3_600_000;
const SCORE_DAYS = 14;
const MAX_ITEMS = 5000;
const MAX_REFS = 300;

// ---- library sync ------------------------------------------------------------

export const sync: Record<'jellyfin' | 'transmission', { at: number | null; error: string | null }> = {
  jellyfin: { at: null, error: null },
  transmission: { at: null, error: null },
};
let libraryVersion = 0;

const insertLibrary = db.prepare(`
  INSERT OR REPLACE INTO library (source, ext_id, kind, name, year, season, episode, signal, why, about)
  VALUES (@source, @ext_id, @kind, @name, @year, @season, @episode, @signal, @why, @about)`);

function replaceLibrary(source: 'jellyfin' | 'transmission', entries: LibraryEntry[]) {
  db.transaction(() => {
    db.prepare('DELETE FROM library WHERE source = ?').run(source);
    for (const e of entries) insertLibrary.run({ ...e, source });
  })();
  libraryVersion++;
}

async function fetchTransmission(): Promise<LibraryEntry[]> {
  const { torrents } = await rpc<{ torrents: Array<{ hashString: string; name: string }> }>('torrent-get', { fields: ['hashString', 'name'] });
  // What the app fetched by itself says nothing about taste.
  const own = new Set((db.prepare(`SELECT DISTINCT info_hash AS h FROM choices WHERE auto = 1`).all() as Array<{ h: string }>).map((r) => r.h));
  return torrents
    .filter((t) => !own.has(t.hashString.toLowerCase()))
    .map((t) => ({ ext_id: t.hashString.toLowerCase(), kind: 'torrent' as const, name: t.name, year: null, season: null, episode: null, signal: 0.5, why: null, about: null }));
}

/** Refreshes what Jellyfin and Transmission hold. On failure the last good copy stays in use. */
export async function syncLibrary(): Promise<void> {
  const one = async (source: 'jellyfin' | 'transmission', on: boolean, load: () => Promise<LibraryEntry[]>) => {
    try {
      replaceLibrary(source, on ? await load() : []);
      sync[source] = { at: on ? Date.now() : null, error: null };
      if (on) log('Picks', 'info', 'library read', { about: source === 'jellyfin' ? 'Jellyfin' : 'Transmission' });
    } catch (e) {
      sync[source].error = (e as Error).message;
      log('Picks', 'error', (e as Error).message, { about: source === 'jellyfin' ? 'Jellyfin' : 'Transmission' });
    }
  };
  await Promise.all([one('jellyfin', jellyfinConfigured(), fetchLibrary), one('transmission', !!getSetting('transmission_url'), fetchTransmission)]);
}

// ---- scoring -----------------------------------------------------------------

type Row = Scorable & { id: number; tags_json: string; genres_json: string | null; score: number | null; score_reason: string | null };
interface Ref {
  text: string;
  name: string;
  label: string | null;
}

const itemName = (it: { title: string; category: Category }) => cleanName(it.title, it.category).slice(0, 300);
/** Same shape as Jellyfin's `about`: the name, then genres when known. */
const itemText = (it: { title: string; category: Category; genres?: string[] }) => [itemName(it), it.genres?.join(', ')].filter(Boolean).join('. ');
const toScorable = <T extends { title: string; category: Category; info_hash: string; tags_json: string; genres_json: string | null }>(r: T) => ({
  ...r,
  tags: JSON.parse(r.tags_json) as string[],
  genres: JSON.parse(r.genres_json ?? '[]') as string[],
  title_key: titleKey(r.title, r.category, r.info_hash),
});
const yieldNow = () => new Promise<void>((r) => setImmediate(r));

let state: { stamp: string; profile: Profile; liked: Ref[]; disliked: Ref[]; mean: number; sd: number } | null = null;

function loadTaste(stamp: string) {
  const judged: Judged[] = decisions().map((d) => ({ ...toScorable(d), nsfw: !!d.nsfw }));
  const library = db.prepare('SELECT * FROM library').all() as LibraryEntry[];
  const passed = db
    .prepare(`SELECT i.info_hash, i.title, i.category, i.tags_json, i.origin, t.genres_json FROM items i LEFT JOIN titles t ON t.key = i.title_key WHERE i.state = 'new' ORDER BY i.id DESC LIMIT 1000`)
    .all() as Array<Omit<Row, 'tags' | 'title_key'>>;

  // A torrent that was sent from here is better described by the choice than by its file name.
  const known = new Set(judged.map((j) => j.info_hash));
  const refs = (liked: boolean): Ref[] => {
    const byText = new Map<string, Ref>();
    for (const e of [...library].sort((a, b) => Math.abs(b.signal) - Math.abs(a.signal))) {
      if (byText.size >= MAX_REFS || !(liked ? e.signal > 0.2 : e.signal < 0) || known.has(e.ext_id)) continue;
      const name = e.kind === 'torrent' ? itemName({ title: e.name, category: 'Other' }) : e.name;
      byText.set(e.about ?? name, { text: e.about ?? name, name: key(name), label: e.kind === 'torrent' ? null : e.name });
    }
    let own = 0;
    for (const j of judged) {
      if (own >= MAX_REFS) break;
      if (j.liked !== liked) continue;
      const text = itemText(j);
      const name = itemName(j);
      if (byText.has(text)) continue;
      // Don't quote an NSFW title on somebody else's row.
      byText.set(text, { text, name: key(name), label: j.nsfw ? null : name.slice(0, 60) });
      own++;
    }
    return [...byText.values()];
  };
  state = { stamp, profile: buildProfile(judged, library, passed.map(toScorable)), liked: refs(true), disliked: refs(false), mean: 0, sd: 0 };
  return state;
}

type RefVec = Ref & { vec: Float32Array };
/** Mean of the three closest, ignoring the title itself: that is counted separately. */
function closest(v: Float32Array, name: string, refs: RefVec[]): { sim: number; top: RefVec | null } {
  const best: Array<[number, RefVec]> = [];
  for (const r of refs) {
    if (r.name === name) continue;
    const s = dot(v, r.vec);
    if (best.length < 3 || s > best[best.length - 1][0]) {
      best.push([s, r]);
      best.sort((a, b) => b[0] - a[0]);
      best.length = Math.min(best.length, 3);
    }
  }
  return { sim: best.length ? best.reduce((a, b) => a + b[0], 0) / best.length : 0, top: best[0]?.[1] ?? null };
}

const saveScore = db.prepare('UPDATE items SET score = ?, score_reason = ? WHERE id = ?');

/** Scores new items, or everything recent when choices, the library or the vectors changed. */
async function scoreAll(): Promise<void> {
  const version = () => `${(db.prepare(`SELECT MAX(id) AS n FROM choices WHERE action != 'open'`).get() as { n: number | null }).n}|${libraryVersion}|${(db.prepare(`SELECT COUNT(*) AS n FROM titles WHERE genres_json != '[]'`).get() as { n: number }).n}|${pickSetting('ollama_url')}|${pickSetting('ollama_model')}`;
  const stamp = version();
  const since = Date.now() - SCORE_DAYS * DAY;
  const all = (
    db
      .prepare(`SELECT i.id, i.info_hash, i.title, i.category, i.tags_json, i.origin, i.seeders, i.score, i.score_reason, t.genres_json
                FROM items i LEFT JOIN titles t ON t.key = i.title_key WHERE i.state = 'new' AND i.published_at > ? ORDER BY i.id DESC LIMIT ?`)
      .all(since, MAX_ITEMS) as Array<Omit<Row, 'tags' | 'title_key'>>
  ).map(toScorable) as Row[];

  let taste = state?.stamp === stamp ? state : loadTaste(stamp);
  let full = taste.sd === 0;
  const textOf = new Map(all.map((it) => [it.id, itemText(it)]));
  const nameOf = new Map(all.map((it) => [textOf.get(it.id)!, key(itemName(it))]));

  let vecs = new Map<string, Float32Array>();
  // Fewer liked titles than this and "similar" is mostly chance.
  const useVectors = embeddingsConfigured() && taste.liked.length >= 5;
  if (useVectors) {
    const texts = [...taste.liked.map((r) => r.text), ...taste.disliked.map((r) => r.text), ...textOf.values()];
    if ((await embedMissing(texts)) > 0) full = true;
    vecs = storedVectors(texts);
  }
  const withVec = (refs: Ref[]) => refs.flatMap((r) => (vecs.has(r.text) ? [{ ...r, vec: vecs.get(r.text)! }] : []));
  const liked = withVec(taste.liked);
  const disliked = withVec(taste.disliked);

  const raw = new Map<string, { v: number; top: RefVec | null }>();
  const compare = (text: string) => {
    let hit = raw.get(text);
    const vec = vecs.get(text);
    if (!hit && vec) {
      const up = closest(vec, nameOf.get(text)!, liked);
      const down = disliked.length >= 5 ? closest(vec, nameOf.get(text)!, disliked).sim : 0;
      raw.set(text, (hit = { v: up.sim - 0.5 * down, top: up.top }));
    }
    return hit;
  };

  const todo = full ? all : all.filter((it) => it.score === null);
  if (!todo.length) return;
  if (full && liked.length >= 5) {
    let n = 0;
    for (const t of new Set(textOf.values())) {
      compare(t);
      if (++n % 50 === 0) await yieldNow();
    }
    const vs = [...raw.values()].map((r) => r.v);
    taste.mean = vs.reduce((a, b) => a + b, 0) / (vs.length || 1);
    taste.sd = vs.length >= 20 ? Math.sqrt(vs.reduce((a, b) => a + (b - taste.mean) ** 2, 0) / vs.length) : 0;
  }
  // Marks this profile as fully applied even when there are no vectors to measure.
  const sd = taste.sd > 0 && Number.isFinite(taste.sd) ? taste.sd : null;

  for (let i = 0; i < todo.length; i += 100) {
    db.transaction(() => {
      for (const it of todo.slice(i, i + 100)) {
        const c = sd ? compare(textOf.get(it.id)!) : undefined;
        const similar: Similar | null = c ? { z: (c.v - taste.mean) / sd!, to: c.top?.label ?? null } : null;
        const s = scoreItem(it, taste.profile, similar);
        if (s.score !== it.score || s.reason !== it.score_reason) saveScore.run(s.score, s.reason, it.id);
      }
    })();
    await yieldNow();
  }
  if (!taste.sd) taste.sd = Infinity;
}

// ---- practice and auto-download ----------------------------------------------

export const MIN_JUDGED = 15;
export const MIN_RIGHT = 0.8;
const JUDGE_AFTER = 3 * DAY;

export type Outcome = 'right' | 'wrong' | 'waiting';
export interface Pick {
  id: number;
  at: number;
  item_id: number;
  info_hash: string;
  title: string;
  title_key: string;
  category: Category;
  size_bytes: number | null;
  score: number;
  reason: string | null;
  auto: number;
  outcome: Outcome;
  /** Short explanation of the outcome. */
  note: string;
  can_undo: boolean;
}

/** Compares each pick with what the user then did. Being passed over for three days counts against it. */
export function judgedPicks(limit = 300): Pick[] {
  const rows = db.prepare('SELECT * FROM picks ORDER BY id DESC LIMIT ?').all(limit) as Array<Omit<Pick, 'outcome' | 'note' | 'can_undo'>>;
  const about = db.prepare(
    `SELECT action, auto, info_hash FROM choices WHERE (info_hash = @h OR title_key = @k) AND action IN ('send', 'hide', 'undo_send', 'undo_hide') ORDER BY id`,
  );
  const lastByUser = (db.prepare(`SELECT MAX(at) AS at FROM choices WHERE auto = 0 AND action IN ('send', 'hide')`).get() as { at: number | null }).at ?? 0;
  const stillSent = db.prepare(`SELECT 1 FROM items WHERE id = ? AND state = 'sent'`);
  return rows.map((p) => {
    const final = new Map<string, { action: string; auto: number }>();
    for (const c of about.all({ h: p.info_hash, k: p.title_key }) as Array<{ action: string; auto: number; info_hash: string }>) final.set(c.info_hash, c);
    const ends = [...final.values()];
    const old = Date.now() - p.at > JUDGE_AFTER;
    const can_undo = !!p.auto && !!stillSent.get(p.item_id);
    const out = (outcome: Outcome, note: string) => ({ ...p, outcome, note, can_undo });
    if (ends.some((c) => c.action === 'undo_send' && c.auto)) return out('wrong', 'You undid it');
    if (ends.some((c) => c.action === 'send' && !c.auto)) return out('right', 'You sent it too');
    if (ends.some((c) => c.action === 'hide')) return out('wrong', 'You hid it');
    if (p.auto) return old ? out('right', 'You kept it') : out('waiting', 'Downloaded');
    // Days when the app wasn't used prove nothing.
    if (old && lastByUser > p.at + JUDGE_AFTER) return out('wrong', 'You passed on it');
    return out('waiting', 'Waiting to see what you do');
  });
}

export interface Track {
  category: AutoCategory;
  judged: number;
  right: number;
  proven: boolean;
}
export function trackRecord(picks = judgedPicks()): Track[] {
  return AUTO_CATEGORIES.map((category) => {
    // Recent form, so a good start can't carry a bad spell.
    const recent = picks.filter((p) => p.category === category && p.outcome !== 'waiting').slice(0, 30);
    const right = recent.filter((p) => p.outcome === 'right').length;
    return { category, judged: recent.length, right, proven: recent.length >= MIN_JUDGED && right / recent.length >= MIN_RIGHT };
  });
}

let autoError: string | null = null;
let autoRetryAt = 0;
export const autoStatus = () => autoError;

async function enoughSpace(size: number): Promise<boolean> {
  const dir = getSetting('download_dir') || String((await rpc('session-get', { fields: ['download-dir'] }))['download-dir'] ?? '');
  const r = await rpc('free-space', { path: dir }).catch((e: Error) => {
    throw new Error(`couldn't check free space in ${dir}: ${e.message}`);
  });
  const free = Number(r['size-bytes']);
  if (!(free >= 0)) throw new Error('Transmission did not report free space');
  return free - size >= Number(pickSetting('auto_min_free_gb')) * GB;
}

const insertPick = db.prepare(`
  INSERT OR IGNORE INTO picks (at, item_id, info_hash, title, title_key, category, size_bytes, score, reason, auto)
  VALUES (@at, @id, @info_hash, @title, @title_key, @category, @size_bytes, @score, @score_reason, @auto)`);

/** Notes what it would download, under the same limits, and downloads it only where that is on and earned. */
async function choosePicks(): Promise<void> {
  const now = Date.now();
  const rows = (
    db
      .prepare(
        `SELECT i.id, i.info_hash, i.title, i.category, i.tags_json, i.origin, i.seeders, i.size_bytes, i.score, i.score_reason, NULL AS genres_json
         FROM items i
         WHERE i.state = 'new' AND i.score >= ? AND i.created_at > ? AND i.seeders >= ? AND i.size_bytes > 0
           AND (i.category = 'Music' OR i.resolution >= ?)
           AND i.category IN (${AUTO_CATEGORIES.map(() => '?').join(',')})
           AND i.info_hash NOT IN (SELECT info_hash FROM picks)
           AND NOT ${IS_NSFW}
         ORDER BY i.score DESC, i.seeders DESC`,
      )
      .all(AUTO_SCORE, now - 2 * DAY, Number(pickSetting('auto_min_seeders')), Number(pickSetting('auto_min_resolution')), ...AUTO_CATEGORIES) as any[]
  ).map(toScorable);
  if (!rows.length) return;

  const today = db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM picks WHERE at > ?').get(now - DAY) as { n: number; bytes: number };
  const maxCount = Number(pickSetting('auto_max_per_day'));
  const maxBytes = Number(pickSetting('auto_max_gb_per_day')) * GB;
  const earned = new Set(trackRecord().filter((t) => t.proven).map((t) => t.category as string));
  const samePick = db.prepare('SELECT 1 FROM picks WHERE title_key = ?');

  for (const it of rows) {
    if (today.n >= maxCount) return;
    if (today.bytes + it.size_bytes > maxBytes) continue;
    // Only things it can name exactly: one episode or one film. Season packs are left to the user.
    if (it.category !== 'Music' && (it.title_key === it.info_hash || /:(all|\d+-\d+)$/.test(it.title_key))) continue;
    if (samePick.get(it.title_key)) continue;

    let auto = 0;
    // Read again each time: switching it off must stop the very next download.
    if (earned.has(it.category) && (autoCategories() as string[]).includes(it.category)) {
      if (now < autoRetryAt) continue;
      try {
        if (!(await enoughSpace(it.size_bytes))) {
          autoError = 'Paused: not enough free disk space';
          log('Picks', 'warn', autoError, { about: 'Auto-download' });
          autoRetryAt = now + 15 * 60_000;
          continue;
        }
        if (!(db.prepare(`SELECT 1 FROM items WHERE id = ? AND state = 'new'`).get(it.id))) continue;
        await sendItem(it.id, { auto: true });
        [autoError, autoRetryAt] = [null, 0];
        auto = 1;
      } catch (e) {
        autoError = `Paused: ${(e as Error).message}`;
        log('Picks', 'error', autoError, { about: 'Auto-download' });
        autoRetryAt = now + 15 * 60_000;
        continue;
      }
    }
    insertPick.run({ ...it, at: Date.now(), auto });
    log('Picks', 'info', auto ? 'downloaded' : 'picked for practice, not downloaded', { about: it.title });
    today.n++;
    today.bytes += it.size_bytes;
  }
}

// ---- scheduling --------------------------------------------------------------

let running: Promise<void> | null = null;
let lastSync = 0;

/** One pass: refresh the library if due, score, then pick. Overlapping calls share the pass. */
export function runPicks(opts: { sync?: boolean } = {}): Promise<void> {
  if (running && !opts.sync) return running;
  const before = (running ?? Promise.resolve()).catch(() => {});
  const pass = before.then(async () => {
    if (opts.sync || Date.now() - lastSync > SYNC_EVERY) {
      lastSync = Date.now();
      await syncLibrary();
      dropUnusedVectors();
    }
    await scoreAll();
    await choosePicks();
  });
  const tracked = pass.finally(() => {
    if (running === tracked) running = null;
  });
  running = tracked;
  return tracked;
}

export function startPicks(onError: (e: unknown) => void): () => void {
  const tick = () => void runPicks().catch(onError);
  const first = setTimeout(tick, 10_000);
  const handle = setInterval(tick, 60_000);
  return () => (clearTimeout(first), clearInterval(handle));
}
