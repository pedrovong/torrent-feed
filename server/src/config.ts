import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const VERSION = '0.1.0';
/** Git commit the Docker image was built from; null when running from source. */
export const BUILD_SHA = process.env.BUILD_SHA || null;

export const DATA_DIR = path.resolve(process.env.DATA_DIR ?? './data');
export const PORT = Number(process.env.PORT ?? 8080);
export const HOST = process.env.HOST ?? '0.0.0.0';
export const WEB_DIR = path.resolve(process.env.WEB_DIR ?? '../web/dist');
export const IMAGES_DIR = path.join(DATA_DIR, 'images');

fs.mkdirSync(IMAGES_DIR, { recursive: true });

// Example values from this public repository: anyone could sign in with them.
const PLACEHOLDERS = ['REPLACE_WITH_YOUR_TOKEN', 'change-me-to-a-long-random-string', '<long random string>'];
const MIN_TOKEN_LENGTH = 20;
const envToken = process.env.API_TOKEN?.trim() ?? '';

/** API token: from API_TOKEN, else generated once and persisted in the data dir. */
function loadToken(): { token: string; generated: boolean } {
  if (envToken && !PLACEHOLDERS.includes(envToken)) return { token: envToken, generated: false };
  const file = path.join(DATA_DIR, 'api-token');
  if (fs.existsSync(file)) return { token: fs.readFileSync(file, 'utf8').trim(), generated: false };
  const token = randomBytes(24).toString('base64url');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return { token, generated: true };
}

export const { token: API_TOKEN, generated: TOKEN_GENERATED } = loadToken();
export const TOKEN_IS_PLACEHOLDER = PLACEHOLDERS.includes(envToken);
/** Short tokens still work (refusing them could lock the owner out), but the app asks for a longer one. */
export const TOKEN_IS_WEAK = API_TOKEN.length < MIN_TOKEN_LENGTH;

/**
 * Proxies whose X-Forwarded-For is believed: by default only ones on this machine or private networks.
 * Trusting everyone would let a client invent a new address for every token guess.
 */
export const TRUST_PROXY = process.env.TRUST_PROXY || 'loopback,linklocal,uniquelocal';

/** Set ALLOW_PRIVATE_HOSTS=1 only for local testing; it disables the SSRF guard. */
export const ALLOW_PRIVATE_HOSTS = process.env.ALLOW_PRIVATE_HOSTS === '1';
