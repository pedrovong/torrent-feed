import { pickSetting } from './store.js';
import type { LibraryEntry } from './taste.js';

/** Reads a Jellyfin library and one person's watch history. Only ever sends GET requests. */

export class JellyfinError extends Error {}

export const jellyfinConfigured = () => !!pickSetting('jellyfin_url') && !!pickSetting('jellyfin_key');

async function get<T>(path: string, timeoutMs = 60_000): Promise<T> {
  const raw = pickSetting('jellyfin_url').trim().replace(/\/+$/, '');
  const base = /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
  let res: Response;
  try {
    // The older X-Emby-Token header is gone in Jellyfin 12.
    res = await fetch(base + path, { headers: { authorization: `MediaBrowser Token="${encodeURIComponent(pickSetting('jellyfin_key').trim())}"` }, signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) {
    throw new JellyfinError(`Can't reach Jellyfin: ${(e as Error).message}`);
  }
  if (res.status === 401 || res.status === 403) throw new JellyfinError('Jellyfin rejected the API key');
  if (!res.ok) throw new JellyfinError(`Jellyfin returned ${res.status}`);
  try {
    return (await res.json()) as T;
  } catch {
    throw new JellyfinError("That address answered, but it isn't Jellyfin");
  }
}

export interface JellyfinUser {
  id: string;
  name: string;
}

/** Most recently active first, so the first one is the sensible default. */
export async function jellyfinUsers(): Promise<JellyfinUser[]> {
  const users = await get<any[]>('/Users', 10_000);
  if (!Array.isArray(users)) throw new JellyfinError("That address answered, but it isn't Jellyfin");
  return users
    .sort((a, b) => String(b.LastActivityDate ?? '').localeCompare(String(a.LastActivityDate ?? '')))
    .map((u) => ({ id: u.Id, name: u.Name }));
}

/** True while someone is watching something that has to be converted, which is what uses the GPU. */
export async function isTranscoding(): Promise<boolean> {
  const sessions = await get<any[]>('/Sessions', 5_000);
  return sessions.some((s) => s.NowPlayingItem && s.TranscodingInfo && !s.TranscodingInfo.IsVideoDirect);
}

/** Without matched metadata Jellyfin names things after the folder: "Arrival (2016)". */
const plainName = (s: string) => s.replace(/\s*\((?:19|20)\d{2}\)\s*$/, '') || s;

const DAY = 86_400_000;
const PAGE = 500;

export async function fetchLibrary(): Promise<LibraryEntry[]> {
  const userId = pickSetting('jellyfin_user') || (await jellyfinUsers())[0]?.id;
  if (!userId) throw new JellyfinError('Jellyfin has no users');
  const items: any[] = [];
  for (let start = 0; ; start += PAGE) {
    const params = new URLSearchParams({
      userId, recursive: 'true', includeItemTypes: 'Movie,Series,Episode', fields: 'Genres,Overview', isMissing: 'false',
      enableImages: 'false', sortBy: 'SortName', startIndex: String(start), limit: String(PAGE),
    });
    const page = await get<{ Items: any[] }>(`/Items?${params}`);
    items.push(...page.Items);
    if (page.Items.length < PAGE) break;
  }
  return toLibrary(items);
}

/** Works out from Jellyfin's items what was liked and what was abandoned. */
export function toLibrary(items: any[], now = Date.now()): LibraryEntry[] {
  const out: LibraryEntry[] = [];
  const watched = new Map<string, { played: number; total: number; rewatched: boolean; last: number }>();
  for (const it of items) {
    if (it.Type !== 'Episode' || !it.SeriesId || it.LocationType === 'Virtual') continue;
    const s = watched.get(it.SeriesId) ?? { played: 0, total: 0, rewatched: false, last: 0 };
    s.total++;
    const u = it.UserData ?? {};
    if (u.Played) s.played++;
    if (u.PlayCount > 1) s.rewatched = true;
    s.last = Math.max(s.last, Date.parse(u.LastPlayedDate ?? '') || 0);
    watched.set(it.SeriesId, s);
    if (it.SeriesName && it.IndexNumber != null) {
      // A double episode is one file with a start and an end number.
      for (let n = it.IndexNumber; n <= Math.min(it.IndexNumberEnd ?? it.IndexNumber, it.IndexNumber + 20); n++)
        out.push({ ext_id: `${it.Id}:${n}`, kind: 'episode', name: plainName(it.SeriesName), year: null, season: it.ParentIndexNumber ?? 1, episode: n, signal: 0, why: null, about: null });
    }
  }
  for (const it of items) {
    if (it.Type !== 'Movie' && it.Type !== 'Series') continue;
    const u = it.UserData ?? {};
    let signal = 0.2; // Someone wanted it enough to keep it.
    let why: string | null = null;
    if (it.Type === 'Movie') {
      const last = Date.parse(u.LastPlayedDate ?? '') || 0;
      if (u.IsFavorite) [signal, why] = [1.4, 'A favourite in Jellyfin'];
      else if (u.PlayCount > 1 && u.Played) [signal, why] = [1.2, 'You rewatched this in Jellyfin'];
      else if (u.Played) [signal, why] = [1, 'You watched this in Jellyfin'];
      else if (u.PlayedPercentage > 3 && u.PlayedPercentage < 60 && last && now - last > 30 * DAY) [signal, why] = [-0.7, 'You stopped watching this'];
    } else {
      const s = watched.get(it.Id);
      if (u.IsFavorite) [signal, why] = [1.4, 'A favourite in Jellyfin'];
      else if (s && s.played >= 3) [signal, why] = [s.rewatched ? 1.3 : 1.1, 'You watch this in Jellyfin'];
      else if (s && s.played > 0 && s.played === s.total) [signal, why] = [0.9, 'You watch this in Jellyfin'];
      else if (s && s.played > 0 && now - s.last > 60 * DAY) [signal, why] = [-0.7, 'You stopped watching this'];
      else if (s && s.played > 0) [signal, why] = [0.6, 'You started this in Jellyfin'];
    }
    const about = [plainName(it.Name), (it.Genres ?? []).slice(0, 4).join(', '), String(it.Overview ?? '').slice(0, 300)].filter(Boolean).join('. ');
    out.push({ ext_id: it.Id, kind: it.Type === 'Movie' ? 'movie' : 'series', name: plainName(it.Name), year: it.ProductionYear ?? null, season: null, episode: null, signal, why, about });
  }
  return out;
}
