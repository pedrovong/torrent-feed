import { useQueryClient } from '@tanstack/react-query';
import { useState, type FormEvent } from 'react';
import { addPasskey, openApp, passkeyError, passkeysSupported, signInWithPasskey, signInWithToken } from '../auth';

interface Props {
  hasPasskeys: boolean;
  /** The token was just accepted: offer to set up a passkey before opening the app. */
  offerPasskey: boolean;
}

export function SignIn({ hasPasskeys, offerPasskey }: Props) {
  const qc = useQueryClient();
  const [token, setToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const supported = passkeysSupported();
  const canUsePasskey = hasPasskeys && supported;

  const run = async (action: () => Promise<void>, describe: (e: unknown) => string | null) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      void qc.resetQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
    } catch (e) {
      setError(describe(e));
    } finally {
      setBusy(false);
    }
  };

  const submitToken = (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim()) return;
    void run(() => signInWithToken(token.trim()), (err) => (err as Error).message);
  };

  return (
    <div className="screen signin">
      <img src="/icon.svg" alt="" width={72} height={72} />
      <h1 className="title page">{offerPasskey ? 'Add a passkey?' : 'Torrent Feed'}</h1>
      {offerPasskey ? (
        <>
          <p>Next time, sign in with your face, fingerprint or screen lock instead of the API token.</p>
          <button className="btn-main" disabled={busy} onClick={() => run(addPasskey, passkeyError)}>
            {busy ? 'Waiting for your device…' : 'Add a passkey'}
          </button>
          <button className="link-action" disabled={busy} onClick={openApp}>
            Not now
          </button>
        </>
      ) : (
        <>
          {canUsePasskey && (
            <button className="btn-main" disabled={busy} onClick={() => run(signInWithPasskey, passkeyError)}>
              {busy && !showToken ? 'Waiting for your device…' : 'Sign in with a passkey'}
            </button>
          )}
          {canUsePasskey && !showToken ? (
            <button className="link-action" disabled={busy} onClick={() => setShowToken(true)}>
              Use the API token instead
            </button>
          ) : (
            <form onSubmit={submitToken}>
              <input className="input" type="password" aria-label="API token" placeholder="API token" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" autoCapitalize="off" spellCheck={false} />
              <button className={canUsePasskey ? 'btn-sec' : 'btn-main'} type="submit" disabled={busy || !token.trim()}>
                Sign in
              </button>
            </form>
          )}
          {!supported && <p className="hint">Passkeys need the app’s https:// address.</p>}
        </>
      )}
      {error && (
        <p className="signin-error" role="alert">
          {error}
        </p>
      )}
    </div>
  );
}
