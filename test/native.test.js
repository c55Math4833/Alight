import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { findStorageDialog, NativeFlash } from '../server/native.js';
import { NativeTrust } from '../server/native-sites.js';

// A 32 bpp XWD dump of a blank screen with Flash's storage dialog drawn at (x0, y0).
function dump(width, height, dialogAt) {
  const headerSize = 107;
  const bpl = width * 4;
  const buf = Buffer.alloc(headerSize + 256 * 12 + bpl * height, 0x40);
  buf.writeUInt32BE(headerSize, 0);
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf.writeUInt32BE(32, 44);
  buf.writeUInt32BE(bpl, 48);
  buf.writeUInt32BE(256, 76);
  const base = headerSize + 256 * 12;
  const paint = (x, y, v) => buf.fill(v, base + y * bpl + x * 4, base + y * bpl + x * 4 + 3);
  if (dialogAt) {
    // Light panel with a white content area, like the real dialog.
    for (let y = 0; y < 135; y++) for (let x = 0; x < 212; x++) paint(dialogAt.x + x, dialogAt.y + y, 238);
    for (let y = 20; y < 105; y++) for (let x = 8; x < 200; x++) paint(dialogAt.x + x, dialogAt.y + y, 255);
  }
  return buf;
}

test('findStorageDialog finds the dialog wherever it is drawn', () => {
  // The match tolerates a few pixels of slack; the Allow click lands inside the button anyway.
  const at = findStorageDialog(dump(600, 400, { x: 150, y: 90 }));
  assert.ok(at && Math.abs(at.x - 150) <= 8 && Math.abs(at.y - 90) <= 8, JSON.stringify(at));
});

test('findStorageDialog ignores a screen without the dialog', () => {
  assert.equal(findStorageDialog(dump(600, 400, null)), null);
  assert.equal(findStorageDialog(Buffer.alloc(10)), null);
});

test('native: start and stop run one at a time, and a failure does not block the next', async () => {
  const native = new NativeFlash();
  const order = [];
  const step = (name, ms, fail) => native.serial(async () => {
    order.push(`${name} begin`);
    await new Promise((r) => setTimeout(r, ms));
    order.push(`${name} end`);
    if (fail) throw new Error(name);
  });
  const results = await Promise.allSettled([step('a', 40, true), step('b', 5), step('c', 1)]);
  assert.deepEqual(order, ['a begin', 'a end', 'b begin', 'b end', 'c begin', 'c end']);
  assert.deepEqual(results.map((r) => r.status), ['rejected', 'fulfilled', 'fulfilled']);
});

test('native: opening a page that is already running with reuse keeps the session', async () => {
  const native = new NativeFlash();
  Object.defineProperty(native, 'available', { value: true });
  native.session = { url: 'http://example.com/game', width: 1280, height: 800, password: 'x', procs: [] };
  const state = await native.start('http://example.com/game', { reuse: true });
  assert.equal(state.running, true);
  assert.equal(native.session.password, 'x', 'the running session was not replaced');
});

test('native: trust allowlist blocks untrusted URLs and permits trusted domains and subdomains', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-trust-'));
  try {
    const trust = new NativeTrust({ dataDir: dir });
    const native = new NativeFlash({ trust });
    Object.defineProperty(native, 'available', { value: true });

    assert.equal(native.isTrusted('https://evil.example.com/game.swf'), false);
    await assert.rejects(() => native.start('https://evil.example.com/game.swf'), /不在原生 Flash 信任清單中/);

    trust.add('61.com.tw');
    assert.equal(native.isTrusted('https://hua.61.com.tw/'), true);
    assert.equal(native.isTrusted('https://evil-61.com.tw/'), false);

    // Persists across reload and seeds from initialSites only when file does not exist.
    const reloaded = new NativeTrust({ dataDir: dir, initialSites: ['ignored.example'] });
    assert.deepEqual(reloaded.list(), ['61.com.tw']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
