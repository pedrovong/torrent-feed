import { db, getSetting, setSetting } from '../db.js';
import { key, parseRelease, type Release } from '../titleInfo.js';
import type { Category } from '../normalize.js';

/**
 * Tables for smart picks. None of them reference items or sources, so pruning an item or
 * deleting a source never erases what was learned from it.
 */
const firstRun = !db.prepare(`SELECT 1 FROM sqlite_master WHERE name = 'choices'`).get();
db.exec(`
CREATE TABLE IF NOT EXISTS choices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,                        -- see Action
  auto INTEGER NOT NULL DEFAULT 0,             -- 1 when about something the app downloaded by itself
  info_hash TEXT NOT NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  category TEXT NOT NULL,
  tags_json TEXT NOT NULL DEFAULT '[]',
  size_bytes INTEGER,
  seeders INTEGER,
  origin TEXT,
  genres_json TEXT NOT NULL DEFAULT '[]',       -- from the catalogue, if looked up by then
  nsfw INTEGER NOT NULL DEFAULT 0,
  score INTEGER                                -- what the app thought of it at the time
);
CREATE INDEX IF NOT EXISTS idx_choices_hash ON choices(info_hash, id);
CREATE INDEX IF NOT EXISTS idx_choices_key ON choices(title_key, id);

-- What Jellyfin and Transmission already hold. Replaced as a whole on every sync.
CREATE TABLE IF NOT EXISTS library (
  source TEXT NOT NULL,                        -- jellyfin | transmission
  ext_id TEXT NOT NULL,
  kind TEXT NOT NULL,                          -- movie | series | episode | torrent
  name TEXT NOT NULL,
  year INTEGER,
  season INTEGER,
  episode INTEGER,
  signal REAL NOT NULL DEFAULT 0,              -- above 0 liked, below 0 abandoned
  why TEXT,
  about TEXT,                                  -- genres and summary, for the embedding
  PRIMARY KEY (source, ext_id)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS embeddings (
  text TEXT NOT NULL,
  model TEXT NOT NULL,
  vec BLOB NOT NULL,
  used_at INTEGER NOT NULL,
  PRIMARY KEY (text, model)
) WITHOUT ROWID;

-- What the app would have downloaded (practice), or did (auto = 1).
CREATE TABLE IF NOT EXISTS picks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  item_id INTEGER NOT NULL,
  info_hash TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  category TEXT NOT NULL,
  size_bytes INTEGER,
  score INTEGER NOT NULL,
  reason TEXT,
  auto INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_picks_key ON picks(title_key);
`);

if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'score')) {
  db.exec('ALTER TABLE items ADD COLUMN score INTEGER');
  db.exec('ALTER TABLE items ADD COLUMN score_reason TEXT');
}

export type Action =
  | 'send'
  | 'hide'
  | 'undo_send'
  | 'undo_hide'
  | 'open'
  // Clearing away something already sent says nothing about taste.
  | 'dismiss_sent'
  | 'undo_dismiss';

/** One key per film or episode, so different releases of it are recognised as the same thing. */
export function titleKey(title: string, category: Category, infoHash: string): string {
  const r = parseRelease(title, category);
  if (!r) return infoHash;
  if (r.kind === 'movie') return `movie:${key(r.name)}:${r.year}`;
  // Without a season or episode the release can't be told apart from other episodes.
  if (r.season === null && r.episode === null) return infoHash;
  const episode = r.episode === null ? 'all' : r.episode_end ? `${r.episode}-${r.episode_end}` : r.episode;
  // Fansubs often leave the season out when there is only one.
  return `tv:${key(r.name)}:${r.season ?? 1}:${episode}`;
}

export const showKey = (r: Release) => `${r.kind}:${key(r.name)}`;

const NSFW = `(SELECT MAX(s.nsfw) FROM sources s WHERE s.id = i.source_id OR s.id IN (SELECT source_id FROM item_extra_sources WHERE item_id = i.id))`;
const GENRES = `(SELECT t.genres_json FROM titles t WHERE t.key = i.title_key)`;
const itemRow = db.prepare(`SELECT i.*, ${NSFW} AS nsfw, ${GENRES} AS genres_json FROM items i WHERE i.id = ?`);
const lastSendAuto = db.prepare(`SELECT auto FROM choices WHERE info_hash = ? AND action = 'send' ORDER BY id DESC LIMIT 1`);
const recentOpen = db.prepare(`SELECT 1 FROM choices WHERE info_hash = ? AND action = 'open' AND at > ?`);
const insertChoice = db.prepare(`
  INSERT INTO choices (at, action, auto, info_hash, title, title_key, category, tags_json, size_bytes, seeders, origin, genres_json, nsfw, score)
  VALUES (@at, @action, @auto, @info_hash, @title, @title_key, @category, @tags_json, @size_bytes, @seeders, @origin, @genres_json, @nsfw, @score)`);

function log(item: any, action: Action, auto: boolean, at = Date.now()) {
  insertChoice.run({
    at,
    action,
    auto: auto ? 1 : 0,
    info_hash: item.info_hash,
    title: item.title,
    title_key: titleKey(item.title, item.category, item.info_hash),
    category: item.category,
    tags_json: item.tags_json,
    size_bytes: item.size_bytes,
    seeders: item.seeders,
    origin: item.origin,
    genres_json: item.genres_json ?? '[]',
    nsfw: item.nsfw ? 1 : 0,
    score: item.score,
  });
}

/** Call just before the item's state changes, except for 'send', which is recorded once it succeeded. */
export function recordChoice(itemId: number, what: 'send' | 'hide' | 'restore' | 'open', auto = false): void {
  const item = itemRow.get(itemId) as any;
  if (!item) return;
  const sentByApp = () => !!(lastSendAuto.get(item.info_hash) as { auto: number } | undefined)?.auto;

  if (what === 'open') {
    if (!recentOpen.get(item.info_hash, Date.now() - 86_400_000)) log(item, 'open', false);
  } else if (what === 'send') {
    log(item, 'send', auto);
  } else if (what === 'hide') {
    if (item.state === 'hidden') return;
    log(item, item.state === 'sent' ? 'dismiss_sent' : 'hide', false);
  } else if (item.state === 'sent') {
    log(item, 'undo_send', sentByApp());
  } else if (item.state === 'hidden') {
    log(item, item.sent_at ? 'undo_dismiss' : 'undo_hide', false);
  }
}

// Start from the choices already visible in the feed's own state.
if (firstRun) {
  db.transaction(() => {
    // Hidden with a send date means it was sent first and tidied away later.
    const rows = db.prepare(`SELECT i.*, ${NSFW} AS nsfw, ${GENRES} AS genres_json FROM items i WHERE i.state IN ('sent', 'hidden') ORDER BY COALESCE(i.sent_at, i.created_at)`).all() as any[];
    for (const r of rows) log(r, r.sent_at ? 'send' : 'hide', false, r.sent_at ?? r.created_at);
  })();
}

export interface Decision {
  info_hash: string;
  title: string;
  title_key: string;
  category: Category;
  tags_json: string;
  genres_json: string;
  origin: string | null;
  nsfw: number;
  liked: boolean;
}

/**
 * Where each torrent ended up. An undone choice counts for nothing, with one exception:
 * undoing something the app sent by itself is a clear "no".
 * What the app sent itself is not evidence of taste, or it would learn from its own guesses.
 */
export function decisions(): Decision[] {
  const rows = db
    .prepare(
      `SELECT c.* FROM choices c
       JOIN (SELECT MAX(id) AS id FROM choices WHERE action IN ('send', 'hide', 'undo_send', 'undo_hide') GROUP BY info_hash) l ON l.id = c.id
       WHERE (c.action = 'send' AND c.auto = 0) OR c.action = 'hide' OR (c.action = 'undo_send' AND c.auto = 1)
       ORDER BY c.id DESC LIMIT 5000`,
    )
    .all() as Array<Decision & { action: Action }>;
  return rows.map((r) => ({ ...r, liked: r.action === 'send' }));
}

// ---- settings ----------------------------------------------------------------

export const PICK_DEFAULTS = {
  jellyfin_url: '',
  jellyfin_key: '',
  jellyfin_user: '',
  ollama_url: process.env.OLLAMA_URL ?? '',
  ollama_model: 'embeddinggemma',
  auto_categories: '[]',
  auto_max_per_day: '3',
  auto_max_gb_per_day: '30',
  auto_min_seeders: '5',
  auto_min_free_gb: '100',
  auto_min_resolution: '1080',
};
export type PickSetting = keyof typeof PICK_DEFAULTS;
export const pickSetting = (k: PickSetting) => getSetting(`picks_${k}`) || PICK_DEFAULTS[k];
export const setPickSetting = (k: PickSetting, v: string) => setSetting(`picks_${k}`, v);

/** "Other" is left out: it holds anything unrecognised, so a track record there means little. */
export const AUTO_CATEGORIES = ['TV', 'Anime', 'Movies', 'Music'] as const;
export type AutoCategory = (typeof AUTO_CATEGORIES)[number];
export function autoCategories(): AutoCategory[] {
  try {
    const v = JSON.parse(pickSetting('auto_categories'));
    return AUTO_CATEGORIES.filter((c) => Array.isArray(v) && v.includes(c));
  } catch {
    return [];
  }
}
