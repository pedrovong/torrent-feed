import { browserSupportsWebAuthn, startAuthentication, startRegistration, WebAuthnError } from '@simplewebauthn/browser';
import { useQuery } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { api, ApiError, onUnauthorized, type Status } from './api';
import { updateConfig, useConfig } from './store';

export interface Passkey {
  id: string;
  name: string;
  rp_id: string;
  created_at: number;
  last_used_at: number | null;
  current: boolean;
}
interface Session {
  signed_in: boolean;
  passkeys: boolean;
}

export const passkeysSupported = browserSupportsWebAuthn;

/**
 * null: not known yet, decided by useAuth below. 'out': the server turned this device down, or the
 * user signed out. 'offer': the token was just accepted, offer a passkey before opening the app.
 */
type Verdict = null | 'in' | 'offer' | 'out';
let verdict: Verdict = null;
const listeners = new Set<() => void>();
function setVerdict(v: Verdict) {
  verdict = v;
  listeners.forEach((l) => l());
}
const subscribe = (cb: () => void) => (listeners.add(cb), () => listeners.delete(cb));
onUnauthorized(() => setVerdict('out'));

const getSession = () => api<Session>(`/auth/session?host=${encodeURIComponent(window.location.hostname)}`);

export type AuthState = 'loading' | 'in' | 'offer' | 'out';

/** Asks the server only when no token is stored. If it can't be reached, the app opens and shows its own error. */
export function useAuth(): { state: AuthState; hasPasskeys: boolean } {
  const { token, serverUrl } = useConfig();
  const known = useSyncExternalStore(subscribe, () => verdict);
  const session = useQuery({ queryKey: ['session', serverUrl, known], queryFn: getSession, enabled: known === 'out' || (!known && !token), retry: 1 });
  const hasPasskeys = !!session.data?.passkeys;
  if (known) return { state: known, hasPasskeys };
  if (token || session.data?.signed_in || session.isError) return { state: 'in', hasPasskeys };
  return { state: session.isPending ? 'loading' : 'out', hasPasskeys };
}

export const openApp = () => setVerdict('in');

/** The session cookie replaces the token, so stop keeping the token on this device. */
function switchToSession() {
  updateConfig({ token: '' });
  setVerdict('in');
}

export async function signInWithPasskey() {
  const optionsJSON = await api<Parameters<typeof startAuthentication>[0]['optionsJSON']>('/auth/login/options', { method: 'POST' });
  const credential = await startAuthentication({ optionsJSON });
  await api('/auth/login/verify', { method: 'POST', body: credential });
  switchToSession();
}

export async function signInWithToken(token: string) {
  await api<Status>('/status', { token });
  updateConfig({ token });
  setVerdict(passkeysSupported() ? 'offer' : 'in');
}

export async function addPasskey() {
  const optionsJSON = await api<Parameters<typeof startRegistration>[0]['optionsJSON']>('/auth/passkeys/options', { method: 'POST' });
  const credential = await startRegistration({ optionsJSON });
  await api('/auth/passkeys', { method: 'POST', body: { name: deviceName(), credential } });
  // Keep the token if the browser refused the cookie, otherwise this device would be signed out.
  if ((await getSession()).signed_in) switchToSession();
  else setVerdict('in');
}

export async function signOut() {
  await api('/auth/logout', { method: 'POST' });
  updateConfig({ token: '' });
  setVerdict('out');
}

/** Message to show for a failed passkey prompt, or null when the user just closed it. */
export function passkeyError(e: unknown): string | null {
  if (e instanceof WebAuthnError && e.code === 'ERROR_AUTHENTICATOR_PREVIOUSLY_REGISTERED') return 'This device already has a passkey for Torrent Feed.';
  if (e instanceof ApiError) return e.message;
  const name = (e as Error).name;
  if (name === 'NotAllowedError' || name === 'AbortError') return null;
  return (e as Error).message || 'Passkey failed';
}

function deviceName(): string {
  const ua = navigator.userAgent;
  // iPadOS reports itself as a Mac, but Macs have no touch screen.
  const device = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Device';
  const browser = /Edg/.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' : /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return browser ? `${device} · ${browser}` : device;
}
