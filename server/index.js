import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import zlib from 'node:zlib';
import { WebSocketServer } from 'ws';
import { Auth } from './auth.js';
import { Bookmarks } from './bookmarks.js';
import { Browser } from './browser.js';
import { Cleaner } from './cleaner.js';
import { config } from './config.js';
import { contentDisposition, Downloads } from './downloads.js';
import { ResourceProxy } from './proxy.js';
import { RRWEB_DIST } from './recorder.js';
import { Session } from './session.js';
import { NativeFlash, SOCKS_PORT } from './native.js';
import { NativeSites, NativeTrust } from './native-sites.js';
import { SocketBridge } from './sockets.js';
import { SocksProxy } from './socks.js';
import { clientIp } from './clientip.js';
import { patchRuffle } from '../scripts/patch-ruffle.js';
import { NoRoom, TooLarge, Uploads } from './uploads.js';

// A bind-mounted data directory owned by someone else is the usual first-run mistake: say so
// instead of dying later with a bare EACCES stack trace.
try {
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.accessSync(config.dataDir, fs.constants.W_OK);
} catch (err) {
  console.error(`alight cannot write ${config.dataDir} as uid ${process.getuid?.()} (${err.code}).`);
  console.error('Use a named volume, or give that directory to uid 1001 (podman: add :U to the -v option; docker: chown 1001:1001 on the host).');
  process.exit(1);
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.wasm': 'application/wasm',
  '.ico': 'image/x-icon',
};

// Reachable without logging in: the login page and what it needs to render.
const PUBLIC_PATHS = new Set([
  '/login.html',
  '/login.js',
  '/lib/i18n.js',
  '/app.css',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/api/login',
  '/api/health',
]);

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'SAMEORIGIN',
};

const auth = new Auth(config);
const cleaner = new Cleaner(config);
// Start fetching the block lists now so the first tab does not wait for them.
cleaner.ready();
const bridge = new SocketBridge(config);
// How server-side code running inside the remote Chromium reaches alight (Ruffle files,
// socket bridge): the container-local listener, not the tailnet URL.
const internalBase = `http://127.0.0.1:${config.port}`;
const nativeSites = new NativeSites(config);
const nativeTrust = new NativeTrust({ ...config, initialSites: nativeSites.list() });
// Connection log for debugging native Flash games: create /data/native-log to turn it on,
// delete it to stop.
const nativeLogDir = path.join(config.dataDir, 'native-log');
const native = new NativeFlash({ sites: nativeSites, trust: nativeTrust, dataDir: config.dataDir });
nativeSites.on('changed', () => native.emit('state', native.state()));
nativeTrust.on('changed', () => native.emit('state', native.state()));
const bookmarks = new Bookmarks(config);
const downloads = new Downloads(config);
const uploads = new Uploads(config);
const browser = new Browser({ ...config, cleaner, bridge, internalBase, native, downloads, uploads });
const proxy = new ResourceProxy(browser);
// The native Flash browser's only way out; refused game sockets become allow prompts.
const socks = new SocksProxy(bridge, { port: SOCKS_PORT, logDir: nativeLogDir });
socks.on('request', (req) => native.emit('socket-request', req));
if (native.available) socks.listen().catch((err) => console.error('socks', err.message));
else console.log('native Flash not installed; the fallback is off');

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, status, obj, headers = {}) {
  send(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
}

async function readJson(req, limit = 64 * 1024) {
  if (!String(req.headers['content-type']).startsWith('application/json')) throw new Error('expected JSON');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('body too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

// Third-party browser files served from node_modules, by explicit allowlist.
const VENDOR = {
  // The ES module build: the UMD one sets a global only when the page has no `define` or
  // `module`, which some browsers' extensions provide, leaving mirror mode without rrweb.
  '/vendor/rrweb.mjs': path.join(RRWEB_DIST, 'rrweb.js'),
  '/vendor/rrweb.css': path.join(RRWEB_DIST, 'style.min.css'),
};

const require = createRequire(import.meta.url);
const APP_VERSION = require('../package.json').version;

// Ruffle's self-hosted build. Public and CORS-open: server-side Ruffle loads it into
// remote sites from inside Chromium, which has no alight session cookie.
const RUFFLE_DIR = path.dirname(require.resolve('@ruffle-rs/ruffle'));
patchRuffle(RUFFLE_DIR);
for (const name of fs.readdirSync(RUFFLE_DIR)) {
  if (/\.(js|wasm)$/.test(name)) VENDOR[`/vendor/ruffle/${name}`] = path.join(RUFFLE_DIR, name);
}
// noVNC's ES module sources (login required) for the native Flash viewer. The npm package
// only ships CommonJS, so the image takes core/ and vendor/ from the release tarball.
const NOVNC_DIR = process.env.ALIGHT_NOVNC_DIR ?? '/opt/novnc';
function novncFile(pathname) {
  if (!pathname.startsWith('/vendor/novnc/') || !pathname.endsWith('.js')) return null;
  const file = path.join(NOVNC_DIR, path.normalize(pathname.slice('/vendor/novnc/'.length)));
  return file.startsWith(path.join(NOVNC_DIR, 'core') + path.sep) || file.startsWith(path.join(NOVNC_DIR, 'vendor') + path.sep) ? file : null;
}

const isRuffleFile = (pathname) => pathname.startsWith('/vendor/ruffle/') && Boolean(VENDOR[pathname]);
const COMPRESSIBLE_EXT = new Set(['.html', '.js', '.mjs', '.css', '.json', '.webmanifest', '.svg']);
const STATIC_CACHE_MAX = 512 * 1024;
const staticCache = new Map(); // file -> { etag, type, body, gz }

function sendCachedStatic(req, res, entry, pathname) {
  const headers = { ...SECURITY_HEADERS, ETag: entry.etag, 'Cache-Control': 'no-cache' };
  if (isRuffleFile(pathname)) headers['Access-Control-Allow-Origin'] = '*';
  if (req.headers['if-none-match'] === entry.etag) {
    res.writeHead(304, headers);
    return res.end();
  }
  const useGz = Boolean(entry.gz) && /\bgzip\b/i.test(req.headers['accept-encoding'] ?? '');
  const payload = useGz ? entry.gz : entry.body;
  if (useGz) {
    headers['Content-Encoding'] = 'gzip';
    headers.Vary = 'Accept-Encoding';
  }
  res.writeHead(200, { ...headers, 'Content-Type': entry.type, 'Content-Length': payload.length });
  res.end(req.method === 'HEAD' ? undefined : payload);
}

function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  if (pathname === '/sw.js') {
    const file = path.join(config.publicDir, 'sw.js');
    fs.readFile(file, 'utf8', (err, src) => {
      if (err) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
      const body = Buffer.from(src.replaceAll('__ALIGHT_VERSION__', APP_VERSION), 'utf8');
      const etag = `"sw-${APP_VERSION}-${body.length.toString(16)}"`;
      const headers = { ...SECURITY_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' };
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, { ...headers, 'Content-Type': MIME['.js'], 'Content-Length': body.length });
      res.end(req.method === 'HEAD' ? undefined : body);
    });
    return;
  }
  const vendored = VENDOR[pathname] ?? novncFile(pathname);
  const file = vendored ?? path.join(config.publicDir, path.normalize(pathname));
  if (!vendored && !file.startsWith(config.publicDir + path.sep)) return send(res, 403, 'Forbidden');
  if (process.env.NODE_ENV === 'production') {
    const cached = staticCache.get(file);
    if (cached) return sendCachedStatic(req, res, cached, pathname);
  }
  fs.stat(file, (err, stat) => {
    if (err || !stat.isFile()) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
    const ext = path.extname(vendored ? pathname : file);
    const type = MIME[ext] ?? 'application/octet-stream';
    // Always revalidate (cheap 304s via ETag). A max-age here let a phone mix a fresh app.js
    // with a stale stream.js/mirror.js from the HTTP cache after a deploy, which broke the UI.
    const etag = `"${stat.size.toString(16)}-${Math.round(stat.mtimeMs).toString(16)}"`;
    if (stat.size <= STATIC_CACHE_MAX) {
      fs.readFile(file, (rErr, body) => {
        if (rErr) return send(res, 404, 'Not found', { 'Content-Type': 'text/plain' });
        const gz = COMPRESSIBLE_EXT.has(ext) && body.length >= 1024 ? zlib.gzipSync(body, { level: 6 }) : null;
        const entry = { etag, type, body, gz: gz && gz.length < body.length ? gz : null };
        if (process.env.NODE_ENV === 'production' && staticCache.size < 200) staticCache.set(file, entry);
        sendCachedStatic(req, res, entry, pathname);
      });
      return;
    }
    const headers = { ...SECURITY_HEADERS, ETag: etag, 'Cache-Control': 'no-cache' };
    if (isRuffleFile(pathname)) headers['Access-Control-Allow-Origin'] = '*';
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers);
      return res.end();
    }
    res.writeHead(200, {
      ...headers,
      'Content-Type': type,
      'Content-Length': stat.size,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

async function handleApi(req, res, pathname) {
  if (pathname === '/api/health') return sendJson(res, 200, { ok: true });

  if (pathname === '/api/login' && req.method === 'POST') {
    let body;
    try {
      body = await readJson(req);
    } catch {
      return sendJson(res, 400, { error: 'bad request' });
    }
    const result = await auth.login(clientIp(req, config.trustProxy), body.password);
    if (result.ok) return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.sessionCookie(result.token) });
    const headers = result.retryAfter ? { 'Retry-After': String(result.retryAfter) } : {};
    return sendJson(res, result.retryAfter ? 429 : 401, { error: 'invalid password', retryAfter: result.retryAfter }, headers);
  }

  if (pathname === '/api/logout' && req.method === 'POST') {
    return sendJson(res, 200, { ok: true }, { 'Set-Cookie': auth.clearCookie() });
  }

  if (pathname === '/api/session') return sendJson(res, 200, { ok: true });

  if (pathname.startsWith('/api/download/') && (req.method === 'GET' || req.method === 'HEAD')) {
    const item = downloads.get(pathname.slice('/api/download/'.length));
    if (!item || item.state !== 'done') return sendJson(res, 404, { error: 'not found' });
    const file = downloads.pathOf(item);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return sendJson(res, 404, { error: 'not found' });
    }
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': stat.size,
      'Content-Disposition': contentDisposition(item.name),
      'Cache-Control': 'no-store',
    });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file).pipe(res);
  }

  // One file per request, raw body; ?name= is the file name the page will see.
  if (pathname === '/api/upload' && req.method === 'POST') {
    const name = new URL(req.url, 'http://x').searchParams.get('name') ?? '';
    try {
      return sendJson(res, 200, await uploads.receive(req, name));
    } catch (err) {
      if (err instanceof TooLarge) {
        res.setHeader('Connection', 'close');
        return sendJson(res, 413, { error: '檔案超過 100 MB 上限' });
      }
      if (err instanceof NoRoom) {
        res.setHeader('Connection', 'close');
        return sendJson(res, 507, { error: '暫存的上傳檔案已達 1 GB，請稍後再試' });
      }
      throw err;
    }
  }

  return sendJson(res, 404, { error: 'not found' });
}

const server = http.createServer(async (req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    return send(res, 400, 'Bad request');
  }

  if (!PUBLIC_PATHS.has(pathname) && !isRuffleFile(pathname) && !auth.isAuthenticated(req)) {
    if (pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'unauthorized' });
    return send(res, 302, '', { Location: '/login.html' });
  }

  try {
    if (pathname.startsWith('/api/')) return await handleApi(req, res, pathname);
    // Path form for Ruffle's URL rewrite rules: /proxy/raw/<absolute url, query included>.
    // Relative URLs inside a SWF then resolve to the proxy as well.
    // POST too: SWFs submit forms (SameSite=Strict keeps other sites out).
    if (pathname.startsWith('/proxy/raw/') && ['GET', 'HEAD', 'POST'].includes(req.method)) {
      return await proxy.handle(req, res, new URLSearchParams({ u: req.url.slice('/proxy/raw/'.length), raw: '1' }));
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, 'Method not allowed');
    if (pathname === '/proxy') return await proxy.handle(req, res, new URL(req.url, 'http://x').searchParams);
    serveStatic(req, res, pathname);
  } catch (err) {
    console.error(err);
    if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
  }
});

const wss = new WebSocketServer({
  noServer: true,
  maxPayload: 8 * 1024 * 1024,
  // Mirror snapshots are large, very repetitive JSON. Small messages (input, acks) are
  // not worth compressing; JPEG frames opt out per message in Session.sendFrame.
  perMessageDeflate: { threshold: 1024, zlibDeflateOptions: { level: 6 } },
});

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, 'http://x');
  const cookieAuthed = sameOrigin(req) && auth.isAuthenticated(req);
  if (bridge.matches(pathname)) return bridge.handleUpgrade(req, socket, head, cookieAuthed);
  if (native.matches(pathname)) return native.handleUpgrade(req, socket, head, cookieAuthed);
  if (pathname !== '/ws' || !cookieAuthed) {
    socket.end('HTTP/1.1 401 Unauthorized\r\n\r\n');
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => new Session(ws, browser, bridge, native, { bookmarks, downloads, uploads }));
});

server.listen(config.port, config.host, () => {
  console.log(`alight listening on http://${config.host}:${config.port}`);
  // Shown on every start, so the current password is always in the container's log.
  if (auth.plainPassword) {
    const how = auth.passwordSource === 'generated' ? 'generated for this run; set ALIGHT_PASSWORD to choose your own' : 'from ALIGHT_PASSWORD';
    console.log(`alight login password: ${auth.plainPassword} (${how})`);
  } else {
    console.log('alight login password: set by ALIGHT_PASSWORD_HASH (cannot be shown)');
  }
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    console.log(`received ${sig}, shutting down`);
    wss.clients.forEach((ws) => ws.close(1001, 'server shutting down'));
    // Closing Chromium cleanly flushes cookies and the profile to the data volume; the
    // native session saves a remembered site's data.
    socks.close();
    Promise.race([Promise.all([browser.shutdown(), native.stop()]), new Promise((r) => setTimeout(r, 7000))])
      .finally(() => server.close(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  });
}
