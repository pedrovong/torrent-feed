import { db } from './db.js';

/** What the background jobs did, kept in the database so it survives restarts. Shown under Settings → Activity log. */

db.exec(`
CREATE TABLE IF NOT EXISTS log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  level TEXT NOT NULL,                         -- info | warn | error
  area TEXT NOT NULL,
  about TEXT,                                  -- the item, show or feed it is about
  nsfw INTEGER NOT NULL DEFAULT 0,             -- 1 when "about" must stay hidden unless asked for
  message TEXT NOT NULL,
  times INTEGER NOT NULL DEFAULT 1             -- repeats of the same thing in a row
);
CREATE INDEX IF NOT EXISTS idx_log_area ON log(area, id);`);

export const LOG_AREAS = ['Server', 'Feeds', 'Images', 'Titles', 'Picks', 'Translations', 'Clean-up'] as const;
export type LogArea = (typeof LOG_AREAS)[number];
export type LogLevel = 'info' | 'warn' | 'error';
export interface LogEntry {
  id: number;
  at: number;
  level: LogLevel;
  area: LogArea;
  about: string | null;
  nsfw: number;
  message: string;
  times: number;
}

const KEEP = 5000;
const SECRET = /\b((?:api_?key|token|passkey|pass(?:word)?|auth|secret|key|rss_?key|torrent_pass)=)[^&\s"')]+/gi;
/** Feed addresses often carry a key, and the log is meant to be copied and shown to others. */
export const redact = (s: string) => s.replace(SECRET, '$1•••').replace(/(\/\/)[^/\s:@]+:[^/\s@]+@/g, '$1•••@');

const last = db.prepare('SELECT * FROM log WHERE area = ? ORDER BY id DESC LIMIT 1');
const again = db.prepare('UPDATE log SET at = ?, times = times + 1 WHERE id = ?');
const insert = db.prepare('INSERT INTO log (at, level, area, about, nsfw, message) VALUES (?, ?, ?, ?, ?, ?)');
const trim = db.prepare('DELETE FROM log WHERE id <= ?');

export function log(area: LogArea, level: LogLevel, message: string, { about = null, nsfw = false }: { about?: string | null; nsfw?: boolean } = {}): void {
  try {
    const text = redact(message).slice(0, 500);
    const subject = about ? redact(about).slice(0, 300) : null;
    const prev = last.get(area) as LogEntry | undefined;
    if (prev && prev.message === text && prev.about === subject && prev.level === level) {
      again.run(Date.now(), prev.id);
      return;
    }
    const id = Number(insert.run(Date.now(), level, area, subject, nsfw ? 1 : 0, text).lastInsertRowid);
    if (id % 100 === 0) trim.run(id - KEEP);
  } catch {
    /* a job must not fail over its log, for instance when the database closes at shutdown */
  }
}

export function readLog({ area, problems, limit }: { area?: LogArea; problems?: boolean; limit: number }): LogEntry[] {
  return db
    .prepare(`SELECT * FROM log WHERE (@area IS NULL OR area = @area) AND (@problems = 0 OR level != 'info') ORDER BY at DESC, id DESC LIMIT @limit`)
    .all({ area: area ?? null, problems: problems ? 1 : 0, limit }) as LogEntry[];
}

const STOPPED = 'Stopped';
export function logStart(build: string): void {
  const prev = last.get('Server') as LogEntry | undefined;
  if (prev && prev.message !== STOPPED) log('Server', 'warn', 'The last run ended without shutting down: it crashed, or was killed, for example for using too much memory');
  log('Server', 'info', `Started, build ${build}`);
}
export const logStop = () => log('Server', 'info', STOPPED);
