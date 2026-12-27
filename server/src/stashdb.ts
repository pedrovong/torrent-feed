import { getSetting } from './db.js';
import { isBlockedTitle } from './imageRules.js';
import { log } from './log.js';
import { type Performer } from './performers.js';
import { safeFetch } from './safeFetch.js';
import { key } from './titleInfo.js';

/** Scene covers and performer photos from StashDB (stashdb.org), used when Settings holds a key. */

export class StashKeyRejected extends Error {
  constructor() {
    super('StashDB did not accept this key');
  }
}

/** After a refusal or failure the background task leaves StashDB alone: a minute at first, longer when it goes on. */
let pausedUntil = 0;
let failures = 0;
export const stashPausedUntil = () => pausedUntil;
/** StashDB answered, but not to this question. That says nothing about the next one. */
class QueryFailed extends Error {}

export const stashConfigured = () => !!getSetting('stashdb_key');

async function ask(query: string, variables: object = {}): Promise<any> {
  try {
    const data = await request(query, variables, getSetting('stashdb_key'));
    failures = 0;
    return data;
  } catch (e) {
    if (!(e instanceof QueryFailed)) {
      const minutes = Math.min(2 ** failures++, 15);
      pausedUntil = Date.now() + minutes * 60_000;
      log('Images', 'error', `${(e as Error).message}. Leaving StashDB alone for ${minutes} min`);
    }
    throw e;
  }
}

async function request(query: string, variables: object, credential: string): Promise<any> {
  const res = await safeFetch('https://stashdb.org/graphql', {
    json: { query, variables },
    headers: { accept: 'application/json', 'user-agent': 'TorrentFeed/0.1' },
    siteHeaders: { headers: { ApiKey: credential }, sites: ['stashdb.org'] },
    maxRedirects: 0,
    maxBytes: 4 * 1024 * 1024,
  });
  if (res.status === 401 || res.status === 403) throw new StashKeyRejected();
  if (res.status >= 400) throw new Error(`StashDB returned HTTP ${res.status}`);
  const reply = JSON.parse(res.body.toString('utf8'));
  const error = reply.errors?.[0]?.message;
  if (error === 'not authorized') throw new StashKeyRejected();
  if (error || !reply.data) throw new QueryFailed(`StashDB: ${error ?? 'empty reply'}`);
  return reply.data;
}
export type Ask = (query: string, variables?: object) => Promise<any>;

export async function checkStashKey(credential: string): Promise<void> {
  if (!(await request('{me{name}}', {}, credential)).me) throw new StashKeyRejected();
  pausedUntil = failures = 0;
}

const SCENES = `query($term:String!){searchScenes(term:$term,per_page:10){scenes{
  title release_date studio{name parent{name}} images{url width height} performers{as performer{name aliases}}}}}`;
const PERFORMERS = `query($term:String!){searchPerformers(term:$term,per_page:5){performers{name aliases age images{url width height}}}}`;

const DATE = /(?:^|[\s([])((?:20)?\d{2})[ .-](\d{2})[ .-](\d{2})(?=[\s)\]]|$)/;
const NAME = /^\p{Lu}[\p{L}'’-]*$/u;
const NOT_A_NAME = /^(?:a|an|the|my|her|his|your|our|she|he|you|i|we|it|if|in|on|at|to|of|for|from|by|is|are|gets?|go|goes|takes?|part|episode|vol|xxx)$/i;
const JOINED = /\s*(?:,|&|\+|\band\b|\bwith\b|\bfeat\b|\bft\b)\s*/i;

/**
 * Scene releases read "Site 26 12 27 First Last Scene title XXX", others "[Site] First Last Scene title (26.12.27)"
 * or "First Last - Scene title", with or without "Site - " or "Site 2026 " in front. `people` are the names that are
 * probably in there, likeliest first; `maybe` is every other pair of words that could be one.
 */
export function parseScene(raw: string): { term: string; date: string | null; people: string[]; maybe: string[] } {
  const title = raw
    .replace(/&amp;/gi, '&')
    .replace(/\s*\[(?:XC|\d{3,4}p|x26[45]|xFans|MP4[^\]]*)\]/gi, ' ')
    .replace(/[._]+/g, ' ')
    .replace(/\s(?:XXX|\d{3,4}p|MP4)\b.*$/i, ' ');
  const date = DATE.exec(title);
  const bracket = /^\s*\[([^\]]+)\]\s*(.+)$/.exec(title);
  const lead = bracket ? bracket[1] : date?.index ? title.slice(0, date.index) : '';
  const rest = (bracket ? bracket[2] : date?.index ? title.slice(date.index + date[0].length) : title).replace(DATE, ' ').replace(/\([^)]*\)|[()[\]]/g, ' ');

  const people: string[] = [];
  const parts = rest.replace(/^\s*\S+ (?=20\d\d )/, '').replace(/(?:^|\s)20\d\d(?=\s|$)/g, ' ').trim().split(/\s+-\s+/);
  const named = parts.length > 1 && !parts[0].includes(' ') ? parts[1] : parts[0];
  for (const part of named.split(JOINED)) {
    const words = part.trim().split(/\s+/);
    if (words.length < 2 || !words.slice(0, 2).every((w) => NAME.test(w))) break; // the scene's title has begun
    const two = words.slice(0, 2).join(' ');
    const three = words.length > 2 ? [words.slice(0, 3).join(' ')] : [];
    // With nothing after it, the third word is probably part of the name.
    people.push(...(words.length === 3 ? [...three, two] : [two, ...three]));
    if (words.length > 3) break;
  }
  const maybe: string[] = [];
  for (const part of parts.flatMap((p) => p.split(JOINED))) {
    const words = part.trim().split(/\s+/);
    for (let i = 0; i + 1 < words.length; i++) {
      const pair = words.slice(i, i + 2);
      if (pair.every((w) => NAME.test(w) && !NOT_A_NAME.test(w)) && !people.includes(pair.join(' '))) maybe.push(pair.join(' '));
    }
  }
  return {
    term: `${lead} ${rest}`.replace(/\s+/g, ' ').trim(),
    date: date ? `${date[1].slice(-2).padStart(4, '20')}-${date[2]}-${date[3]}` : null,
    people: people.slice(0, 5),
    maybe: maybe.slice(0, 6),
  };
}

const biggest = (images: any[]): string | null => [...(images ?? [])].sort((a, b) => b.width * b.height - a.width * a.height)[0]?.url ?? null;
const has = (title: string, words: string | null | undefined) => !!words && key(words).includes(' ') && ` ${title} `.includes(` ${key(words)} `);
/** Studios are run together in release names: "TeamSkeetSingles". */
const squash = (s: string) => key(s).replace(/ /g, '');
const DAY = 86_400_000;

/** The scene itself if StashDB has it, otherwise the performers it names. A near miss gives nothing. */
export async function findOnStash(title: string, search: Ask = ask, tried: string[] = []): Promise<{ about: string; image_urls: string[] } | null> {
  if (isBlockedTitle(title)) return null;
  const { term, date, people, maybe } = parseScene(title);
  if (!key(term).includes(' ')) return null;
  const plain = key(term);

  const scenes = (await search(SCENES, { term })).searchScenes.scenes as any[];
  const scene = scenes.find((s) => {
    const cast = s.performers.some((p: any) => [p.as, p.performer.name, ...p.performer.aliases].some((n: string | null) => has(plain, n)));
    const studio = [s.studio?.name, s.studio?.parent?.name].some((n) => n && squash(n).length > 3 && squash(term).includes(squash(n)));
    const sameDay = !!date && !!s.release_date && Math.abs(Date.parse(s.release_date) - Date.parse(date)) <= DAY;
    return biggest(s.images) && (sameDay ? cast || (studio && has(plain, s.title)) : has(plain, s.title) && (cast || studio));
  });
  if (scene) return { about: [scene.studio?.name, scene.title].filter(Boolean).join(': '), image_urls: [biggest(scene.images)!] };

  // The cast of similar scenes shows which words in the title are a name.
  const cast = scenes.flatMap((s) => s.performers.filter((p: any) => [p.performer.name, ...p.performer.aliases].some((n: string) => has(plain, n))).map((p: any) => p.performer.name as string));

  const found: Performer[] = [];
  let last = '';
  const look = async (name: string, aliases: boolean) => {
    if (!tried.includes(name)) tried.push(name);
    if (last && (name.startsWith(`${last} `) || last.startsWith(`${name} `))) return; // the same person, longer or shorter
    const hits = (await search(PERFORMERS, { term: name })).searchPerformers.performers as any[];
    const exact = (names: string[]) => names.some((n) => key(n) === key(name));
    const p = hits.find((h) => exact([h.name])) ?? (aliases ? hits.find((h) => exact(h.aliases)) : undefined);
    const image_url = p && (p.age === null || p.age >= 18) ? biggest(p.images) : null;
    if (!image_url) return;
    last = name;
    if (!found.some((f) => f.image_url === image_url)) found.push({ name: p.name, image_url });
  };
  for (const name of new Set([...cast.slice(0, 3), ...people])) await look(name, true);
  // Ordinary words can be somebody's alias, so these guesses must be a performer's main name, and one is enough.
  for (const name of maybe) {
    if (found.length) break;
    await look(name, false);
  }
  return found.length ? { about: found.map((f) => f.name).join(', '), image_urls: found.map((f) => f.image_url) } : null;
}
