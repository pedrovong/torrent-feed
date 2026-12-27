import dns from 'node:dns';
import net from 'node:net';
import ipaddr from 'ipaddr.js';
import { Agent, fetch } from 'undici';
import { ALLOW_PRIVATE_HOSTS } from './config.js';

// Node gives each address of a site 250 ms to connect before giving up on it. From Australia, servers in
// Europe often take longer, so sites with both an IPv4 and an IPv6 address could never be reached.
net.setDefaultAutoSelectFamilyAttemptTimeout(3000);

/** Why a connection failed. When several addresses were tried, the reasons are in a list and the message is empty. */
export function connectError(e: Error): string {
  const cause = e.cause as (Error & { errors?: Error[] }) | undefined;
  return cause?.message || cause?.errors?.map((x) => x.message).join('; ') || e.message;
}

/** Anything but an ordinary public address, including private IPv4 addresses written as IPv6. */
export function isPrivateIp(ip: string): boolean {
  try {
    return ipaddr.process(ip).range() !== 'unicast';
  } catch {
    return true;
  }
}

/** Throws unless the URL is http(s). Addresses given as numbers are checked here, names when connecting. */
function assertAllowedUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Blocked protocol ${url.protocol}`);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!ALLOW_PRIVATE_HOSTS && net.isIP(host) && isPrivateIp(host)) throw new Error('Blocked private address');
  return url;
}

// Checking inside the connection's own lookup means the address checked is the one connected to,
// so a hostname can't pass the check and then resolve to a home network address.
const publicOnly = new Agent({
  connect: {
    lookup: (hostname, options, cb) => {
      dns.lookup(hostname, { ...options, all: true }, (err, addrs) => {
        if (err) return cb(err, '', 0);
        if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) return cb(new Error('Blocked private address'), '', 0);
        if (options.all) return (cb as unknown as (e: null, a: dns.LookupAddress[]) => void)(null, addrs);
        cb(null, addrs[0].address, addrs[0].family);
      });
    },
  },
});

/** True when the host is one of the sites, or a subdomain of one. */
export function hostMatches(host: string, sites: string[]): boolean {
  return sites.some((s) => host === s || host.endsWith(`.${s}`));
}

// Otherwise a saved "User-Agent" would be sent alongside our "user-agent" instead of replacing it.
const lowerKeys = (h: Record<string, string> = {}) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));

export interface SafeFetchOptions {
  headers?: Record<string, string>;
  /** Extra headers (cookies and the like) sent only to these sites, also after a redirect. */
  siteHeaders?: { headers: Record<string, string>; sites: string[] };
  /** Sent as a JSON POST. Use with `maxRedirects: 0`. */
  json?: unknown;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Return true to accept the response's content-type; otherwise the fetch is aborted. */
  acceptType?: (contentType: string) => boolean;
}

export interface SafeResponse {
  status: number;
  url: string;
  contentType: string;
  /** Seconds to wait, when the server says so. */
  retryAfter: number | null;
  body: Buffer;
}

/**
 * Fetch an untrusted URL: public addresses only (also after redirects),
 * bounded time and size, content-type gate.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeResponse> {
  const { timeoutMs = 15000, maxBytes = 8 * 1024 * 1024, maxRedirects = 4 } = opts;
  const deadline = AbortSignal.timeout(timeoutMs);
  let current = rawUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const url = assertAllowedUrl(current);
    const extra = opts.siteHeaders && hostMatches(url.hostname, opts.siteHeaders.sites) ? opts.siteHeaders.headers : {};
    const res = await fetch(url, {
      dispatcher: ALLOW_PRIVATE_HOSTS ? undefined : publicOnly,
      redirect: 'manual',
      signal: deadline,
      ...(opts.json === undefined ? {} : { method: 'POST', body: JSON.stringify(opts.json) }),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; TorrentFeed/0.1)', accept: '*/*', ...(opts.json === undefined ? {} : { 'content-type': 'application/json' }), ...lowerKeys(opts.headers), ...lowerKeys(extra) },
    }).catch((e: Error) => {
      // undici reports every connection problem as "fetch failed"; the cause says why.
      throw new Error(connectError(e));
    });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      current = new URL(res.headers.get('location')!, url).toString();
      await res.body?.cancel();
      continue;
    }
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (opts.acceptType && !opts.acceptType(contentType)) {
      await res.body?.cancel();
      throw new Error(`Unexpected content-type ${contentType || '(none)'}`);
    }
    const body = await readCapped(res, maxBytes);
    return { status: res.status, url: url.toString(), contentType, retryAfter: Number(res.headers.get('retry-after')) || null, body };
  }
  throw new Error('Too many redirects');
}

/** Reads a response body, giving up once it is larger than allowed. */
export async function readCapped(res: { headers: { get(name: string): string | null }; body: unknown }, maxBytes: number): Promise<Buffer> {
  const body = res.body as (AsyncIterable<Uint8Array> & { cancel(): Promise<void> }) | null;
  if (Number(res.headers.get('content-length') ?? 0) > maxBytes) {
    await body?.cancel();
    throw new Error('Response too large');
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of body ?? []) {
    total += chunk.length;
    if (total > maxBytes) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}
