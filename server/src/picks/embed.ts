import { db } from '../db.js';
import { isTranscoding, jellyfinConfigured } from './jellyfin.js';
import { pickSetting } from './store.js';

/**
 * Text similarity from a small model run by Ollama on the GPU. Work is done in short batches,
 * gives way to Jellyfin before each one, and unloads the model at the end so its memory is free.
 */

const BATCH = 64;
/** Shorter vectors keep comparisons quick on one CPU core; both suggested models are trained for it. */
const DIMENSIONS = 256;
const KEEP_DAYS = 60;

export type GpuState = 'off' | 'ready' | 'waiting' | 'downloading' | 'error';
export const gpu: { state: GpuState; detail: string | null; at: number | null } = { state: 'off', detail: null, at: null };
const setGpu = (state: GpuState, detail: string | null = null): void => void Object.assign(gpu, { state, detail, at: Date.now() });

export const embeddingsConfigured = () => !!pickSetting('ollama_url');

const model = () => pickSetting('ollama_model').trim();
const baseUrl = () => {
  const raw = pickSetting('ollama_url').trim().replace(/\/+$/, '');
  return /^https?:\/\//.test(raw) ? raw : `http://${raw}`;
};
export const ollama = (path: string, body: unknown, timeoutMs: number) =>
  fetch(baseUrl() + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });

/**
 * EmbeddingGemma expects to be told the task. On 80 well-known titles in five genres this
 * instruction sorted them best (0.85 AUC, against 0.74 without one and 0.80 for qwen3-embedding:0.6b).
 */
const prompt = (text: string) => (model().startsWith('embeddinggemma') ? `task: clustering | query: ${text}` : text);

let pulling = false;
/** Downloads the model through Ollama, so there is no command to run on the server. */
async function pull(name: string) {
  if (pulling) return;
  pulling = true;
  try {
    const res = await ollama('/api/pull', { model: name, stream: false }, 30 * 60_000);
    const json = (await res.json().catch(() => ({}))) as { error?: string };
    if (!res.ok || json.error) setGpu('error', `Couldn't download ${name}: ${json.error ?? res.status}`);
    else setGpu('ready');
  } catch (e) {
    setGpu('error', `Couldn't download ${name}: ${(e as Error).message}`);
  } finally {
    pulling = false;
  }
}

export function toBlob(v: number[]): Buffer {
  const f = Float32Array.from(v);
  const len = Math.hypot(...f) || 1;
  for (let i = 0; i < f.length; i++) f[i] /= len;
  return Buffer.from(f.buffer);
}
function fromBlob(b: Buffer): Float32Array {
  // SQLite buffers aren't always aligned for Float32Array, so copy.
  return new Float32Array(new Uint8Array(b).buffer);
}

const selectVec = db.prepare('SELECT vec FROM embeddings WHERE text = ? AND model = ?');
const touch = db.prepare('UPDATE embeddings SET used_at = ? WHERE text = ? AND model = ? AND used_at < ?');
const insertVec = db.prepare('INSERT OR REPLACE INTO embeddings (text, model, vec, used_at) VALUES (?, ?, ?, ?)');

/** Vectors already worked out for these texts. */
export function storedVectors(texts: Iterable<string>): Map<string, Float32Array> {
  const out = new Map<string, Float32Array>();
  const m = model();
  const now = Date.now();
  db.transaction(() => {
    for (const t of new Set(texts)) {
      const row = selectVec.get(t, m) as { vec: Buffer } | undefined;
      if (!row) continue;
      out.set(t, fromBlob(row.vec));
      touch.run(now, t, m, now - 86_400_000);
    }
  })();
  return out;
}

export function dropUnusedVectors() {
  db.prepare('DELETE FROM embeddings WHERE used_at < ? OR model != ?').run(Date.now() - KEEP_DAYS * 86_400_000, model());
}

/** Works out missing vectors. Returns how many were added; stops early if the GPU is needed elsewhere. */
export async function embedMissing(texts: Iterable<string>): Promise<number> {
  if (!embeddingsConfigured()) {
    setGpu('off');
    return 0;
  }
  if (pulling) return 0;
  const m = model();
  const todo = [...new Set(texts)].filter((t) => !selectVec.get(t, m));
  let added = 0;
  try {
    for (let i = 0; i < todo.length; i += BATCH) {
      // If Jellyfin can't be asked, carry on: a short batch is less harm than never learning.
      if (jellyfinConfigured() && (await isTranscoding().catch(() => false))) {
        setGpu('waiting', 'Waiting for Jellyfin to finish transcoding');
        if (added) await ollama('/api/embed', { model: m, input: [], keep_alive: 0 }, 10_000).catch(() => {});
        return added;
      }
      const batch = todo.slice(i, i + BATCH);
      const last = i + BATCH >= todo.length;
      const res = await ollama('/api/embed', { model: m, input: batch.map(prompt), dimensions: DIMENSIONS, truncate: true, keep_alive: last ? 0 : '1m' }, 120_000);
      if (res.status === 404) {
        setGpu('downloading', `Downloading the ${m} model`);
        void pull(m);
        return added;
      }
      const json = (await res.json().catch(() => ({}))) as { embeddings?: number[][]; error?: string };
      if (!res.ok || json.embeddings?.length !== batch.length) throw new Error(json.error ?? `Ollama returned ${res.status}`);
      const now = Date.now();
      db.transaction(() => batch.forEach((t, n) => insertVec.run(t, m, toBlob(json.embeddings![n]), now)))();
      added += batch.length;
    }
    setGpu('ready');
  } catch (e) {
    setGpu('error', `Ollama: ${(e as Error).message}`);
  }
  return added;
}

/** Checks the address and the model by embedding one word. */
export async function testEmbeddings(): Promise<void> {
  if (!embeddingsConfigured()) return setGpu('off');
  if (pulling) return;
  try {
    const res = await ollama('/api/embed', { model: model(), input: ['test'], dimensions: DIMENSIONS, keep_alive: 0 }, 60_000);
    if (res.status === 404) {
      setGpu('downloading', `Downloading the ${model()} model`);
      void pull(model());
    } else if (!res.ok) throw new Error(`HTTP ${res.status}`);
    else setGpu('ready');
  } catch (e) {
    setGpu('error', `Can't reach Ollama: ${(e as Error).message}`);
  }
}

export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}
