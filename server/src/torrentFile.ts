import type { ParsedDetails } from './detailParser.js';

type Benc = number | Buffer | Benc[] | Map<string, Benc>;
const MAX_DEPTH = 30;

function decode(buf: Buffer): Benc {
  let pos = 0;
  const until = (ch: number) => {
    const end = buf.indexOf(ch, pos);
    if (end < 0) throw new Error('Truncated torrent file');
    const s = buf.toString('latin1', pos, end);
    pos = end + 1;
    if (!/^-?\d+$/.test(s)) throw new Error('Not a torrent file');
    return Number(s);
  };
  const bytes = (): Buffer => {
    const len = until(0x3a);
    if (len < 0 || pos + len > buf.length) throw new Error('Truncated torrent file');
    return buf.subarray(pos, (pos += len));
  };
  const value = (depth: number): Benc => {
    if (depth > MAX_DEPTH || pos >= buf.length) throw new Error('Not a torrent file');
    const c = buf[pos];
    if (c === 0x69) return pos++, until(0x65); // i<number>e
    if (c === 0x6c) { // l<items>e
      pos++;
      const list: Benc[] = [];
      while (buf[pos] !== 0x65) list.push(value(depth + 1));
      pos++;
      return list;
    }
    if (c === 0x64) { // d<key><value>e
      pos++;
      const map = new Map<string, Benc>();
      while (buf[pos] !== 0x65) map.set(bytes().toString('utf8'), value(depth + 1));
      pos++;
      return map;
    }
    return bytes();
  };
  return value(0);
}

const str = (v: Benc | undefined) => (Buffer.isBuffer(v) ? v.toString('utf8') : null);
const num = (v: Benc | undefined) => (typeof v === 'number' ? v : null);

/** File list from a .torrent file, with paths relative to the torrent's own folder. */
export function filesFromTorrent(buf: Buffer): ParsedDetails['files'] {
  const root = decode(buf);
  const info = root instanceof Map ? root.get('info') : null;
  if (!(info instanceof Map)) throw new Error('Not a torrent file');
  const list = info.get('files');
  if (!Array.isArray(list)) {
    const name = str(info.get('name.utf-8') ?? info.get('name'));
    return name ? [{ path: name, size_bytes: num(info.get('length')) }] : [];
  }
  return list.flatMap((f) => {
    if (!(f instanceof Map)) return [];
    const parts = f.get('path.utf-8') ?? f.get('path');
    const path = Array.isArray(parts) ? parts.map((p) => str(p) ?? '').join('/') : '';
    const padding = str(f.get('attr'))?.includes('p') || path.startsWith('.pad/');
    return path && !padding ? [{ path, size_bytes: num(f.get('length')) }] : [];
  });
}
