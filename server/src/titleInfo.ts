import { sanitizeDescription } from './detailParser.js';
import type { Category } from './normalize.js';
import { safeFetch } from './safeFetch.js';

/**
 * Fallback for blocked or empty detail pages: work out which show or film a release is
 * and take the summary and poster from an open catalogue (TVmaze, Wikipedia; no keys).
 */

export interface Release {
  kind: 'tv' | 'movie';
  name: string;
  year: number | null;
  season: number | null;
  episode: number | null;
}

export interface TitleInfo {
  description_html: string;
  image_urls: string[];
  source: string;
}

const tidy = (s: string) =>
  s
    .replace(/^(\s*\[[^\]]*\]\s*)+/, '')
    .replace(/^\s*www\.\S+\s+-\s+/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/^[-\s]+|[([{\-\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Returns null unless the title clearly names an episode, a season or a dated film. */
export function parseRelease(title: string, category: Category): Release | null {
  const ep = /^(.+?)[\s._\-([]+(?:s(\d{1,2})(?:[\s._-]*e(\d{1,3}))?|(\d{1,2})x(\d{2,3})|season[\s._]+(\d{1,2}))(?![a-z\d])/i.exec(title);
  if (ep && (category === 'TV' || ep[3] || ep[5])) {
    let name = tidy(ep[1]);
    const y = /^(.+?)[\s(]+((?:19|20)\d{2})\)?$/.exec(name);
    if (y) name = tidy(y[1]);
    if (!name) return null;
    return { kind: 'tv', name, year: y ? Number(y[2]) : null, season: Number(ep[2] ?? ep[4] ?? ep[6]), episode: ep[3] ?? ep[5] ? Number(ep[3] ?? ep[5]) : null };
  }
  // Fansub numbering: "[Group] Show - 12 [1080p]".
  const fansub = /^\[[^\]]+\]\s*(.+?)\s+-\s+\d{1,4}(?:v\d)?(?=\s*(?:[([]|$))/i.exec(title);
  if (fansub && tidy(fansub[1])) return { kind: 'tv', name: tidy(fansub[1]), year: null, season: null, episode: null };
  if (category !== 'Movies') return null;
  // The last year wins, so "Blade Runner 2049 2017" keeps 2049 in the name.
  const years = [...title.matchAll(/(?<=[\s._([-])(?:19|20)\d{2}(?=$|[\s._)\]-])/g)].filter((m) => Number(m[0]) <= new Date().getFullYear() + 1);
  const m = years.at(-1);
  const name = m && tidy(title.slice(0, m.index));
  return name ? { kind: 'movie', name, year: Number(m[0]), season: null, episode: null } : null;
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

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function getJson(url: string, retry = true): Promise<any> {
  // Never pass a source's saved headers here: those cookies belong to the source site.
  const res = await safeFetch(url, { headers: { accept: 'application/json', 'user-agent': 'TorrentFeed/0.1' }, maxBytes: 2 * 1024 * 1024, acceptType: (t) => t.includes('json') });
  if (res.status === 404) return null;
  if (res.status === 429 && retry) {
    await new Promise((r) => setTimeout(r, 5000));
    return getJson(url, false);
  }
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8'));
}
type GetJson = (url: string) => Promise<any>;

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

async function lookupMovie(r: Release, get: GetJson): Promise<TitleInfo | null> {
  const params = new URLSearchParams({
    action: 'query', format: 'json', formatversion: '2',
    generator: 'search', gsrsearch: `${r.name} ${r.year} film`, gsrlimit: '5',
    prop: 'extracts|pageimages|description', exintro: '1', explaintext: '1', exlimit: 'max',
    piprop: 'thumbnail', pithumbsize: '800', pilicense: 'any', pilimit: 'max',
  });
  const json = await get(`https://en.wikipedia.org/w/api.php?${params}`);
  const pages = ((json?.query?.pages ?? []) as any[]).sort((a, b) => a.index - b.index);
  const page = pages.find((p) => {
    const about = `${p.description ?? ''} ${String(p.extract ?? '').slice(0, 300)}`;
    // Release years differ by one between festivals, regions and release names.
    const yearOk = [r.year! - 1, r.year!, r.year! + 1].some((y) => about.includes(String(y)));
    return key(String(p.title).replace(/\s*\([^)]*\)$/, '')) === key(r.name) && /\b(film|movie|documentary)\b/i.test(about) && yearOk;
  });
  if (!page?.extract) return null;
  const html = String(page.extract).split(/\n+/).filter(Boolean).map((p) => `<p>${escapeHtml(p)}</p>`).join('');
  return { description_html: html, image_urls: page.thumbnail?.source ? [page.thumbnail.source] : [], source: 'Wikipedia' };
}

// Episodes and re-releases of one title arrive together; don't ask the catalogue again for each.
const cache = new Map<string, { at: number; info: TitleInfo | null }>();
const CACHE_MS = 12 * 3_600_000;
const CACHE_MAX = 500;

export async function lookupTitle(title: string, category: Category, get: GetJson = getJson): Promise<TitleInfo | null> {
  const r = parseRelease(title, category);
  if (!r) return null;
  const k = JSON.stringify([r.kind, key(r.name), r.year, r.season, r.episode]);
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.info;
  const info = await (r.kind === 'tv' ? lookupTv(r, get) : lookupMovie(r, get));
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(k, { at: Date.now(), info });
  return info;
}
