import { useCallback, useEffect, useMemo, useRef } from 'react';
import type { ListItem } from '../api';
import { useItemActions } from '../actions';
import { dayLabel, toCards, useWide, type Card } from '../lib';
import { openItem, type Screen } from '../nav';
import { useDownloads } from './Downloads';
import { GridCard } from './GridCard';
import { SwipeRow } from './SwipeRow';

interface Props {
  items: ListItem[];
  screen: Screen;
  /** Put a heading before each day's items; only makes sense in date order. */
  byDay?: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  fetchNextPage: () => void;
}

/** One card per title: swipeable rows on a phone, a poster grid on wide screens. Loads more as you scroll. */
export function ItemList({ items, screen, byDay, hasNextPage, isFetchingNextPage, fetchNextPage }: Props) {
  const { send, hide } = useItemActions();
  const sentinel = useRef<HTMLDivElement>(null);
  const wide = useWide();
  const downloads = useDownloads(items.filter((i) => i.state === 'sent').map((i) => i.id));

  const sections = useMemo(() => {
    const out: Array<{ label: string | null; cards: Card[] }> = [];
    for (const card of toCards(items)) {
      // The card sits where its first release is, so that one decides the day.
      const label = byDay ? dayLabel(card.versions[0].published_at) : null;
      if (out.at(-1)?.label === label && out.length) out.at(-1)!.cards.push(card);
      else out.push({ label, cards: [card] });
    }
    return out;
  }, [items, byDay]);

  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage) return;
    const io = new IntersectionObserver((entries) => entries[0].isIntersecting && !isFetchingNextPage && fetchNextPage(), { rootMargin: '800px' });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, items.length]);

  const onOpen = useCallback((c: Card) => openItem(screen, c.lead.id), [screen]);
  const onSend = useCallback((c: Card) => void send(c.lead), [send]);
  const onHide = useCallback((c: Card) => void hide(c.lead, c.versions.filter((v) => v.state === 'new').map((v) => v.id)), [hide]);
  const Item = wide ? GridCard : SwipeRow;

  return (
    <>
      {sections.map((s, i) => (
        <section key={s.label ?? i}>
          {s.label && <h2 className="day">{s.label}</h2>}
          <div className={wide ? 'grid' : 'cards'}>
            {s.cards.map((c) => (
              <Item key={c.lead.group ?? c.lead.id} card={c} progress={downloads[c.lead.id]} onOpen={onOpen} onSend={onSend} onHide={onHide} />
            ))}
          </div>
        </section>
      ))}
      <div ref={sentinel} style={{ height: 1 }} />
      {isFetchingNextPage && <div className="empty" style={{ padding: 16 }}>Loading…</div>}
    </>
  );
}
