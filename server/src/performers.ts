import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';
import { isBlockedTitle } from './imageRules.js';
import { log } from './log.js';
import { safeFetch } from './safeFetch.js';
import { key } from './titleInfo.js';

/**
 * Photos of the performers named in an adult video's title, from Wikidata and Wikimedia Commons (no key).
 * The whole list of performers with a photo is fetched once a week and matched here, so no title leaves the server.
 */

export interface Performer {
  name: string;
  image_url: string;
}

const FILE = path.join(DATA_DIR, 'performers.json');
const MAX_AGE_MS = 7 * 86_400_000;
const MAX_PEOPLE = 3;
const MAX_WORDS = 4;
// Q488111 is "pornographic actor"; P18 is the photo.
const QUERY = `SELECT ?p (SAMPLE(?i) AS ?img) (GROUP_CONCAT(DISTINCT ?n; separator="|") AS ?names) WHERE {
  ?p wdt:P106 wd:Q488111; wdt:P18 ?i. ?p rdfs:label|skos:altLabel ?n. FILTER(LANG(?n) IN ("en","mul")) } GROUP BY ?p`;

type List = Map<string, Performer>;
let list: { at: number; people: List } | null = null;
let loading: Promise<List> | null = null;
let failedAt = 0;
const RETRY_MS = 15 * 60_000; // each try can take a minute, which every item would otherwise wait for

/** By every name they are known under. Single words are left out: too many are ordinary ones. */
export function readPerformers(json: any): List {
  const people: List = new Map();
  for (const b of json.results.bindings as any[]) {
    const names = String(b.names.value).split('|');
    for (const n of names) if (key(n).includes(' ')) people.set(key(n), { name: n, image_url: `${String(b.img.value).replace(/^http:/, 'https:')}?width=960` });
  }
  return people;
}

async function load(): Promise<List> {
  const saved = fs.existsSync(FILE) ? fs.statSync(FILE).mtimeMs : 0;
  if (Date.now() - saved > MAX_AGE_MS) {
    try {
      const res = await safeFetch(`https://query.wikidata.org/sparql?query=${encodeURIComponent(QUERY)}`, {
        headers: { accept: 'application/sparql-results+json', 'user-agent': 'TorrentFeed/0.1' },
        timeoutMs: 60_000,
      });
      if (res.status >= 400) throw new Error(`Wikidata returned HTTP ${res.status}`);
      const people = readPerformers(JSON.parse(res.body.toString('utf8')));
      if (!people.size) throw new Error('Wikidata returned an empty list');
      fs.writeFileSync(FILE, res.body);
      return people;
    } catch (e) {
      if (!saved) throw e; // otherwise last week's list will do
    }
  }
  return readPerformers(JSON.parse(fs.readFileSync(FILE, 'utf8')));
}

export function matchPerformers(title: string, people: List): Performer[] {
  if (isBlockedTitle(title)) return [];
  const words = key(title.replace(/&amp;/gi, '&')).split(' ');
  const found: Performer[] = [];
  for (let i = 0; i < words.length && found.length < MAX_PEOPLE; i++) {
    for (let n = MAX_WORDS; n >= 2; n--) {
      const p = i + n <= words.length ? people.get(words.slice(i, i + n).join(' ')) : undefined;
      if (!p) continue;
      if (!found.some((f) => f.image_url === p.image_url)) found.push(p);
      i += n - 1;
      break;
    }
  }
  return found;
}

export async function findPerformers(title: string): Promise<Performer[]> {
  if (isBlockedTitle(title)) return [];
  if (!list || Date.now() - list.at > MAX_AGE_MS) {
    if (Date.now() - failedAt < RETRY_MS) return [];
    loading ??= load()
      .catch((e: Error) => {
        failedAt = Date.now();
        log('Images', 'warn', `Couldn't get the list of performers: ${e.message}. Trying again in 15 min`, { about: 'Wikidata' });
        throw e;
      })
      .finally(() => (loading = null));
    list = { at: Date.now(), people: await loading };
  }
  return matchPerformers(title, list.people);
}
