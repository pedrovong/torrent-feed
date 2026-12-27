import type { CatalogueEntry } from './catalogue.js';
import { escapeHtml, key, type GetJson } from './titleInfo.js';

/** Films from Cinemeta, the public catalogue behind Stremio. It needs no key and lists new films by IMDb id. */

const BASE = 'https://v3-cinemeta.strem.io';
/** Its spelling to TVmaze's, so smart picks see one genre. */
const GENRES: Record<string, string> = { 'Sci-Fi': 'Science-Fiction' };

/** The same name, or the same after a series name: "Star Wars: The Mandalorian and Grogu". One word is too little for that. */
function sameName(listed: string, name: string): boolean {
  const after = listed.indexOf(': ');
  return key(listed) === key(name) || (after > 0 && key(name).includes(' ') && key(listed.slice(after)) === key(name));
}

export async function findCinemetaFilm(name: string, year: number, get: GetJson): Promise<CatalogueEntry | null> {
  const reply = await get(`${BASE}/catalog/movie/top/search=${encodeURIComponent(name)}.json`);
  if (!Array.isArray(reply?.metas)) throw new Error('Cinemeta gave no complete answer');
  const yearsOff = (f: any) => Math.abs((parseInt(f.releaseInfo, 10) || 0) - year);
  // Release names can be a year out, but the exact year wins. Ties keep its order, most relevant first.
  const film = (reply.metas as any[])
    .filter((f) => /^tt\d+$/.test(f.id) && sameName(String(f.name ?? ''), name) && yearsOff(f) <= 1)
    .sort((a, b) => yearsOff(a) - yearsOff(b))[0];
  if (!film) return null;
  const meta = (await get(`${BASE}/meta/movie/${film.id}.json`).catch(() => null))?.meta ?? {};
  return {
    ref: `imdb:${film.id}`,
    // The search knows renamed films by their new name before the details do.
    name: film.name,
    year: parseInt(film.releaseInfo, 10),
    source: 'Cinemeta',
    rating: Number(meta.imdbRating) || null,
    genres: ((meta.genres ?? []) as string[]).map((g) => GENRES[g] ?? g),
    cast: ((meta.cast ?? []) as string[]).slice(0, 6),
    summary: meta.description ? `<p>${escapeHtml(meta.description)}</p>` : null,
    poster_url: `https://images.metahub.space/poster/medium/${film.id}/img`,
    backdrop_url: `https://images.metahub.space/background/medium/${film.id}/img`,
  };
}
