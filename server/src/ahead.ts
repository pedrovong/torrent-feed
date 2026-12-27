import fs from 'node:fs';
import { IMAGES_DIR } from './config.js';
import { db, getSetting, IMAGES_BLOCKED, IS_NSFW } from './db.js';
import { backgroundIdle, backgroundItem, enqueueDetails } from './details.js';
import { log } from './log.js';
import { stashPausedUntil } from './stashdb.js';

/** Fetches descriptions and images for the feed's items before anyone opens them, one at a time. */

const EVERY_MS = 5000; // at most, so the sites asked see a trickle
const DAYS = 7; // what the feed shows
const RETRY_MS = 24 * 3_600_000;
const MIN_FREE_BYTES = 2 * 1024 ** 3;

const WAITING = `FROM items i WHERE i.state != 'hidden' AND i.published_at > @since
  AND (i.details_status = 'none' OR (i.details_status IN ('ok', 'failed') AND i.details_fetched_at < @retry AND (i.details_error IS NOT NULL OR ${IS_NSFW})
       AND NOT EXISTS (SELECT 1 FROM item_images m WHERE m.item_id = i.id AND m.status = 'ok')))
  AND NOT ${IMAGES_BLOCKED}`;
// While StashDB is refusing us, NSFW items keep their turn and the others go on.
const next = db.prepare(`SELECT i.id ${WAITING} AND (@nsfw OR NOT ${IS_NSFW}) ORDER BY i.details_status = 'none' DESC, i.published_at DESC LIMIT 1`).pluck();
const count = db.prepare(`SELECT COUNT(*) ${WAITING}`).pluck();
const leftOut = db.prepare(`SELECT COUNT(*) FROM items i WHERE i.state != 'hidden' AND i.published_at > ? AND ${IMAGES_BLOCKED}`).pluck();
const times = () => ({ since: Date.now() - DAYS * 86_400_000, retry: Date.now() - RETRY_MS });

/** How many items still have to be fetched, or null when this is turned off. */
export const aheadWaiting = () => (getSetting('prefetch_details') === '1' ? (count.get(times()) as number) : null);

let lowDisk = false;

export function fetchNextAhead(): void {
  if (getSetting('prefetch_details') !== '1' || !backgroundIdle()) return;
  const id = next.get({ ...times(), nsfw: stashPausedUntil() > Date.now() ? 0 : 1 }) as number | undefined;
  if (id === undefined) return;
  const disk = fs.statfsSync(IMAGES_DIR);
  const low = disk.bavail * disk.bsize < MIN_FREE_BYTES;
  if (low && !lowDisk) log('Images', 'error', 'Stopped fetching ahead: less than 2 GB of disk space is free');
  lowDisk = low;
  if (!low) enqueueDetails(id, { force: true });
}

/** What the task is doing right now, for the log window. */
export function aheadState(): { state: 'off' | 'low_disk' | 'working' | 'stash_paused' | 'done'; waiting: number; left_out: number; busy_s: number | null; paused_until: number | null } {
  const waiting = aheadWaiting();
  const busy = backgroundItem();
  const paused = stashPausedUntil() > Date.now() ? stashPausedUntil() : null;
  const state = waiting === null ? 'off' : lowDisk ? 'low_disk' : !waiting && !busy ? 'done' : paused ? 'stash_paused' : 'working';
  return { state, waiting: waiting ?? 0, left_out: leftOut.get(times().since) as number, busy_s: busy && Math.round((Date.now() - busy.since) / 1000), paused_until: paused };
}

export function startFetchingAhead(): () => void {
  const timer = setInterval(() => {
    try {
      fetchNextAhead();
    } catch (e) {
      log('Images', 'error', `Couldn't start the next item: ${(e as Error).message}`);
    }
  }, EVERY_MS);
  return () => clearInterval(timer);
}
