import type { ParsedDetails } from './detailParser.js';
import { extractImageUrls, sanitizeDescription } from './detailParser.js';
import { safeFetch } from './safeFetch.js';

/**
 * Knaben links Pirate Bay items to its own proxy, which refuses bots. The Pirate Bay's
 * JSON service (the one its own site uses) has the same description and file list.
 */

const API = 'https://apibay.org';
const MAX_IMAGES = 12;

export function pirateBayId(detailsUrl: string | null): string | null {
  try {
    const u = new URL(detailsUrl ?? '');
    const isKnaben = /(^|\.)knaben\.[a-z]+$/.test(u.hostname) && u.pathname === '/thepiratebay/description.php';
    const isPirateBay = /(^|\.)thepiratebay\.org$/.test(u.hostname) && u.pathname === '/description.php';
    const id = u.searchParams.get('id') ?? '';
    return (isKnaben || isPirateBay) && /^\d{1,12}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Plain text (sometimes with BBCode) to HTML, with addresses turned into links so image links are found. */
export function pirateBayTextToHtml(text: string): string {
  const escaped = text
    .replace(/\[\/?(?:img|url|b|i|u|center|quote|code|size|color|font)(?:=[^\]]*)?\]/gi, ' ')
    .replace(/&(?!#?\w{1,10};)/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const html = escaped
    .replace(/https?:\/\/(?:(?!&lt;|&gt;|&quot;)[^\s"'[\]])+/gi, (u) => `<a href="${u}">${u}</a>`)
    .split(/(?:\r?\n){2,}/)
    .map((p) => `<p>${p.trim().replace(/\r?\n/g, '<br>')}</p>`)
    .join('');
  return sanitizeDescription(html);
}

async function getJson(url: string): Promise<any> {
  // No saved source headers: those cookies belong to another site.
  const res = await safeFetch(url, { headers: { accept: 'application/json', 'user-agent': 'TorrentFeed/0.1' }, maxBytes: 3 * 1024 * 1024 });
  if (res.status >= 400) throw new Error(`The Pirate Bay returned HTTP ${res.status}`);
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new Error('The Pirate Bay returned an unexpected answer');
  }
}

/** Lists arrive as arrays or as {"0": ...} objects. */
const values = (v: unknown): unknown[] => (v && typeof v === 'object' ? Object.values(v) : v === undefined || v === null ? [] : [v]);

/** `error` is set when there is no description, which can happen for hours after an upload. */
export async function fetchPirateBay(id: string, infoHash: string, get: (url: string) => Promise<any> = getJson): Promise<ParsedDetails & { error: Error | null }> {
  const [torrent, list] = await Promise.allSettled([get(`${API}/t.php?id=${id}`), get(`${API}/f.php?id=${id}`)]);

  const out: ParsedDetails & { error: Error | null } = { description_html: null, image_urls: [], files: [], error: null };
  if (torrent.status === 'rejected') {
    out.error = torrent.reason as Error;
  } else {
    const t = torrent.value;
    const known = Number(t?.id) === Number(id);
    // Make sure it is this torrent; "x-" marks an item whose feed gave no hash.
    const same = known && (infoHash.startsWith('x-') || String(t.info_hash).toLowerCase() === infoHash);
    if (!known) out.error = new Error("The Pirate Bay doesn't have details for this torrent yet");
    else if (!same) {
      out.error = new Error("The Pirate Bay's details are for a different torrent");
      return out;
    } else if (t.descr) {
      out.description_html = pirateBayTextToHtml(String(t.descr));
      out.image_urls = extractImageUrls(out.description_html, API).slice(0, MAX_IMAGES);
    }
  }

  if (list.status === 'fulfilled') {
    out.files = values(list.value).flatMap((f: any) => {
      const path = String(values(f?.name)[0] ?? '');
      const size = Number(values(f?.size)[0]);
      return path && !/^file ?list not found/i.test(path) ? [{ path, size_bytes: Number.isFinite(size) ? size : null }] : [];
    });
  }
  return out;
}
