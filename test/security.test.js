import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Auth, hashPassword } from '../server/auth.js';
import { clientIp } from '../server/clientip.js';
import { guardedLookup, pageOnLan } from '../server/proxy.js';
import { NoRoom, Uploads } from '../server/uploads.js';

const lookup = (lan, host) => new Promise((resolve) => guardedLookup(lan)(host, { all: false }, (err, address) => resolve(err ? 'blocked' : address)));

test('pageOnLan: LAN, tailnet and private pages are LAN, public and odd ones are not', async () => {
  assert.equal(await pageOnLan('http://192.168.1.5/admin'), true);
  assert.equal(await pageOnLan('http://10.0.0.2:8080/'), true);
  assert.equal(await pageOnLan('https://100.100.1.2/'), true);
  assert.equal(await pageOnLan('http://8.8.8.8/'), false);
  assert.equal(await pageOnLan('about:blank'), false);
  assert.equal(await pageOnLan('not a url'), false);
  assert.equal(await pageOnLan(''), false);
});

test('guardedLookup: private addresses need a LAN page, loopback and link-local never pass', async () => {
  assert.equal(await lookup(false, '192.168.1.1'), 'blocked');
  assert.equal(await lookup(false, '100.64.0.1'), 'blocked');
  assert.equal(await lookup(true, '192.168.1.1'), '192.168.1.1');
  assert.equal(await lookup(true, '100.64.0.1'), '100.64.0.1');
  assert.equal(await lookup(true, '127.0.0.1'), 'blocked');
  assert.equal(await lookup(false, '127.0.0.1'), 'blocked');
  assert.equal(await lookup(true, '169.254.169.254'), 'blocked');
  assert.equal(await lookup(false, '8.8.8.8'), '8.8.8.8');
  // A name that resolves to loopback is caught at connect time, not only by the earlier check.
  assert.equal(await lookup(true, 'localhost'), 'blocked');
});

test('clientIp: behind a trusted proxy the last X-Forwarded-For entry wins', () => {
  const req = (xff) => ({ headers: xff ? { 'x-forwarded-for': xff } : {}, socket: { remoteAddress: '127.0.0.1' } });
  assert.equal(clientIp(req('1.2.3.4, 100.1.1.1'), true), '100.1.1.1');
  assert.equal(clientIp(req('100.1.1.1'), true), '100.1.1.1');
  assert.equal(clientIp(req(), true), '127.0.0.1');
  assert.equal(clientIp(req('1.2.3.4'), false), '127.0.0.1', 'ignored without trustProxy');
});

test('auth: failures of addresses that never return are swept', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-sec-'));
  const auth = new Auth({ dataDir, passwordHash: await hashPassword('pw', { N: 2 ** 10, r: 8, p: 1 }), sessionDays: 1, loginLimit: { max: 3, windowMs: 50 } });
  await auth.login('9.9.9.9', 'wrong');
  assert.equal(auth.failures.size, 1);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(auth.failures.size, 0);
  clearInterval(auth.sweeper);
});

test('uploads: the total cap counts stored and arriving bytes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-sec-'));
  const u = new Uploads({ dataDir: dir, maxBytes: 100, maxTotalBytes: 10 });
  const body = (n) => Object.assign(Readable.from([Buffer.alloc(n, 1)]), { headers: { 'content-length': String(n) } });
  await u.receive(body(6), 'a.bin');
  // Declared size already over: refused before anything is written.
  await assert.rejects(u.receive(body(6), 'b.bin'), NoRoom);
  // Undeclared (chunked) bodies are stopped while they arrive.
  const chunked = Object.assign(Readable.from([Buffer.alloc(3), Buffer.alloc(3)]), { headers: {} });
  await assert.rejects(u.receive(chunked, 'c.bin'), NoRoom);
  assert.equal(u.arriving, 0);
  assert.equal(fs.readdirSync(u.dir).length, 1, 'refused uploads leave nothing on disk');
  // Discarding frees room.
  u.discard([...u.files.keys()][0]);
  await u.receive(body(8), 'd.bin');
  fs.rmSync(dir, { recursive: true, force: true });
});
