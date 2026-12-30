import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { BUILD_SHA, IMAGES_DIR, TOKEN_IS_PLACEHOLDER, TOKEN_IS_WEAK, VERSION } from './config.js';
import { aheadState, aheadWaiting } from './ahead.js';
import { LOG_AREAS, readLog } from './log.js';
import { db, IMAGES_BLOCKED, rereadNsfw, getSetting, setSetting, SETTING_DEFAULTS, IS_NSFW } from './db.js';
import { artFile, GROUP_KEY, ensureTitle, itemTitle, startCatalogue, TITLE_COLUMNS } from './catalogue.js';
import { enqueueDetails, removeImageFiles } from './details.js';
import { htmlToParagraphs } from './detailParser.js';
import { checkStashKey, stashConfigured, StashKeyRejected } from './stashdb.js';
import { nextPollAt, pollAll, pollSource, prune, dueAt, refileSource } from './ingest.js';
import { CATEGORIES } from './normalize.js';
import { registerPickRoutes } from './picks/routes.js';
import { recordChoice } from './picks/store.js';
import { PICK_SCORE } from './picks/taste.js';
import { restoreItem, sendItem } from './send.js';
import { testClient, torrentProgress, TransmissionError } from './transmission.js';
import { shownDescription, translateSoon, translateStatus, translationOf } from './translate.js';
import { detectType, fetchSource, type SourceRow } from './sources/index.js';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
    super(message);
  }
}

const NSFW_COLUMN = `${IS_NSFW} AS nsfw, ${IMAGES_BLOCKED} AS no_images`;
// Must match the feed screen's since_days, or the "N new" pill counts items the feed doesn't show.
const FEED_DAYS = 7;
const COVER_RETRY_MS = 12 * 3_600_000;
const LIST_COLUMNS = `i.id, i.title, i.category, i.tags_json, i.size_bytes, i.seeders, i.leechers, i.published_at, i.state, i.score, i.score_reason, s.name AS source_name, ${NSFW_COLUMN}, ${TITLE_COLUMNS}`;
// Every item query joins its show or film, if it was recognised as one.
const ITEM_FROM = 'FROM items i JOIN sources s ON s.id = i.source_id LEFT JOIN titles t ON t.key = i.title_key';

function listRow(r: any) {
  const names = itemTitle(r);
  return {
    id: r.id,
    title: r.title,
    category: r.category,
    tags: JSON.parse(r.tags_json) as string[],
    size_bytes: r.size_bytes,
    seeders: r.seeders,
    leechers: r.leechers,
    published_at: r.published_at,
    state: r.state,
    source_name: r.source_name,
    nsfw: !!r.nsfw,
    score: r.score,
    // Only worth showing for something still to be decided on.
    score_reason: r.state === 'new' && r.score >= PICK_SCORE ? (r.score_reason ?? 'Matches your taste') : null,
    ...names,
    translation: translationOf(names.name, !!r.nsfw),
    ...(r.no_images ? { poster: null, backdrop: null, art_pending: false } : {}),
  };
}

function ftsQuery(q: string): string | null {
  const tokens = q.match(/[\p{L}\p{N}]+/gu);
  return tokens?.length ? tokens.map((t) => `"${t}"*`).join(' ') : null;
}

// Sort keys map to a column, a direction and a tiebreak on id. Cursors carry the last row's
// sort value so pages stay stable for every ordering (keyset pagination).
const SORTS = {
  date: { col: 'i.published_at', dir: 'DESC', field: 'published_at' },
  seeders: { col: 'i.seeders', dir: 'DESC', field: 'seeders' },
  leechers: { col: 'i.leechers', dir: 'DESC', field: 'leechers' },
  title: { col: 'i.title COLLATE NOCASE', dir: 'ASC', field: 'title' },
  score: { col: 'COALESCE(i.score, -1)', dir: 'DESC', field: 'score' },
} as const;
type SortKey = keyof typeof SORTS;

const encodeCursor = (value: string | number, id: number) => Buffer.from(JSON.stringify([value, id])).toString('base64url');
function decodeCursor(c: string): [string | number, number] {
  try {
    const [v, i] = JSON.parse(Buffer.from(c, 'base64url').toString());
    if ((typeof v === 'string' || Number.isFinite(v)) && Number.isInteger(i)) return [v, i];
  } catch {
    /* fall through */
  }
  throw new ApiError(400, 'bad_cursor', 'Invalid cursor');
}

const idParam = (v: unknown) => {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1) throw new ApiError(400, 'bad_id', 'Invalid id');
  return n;
};

const sourceBody = z.object({
  name: z.string().min(1).max(100),
  url: z.string().url().refine((u) => /^https?:/.test(u), 'Must be http(s)'),
  type: z.enum(['rss', 'knaben']).optional(),
  category_default: z.enum(CATEGORIES).nullable().optional(),
  enabled: z.boolean().optional(),
  interval_min: z.number().int().min(1).max(1440).optional(),
  headers_json: z.string().nullable().optional(),
  detail_headers_json: z.string().nullable().optional(),
  // Stored as bare hostnames, also when full addresses are pasted.
  detail_headers_sites: z
    .string()
    .max(1000)
    .nullable()
    .optional()
    .transform((v) => v && v.toLowerCase().split(/[\s,]+/).map((s) => s.replace(/^[a-z]+:\/\//, '').replace(/[/:].*$/, '').replace(/^\*?\./, '')).filter(Boolean).join(', ')),
  include_regex: z.string().max(500).nullable().optional(),
  exclude_regex: z.string().max(500).nullable().optional(),
  nsfw: z.boolean().optional(),
});

function checkJsonObject(v: string | null | undefined, field: string) {
  if (!v) return;
  try {
    const p = JSON.parse(v);
    if (!p || typeof p !== 'object' || Array.isArray(p)) throw new Error();
  } catch {
    throw new ApiError(400, 'bad_request', `${field} must be a JSON object, e.g. {"Cookie":"..."}`);
  }
}

function checkRegex(v: string | null | undefined, field: string) {
  if (!v) return;
  try {
    new RegExp(v);
  } catch {
    throw new ApiError(400, 'bad_request', `${field} is not a valid regular expression`);
  }
}

function sourceOut(s: SourceRow) {
  return { ...s, enabled: !!s.enabled, nsfw: !!s.nsfw, next_due_at: s.enabled ? (s.last_attempt_at ? dueAt(s) : Date.now()) : null };
}

/**
 * SQL for the category filter on items `i`. No category means everything (search); 'All' means everything but NSFW.
 * NSFW includes items from marked sources whatever their category, and those show up nowhere else.
 */
function categoryFilter(category?: string): { sql: string; params: string[] } {
  if (!category) return { sql: '1', params: [] };
  if (category === 'NSFW') return { sql: IS_NSFW, params: [] };
  if (category === 'All') return { sql: `NOT ${IS_NSFW}`, params: [] };
  return { sql: `i.category = ? AND NOT ${IS_NSFW}`, params: [category] };
}

export function registerRoutes(app: FastifyInstance) {
  registerPickRoutes(app);

  // ---- items ----------------------------------------------------------------
  app.get('/items', async (req) => {
    const q = z
      .object({
        state: z.string().default('new'),
        category: z.string().optional(),
        q: z.string().optional(),
        cursor: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(100).default(50),
        min_res: z.coerce.number().int().optional(),
        min_seeders: z.coerce.number().int().optional(),
        since_days: z.coerce.number().optional(),
        sort: z.enum(['date', 'seeders', 'leechers', 'title', 'score']).default('date'),
        order: z.enum(['asc', 'desc']).optional(),
      })
      .parse(req.query);

    const states = q.state.split(',').filter((s) => ['new', 'sent', 'hidden'].includes(s));
    if (!states.length) throw new ApiError(400, 'bad_request', 'Invalid state');
    const where: string[] = [`i.state IN (${states.map(() => '?').join(',')})`];
    const params: unknown[] = [...states];
    let join = '';

    const inCategory = categoryFilter(q.category);
    where.push(inCategory.sql);
    params.push(...inCategory.params);
    if (q.min_res) (where.push('i.resolution >= ?'), params.push(q.min_res));
    if (q.min_seeders) (where.push('i.seeders >= ?'), params.push(q.min_seeders));
    if (q.since_days) (where.push('i.published_at >= ?'), params.push(Date.now() - q.since_days * 86_400_000));
    if (q.q !== undefined && q.q.trim()) {
      const fts = ftsQuery(q.q);
      if (!fts) return { items: [], next_cursor: null, total: 0 };
      join = 'JOIN items_fts ON items_fts.rowid = i.id';
      where.push('items_fts MATCH ?');
      params.push(fts);
    }

    const base = `${ITEM_FROM} ${join} WHERE ${where.join(' AND ')}`;
    const total = (db.prepare(`SELECT COUNT(*) AS n ${base}`).get(...params) as { n: number }).n;

    const sort = { ...SORTS[q.sort as SortKey] } as { col: string; dir: 'ASC' | 'DESC'; field: string };
    if (q.order) sort.dir = q.order === 'asc' ? 'ASC' : 'DESC';
    const cmp = sort.dir === 'DESC' ? '<' : '>';
    const pageWhere = [...where];
    const pageParams = [...params];
    if (q.cursor) {
      const [v, id] = decodeCursor(q.cursor);
      pageWhere.push(`(${sort.col} ${cmp} ? OR (${sort.col} = ? AND i.id ${cmp} ?))`);
      pageParams.push(v, v, id);
    }
    const rows = db
      .prepare(
        `SELECT ${LIST_COLUMNS} ${ITEM_FROM} ${join} WHERE ${pageWhere.join(' AND ')} ORDER BY ${sort.col} ${sort.dir}, i.id ${sort.dir} LIMIT ?`,
      )
      .all(...pageParams, q.limit + 1) as any[];

    const hasMore = rows.length > q.limit;
    const page = rows.slice(0, q.limit);
    const last = page[page.length - 1];
    return { items: page.map(listRow), next_cursor: hasMore && last ? encodeCursor(last[sort.field] ?? -1, last.id) : null, total };
  });

  app.get('/items/:id', async (req) => {
    const id = idParam((req.params as any).id);
    const row = db.prepare(`SELECT i.*, s.name AS source_name, ${NSFW_COLUMN}, ${TITLE_COLUMNS}, t.cast_json, t.summary ${ITEM_FROM} WHERE i.id = ?`).get(id) as any;
    if (!row) throw new ApiError(404, 'not_found', 'Item not found');

    // 'ok' with an error means we made do without the uploader's page; it may be there by now.
    // StashDB often gets a scene days after its release.
    const wantsCover = row.nsfw && !row.no_images && stashConfigured() && !row.poster_source?.startsWith('StashDB') && (row.poster_source || !db.prepare(`SELECT 1 FROM item_images WHERE item_id = ? AND status = 'ok'`).get(id));
    const retryAfter = row.details_status === 'failed' ? 10 * 60_000 : row.details_status === 'ok' && row.details_error ? 2 * 3_600_000 : wantsCover ? 12 * 3_600_000 : Infinity;
    const stale = Date.now() - (row.details_fetched_at ?? 0) > retryAfter;
    if (row.details_status === 'pending') enqueueDetails(id, { first: true });
    if (row.details_status === 'none' || stale) {
      enqueueDetails(id, { force: true, first: true });
      row.details_status = 'pending';
    }

    if (!row.no_images) void ensureTitle(row.title_key).catch(() => {});

    const files = db.prepare('SELECT path, size_bytes FROM item_files WHERE item_id = ?').all(id);
    const images = db
      .prepare('SELECT id, source_url, width, height, status FROM item_images WHERE item_id = ? ORDER BY id')
      .all(row.no_images ? null : id)
      .map((im: any) => ({ id: im.id, source_url: im.source_url, width: im.width, height: im.height, status: im.status, url: `/api/images/${im.id}` }));

    const releases = row.group_key
      ? (db.prepare(`SELECT ${LIST_COLUMNS} ${ITEM_FROM} WHERE ${GROUP_KEY} = ? AND (i.state != 'hidden' OR i.id = ?) ORDER BY i.resolution DESC, i.seeders DESC LIMIT 60`).all(row.group_key, id) as any[]).map(listRow)
      : [];

    const description = shownDescription(row);
    return {
      ...listRow(row),
      cast: JSON.parse(row.cast_json ?? '[]') as string[],
      releases,
      images_blocked: !!row.no_images,
      origin: row.origin,
      info_hash: row.info_hash.startsWith('x-') ? null : row.info_hash,
      magnet: row.magnet,
      details_url: row.details_url,
      // An episode's own text already includes the show's.
      summary: row.details_source ? [] : htmlToParagraphs(row.summary),
      description,
      description_en: description.map((p) => translationOf(p, !!row.nsfw)),
      translating: translateSoon(id),
      details_status: row.details_status,
      details_error: row.details_error,
      details_source: row.details_source,
      poster_source: row.poster_source,
      files,
      images,
    };
  });

  app.post('/items/:id/refresh-details', async (req) => {
    const id = idParam((req.params as any).id);
    enqueueDetails(id, { force: true, first: true });
    return { ok: true };
  });

  app.post('/items/:id/download', async (req) => {
    const id = idParam((req.params as any).id);
    const body = z.object({ download_dir: z.string().optional(), paused: z.boolean().optional() }).parse(req.body ?? {});
    try {
      const sent = await sendItem(id, { downloadDir: body.download_dir, paused: body.paused });
      if (!sent) throw new ApiError(404, 'not_found', 'Item not found');
      return { ok: true, state: 'sent', ...sent };
    } catch (e) {
      if (e instanceof TransmissionError) throw new ApiError(502, e.code, e.message);
      throw e;
    }
  });

  app.post('/items/:id/hide', async (req) => {
    const id = idParam((req.params as any).id);
    const { group } = z.object({ group: z.boolean().optional() }).parse(req.body ?? {});
    const row = db.prepare(`SELECT ${GROUP_KEY} AS group_key ${ITEM_FROM} WHERE i.id = ?`).get(id) as { group_key: string | null } | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Item not found');
    // With group, the other versions of the same episode or film go too, except ones already sent.
    const others = group && row.group_key ? row.group_key : null;
    const ids = db.transaction(() => {
      const found = db
        .prepare(`SELECT i.id ${ITEM_FROM} WHERE i.id = @id OR (@others IS NOT NULL AND i.state = 'new' AND ${GROUP_KEY} = @others)`)
        .all({ id, others }) as Array<{ id: number }>;
      const set = db.prepare(`UPDATE items SET state = 'hidden' WHERE id = ?`);
      for (const f of found) {
        recordChoice(f.id, 'hide');
        set.run(f.id);
      }
      return found.map((f) => f.id);
    })();
    return { ok: true, state: 'hidden', ids };
  });

  app.post('/items/:id/restore', async (req) => {
    const id = idParam((req.params as any).id);
    const { remove_from_client } = z.object({ remove_from_client: z.coerce.boolean().optional() }).parse(req.query);
    try {
      const state = await restoreItem(id, !!remove_from_client);
      if (!state) throw new ApiError(404, 'not_found', 'Item not found');
      return { ok: true, state };
    } catch (e) {
      if (e instanceof TransmissionError) throw new ApiError(502, e.code, e.message);
      throw e;
    }
  });

  // ---- images ---------------------------------------------------------------
  app.get('/images/:id', async (req, reply) => {
    const id = idParam((req.params as any).id);
    const img = db.prepare(`SELECT m.local_path FROM item_images m JOIN items i ON i.id = m.item_id WHERE m.id = ? AND m.status = 'ok' AND NOT ${IMAGES_BLOCKED}`).get(id) as { local_path: string } | undefined;
    if (!img?.local_path) throw new ApiError(404, 'not_found', 'Image not found');
    const file = path.join(IMAGES_DIR, path.basename(img.local_path));
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Image not found');
    return reply.header('cache-control', 'private, max-age=31536000, immutable').type('image/webp').send(fs.createReadStream(file));
  });

  app.get('/art/:id/:kind', async (req, reply) => {
    const { kind } = req.params as any;
    if (kind !== 'poster' && kind !== 'backdrop') throw new ApiError(404, 'not_found', 'Image not found');
    const file = artFile(idParam((req.params as any).id), kind);
    if (!fs.existsSync(file)) throw new ApiError(404, 'not_found', 'Image not found');
    return reply.header('cache-control', 'private, max-age=2592000').type('image/webp').send(fs.createReadStream(file));
  });

  // The image for an NSFW card, asked for only by devices that chose to show them. Looks for one the first time.
  app.get('/items/:id/cover', async (req) => {
    const id = idParam((req.params as any).id);
    const row = db.prepare(`SELECT i.details_status, i.details_fetched_at, ${NSFW_COLUMN}, (SELECT m.id FROM item_images m WHERE m.item_id = i.id AND m.status = 'ok' ORDER BY m.id LIMIT 1) AS image_id FROM items i WHERE i.id = ?`).get(id) as
      | { details_status: string; details_fetched_at: number | null; nsfw: number; no_images: number; image_id: number | null }
      | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Item not found');
    if (row.no_images) return { url: null, pending: false };
    if (row.image_id) return { url: `/api/images/${row.image_id}`, pending: false };
    // Scrolling past a card asks for far less than opening it, so what wasn't found is left alone for longer.
    const due = row.details_status === 'none' || (row.details_status !== 'pending' && Date.now() - (row.details_fetched_at ?? 0) > COVER_RETRY_MS);
    if (row.nsfw && due) enqueueDetails(id, { force: true, first: true });
    return { url: null, pending: !!row.nsfw && (due || row.details_status === 'pending') };
  });

  // Live progress of sent items, keyed by item id.
  app.get('/downloads', async () => {
    const sent = db
      .prepare(`SELECT id, client_torrent_id AS hash FROM items WHERE state = 'sent' AND client_torrent_id IS NOT NULL ORDER BY sent_at DESC LIMIT 100`)
      .all() as Array<{ id: number; hash: string }>;
    if (!sent.length || !getSetting('transmission_url')) return { items: {} };
    try {
      const byHash = await torrentProgress(sent.map((s) => s.hash));
      return { items: Object.fromEntries(sent.flatMap((s) => (byHash[s.hash.toLowerCase()] ? [[s.id, byHash[s.hash.toLowerCase()]]] : []))) };
    } catch (e) {
      return { items: {}, error: (e as Error).message };
    }
  });

  // ---- sources --------------------------------------------------------------
  app.get('/sources', async () => (db.prepare('SELECT * FROM sources ORDER BY id').all() as SourceRow[]).map(sourceOut));

  app.post('/sources', async (req, reply) => {
    const b = sourceBody.parse(req.body);
    checkJsonObject(b.headers_json, 'headers_json');
    checkJsonObject(b.detail_headers_json, 'detail_headers_json');
    checkRegex(b.include_regex, 'include_regex');
    checkRegex(b.exclude_regex, 'exclude_regex');
    const r = db
      .prepare(
        `INSERT INTO sources (name, url, type, category_default, enabled, interval_min, headers_json, detail_headers_json, detail_headers_sites, include_regex, exclude_regex, nsfw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(b.name, b.url, b.type ?? detectType(b.url), b.category_default ?? null, b.enabled === false ? 0 : 1, b.interval_min ?? 15, b.headers_json ?? null, b.detail_headers_json ?? null, b.detail_headers_sites || null, b.include_regex ?? null, b.exclude_regex ?? null, b.nsfw ? 1 : 0);
    const id = Number(r.lastInsertRowid);
    void pollSource(id);
    reply.code(201);
    return sourceOut(db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as SourceRow);
  });

  app.patch('/sources/:id', async (req) => {
    const id = idParam((req.params as any).id);
    const b = sourceBody.partial().parse(req.body);
    checkJsonObject(b.headers_json, 'headers_json');
    checkJsonObject(b.detail_headers_json, 'detail_headers_json');
    checkRegex(b.include_regex, 'include_regex');
    checkRegex(b.exclude_regex, 'exclude_regex');
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined) continue;
      sets.push(`${k} = ?`);
      vals.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
    }
    if (sets.length) {
      // Re-enabling or editing the URL resets backoff so the change takes effect promptly.
      if ('enabled' in b || 'url' in b) sets.push('fail_count = 0');
      db.transaction(() => {
        const before = db.prepare('SELECT category_default FROM sources WHERE id = ?').get(id) as { category_default: string | null } | undefined;
        if (!before) throw new ApiError(404, 'not_found', 'Source not found');
        db.prepare(`UPDATE sources SET ${sets.join(', ')} WHERE id = ?`).run(...vals, id);
        if (b.category_default !== undefined && b.category_default !== before.category_default) refileSource(id, before.category_default, b.category_default);
      })();
      startCatalogue();
    }
    const row = db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as SourceRow | undefined;
    if (!row) throw new ApiError(404, 'not_found', 'Source not found');
    return sourceOut(row);
  });

  app.delete('/sources/:id', async (req) => {
    const id = idParam((req.params as any).id);
    const imgs = db.prepare('SELECT local_path FROM item_images WHERE item_id IN (SELECT id FROM items WHERE source_id = ?)').all(id) as any[];
    const r = db.prepare('DELETE FROM sources WHERE id = ?').run(id);
    if (!r.changes) throw new ApiError(404, 'not_found', 'Source not found');
    removeImageFiles(imgs);
    return { ok: true };
  });

  // Test a saved source (by id) or an unsaved draft (url/type/headers in body) without storing anything.
  app.post('/sources/test', async (req) => {
    const b = sourceBody.pick({ url: true, type: true, headers_json: true }).parse(req.body);
    checkJsonObject(b.headers_json, 'headers_json');
    const type = b.type ?? detectType(b.url);
    try {
      const items = await fetchSource({ url: b.url, type, headers_json: b.headers_json ?? null });
      return { ok: true, type, count: items.length, sample: items.slice(0, 5).map((i) => i.title) };
    } catch (e) {
      return { ok: false, type, count: 0, sample: [], error: (e as Error).message };
    }
  });

  app.post('/sources/:id/test', async (req) => {
    const id = idParam((req.params as any).id);
    const s = db.prepare('SELECT * FROM sources WHERE id = ?').get(id) as SourceRow | undefined;
    if (!s) throw new ApiError(404, 'not_found', 'Source not found');
    try {
      const items = await fetchSource(s);
      return { ok: true, type: s.type, count: items.length, sample: items.slice(0, 5).map((i) => i.title) };
    } catch (e) {
      return { ok: false, type: s.type, count: 0, sample: [], error: (e as Error).message };
    }
  });

  app.post('/sources/:id/poll', async (req) => {
    const id = idParam((req.params as any).id);
    return pollSource(id);
  });

  app.post('/ingest/poll', async () => {
    const results = await pollAll();
    return { ok: results.every((r) => r.ok), added: results.reduce((a, r) => a + r.added, 0), results };
  });

  // ---- status / settings / maintenance -------------------------------------
  app.get('/status', async (req) => {
    const { since, category } = z.object({ since: z.coerce.number().optional(), category: z.string().optional() }).parse(req.query);
    const inCategory = categoryFilter(category);
    const newSince = since
      ? (db.prepare(`SELECT COUNT(*) AS n FROM items i WHERE i.created_at > ? AND i.state = 'new' AND i.published_at >= ? AND ${inCategory.sql}`).get(since, Date.now() - FEED_DAYS * 86_400_000, ...inCategory.params) as { n: number }).n
      : 0;
    const totals = db.prepare('SELECT COUNT(*) AS n, MAX(created_at) AS newest FROM items').get() as { n: number; newest: number | null };
    const srcs = db.prepare('SELECT enabled, last_status, interval_min FROM sources').all() as any[];
    const enabled = srcs.filter((s) => s.enabled);
    return {
      version: VERSION,
      build: BUILD_SHA,
      token_warning: TOKEN_IS_PLACEHOLDER ? 'placeholder' : TOKEN_IS_WEAK ? 'weak' : null,
      next_poll_at: nextPollAt(),
      poll_interval_min: enabled.length ? Math.min(...enabled.map((s) => s.interval_min)) : null,
      items_total: totals.n,
      newest_created_at: totals.newest,
      new_since: newSince,
      sources_ok: enabled.filter((s) => s.last_status !== 'error').length,
      sources_error: enabled.filter((s) => s.last_status === 'error').length,
      client_configured: !!getSetting('transmission_url'),
      details_waiting: aheadWaiting(),
    };
  });

  app.get('/log', async (req) => {
    const q = z.object({ area: z.enum(LOG_AREAS).optional(), problems: z.enum(['0', '1']).optional(), limit: z.coerce.number().int().min(1).max(1000).default(300) }).parse(req.query);
    return {
      entries: readLog({ area: q.area, problems: q.problems === '1', limit: q.limit }).map((e) => ({ ...e, nsfw: !!e.nsfw })),
      ahead: aheadState(),
      uptime_s: Math.round(process.uptime()),
      memory_mb: Math.round(process.memoryUsage.rss() / 1024 ** 2),
    };
  });

  const settingsOut = () => ({
    transmission_url: getSetting('transmission_url'),
    transmission_user: getSetting('transmission_user'),
    transmission_password_set: !!getSetting('transmission_password'),
    download_dir: getSetting('download_dir'),
    start_paused: getSetting('start_paused') === '1',
    prune_days: Number(getSetting('prune_days')),
    auto_prune: getSetting('auto_prune') === '1',
    prefetch_details: getSetting('prefetch_details') === '1',
    stashdb_key_set: !!getSetting('stashdb_key'),
    translate: getSetting('translate') === '1',
    translate_status: translateStatus(),
  });

  app.get('/settings', async () => settingsOut());

  app.put('/settings', async (req) => {
    const b = z
      .object({
        transmission_url: z.string().max(300).optional(),
        transmission_user: z.string().max(200).optional(),
        transmission_password: z.string().max(200).optional(), // omit to keep, send "" to clear
        download_dir: z.string().max(500).optional(),
        start_paused: z.boolean().optional(),
        prune_days: z.number().int().min(1).max(3650).optional(),
        auto_prune: z.boolean().optional(),
        prefetch_details: z.boolean().optional(),
        translate: z.boolean().optional(),
        stashdb_key: z.string().trim().max(2000).regex(/^[\w.-]*$/, 'That does not look like a StashDB key').optional(), // omit to keep, send "" to clear
      })
      .parse(req.body);
    if (b.stashdb_key) {
      await checkStashKey(b.stashdb_key).catch((e: Error) => {
        if (e instanceof StashKeyRejected) throw new ApiError(400, 'bad_request', `${e.message}. Copy it again from your StashDB profile.`);
        throw new ApiError(502, 'stashdb_unreachable', `Not saved, because the key couldn't be checked: ${e.message}`);
      });
    }
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined || !(k in SETTING_DEFAULTS)) continue;
      setSetting(k, typeof v === 'boolean' ? (v ? '1' : '0') : String(v));
    }
    if (b.stashdb_key) rereadNsfw();
    return settingsOut();
  });

  app.post('/settings/test-client', async () => {
    try {
      return { ok: true, ...(await testClient()) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  });

  app.post('/maintenance/prune', async (req) => {
    const { older_than_days } = z.object({ older_than_days: z.number().int().min(1).max(3650) }).parse(req.body);
    return { ok: true, deleted: prune(older_than_days) };
  });
}
