// SOCKS5 proxy for the native Flash browser. Firefox runs under proxychains with this as
// its only proxy, so every TCP connection it or the Flash plugin makes comes through here:
//   - web ports (80, 443) go to any public address;
//   - anything else (game sockets) anywhere with the auto-allow setting, else only to
//     host:port pairs on the shared socket allowlist, plus the Flash policy port 843 of an
//     allowed host. Refused pairs are reported so the user can allow them;
//   - never a non-public address or a mail port (netpolicy.js).
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { BLOCKED_PORTS, resolvePublic } from './netpolicy.js';

const WEB_PORTS = new Set([80, 443]);
const POLICY_PORT = 843;

export class SocksProxy extends EventEmitter {
  // logDir: while that directory exists, every connection is logged to socks.log in it
  // (create it to debug a game, delete it to stop).
  constructor(bridge, { host = '127.0.0.1', port = 1081, logDir = null } = {}) {
    super();
    this.bridge = bridge;
    this.logDir = logDir;
    this.host = host;
    this.port = port;
    this.server = net.createServer((client) => this.accept(client));
    this.server.on('error', (err) => console.error('socks', err.message));
  }

  listen() {
    return new Promise((resolve) => this.server.listen(this.port, this.host, resolve));
  }

  close() {
    this.server.close();
  }

  permitted(host, port) {
    if (BLOCKED_PORTS.has(port)) return false;
    if (WEB_PORTS.has(port)) return true;
    host = host.toLowerCase();
    if (this.bridge.auto || this.bridge.isAllowed(host, port)) return true;
    return port === POLICY_PORT && this.bridge.list().some((a) => a.host === host);
  }

  accept(client) {
    client.setTimeout(30000, () => client.destroy());
    client.on('error', () => client.destroy());
    let buf = Buffer.alloc(0);
    let stage = 'greeting';
    const onData = async (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greeting') {
        if (buf.length < 2 || buf.length < 2 + buf[1]) return;
        if (buf[0] !== 5) return client.destroy();
        const methods = buf.subarray(2, 2 + buf[1]);
        buf = buf.subarray(2 + methods.length);
        if (!methods.includes(0)) {
          client.end(Buffer.from([5, 0xff]));
          return;
        }
        client.write(Buffer.from([5, 0]));
        stage = 'request';
      }
      if (stage !== 'request') return;
      const req = parseRequest(buf);
      if (!req) return;
      stage = 'connecting';
      client.off('data', onData);
      const rest = buf.subarray(req.length);
      if (req.cmd !== 1) return reply(client, 7);
      await this.connect(client, req.host, req.port, rest);
    };
    client.on('data', onData);
  }

  log(line) {
    if (!this.logDir || !fs.existsSync(this.logDir)) return;
    fs.appendFile(path.join(this.logDir, 'socks.log'), `${new Date().toISOString()} ${line}
`, () => {});
  }

  async connect(client, host, port, rest) {
    const started = Date.now();
    const log = (what) => this.log(`${host}:${port} ${what} +${Date.now() - started}ms`);
    log('request');
    if (!this.permitted(host, port)) {
      log('refused by policy');
      if (!BLOCKED_PORTS.has(port)) this.emit('request', { host: host.toLowerCase(), port });
      return reply(client, 2);
    }
    const address = await resolvePublic(host);
    if (!address) {
      log('refused: no public address');
      return reply(client, 2);
    }
    const upstream = net.connect({ host: address, port });
    let connected = false;
    upstream.setTimeout(15000, () => upstream.destroy());
    upstream.once('connect', () => {
      connected = true;
      log(`connected ${address}`);
      upstream.setTimeout(0);
      client.setTimeout(0);
      reply(client, 0);
      if (rest.length) upstream.write(rest);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    upstream.on('error', (err) => {
      log(`error ${err.code ?? err.message}`);
      if (!connected) reply(client, 5);
    });
    // Once connected, the server going away (even with a reset, which CDNs often send after
    // a complete response) must not drop what is still queued for the client: end() flushes
    // it first. destroy() here used to cut off the tail of downloads, so a game's 2 MB core
    // file sometimes arrived short. A timeout closes without an error; the client still
    // needs its answer.
    upstream.on('close', () => {
      log(connected ? `closed in=${upstream.bytesRead} out=${upstream.bytesWritten}` : 'failed (timeout)');
      if (connected) client.end();
      else reply(client, 4);
    });
    client.on('close', () => upstream.destroy());
  }
}

// CONNECT request: VER CMD RSV ATYP DST.ADDR DST.PORT. Returns null until complete.
function parseRequest(buf) {
  if (buf.length < 5) return null;
  const atyp = buf[3];
  let host;
  let end;
  if (atyp === 1) {
    end = 4 + 4;
    if (buf.length < end + 2) return null;
    host = [...buf.subarray(4, 8)].join('.');
  } else if (atyp === 3) {
    end = 5 + buf[4];
    if (buf.length < end + 2) return null;
    host = buf.subarray(5, end).toString('latin1');
  } else if (atyp === 4) {
    end = 4 + 16;
    if (buf.length < end + 2) return null;
    const parts = [];
    for (let i = 4; i < 20; i += 2) parts.push(buf.readUInt16BE(i).toString(16));
    host = parts.join(':');
  } else {
    return { cmd: -1, length: buf.length };
  }
  return { cmd: buf[1], host, port: buf.readUInt16BE(end), length: end + 2 };
}

function reply(client, code) {
  if (!client.writable) return;
  const msg = Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
  if (code === 0) client.write(msg);
  else client.end(msg);
}

export { parseRequest };
