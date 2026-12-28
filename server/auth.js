import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(crypto.scrypt);

export const COOKIE_NAME = 'alight_session';

// Hash format: scrypt$N$r$p$<salt base64>$<key base64>
export async function hashPassword(password, { N = 2 ** 15, r = 8, p = 1 } = {}) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(password, salt, 32, { N, r, p, maxmem: 128 * N * r * 2 });
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

function hashPasswordSync(password, N = 2 ** 15, r = 8, p = 1) {
  const salt = crypto.randomBytes(16);
  const key = crypto.scryptSync(password, salt, 32, { N, r, p, maxmem: 128 * N * r * 2 });
  return ['scrypt', N, r, p, salt.toString('base64'), key.toString('base64')].join('$');
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');
  const key = await scrypt(String(password), salt, expected.length, { N, r, p, maxmem: 128 * N * r * 2 });
  return crypto.timingSafeEqual(key, expected);
}

function loadOrCreateSecret(dataDir) {
  const file = path.join(dataDir, 'session.key');
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
  }
  fs.mkdirSync(dataDir, { recursive: true });
  const secret = crypto.randomBytes(32);
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export class Auth {
  constructor({ dataDir, passwordHash, password, sessionDays, loginLimit }) {
    // ALIGHT_PASSWORD_HASH wins; a plain ALIGHT_PASSWORD is hashed once at startup; with
    // neither, a random password is made for this run. `plainPassword` is what the startup
    // banner shows (null when only a hash was given: it cannot be reversed).
    this.plainPassword = null;
    this.passwordSource = 'hash';
    if (!passwordHash) {
      this.passwordSource = password ? 'env' : 'generated';
      this.plainPassword = password || crypto.randomBytes(12).toString('base64url');
      passwordHash = hashPasswordSync(this.plainPassword);
    }
    this.passwordHash = passwordHash;
    this.sessionMs = sessionDays * 24 * 3600 * 1000;
    this.secret = loadOrCreateSecret(dataDir);
    this.limit = loginLimit;
    this.failures = new Map(); // ip -> timestamps of recent failures
    // Addresses that fail once and never come back would otherwise stay forever.
    this.sweeper = setInterval(() => {
      for (const ip of this.failures.keys()) this.retryAfter(ip);
    }, this.limit.windowMs);
    this.sweeper.unref();
  }

  sign(payload) {
    return crypto.createHmac('sha256', this.secret).update(payload).digest('base64url');
  }

  issueToken() {
    const payload = `${Date.now() + this.sessionMs}.${crypto.randomBytes(9).toString('base64url')}`;
    return `${payload}.${this.sign(payload)}`;
  }

  verifyToken(token) {
    if (typeof token !== 'string') return false;
    const i = token.lastIndexOf('.');
    if (i < 0) return false;
    const payload = token.slice(0, i);
    const sig = Buffer.from(token.slice(i + 1));
    const expected = Buffer.from(this.sign(payload));
    if (sig.length !== expected.length || !crypto.timingSafeEqual(sig, expected)) return false;
    return Number(payload.split('.')[0]) > Date.now();
  }

  isAuthenticated(req) {
    return this.verifyToken(parseCookies(req.headers.cookie)[COOKIE_NAME]);
  }

  sessionCookie(token) {
    const maxAge = Math.floor(this.sessionMs / 1000);
    return `${COOKIE_NAME}=${token}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Strict`;
  }

  clearCookie() {
    return `${COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;
  }

  // Returns seconds until the IP may try again, or 0 if it is not limited.
  retryAfter(ip) {
    const now = Date.now();
    const recent = (this.failures.get(ip) ?? []).filter((t) => now - t < this.limit.windowMs);
    if (recent.length) this.failures.set(ip, recent);
    else this.failures.delete(ip);
    if (recent.length < this.limit.max) return 0;
    return Math.ceil((recent[0] + this.limit.windowMs - now) / 1000);
  }

  async login(ip, password) {
    const wait = this.retryAfter(ip);
    if (wait) return { ok: false, retryAfter: wait };
    if (await verifyPassword(password ?? '', this.passwordHash)) {
      this.failures.delete(ip);
      return { ok: true, token: this.issueToken() };
    }
    this.failures.set(ip, [...(this.failures.get(ip) ?? []), Date.now()]);
    return { ok: false, retryAfter: this.retryAfter(ip) };
  }
}
