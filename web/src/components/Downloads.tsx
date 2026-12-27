import { useQuery } from '@tanstack/react-query';
import { api, type Progress } from '../api';
import { formatSize } from '../lib';
import { Icon } from './Icon';

/** Transmission's progress for sent items, by item id. Asks only while something on screen was sent. */
export function useDownloads(sentIds: number[]): Record<number, Progress> {
  const { data } = useQuery({
    queryKey: ['downloads', sentIds.join()], // asks again as soon as something else is sent
    queryFn: () => api<{ items: Record<number, Progress> }>('/downloads'),
    enabled: sentIds.length > 0,
    placeholderData: (prev) => prev,
    // Slow down once everything has finished.
    refetchInterval: (q) => (Object.values(q.state.data?.items ?? {}).some((p) => p.state !== 'done') ? 4_000 : 30_000),
  });
  return data?.items ?? {};
}

export function progressText(p: Progress | undefined): string {
  if (!p) return 'Sent';
  const pct = `${Math.floor(p.percent * 100)}%`;
  if (p.state === 'done') return 'Downloaded';
  if (p.state === 'error') return 'Transmission error';
  if (p.state === 'stopped') return `Paused at ${pct}`;
  if (p.state === 'queued') return 'Queued';
  if (p.state === 'checking') return 'Checking files';
  return p.rate > 0 ? `${pct} · ${formatSize(p.rate)}/s` : pct;
}

export function formatEta(s: number | null): string | null {
  if (!s) return null;
  if (s < 60) return 'under a minute left';
  return s < 3600 ? `${Math.round(s / 60)} min left` : `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min left`;
}

/** Solid label that marks a sent item, in words and a tick as well as colour. */
export function SentTag({ progress }: { progress?: Progress }) {
  const bad = progress?.state === 'error';
  const label = bad ? 'Transmission error' : progress?.state === 'done' ? 'Downloaded' : 'Sent';
  return (
    <span className={`sent-tag${bad ? ' bad' : ''}`}>
      <Icon name={bad ? 'close' : 'check'} size={13} />
      {label}
    </span>
  );
}

const isRunning = (p: Progress | undefined) => p !== undefined && p.state !== 'done' && p.state !== 'error';

/** What to say beside the label: how far the download is, or where the item went. */
export function sentDetail(p: Progress | undefined): string | null {
  if (!p) return 'to Transmission';
  return isRunning(p) ? progressText(p) : null;
}

/** Class for a card or button whose item was sent. */
export const sentClass = (sent: boolean, p: Progress | undefined) => (sent ? ` sent${p?.state === 'error' ? ' bad' : ''}` : '');

/** Ring that fills as the download runs and becomes a tick when it is done. */
export function ProgressRing({ progress }: { progress: Progress | undefined }) {
  const running = isRunning(progress);
  return (
    <span className={`ring${progress?.state === 'error' ? ' bad' : ''}`} role="img" aria-label={progressText(progress)}>
      <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden>
        <circle cx="13" cy="13" r="11" pathLength="100" className="track" />
        <circle cx="13" cy="13" r="11" pathLength="100" className="fill" strokeDasharray={`${running ? progress!.percent * 100 : 100} 100`} />
      </svg>
      <Icon name={progress?.state === 'error' ? 'close' : running ? 'down' : 'check'} size={13} />
    </span>
  );
}
