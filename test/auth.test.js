import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Auth, hashPassword, parseCookies, verifyPassword } from '../server/auth.js';

// Small scrypt cost keeps the tests fast.
const FAST = { N: 2 ** 10, r: 8, p: 1 };

function makeAuth(hash, limit = { max: 3, windowMs: 60_000 }) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-'));
  return new Auth({ dataDir, passwordHash: hash, sessionDays: 30, loginLimit: limit });
}

test('password hash round trip', async () => {
  const hash = await hashPassword('秘密 pass', FAST);
  assert.match(hash, /^scrypt\$1024\$8\$1\$/);
  assert.equal(await verifyPassword('秘密 pass', hash), true);
  assert.equal(await verifyPassword('wrong', hash), false);
  assert.equal(await verifyPassword('x', 'garbage'), false);
});

test('session tokens are signed and expire', async () => {
  const auth = makeAuth(await hashPassword('pw', FAST));
  const token = auth.issueToken();
  assert.equal(auth.verifyToken(token), true);
  assert.equal(auth.verifyToken(token.slice(0, -2) + 'xx'), false);
  assert.equal(auth.verifyToken(undefined), false);

  const [, nonce] = token.split('.');
  const expired = `${Date.now() - 1}.${nonce}`;
  assert.equal(auth.verifyToken(`${expired}.${auth.sign(expired)}`), false);

  // A token signed by another instance (different secret) is rejected.
  const other = makeAuth(await hashPassword('pw', FAST));
  assert.equal(other.verifyToken(token), false);
});

test('login rate limit locks out an IP after repeated failures', async () => {
  const auth = makeAuth(await hashPassword('pw', FAST));
  for (let i = 0; i < 2; i++) assert.equal((await auth.login('1.1.1.1', 'bad')).retryAfter, 0);
  const third = await auth.login('1.1.1.1', 'bad');
  assert.ok(third.retryAfter > 0);
  // Even the right password is refused while locked out.
  assert.equal((await auth.login('1.1.1.1', 'pw')).ok, false);
  // Other IPs are unaffected.
  assert.equal((await auth.login('2.2.2.2', 'pw')).ok, true);
});

test('parseCookies', () => {
  assert.deepEqual(parseCookies('a=1; alight_session=x.y.z; b=%E4%BD%A0'), { a: '1', alight_session: 'x.y.z', b: '你' });
  assert.deepEqual(parseCookies(undefined), {});
});

test('a plain ALIGHT_PASSWORD works, and the hash wins when both are given', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-'));
  const limit = { max: 3, windowMs: 60_000 };
  const plain = new Auth({ dataDir, password: 'plain pw', sessionDays: 1, loginLimit: limit });
  assert.equal((await plain.login('1.1.1.1', 'plain pw')).ok, true);
  assert.equal((await plain.login('1.1.1.2', 'nope')).ok, false);
  const both = new Auth({ dataDir, passwordHash: await hashPassword('from hash', FAST), password: 'plain pw', sessionDays: 1, loginLimit: limit });
  assert.equal((await both.login('2.2.2.2', 'from hash')).ok, true);
  assert.equal((await both.login('2.2.2.3', 'plain pw')).ok, false, 'the plain password is ignored when a hash is set');
});

test('with no password at all a random one is generated, works, and differs per start', async () => {
  const mk = () => new Auth({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'alight-')),
    passwordHash: '',
    password: '',
    sessionDays: 1,
    loginLimit: { max: 3, windowMs: 1000 },
  });
  const a = mk();
  const b = mk();
  assert.equal(a.passwordSource, 'generated');
  assert.ok(a.plainPassword.length >= 12);
  assert.notEqual(a.plainPassword, b.plainPassword);
  assert.equal((await a.login('1.1.1.1', a.plainPassword)).ok, true);
  assert.equal((await a.login('1.1.1.2', b.plainPassword)).ok, false);
});

test('the startup banner has a password to show unless only a hash was given', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-'));
  const base = { dataDir, sessionDays: 1, loginLimit: { max: 3, windowMs: 1000 } };
  const env = new Auth({ ...base, passwordHash: '', password: 'secret' });
  assert.equal(env.plainPassword, 'secret');
  assert.equal(env.passwordSource, 'env');
  const hashed = new Auth({ ...base, passwordHash: env.passwordHash, password: 'secret' });
  assert.equal(hashed.plainPassword, null);
  assert.equal(hashed.passwordSource, 'hash');
});
