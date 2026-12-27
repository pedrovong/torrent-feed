import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { IMAGES_DIR } from './config.js';
import { db, IMAGES_BLOCKED, IS_NSFW } from './db.js';
import { log } from './log.js';
import type { Category } from './normalize.js';
import { safeFetch } from './safeFetch.js';
import { sanitizeDescription } from './detailParser.js';
import { findCinemetaFilm } from './cinemeta.js';
import { RateLimited } from './wikimedia.js';
import { alternateNames, cleanTitle, extractToHtml, findFilmPage, getJson, key, parseRelease, type GetJson, type Release } from './titleInfo.js';

/**
 * Names, posters and ratings for the feed. Each release is tied to a show or film when it is ingested;
 * a background worker then looks each one up once in an open catalogue and keeps the artwork here.
 */

/** Raise when parseRelease changes, so stored items are read again at the next start. */
const PARSER_VERSION = 1;
const GAP_MS = 700; // TVmaze allows 20 calls per 10 seconds; a lookup makes up to 4
const RETRY_FAILED_MS = 3_600_000;
const RETRY_MISSING_MS = 7 * 86_400_000;

type ArtKind = 'poster' | 'backdrop';
export const artFile = (titleId: number, kind: ArtKind) => path.join(IMAGES_DIR, `title-${titleId}-${kind}.webp`);

const titleKey = (r: Release) => `${r.kind}|${key(r.name)}|${r.year ?? ''}`;

const insertTitle = db.prepare('INSERT OR IGNORE INTO titles (key, kind, query, query_year, alternates_json) VALUES (?, ?, ?, ?, ?)');
const setItemTitle = db.prepare(`UPDATE items SET title_key = ?, season = ?, episode = ?, parsed_v = ${PARSER_VERSION} WHERE id = ?`);

export function assignTitle(itemId: number, title: string, category: Category): void {
  const r = parseRelease(title, category);
  // Names in scripts key() can't reduce to anything would all share one entry.
  if (!r || !key(r.name)) return void setItemTitle.run(null, null, null, itemId);
  const k = titleKey(r);
  insertTitle.run(k, r.kind, r.name, r.year, JSON.stringify(r.kind === 'tv' ? alternateNames(title) : []));
  const episode = r.episode === null ? null : r.episode_end ? `${r.episode}-${r.episode_end}` : String(r.episode);
  setItemTitle.run(k, r.season, episode, itemId);
}

function assignMissing() {
  const rows = db.prepare(`SELECT id, title, category FROM items WHERE parsed_v < ${PARSER_VERSION}`).all() as Array<{ id: number; title: string; category: Category }>;
  db.transaction(() => rows.forEach((r) => assignTitle(r.id, r.title, r.category)))();
}

// ---- what the API returns -----------------------------------------------------

/** Same show and episode, or same film. Spellings the catalogue recognises as one title are merged. */
export const GROUP_KEY = `(COALESCE(t.ref, i.title_key) || '|' || COALESCE(i.season, '') || '|' || COALESCE(i.episode, ''))`;
export const TITLE_COLUMNS = `i.title_key, i.season, i.episode, ${GROUP_KEY} AS group_key, t.id AS title_id, t.query AS title_query, t.query_year, t.kind AS title_kind,
  t.status AS title_status, t.name AS title_name, t.year AS title_year, t.source AS title_source, t.rating, t.genres_json, t.poster, t.backdrop, t.color`;

/** NSFW items carry no artwork colour, and `poster` is only sent so it can be shown on request. */
export function itemTitle(r: any) {
  const art = (kind: ArtKind) => (r[kind] ? `/api/art/${r.title_id}/${kind}` : null);
  return {
    name: r.title_name ?? r.title_query ?? cleanTitle(r.title),
    year: (r.title_kind === 'movie' ? r.title_year ?? r.query_year : null) as number | null,
    season: r.season as number | null,
    episode: r.episode as string | null,
    group: r.group_key as string | null,
    rating: r.rating as number | null,
    genres: JSON.parse(r.genres_json ?? '[]') as string[],
    catalogue: r.title_source as string | null,
    poster: art('poster'),
    backdrop: art('backdrop'),
    color: r.nsfw ? null : (r.color as string | null),
    art_pending: ['none', 'wikipedia'].includes(r.title_status) && !r.poster && !r.nsfw,
  };
}

// ---- lookups ------------------------------------------------------------------

export interface CatalogueEntry {
  ref: string;
  name: string;
  year: number | null;
  source: string;
  rating: number | null;
  genres: string[];
  cast: string[];
  summary: string | null;
  poster_url: string | null;
  backdrop_url: string | null;
}

interface TitleRow {
  id: number;
  kind: 'tv' | 'movie';
  query: string;
  query_year: number | null;
  alternates_json: string;
}

const yearOf = (date: unknown) => Number(String(date ?? '').slice(0, 4)) || null;

async function findShow(names: string[], year: number | null, get: GetJson): Promise<any | null> {
  for (const name of names) {
    const hits = ((await get(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(name)}`)) ?? []) as Array<{ show: any }>;
    const shows = hits.map((h) => h.show).filter((s) => !year || yearOf(s.premiered) === year);
    const exact = shows.find((s) => key(s.name) === key(name));
    if (exact) return exact;
    // Anime is often listed under its Japanese name, which TVmaze keeps as an alias.
    if (shows[0]) {
      const akas = ((await get(`https://api.tvmaze.com/shows/${shows[0].id}/akas`).catch(() => null)) ?? []) as Array<{ name: string }>;
      if (akas.some((a) => key(a.name) === key(name))) return shows[0];
    }
  }
  return null;
}

export async function lookupEntry(t: Pick<TitleRow, 'kind' | 'query' | 'query_year'> & { alternates: string[] }, get: GetJson = (url) => getJson(url)): Promise<CatalogueEntry | null> {
  if (t.kind === 'movie') {
    let down: unknown;
    const cinemeta = (name: string) => findCinemetaFilm(name, t.query_year!, get).catch((e) => void (down = e));
    const film = await cinemeta(t.query);
    if (film) return film;
    const page = await findFilmPage(t.query, t.query_year!, get);
    if (!page) {
      if (down) throw down; // not the same as "no such film"
      return null;
    }
    const name = String(page.title).replace(/\s*\([^)]*\)$/, '');
    // Found under another name, so Cinemeta may know it after all. That also joins it to the film's other releases.
    const renamed = key(name) !== key(t.query) && !down ? await cinemeta(name) : null;
    if (renamed) return renamed;
    return { ref: `wikipedia:${page.pageid}`, name, year: t.query_year, source: 'Wikipedia', rating: null, genres: [], cast: [], summary: extractToHtml(String(page.extract)), poster_url: page.thumbnail?.source ?? null, backdrop_url: null };
  }
  const show = await findShow([t.query, ...t.alternates], t.query_year, get);
  if (!show) return null;
  const full = (await get(`https://api.tvmaze.com/shows/${show.id}?embed[]=images&embed[]=cast`).catch(() => null)) ?? show;
  const images = (full._embedded?.images ?? []) as any[];
  const backdrop = images.find((i) => i.type === 'background' && i.main) ?? images.find((i) => i.type === 'background');
  return {
    ref: `tvmaze:${show.id}`,
    name: show.name,
    year: yearOf(show.premiered),
    source: 'TVmaze',
    rating: show.rating?.average ?? null,
    genres: show.genres ?? [],
    cast: [...new Set(((full._embedded?.cast ?? []) as any[]).map((c) => c.person?.name).filter(Boolean))].slice(0, 6) as string[],
    summary: show.summary ? sanitizeDescription(show.summary) : null,
    poster_url: show.image?.original ?? show.image?.medium ?? null,
    backdrop_url: backdrop?.resolutions?.original?.url ?? null,
  };
}

/** Hue and saturation of the most common strong colour, or null for near-grey artwork. */
export async function mainColor(image: Buffer): Promise<string | null> {
  const { data, info } = await sharp(image).resize(48, 48, { fit: 'fill' }).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
  const bins = Array.from({ length: 24 }, () => ({ w: 0, x: 0, y: 0, s: 0 }));
  for (let i = 0; i < data.length; i += info.channels) {
    const [r, g, b] = [data[i] / 255, data[i + 1] / 255, data[i + 2] / 255];
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    const s = max ? d / max : 0;
    if (max < 0.15 || s < 0.2) continue;
    const h = (60 * (max === r ? (g - b) / d : max === g ? (b - r) / d + 2 : (r - g) / d + 4) + 360) % 360;
    const bin = bins[Math.floor(h / 15) % 24];
    const w = s * max;
    bin.w += w;
    bin.x += w * Math.cos((h * Math.PI) / 180);
    bin.y += w * Math.sin((h * Math.PI) / 180);
    bin.s += w * s;
  }
  const top = bins.reduce((a, b) => (b.w > a.w ? b : a));
  if (top.w < 20) return null;
  return `${Math.round((Math.atan2(top.y, top.x) * 180) / Math.PI + 360) % 360} ${Math.round((top.s / top.w) * 100)}`;
}

/** Null when there is no picture; `onError` hears about one that might load another time. */
async function saveArt(titleId: number, kind: ArtKind, url: string | null, onError?: () => void): Promise<Buffer | null> {
  if (!url) return null;
  try {
    const res = await safeFetch(url, { timeoutMs: 20_000, maxBytes: 15 * 1024 * 1024, acceptType: (t) => t.startsWith('image/') && !t.includes('svg') });
    if (res.status === 404) return null;
    if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
    const out = await sharp(res.body, { limitInputPixels: 50_000_000 })
      .rotate()
      .resize(kind === 'poster' ? { width: 480, withoutEnlargement: true } : { width: 1280, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toBuffer();
    fs.writeFileSync(artFile(titleId, kind), out);
    return out;
  } catch {
    onError?.();
    return null;
  }
}

/** Thrown when only Wikipedia is left to ask. Its films wait in a queue of their own, so its limit doesn't hold up the rest. */
class NeedsWikipedia extends Error {}

async function processTitle(t: TitleRow, { urgent = false, wikipedia = true } = {}) {
  const get: GetJson = async (url) => {
    if (!wikipedia && new URL(url).hostname === 'en.wikipedia.org') throw new NeedsWikipedia();
    return getJson(url, { urgent });
  };
  const entry = await lookupEntry({ ...t, alternates: JSON.parse(t.alternates_json) }, get);
  if (!entry) {
    db.prepare(`UPDATE titles SET status = 'missing', fetched_at = ? WHERE id = ?`).run(Date.now(), t.id);
    if (!urgent) log('Titles', 'info', 'not found in any catalogue', { about: t.query });
    return;
  }
  let status: 'missing' | 'failed' | 'wikipedia' = 'missing';
  const posterFrom = (url: string | null) => saveArt(t.id, 'poster', url, () => (status = 'failed'));
  let poster = await posterFrom(entry.poster_url);
  if (!poster && entry.source === 'Cinemeta') poster = await posterFrom(entry.poster_url!.replace('/medium/', '/small/')); // new films often have only this
  if (!poster && entry.source === 'Cinemeta') {
    const page = await findFilmPage(entry.name, entry.year!, get).catch((e) => void (status = e instanceof NeedsWikipedia || e instanceof RateLimited ? 'wikipedia' : 'failed'));
    poster = await posterFrom(page?.thumbnail?.source ?? null);
  }
  const backdrop = await saveArt(t.id, 'backdrop', entry.backdrop_url);
  const art = poster ?? backdrop;
  db.prepare(
    `UPDATE titles SET status = ?, summary = ?, fetched_at = ?, ref = ?, name = ?, year = ?, source = ?, rating = ?, genres_json = ?, cast_json = ?, poster = MAX(poster, ?), backdrop = MAX(backdrop, ?), color = COALESCE(?, color) WHERE id = ?`,
    // 'failed' and 'missing' bring it back later for its poster, within the hour or the week.
  ).run(poster || !entry.poster_url ? 'ok' : status, entry.summary, Date.now(), entry.ref, entry.name, entry.year, entry.source, entry.rating, JSON.stringify(entry.genres), JSON.stringify(entry.cast), poster ? 1 : 0, backdrop ? 1 : 0, art ? await mainColor(art) : null, t.id);
  // Lookups for an opened item aren't logged here: it may be an NSFW one.
  if (!urgent) log('Titles', poster ? 'info' : 'warn', `found on ${entry.source}, ${poster ? 'with' : 'without'} a poster`, { about: t.query });
}

// Titles that only NSFW items have are never looked up on their own; opening the item still does.
const nextTitle = (due: string) =>
  db.prepare(`
  SELECT t.id, t.kind, t.query, t.query_year, t.alternates_json, MAX(i.published_at) AS newest
  FROM titles t JOIN items i ON i.title_key = t.key
  WHERE ${due} AND i.state != 'hidden' AND NOT ${IS_NSFW} AND NOT ${IMAGES_BLOCKED}
  GROUP BY t.id ORDER BY t.status = 'none' DESC, t.poster, newest DESC LIMIT 1`);
const lookupDue = `(t.status = 'none' OR (t.status = 'failed' AND t.fetched_at < @failedBefore) OR (t.status = 'missing' AND t.fetched_at < @missingBefore))`;
const queues = {
  tv: nextTitle(`t.kind = 'tv' AND ${lookupDue}`),
  movie: nextTitle(`t.kind = 'movie' AND ${lookupDue}`),
  wikipedia: nextTitle(`t.status = 'wikipedia' AND @failedBefore AND @missingBefore`),
};
type Queue = keyof typeof queues;

const inFlight = new Map<string, Promise<void>>();
const RETRY_OPENED_MS = 60_000;

/** Look up the title of an item someone opened, ahead of the background ones, unless we have it already. */
export async function ensureTitle(titleKey: string | null): Promise<void> {
  if (!titleKey || process.env.CATALOGUE === '0') return;
  const t = db.prepare('SELECT id, kind, query, query_year, alternates_json, status, fetched_at FROM titles WHERE key = ?').get(titleKey) as
    | (TitleRow & { status: string; fetched_at: number | null })
    | undefined;
  const age = Date.now() - (t?.fetched_at ?? 0);
  if (!t || t.status === 'ok' || (t.status === 'missing' && age < RETRY_MISSING_MS) || (t.status === 'failed' && age < RETRY_OPENED_MS)) return;
  let job = inFlight.get(titleKey);
  if (!job) {
    job = processTitle(t, { urgent: true })
      .catch((e) => {
        if (!(e instanceof RateLimited)) markFailed(t.id);
      })
      .finally(() => inFlight.delete(titleKey));
    inFlight.set(titleKey, job);
  }
  await job;
}

const markFailed = (id: number) => db.prepare(`UPDATE titles SET status = 'failed', fetched_at = ? WHERE id = ?`).run(Date.now(), id);

const setWikipedia = db.prepare(`UPDATE titles SET status = 'wikipedia' WHERE id = ?`);

const running = new Set<Queue>();

/** Look up everything still waiting, newest first. Safe to call at any time; only one run is active. */
export function startCatalogue(): void {
  if (process.env.CATALOGUE === '0') return;
  if (!running.size) assignMissing();
  // Separately, so slow lookups don't hold up the others.
  for (const queue of Object.keys(queues) as Queue[]) void work(queue);
}

async function work(queue: Queue): Promise<void> {
  if (running.has(queue)) return;
  running.add(queue);
  try {
    let failures = 0;
    for (;;) {
      const now = Date.now();
      const t = queues[queue].get({ failedBefore: now - RETRY_FAILED_MS, missingBefore: now - RETRY_MISSING_MS }) as TitleRow | undefined;
      if (!t) break;
      try {
        await processTitle(t, { wikipedia: queue !== 'movie' });
        failures = 0;
      } catch (e) {
        if (e instanceof NeedsWikipedia) {
          setWikipedia.run(t.id);
          failures = 0;
        } else if (e instanceof RateLimited) {
          log('Titles', 'warn', 'is limiting requests; waiting', { about: 'Wikipedia' });
        } else {
          // A refusal says nothing about this title: it stays first in line until we are let in again.
          failures++;
          markFailed(t.id);
          log('Titles', 'warn', `lookup failed: ${(e as Error).message}`, { about: t.query });
        }
      }
      if (queue === 'movie') void work('wikipedia');
      // Ease off when a catalogue is refusing us or down, instead of failing the whole list in one go.
      await new Promise((r) => setTimeout(r, failures ? Math.min(5_000 * 2 ** failures, 120_000) : GAP_MS));
    }
  } catch {
    /* the database closed under us at shutdown */
  } finally {
    running.delete(queue);
  }
}

/** Forget shows and films no item refers to any more, with their artwork. */
export function pruneTitles(): void {
  const gone = db.prepare('DELETE FROM titles WHERE key NOT IN (SELECT title_key FROM items WHERE title_key IS NOT NULL) RETURNING id').all() as Array<{ id: number }>;
  for (const { id } of gone) for (const kind of ['poster', 'backdrop'] as const) fs.rmSync(artFile(id, kind), { force: true });
}
