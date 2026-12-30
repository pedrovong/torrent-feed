import { getConfig } from './store';

export const CATEGORIES = ['TV', 'Anime', 'Movies', 'Music', 'Linux', 'NSFW', 'Other'] as const;
export type Category = (typeof CATEGORIES)[number];
export type ItemState = 'new' | 'sent' | 'hidden';

export interface ListItem {
  id: number;
  title: string;
  category: Category;
  tags: string[];
  size_bytes: number | null;
  seeders: number;
  leechers: number;
  published_at: number;
  state: ItemState;
  source_name: string;
  /** True for the NSFW category, or when any source listing this item is marked NSFW; its card shows no image unless the user turned them on. */
  nsfw: boolean;
  /** How well it matches past choices, 0 to 100; null until it has been scored. */
  score: number | null;
  /** Readable name: the show or film if it was recognised, else the release name without the clutter. */
  name: string;
  /** The name in English when it isn't already, once translated. */
  translation: string | null;
  year: number | null;
  season: number | null;
  /** "12", or "1-7" for a batch. */
  episode: string | null;
  /** Releases with the same group are versions of one episode or film. */
  group: string | null;
  rating: number | null;
  genres: string[];
  /** Where the name, poster and rating came from. */
  catalogue: string | null;
  poster: string | null;
  backdrop: string | null;
  /** "hue saturation" of the artwork's main colour. */
  color: string | null;
  art_pending: boolean;
  /** Why this was picked for the user; only set on picks. */
  score_reason: string | null;
}
export interface ItemsPage {
  items: ListItem[];
  next_cursor: string | null;
  total: number;
}
export interface ItemImage {
  id: number;
  source_url: string;
  width: number | null;
  height: number | null;
  status: 'pending' | 'ok' | 'failed';
  url: string;
}
export interface ItemDetail extends ListItem {
  cast: string[];
  /** Every version of this episode or film, this one included. Empty when it wasn't recognised. */
  releases: ListItem[];
  origin: string | null;
  info_hash: string | null;
  magnet: string | null;
  details_url: string | null;
  /** The plot, from the catalogue named in `catalogue`. */
  summary: string[];
  description: string[];
  /** English for each paragraph of `description`; null where there is none. */
  description_en: Array<string | null>;
  /** Some of the text is still being translated. */
  translating: boolean;
  details_status: 'none' | 'pending' | 'ok' | 'failed';
  details_error: string | null;
  /** Drawn adult work and anything that suggests a minor: the server keeps no images of these. */
  images_blocked: boolean;
  /** Set when the text or the poster comes from a catalogue rather than the source page. */
  details_source: string | null;
  poster_source: string | null;
  files: Array<{ path: string; size_bytes: number | null }>;
  images: ItemImage[];
}
/** Image for an NSFW card; `pending` while the server is looking for one. */
export interface Cover {
  url: string | null;
  pending: boolean;
}
export interface Progress {
  percent: number;
  rate: number;
  eta: number | null;
  state: 'stopped' | 'checking' | 'queued' | 'downloading' | 'done' | 'error';
}
export interface Source {
  id: number;
  name: string;
  url: string;
  type: 'rss' | 'knaben';
  category_default: Category | null;
  enabled: boolean;
  interval_min: number;
  headers_json: string | null;
  detail_headers_json: string | null;
  detail_headers_sites: string | null;
  include_regex: string | null;
  exclude_regex: string | null;
  last_fetched_at: number | null;
  last_status: 'ok' | 'error' | null;
  last_error: string | null;
  item_count: number;
  nsfw: boolean;
  next_due_at: number | null;
}
export interface PollResponse {
  ok: boolean;
  added: number;
  results: Array<{ ok: boolean; added: number; seen: number; error?: string }>;
}

export interface Status {
  version: string;
  build: string | null;
  token_warning: 'placeholder' | 'weak' | null;
  next_poll_at: number | null;
  poll_interval_min: number | null;
  items_total: number;
  newest_created_at: number | null;
  new_since: number;
  sources_ok: number;
  sources_error: number;
  client_configured: boolean;
  /** Items whose description and images are still to be fetched; null when that is turned off. */
  details_waiting: number | null;
}
export interface LogEntry {
  id: number;
  at: number;
  level: 'info' | 'warn' | 'error';
  area: string;
  about: string | null;
  nsfw: boolean;
  message: string;
  times: number;
}
export interface ActivityLog {
  entries: LogEntry[];
  ahead: { state: 'off' | 'low_disk' | 'working' | 'stash_paused' | 'done'; waiting: number; left_out: number; busy_s: number | null; paused_until: number | null };
  uptime_s: number;
  memory_mb: number;
}
export interface ServerSettings {
  transmission_url: string;
  transmission_user: string;
  transmission_password_set: boolean;
  download_dir: string;
  start_paused: boolean;
  prune_days: number;
  auto_prune: boolean;
  prefetch_details: boolean;
  stashdb_key_set: boolean;
  translate: boolean;
  /** null when turned off or without an Ollama address. */
  translate_status: { state: 'ready' | 'working' | 'waiting' | 'downloading' | 'error'; detail: string | null } | null;
}
export interface TestResult {
  ok: boolean;
  type?: string;
  count?: number;
  sample?: string[];
  error?: string;
}

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

function baseUrl() {
  return getConfig().serverUrl.replace(/\/+$/, '');
}

// The custom header marks requests as ours; the server requires it when signed in by cookie (CSRF guard).
function authHeaders(token = getConfig().token): Record<string, string> {
  return { 'x-torrent-feed': '1', ...(token ? { authorization: `Bearer ${token}` } : {}) };
}

let unauthorized = () => {};
/** Called when the server no longer accepts this device's token or session. */
export function onUnauthorized(cb: () => void) {
  unauthorized = cb;
}

export async function api<T>(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal; token?: string } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${baseUrl()}/api${path}`, {
      method: init.method ?? 'GET',
      headers: { ...authHeaders(init.token), ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: init.signal,
    });
  } catch (e) {
    if ((e as Error).name === 'AbortError') throw e;
    throw new ApiError(0, 'network', "Can't reach server");
  }
  const text = await res.text();
  const json = text ? safeParse(text) : null;
  if (!res.ok) {
    const err = json?.error;
    if (res.status === 401 && init.token === undefined) unauthorized();
    throw new ApiError(res.status, err?.code ?? 'http_error', err?.message ?? `Server returned ${res.status}`);
  }
  return json as T;
}

function safeParse(t: string) {
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

/** Images need the bearer header, so fetch as a blob and hand the <img> an object URL. */
export async function fetchImageBlobUrl(path: string): Promise<string> {
  const res = await fetch(`${baseUrl()}${path}`, { headers: authHeaders() });
  if (!res.ok) throw new ApiError(res.status, 'image', 'Image failed to load');
  return URL.createObjectURL(await res.blob());
}

export const itemsQuery = (params: Record<string, string | number | undefined>) => {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') sp.set(k, String(v));
  return `/items?${sp.toString()}`;
};
