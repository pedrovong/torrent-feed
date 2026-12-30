import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { db } from '../db.js';
import { gpu, embeddingsConfigured, testEmbeddings } from './embed.js';
import { autoStatus, judgedPicks, MIN_JUDGED, MIN_RIGHT, runPicks, sync, trackRecord } from './engine.js';
import { jellyfinConfigured, jellyfinUsers } from './jellyfin.js';
import { retryTranslating } from '../translate.js';
import { AUTO_CATEGORIES, autoCategories, pickSetting, PICK_DEFAULTS, recordChoice, setPickSetting, type PickSetting } from './store.js';

const settingsBody = z
  .object({
    jellyfin_url: z.string().trim().max(300),
    jellyfin_key: z.string().trim().max(200), // omit to keep, send "" to clear
    jellyfin_user: z.string().max(100),
    ollama_url: z.string().trim().max(300),
    ollama_model: z.string().trim().max(100),
    ollama_translate_model: z.string().trim().max(100),
    auto_categories: z.array(z.enum(AUTO_CATEGORIES)),
    auto_max_per_day: z.number().int().min(1).max(50),
    auto_max_gb_per_day: z.number().min(1).max(5000),
    auto_min_seeders: z.number().int().min(1).max(10_000),
    auto_min_free_gb: z.number().min(1).max(1_000_000),
    auto_min_resolution: z.union([z.literal(480), z.literal(720), z.literal(1080), z.literal(2160)]),
  })
  .partial();

const settingsOut = () => ({
  jellyfin_url: pickSetting('jellyfin_url'),
  jellyfin_key_set: !!pickSetting('jellyfin_key'),
  jellyfin_user: pickSetting('jellyfin_user'),
  ollama_url: pickSetting('ollama_url'),
  ollama_model: pickSetting('ollama_model'),
  ollama_translate_model: pickSetting('ollama_translate_model'),
  auto_categories: autoCategories(),
  auto_max_per_day: Number(pickSetting('auto_max_per_day')),
  auto_max_gb_per_day: Number(pickSetting('auto_max_gb_per_day')),
  auto_min_seeders: Number(pickSetting('auto_min_seeders')),
  auto_min_free_gb: Number(pickSetting('auto_min_free_gb')),
  auto_min_resolution: Number(pickSetting('auto_min_resolution')),
});

function overview() {
  const picks = judgedPicks();
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  return {
    settings: settingsOut(),
    learned: {
      sent: n(`SELECT COUNT(DISTINCT info_hash) AS n FROM choices WHERE action = 'send' AND auto = 0`),
      hidden: n(`SELECT COUNT(DISTINCT info_hash) AS n FROM choices WHERE action = 'hide'`),
      jellyfin_titles: n(`SELECT COUNT(*) AS n FROM library WHERE source = 'jellyfin' AND kind != 'episode'`),
      jellyfin_watched: n(`SELECT COUNT(*) AS n FROM library WHERE source = 'jellyfin' AND kind != 'episode' AND signal > 0.5`),
    },
    jellyfin: { configured: jellyfinConfigured(), ...sync.jellyfin },
    gpu: { ...gpu, configured: embeddingsConfigured() },
    auto: { needed: MIN_JUDGED, needed_right: MIN_RIGHT, error: autoCategories().length ? autoStatus() : null, track: trackRecord(picks) },
    picks: picks.slice(0, 100).map(({ info_hash: _h, title_key: _k, ...p }) => ({ ...p, auto: !!p.auto })),
  };
}

export function registerPickRoutes(app: FastifyInstance) {
  app.post('/items/:id/opened', async (req) => {
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    recordChoice(id, 'open');
    return { ok: true };
  });

  app.get('/picks', async () => overview());

  app.put('/picks/settings', async (req, reply) => {
    const b = settingsBody.parse(req.body);
    if (b.auto_categories) {
      const proven = new Set(trackRecord().filter((t) => t.proven).map((t) => t.category as string));
      const already = autoCategories() as string[];
      const early = b.auto_categories.find((c) => !proven.has(c) && !already.includes(c));
      if (early) return reply.code(409).send({ error: { code: 'not_proven', message: `${early} picks need ${MIN_JUDGED} results with ${MIN_RIGHT * 100}% right first` } });
    }
    for (const [k, v] of Object.entries(b)) {
      if (v === undefined || !(k in PICK_DEFAULTS)) continue;
      setPickSetting(k as PickSetting, Array.isArray(v) ? JSON.stringify(v) : String(v));
    }
    if (b.ollama_url !== undefined || b.ollama_translate_model !== undefined) retryTranslating();
    // A different server has different users.
    if (b.jellyfin_url !== undefined && b.jellyfin_user === undefined) setPickSetting('jellyfin_user', '');
    return settingsOut();
  });

  app.get('/picks/jellyfin-users', async () => {
    if (!jellyfinConfigured()) return { users: [], error: null };
    try {
      return { users: await jellyfinUsers(), error: null };
    } catch (e) {
      return { users: [], error: (e as Error).message };
    }
  });

  /** Checks both connections, then re-reads the library and scores again. */
  app.post('/picks/sync', async () => {
    await testEmbeddings();
    await runPicks({ sync: true });
    return overview();
  });
}
