import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const config = {
  host: process.env.ALIGHT_HOST ?? '0.0.0.0',
  port: Number(process.env.ALIGHT_PORT ?? 8848),
  dataDir: process.env.ALIGHT_DATA_DIR ?? path.join(root, 'data'),
  publicDir: path.join(root, 'public'),
  // A plain password, or a scrypt hash of it (`npm run hash-password`; the hash wins). With neither,
  // a random password is generated on every start and printed in the log.
  password: process.env.ALIGHT_PASSWORD ?? '',
  passwordHash: process.env.ALIGHT_PASSWORD_HASH ?? '',
  sessionDays: 30,
  maxTabs: 4,
  idleMs: 15 * 60 * 1000,
  // JPEG quality for screencast frames (0-100).
  streamQuality: Number(process.env.ALIGHT_STREAM_QUALITY ?? 70),
  // Login rate limit: at most `max` failures per IP within `windowMs`.
  loginLimit: { max: 5, windowMs: 15 * 60 * 1000 },
  // Behind a reverse proxy that sets X-Forwarded-For (`tailscale serve`, nginx, Caddy) set
  // ALIGHT_TRUST_PROXY=1 so the login rate limit sees real client addresses. Left off, that
  // header is ignored: anyone who can reach the port directly could forge it.
  trustProxy: process.env.ALIGHT_TRUST_PROXY === '1',
};
