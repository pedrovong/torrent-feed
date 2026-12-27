import { startFetchingAhead } from './ahead.js';
import { db, getSetting } from './db.js';
import { assignTitle, pruneTitles, startCatalogue } from './catalogue.js';
import { log, redact } from './log.js';
import { connectError } from './safeFetch.js';
import { removeBlockedImages, removeImageFiles } from './details.js';
import { labelsBlock } from './imageRules.js';
import { fileUnder, safeRegex, type Category } from './normalize.js';
import { fetchSource, type SourceRow } from './sources/index.js';

const polling = new Set<number>();
const MAX_BACKOFF_MULT = 8;

const selectExisting = db.prepare('SELECT i.id, i.source_id, i.category, i.feed_category, s.category_default FROM items i JOIN sources s ON s.id = i.source_id WHERE i.info_hash = ?');
const insertItem = db.prepare(`
  INSERT INTO items (source_id, info_hash, title, category, feed_category, tags_json, resolution, size_bytes, seeders, leechers,
                     published_at, magnet, torrent_url, origin, details_url, description_html, images_blocked, created_at)
  VALUES (@source_id, @info_hash, @title, @category, @feed_category, @tags_json, @resolution, @size_bytes, @seeders, @leechers,
          @published_at, @magnet, @torrent_url, @origin, @details_url, @description_html, COALESCE(@images_blocked, 0), @created_at)`);
// Keeps the record fresh while feeds still list the item; returns nothing to change when it wasn't pruned.
const seenPruned = db.prepare('UPDATE pruned_items SET seen_at = ? WHERE info_hash = ?');
const insertExtraSource = db.prepare('INSERT OR IGNORE INTO item_extra_sources (item_id, source_id) VALUES (?, ?)');
const updateItem = db.prepare(`
  UPDATE items SET seeders = @seeders, leechers = @leechers,
         size_bytes = COALESCE(size_bytes, @size_bytes),
         magnet = COALESCE(magnet, @magnet),
         torrent_url = COALESCE(torrent_url, @torrent_url),
         images_blocked = CASE WHEN @images_blocked IS NULL THEN images_blocked ELSE MAX(COALESCE(images_blocked, 0), @images_blocked) END
  WHERE id = @id`);

// parsed_v = 0 has the title read again, since what counts as an episode or film depends on the category.
const setCategory = db.prepare('UPDATE items SET category = @category, feed_category = @label, parsed_v = CASE WHEN category = @category THEN parsed_v ELSE 0 END WHERE id = @id');

interface Filed {
  id: number;
  source_id: number;
  category: Category;
  feed_category: Category | null;
  category_default: string | null;
}

/** Files a known item by the label a feed gives it now. Its own source decides; others only fill in a missing label. */
function refileItem(item: Filed, label: Category, fromSource: number): void {
  const known = item.feed_category;
  let next = known;
  // Once any feed calls an item adult it stays that way.
  if (known !== 'NSFW' && label !== 'Other' && (label === 'NSFW' || fromSource === item.source_id || !known || known === 'Other')) next = label;
  else if (!known && fromSource === item.source_id) next = 'Other';
  if (!next) return;
  const category = fileUnder(next, item.category_default);
  if (next !== known || category !== item.category) setCategory.run({ id: item.id, category, label: next });
}

/** Applies a changed default category to everything the source already brought in. */
export function refileSource(sourceId: number, before: string | null, after: string | null): void {
  const rows = db.prepare('SELECT id, category, feed_category FROM items WHERE source_id = ?').all(sourceId) as Array<Pick<Filed, 'id' | 'category' | 'feed_category'>>;
  for (const r of rows) {
    // Without a stored label, Other or the old default most likely means the feed gave none.
    const label = r.feed_category ?? (r.category === before ? 'Other' : r.category);
    const category = fileUnder(label, after);
    if (category !== r.category) setCategory.run({ id: r.id, category, label: r.feed_category });
  }
}

export interface PollResult {
  ok: boolean;
  added: number;
  seen: number;
  error?: string;
}

export async function pollSource(id: number): Promise<PollResult> {
  const src = db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as SourceRow | undefined;
  if (!src) return { ok: false, added: 0, seen: 0, error: 'Source not found' };
  if (polling.has(id)) return { ok: false, added: 0, seen: 0, error: 'Already polling' };
  polling.add(id);
  const now = Date.now();
  try {
    const items = await fetchSource(src);
    const include = safeRegex(src.include_regex);
    const exclude = safeRegex(src.exclude_regex);
    let added = 0;
    let seen = 0;

    db.transaction(() => {
      // Read again: it may have been changed while the feed was loading.
      const categoryDefault = (db.prepare('SELECT category_default FROM sources WHERE id = ?').get(src.id) as Pick<SourceRow, 'category_default'> | undefined)?.category_default ?? null;
      for (const it of items) {
        if (include && !include.test(it.title)) continue;
        if (exclude && exclude.test(it.title)) continue;
        seen++;
        const row = { ...it, category: fileUnder(it.category, categoryDefault), feed_category: it.category, source_id: src.id, tags_json: JSON.stringify(it.tags), images_blocked: labelsBlock(it.labels, it.category === 'NSFW' || categoryDefault === 'NSFW' || !!src.nsfw), created_at: now };
        const existing = selectExisting.get(it.info_hash) as Filed | undefined;
        if (existing) {
          updateItem.run({ ...row, id: existing.id });
          refileItem(existing, it.category, src.id);
          if (existing.source_id !== src.id) insertExtraSource.run(existing.id, src.id);
        } else if (!seenPruned.run(now, it.info_hash).changes) {
          const newId = Number(insertItem.run(row).lastInsertRowid);
          assignTitle(newId, it.title, row.category);
          added++;
        }
      }
      const count = (db.prepare('SELECT COUNT(*) AS n FROM items WHERE source_id = ?').get(src.id) as { n: number }).n;
      db.prepare(
        `UPDATE sources SET last_fetched_at = ?, last_attempt_at = ?, last_status = 'ok', last_error = NULL, fail_count = 0, item_count = ? WHERE id = ?`,
      ).run(now, now, count, src.id);
    })();

    startCatalogue();
    log('Feeds', 'info', `${seen} item${seen === 1 ? '' : 's'} listed, ${added} new`, { about: src.name });
    return { ok: true, added, seen };
  } catch (e) {
    const msg = redact(connectError(e as Error)).slice(0, 300);
    db.prepare(`UPDATE sources SET last_attempt_at = ?, last_status = 'error', last_error = ?, fail_count = fail_count + 1 WHERE id = ?`).run(now, msg, src.id);
    log('Feeds', 'error', msg, { about: src.name });
    return { ok: false, added: 0, seen: 0, error: msg };
  } finally {
    polling.delete(id);
  }
}

export function dueAt(src: SourceRow): number {
  const mult = Math.min(2 ** src.fail_count, MAX_BACKOFF_MULT);
  return (src.last_attempt_at ?? 0) + src.interval_min * 60_000 * mult;
}

export function nextPollAt(): number | null {
  const rows = db.prepare('SELECT * FROM sources WHERE enabled = 1').all() as SourceRow[];
  if (!rows.length) return null;
  return Math.min(...rows.map((r) => (r.last_attempt_at ? dueAt(r) : Date.now())));
}

export async function pollAll(): Promise<PollResult[]> {
  const rows = db.prepare('SELECT id FROM sources WHERE enabled = 1').all() as Array<{ id: number }>;
  return Promise.all(rows.map((r) => pollSource(r.id)));
}

export function startScheduler(): () => void {
  const tick = async () => {
    const rows = db.prepare('SELECT * FROM sources WHERE enabled = 1').all() as SourceRow[];
    const now = Date.now();
    for (const r of rows) if (now >= dueAt(r)) void pollSource(r.id);
  };
  startCatalogue();
  removeBlockedImages();
  const autoPrune = () => {
    if (getSetting('auto_prune') === '1') prune(Number(getSetting('prune_days')));
  };
  const timers = [setInterval(tick, 30_000), setInterval(autoPrune, 6 * 3_600_000), setInterval(removeBlockedImages, 3_600_000), setTimeout(tick, 2_000), setTimeout(autoPrune, 60_000)];
  const stopAhead = startFetchingAhead();
  return () => {
    stopAhead();
    timers.forEach((t) => clearTimeout(t));
  };
}

const PRUNED_RECORD_DAYS = 90;

/** Deletes old items, except ones that were sent to the client (also if hidden since). */
export function prune(olderThanDays: number): number {
  const now = Date.now();
  const cutoff = now - olderThanDays * 86_400_000;
  const old = 'published_at < ? AND sent_at IS NULL';
  const { imgs, deleted } = db.transaction(() => {
    const imgs = db.prepare(`SELECT local_path FROM item_images WHERE item_id IN (SELECT id FROM items WHERE ${old})`).all(cutoff) as Array<{ local_path: string | null }>;
    db.prepare(`INSERT OR REPLACE INTO pruned_items (info_hash, seen_at) SELECT info_hash, ? FROM items WHERE ${old}`).run(now, cutoff);
    const deleted = db.prepare(`DELETE FROM items WHERE ${old}`).run(cutoff).changes;
    // No feed has listed these for a long time, so there is nothing left to keep out.
    db.prepare('DELETE FROM pruned_items WHERE seen_at < ?').run(now - PRUNED_RECORD_DAYS * 86_400_000);
    return { imgs, deleted };
  })();
  removeImageFiles(imgs);
  pruneTitles();
  if (deleted) log('Clean-up', 'info', `Deleted ${deleted} item${deleted === 1 ? '' : 's'} older than ${olderThanDays} days`);
  return deleted;
}
