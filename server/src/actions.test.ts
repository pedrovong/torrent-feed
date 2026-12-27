import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The API against local stand-ins for a feed, the sites it links to, and Transmission.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-actions-'));
const servers: http.Server[] = [];
async function serve(handler: http.RequestListener): Promise<number> {
  const s = http.createServer(handler);
  servers.push(s);
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  return (s.address() as AddressInfo).port;
}

let app: FastifyInstance;
let db: typeof import('./db.js').db;
let ingest: typeof import('./ingest.js');
let feedXml = '';
let sitePort = 0;
const rpcCalls: Array<{ method: string; arguments: any }> = [];
let clientHas = false;
let removeFails = false;
const visits: Array<{ host: string; url: string; cookie?: string }> = [];
let imagesNow = 0;
let imagesMax = 0;

const DAY = 86_400_000;
const hash = (c: string) => c.repeat(40);
const item = (c: string, { age = 0, link = '', description = '' } = {}) =>
  `<item><title>Item ${c}</title><link>${link}</link><pubDate>${new Date(Date.now() - age * DAY).toUTCString()}</pubDate><description><![CDATA[${description}]]></description><enclosure url="magnet:?xt=urn:btih:${hash(c)}"/></item>`;

beforeAll(async () => {
  vi.stubEnv('DATA_DIR', dir);
  vi.stubEnv('ALLOW_PRIVATE_HOSTS', '1');
  vi.stubEnv('CATALOGUE', '0'); // no image lookups on other sites
  const png = await sharp({ create: { width: 60, height: 90, channels: 3, background: 'red' } }).png().toBuffer();
  const feedPort = await serve((_q, r) => r.setHeader('content-type', 'application/xml').end(`<rss><channel>${feedXml}</channel></rss>`));
  sitePort = await serve((q, r) => {
    if (q.url!.startsWith('/img')) {
      imagesMax = Math.max(imagesMax, ++imagesNow);
      setTimeout(() => {
        imagesNow--;
        r.setHeader('content-type', 'image/png').end(png);
      }, 20);
      return;
    }
    visits.push({ host: q.headers.host!.split(':')[0], url: q.url!, cookie: q.headers.cookie });
    if (q.url === '/redirect') return void r.writeHead(302, { location: `http://localhost:${sitePort}/landed` }).end();
    r.setHeader('content-type', 'text/html').end('<div id="description"><p>From the page</p></div>');
  });
  const rpcPort = await serve((q, r) => {
    let body = '';
    q.on('data', (c) => (body += c)).on('end', () => {
      const call = JSON.parse(body);
      rpcCalls.push(call);
      const failed = call.method === 'torrent-remove' && removeFails;
      const args = call.method === 'torrent-add' ? { [clientHas ? 'torrent-duplicate' : 'torrent-added']: { hashString: 'h1' } } : {};
      r.end(JSON.stringify({ result: failed ? 'no such torrent' : 'success', arguments: args }));
    });
  });
  ({ db } = await import('./db.js'));
  ingest = await import('./ingest.js');
  const { registerRoutes } = await import('./routes.js');
  app = Fastify();
  registerRoutes(app);
  db.prepare(`INSERT INTO sources (id, name, url, detail_headers_json) VALUES (1, 'Feed', ?, '{"Cookie":"secret=1"}')`).run(`http://127.0.0.1:${feedPort}/`);
  await app.inject({ method: 'PUT', url: '/settings', payload: { transmission_url: `http://127.0.0.1:${rpcPort}` } });
});
afterAll(async () => {
  await app.close();
  db.close();
  servers.forEach((s) => s.close());
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

const post = async (url: string) => (await app.inject({ method: 'POST', url })) as { statusCode: number; json(): any };
const idOf = (c: string) => (db.prepare('SELECT id FROM items WHERE info_hash = ?').get(hash(c)) as { id: number } | undefined)?.id;
const stateOf = (id: number) => (db.prepare('SELECT state FROM items WHERE id = ?').get(id) as { state: string }).state;
async function ingestItems(xml: string) {
  feedXml = xml;
  expect((await ingest.pollSource(1)).ok).toBe(true);
}
async function details(id: number) {
  await app.inject(`/items/${id}`);
  await vi.waitFor(async () => expect((await app.inject(`/items/${id}`)).json().details_status).not.toBe('pending'), { timeout: 8000 });
  return (await app.inject(`/items/${id}`)).json();
}

describe('undo', () => {
  let id = 0;
  beforeEach(async () => {
    db.exec('DELETE FROM items');
    await ingestItems(item('a'));
    id = idOf('a')!;
    rpcCalls.length = 0;
    clientHas = removeFails = false;
  });
  const removed = () => rpcCalls.filter((c) => c.method === 'torrent-remove').length;
  const undoSend = () => post(`/items/${id}/restore?remove_from_client=1`);

  it('removes a torrent the app added', async () => {
    expect((await post(`/items/${id}/download`)).json()).toMatchObject({ state: 'sent', duplicate: false });
    expect((await undoSend()).json().state).toBe('new');
    expect(removed()).toBe(1);
  });
  it('leaves a torrent alone that Transmission already had', async () => {
    clientHas = true;
    expect((await post(`/items/${id}/download`)).json().duplicate).toBe(true);
    expect((await undoSend()).json().state).toBe('new');
    expect(removed()).toBe(0);
  });
  it('reports a failed removal and keeps the item sent', async () => {
    await post(`/items/${id}/download`);
    removeFails = true;
    expect((await undoSend()).statusCode).toBe(502);
    expect(stateOf(id)).toBe('sent');
  });
  it('puts a dismissed sent item back to sent, and can still undo the send', async () => {
    await post(`/items/${id}/download`);
    await post(`/items/${id}/hide`);
    expect((await post(`/items/${id}/restore`)).json().state).toBe('sent');
    await undoSend();
    expect(removed()).toBe(1);
  });
});

describe('pruning', () => {
  it('deletes old items for good, but not ones that were sent', async () => {
    db.exec('DELETE FROM items');
    const xml = item('b', { age: 40 }) + item('c', { age: 40 }) + item('d', { age: 1 });
    await ingestItems(xml);
    await post(`/items/${idOf('c')}/download`);
    await post(`/items/${idOf('c')}/hide`);
    expect(ingest.prune(30)).toBe(1);
    await ingestItems(xml);
    expect([idOf('b'), !!idOf('c'), !!idOf('d')]).toEqual([undefined, true, true]);
  });
  it('is off until chosen', async () => {
    expect((await app.inject('/settings')).json().auto_prune).toBe(false);
  });
  it('counts only items the feed screen shows as new', async () => {
    db.exec('DELETE FROM items; DELETE FROM pruned_items');
    await ingestItems(item('e', { age: 20 }) + item('f'));
    expect((await app.inject('/status?since=1')).json().new_since).toBe(1);
  });
});

describe('detail pages', () => {
  it('sends saved cookies only to the listed sites', async () => {
    db.exec('DELETE FROM items');
    await app.inject({ method: 'PATCH', url: '/sources/1', payload: { detail_headers_sites: 'https://127.0.0.1/some/page' } });
    await ingestItems(item('1', { link: `http://127.0.0.1:${sitePort}/redirect` }) + item('2', { link: `http://localhost:${sitePort}/direct` }));
    expect((await details(idOf('1')!)).description).toEqual(['From the page']);
    await details(idOf('2')!);
    expect(visits).toEqual([
      { host: '127.0.0.1', url: '/redirect', cookie: 'secret=1' },
      { host: 'localhost', url: '/landed', cookie: undefined },
      { host: 'localhost', url: '/direct', cookie: undefined },
    ]);
  }, 15_000);
  it('finds card images for NSFW items only, and visits their page once', async () => {
    await ingestItems(item('4', { link: `http://127.0.0.1:${sitePort}/none` }) + item('5', { description: `<img src="http://127.0.0.1:${sitePort}/img-a.png">` }));
    const cover = async (c: string) => (await app.inject(`/items/${idOf(c)}/cover`)).json();
    expect(await cover('5')).toEqual({ url: null, pending: false });
    expect(db.prepare('SELECT details_status FROM items WHERE id = ?').pluck().get(idOf('5'))).toBe('none');

    db.prepare('UPDATE sources SET nsfw = 1 WHERE id = 1').run();
    try {
      visits.length = 0;
      expect(await cover('4')).toEqual({ url: null, pending: true });
      expect(await cover('5')).toEqual({ url: null, pending: true });
      await vi.waitFor(async () => expect([(await cover('4')).pending, (await cover('5')).pending]).toEqual([false, false]), { timeout: 8000 });
      expect((await cover('5')).url).toMatch(/^\/api\/images\/\d+$/);
      expect(await cover('4')).toEqual({ url: null, pending: false });
      expect(visits).toHaveLength(1);
    } finally {
      db.prepare('UPDATE sources SET nsfw = 0 WHERE id = 1').run();
    }
  }, 15_000);
  it('caps how many images an item loads, and how many at once', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `<img src="http://127.0.0.1:${sitePort}/img${i}.png">`).join('');
    await ingestItems(item('3', { description: many }));
    const d = await details(idOf('3')!);
    expect(d.images.map((i: any) => i.status)).toEqual(Array(12).fill('ok'));
    expect(imagesMax).toBeLessThanOrEqual(3);
  }, 15_000);
});
