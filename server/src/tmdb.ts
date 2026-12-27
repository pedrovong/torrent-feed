import type { CatalogueEntry } from './catalogue.js';
import { getSetting } from './db.js';
import { safeFetch } from './safeFetch.js';
import { escapeHtml, key } from './titleInfo.js';

/** Films from TMDB (themoviedb.org), used when Settings holds a key. */

export class TmdbKeyRejected extends Error {
  constructor() {
    super('TMDB did not accept this key');
  }
}

const HOST = 'api.themoviedb.org';
const MIN_VOTES = 10; // below this an average says little
/** TMDB's spelling to TVmaze's, so smart picks see one genre. */
const GENRES: Record<string, string> = { 'Science Fiction': 'Science-Fiction' };

export const tmdbConfigured = () => !!getSetting('tmdb_key');

/** Takes either credential from TMDB's API page: the short "API Key" or the long "API Read Access Token". */
export async function tmdbGet(path: string, params: Record<string, string> = {}, credential = getSetting('tmdb_key')): Promise<any> {
  const url = new URL(`https://${HOST}/3${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const isToken = credential.length > 40;
  if (!isToken) url.searchParams.set('api_key', credential);
  const res = await safeFetch(url.toString(), {
    headers: { accept: 'application/json', 'user-agent': 'TorrentFeed/0.1' },
    siteHeaders: { headers: isToken ? { authorization: `Bearer ${credential}` } : {}, sites: [HOST] },
    maxBytes: 2 * 1024 * 1024,
  });
  if (res.status === 401) throw new TmdbKeyRejected();
  if (res.status === 404) return null;
  if (res.status >= 400) throw new Error(`TMDB returned HTTP ${res.status}`);
  return JSON.parse(res.body.toString('utf8'));
}
export type TmdbGet = (path: string, params?: Record<string, string>) => Promise<any>;

/** Throws TmdbKeyRejected for a wrong key, or another error when TMDB can't be reached. */
export const checkTmdbKey = (credential: string) => tmdbGet('/configuration', {}, credential);

const yearOf = (film: any) => Number(String(film.release_date ?? '').slice(0, 4)) || 0;

export async function findTmdbFilm(name: string, year: number, get: TmdbGet = tmdbGet): Promise<CatalogueEntry | null> {
  const search = async (params: Record<string, string>) => {
    const films = ((await get('/search/movie', { query: name, ...params }))?.results ?? []) as any[];
    // Results come most relevant first. Release names and TMDB can be a year apart, but prefer the exact one.
    return films
      .filter((f) => [f.title, f.original_title].some((t) => key(String(t ?? '')) === key(name)) && Math.abs(yearOf(f) - year) <= 1)
      .sort((a, b) => Math.abs(yearOf(a) - year) - Math.abs(yearOf(b) - year))[0];
  };
  const found = (await search({ year: String(year) })) ?? (await search({}));
  if (!found) return null;
  const film = (await get(`/movie/${found.id}`, { append_to_response: 'credits' })) ?? found;
  const image = (size: string, file: unknown) => (typeof file === 'string' && file ? `https://image.tmdb.org/t/p/${size}${file}` : null);
  return {
    ref: `tmdb:${found.id}`,
    name: film.title,
    year: yearOf(film) || year,
    source: 'TMDB',
    rating: film.vote_count >= MIN_VOTES ? film.vote_average : null,
    genres: ((film.genres ?? []) as any[]).map((g) => GENRES[g.name] ?? g.name),
    cast: ((film.credits?.cast ?? []) as any[]).slice(0, 6).map((c) => c.name),
    summary: film.overview ? `<p>${escapeHtml(film.overview)}</p>` : null,
    poster_url: image('w780', film.poster_path),
    backdrop_url: image('w1280', film.backdrop_path),
  };
}
