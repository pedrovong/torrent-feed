import * as cheerio from 'cheerio';
import { sanitizeDescription } from './detailParser.js';
import type { Category } from './normalize.js';
import { safeFetch } from './safeFetch.js';
import { RateLimited, wikipedia } from './wikimedia.js';

/**
 * Works out which show or film a release is, and asks open catalogues about it
 * (TVmaze, Wikipedia; no keys). catalogue.ts keeps the answers.
 */

export interface Release {
  kind: 'tv' | 'movie';
  name: string;
  year: number | null;
  season: number | null;
  episode: number | null;
  /** Last episode when the release covers a range. */
  episode_end: number | null;
}

export interface TitleInfo {
  description_html: string;
  image_urls: string[];
  source: string;
}

/** Feeds sometimes escape titles twice, leaving "Minions &amp; Monsters". */
const decode = (s: string) => s.replace(/&(?:#\d+|#x[\da-f]+|[a-z]+\d*);/gi, (e) => cheerio.load(e).text());

const SEASON_SUFFIX = /\s+(?:(\d{1,2})(?:st|nd|rd|th)\s+season|season\s+(\d{1,2})|s(\d{1,2}))$/i;

const tidy = (s: string) =>
  s
    .replace(/^(\s*\[[^\]]*\]\s*)+/, '')
    .replace(/^\s*www\.\S+\s+-\s+/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/^[-\s]+|[([{\-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Returns null unless the title clearly names an episode, a season or a dated film. */
export function parseRelease(raw: string, category: Category): Release | null {
  const title = decode(raw);
  const episodic = category === 'TV' || category === 'Anime';
  const ep = /^(.+?)[\s._\-([]+(?:s(\d{1,2})(?:[\s._-]*e(\d{1,4}))?|(\d{1,2})x(\d{2,3})|season[\s._]+(\d{1,2}))(?![a-z\d])/i.exec(title);
  if (ep && (episodic || ep[3] || ep[5])) {
    let name = tidy(ep[1]);
    const y = /^(.+?)[\s(]+((?:19|20)\d{2})\)?$/.exec(name);
    if (y) name = tidy(y[1]);
    if (!name) return null;
    const rest = title.slice(ep[0].length);
    // "Show S02 / Other name - 25 [1080p]" puts the number after the season.
    const number = ep[3] ?? ep[5] ?? /\s-\s(\d{1,4})(?:v\d)?(?=\s*(?:[([]|$))/.exec(rest)?.[1];
    const end = ep[3] ? /^\s?-\s?e?(\d{1,4})(?![a-z\d])/i.exec(rest)?.[1] : undefined;
    return {
      kind: 'tv',
      name,
      year: y ? Number(y[2]) : null,
      season: Number(ep[2] ?? ep[4] ?? ep[6]),
      episode: number ? Number(number) : null,
      episode_end: end && Number(end) > Number(number) ? Number(end) : null,
    };
  }
  // Fansub numbering: "[Group] Show - 12 [1080p]", or "[Group] Show (01-24)" for a batch.
  const fansub = /^\[[^\]]+\]\s*(.+?)\s+-\s+(\d{1,4})(?:v\d)?(?=\s*(?:[([]|$))/i.exec(title) ?? /^\[[^\]]+\]\s*(.+?)\s+\((\d{1,4})-(\d{1,4})\)/.exec(title);
  if (fansub && tidy(fansub[1])) {
    const name = tidy(fansub[1]);
    const suffix = SEASON_SUFFIX.exec(name);
    const season = suffix ? Number(suffix[1] ?? suffix[2] ?? suffix[3]) : null;
    return { kind: 'tv', name: name.replace(SEASON_SUFFIX, ''), year: null, season, episode: Number(fansub[2]), episode_end: fansub[3] ? Number(fansub[3]) : null };
  }
  if (category !== 'Movies') return null;
  // The last year wins, so "Blade Runner 2049 2017" keeps 2049 in the name.
  const years = [...title.matchAll(/(?<=[\s._([-])(?:19|20)\d{2}(?=$|[\s._)\]-])/g)].filter((m) => Number(m[0]) <= new Date().getFullYear() + 1);
  const m = years.at(-1);
  const name = m && tidy(title.slice(0, m.index));
  return name ? { kind: 'movie', name, year: Number(m[0]), season: null, episode: null, episode_end: null } : null;
}

const JUNK = /[\s._([-]+(?:2160p|1440p|1080[pi]|720p|576p|480p|4k|uhd|web[-. ]?(?:dl|rip)|blu-?ray|b[dr]rip|dvd(?:rip|5|9)?|hdtv|remux|x26[45]|h\.?26[45]|hevc|avc|av1|xvid|flac|mp3|aac|320[_ ]?kbps|repack|proper|multi)(?![a-z\d])[\s\S]*$/i;

/** A readable name for releases that aren't an episode or a dated film: drops group tags and encoding details. */
export function cleanTitle(raw: string): string {
  const title = decode(raw);
  const noGroup = title.replace(/^(?:\s*\[[^\]]*\]\s*)+(?=\S)/, '');
  const cut = noGroup.replace(JUNK, '');
  // Dots stand for spaces only when the name has no spaces of its own.
  const spaced = /\s/.test(cut.trim()) ? cut.replace(/_+/g, ' ') : cut.replace(/[._]+/g, ' ');
  const out = spaced
    .replace(/\s*(?:\[[^\]]*\]|【[^】]*】)/g, ' ')
    .replace(/[\s\-–|/([{]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return out.length > 1 ? out : title.trim();
}

/** Other names a release lists for the same show, e.g. "(Ao no Hako, Multi-Subs)". */
export function alternateNames(title: string): string[] {
  const inside = [...title.matchAll(/\(([^()]+)\)|\[([^[\]]+)\]/g)].flatMap((m) => (m[1] ?? m[2]).split(/\s*[,;]\s*/));
  return [...new Set(inside.map((s) => s.replace(/\s+(?:season\s+\d+|\d(?:nd|rd|th|st)\s+season)\b.*$/i, '').trim()))]
    .filter((s) => /^[\p{L}][\p{L}\p{N}\s:'’!?.-]{4,}$/u.test(s) && !/\b(subs?|audio|dual|multi|web|raws?|batch|aac|flac|avc|hevc|bit|mp4|mkv|vostfr|french|1080p|720p)\b/i.test(s))
    .slice(0, 2);
}

export const key = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function getJson(url: string, { urgent = false, retry = true } = {}): Promise<any> {
  const paced = new URL(url).hostname === 'en.wikipedia.org';
  if (paced) await wikipedia.turn(urgent);
  // Never pass a source's saved headers here: those cookies belong to the source site.
  const res = await safeFetch(url, { headers: { accept: 'application/json', 'user-agent': 'TorrentFeed/0.1' }, maxBytes: 2 * 1024 * 1024 });
  if (res.status === 404) return null;
  // Refusals are not JSON, so the status comes before the content type.
  if (res.status === 429 && paced) {
    wikipedia.block(res.retryAfter ?? 60);
    throw new RateLimited('Wikipedia is limiting requests');
  }
  if (res.status === 429 && retry) {
    await new Promise((r) => setTimeout(r, 5000));
    return getJson(url, { urgent, retry: false });
  }
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8'));
}
export type GetJson = (url: string) => Promise<any>;

async function lookupTv(r: Release, get: GetJson): Promise<TitleInfo | null> {
  const hits = (await get(`https://api.tvmaze.com/search/shows?q=${encodeURIComponent(r.name)}`)) as Array<{ show: any }> | null;
  // The search is fuzzy, so insist on the same name: no match is better than the wrong show.
  const show = (hits ?? []).map((h) => h.show).find((s) => key(s.name) === key(r.name) && (!r.year || String(s.premiered ?? '').startsWith(String(r.year))));
  if (!show) return null;
  let html = show.summary ?? '';
  if (r.season !== null && r.episode !== null) {
    const ep = await get(`https://api.tvmaze.com/shows/${show.id}/episodebynumber?season=${r.season}&number=${r.episode}`).catch(() => null);
    if (ep?.name) html = `<p><b>${escapeHtml(ep.name)}</b></p>${ep.summary ?? ''}${html}`;
  }
  const image = show.image?.original ?? show.image?.medium;
  if (!html && !image) return null;
  return { description_html: sanitizeDescription(html), image_urls: image ? [image] : [], source: 'TVmaze' };
}

/** The film's own Wikipedia page: same name, right year, and described as a film. */
export async function findFilmPage(name: string, year: number, get: GetJson): Promise<any | null> {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2',
    generator: 'search', gsrsearch: `${name} ${year} film`, gsrlimit: '5',
    prop: 'extracts|pageimages|description', exintro: '1', explaintext: '1', exlimit: 'max',
    piprop: 'thumbnail', pithumbsize: '800', pilicense: 'any', pilimit: 'max',
  });
  const json = await get(`https://en.wikipedia.org/w/api.php?${params}`);
  // Errors and half-finished answers also arrive as a normal reply. Taking one for "no such film" would hide it for a week.
  if (!json?.batchcomplete) throw new Error(`Wikipedia gave no complete answer (${json?.error?.code ?? (Object.keys(json?.continue ?? {}).join() || 'empty')})`);
  const pages = ((json?.query?.pages ?? []) as any[]).sort((a, b) => a.index - b.index);
  // "Untitled Cliff Booth Movie": a working title, so look for the rest of it in the final one.
  const working = /^untitled (.+?)(?: (?:movie|film|project))?$/.exec(key(name))?.[1];
  const page = pages.find((p) => {
    const about = `${p.description ?? ''} ${String(p.extract ?? '').slice(0, 300)}`;
    // Release years differ by one between festivals, regions and release names.
    const yearOk = [year - 1, year, year + 1].some((y) => about.includes(String(y)));
    const title = key(String(p.title).replace(/\s*\([^)]*\)$/, ''));
    const nameOk = title === key(name) || (!!working?.includes(' ') && ` ${title} `.includes(` ${working} `));
    return nameOk && /\b(film|movie|documentary)\b/i.test(about) && yearOk;
  });
  return page?.extract ? page : null;
}

export const extractToHtml = (text: string) => text.split(/\n+/).filter(Boolean).map((p) => `<p>${escapeHtml(p)}</p>`).join('');

// Episodes and re-releases of one title arrive together; don't ask the catalogue again for each.
const cache = new Map<string, { at: number; info: TitleInfo | null }>();
const CACHE_MS = 12 * 3_600_000;
const CACHE_MAX = 500;

/** The episode's own summary, with the show's. Films need no such thing: catalogue.ts has theirs. */
export async function lookupEpisode(title: string, category: Category, get: GetJson = (url) => getJson(url)): Promise<TitleInfo | null> {
  const r = parseRelease(title, category);
  if (r?.kind !== 'tv') return null;
  const k = JSON.stringify([key(r.name), r.year, r.season, r.episode]);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
  const info = await lookupTv(r, get);
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(k, { at: Date.now(), info });
  return info;
}
