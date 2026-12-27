import { db, getSetting } from './db.js';
import { recordChoice } from './picks/store.js';
import { addTorrent, removeTorrent } from './transmission.js';

export interface SendResult {
  client_torrent_id: string;
  /** Transmission already had this torrent, so nothing was added. */
  duplicate: boolean;
}

/** Adds an item to Transmission and marks it sent. Returns null when there is no such item; throws TransmissionError. */
export async function sendItem(id: number, opts: { downloadDir?: string; paused?: boolean; /** Sent by the app itself. */ auto?: boolean } = {}): Promise<SendResult | null> {
  const item = db.prepare('SELECT magnet, torrent_url FROM items WHERE id = ?').get(id) as { magnet: string | null; torrent_url: string | null } | undefined;
  if (!item) return null;
  const { hash, duplicate } = await addTorrent(
    { magnet: item.magnet, torrentUrl: item.torrent_url },
    { downloadDir: opts.downloadDir || getSetting('download_dir') || undefined, paused: opts.paused ?? getSetting('start_paused') === '1' },
  );
  db.prepare(`UPDATE items SET state = 'sent', sent_at = ?, client_torrent_id = ?, client_owned = ? WHERE id = ?`).run(Date.now(), hash || null, duplicate ? 0 : 1, id);
  recordChoice(id, 'send', opts.auto);
  return { client_torrent_id: hash, duplicate };
}

/**
 * Undo of the last action: a hidden item goes back to what it was (new or sent), a sent one to new.
 * Torrents that were in Transmission before the app sent them are never removed from it.
 * Returns the new state, or null when there is no such item. If removal fails the item stays sent.
 */
export async function restoreItem(id: number, removeFromClient: boolean): Promise<'new' | 'sent' | null> {
  const item = db.prepare('SELECT state, sent_at, client_torrent_id, client_owned FROM items WHERE id = ?').get(id) as
    | { state: string; sent_at: number | null; client_torrent_id: string | null; client_owned: number }
    | undefined;
  if (!item) return null;
  if (item.state === 'hidden' && item.sent_at) {
    recordChoice(id, 'restore');
    db.prepare(`UPDATE items SET state = 'sent' WHERE id = ?`).run(id);
    return 'sent';
  }
  if (item.state === 'sent' && removeFromClient && item.client_owned && item.client_torrent_id) await removeTorrent(item.client_torrent_id);
  recordChoice(id, 'restore');
  db.prepare(`UPDATE items SET state = 'new', sent_at = NULL, client_torrent_id = NULL, client_owned = 0 WHERE id = ?`).run(id);
  return 'new';
}
