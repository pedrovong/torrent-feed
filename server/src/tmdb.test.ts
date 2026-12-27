import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-tmdb-'));
const KEY = 'a'.repeat(32);
const TOKEN = `eyJ.${'b'.repeat(80)}.c`;
const FILMS = [
  { id: 1, title: 'Twin', release_date: '1980-01-01' },
  { id: 2, title: 'Twin', release_date: '2021-02-01' },
  { id: 3, title: 'Twin', release_date: '2020-02-01' },
  { id: 4, title: 'Twins', release_date: '2020-02-01' },
];
const calls: Array<{ path: string; auth?: string }> = [];
const before = getGlobalDispatcher();
let app: FastifyInstance;
let db: typeof import('./db.js').db;
let tmdb: typeof import('./tmdb.js');

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('CATALOGUE', '0');
  vi.stubEnv('ALLOW_PRIVATE_HOSTS', '1'); // makes safeFetch use the global dispatcher
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  agent
    .get('https://api.themoviedb.org')
    .intercept({ path: () => true })
    .reply((req) => {
      const auth = (req.headers as Record<string, string>).authorization;
      calls.push({ path: req.path, auth });
      const url = new URL(req.path, 'https://api.themoviedb.org');
      const json = (statusCode: number, data: object) => ({ statusCode, data: JSON.stringify(data), responseOptions: { headers: { 'content-type': 'application/json' } } });
      if (url.searchParams.get('api_key') !== KEY && auth !== `Bearer ${TOKEN}`) return json(401, { status_code: 7 });
      if (url.pathname === '/3/search/movie') return json(200, { results: FILMS });
      if (url.pathname === '/3/movie/3')
        return json(200, { ...FILMS[2], overview: 'A <b> plot', vote_average: 7.4, vote_count: 900, genres: [{ name: 'Science Fiction' }], credits: { cast: [{ name: 'A' }] }, poster_path: '/p.jpg', backdrop_path: null });
      return json(200, {});
    })
    .persist();
  ({ db } = await import('./db.js'));
  tmdb = await import('./tmdb.js');
  const { registerRoutes } = await import('./routes.js');
  app = Fastify();
  app.setErrorHandler((e: any, _req, reply) => reply.code(e.status ?? 400).send({ message: e.message }));
  registerRoutes(app);
});

afterAll(async () => {
  await app.close();
  db.close();
  setGlobalDispatcher(before);
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const put = (tmdb_key: string) => app.inject({ method: 'PUT', url: '/settings', payload: { tmdb_key } });

describe('TMDB key', () => {
  it('refuses a wrong key and keeps the old setting', async () => {
    const r = await put('f'.repeat(32));
    expect(r.statusCode).toBe(400);
    expect(r.json().message).toMatch(/did not accept/);
    expect((await put('not a key')).statusCode).toBe(400);
    expect((await app.inject('/settings')).json().tmdb_key_set).toBe(false);
  });

  it('saves a working key, never returns it, and queues films again', async () => {
    db.prepare(`INSERT INTO titles (key, kind, query, status, source) VALUES ('m', 'movie', 'Twin', 'ok', 'Wikipedia'), ('t', 'tv', 'Show', 'ok', 'TVmaze')`).run();
    const r = await put(` ${KEY} `);
    expect(r.json().tmdb_key_set).toBe(true);
    expect(r.body + (await app.inject('/settings')).body).not.toContain(KEY);
    expect(db.prepare('SELECT status FROM titles ORDER BY key').pluck().all()).toEqual(['none', 'ok']);
  });

  it('sends the long token as a header, not in the address', async () => {
    calls.length = 0;
    expect((await put(TOKEN)).statusCode).toBe(200);
    expect(calls[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].path).not.toContain('eyJ');
  });
});

describe('films', () => {
  it('takes the same name from the exact year', async () => {
    expect(await tmdb.findTmdbFilm('Twin', 2020)).toEqual({
      ref: 'tmdb:3', name: 'Twin', year: 2020, source: 'TMDB', rating: 7.4, genres: ['Science-Fiction'], cast: ['A'],
      summary: '<p>A &lt;b&gt; plot</p>', poster_url: 'https://image.tmdb.org/t/p/w780/p.jpg', backdrop_url: null,
    });
    expect(await tmdb.findTmdbFilm('Twin', 1999)).toBeNull();
    expect(await tmdb.findTmdbFilm('Triplet', 2020)).toBeNull();
  });

  it('clears the key', async () => {
    expect((await put('')).json().tmdb_key_set).toBe(false);
  });
});
