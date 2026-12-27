import { useEffect, useRef } from 'react';
import { haptic } from '../lib';
import { Icon } from './Icon';

const THRESHOLD = 64;
const MAX = 96;
const SLOP = 6;

/**
 * Pull down at the top of the parent element to refresh. Only the round indicator moves, set straight
 * on its style, so the list neither shifts nor re-renders mid-gesture. The touch is claimed with
 * preventDefault before the browser starts to scroll; without that, iOS takes it over halfway.
 */
export function PullToRefresh({ busy, onRefresh }: { busy: boolean; onRefresh: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const latest = useRef({ busy, onRefresh });
  useEffect(() => {
    latest.current = { busy, onRefresh };
  });

  useEffect(() => {
    const el = ref.current!;
    const area = el.parentElement!;
    let start: { x: number; y: number } | null = null;
    let pulling = false;
    let distance = 0;

    const show = (d: number) => {
      if (d >= THRESHOLD && distance < THRESHOLD) haptic();
      distance = d;
      el.style.setProperty('--pull', String(d));
      el.classList.toggle('armed', d >= THRESHOLD);
    };
    const reset = () => {
      start = null;
      pulling = false;
      el.classList.remove('pulling');
      show(0);
    };
    const onStart = (e: TouchEvent) => {
      reset();
      if (e.touches.length === 1 && window.scrollY <= 0 && !latest.current.busy) start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
    };
    const onMove = (e: TouchEvent) => {
      if (!start) return;
      const dx = e.touches[0].clientX - start.x;
      const dy = e.touches[0].clientY - start.y;
      if (!pulling) {
        // Up is a scroll and sideways is a swipe on a card or the shelf; neither is ours.
        if (dy < 0 || Math.abs(dx) > Math.abs(dy) || e.touches.length > 1 || !e.cancelable) return void (start = null);
        if (dy === 0) return;
      }
      if (e.cancelable) e.preventDefault();
      if (!pulling && dy > SLOP) {
        pulling = true;
        el.classList.add('pulling');
      }
      if (pulling) show(Math.min(MAX, Math.max(0, dy - SLOP) * 0.5));
    };
    const onEnd = () => {
      const go = pulling && distance >= THRESHOLD;
      reset();
      if (go) latest.current.onRefresh();
    };

    area.addEventListener('touchstart', onStart, { passive: true });
    area.addEventListener('touchmove', onMove, { passive: false });
    area.addEventListener('touchend', onEnd);
    area.addEventListener('touchcancel', reset);
    return () => {
      area.removeEventListener('touchstart', onStart);
      area.removeEventListener('touchmove', onMove);
      area.removeEventListener('touchend', onEnd);
      area.removeEventListener('touchcancel', reset);
    };
  }, []);

  return (
    <div ref={ref} className={`ptr${busy ? ' busy' : ''}`} role="status" aria-label={busy ? 'Refreshing feeds' : undefined}>
      <span className="glass">
        <Icon name="refresh" size={22} />
      </span>
    </div>
  );
}
