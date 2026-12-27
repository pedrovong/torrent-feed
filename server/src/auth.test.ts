import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Runs the real server (src/index.ts) against a throwaway data dir, with a software authenticator.
const TOKEN = 'test-token-0123456789abcdef';
const ORIGIN = 'https://feed.example.com';
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'torrent-feed-test-'));
let base = '';
let db: typeof import('./db.js').db;

beforeAll(async () => {
  const port = await new Promise<number>((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
  Object.assign(process.env, { DATA_DIR: dataDir, API_TOKEN: TOKEN, PORT: String(port), HOST: '127.0.0.1', LOG_LEVEL: 'silent', WEB_DIR: '/nonexistent' });
  await import('./index.js');
  ({ db } = await import('./db.js'));
  base = `http://127.0.0.1:${port}/api`;
});
afterAll(() => fs.rmSync(dataDir, { recursive: true, force: true }));

interface Opts {
  body?: unknown;
  cookie?: string;
  token?: string;
  origin?: string;
  csrf?: boolean;
  ip?: string;
}
async function call(method: string, url: string, o: Opts = {}) {
  const headers: Record<string, string> = { origin: o.origin ?? ORIGIN };
  if (o.body !== undefined) headers['content-type'] = 'application/json';
  if (o.cookie) headers.cookie = o.cookie;
  if (o.token) headers.authorization = `Bearer ${o.token}`;
  if (o.csrf !== false) headers['x-torrent-feed'] = '1';
  if (o.ip) headers['x-forwarded-for'] = o.ip;
  const res = await fetch(base + url, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const setCookie = res.headers.get('set-cookie');
  return { status: res.status, json: (await res.json()) as any, setCookie, cookie: setCookie?.split(';')[0] };
}

const sha = (d: string | Uint8Array) => createHash('sha256').update(d).digest();

class Authenticator {
  id = randomBytes(16);
  private key: KeyObject;
  private cose: Buffer;
  constructor() {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    this.key = privateKey;
    const jwk = publicKey.export({ format: 'jwk' });
    // CBOR map {1: 2, 3: -7, -1: 1, -2: x, -3: y}
    this.cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), Buffer.from(jwk.x!, 'base64url'), Buffer.from('225820', 'hex'), Buffer.from(jwk.y!, 'base64url')]);
  }
  private clientData(type: string, challenge: string, origin: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }
  private wrap(response: Record<string, string>) {
    const id = this.id.toString('base64url');
    return { id, rawId: id, type: 'public-key', clientExtensionResults: {}, response };
  }
  create(options: any, origin = ORIGIN) {
    const len = Buffer.from([0, this.id.length]);
    const authData = Buffer.concat([sha(options.rp.id), Buffer.from([0x45, 0, 0, 0, 0]), Buffer.alloc(16), len, this.id, this.cose]);
    // CBOR map {fmt: "none", attStmt: {}, authData: bytes}
    const attestation = Buffer.concat([Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746158', 'hex'), Buffer.from([authData.length]), authData]);
    return this.wrap({ clientDataJSON: this.clientData('webauthn.create', options.challenge, origin).toString('base64url'), attestationObject: attestation.toString('base64url') });
  }
  get(options: any, { origin = ORIGIN, flags = 0x05 } = {}) {
    const clientData = this.clientData('webauthn.get', options.challenge, origin);
    const authData = Buffer.concat([sha(options.rpId), Buffer.from([flags, 0, 0, 0, 0])]);
    const signature = sign('sha256', Buffer.concat([authData, sha(clientData)]), this.key);
    return this.wrap({ clientDataJSON: clientData.toString('base64url'), authenticatorData: authData.toString('base64url'), signature: signature.toString('base64url') });
  }
}

async function register(auth: Authenticator) {
  const options = await call('POST', '/auth/passkeys/options', { token: TOKEN });
  expect(options.status).toBe(200);
  return call('POST', '/auth/passkeys', { token: TOKEN, body: { name: 'Test phone', credential: auth.create(options.json) } });
}
const loginOptions = async () => (await call('POST', '/auth/login/options')).json;
const verify = (body: unknown) => call('POST', '/auth/login/verify', { body });

describe('passkey sign-in', () => {
  const device = new Authenticator();
  let cookie = '';

  it('needs the token or a session to register or list passkeys', async () => {
    expect((await call('POST', '/auth/passkeys/options')).status).toBe(401);
    expect((await call('GET', '/auth/passkeys')).status).toBe(401);
  });

  it('registers a passkey and signs that device in', async () => {
    const r = await register(device);
    expect(r.status).toBe(201);
    expect(r.setCookie).toMatch(/HttpOnly; SameSite=Strict; Secure/);
    expect((await call('GET', '/status', { cookie: r.cookie })).status).toBe(200);
    expect((await call('GET', '/auth/session?host=feed.example.com')).json).toEqual({ signed_in: false, passkeys: true });
  });

  it('signs in with the passkey alone, and rejects a replay', async () => {
    const assertion = device.get(await loginOptions());
    const r = await verify(assertion);
    expect(r.status).toBe(200);
    cookie = r.cookie!;
    expect((await call('GET', '/status', { cookie })).status).toBe(200);
    expect((await verify(assertion)).status).toBe(400);
  });

  it('rejects bad sign-in attempts', async () => {
    const stranger = new Authenticator();
    expect((await verify(stranger.get(await loginOptions()))).json.error.code).toBe('passkey_unknown');
    stranger.id = device.id; // right id, wrong key
    expect((await verify(stranger.get(await loginOptions()))).status).toBe(400);
    expect((await verify(device.get(await loginOptions(), { origin: 'https://evil.example' }))).status).toBe(400);
    expect((await verify(device.get(await loginOptions(), { flags: 0x01 }))).status).toBe(400); // no Face ID / PIN
    const forged = { rpId: 'feed.example.com', challenge: randomBytes(56).toString('base64url') };
    expect((await verify(device.get(forged))).status).toBe(400);
    const wrongPurpose = (await call('POST', '/auth/passkeys/options', { token: TOKEN })).json.challenge;
    expect((await verify(device.get({ rpId: 'feed.example.com', challenge: wrongPurpose }))).status).toBe(400);
  });

  it('refuses to set up passkeys over plain http', async () => {
    const r = await call('POST', '/auth/passkeys/options', { token: TOKEN, origin: 'http://192.168.1.10:8080' });
    expect(r.json.error.code).toBe('insecure_origin');
  });

  it('blocks state changes that lack the app header', async () => {
    expect((await call('POST', '/ingest/poll', { cookie, csrf: false })).status).toBe(403);
    expect((await call('POST', '/ingest/poll', { cookie })).status).toBe(200);
  });

  it('does not report on bearer tokens without the guess limit', async () => {
    expect((await call('GET', '/auth/session', { token: TOKEN })).json.signed_in).toBe(false);
  });

  it('keeps working for the owner while token guesses are being blocked', async () => {
    const ip = '203.0.113.9';
    for (let i = 0; i < 10; i++) await call('GET', '/status', { token: 'wrong', ip });
    expect((await call('GET', '/status', { token: TOKEN, ip })).status).toBe(429);
    expect((await call('GET', '/status', { cookie, ip })).status).toBe(200);
    expect((await call('POST', '/auth/login/options', { ip })).status).toBe(200);
  });

  it('sees through addresses made up by the client behind a proxy', async () => {
    // nginx appends the real address to whatever the client sent.
    const guess = (i: number) => call('GET', '/status', { token: 'wrong', ip: `198.51.100.${i}, 203.0.113.50` });
    for (let i = 0; i < 10; i++) expect((await guess(i)).status).toBe(401);
    expect((await guess(11)).status).toBe(429);
  });

  it('sends browser hardening headers', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('x-frame-options')).toBe('DENY');
  });

  it('renews a session in use and drops an expired one', async () => {
    db.prepare('UPDATE sessions SET renewed_at = 0').run();
    expect((await call('GET', '/status', { cookie })).cookie).toBe(cookie);
    expect((await call('GET', '/status', { cookie })).setCookie).toBeNull();
    const r = await verify(device.get(await loginOptions()));
    db.prepare('UPDATE sessions SET expires_at = 1 WHERE token_hash = ?').run(sha(r.cookie!.split('=')[1]).toString('hex'));
    expect((await call('GET', '/status', { cookie: r.cookie })).status).toBe(401);
  });

  it('signs out this device, other devices, and everything a removed passkey started', async () => {
    const s1 = (await verify(device.get(await loginOptions()))).cookie!;
    const s2 = (await verify(device.get(await loginOptions()))).cookie!;
    const ok = async (k: string) => (await call('GET', '/auth/session', { cookie: k })).json.signed_in;
    await call('POST', '/auth/logout', { cookie: s2 });
    expect([await ok(s1), await ok(s2), await ok(cookie)]).toEqual([true, false, true]);
    await call('POST', '/auth/logout-others', { cookie: s1 });
    expect([await ok(s1), await ok(cookie)]).toEqual([true, false]);
    const [key] = (await call('GET', '/auth/passkeys', { cookie: s1 })).json;
    expect(key).toMatchObject({ name: 'Test phone', current: true });
    expect((await call('DELETE', `/auth/passkeys/${key.id}`, { cookie: s1 })).status).toBe(200);
    expect(await ok(s1)).toBe(false);
    expect((await verify(device.get(await loginOptions()))).json.error.code).toBe('passkey_unknown');
  });
});
