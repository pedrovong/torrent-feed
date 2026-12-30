import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { api, type Category } from '../api';
import { useToast } from '../components/Toast';
import { PageHeader, Section, Switch } from '../components/ui';
import { formatRelative, formatSize } from '../lib';
import { Field } from './Settings';

interface PickSettings {
  jellyfin_url: string;
  jellyfin_key_set: boolean;
  jellyfin_user: string;
  ollama_url: string;
  ollama_model: string;
  ollama_translate_model: string;
  auto_categories: Category[];
  auto_max_per_day: number;
  auto_max_gb_per_day: number;
  auto_min_seeders: number;
  auto_min_free_gb: number;
  auto_min_resolution: number;
}
interface Pick {
  id: number;
  at: number;
  item_id: number;
  title: string;
  category: Category;
  size_bytes: number | null;
  score: number;
  reason: string | null;
  auto: boolean;
  outcome: 'right' | 'wrong' | 'waiting';
  note: string;
  can_undo: boolean;
}
interface Overview {
  settings: PickSettings;
  learned: { sent: number; hidden: number; jellyfin_titles: number; jellyfin_watched: number };
  jellyfin: { configured: boolean; at: number | null; error: string | null };
  gpu: { configured: boolean; state: 'off' | 'ready' | 'waiting' | 'downloading' | 'error'; detail: string | null; at: number | null };
  auto: { needed: number; needed_right: number; error: string | null; track: Array<{ category: Category; judged: number; right: number; proven: boolean }> };
  picks: Pick[];
}

const LIMITS: Array<{ key: 'auto_max_per_day' | 'auto_max_gb_per_day' | 'auto_min_seeders' | 'auto_min_free_gb'; label: string }> = [
  { key: 'auto_max_per_day', label: 'Most per day' },
  { key: 'auto_max_gb_per_day', label: 'Most GB per day' },
  { key: 'auto_min_seeders', label: 'Fewest seeders' },
  { key: 'auto_min_free_gb', label: 'Keep free (GB)' },
];

const SHOWN = 15;

export function Picks() {
  const qc = useQueryClient();
  const toast = useToast();
  const [all, setAll] = useState(false);
  const { data: o, error } = useQuery({ queryKey: ['picks'], queryFn: () => api<Overview>('/picks'), refetchInterval: 15_000 });
  const users = useQuery({
    queryKey: ['picks', 'users', o?.settings.jellyfin_url, o?.settings.jellyfin_key_set],
    queryFn: () => api<{ users: Array<{ id: string; name: string }>; error: string | null }>('/picks/jellyfin-users'),
    enabled: !!o?.jellyfin.configured,
    staleTime: 60_000,
  });

  const refresh = () => qc.invalidateQueries({ queryKey: ['picks'] });
  const fail = (e: Error) => toast.show(e.message);
  const sync = useMutation({
    mutationFn: () => api<Overview>('/picks/sync', { method: 'POST' }),
    onSuccess: (data) => {
      qc.setQueryData(['picks'], data);
      void qc.invalidateQueries({ queryKey: ['items'] });
    },
    onError: fail,
  });
  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api<PickSettings>('/picks/settings', { method: 'PUT', body: patch }),
    onSuccess: async (_, patch) => {
      await refresh();
      // Test a new connection straight away, once it has everything it needs.
      if (Object.keys(patch).some((k) => k.startsWith('jellyfin') || k.startsWith('ollama'))) sync.mutate();
    },
    onError: fail,
  });
  const undo = useMutation({
    mutationFn: (id: number) => api(`/items/${id}/restore?remove_from_client=1`, { method: 'POST' }),
    onSuccess: () => {
      toast.show('Removed from Transmission');
      void refresh();
      void qc.invalidateQueries({ queryKey: ['items'] });
    },
    onError: fail,
  });

  if (!o)
    return (
      <div className="screen">
        <PageHeader title="Smart picks" />
        <div className="empty">{error ? error.message : 'Loading…'}</div>
      </div>
    );

  const s = o.settings;
  const setNumber = (key: string, v: string) => {
    const n = Number(v);
    if (n > 0) save.mutate({ [key]: n });
    else toast.show('Enter a number above 0');
  };
  const jellyfinState = !o.jellyfin.configured
    ? { cls: '', text: 'Not connected' }
    : sync.isPending
      ? { cls: '', text: 'Reading…' }
      : o.jellyfin.error
        ? { cls: 'bad', text: o.jellyfin.error }
        : o.jellyfin.at
          ? { cls: 'ok', text: `● ${o.learned.jellyfin_titles.toLocaleString()} titles, ${formatRelative(o.jellyfin.at)}` }
          : { cls: '', text: 'Not read yet' };
  const gpuState = {
    off: { cls: '', text: 'Not connected' },
    ready: { cls: 'ok', text: '● Ready' },
    waiting: { cls: '', text: o.gpu.detail },
    downloading: { cls: '', text: `${o.gpu.detail}…` },
    error: { cls: 'bad', text: o.gpu.detail },
  }[o.gpu.configured ? o.gpu.state : 'off'];

  return (
    <div className="screen">
      <PageHeader title="Smart picks" />
      <div className="pad">
        <p className="hint" style={{ margin: '0 4px' }}>
          Learning from {o.learned.sent.toLocaleString()} sent, {o.learned.hidden.toLocaleString()} hidden
          {o.jellyfin.configured ? ` and ${o.learned.jellyfin_watched.toLocaleString()} watched in Jellyfin` : ''}. Sort Today by “For you” to see the best matches first.
        </p>

        <Section label="Download automatically">
          <div className="group">
            {o.auto.track.map((t) => {
              const on = s.auto_categories.includes(t.category);
              return (
                <div className="list-row" key={t.category}>
                  <div>
                    <div className="primary">{t.category}</div>
                    <div className="secondary">
                      {t.judged === 0 ? 'No results yet' : `${t.right} of the last ${t.judged} picks were right`}
                      {on && !t.proven ? ', so it is practising again' : ''}
                    </div>
                  </div>
                  {t.proven || on ? (
                    <Switch
                      on={on}
                      label={`Download ${t.category} automatically`}
                      onChange={(v) => save.mutate({ auto_categories: v ? [...s.auto_categories, t.category] : s.auto_categories.filter((c) => c !== t.category) })}
                    />
                  ) : (
                    <span className="value">Practising</span>
                  )}
                </div>
              );
            })}
          </div>
          {o.auto.error && <p className="hint" style={{ color: 'var(--error)', margin: '6px 4px 0' }}>{o.auto.error}</p>}
          <p className="hint" style={{ margin: '6px 4px 0' }}>
            While practising, the app only notes what it would have downloaded. You can turn a category on after {o.auto.needed} results with at least {Math.round(o.auto.needed_right * 100)}% right.
          </p>
        </Section>

        <Section label="Limits">
          <div className="group">
            <label className="list-row">
              <span className="primary">Lowest quality</span>
              <select className="field-input" value={s.auto_min_resolution} onChange={(e) => save.mutate({ auto_min_resolution: Number(e.target.value) })}>
                {[480, 720, 1080, 2160].map((r) => (
                  <option key={r} value={r}>
                    {r}p
                  </option>
                ))}
              </select>
            </label>
            {LIMITS.map((l) => (
              <Field key={l.key} label={l.label} type="number" value={String(s[l.key])} onCommit={(v) => setNumber(l.key, v)} />
            ))}
          </div>
        </Section>

        <Section label="Recent picks">
          <div className="group">
            {o.picks.length === 0 && (
              <div className="list-row">
                <span className="hint">Nothing yet. Send and hide a few items, or connect Jellyfin, and picks will appear here.</span>
              </div>
            )}
            {o.picks.slice(0, all ? undefined : SHOWN).map((p) => (
              <div className="list-row" key={p.id}>
                <div style={{ minWidth: 0 }}>
                  <div className="primary" style={{ overflowWrap: 'anywhere' }}>{p.title}</div>
                  <div className="secondary">{[`${p.score}% match`, p.reason, formatSize(p.size_bytes), formatRelative(p.at)].filter(Boolean).join(' · ')}</div>
                  <div className="secondary" style={{ color: p.outcome === 'right' ? 'var(--accent)' : p.outcome === 'wrong' ? 'var(--error)' : undefined }}>
                    {p.outcome === 'right' ? '✓ ' : p.outcome === 'wrong' ? '✕ ' : ''}
                    {p.note}
                  </div>
                </div>
                {p.can_undo && (
                  <button className="pill-btn" disabled={undo.isPending} onClick={() => undo.mutate(p.item_id)}>
                    Undo
                  </button>
                )}
              </div>
            ))}
            {!all && o.picks.length > SHOWN && (
              <button className="list-row" onClick={() => setAll(true)}>
                <span className="link-action" style={{ fontSize: 15 }}>Show all {o.picks.length}</span>
              </button>
            )}
          </div>
        </Section>

        <Section label="Jellyfin">
          <div className="group">
            <Field label="Address" value={s.jellyfin_url} placeholder="http://truenas:8096" onCommit={(v) => save.mutate({ jellyfin_url: v.trim() })} />
            <Field label="API key" type="password" value="" placeholder={s.jellyfin_key_set ? '••••••••' : 'From Dashboard → API Keys'} onCommit={(v) => save.mutate({ jellyfin_key: v.trim() })} />
            {!!users.data?.users.length && (
              <label className="list-row">
                <span className="primary">Learn from</span>
                <select className="field-input" value={s.jellyfin_user || users.data.users[0].id} onChange={(e) => save.mutate({ jellyfin_user: e.target.value })}>
                  {users.data.users.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="list-row">
              <span className="primary">Status</span>
              <span className={`value ${jellyfinState.cls}`}>{jellyfinState.text}</span>
            </div>
          </div>
          <p className="hint" style={{ margin: '6px 4px 0' }}>Reads your library and watch history. It never changes anything in Jellyfin.</p>
        </Section>

        <Section label="GPU (Ollama)">
          <div className="group">
            <Field label="Address" value={s.ollama_url} placeholder="http://truenas:30068" onCommit={(v) => save.mutate({ ollama_url: v.trim() })} />
            <Field label="Model" value={s.ollama_model} onCommit={(v) => save.mutate({ ollama_model: v.trim() })} />
            <Field label="Translation model" value={s.ollama_translate_model} onCommit={(v) => save.mutate({ ollama_translate_model: v.trim() })} />
            <div className="list-row">
              <span className="primary">Status</span>
              <span className={`value ${gpuState.cls}`}>{gpuState.text}</span>
            </div>
          </div>
          <p className="hint" style={{ margin: '6px 4px 0' }}>Finds titles similar to ones you liked, and translates titles and descriptions into English. It runs in short bursts and waits while Jellyfin is transcoding. Picks work without it, less cleverly.</p>
        </Section>

        <div style={{ marginTop: 20 }}>
          <button className="btn-card" disabled={sync.isPending} onClick={() => sync.mutate()}>
            {sync.isPending ? 'Checking…' : 'Check connections and score again'}
          </button>
        </div>
      </div>
    </div>
  );
}
