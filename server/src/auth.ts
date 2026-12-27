import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { db, getSetting, setSetting } from './db.js';
import { ApiError } from './routes.js';

/**
 * Passkey sign-in. The API token stays valid (first sign-in and recovery); a passkey exchanges a
 * signed challenge for a session cookie.
 *
 * Nothing here depends on the client IP or on proxy headers. There is no secret to guess: a sign-in
 * needs a signature from a registered key, and session ids are 256 random bits.
 */
db.exec(`
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,                         -- WebAuthn credential id (base64url)
  public_key BLOB NOT NULL,
  counter INTEGER NOT NULL DEFAULT 0,
  transports_json TEXT NOT NULL DEFAULT '[]',
  name TEXT NOT NULL,
  origin TEXT NOT NULL,                        -- the address it was created on, the only one it can sign in to
  rp_id TEXT NOT NULL,                         -- hostname of origin
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,                 -- sha256 of the cookie value
  passkey_id TEXT NOT NULL REFERENCES passkeys(id) ON DELETE CASCADE,
  secure INTEGER NOT NULL,
  renewed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
`);

const COOKIE = 'torrent_feed_session';
const DAY_MS = 86_400_000;
const SESSION_MS = 90 * DAY_MS; // since last use
const CHALLENGE_MS = 5 * 60_000;
const BODY_LIMIT = 64 * 1024;

// ---- challenges --------------------------------------------------------------
// Signed instead of stored, so strangers asking for challenges can't use up memory.
// Only challenges that led to a successful verification are remembered, to block replays.

type Purpose = 'register' | 'login';
const challengeKey = randomBytes(32);
const usedChallenges = new Map<string, number>();

const challengeMac = (purpose: Purpose, body: Uint8Array) => createHmac('sha256', challengeKey).update(purpose).update(body).digest();

function createChallenge(purpose: Purpose): Uint8Array<ArrayBuffer> {
  const body = Buffer.alloc(24);
  randomBytes(16).copy(body);
  body.writeBigUInt64BE(BigInt(Date.now() + CHALLENGE_MS), 16);
  return new Uint8Array(Buffer.concat([body, challengeMac(purpose, body)]));
}

function challengeIsValid(purpose: Purpose, challenge: string): boolean {
  const raw = Buffer.from(challenge, 'base64url');
  if (raw.length !== 56 || usedChallenges.has(raw.toString('base64url'))) return false;
  const body = raw.subarray(0, 24);
  return timingSafeEqual(raw.subarray(24), challengeMac(purpose, body)) && Number(body.readBigUInt64BE(16)) > Date.now();
}

/** Call after the signature checked out. Throws if a concurrent request already used the same challenge. */
function consumeChallenge(clientDataJSON: string) {
  const now = Date.now();
  for (const [c, expires] of usedChallenges) if (expires <= now) usedChallenges.delete(c);
  const { challenge } = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString()) as { challenge: string };
  const key = Buffer.from(challenge, 'base64url').toString('base64url');
  if (usedChallenges.has(key)) throw rejected();
  usedChallenges.set(key, now + CHALLENGE_MS);
}

// ---- sessions ----------------------------------------------------------------

const hash = (v: string) => createHash('sha256').update(v).digest('hex');

function sessionCookie(req: FastifyRequest): string | null {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0 && part.slice(0, eq).trim() === COOKIE) return part.slice(eq + 1).trim() || null;
  }
  return null;
}

function setCookie(reply: FastifyReply, value: string, maxAgeMs: number, secure: boolean) {
  reply.header('set-cookie', `${COOKIE}=${value}; Path=/api; Max-Age=${Math.floor(maxAgeMs / 1000)}; HttpOnly; SameSite=Strict${secure ? '; Secure' : ''}`);
}

function startSession(reply: FastifyReply, passkeyId: string, secure: boolean) {
  const now = Date.now();
  const token = randomBytes(32).toString('base64url');
  db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now);
  db.prepare('INSERT INTO sessions (token_hash, passkey_id, secure, renewed_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(hash(token), passkeyId, secure ? 1 : 0, now, now + SESSION_MS);
  setCookie(reply, token, SESSION_MS, secure);
}

interface Session {
  token_hash: string;
  passkey_id: string;
  secure: number;
  renewed_at: number;
}

function findSession(req: FastifyRequest): Session | undefined {
  const token = sessionCookie(req);
  if (!token) return undefined;
  return db.prepare('SELECT token_hash, passkey_id, secure, renewed_at FROM sessions WHERE token_hash = ? AND expires_at > ?').get(hash(token), Date.now()) as Session | undefined;
}

/** True when the request carries a valid session cookie. Extends the session at most once a day. */
export function authenticateSession(req: FastifyRequest, reply: FastifyReply): boolean {
  const s = findSession(req);
  if (!s) return false;
  // SameSite=Strict still lets other apps on sibling subdomains send the cookie. They can't add a
  // custom header without a CORS preflight, which this server never approves.
  if (req.method !== 'GET' && req.method !== 'HEAD' && !req.headers['x-torrent-feed']) {
    throw new ApiError(403, 'csrf', 'Missing x-torrent-feed header');
  }
  const now = Date.now();
  if (now - s.renewed_at > DAY_MS) {
    db.prepare('UPDATE sessions SET renewed_at = ?, expires_at = ? WHERE token_hash = ?').run(now, now + SESSION_MS, s.token_hash);
    setCookie(reply, sessionCookie(req)!, SESSION_MS, !!s.secure);
  }
  return true;
}

// ---- passkeys ----------------------------------------------------------------

interface PasskeyRow {
  id: string;
  public_key: Buffer;
  counter: number;
  transports_json: string;
  name: string;
  origin: string;
  rp_id: string;
  created_at: number;
  last_used_at: number | null;
}

const rejected = () => new ApiError(400, 'passkey_rejected', 'Passkey was not accepted, please try again');

/** The page's address as reported by the browser. Independent of how the reverse proxy sets Host. */
function requestOrigin(req: FastifyRequest): { origin: string; rpId: string; secure: boolean } {
  try {
    const u = new URL(req.headers.origin ?? '');
    const secure = u.protocol === 'https:';
    if (secure || (u.protocol === 'http:' && u.hostname === 'localhost')) return { origin: u.origin, rpId: u.hostname, secure };
  } catch {
    /* fall through */
  }
  throw new ApiError(400, 'insecure_origin', 'Passkeys only work when the app is opened over HTTPS');
}

function userId(): Uint8Array<ArrayBuffer> {
  let id = getSetting('webauthn_user_id');
  if (!id) setSetting('webauthn_user_id', (id = randomBytes(32).toString('base64url')));
  return new Uint8Array(Buffer.from(id, 'base64url'));
}

const credentialBody = z.object({ id: z.string().min(1).max(2000), response: z.object({ clientDataJSON: z.string() }).loose() }).loose();

/** Routes that must work before signing in. Register these outside the authenticated scope. */
export function registerPublicAuthRoutes(app: FastifyInstance) {
  // Looks only at the cookie: reporting on a bearer token here would sidestep the limit on wrong guesses.
  app.get('/auth/session', async (req) => {
    const { host } = z.object({ host: z.string().max(255).default('') }).parse(req.query);
    return { signed_in: !!findSession(req), passkeys: !!db.prepare('SELECT 1 FROM passkeys WHERE rp_id = ?').get(host) };
  });

  app.post('/auth/login/options', { bodyLimit: BODY_LIMIT }, async (req) =>
    // No allowCredentials: the device offers its own passkeys, and we don't reveal which ones exist.
    generateAuthenticationOptions({ rpID: requestOrigin(req).rpId, challenge: createChallenge('login'), userVerification: 'required', timeout: CHALLENGE_MS }),
  );

  app.post('/auth/login/verify', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const body = credentialBody.parse(req.body);
    const key = db.prepare('SELECT * FROM passkeys WHERE id = ?').get(body.id) as PasskeyRow | undefined;
    if (!key) throw new ApiError(400, 'passkey_unknown', 'This passkey is no longer registered. Sign in with the API token.');
    const result = await verifyAuthenticationResponse({
      response: body as unknown as AuthenticationResponseJSON,
      expectedChallenge: (c) => challengeIsValid('login', c),
      expectedOrigin: key.origin,
      expectedRPID: key.rp_id,
      requireUserVerification: true,
      credential: { id: key.id, publicKey: new Uint8Array(key.public_key), counter: key.counter, transports: JSON.parse(key.transports_json) },
    }).catch((e) => {
      req.log.warn({ reason: (e as Error).message }, 'passkey sign-in rejected');
      throw rejected();
    });
    if (!result.verified) throw rejected();
    consumeChallenge(body.response.clientDataJSON);
    db.prepare('UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?').run(result.authenticationInfo.newCounter, Date.now(), key.id);
    startSession(reply, key.id, key.origin.startsWith('https:'));
    return { ok: true };
  });

  app.post('/auth/logout', { bodyLimit: BODY_LIMIT }, async (req, reply) => {
    const s = findSession(req);
    if (s) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(s.token_hash);
    setCookie(reply, '', 0, !!s?.secure);
    return { ok: true };
  });
}

/** Passkey management. Register inside the authenticated scope. */
export function registerAuthRoutes(app: FastifyInstance) {
  app.get('/auth/passkeys', async (req) => {
    const current = findSession(req)?.passkey_id;
    const rows = db.prepare('SELECT id, name, rp_id, created_at, last_used_at FROM passkeys ORDER BY created_at').all() as Array<{ id: string }>;
    return rows.map((r) => ({ ...r, current: r.id === current }));
  });

  app.post('/auth/passkeys/options', async (req) => {
    const { rpId } = requestOrigin(req);
    const existing = db.prepare('SELECT id, transports_json FROM passkeys WHERE rp_id = ?').all(rpId) as PasskeyRow[];
    return generateRegistrationOptions({
      rpName: 'Torrent Feed',
      rpID: rpId,
      userName: 'Torrent Feed',
      userID: userId(),
      challenge: createChallenge('register'),
      timeout: CHALLENGE_MS,
      attestationType: 'none',
      excludeCredentials: existing.map((p) => ({ id: p.id, transports: JSON.parse(p.transports_json) as AuthenticatorTransportFuture[] })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
  });

  // Stores the passkey and signs this device in with it, so the browser can forget the API token.
  app.post('/auth/passkeys', async (req, reply) => {
    const { origin, rpId, secure } = requestOrigin(req);
    const { name, credential } = z.object({ name: z.string().trim().min(1).max(60), credential: credentialBody }).parse(req.body);
    const result = await verifyRegistrationResponse({
      response: credential as unknown as RegistrationResponseJSON,
      expectedChallenge: (c) => challengeIsValid('register', c),
      expectedOrigin: origin,
      expectedRPID: rpId,
      requireUserVerification: true,
    }).catch((e) => {
      req.log.warn({ reason: (e as Error).message }, 'passkey registration rejected');
      throw rejected();
    });
    if (!result.verified) throw rejected();
    consumeChallenge(credential.response.clientDataJSON);
    const c = result.registrationInfo.credential;
    const now = Date.now();
    const added = db
      .prepare('INSERT INTO passkeys (id, public_key, counter, transports_json, name, origin, rp_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING')
      .run(c.id, Buffer.from(c.publicKey), c.counter, JSON.stringify(c.transports ?? []), name, origin, rpId, now, now);
    if (!added.changes) throw new ApiError(409, 'passkey_exists', 'This passkey is already registered');
    startSession(reply, c.id, secure);
    reply.code(201);
    return { ok: true };
  });

  // Also ends every session that was started with it (ON DELETE CASCADE).
  app.delete('/auth/passkeys/:id', async (req) => {
    const r = db.prepare('DELETE FROM passkeys WHERE id = ?').run((req.params as { id: string }).id);
    if (!r.changes) throw new ApiError(404, 'not_found', 'Passkey not found');
    return { ok: true };
  });

  app.post('/auth/logout-others', async (req) => {
    const r = db.prepare('DELETE FROM sessions WHERE token_hash != ?').run(findSession(req)?.token_hash ?? '');
    return { ok: true, ended: r.changes };
  });
}
