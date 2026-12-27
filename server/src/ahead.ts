import fs from 'node:fs';
import { IMAGES_DIR } from './config.js';
import { db, getSetting, IS_NSFW } from './db.js';
import { backgroundIdle, enqueueDetails } from './details.js';
import { DRAWN } from './performers.js';
import { stashTroubleAt } from './stashdb.js';

/** Fetches descriptions and images for the feed's items before anyone opens them, one at a time. */

const EVERY_MS = 5000; // at most, so the sites asked see a trickle
const DAYS = 7; // what the feed shows
const RETRY_MS = 24 * 3_600_000;
const PAUSE_MS = 15 * 60_000; // after StashDB refuses or fails, so that a bad hour doesn't use up everyone's turn
const MIN_FREE_BYTES = 2 * 1024 ** 3;

// Drawn adult work is only fetched by opening it: many of the characters are minors, and
// nobody should get copies of that without asking. These sites list little else as NSFW.
const DRAWN_SITES = /^https?:\/\/(?:[^/]*\.)?(?:tokyotosho\.info|nyaa\.si)\//i;
db.function('is_drawn', { deterministic: true }, (title, url) => (DRAWN.test(String(title)) || DRAWN_SITES.test(String(url ?? '')) ? 1 : 0));

const WAITING = `FROM items i WHERE i.state != 'hidden' AND i.published_at > @since
  AND (i.details_status = 'none' OR (i.details_status IN ('ok', 'failed') AND i.details_fetched_at < @retry AND (i.details_error IS NOT NULL OR ${IS_NSFW})
       AND NOT EXISTS (SELECT 1 FROM item_images m WHERE m.item_id = i.id AND m.status = 'ok')))
  AND NOT (${IS_NSFW} AND is_drawn(i.title, i.details_url))`;
const next = db.prepare(`SELECT i.id ${WAITING} ORDER BY i.details_status = 'none' DESC, i.published_at DESC LIMIT 1`).pluck();
const count = db.prepare(`SELECT COUNT(*) ${WAITING}`).pluck();
const times = () => ({ since: Date.now() - DAYS * 86_400_000, retry: Date.now() - RETRY_MS });

/** How many items still have to be fetched, or null when this is turned off. */
export const aheadWaiting = () => (getSetting('prefetch_details') === '1' ? (count.get(times()) as number) : null);

export function fetchNextAhead(): void {
  if (getSetting('prefetch_details') !== '1' || !backgroundIdle() || Date.now() - stashTroubleAt() < PAUSE_MS) return;
  const id = next.get(times()) as number | undefined;
  if (id === undefined) return;
  const disk = fs.statfsSync(IMAGES_DIR);
  if (disk.bavail * disk.bsize < MIN_FREE_BYTES) return;
  enqueueDetails(id, { force: true });
}

export function startFetchingAhead(): () => void {
  const timer = setInterval(fetchNextAhead, EVERY_MS);
  return () => clearInterval(timer);
}
