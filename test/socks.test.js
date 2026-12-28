import assert from 'node:assert/strict';
import net from 'node:net';
import test from 'node:test';
import { parseRequest, SocksProxy } from '../server/socks.js';

const bridge = (pairs = [], auto = false) => ({
  auto,
  isAllowed: (host, port) => pairs.some((p) => p.host === host && p.port === port),
  list: () => pairs,
});

test('parseRequest reads IPv4, domain and IPv6 targets, and waits for partial data', () => {
  const v4 = Buffer.from([5, 1, 0, 1, 10, 0, 0, 7, 0x1f, 0x90]);
  assert.deepEqual(parseRequest(v4), { cmd: 1, host: '10.0.0.7', port: 8080, length: 10 });
  const name = Buffer.from('game.example.com');
  const dom = Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0x22, 0xc3])]);
  assert.deepEqual(parseRequest(dom), { cmd: 1, host: 'game.example.com', port: 8899, length: dom.length });
  const v6 = Buffer.concat([Buffer.from([5, 1, 0, 4]), Buffer.alloc(15), Buffer.from([1, 0, 80])]);
  assert.equal(parseRequest(v6).host, '0:0:0:0:0:0:0:1');
  assert.equal(parseRequest(v4.subarray(0, 8)), null, 'incomplete');
  assert.equal(parseRequest(Buffer.from([5, 1, 0, 9, 1, 2, 3, 4, 5])).cmd, -1, 'unknown address type');
});

test('permitted: web ports anywhere, other ports only on the allowlist, 843 for allowed hosts', () => {
  const socks = new SocksProxy(bridge([{ host: '210.68.8.20', port: 8899 }]));
  assert.ok(socks.permitted('example.com', 80));
  assert.ok(socks.permitted('Example.com', 443));
  assert.ok(socks.permitted('210.68.8.20', 8899));
  assert.ok(!socks.permitted('210.68.8.20', 8700), 'other port of an allowed host');
  assert.ok(!socks.permitted('10.0.0.1', 8899), 'same port, other host');
  assert.ok(socks.permitted('210.68.8.20', 843), 'policy file of an allowed host');
  assert.ok(!socks.permitted('10.0.0.1', 843), 'policy file of an unknown host');
  assert.ok(!socks.permitted('example.com', 22));
});

// One SOCKS5 CONNECT through a real proxy instance; resolves to the reply code.
async function connectVia(socks, host, port) {
  const { port: proxyPort } = socks.server.address();
  return new Promise((resolve) => {
    const s = net.connect(proxyPort, '127.0.0.1');
    let greeted = false;
    s.on('connect', () => s.write(Buffer.from([5, 1, 0])));
    s.on('data', (d) => {
      if (!greeted) {
        greeted = true;
        const h = Buffer.from(host);
        s.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([port >> 8, port & 255])]));
      } else {
        resolve(d[1]);
        s.destroy();
      }
    });
    s.on('error', () => resolve(-1));
  });
}

test('loopback, link-local and refused pairs are denied, and refused pairs are reported', async () => {
  const socks = new SocksProxy(bridge(), { port: 0 });
  await socks.listen();
  const requests = [];
  socks.on('request', (r) => requests.push(r));
  try {
    assert.equal(await connectVia(socks, '127.0.0.1', 80), 2, 'loopback on a web port');
    assert.equal(await connectVia(socks, 'localhost', 443), 2);
    assert.equal(await connectVia(socks, '169.254.169.254', 80), 2, 'link-local');
    assert.equal(requests.length, 0, 'web ports are never offered to the user');
    assert.equal(await connectVia(socks, 'game.example.com', 9000), 2, 'not on the allowlist');
    assert.deepEqual(requests, [{ host: 'game.example.com', port: 9000 }]);
  } finally {
    socks.close();
  }
});

test('permitted with auto: any pair, but never mail ports', () => {
  const socks = new SocksProxy(bridge([], true));
  assert.ok(socks.permitted('game.example.com', 8707));
  assert.ok(!socks.permitted('game.example.com', 25));
  assert.ok(!socks.permitted('game.example.com', 587));
  assert.ok(!new SocksProxy(bridge([], true)).permitted('example.com', 465));
});

test('with auto, private addresses and mail ports are still refused and nothing is offered', async () => {
  const socks = new SocksProxy(bridge([], true), { port: 0 });
  await socks.listen();
  const requests = [];
  socks.on('request', (r) => requests.push(r));
  try {
    assert.equal(await connectVia(socks, '10.0.0.1', 9000), 2, 'private LAN');
    assert.equal(await connectVia(socks, '100.100.1.2', 9000), 2, 'Tailscale');
    assert.equal(await connectVia(socks, '127.0.0.1', 9000), 2, 'loopback');
    assert.equal(await connectVia(socks, 'localhost', 5901), 2, 'x11vnc');
    assert.equal(await connectVia(socks, '8.8.8.8', 25), 2, 'mail port');
    assert.deepEqual(requests, [], 'nothing to ask the user about');
  } finally {
    socks.close();
  }
});
