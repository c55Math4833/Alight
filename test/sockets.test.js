import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SocketBridge } from '../server/sockets.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alight-sock-'));

test('allow validates and persists host:port pairs', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  const changes = [];
  bridge.on('changed', (list) => changes.push(list));
  bridge.allow('Game.Example.com', '8080');
  bridge.allow('game.example.com', 8080); // duplicate: no second entry, no second event
  assert.deepEqual(bridge.list(), [{ host: 'game.example.com', port: 8080 }]);
  assert.equal(changes.length, 1);
  assert.ok(bridge.isAllowed('game.example.com', 8080));
  assert.ok(!bridge.isAllowed('game.example.com', 8081));
  // a new process sees the same list
  assert.deepEqual(new SocketBridge({ dataDir: dir }).list(), bridge.list());
  fs.rmSync(dir, { recursive: true });
});

test('allow refuses loopback and malformed targets', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  for (const [host, port] of [['localhost', 80], ['127.0.0.1', 80], ['0.0.0.0', 80], ['[::1]', 80], ['a b', 80], ['x.com', 0], ['x.com', 70000], ['x.com', 'abc']]) {
    assert.throws(() => bridge.allow(host, port), undefined, `${host}:${port}`);
  }
  assert.deepEqual(bridge.list(), []);
  fs.rmSync(dir, { recursive: true });
});

test('ruffleConfig points every allowed pair at the bridge, with the token when asked', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  bridge.allow('a.com', 1234);
  assert.deepEqual(bridge.ruffleConfig('wss://p.example'), [{ host: 'a.com', port: 1234, proxyUrl: 'wss://p.example/socket/a.com/1234' }]);
  assert.equal(bridge.ruffleConfig('ws://127.0.0.1:8848', true)[0].proxyUrl, `ws://127.0.0.1:8848/socket/a.com/1234?t=${bridge.token}`);
  fs.rmSync(dir, { recursive: true });
});

test('upgrades are refused without auth or for pairs that are not allowed', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  bridge.setAuto(false);
  bridge.allow('a.com', 1234);
  const attempt = (url, authed) => {
    let reply = '';
    bridge.handleUpgrade({ url }, { end: (s) => { reply = s; } }, Buffer.alloc(0), authed);
    return reply;
  };
  assert.match(attempt('/socket/a.com/1234', false), /403/, 'no cookie, no token');
  assert.match(attempt('/socket/a.com/1234?t=wrong', false), /403/);
  assert.match(attempt('/socket/b.com/1234', true), /403/, 'not on the list');
  assert.match(attempt('/socket/a.com/1235', true), /403/, 'wrong port');
  assert.ok(bridge.matches('/socket/a.com/1234'));
  assert.ok(!bridge.matches('/socket/a.com/notaport'));
  fs.rmSync(dir, { recursive: true });
});

test('auto-allow is on by default, persists, and announces changes', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  assert.equal(bridge.auto, true);
  const seen = [];
  bridge.on('policy', (on) => seen.push(on));
  bridge.setAuto(false);
  assert.deepEqual(seen, [false]);
  assert.equal(new SocketBridge({ dataDir: dir }).auto, false, 'a new process reads it back');
  bridge.setAuto(true);
  assert.equal(new SocketBridge({ dataDir: dir }).auto, true);
  fs.rmSync(dir, { recursive: true });
});

test('permits: auto allows any pair, off needs the list, mail ports never', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  assert.ok(bridge.permits('anything.example', 9999));
  assert.ok(!bridge.permits('anything.example', 25));
  assert.ok(!bridge.permits('anything.example', 465));
  assert.ok(!bridge.permits('anything.example', 587));
  bridge.setAuto(false);
  assert.ok(!bridge.permits('a.com', 1234));
  bridge.allow('a.com', 1234);
  assert.ok(bridge.permits('a.com', 1234));
  assert.throws(() => bridge.allow('a.com', 25), /mail/);
  bridge.setAuto(true);
  assert.ok(!bridge.permits('a.com', 25), 'still refused with auto on');
  fs.rmSync(dir, { recursive: true });
});

test('request adds the pair with auto on, and leaves the decision to the user otherwise', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  const changes = [];
  bridge.on('changed', (list) => changes.push(list));
  assert.equal(bridge.request('game.example', 8700), true);
  assert.ok(bridge.isAllowed('game.example', 8700));
  assert.equal(changes.length, 1);
  assert.equal(bridge.request('game.example', 25), false, 'mail port');
  assert.equal(bridge.request('127.0.0.1', 80), false, 'loopback never lands on the list');
  assert.ok(!bridge.isAllowed('game.example', 25));
  bridge.setAuto(false);
  assert.equal(bridge.request('other.example', 8700), false);
  assert.ok(!bridge.isAllowed('other.example', 8700));
  fs.rmSync(dir, { recursive: true });
});

test('with auto on, upgrades to unlisted pairs pass the gate but mail ports do not', () => {
  const dir = tmp();
  const bridge = new SocketBridge({ dataDir: dir });
  const attempt = (url) => {
    let reply = null;
    bridge.wss = { handleUpgrade: () => { reply = 'upgraded'; } };
    bridge.handleUpgrade({ url }, { end: (s) => { reply = s; } }, Buffer.alloc(0), true);
    return reply;
  };
  assert.equal(attempt('/socket/b.com/1234'), 'upgraded');
  assert.match(attempt('/socket/b.com/25'), /403/);
  assert.match(attempt('/socket/b.com/587'), /403/);
  fs.rmSync(dir, { recursive: true });
});
