import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api, type ServerSettings, type Status } from '../api';
import { addPasskey, passkeyError, passkeysSupported, signOut, type Passkey } from '../auth';
import { ActivityLog } from '../components/ActivityLog';
import { useToast } from '../components/Toast';
import { formatRelative } from '../lib';
import { PageHeader, Section, Switch } from '../components/ui';
import { updateConfig, useConfig, type ThemePref } from '../store';

const THEMES: Array<[ThemePref, string]> = [
  ['system', 'Match system'],
  ['light', 'Light'],
  ['dark', 'Dark'],
];

/** Text field that commits on blur, so we don't PUT on every keystroke. */
export function Field({ label, value, onCommit, type = 'text', placeholder }: { label: string; value: string; onCommit: (v: string) => void; type?: string; placeholder?: string }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <label className="list-row">
      <span className="primary">{label}</span>
      <input
        className="field-input"
        type={type}
        value={v}
        placeholder={placeholder}
        onChange={(e) => setV(e.target.value)}
        onBlur={() => v !== value && onCommit(v)}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        autoComplete="off"
      />
    </label>
  );
}

function StashSection({ keySet }: { keySet: boolean }) {
  const qc = useQueryClient();
  const toast = useToast();
  // The key is never sent back, so the field starts empty again after each save.
  const [saves, setSaves] = useState(0);
  const save = useMutation({
    mutationFn: (stashdb_key: string) => api<ServerSettings>('/settings', { method: 'PUT', body: { stashdb_key } }),
    onSuccess: (data, sent) => {
      qc.setQueryData(['settings'], data);
      qc.removeQueries({ queryKey: ['item'] });
      setSaves((n) => n + 1);
      toast.show(sent ? 'StashDB key works' : 'StashDB key removed');
    },
  });
  return (
    <Section label="NSFW images">
      <div className="group">
        <Field key={saves} label="StashDB key" type="password" value="" placeholder={keySet ? '••••••••' : 'Paste your key'} onCommit={(v) => v.trim() && save.mutate(v.trim())} />
        {keySet && (
          <button className="list-row" disabled={save.isPending} onClick={() => save.mutate('')}>
            <span className="link-action" style={{ color: 'var(--error)', fontSize: 15 }}>
              Remove key
            </span>
          </button>
        )}
      </div>
      <div className="hint" style={{ margin: '6px 4px 0', color: save.isError ? 'var(--error)' : undefined }} role="status">
        {save.isPending ? (
          'Checking with StashDB…'
        ) : save.isError ? (
          (save.error as Error).message
        ) : keySet ? (
          'Opening an NSFW item without images looks its title up on StashDB.'
        ) : (
          <>
            Finds covers and performer photos when you open an NSFW item. The key is on your profile at <a href="https://stashdb.org" target="_blank" rel="noreferrer">stashdb.org</a>.
          </>
        )}
      </div>
    </Section>
  );
}

function SignInSection() {
  const { token } = useConfig();
  const qc = useQueryClient();
  const toast = useToast();
  const passkeys = useQuery({ queryKey: ['passkeys'], queryFn: () => api<Passkey[]>('/auth/passkeys') });
  const refresh = () => qc.invalidateQueries({ queryKey: ['passkeys'] });
  const fail = (e: Error) => toast.show(e.message);

  const add = useMutation({
    mutationFn: addPasskey,
    onSuccess: () => {
      toast.show('Passkey added');
      void refresh();
    },
    onError: (e) => {
      const msg = passkeyError(e);
      if (msg) toast.show(msg);
    },
  });
  const remove = useMutation({ mutationFn: (id: string) => api(`/auth/passkeys/${encodeURIComponent(id)}`, { method: 'DELETE' }), onSuccess: refresh, onError: fail });
  const others = useMutation({ mutationFn: () => api('/auth/logout-others', { method: 'POST' }), onSuccess: () => toast.show('Other passkey sign-ins ended'), onError: fail });
  const out = useMutation({ mutationFn: signOut, onError: fail });

  const confirmRemove = (p: Passkey) => {
    const effect = p.current && !token ? 'This device will be signed out.' : 'Devices signed in with it will be signed out.';
    const last = passkeys.data?.length === 1 ? ' It is your only passkey, so you will need the API token to sign in again.' : '';
    if (window.confirm(`Remove "${p.name}"? ${effect}${last}`)) remove.mutate(p.id);
  };

  return (
    <Section label="Sign-in">
      <div className="group">
        {passkeys.data?.map((p) => (
          <div className="list-row" key={p.id}>
            <div>
              <div className="primary">{p.name}</div>
              <div className="secondary">
                Passkey for {p.rp_id} · {p.current ? 'signed in here' : `used ${formatRelative(p.last_used_at)}`}
              </div>
            </div>
            <button className="link-action" style={{ color: 'var(--error)', fontSize: 15 }} aria-label={`Remove ${p.name}`} disabled={remove.isPending} onClick={() => confirmRemove(p)}>
              Remove
            </button>
          </div>
        ))}
        {passkeysSupported() ? (
          <button className="list-row" disabled={add.isPending} onClick={() => add.mutate()}>
            <span className="link-action" style={{ fontSize: 15 }}>{add.isPending ? 'Waiting for your device…' : 'Add a passkey'}</span>
          </button>
        ) : (
          <div className="list-row">
            <span className="hint">To add a passkey, open the app at its https:// address.</span>
          </div>
        )}
        {!!passkeys.data?.length && (
          <button className="list-row" disabled={others.isPending} onClick={() => others.mutate()}>
            <div>
              <div className="link-action" style={{ fontSize: 15 }}>Sign out other devices</div>
              <div className="secondary">Ends passkey sign-ins. Devices using the API token stay signed in.</div>
            </div>
          </button>
        )}
        <button className="list-row" disabled={out.isPending} onClick={() => out.mutate()}>
          <span className="link-action" style={{ color: 'var(--error)', fontSize: 15 }}>Sign out</span>
        </button>
      </div>
    </Section>
  );
}

export function Settings() {
  const cfg = useConfig();
  const qc = useQueryClient();
  const [testMsg, setTestMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saveErr, setSaveErr] = useState<string | null>(null);

  const status = useQuery({ queryKey: ['status', 'settings', cfg.serverUrl, cfg.token], queryFn: () => api<Status>('/status'), retry: false, refetchInterval: 20_000 });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api<ServerSettings>('/settings'), enabled: status.isSuccess });

  const save = useMutation({
    mutationFn: (patch: Record<string, unknown>) => api<ServerSettings>('/settings', { method: 'PUT', body: patch }),
    onSuccess: (data) => {
      setSaveErr(null);
      qc.setQueryData(['settings'], data);
    },
    onError: (e) => setSaveErr((e as Error).message),
  });

  const testAll = useMutation({
    mutationFn: async () => {
      const s = await api<Status>('/status');
      const c = await api<{ ok: boolean; version?: string; error?: string }>('/settings/test-client', { method: 'POST' });
      return { s, c };
    },
    onSuccess: ({ s, c }) =>
      setTestMsg(
        c.ok
          ? { ok: true, text: `Server v${s.version} · Transmission ${c.version}` }
          : { ok: false, text: `Server v${s.version} OK, but Transmission failed: ${c.error}` },
      ),
    onError: (e) => setTestMsg({ ok: false, text: `Server: ${(e as Error).message}` }),
  });

  const s = settings.data;
  const connected = status.isSuccess;

  return (
    <div className="screen">
      <PageHeader title="Settings" />
      <div className="pad">
        <Section label="Feed server">
          <div className="group">
            <Field
              label="Address"
              value={cfg.serverUrl}
              placeholder={window.location.origin}
              onCommit={(v) => {
                updateConfig({ serverUrl: v.trim() });
                qc.invalidateQueries();
              }}
            />
            <div className="list-row">
              <span className="primary">Status</span>
              <span className={`value ${connected ? 'ok' : 'bad'}`}>
                {status.isPending ? '…' : connected ? `● Connected · v${status.data.version}` : `● ${(status.error as Error).message}`}
              </span>
            </div>
            {status.data?.token_warning && (
              <div className="list-row">
                <span className="hint" style={{ color: 'var(--error)' }}>
                  {status.data.token_warning === 'placeholder'
                    ? 'API_TOKEN is still the example value, so the server ignores it. Set a long random one.'
                    : 'Your API token is short enough to guess. Set API_TOKEN to at least 20 random characters.'}
                </span>
              </div>
            )}
            {status.data?.build && (
              <div className="list-row">
                <span className="primary">Running build</span>
                <a className="value" href={`https://github.com/pedrovong/torrent-feed/commit/${status.data.build}`} target="_blank" rel="noreferrer">
                  {status.data.build.slice(0, 7)}
                </a>
              </div>
            )}
          </div>
        </Section>

        {connected && <SignInSection />}

        <Section label="Torrent client">
          <div className="group">
            <div className="list-row">
              <span className="primary">Type</span>
              <span className="value">Transmission</span>
            </div>
            {s && (
              <>
                <Field label="RPC URL" value={s.transmission_url} placeholder="http://truenas:9091" onCommit={(v) => save.mutate({ transmission_url: v.trim() })} />
                <Field label="Username" value={s.transmission_user} placeholder="Optional" onCommit={(v) => save.mutate({ transmission_user: v })} />
                <Field label="Password" type="password" value="" placeholder={s.transmission_password_set ? '••••••••' : 'Optional'} onCommit={(v) => save.mutate({ transmission_password: v })} />
                <Field label="Default folder" value={s.download_dir} placeholder="Transmission default" onCommit={(v) => save.mutate({ download_dir: v.trim() })} />
                <div className="list-row">
                  <span className="primary">Start paused</span>
                  <Switch on={s.start_paused} label="Start paused" onChange={(v) => save.mutate({ start_paused: v })} />
                </div>
                <div className="list-row">
                  <div>
                    <div className="primary">Fetch details ahead</div>
                    <div className="secondary">Descriptions and images for the last 7 days, before you open them.{status.data?.details_waiting ? ` ${status.data.details_waiting.toLocaleString()} to go.` : ''}</div>
                  </div>
                  <Switch on={s.prefetch_details} label="Fetch details ahead" onChange={(v) => save.mutate({ prefetch_details: v })} />
                </div>
                <div className="list-row">
                  <div>
                    <div className="primary">Translate to English</div>
                    <div className="secondary" style={s.translate_status?.state === 'error' ? { color: 'var(--error)' } : undefined}>
                      {s.translate && !s.translate_status
                        ? 'Needs Ollama on your GPU: enter its address on the Picks tab.'
                        : (s.translate_status?.detail ?? 'Titles and descriptions, by the model on your own GPU.')}
                    </div>
                  </div>
                  <Switch on={s.translate} label="Translate to English" onChange={(v) => save.mutate({ translate: v })} />
                </div>
              </>
            )}
            {!s && <div className="list-row"><span className="hint">Connect to the server to configure the client.</span></div>}
          </div>
          {saveErr && <div className="hint" style={{ color: 'var(--error)', margin: '6px 4px 0' }}>{saveErr}</div>}
        </Section>

        <div style={{ marginTop: 20 }} className="stack-gap">
          <button className="btn-card" disabled={testAll.isPending} onClick={() => testAll.mutate()}>
            {testAll.isPending ? 'Testing…' : 'Test connections'}
          </button>
          {testMsg && (
            <div className="group">
              <div className="test-result">
                <span className={testMsg.ok ? 'ok' : 'bad'}>{testMsg.ok ? '✓ ' : '✕ '}</span>
                {testMsg.text}
              </div>
            </div>
          )}
        </div>

        {s && <StashSection keySet={s.stashdb_key_set} />}

        <Section label="Appearance">
          <div className="group">
            <div className="list-row">
              <span className="primary">Theme</span>
              <div className="seg" role="radiogroup" aria-label="Theme">
                {THEMES.map(([k, label]) => (
                  <button key={k} role="radio" aria-checked={cfg.theme === k} className={cfg.theme === k ? 'on' : ''} onClick={() => updateConfig({ theme: k })}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
            <div className="list-row">
              <div>
                <div className="primary">Popular shelf</div>
                <div className="secondary">A row of well-seeded titles at the top of Today</div>
              </div>
              <Switch on={cfg.showShelf} label="Popular shelf" onChange={(v) => updateConfig({ showShelf: v })} />
            </div>
          </div>
        </Section>
        {connected && <ActivityLog />}
        <p className="hint credits">
          Names, posters and ratings come from <a href="https://www.tvmaze.com" target="_blank" rel="noreferrer">TVmaze</a>, <a href="https://www.strem.io" target="_blank" rel="noreferrer">Stremio’s Cinemeta</a> and <a href="https://en.wikipedia.org" target="_blank" rel="noreferrer">Wikipedia</a>.
        </p>
      </div>
    </div>
  );
}
