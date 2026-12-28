// TCP sockets for Flash (Ruffle's socketProxy): a WebSocket at /socket/<host>/<port> is
// bridged to a raw TCP connection. Reachable: host:port pairs the user has allowed (the
// list lives in /data/socket-allow.json and is shared by all devices), or, with the
// auto-allow setting (/data/socket-policy.json, on by default), any pair, which is then
// added to the list as it is asked for. netpolicy.js has the limits neither can lift.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { WebSocketServer } from 'ws';
import { BLOCKED_PORTS, resolvePublic } from './netpolicy.js';

const PATH_RE = /^\/socket\/([^/]+)\/(\d{1,5})$/;
const HOST_RE = /^[a-z0-9.-]+$|^\[[0-9a-f:]+\]$/i;

export class SocketBridge extends EventEmitter {
  constructor({ dataDir }) {
    super();
    this.file = path.join(dataDir, 'socket-allow.json');
    // Server-side Ruffle (stream mode) runs on remote sites without alight's cookie, so it
    // authenticates with this per-process token instead.
    this.token = crypto.randomBytes(16).toString('hex');
    this.wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
    try {
      this.allowed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.allowed = [];
    }
    this.policyFile = path.join(dataDir, 'socket-policy.json');
    this.auto = true;
    try {
      this.auto = JSON.parse(fs.readFileSync(this.policyFile, 'utf8')).auto !== false;
    } catch {
      // first run
    }
  }

  setAuto(on) {
    this.auto = Boolean(on);
    fs.writeFileSync(this.policyFile, JSON.stringify({ auto: this.auto }));
    this.emit('policy', this.auto);
  }

  // May Flash connect to host:port right now?
  permits(host, port) {
    if (BLOCKED_PORTS.has(port)) return false;
    return this.auto || this.isAllowed(host, port);
  }

  // Something asked for host:port. With auto-allow it is added to the list (Ruffle needs
  // every pair in its socketProxy config) and true is returned; otherwise the user decides.
  request(host, port) {
    if (!this.auto || BLOCKED_PORTS.has(port)) return false;
    try {
      this.allow(host, port);
      return true;
    } catch {
      return false;
    }
  }

  list() {
    return this.allowed.map(({ host, port }) => ({ host, port }));
  }

  isAllowed(host, port) {
    return this.allowed.some((a) => a.host === host && a.port === port);
  }

  allow(host, port) {
    host = String(host).toLowerCase();
    port = Number(port);
    if (!HOST_RE.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('bad host or port');
    // The bridge runs inside alight's container; never let it reach alight itself.
    if (/^(localhost|127\.|0\.|\[::1?\])/.test(host)) throw new Error('loopback is not allowed');
    if (BLOCKED_PORTS.has(port)) throw new Error('mail ports are not allowed');
    if (this.isAllowed(host, port)) return;
    this.allowed.push({ host, port, added: new Date().toISOString() });
    fs.writeFileSync(this.file, JSON.stringify(this.allowed, null, 2));
    this.emit('changed', this.list());
  }

  // Ruffle's socketProxy entries for a given WebSocket origin (e.g. "wss://alight" or
  // "ws://127.0.0.1:8848" for server-side Ruffle, which also needs the token).
  ruffleConfig(wsBase, withToken = false) {
    const q = withToken ? `?t=${this.token}` : '';
    return this.list().map(({ host, port }) => ({ host, port, proxyUrl: `${wsBase}/socket/${encodeURIComponent(host)}/${port}${q}` }));
  }

  matches(pathname) {
    return PATH_RE.test(pathname);
  }

  // `authed`: the request carried a valid session cookie.
  handleUpgrade(req, socket, head, authed) {
    const url = new URL(req.url, 'http://x');
    const m = url.pathname.match(PATH_RE);
    const given = url.searchParams.get('t') ?? '';
    const tokenOk = given.length === this.token.length
      && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(this.token));
    const host = m && decodeURIComponent(m[1]).toLowerCase();
    const port = m && Number(m[2]);
    if (!m || !(authed || tokenOk) || !this.permits(host, port)) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => this.bridge(ws, host.replace(/^\[|\]$/g, ''), port));
  }

  bridge(ws, host, port) {
    const pending = [];
    let open = false;
    let tcp = null;
    ws.on('message', (data) => {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      if (open) tcp.write(buf);
      else pending.push(buf);
    });
    ws.on('close', () => tcp?.destroy());
    resolvePublic(host).then((address) => {
      if (!address) return ws.close(1008, 'address not allowed');
      if (ws.readyState !== ws.OPEN) return;
      tcp = this.connectTcp(ws, address, port, pending, () => (open = true));
    });
  }

  connectTcp(ws, host, port, pending, opened) {
    const tcp = net.connect({ host, port, timeout: 30000 });
    tcp.on('connect', () => {
      opened();
      tcp.setTimeout(0);
      for (const chunk of pending) tcp.write(chunk);
      pending.length = 0;
    });
    tcp.on('data', (data) => ws.readyState === ws.OPEN && ws.send(data, { binary: true }));
    tcp.on('timeout', () => tcp.destroy());
    tcp.on('error', () => ws.close(1011, 'tcp error'));
    tcp.on('close', () => ws.readyState === ws.OPEN && ws.close(1000));
    return tcp;
  }
}
