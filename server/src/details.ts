import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { IMAGES_DIR } from './config.js';
import { db, IMAGES_BLOCKED, IMAGES_SURELY_BLOCKED, IS_NSFW } from './db.js';
import { extractImageUrls, htmlToParagraphs, looksLikeBotChallenge, parseDetailPage, pictureLinks, pictureOnPage, sanitizeDescription, saysMoreThanTitle, type ParsedDetails } from './detailParser.js';
import { textBlocks } from './imageRules.js';
import { safeFetch } from './safeFetch.js';
import { findPerformers } from './performers.js';
import { findOnStash, stashConfigured } from './stashdb.js';
import { log } from './log.js';
import { fetchPirateBay, pirateBayId } from './pirateBay.js';
import { detailHeaderSites, parseHeaders } from './sources/index.js';
import type { Category } from './normalize.js';
import { artFile, ensureTitle } from './catalogue.js';
import { lookupEpisode } from './titleInfo.js';
import { filesFromTorrent } from './torrentFile.js';

interface ItemForDetails {
  id: number;
  title: string;
  info_hash: string;
  title_key: string | null;
  category: Category;
  details_source: string | null;
  details_url: string | null;
  torrent_url: string | null;
  description_html: string | null;
  detail_headers_json: string | null;
  detail_headers_sites: string | null;
  source_url: string;
  nsfw: number;
  blocked: number; // no images, whatever the source
  poster_source: string | null;
}

// Opened items have a lane of their own, so they never wait for one that is fetched in the background.
interface Lane {
  queue: number[];
  running: boolean;
}
const opened: Lane = { queue: [], running: false };
const background: Lane = { queue: [], running: false };
export const backgroundIdle = () => !background.running;
let current: { id: number; since: number } | null = null;
/** What the background lane is busy with. */
export const backgroundItem = () => current;

const THIN_CHARS = 400;
const GAP_MS = 1500; // be polite to third-party sites
const MAX_IMAGES = 12; // per item
const MAX_PICTURE_PAGES = 4; // per item
const MAX_PARALLEL_IMAGES = 3; // decoding is what uses the memory

/**
 * Queue a detail fetch. Safe to call repeatedly; items already pending/ok are skipped.
 * `first` is for the item someone is looking at: it goes next, and doesn't wait for the background ones.
 */
export function enqueueDetails(itemId: number, { force = false, first = false } = {}): void {
  const row = db.prepare('SELECT details_status FROM items WHERE id = ?').get(itemId) as { details_status: string } | undefined;
  if (!row) return;
  if (first && row.details_status === 'pending') {
    for (const { queue } of [background, opened]) {
      const at = queue.indexOf(itemId);
      if (at < 0) continue;
      opened.queue.unshift(...queue.splice(at, 1));
      void drain(opened);
      break;
    }
  }
  if (row.details_status === 'pending' || (row.details_status === 'ok' && !force)) return;
  db.prepare(`UPDATE items SET details_status = 'pending', details_error = NULL WHERE id = ?`).run(itemId);
  const lane = first ? opened : background;
  if (first) lane.queue.unshift(itemId);
  else lane.queue.push(itemId);
  void drain(lane);
}

async function drain(lane: Lane) {
  if (lane.running) return;
  lane.running = true;
  const { queue } = lane;
  try {
    while (queue.length) {
      const id = queue.shift()!;
      const at = Date.now();
      const tried: string[] = [];
      if (lane === background) current = { id, since: at };
      try {
        await processItem(id, tried);
      } catch (e) {
        db.prepare(`UPDATE items SET details_status = 'failed', details_error = ?, details_fetched_at = ? WHERE id = ?`).run(
          (e as Error).message.slice(0, 300),
          Date.now(),
          id,
        );
      }
      logItem(id, lane === opened, Date.now() - at, tried);
      if (queue.length) await new Promise((r) => setTimeout(r, GAP_MS));
    }
  } finally {
    lane.running = false;
    if (lane === background) current = null;
  }
}

function logItem(id: number, wasOpened: boolean, ms: number, tried: string[]) {
  const r = db
    .prepare(
      `SELECT i.title, i.details_status, i.details_error, i.poster_source, ${IS_NSFW} AS nsfw, ${IMAGES_BLOCKED} AS blocked, COALESCE(length(i.description_html), 0) > 0 AS text,
              (SELECT COUNT(*) FROM item_images m WHERE m.item_id = i.id AND m.status = 'ok') AS ok, (SELECT COUNT(*) FROM item_images m WHERE m.item_id = i.id AND m.status = 'failed') AS failed
       FROM items i WHERE i.id = ?`,
    )
    .get(id) as { title: string; details_status: string; details_error: string | null; poster_source: string | null; nsfw: number; blocked: number; text: number; ok: number; failed: number } | undefined;
  if (!r) return;
  // Without what is in brackets: names, which would give an NSFW item away.
  const from = r.ok && r.poster_source ? ` from ${r.poster_source.replace(/ \(.*$/, '')}` : '';
  const images = r.blocked ? 'images not allowed for this item' : `${r.ok || 'no'} image${r.ok === 1 ? '' : 's'}${from}${r.failed ? `, ${r.failed} wouldn't load` : ''}`;
  const parts = [images, r.text ? 'description' : 'no description', `${(ms / 1000).toFixed(1)} s`, ...(wasOpened ? ['opened by you'] : [])];
  const names = tried.length && !r.ok ? ` (looked for: ${tried.join(', ')})` : '';
  log('Images', r.details_error ? 'warn' : 'info', parts.join(', ') + (r.details_error ? `. ${r.details_error}` : ''), { about: r.title + names, nsfw: !!r.nsfw });
}

async function fetchDetailPage(url: string, item: ItemForDetails): Promise<ParsedDetails> {
  const res = await safeFetch(url, {
    headers: { accept: 'text/html,application/xhtml+xml' },
    siteHeaders: { headers: parseHeaders(item.detail_headers_json), sites: detailHeaderSites({ url: item.source_url, detail_headers_sites: item.detail_headers_sites }) },
    maxBytes: 3 * 1024 * 1024,
    acceptType: (t) => t === '' || t.includes('html') || t.includes('xml'),
  }).catch((e: Error) => {
    throw new Error(`Detail page fetch failed: ${e.message}`);
  });
  const html = res.body.toString('utf8');
  if (looksLikeBotChallenge(res.status, html)) {
    throw new Error(`Blocked by site bot protection (HTTP ${res.status}). Add cookies under the source's detail headers.`);
  }
  if (res.status >= 400) throw new Error(`Detail page returned HTTP ${res.status}`);
  return parseDetailPage(html, res.url);
}

async function findPicture(url: string): Promise<string | null> {
  try {
    const res = await safeFetch(url, { maxBytes: 1024 * 1024, acceptType: (t) => t.includes('html') });
    return res.status < 400 ? pictureOnPage(res.body.toString('utf8'), res.url) : null;
  } catch {
    return null;
  }
}

async function processItem(id: number, tried: string[]) {
  const item = db
    .prepare(
      `SELECT i.id, i.info_hash, i.title_key, i.title, i.category, i.poster_source, i.details_source, i.details_url, i.torrent_url, i.description_html,
              s.detail_headers_json, s.detail_headers_sites, s.url AS source_url, ${IS_NSFW} AS nsfw, ${IMAGES_BLOCKED} AS blocked
       FROM items i JOIN sources s ON s.id = i.source_id WHERE i.id = ?`,
    )
    .get(id) as ItemForDetails | undefined;
  if (!item) return;
  const titleReady = item.blocked ? null : ensureTitle(item.title_key).catch(() => {});

  // A looked-up summary is stored in description_html too; only a feed's own description counts here.
  const feedHtml = item.details_source ? null : item.description_html;
  let description = feedHtml ? sanitizeDescription(feedHtml) : null;
  let imageUrls = feedHtml ? extractImageUrls(feedHtml, item.details_url ?? 'http://invalid.local/') : [];
  let files: ParsedDetails['files'] = [];
  let pageError: Error | null = null;
  let detailsSource: string | null = null;
  let posterSource: string | null = null;

  // Feeds like Nyaa's put only a one-line summary in the description; the page has the real one.
  const thin = !imageUrls.length && htmlToParagraphs(description).join('').length < THIN_CHARS;
  if (item.details_url && thin) {
    try {
      const tpbId = pirateBayId(item.details_url);
      const parsed = tpbId ? await fetchPirateBay(tpbId, item.info_hash) : { ...(await fetchDetailPage(item.details_url, item)), error: null };
      pageError = parsed.error;
      description = parsed.description_html ?? description;
      imageUrls = parsed.image_urls;
      files = parsed.files;
    } catch (e) {
      pageError = e as Error;
    }
  }

  // No saved headers here: the .torrent is often on a different site from the cookies.
  if (!files.length && item.torrent_url) {
    files = await safeFetch(item.torrent_url, { maxBytes: 5 * 1024 * 1024 })
      .then((r) => (r.status < 400 ? filesFromTorrent(r.body) : []))
      .catch(() => []);
  }

  if (item.nsfw && !item.blocked && textBlocks([htmlToParagraphs(description).join('\n'), ...files.map((f) => f.path)].join('\n'))) {
    db.prepare('UPDATE items SET images_blocked = 1 WHERE id = ?').run(id);
    item.blocked = 1;
  }
  if (item.blocked) {
    imageUrls = [];
    deleteImages(`item_id = ${item.id}`);
  }

  // Many uploaders link to an image host's pages instead of the images.
  if (!imageUrls.length && !item.blocked) {
    const found = await Promise.all(pictureLinks(description).slice(0, MAX_PICTURE_PAGES).map(findPicture));
    imageUrls = found.filter((u) => u !== null);
  }

  const hasText = saysMoreThanTitle(description, item.title);
  if (!item.blocked && (!hasText || !imageUrls.length)) {
    const info = await lookupEpisode(item.title, item.category).catch(() => null);
    if (info && !hasText && info.description_html) {
      description = info.description_html;
      detailsSource = info.source;
    }
    if (info && !imageUrls.length && info.image_urls.length) {
      imageUrls = info.image_urls;
      posterSource = info.source;
    }
  }
  await titleReady;
  const known = db.prepare('SELECT 1 FROM titles WHERE key = ? AND summary IS NOT NULL').get(item.title_key);
  const nothing = pageError && !known && !htmlToParagraphs(description).length && !imageUrls.length && !files.length;
  if (nothing && !item.nsfw) throw pageError;

  const ins = db.prepare('INSERT OR IGNORE INTO item_images(item_id, source_url) VALUES (?, ?)');
  const tx = db.transaction(() => {
    db.prepare(`UPDATE items SET description_html = ?, details_error = ?, details_source = ?, poster_source = ?, details_fetched_at = ? WHERE id = ?`).run(
      description,
      pageError?.message.slice(0, 300) ?? null,
      detailsSource,
      posterSource,
      Date.now(),
      id,
    );
    if (files.length) {
      db.prepare('DELETE FROM item_files WHERE item_id = ?').run(id);
      const insFile = db.prepare('INSERT INTO item_files(item_id, path, size_bytes) VALUES (?, ?, ?)');
      for (const f of files.slice(0, 500)) insFile.run(id, f.path, f.size_bytes);
    }
    for (const u of imageUrls.slice(0, MAX_IMAGES)) ins.run(id, u);
  });
  tx();

  const pending = db.prepare(`SELECT id, source_url FROM item_images WHERE item_id = ? AND status = 'pending'`).all(id) as Array<{ id: number; source_url: string }>;
  const todo = [...pending];
  const worker = async () => {
    for (let img = todo.shift(); img; img = todo.shift()) await cacheImage(img.id, img.source_url);
  };
  await Promise.all(Array.from({ length: MAX_PARALLEL_IMAGES }, worker));

  // Uploaders' image links are often dead; a poster beats an empty section.
  if (pending.length && !posterSource && !db.prepare(`SELECT 1 FROM item_images WHERE item_id = ? AND status = 'ok'`).get(id)) {
    const info = await lookupEpisode(item.title, item.category).catch(() => null);
    for (const u of info?.image_urls ?? []) {
      const r = ins.run(id, u);
      if (r.changes) await cacheImage(Number(r.lastInsertRowid), u);
      db.prepare('UPDATE items SET poster_source = ? WHERE id = ?').run(info!.source, id);
    }
  }

  // The title alone can be enough to find an image, so this runs even when the uploader's page was refused.
  if (item.nsfw && !item.blocked) await findNsfwImages(item, tried);
  if (nothing && !db.prepare(`SELECT 1 FROM item_images WHERE item_id = ? AND status = 'ok'`).get(id)) throw pageError;

  // Last, because the app polls until the item leaves 'pending' and would miss images that arrive later.
  db.prepare(`UPDATE items SET details_status = 'ok' WHERE id = ?`).run(id);
}

/** For an NSFW item whose uploader gave no image: the scene or its performers on StashDB, else performers on Wikidata. */
async function findNsfwImages(item: ItemForDetails, tried: string[]) {
  if (process.env.CATALOGUE === '0') return;
  const okImages = () => db.prepare(`SELECT id, source_url, local_path FROM item_images WHERE item_id = ? AND status = 'ok'`).all(item.id) as Array<{ id: number; source_url: string; local_path: string }>;
  const before = okImages();
  // `item` was read before this visit, so its poster_source says whether these were looked up last time.
  if (before.length && !item.poster_source) return;
  const setSource = db.prepare('UPDATE items SET poster_source = ? WHERE id = ?');
  if (before.length) setSource.run(item.poster_source, item.id);

  let error: Error | null = null;
  const use = async (source: string, urls: string[]) => {
    for (const u of urls) {
      db.prepare(`DELETE FROM item_images WHERE item_id = ? AND source_url = ? AND status = 'failed'`).run(item.id, u); // try it again
      const r = db.prepare('INSERT OR IGNORE INTO item_images(item_id, source_url) VALUES (?, ?)').run(item.id, u);
      if (r.changes) await cacheImage(Number(r.lastInsertRowid), u);
    }
    if (!okImages().some((m) => urls.includes(m.source_url))) {
      error ??= new Error('the image would not load');
      return false;
    }
    setSource.run(source, item.id);
    // These replace whatever an earlier visit found.
    const old = before.filter((m) => !urls.includes(m.source_url));
    for (const m of old) db.prepare('DELETE FROM item_images WHERE id = ?').run(m.id);
    removeImageFiles(old);
    return true;
  };

  if (stashConfigured()) {
    const hit = await findOnStash(item.title, undefined, tried).catch((e: Error) => void (error = e));
    if (hit && (await use(`StashDB (${hit.about})`, hit.image_urls))) return;
  }
  const people = await findPerformers(item.title).catch((e: Error) => void (error ??= e));
  if (people?.length) await use(`Wikimedia Commons (${people.map((p) => p.name).join(', ')})`, people.map((p) => p.image_url));
  // An error on record is what makes a later visit try again.
  if (error) db.prepare('UPDATE items SET details_error = COALESCE(details_error, ?) WHERE id = ?').run(`Image lookup: ${(error as Error).message}`.slice(0, 300), item.id);
}

async function cacheImage(imageId: number, url: string) {
  try {
    const res = await safeFetch(url, {
      // Wikimedia limits generic browser names sooner.
      headers: new URL(url).hostname.endsWith('.wikimedia.org') ? { 'user-agent': 'TorrentFeed/0.1' } : {},
      timeoutMs: 15000,
      maxBytes: 10 * 1024 * 1024,
      acceptType: (t) => t.startsWith('image/') && !t.includes('svg'),
    });
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
    const out = await sharp(res.body, { limitInputPixels: 50_000_000 })
      .rotate()
      .resize({ width: 1080, withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer({ resolveWithObject: true });
    const file = `${imageId}.webp`;
    fs.writeFileSync(path.join(IMAGES_DIR, file), out.data);
    db.prepare(`UPDATE item_images SET status = 'ok', local_path = ?, width = ?, height = ? WHERE id = ?`).run(file, out.info.width, out.info.height, imageId);
  } catch {
    db.prepare(`UPDATE item_images SET status = 'failed' WHERE id = ?`).run(imageId);
  }
}

function deleteImages(where: string): number {
  const rows = db.prepare(`DELETE FROM item_images WHERE ${where} RETURNING local_path`).all() as Array<{ local_path: string | null }>;
  removeImageFiles(rows);
  return rows.length;
}

/** Deletes images saved for items that must not have any, by an earlier version or before the item was recognised. */
export function removeBlockedImages(): void {
  // Items from before labels were kept get some hours in which a feed can list them again.
  const which = process.uptime() > 6 * 3600 ? IMAGES_BLOCKED : IMAGES_SURELY_BLOCKED;
  const deleted = deleteImages(`item_id IN (SELECT i.id FROM items i WHERE EXISTS (SELECT 1 FROM item_images m WHERE m.item_id = i.id) AND ${which})`);
  if (deleted) log('Clean-up', 'info', `Deleted ${deleted} saved image${deleted === 1 ? '' : 's'} of items that must not have any`);
  // Artwork of a show or film goes when only such items use it.
  const art = db
    .prepare(
      `UPDATE titles SET poster = 0, backdrop = 0, color = NULL WHERE (poster OR backdrop) AND EXISTS (SELECT 1 FROM items i WHERE i.title_key = titles.key)
       AND NOT EXISTS (SELECT 1 FROM items i WHERE i.title_key = titles.key AND NOT ${which}) RETURNING id`,
    )
    .all() as Array<{ id: number }>;
  for (const { id } of art) for (const kind of ['poster', 'backdrop'] as const) fs.rmSync(artFile(id, kind), { force: true });
}

export function removeImageFiles(imageRows: Array<{ local_path: string | null }>) {
  for (const r of imageRows) if (r.local_path) fs.rmSync(path.join(IMAGES_DIR, r.local_path), { force: true });
}
