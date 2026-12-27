import { key, parseRelease } from '../titleInfo.js';
import type { Category } from '../normalize.js';
import { showKey, titleKey } from './store.js';

/**
 * Turns past choices into a 0-100 match score with a one-line reason. Pure functions, no
 * database or network. Three kinds of evidence are added up as log-odds:
 *   1. the show or film itself (choices and Jellyfin history),
 *   2. habits: category, site, quality and words that are commoner in what was sent,
 *   3. similarity in meaning, from the embedding model, when there is one.
 */

export interface Scorable {
  info_hash: string;
  title: string;
  title_key: string;
  category: Category;
  tags: string[];
  origin: string | null;
  seeders?: number;
  /** Genres from the catalogue, when known. */
  genres?: string[];
}
export interface Judged extends Scorable {
  liked: boolean;
  nsfw?: boolean;
}
export interface LibraryEntry {
  /** For a torrent, its info hash. */
  ext_id: string;
  kind: 'movie' | 'series' | 'episode' | 'torrent';
  name: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  signal: number;
  why: string | null;
  about: string | null;
}
export interface Score {
  score: number;
  reason: string | null;
  /** Already in the library, or another release of it was already sent. */
  have: boolean;
}

/** A film or show at this score or above is presented as a pick. */
export const PICK_SCORE = 75;
/** Downloading by itself asks for more than being worth a look. */
export const AUTO_SCORE = 85;

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// ---- features ----------------------------------------------------------------

const NOISE = new Set(
  ('the and for with from feat vol edition complete season episode part repack proper internal multi dual audio subs sub dub web webrip webdl dl hdtv bluray bdrip brrip ' +
    'dvdrip remux x264 x265 h264 h265 hevc avc av1 aac ac3 eac3 ddp dts atmos flac mp3 kbps bit hdr uhd rip zip rar mkv mp4 avi iso amzn dsnp hmax atvp vostfr english ita eng jpn').split(' '),
);

/** The name without quality, codec and group clutter. */
export function cleanName(title: string, category: Category): string {
  const r = parseRelease(title, category);
  if (r) return r.name;
  return (
    title
      .replace(/^\s*\[\d{4}[.\-/]\d{2}[.\-/]\d{2}\]/, '')
      .replace(/\b(2160p|1080[pi]|720p|480p|4k|uhd|hdr10?|x26[45]|h\.?26[45]|hevc|av1|flac|mp3|\d{2,3}[ _-]?kbps|\d{2}[ -]?bit|web[-. ]?(dl|rip)|blu-?ray|remux)\b/gi, ' ')
      .replace(/[[\](){}]/g, ' ')
      .replace(/[._\s]+/g, ' ')
      .trim() || title
  );
}

function words(title: string, category: Category): string[] {
  const all = key(cleanName(title, category)).split(' ');
  return [...new Set(all.filter((w) => w.length > 2 && !NOISE.has(w) && !/^\d+$/.test(w)))].slice(0, 12);
}

function habits(it: Scorable): string[] {
  const f = [`cat:${it.category}`];
  if (it.origin) f.push(`site:${it.category}:${it.origin}`);
  // Quality only means something within a category.
  for (const t of it.tags) f.push(`tag:${it.category}:${t}`);
  for (const g of it.genres ?? []) f.push(`genre:${g}`);
  for (const w of words(it.title, it.category)) f.push(`word:${w}`);
  return f;
}

// ---- profile -----------------------------------------------------------------

interface ShowStats {
  sent: Set<string>;
  hidden: Set<string>;
  signal: number;
  why: string | null;
}
export interface Profile {
  shows: Map<string, ShowStats>;
  /** Title keys of everything already sent or in the library, by who holds it: LIBRARY or an info hash. */
  have: Map<string, Set<string>>;
  seasons: Set<string>;
  liked: Map<string, number>;
  hidden: Map<string, number>;
  background: Map<string, number>;
  totals: { liked: number; hidden: number; background: number };
}

const LIBRARY = 'library';

/**
 * `passedOver` is a sample of the feed as a whole. It shows what is ordinary there, so that
 * sending many 1080p releases means little if nearly everything on offer is 1080p.
 */
export function buildProfile(judged: Judged[], library: LibraryEntry[], passedOver: Scorable[]): Profile {
  const p: Profile = { shows: new Map(), have: new Map(), seasons: new Set(), liked: new Map(), hidden: new Map(), background: new Map(), totals: { liked: 0, hidden: 0, background: 0 } };
  const show = (k: string) => {
    let s = p.shows.get(k);
    if (!s) p.shows.set(k, (s = { sent: new Set(), hidden: new Set(), signal: 0, why: null }));
    return s;
  };
  const have = (k: string, by: string) => {
    if (!p.have.has(k)) p.have.set(k, new Set());
    p.have.get(k)!.add(by);
  };
  const count = (m: Map<string, number>, it: Scorable, weight = 1) => habits(it).forEach((f) => m.set(f, (m.get(f) ?? 0) + weight));

  // Hiding the other versions of something that was sent is tidying up, not a dislike.
  const sentKeys = new Set(judged.filter((j) => j.liked).map((j) => j.title_key));
  judged = judged.filter((j) => j.liked || !sentKeys.has(j.title_key));
  // Six versions hidden with one swipe are one opinion.
  const versions = new Map<string, number>();
  for (const j of judged) versions.set(j.title_key, (versions.get(j.title_key) ?? 0) + 1);

  for (const j of judged) {
    const r = parseRelease(j.title, j.category);
    if (r) show(showKey(r))[j.liked ? 'sent' : 'hidden'].add(j.title_key);
    if (j.liked) have(j.title_key, j.info_hash);
    const weight = 1 / versions.get(j.title_key)!;
    count(j.liked ? p.liked : p.hidden, j, weight);
    p.totals[j.liked ? 'liked' : 'hidden'] += weight;
  }
  for (const it of passedOver) {
    count(p.background, it);
    p.totals.background++;
  }
  for (const e of library) {
    const name = key(e.name);
    if (e.kind === 'episode') {
      have(`tv:${name}:${e.season}:${e.episode}`, LIBRARY);
      p.seasons.add(`tv:${name}:${e.season}`);
    } else if (e.kind === 'movie') {
      // Release names and libraries can disagree on the year by one.
      for (const y of e.year ? [e.year - 1, e.year, e.year + 1] : []) have(`movie:${name}:${y}`, LIBRARY);
    } else if (e.kind === 'torrent') {
      for (const c of ['Anime', 'Movies'] as const) {
        const r = parseRelease(e.name, c);
        if (!r || (c === 'Movies' && r.kind === 'tv')) continue;
        const k = titleKey(e.name, c, e.ext_id);
        have(k, e.ext_id);
        show(showKey(r)).sent.add(k);
      }
    }
    if ((e.kind === 'series' || e.kind === 'movie') && e.signal) {
      const s = show(`${e.kind === 'series' ? 'tv' : 'movie'}:${name}`);
      if (Math.abs(e.signal) > Math.abs(s.signal)) [s.signal, s.why] = [e.signal, e.why];
    }
  }
  return p;
}

// ---- scoring -----------------------------------------------------------------

/**
 * How much more often a feature was liked than its share of the feed predicts, less the same for
 * hidden. Comparing counts, not rates, keeps this near zero for a rare word that simply never came up.
 */
function logRatio(p: Profile, f: string): number {
  const everything = p.totals.liked + p.totals.hidden + p.totals.background;
  const share = ((p.liked.get(f) ?? 0) + (p.hidden.get(f) ?? 0) + (p.background.get(f) ?? 0)) / Math.max(1, everything);
  const surprise = (n: number, total: number) => Math.log((n + 1) / (total * share + 1));
  return surprise(p.liked.get(f) ?? 0, p.totals.liked) - surprise(p.hidden.get(f) ?? 0, p.totals.hidden);
}
/** Score for something nothing is known about: 1 / (1 + e) is about 27. */
const NEUTRAL = -1;

export interface Similar {
  /** Standard deviations above the feed's average likeness to what was liked. */
  z: number;
  /** The liked title it is closest to, if it may be shown. */
  to: string | null;
}

export function scoreItem(it: Scorable, p: Profile, similar: Similar | null = null): Score {
  const parts: Array<{ v: number; why: string | null; dull?: boolean }> = [];
  const r = parseRelease(it.title, it.category);

  // An episode is covered by its whole season, but not the other way round.
  const season = r?.kind === 'tv' && (r.season !== null || r.episode !== null) ? `tv:${key(r.name)}:${r.season ?? 1}` : null;
  const holders = new Set([...(p.have.get(it.title_key) ?? []), ...((season && p.have.get(`${season}:all`)) || [])]);
  const inLibrary = holders.has(LIBRARY) || (!!season && r!.episode === null && p.seasons.has(season));
  const sentOther = [...holders].some((h) => h !== LIBRARY && h !== it.info_hash);
  if (inLibrary || sentOther) return { score: 5, reason: inLibrary ? 'Already in your library' : 'You already have another release', have: true };

  if (r) {
    const s = p.shows.get(showKey(r));
    if (s) {
      const sent = s.sent.size;
      const hidden = s.hidden.size;
      if (sent) parts.push({ v: 1.2 * Math.log(1 + 2 * sent), why: r.kind === 'tv' ? sent === 1 ? "You've downloaded this show before" : `You've downloaded ${sent} episodes of this show` : null });
      if (hidden) parts.push({ v: -1.2 * Math.log(1 + 2 * hidden), why: 'You hid this before' });
      if (s.signal) parts.push({ v: 2.4 * s.signal, why: s.why });
    }
  }

  const groups: Record<string, { v: number; best: number; why: string | null }> = {};
  const limits: Record<string, number> = { cat: 0.5, site: 0.5, tag: 0.6, genre: 1, word: 1.2 };
  for (const f of habits(it)) {
    const kind = f.slice(0, f.indexOf(':'));
    const name = f.slice(f.lastIndexOf(':') + 1);
    const v = logRatio(p, f);
    const g = (groups[kind] ??= { v: 0, best: 0, why: null });
    g.v += v;
    // One send isn't "often".
    if (v > g.best && (p.liked.get(f) ?? 0) >= 1.99) {
      g.best = v;
      g.why = { cat: `You often send ${name}`, site: `You often send ${it.category} from ${name}`, tag: `You often pick ${name}`, genre: `You like ${name}`, word: `You often send “${name}”` }[kind] ?? null;
    }
  }
  for (const [kind, g] of Object.entries(groups)) parts.push({ v: clamp(g.v, -limits[kind], limits[kind]), why: g.why, dull: kind === 'tag' || kind === 'cat' || kind === 'site' });

  if (similar) parts.push({ v: clamp(0.7 * similar.z, -1.2, 1.8), why: similar.to ? `Similar to ${similar.to}` : "Similar to things you've sent" });
  if (it.seeders === 0) parts.push({ v: -0.7, why: 'No seeders' });

  const sum = parts.reduce((a, x) => a + x.v, NEUTRAL);
  const top = parts.filter((x) => (sum >= 0 ? x.v > 0.3 : x.v < -0.3) && x.why).sort((a, b) => Number(!!a.dull) - Number(!!b.dull) || Math.abs(b.v) - Math.abs(a.v))[0];
  // What it is says more than how it was encoded, so quality is the reason of last resort.
  // "You often send X" makes no sense as the reason for a low score.
  const reason = top && (sum >= 0 || /^(You hid|You stopped|No seeders)/.test(top.why!)) ? top.why : null;
  return { score: Math.round(100 / (1 + Math.exp(-sum))), reason, have: false };
}
