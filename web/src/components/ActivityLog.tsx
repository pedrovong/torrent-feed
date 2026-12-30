import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type ActivityLog as Log, type LogEntry } from '../api';
import { useConfig } from '../store';
import { useToast } from './Toast';
import { Section } from './ui';

const AREAS = ['All', 'Images', 'Titles', 'Feeds', 'Picks', 'Translations', 'Clean-up', 'Server'];
const MARK = { info: '', warn: 'Warning: ', error: 'Error: ' };

const time = (ms: number) => {
  const d = new Date(ms);
  const clock = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return d.toDateString() === new Date().toDateString() ? clock : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${clock}`;
};
const duration = (s: number) => (s < 3600 ? `${Math.floor(s / 60)} min` : s < 172_800 ? `${Math.floor(s / 3600)} h` : `${Math.floor(s / 86_400)} days`);

function leftOutText({ left_out }: Log['ahead']): string {
  return left_out ? `${left_out.toLocaleString()} recent item${left_out === 1 ? ' is' : 's are'} left out: drawn adult work, possibly someone under 18, or not labelled by the feed yet.` : '';
}

function aheadText({ state, waiting, busy_s, paused_until }: Log['ahead']): string {
  const left = `${waiting.toLocaleString()} item${waiting === 1 ? '' : 's'} to go`;
  if (state === 'off') return 'Fetching ahead is turned off.';
  if (state === 'low_disk') return `Fetching ahead has stopped: less than 2 GB of disk space is free. ${left}.`;
  if (state === 'done') return 'Fetching ahead has nothing left to do.';
  if (state === 'stash_paused') return `StashDB had a problem, so NSFW items wait until ${time(paused_until!)}. ${left}.`;
  return `Fetching ahead: ${left}${busy_s !== null && busy_s >= 30 ? `, busy with the current one for ${busy_s} s` : ''}.`;
}

/** What the server's background jobs did lately. */
export function ActivityLog() {
  const { nsfwImages } = useConfig();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [area, setArea] = useState('All');
  const [problems, setProblems] = useState(false);
  const query = `?limit=300${area === 'All' ? '' : `&area=${area}`}${problems ? '&problems=1' : ''}`;
  const { data, error } = useQuery({ queryKey: ['log', query], queryFn: () => api<Log>(`/log${query}`), enabled: open, refetchInterval: 5000, placeholderData: (old) => old });

  const about = (e: LogEntry) => (e.nsfw && !nsfwImages ? 'NSFW item' : e.about);
  const line = (e: LogEntry) => `${about(e) ? `${about(e)}: ` : ''}${e.message}${e.times > 1 ? ` (${e.times} times)` : ''}`;
  const copy = async () => {
    if (!data) return;
    const text = [aheadText(data.ahead), leftOutText(data.ahead), `Up ${duration(data.uptime_s)}, ${data.memory_mb} MB of memory`, ...data.entries.map((e) => `${time(e.at)} [${e.area}] ${MARK[e.level]}${line(e)}`)].join('\n');
    try {
      await navigator.clipboard.writeText(text);
      toast.show('Log copied');
    } catch {
      toast.show("Couldn't copy the log");
    }
  };

  return (
    <Section label="Activity log">
      <div className="group">
        <button className="list-row" aria-expanded={open} onClick={() => setOpen(!open)}>
          <div>
            <div className="primary">{open ? 'Hide log' : 'Show log'}</div>
            <div className="secondary">What the server does in the background: feeds, images, titles, picks and translations</div>
          </div>
        </button>
        {open && (
          <>
            <div className="log-bar">
              <select className="log-area" aria-label="Show" value={area} onChange={(e) => setArea(e.target.value)}>
                {AREAS.map((a) => (
                  <option key={a}>{a}</option>
                ))}
              </select>
              <button className="pill-btn" aria-pressed={problems} onClick={() => setProblems(!problems)}>
                {problems ? 'Show everything' : 'Only problems'}
              </button>
              <button className="pill-btn" disabled={!data} onClick={copy}>
                Copy
              </button>
            </div>
            {data && (
              <div className="log-now">
                {aheadText(data.ahead)} {leftOutText(data.ahead)}
                <br />
                Server up {duration(data.uptime_s)}, using {data.memory_mb} MB of memory.
              </div>
            )}
            {error && <div className="log-now error">{(error as Error).message}</div>}
            <div className="log" tabIndex={0} role="region" aria-label="Log entries">
              {data?.entries.map((e) => (
                <p key={e.id} className={e.level}>
                  <span>
                    {time(e.at)} · {e.area}
                  </span>
                  {MARK[e.level] && <b>{MARK[e.level]}</b>}
                  {line(e)}
                </p>
              ))}
              {data && !data.entries.length && <p className="info">{problems ? 'No problems logged.' : 'Nothing logged yet.'}</p>}
            </div>
          </>
        )}
      </div>
      {open && !nsfwImages && <div className="hint" style={{ margin: '6px 4px 0' }}>Titles of NSFW items show while the eye button in the bar is on.</div>}
    </Section>
  );
}
