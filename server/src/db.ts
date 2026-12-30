import Database from 'better-sqlite3';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { imageRule } from './imageRules.js';

export const db = new Database(path.join(DATA_DIR, 'torrent-feed.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
CREATE TABLE IF NOT EXISTS sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  url TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'rss',            -- rss | knaben
  category_default TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  interval_min INTEGER NOT NULL DEFAULT 15,
  headers_json TEXT,                           -- sent with feed requests
  detail_headers_json TEXT,                    -- sent with per-item detail page requests (cookies etc.)
  detail_headers_sites TEXT,                   -- sites that may receive them; empty means the feed's own site
  include_regex TEXT,
  exclude_regex TEXT,
  last_fetched_at INTEGER,
  last_attempt_at INTEGER,
  last_status TEXT,                            -- ok | error
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  nsfw INTEGER NOT NULL DEFAULT 0              -- clients keep image previews hidden until asked
);

CREATE TABLE IF NOT EXISTS items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  info_hash TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'Other',
  tags_json TEXT NOT NULL DEFAULT '[]',
  resolution INTEGER,                          -- 720 / 1080 / 2160 for filtering
  size_bytes INTEGER,
  seeders INTEGER NOT NULL DEFAULT 0,
  leechers INTEGER NOT NULL DEFAULT 0,
  published_at INTEGER NOT NULL,               -- epoch ms
  magnet TEXT,
  torrent_url TEXT,
  origin TEXT,                                 -- upstream tracker (e.g. "The Pirate Bay")
  details_url TEXT,
  description_html TEXT,
  details_status TEXT NOT NULL DEFAULT 'none', -- none | pending | ok | failed
  details_error TEXT,
  details_fetched_at INTEGER,
  state TEXT NOT NULL DEFAULT 'new',           -- new | sent | hidden
  sent_at INTEGER,
  client_torrent_id TEXT,
  client_owned INTEGER NOT NULL DEFAULT 0,     -- 1 when we added it, 0 when Transmission already had it
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_feed ON items(published_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_items_state ON items(state, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_items_category ON items(category, published_at DESC);

-- Other sources that also list an item (items.source_id is the one that ingested it first).
CREATE TABLE IF NOT EXISTS item_extra_sources (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  source_id INTEGER NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, source_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_item_extra_sources_source ON item_extra_sources(source_id);

-- Items deleted by pruning, so a feed that still lists them doesn't bring them back as new.
CREATE TABLE IF NOT EXISTS pruned_items (
  info_hash TEXT PRIMARY KEY,
  seen_at INTEGER NOT NULL                     -- last time a feed listed it
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS item_files (
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  path TEXT NOT NULL,
  size_bytes INTEGER
);
CREATE INDEX IF NOT EXISTS idx_item_files_item ON item_files(item_id);

CREATE TABLE IF NOT EXISTS item_images (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
  source_url TEXT NOT NULL,
  local_path TEXT,
  width INTEGER,
  height INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',      -- pending | ok | failed
  UNIQUE(item_id, source_url)
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
  title, description, content='items', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
  INSERT INTO items_fts(rowid, title, description) VALUES (new.id, new.title, COALESCE(new.description_html, ''));
END;
CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, description) VALUES ('delete', old.id, old.title, COALESCE(old.description_html, ''));
END;
CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE OF title, description_html ON items BEGIN
  INSERT INTO items_fts(items_fts, rowid, title, description) VALUES ('delete', old.id, old.title, COALESCE(old.description_html, ''));
  INSERT INTO items_fts(rowid, title, description) VALUES (new.id, new.title, COALESCE(new.description_html, ''));
END;
`);

// Columns added after the first release; CREATE TABLE IF NOT EXISTS doesn't alter existing databases.
const sourceColumns = db.pragma('table_info(sources)') as Array<{ name: string }>;
if (!sourceColumns.some((c) => c.name === 'nsfw')) db.exec('ALTER TABLE sources ADD COLUMN nsfw INTEGER NOT NULL DEFAULT 0');
if (!sourceColumns.some((c) => c.name === 'detail_headers_sites')) db.exec('ALTER TABLE sources ADD COLUMN detail_headers_sites TEXT');

// Which catalogue the text or the poster came from when it wasn't the source page (e.g. "TVmaze").
if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'details_source')) {
  db.exec('ALTER TABLE items ADD COLUMN details_source TEXT');
  db.exec('ALTER TABLE items ADD COLUMN poster_source TEXT');
  // Items opened before pages could be read properly get another try when next opened.
  db.exec(`UPDATE items SET details_status = 'none', details_error = NULL
           WHERE details_status != 'none' AND id NOT IN (SELECT item_id FROM item_images WHERE status = 'ok')`);
}

if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'client_owned')) {
  db.exec('ALTER TABLE items ADD COLUMN client_owned INTEGER NOT NULL DEFAULT 0');
}
// The feed's own label, kept so items can be filed again when the source's default category changes.
// NULL for items stored before this column existed, until a feed lists them again.
if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'feed_category')) {
  db.exec('ALTER TABLE items ADD COLUMN feed_category TEXT');
}

// 1 when a feed's label or the uploader's text rules images out (imageRules.ts). NULL for items stored
// before this column existed, until a feed lists them again with a label.
if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'images_blocked')) {
  db.exec('ALTER TABLE items ADD COLUMN images_blocked INTEGER');
}
db.function('image_rule', { deterministic: true }, (title, url, tags) => imageRule(String(title), url as string | null, String(tags ?? '')));

/** SQL for whether item `i` is NSFW: by its category, or because any source that lists it is marked so. */
export const IS_NSFW = `(i.category = 'NSFW' OR EXISTS (SELECT 1 FROM sources ns WHERE ns.nsfw
  AND (ns.id = i.source_id OR ns.id IN (SELECT source_id FROM item_extra_sources WHERE item_id = i.id))))`;

// The Pirate Bay doesn't label drawn work apart, so a missing label says nothing there.
const LABEL_UNKNOWN = `(i.images_blocked IS NULL AND COALESCE(i.details_url, '') NOT LIKE '%thepiratebay%')`;
const blocked = (unknown: string) => `(CASE image_rule(i.title, i.details_url, i.tags_json) WHEN 2 THEN 1 WHEN 1 THEN ${IS_NSFW}
  ELSE COALESCE(i.images_blocked, 0) = 1 OR (${unknown} AND ${IS_NSFW}) END)`;
/** SQL for whether item `i` must never have images: drawn adult work and anything that suggests a minor. */
export const IMAGES_BLOCKED = blocked(LABEL_UNKNOWN);
/** The same, without items whose label isn't known yet. */
export const IMAGES_SURELY_BLOCKED = blocked('0');

// One row per show or film, shared by all its releases. Filled in the background by catalogue.ts.
db.exec(`
CREATE TABLE IF NOT EXISTS titles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,                    -- as parsed from release names, e.g. "tv|blue box|"
  kind TEXT NOT NULL,                          -- tv | movie
  query TEXT NOT NULL,                         -- the name to look up
  query_year INTEGER,
  alternates_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'none',         -- none | wikipedia (still to ask there) | ok | missing | failed
  fetched_at INTEGER,
  ref TEXT,                                    -- catalogue id; two spellings of one show share it
  name TEXT,
  year INTEGER,
  source TEXT,                                 -- TVmaze | Cinemeta | Wikipedia
  rating REAL,
  genres_json TEXT NOT NULL DEFAULT '[]',
  cast_json TEXT NOT NULL DEFAULT '[]',
  poster INTEGER NOT NULL DEFAULT 0,           -- 1 when images/title-<id>-poster.webp exists
  backdrop INTEGER NOT NULL DEFAULT 0,
  color TEXT                                   -- "h s" of the artwork's main colour
);
CREATE INDEX IF NOT EXISTS idx_titles_ref ON titles(ref);
`);
if (!(db.pragma('table_info(items)') as Array<{ name: string }>).some((c) => c.name === 'title_key')) {
  db.exec(`ALTER TABLE items ADD COLUMN title_key TEXT;
           ALTER TABLE items ADD COLUMN season INTEGER;
           ALTER TABLE items ADD COLUMN episode TEXT;
           ALTER TABLE items ADD COLUMN parsed_v INTEGER NOT NULL DEFAULT 0;`);
}
db.exec('CREATE INDEX IF NOT EXISTS idx_items_title ON items(title_key)');
if (!(db.pragma('table_info(titles)') as Array<{ name: string }>).some((c) => c.name === 'summary')) {
  db.exec('ALTER TABLE titles ADD COLUMN summary TEXT'); // sanitized HTML
  // Look everything up again: for the summary, and because most films were given up on while Wikipedia was refusing us.
  db.exec(`UPDATE titles SET status = 'none'`);
}

// Films used to come from Wikipedia alone: look them up again, keeping what is shown until then.
if ((db.pragma('user_version', { simple: true }) as number) < 1) {
  db.exec(`UPDATE titles SET status = 'none' WHERE kind = 'movie'`);
  db.pragma('user_version = 1');
}
/** After a new source of images: NSFW items without one, or with only a performer's photo, are read again when next opened. */
export function rereadNsfw(): void {
  db.exec(`UPDATE items AS i SET details_status = 'none' WHERE details_status IN ('ok', 'failed') AND ${IS_NSFW}
           AND (i.poster_source IS NOT NULL OR NOT EXISTS (SELECT 1 FROM item_images m WHERE m.item_id = i.id AND m.status = 'ok'))`);
}
if ((db.pragma('user_version', { simple: true }) as number) < 2) {
  rereadNsfw();
  db.pragma('user_version = 2');
}
// More names are recognised in titles, and pictures behind links are found.
if ((db.pragma('user_version', { simple: true }) as number) < 3) {
  rereadNsfw();
  db.pragma('user_version = 3');
}
// Fetching ahead used to be off by default and to skip NSFW items; now the owner wants it on.
if ((db.pragma('user_version', { simple: true }) as number) < 4) {
  db.exec(`DELETE FROM settings WHERE key = 'prefetch_details'`);
  db.pragma('user_version = 4');
}

// A crash mid-fetch must not leave details stuck as pending forever.
db.prepare(`UPDATE items SET details_status = 'none' WHERE details_status = 'pending'`).run();

// ---- settings helpers -------------------------------------------------------

export const SETTING_DEFAULTS: Record<string, string> = {
  transmission_url: '',
  transmission_user: '',
  transmission_password: '',
  download_dir: '',
  start_paused: '0',
  prune_days: '30',
  auto_prune: '0',
  prefetch_details: '1',
  stashdb_key: '',
  translate: '1',
};

export function getSetting(key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined;
  return row?.value ?? SETTING_DEFAULTS[key] ?? '';
}

export function setSetting(key: string, value: string) {
  db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
}
