import { memo, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react';
import type { Progress } from '../api';
import { badges, formatAge, formatSize, haptic, subtitle, tint, type Card } from '../lib';
import { Poster } from './Art';
import { ProgressRing, SentTag, sentClass, sentDetail } from './Downloads';
import { Icon } from './Icon';

const SEND_THRESHOLD = 90;
const TAP_SLOP = 8;
const LEAVE_MS = 260;

export interface CardProps {
  card: Card;
  progress?: Progress;
  onOpen: (card: Card) => void;
  onSend: (card: Card) => void;
  onHide: (card: Card) => void;
}

interface Gesture {
  x: number;
  y: number;
  dragging: boolean;
  crossed: boolean;
}

export const SwipeRow = memo(function SwipeRow({ card, progress, onOpen, onSend, onHide }: CardProps) {
  const [dx, setDx] = useState(0);
  const [settle, setSettle] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const g = useRef<Gesture | null>(null);
  const dxRef = useRef(0);
  const item = card.lead;
  const sent = item.state === 'sent';

  const move = (v: number) => {
    dxRef.current = v;
    setDx(v);
  };

  const onDown = (e: PointerEvent<HTMLDivElement>) => {
    if (leaving || (e.pointerType === 'mouse' && e.button !== 0)) return;
    g.current = { x: e.clientX, y: e.clientY, dragging: false, crossed: false };
    setSettle(false);
  };

  const onMove = (e: PointerEvent<HTMLDivElement>) => {
    const s = g.current;
    if (!s) return;
    const ddx = e.clientX - s.x;
    const ddy = e.clientY - s.y;
    if (!s.dragging) {
      if (Math.abs(ddy) > TAP_SLOP && Math.abs(ddy) > Math.abs(ddx)) {
        g.current = null; // vertical scroll, not ours
        return;
      }
      if (Math.abs(ddx) <= TAP_SLOP) return;
      s.dragging = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    // Already-sent rows can't be sent again; resist rightward drag.
    const v = sent && ddx > 0 ? 0 : ddx;
    move(v);
    const past = Math.abs(v) > SEND_THRESHOLD;
    if (past && !s.crossed) haptic();
    s.crossed = past;
  };

  const finish = (e: PointerEvent<HTMLDivElement>, cancelled: boolean) => {
    const s = g.current;
    g.current = null;
    if (!s) return;
    if (!s.dragging) {
      if (!cancelled) onOpen(card);
      return;
    }
    if (e.currentTarget.hasPointerCapture(e.pointerId)) e.currentTarget.releasePointerCapture(e.pointerId);
    const v = dxRef.current;
    setSettle(true);
    if (!cancelled && v < -SEND_THRESHOLD) {
      // Slide out and close the gap before the list drops the row.
      setLeaving(true);
      move(-window.innerWidth);
      window.setTimeout(() => onHide(card), LEAVE_MS);
      return;
    }
    move(0);
    if (!cancelled && v > SEND_THRESHOLD && !sent) onSend(card);
  };

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onOpen(card);
    }
  };

  const pull = Math.min(1, Math.abs(dx) / SEND_THRESHOLD);
  const armed = pull === 1;
  const sub = subtitle(item);

  return (
    <div className={`row-wrap${leaving ? ' leaving' : ''}`}>
      <div className="row-clip">
        {dx !== 0 && (
          <div className={`row-bg ${dx > 0 ? 'send' : 'hide'}${armed ? ' armed' : ''}`}>
            <span className="row-act" style={{ transform: `scale(${0.6 + pull * 0.4})`, opacity: pull }}>
              <Icon name={dx > 0 ? 'download' : 'hide'} size={26} />
              {dx > 0 ? 'Download' : 'Hide'}
            </span>
          </div>
        )}
        <div
          className={`row-fg${settle ? ' settle' : ''}${sentClass(sent, progress)}`}
          role="button"
          tabIndex={0}
          style={{ ...tint(item), transform: dx ? `translateX(${dx}px)` : undefined }}
          onPointerDown={onDown}
          onPointerMove={onMove}
          onPointerUp={(e) => finish(e, false)}
          onPointerCancel={(e) => finish(e, true)}
          onKeyDown={onKey}
          onTransitionEnd={() => setSettle(false)}
        >
          <Poster item={item} />
          <div className="row-main">
            <div className="row-title">{item.name}</div>
            <div className="row-sub">
              {sub && <strong>{sub}</strong>}
              <span>{formatAge(item.published_at)}</span>
              {item.rating !== null && <span className="rating">★ {item.rating.toFixed(1)}</span>}
              {card.versions.length > 1 && <span>{card.versions.length} versions</span>}
            </div>
            {item.translation && <div className="row-en" lang="en">{item.translation}</div>}
            {item.score_reason && <div className="row-reason">{item.score_reason}</div>}
            {sent ? (
              <div className="row-meta">
                <SentTag progress={progress} />
                <span>{sentDetail(progress)}</span>
              </div>
            ) : (
              <div className="row-meta">
                {badges(item).map((t) => (
                  <span className="badge" key={t}>
                    {t}
                  </span>
                ))}
                <span>{formatSize(item.size_bytes)}</span>
              </div>
            )}
          </div>
          <div className="row-stats">{sent ? <ProgressRing progress={progress} /> : <Seeders n={item.seeders} />}</div>
        </div>
      </div>
    </div>
  );
});

/** Seeder count with a colour for how healthy the swarm is. */
export function Seeders({ n }: { n: number }) {
  return (
    <span className={`seeders ${n >= 20 ? 'good' : n > 0 ? 'weak' : 'none'}`} title={`${n} seeders`}>
      <Icon name="up" size={13} />
      {n >= 1000 ? `${(n / 1000).toFixed(1)}k` : n}
      <span className="sr"> seeders</span>
    </span>
  );
}

export function SkeletonRows({ count = 8 }: { count?: number }) {
  return (
    <div className="skeleton cards" aria-hidden>
      {Array.from({ length: count }, (_, i) => (
        <div className="row-fg" key={i} style={{ cursor: 'default' }}>
          <div className="poster" />
          <div className="row-main">
            <div className="sk-line" style={{ width: `${50 + ((i * 13) % 35)}%`, height: 16 }} />
            <div className="sk-line" style={{ width: '35%', marginTop: 10 }} />
          </div>
        </div>
      ))}
    </div>
  );
}
