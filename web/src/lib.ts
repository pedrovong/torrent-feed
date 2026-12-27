import { useSyncExternalStore } from 'react';
import type { Category, ListItem } from './api';

export function formatSize(bytes: number | null): string {
  if (bytes == null) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let n = bytes;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) (n /= 1024), i++;
  return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${units[i]}`;
}

/** Compact age: 5m, 2h, 3d */
export function formatAge(ms: number): string {
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function formatRelative(ms: number | null): string {
  if (!ms) return 'never';
  const a = formatAge(ms);
  return a === 'now' ? 'just now' : `${a} ago`;
}

export function formatIn(ms: number | null): string {
  if (!ms) return '—';
  const m = Math.round((ms - Date.now()) / 60000);
  return m <= 0 ? 'any moment' : m < 60 ? `${m} min` : `${Math.round(m / 60)} h`;
}

export const catKey = (c: Category) => c.toLowerCase();
export const catColor = (c: Category) => `var(--cat-${catKey(c)})`;

export function haptic(ms = 12) {
  try {
    navigator.vibrate?.(ms);
  } catch {
    /* not supported (iOS Safari) */
  }
}

export function scrollToTop() {
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  window.scrollTo({ top: 0, behavior: calm ? 'auto' : 'smooth' });
}

const wide = window.matchMedia('(min-width: 900px)');
/** True when there is room for the poster grid instead of the swipe list. */
export function useWide(): boolean {
  return useSyncExternalStore(
    (cb) => (wide.addEventListener('change', cb), () => wide.removeEventListener('change', cb)),
    () => wide.matches,
  );
}

/** "S2 E12", "Season 3", "Episode 115", or the year of a film. */
export function subtitle(i: Pick<ListItem, 'season' | 'episode' | 'year'>): string | null {
  const ep = i.episode?.replace('-', '–');
  if (i.season !== null) return ep ? `S${i.season} E${ep}` : `Season ${i.season}`;
  if (ep) return ep.includes('–') ? `Episodes ${ep}` : `Episode ${ep}`;
  return i.year ? String(i.year) : null;
}

export interface Card {
  /** The version that a swipe or the Download button sends. */
  lead: ListItem;
  versions: ListItem[];
}

/** One card per episode or film, placed where its first release appears. */
export function toCards(items: ListItem[]): Card[] {
  const cards = new Map<string, Card>();
  for (const it of items) {
    const k = it.group ?? `#${it.id}`;
    const card = cards.get(k);
    if (!card) cards.set(k, { lead: it, versions: [it] });
    else if (!card.versions.some((v) => v.id === it.id)) {
      card.versions.push(it);
      // A sent version stands for the card; otherwise the best-seeded one does.
      if (card.lead.state !== 'sent' && (it.state === 'sent' || it.seeders > card.lead.seeders)) card.lead = it;
    }
  }
  return [...cards.values()];
}

/** Resolution first, then at most two other quality tags. */
export const badges = (i: ListItem, max = 3) => i.tags.slice(0, max);

/** CSS variables that tint an element with its artwork's colour, or its category's when there is none. */
export function tint(i: Pick<ListItem, 'color' | 'category'>): Record<string, string> {
  if (!i.color) return { '--tint': catColor(i.category) };
  const [h, s] = i.color.split(' ').map(Number);
  return { '--tint': `hsl(${h} ${Math.min(s, 75)}% 50%)` };
}

export function dayLabel(ms: number): string {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(new Date()) - day(new Date(ms))) / 86_400_000);
  if (days <= 0) return 'New today';
  if (days === 1) return 'Yesterday';
  return new Date(ms).toLocaleDateString(undefined, { weekday: 'long' });
}
