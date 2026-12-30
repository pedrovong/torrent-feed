import { db, getSetting, IS_NSFW } from './db.js';
import { itemTitle, TITLE_COLUMNS } from './catalogue.js';
import { htmlToParagraphs, saysMoreThanTitle } from './detailParser.js';
import { suggestsMinor } from './imageRules.js';
import { log } from './log.js';
import { embeddingsConfigured, ollama } from './picks/embed.js';
import { isTranscoding, jellyfinConfigured } from './picks/jellyfin.js';
import { pickSetting } from './picks/store.js';

/**
 * English translations of titles and descriptions, made by a model on the owner's own Ollama so no text leaves
 * the house. Stored by the text itself: releases that share a name share its translation, and changed text gets a new one.
 */

db.exec(`
CREATE TABLE IF NOT EXISTS translations (
  text TEXT PRIMARY KEY,
  english TEXT NOT NULL,                       -- empty when there is nothing worth showing
  model TEXT NOT NULL,
  at INTEGER NOT NULL
) WITHOUT ROWID;`);

const DAYS = 7; // what the feed shows
const KEEP_DAYS = 90;
const EVERY_MS = 15_000;
const PASS_MS = 3 * 60_000; // then look again for newer items
const CHUNK = 1200;
const MAX_DESCRIPTION = 6000; // characters per item
const MAX_FAILS = 3;

// ---- which text needs it ------------------------------------------------------

// Words that tell languages in Latin letters apart. Those that are also English words are left out.
const COMMON = [
  'el la los las del de y que una por con para su al como más pero se es muy',
  'le la les des du de et une dans pour avec sur est au aux qui que ce pas',
  'der die das und ein eine mit für von ist nicht den dem zu im auf auch wird',
  'il la lo gli di del della che una per con non sono nel è alla',
  'os da de em um uma para com não que na dos mais por são',
  'de het een en van niet met voor op zijn wordt',
].map((l) => new Set(l.split(' ')));
const ENGLISH = new Set('the and of in to is with for a on you this that from by at are his her'.split(' '));

export function needsTranslation(text: string): boolean {
  const letters = text.match(/\p{L}/gu)?.length ?? 0;
  const foreign = text.match(/(?!\p{Script=Latin})\p{L}/gu)?.length ?? 0;
  if (foreign >= 2 && foreign / letters >= 0.2) return true;
  const words = new Set(text.toLowerCase().match(/\p{L}+/gu));
  const hits = (list: Set<string>) => [...words].filter((w) => list.has(w)).length;
  const most = Math.max(...COMMON.map(hits));
  return most >= 2 && most > hits(ENGLISH);
}

const SEXUAL = /\b(?:sex\w*|porn\w*|nud(?:e|es|ity)|naked|fuck\w*|cum\w*|puss(?:y|ies)|cocks?|dicks?|blow ?jobs?|masturbat\w*|orgasm\w*|creampie\w*|breasts?|tits|erotic\w*|incest\w*)\b/i;
/** Sexual text that may be about someone under 18 is never translated or shown. */
const refused = (text: string, nsfw: boolean) => suggestsMinor(text) && (nsfw || SEXUAL.test(text));

// ---- reading ------------------------------------------------------------------

const stored = db.prepare('SELECT english FROM translations WHERE text = ?').pluck();
const save = db.prepare('INSERT OR REPLACE INTO translations (text, english, model, at) VALUES (?, ?, ?, ?)');
const enabled = () => getSetting('translate') === '1' && embeddingsConfigured();

export function translationOf(text: string, nsfw: boolean): string | null {
  if (getSetting('translate') !== '1' || !needsTranslation(text) || refused(text, nsfw)) return null;
  return (stored.get(text) as string | undefined) || null;
}

/** The uploader's text as the app shows it. */
export const shownDescription = (r: { title: string; description_html: string | null; summary: string | null }): string[] =>
  r.summary && !saysMoreThanTitle(r.description_html, r.title) ? [] : htmlToParagraphs(r.description_html);

interface Row {
  id: number;
  title: string;
  tags_json: string;
  nsfw: number;
  description_html: string | null;
  summary: string | null;
  details_fetched_at: number | null;
}
interface Job {
  id: number;
  text: string;
  nsfw: boolean;
  kind: 'title' | 'description';
}

const fails = new Map<string, number>();
const missing = (text: string) => needsTranslation(text) && stored.get(text) === undefined && (fails.get(text) ?? 0) < MAX_FAILS;

function titleJob(r: Row): Job[] {
  const text = itemTitle(r).name;
  const nsfw = !!r.nsfw;
  return missing(text) && !refused(`${r.title}\n${r.tags_json}`, nsfw) ? [{ id: r.id, text, nsfw, kind: 'title' }] : [];
}
function descriptionJobs(r: Row): Job[] {
  const nsfw = !!r.nsfw;
  const paragraphs = shownDescription(r);
  if (refused([r.title, r.tags_json, ...paragraphs].join('\n'), nsfw)) return [];
  let room = MAX_DESCRIPTION;
  return paragraphs.filter((p) => needsTranslation(p) && (room -= p.length) >= 0 && missing(p)).map((text) => ({ id: r.id, text, nsfw, kind: 'description' }));
}

const FROM = `FROM items i LEFT JOIN titles t ON t.key = i.title_key`;
const COLUMNS = `i.id, i.title, i.tags_json, i.details_fetched_at, ${IS_NSFW} AS nsfw, ${TITLE_COLUMNS}`;
const recent = db.prepare(`SELECT ${COLUMNS} ${FROM} WHERE i.state != 'hidden' AND i.published_at > ? ORDER BY i.published_at DESC`);
const one = db.prepare(`SELECT ${COLUMNS}, i.description_html, t.summary ${FROM} WHERE i.id = ?`);

const opened = new Set<number>();
/** Puts an item someone is looking at first. True while some of its text is still to be translated. */
export function translateSoon(id: number): boolean {
  if (!enabled() || (status.state !== 'ready' && status.state !== 'working')) return false;
  const row = one.get(id) as Row | undefined;
  if (!row || (!titleJob(row).length && !descriptionJobs(row).length)) return false;
  opened.add(id);
  void translateWaiting();
  return true;
}

// ---- translating ----------------------------------------------------------------

export type TranslateState = 'ready' | 'working' | 'waiting' | 'downloading' | 'error';
const status: { state: TranslateState; detail: string | null } = { state: 'ready', detail: null };
export const translateStatus = () => (enabled() ? { ...status } : null);

const model = () => pickSetting('ollama_translate_model').trim();
/** Close to the wording TranslateGemma was trained on. Told that text may be explicit, models refuse more, not less. */
const prompt = (text: string) =>
  `You are a professional translator into English. Your goal is to accurately convey the meaning and nuances of the original text while adhering to English grammar and vocabulary. If it names a film, series, anime, game or album, use its official English title. Keep numbers and technical terms.\nProduce only the English translation, without any additional explanations or commentary. Please translate the following text into English:\n\n\n${text}`;

class ModelMissing extends Error {}

async function ask(text: string, maxTokens: number): Promise<string> {
  const body = { model: model(), messages: [{ role: 'user', content: prompt(text) }], stream: false, think: false, keep_alive: '2m', options: { temperature: 0, num_ctx: 4096, num_predict: maxTokens } };
  const res = await ollama('/api/chat', body, 180_000);
  const json = (await res.json().catch(() => ({}))) as { message?: { content?: string }; done_reason?: string; error?: string };
  if (res.status === 404) throw new ModelMissing();
  if (!res.ok || typeof json.message?.content !== 'string') throw new Error(json.error ?? `HTTP ${res.status}`);
  return json.done_reason === 'length' ? '' : json.message.content.trim();
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** What the model answered, or '' when it isn't a translation: a refusal, a comment, or the same text again. */
export function cleanAnswer(answer: string, text: string, title: boolean): string {
  let out = answer.trim();
  if (title) out = out.replace(/\s*\n[\s\S]*$/, '').replace(/^["“](.*)["”]$/, '$1');
  const letters = out.match(/\p{L}/gu)?.length ?? 0;
  const latin = out.match(/\p{Script=Latin}/gu)?.length ?? 0;
  const refusal = /^(?:i['’]m (?:sorry|unable|not able)|i am (?:sorry|unable|not able)|i can(?:no|['’])t|sorry,|as an ai\b|no official english)/i.test(out);
  return !letters || refusal || latin / letters < 0.7 || out.length > text.length * 6 + 60 || plain(out) === plain(text) ? '' : out;
}

async function translate(job: Job): Promise<void> {
  const title = job.kind === 'title';
  // Long paragraphs go in pieces, cut after a sentence or line where there is one.
  const pieces = title ? [job.text.slice(0, 300)] : job.text.match(new RegExp(`[\\s\\S]{1,${CHUNK}}(?:[\\n.!?。！？]|$)|[\\s\\S]{1,${CHUNK}}`, 'g'))!;
  const out: string[] = [];
  for (const p of pieces) out.push(needsTranslation(p) ? cleanAnswer(await ask(p, title ? 200 : 2000), p, title) : p.trim());
  let english = out.every(Boolean) ? out.join('\n') : '';
  if (english && refused(`${job.text}\n${english}`, job.nsfw)) {
    english = '';
    // The English text can show what the original didn't, so the image rule follows it.
    if (job.nsfw) db.prepare('UPDATE items SET images_blocked = 1 WHERE id = ?').run(job.id);
  }
  save.run(job.text, english, model(), Date.now());
}

let pulling = false;
async function pull(name: string) {
  if (pulling) return;
  pulling = true;
  Object.assign(status, { state: 'downloading', detail: `Downloading the ${name} model` });
  log('Translations', 'info', `Downloading the ${name} model`);
  try {
    const res = await ollama('/api/pull', { model: name, stream: false }, 2 * 3_600_000);
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok || json.error) throw new Error(json.error ?? `HTTP ${res.status}`);
    Object.assign(status, { state: 'ready', detail: null });
    log('Translations', 'info', `Downloaded the ${name} model`);
  } catch (e) {
    trouble(`Couldn't download ${name}: ${(e as Error).message}`);
  } finally {
    pulling = false;
  }
}

let pausedUntil = 0;
let troubles = 0;
function trouble(message: string) {
  const minutes = Math.min(15, 2 ** troubles++);
  pausedUntil = Date.now() + minutes * 60_000;
  Object.assign(status, { state: 'error', detail: message });
  log('Translations', 'error', `${message}. Trying again in ${minutes} min`);
}
/** After a change of address or model: try at once, with a clean slate. */
export function retryTranslating(): void {
  [pausedUntil, troubles] = [0, 0];
  fails.clear();
  read.clear();
  if (!pulling) Object.assign(status, { state: 'ready', detail: null });
}

const read = new Map<number, number | null>(); // items whose description is done, by when it was fetched

function* jobs(): Generator<Job> {
  const urgent = function* () {
    for (const id of opened) {
      const row = one.get(id) as Row | undefined;
      if (row) for (const j of [...titleJob(row), ...descriptionJobs(row)]) if (missing(j.text)) yield j;
      opened.delete(id);
    }
  };
  const rows = recent.all(Date.now() - DAYS * 86_400_000) as Row[];
  yield* urgent();
  // All titles first: they show in the feed.
  for (const r of rows)
    for (const j of titleJob(r)) {
      yield j;
      yield* urgent();
    }
  for (const r of rows) {
    if (r.details_fetched_at === null || read.get(r.id) === r.details_fetched_at) continue;
    const row = one.get(r.id) as Row | undefined;
    if (row)
      for (const j of descriptionJobs(row)) {
        if (missing(j.text)) yield j; // the same paragraph can appear twice
        yield* urgent();
      }
    read.set(r.id, r.details_fetched_at);
  }
}

let running: Promise<void> | null = null;
/** One pass over what is waiting. Overlapping calls share the pass. */
export function translateWaiting(): Promise<void> {
  return (running ??= pass().finally(() => (running = null)));
}

async function pass(): Promise<void> {
  if (!enabled() || pulling || Date.now() < pausedUntil) return;
  const started = Date.now();
  const done = { title: 0, description: 0 };
  let busy = false; // Jellyfin needs the GPU
  let more = false;
  for (const job of jobs()) {
    if (Date.now() - started > PASS_MS) {
      more = true;
      break;
    }
    // If Jellyfin can't be asked, carry on, as smart picks do.
    if ((done.title + done.description) % 5 === 0 && jellyfinConfigured() && (await isTranscoding().catch(() => false))) {
      busy = true;
      break;
    }
    if (!enabled()) break;
    Object.assign(status, { state: 'working', detail: null });
    try {
      await translate(job);
      done[job.kind]++;
      troubles = 0;
    } catch (e) {
      if (e instanceof ModelMissing) void pull(model());
      else {
        fails.set(job.text, (fails.get(job.text) ?? 0) + 1);
        trouble(`Ollama: ${(e as Error).message}`);
      }
      break;
    }
  }
  if (busy) Object.assign(status, { state: 'waiting', detail: 'Waiting for Jellyfin to finish transcoding' });
  else if (status.state === 'working' || status.state === 'waiting') Object.assign(status, { state: 'ready', detail: null });
  if (!done.title && !done.description) return;
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;
  log('Translations', 'info', `Worked through ${count(done.title, 'title')} and ${count(done.description, 'paragraph')} in ${Math.round((Date.now() - started) / 1000)} s`);
  // Leave the GPU's memory free.
  if (!more) await ollama('/api/chat', { model: model(), messages: [], keep_alive: 0 }, 10_000).catch(() => {});
}

export function startTranslating(): () => void {
  db.prepare('DELETE FROM translations WHERE at < ?').run(Date.now() - KEEP_DAYS * 86_400_000);
  const timer = setInterval(() => void translateWaiting().catch((e: Error) => log('Translations', 'error', e.message)), EVERY_MS);
  return () => clearInterval(timer);
}
