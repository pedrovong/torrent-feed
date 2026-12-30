import fs from 'node:fs';
import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import Fastify from 'fastify';
import fastifyCompress from '@fastify/compress';
import fastifyStatic from '@fastify/static';
import { ZodError } from 'zod';
import { authenticateSession, registerAuthRoutes, registerPublicAuthRoutes } from './auth.js';
import { API_TOKEN, HOST, PORT, TOKEN_GENERATED, TOKEN_IS_PLACEHOLDER, TOKEN_IS_WEAK, TRUST_PROXY, BUILD_SHA, VERSION, WEB_DIR, DATA_DIR } from './config.js';
import './db.js';
import { createGuessLimiter } from './guessLimit.js';
import { log, logStart, logStop } from './log.js';
import { startScheduler } from './ingest.js';
import { startPicks } from './picks/engine.js';
import { startTranslating } from './translate.js';
import { ApiError, registerRoutes } from './routes.js';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, trustProxy: TRUST_PROXY });

// ---- browser hardening and compression ---------------------------------------
const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob: data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  "worker-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');
app.addHook('onRequest', async (_req, reply) => {
  reply.headers({
    'content-security-policy': CSP,
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
  });
});
await app.register(fastifyCompress);

// ---- auth (bearer token) + rate-limit on failures ---------------------------
const guesses = createGuessLimiter();

function tokenMatches(given: string): boolean {
  const a = Buffer.from(given);
  const b = Buffer.from(API_TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

app.register(async (api) => registerPublicAuthRoutes(api), { prefix: '/api' });

app.register(
  async (api) => {
    api.addHook('onRequest', async (req, reply) => {
      if (req.url.startsWith('/api/health')) return;
      // Before the failure limit, so wrong token guesses can't lock out a signed-in device.
      if (authenticateSession(req, reply)) return;
      if (guesses.blocked(req.ip)) throw new ApiError(429, 'rate_limited', 'Too many failed attempts, try again later');

      const header = req.headers.authorization ?? '';
      const given = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (given && tokenMatches(given)) return guesses.succeeded(req.ip);
      guesses.failed(req.ip);
      throw new ApiError(401, 'unauthorized', 'Missing or invalid API token');
    });

    api.get('/health', async () => ({ ok: true, version: VERSION }));
    registerRoutes(api);
    registerAuthRoutes(api);
  },
  { prefix: '/api' },
);

app.setErrorHandler((err: any, _req, reply) => {
  if (err instanceof ApiError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
  if (err instanceof ZodError) {
    const msg = err.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ');
    return reply.code(400).send({ error: { code: 'bad_request', message: msg } });
  }
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code ?? 'bad_request', message: err.message } });
  app.log.error(err);
  return reply.code(500).send({ error: { code: 'internal', message: 'Internal server error' } });
});

// ---- built web app (SPA) ----------------------------------------------------
if (fs.existsSync(path.join(WEB_DIR, 'index.html'))) {
  await app.register(fastifyStatic, {
    root: WEB_DIR,
    wildcard: false,
    // Vite puts a content hash in these names, so a changed file always has a new address.
    setHeaders: (reply, file) => {
      if (path.relative(WEB_DIR, file).startsWith(`assets${path.sep}`)) reply.header('cache-control', 'public, max-age=31536000, immutable');
    },
  });
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) return reply.code(404).send({ error: { code: 'not_found', message: 'Not found' } });
    return reply.sendFile('index.html');
  });
} else {
  app.log.warn(`Web build not found at ${WEB_DIR}; serving API only`);
}

logStart(BUILD_SHA?.slice(0, 7) ?? VERSION);
process.on('uncaughtExceptionMonitor', (e) => log('Server', 'error', `Crashed: ${e instanceof Error ? e.message : e}`));
const stopScheduler = startScheduler();
const stopPicks = startPicks((e) => {
  app.log.error(e, 'smart picks');
  log('Picks', 'error', (e as Error).message);
});
const stopTranslating = startTranslating();
const shutdown = async () => {
  stopScheduler();
  stopPicks();
  stopTranslating();
  logStop();
  await app.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

await app.listen({ port: PORT, host: HOST });
app.log.info(`Torrent Feed server v${VERSION} listening on ${HOST}:${PORT}, data in ${DATA_DIR}`);
if (TOKEN_IS_PLACEHOLDER) app.log.warn(`API_TOKEN is still the example value, which is public, so it is ignored. Using the token in ${path.join(DATA_DIR, 'api-token')} instead.`);
if (TOKEN_IS_WEAK) app.log.warn('API_TOKEN is short enough to guess. Use at least 20 random characters, e.g. from: openssl rand -base64 32');
if (TOKEN_GENERATED) app.log.warn(`No usable API_TOKEN set. Generated one and saved it to ${path.join(DATA_DIR, 'api-token')}: ${API_TOKEN}`);
