// GET /proxy?u=<url>[&w=<px>][&ds=1][&force=1][&orig=1][&m=1][&tab=<id>]
// GET|POST /proxy/raw/<url>: untouched bytes for Ruffle on the client (SWFs and the data
// files they load), see index.js.
//
// Fetches a resource for the mirrored page so the client only talks to alight:
//   - images can be shrunk to the client's screen width and re-encoded as WebP (w),
//     or, in data-saver mode (ds=1), replaced by a tap-to-load placeholder when large
//     (ds=all: always);
//   - media (m) is streamed with Range support so video seeking works;
//   - CSS has its url()/@import rewritten to go through the proxy as well.
// Requests share the remote browser's cookies (via its APIRequestContext), so images
// behind a login load too.
import dnsCb from 'node:dns';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import sharp from 'sharp';
import { rewriteCss } from '../public/lib/rewrite.js';
import { isPrivateAddress } from './netpolicy.js';

// Bound libvips native cache and worker threads so image proxying stays fast without ballooning RSS.
sharp.cache({ memory: 16, files: 0, items: 32 });
sharp.concurrency(2);

const MAX_BYTES = 30 * 1024 * 1024;
const PLACEHOLDER_BYTES = 30 * 1024;
const WEBP_QUALITY = 60;
const PROXY_CACHE_MAX_BYTES = 6 * 1024 * 1024;
const PROXY_CACHE_MAX_ENTRY = 512 * 1024;
const PROXY_CACHE_TTL_MS = 120 * 1000;

// Only resource types; never HTML or scripts, which must not run on alight's origin.
const ALLOWED_TYPES = [
  /^image\//,
  /^text\/css/,
  /^font\//,
  /^application\/(font-|x-font-|vnd\.ms-fontobject)/,
  /^application\/octet-stream/,
  /^video\//,
  /^audio\//,
  /^application\/(vnd\.apple\.mpegurl|x-mpegurl|dash\+xml)/,
  /^application\/(x-shockwave-flash|vnd\.adobe\.flash\.movie)/,
  /^text\/vtt/,
];

// Raw mode also passes the data formats SWFs load (XML configs, text, JSON, AMF).
const RAW_TYPES = [
  /^text\/(xml|plain)/,
  /^application\/(xml|json|x-amf|x-www-form-urlencoded)/,
  // Games report to analytics endpoints that answer with script text; only Flash reads it.
  /^(text|application)\/(x-)?javascript/,
];

const MAX_POST_BYTES = 1024 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_POST_BYTES) {
        reject(new Error('request too large'));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const RESPONSE_HEADERS = {
  // If anything ever opens a proxied file as a document, it gets no script and no origin.
  'Content-Security-Policy': "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'",
  'X-Content-Type-Options': 'nosniff',
  'Cache-Control': 'private, max-age=3600',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

function isBlockedAddress(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 0 || (a === 169 && b === 254);
  }
  const v6 = ip.toLowerCase();
  return v6 === '::1' || v6 === '::' || v6.startsWith('fe80:') || v6.startsWith('::ffff:127.');
}

// alight itself and link-local metadata endpoints are always off limits. The LAN and tailnet
// are reachable only for a page that is itself on them (a router's settings page); a public
// page's images and CSS cannot make the proxy probe them.
const refused = (ip, lan) => isBlockedAddress(ip) || (!lan && isPrivateAddress(ip));

async function resolve(host) {
  host = host.replace(/^\[|\]$/g, '');
  return net.isIP(host) ? [host] : (await dns.lookup(host, { all: true })).map((a) => a.address);
}

async function checkTarget(url, lan = false) {
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('scheme');
  if ((await resolve(url.hostname)).some((ip) => refused(ip, lan))) throw new Error('blocked address');
}

// Whether a tab's page is on the LAN or tailnet (so its resources may be too).
const lanPages = new Map(); // page origin -> boolean
export async function pageOnLan(pageUrl) {
  let url;
  try {
    url = new URL(pageUrl);
  } catch {
    return false;
  }
  if (!['http:', 'https:'].includes(url.protocol)) return false;
  if (!lanPages.has(url.origin)) {
    if (lanPages.size > 200) lanPages.clear();
    const lan = await resolve(url.hostname).then((ips) => ips.some(isPrivateAddress), () => false);
    lanPages.set(url.origin, lan);
  }
  return lanPages.get(url.origin);
}

// dns.lookup for http.request that checks the address actually connected to, so a name
// cannot pass checkTarget and then re-resolve somewhere else (DNS rebinding).
export function guardedLookup(lan) {
  return (host, opts, cb) =>
    dnsCb.lookup(host, opts, (err, address, family) => {
      if (err) return cb(err);
      const ips = Array.isArray(address) ? address.map((a) => a.address) : [address];
      if (ips.some((ip) => refused(ip, lan))) return cb(new Error('blocked address'));
      cb(null, address, family);
    });
}

const MAX_REDIRECTS = 5;

// Follows redirects by hand so every hop is checked: a public URL must not be able to
// bounce the proxy to alight itself or a metadata endpoint.
// Playwright's request API cannot pin the checked address, so a rebinding name could still
// reach loopback here; the remote Chromium can reach it anyway (server-side Ruffle lives there).
async function fetchChecked(target, lan, doFetch) {
  let url = target;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await checkTarget(url, lan);
    const res = await doFetch(url);
    const location = res.headers().location;
    if (!(res.status() >= 300 && res.status() < 400 && location)) return res;
    await res.dispose();
    url = new URL(location, url);
  }
  throw new Error('too many redirects');
}

function placeholderSvg(width, height, bytes) {
  const w = Math.max(24, Math.round(width || 300));
  const h = Math.max(24, Math.round(height || 200));
  const kb = Math.max(1, Math.round(bytes / 1024));
  const font = Math.max(10, Math.min(16, Math.round(Math.min(w, h) / 6)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
    + '<rect width="100%" height="100%" fill="#e5e7eb"/>'
    + `<text x="50%" y="50%" fill="#4b5563" font-family="sans-serif" font-size="${font}" text-anchor="middle" dominant-baseline="middle">`
    + `點一下載入圖片 · ${kb} KB</text></svg>`;
}

export class ResourceProxy {
  constructor(browser) {
    this.browser = browser;
    this.cache = new Map(); // req.url -> { body, type, status, exp }
    this.cacheBytes = 0;
  }

  #cacheGet(key) {
    const entry = this.cache.get(key);
    if (!entry) return null;
    if (Date.now() > entry.exp) {
      this.cache.delete(key);
      this.cacheBytes -= entry.body.length;
      return null;
    }
    // Refresh LRU order.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  #cacheSet(key, entry) {
    if (entry.body.length > PROXY_CACHE_MAX_ENTRY) return;
    const prev = this.cache.get(key);
    if (prev) {
      this.cacheBytes -= prev.body.length;
      this.cache.delete(key);
    }
    while (this.cacheBytes + entry.body.length > PROXY_CACHE_MAX_BYTES && this.cache.size) {
      const oldestKey = this.cache.keys().next().value;
      const oldest = this.cache.get(oldestKey);
      this.cache.delete(oldestKey);
      this.cacheBytes -= oldest.body.length;
    }
    this.cache.set(key, entry);
    this.cacheBytes += entry.body.length;
  }

  async handle(req, res, query) {
    let target;
    const tab = this.browser.get(Number(query.get('tab')));
    const lan = tab ? await pageOnLan(tab.page.url()) : false;
    try {
      target = new URL(query.get('u') ?? '');
      await checkTarget(target, lan);
    } catch {
      res.writeHead(400, RESPONSE_HEADERS);
      return res.end('bad url');
    }
    try {
      if (query.get('m') === '1') return await this.stream(req, res, target, lan);
      return await this.buffered(req, res, target, query, tab, lan);
    } catch (err) {
      if (!res.headersSent) res.writeHead(502, { ...RESPONSE_HEADERS, 'Content-Type': 'text/plain' });
      res.end(String(err.message).slice(0, 200));
    }
  }

  // Images, CSS, fonts: fetched whole with the browser's cookies, then transformed.
  async buffered(req, res, target, query, tab, lan) {
    const raw = query.get('raw') === '1';
    const post = raw && req.method === 'POST';
    const cacheKey = !raw && !post ? req.url : null;
    if (cacheKey) {
      const hit = this.#cacheGet(cacheKey);
      if (hit) {
        res.writeHead(hit.status, {
          ...RESPONSE_HEADERS,
          'Content-Type': hit.type,
          'Content-Length': hit.body.length,
        });
        return res.end(req.method === 'HEAD' ? undefined : hit.body);
      }
    }
    const ctx = await this.browser.context();
    const referer = tab?.page.url();
    // Flash posts forms (URLLoader / sendAndLoad); only raw mode forwards a body.
    const data = post ? await readBody(req) : undefined;
    const upstream = await fetchChecked(target, lan, async (url) => {
      return ctx.request.fetch(url.href, {
        method: post ? 'POST' : 'GET',
        headers: {
          Accept: req.headers.accept ?? '*/*',
          ...(referer?.startsWith('http') ? { Referer: referer } : {}),
          ...(post && req.headers['content-type'] ? { 'Content-Type': req.headers['content-type'] } : {}),
        },
        data,
        maxRedirects: 0,
        timeout: 20000,
        failOnStatusCode: false,
      });
    });
    const type = (upstream.headers()['content-type'] ?? 'application/octet-stream').toLowerCase();
    if (!ALLOWED_TYPES.some((re) => re.test(type)) && !(raw && RAW_TYPES.some((re) => re.test(type)))) {
      await upstream.dispose();
      res.writeHead(415, RESPONSE_HEADERS);
      return res.end('unsupported type');
    }
    const declared = Number(upstream.headers()['content-length']);
    if (declared > MAX_BYTES) {
      await upstream.dispose();
      res.writeHead(413, RESPONSE_HEADERS);
      return res.end('too large');
    }
    let body = await upstream.body();
    if (body.length > MAX_BYTES) {
      res.writeHead(413, RESPONSE_HEADERS);
      return res.end('too large');
    }
    let outType = type;

    if (raw) {
      // Passed through as is.
    } else if (type.startsWith('text/css')) {
      body = Buffer.from(rewriteCss(body.toString('utf8'), {
        tab: tab?.id,
        width: Number(query.get('w')) || 0,
        dataSaver: query.get('ds') === '1',
        blockAll: query.get('ds') === 'all',
      }, upstream.url()));
    } else if (type.startsWith('image/') && !type.includes('svg') && query.get('orig') !== '1') {
      const meta = await sharp(body, { animated: true, limitInputPixels: 80e6 }).metadata().catch(() => null);
      if (meta) {
        const height = meta.pageHeight ?? meta.height;
        const ds = query.get('ds');
        const blocked = ds === 'all' || (ds === '1' && body.length > PLACEHOLDER_BYTES);
        if (blocked && query.get('force') !== '1') {
          // Tell the viewing client this URL is a placeholder, so a tap loads the real image.
          tab?.emit('placeholder', req.url);
          res.writeHead(200, { ...RESPONSE_HEADERS, 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' });
          return res.end(placeholderSvg(meta.width, height, body.length));
        }
        const maxWidth = Number(query.get('w')) || 0;
        const shrink = maxWidth > 0 && meta.width > maxWidth;
        // Re-encoding small images rarely pays off; effort 1 is ~2x faster than 3.
        if (shrink || body.length > 8 * 1024) {
          const webp = await sharp(body, { animated: true, limitInputPixels: 80e6 })
            .resize(shrink ? { width: maxWidth, withoutEnlargement: true } : undefined)
            .webp({ quality: WEBP_QUALITY, effort: 1 })
            .toBuffer()
            .catch(() => null);
          if (webp && webp.length < body.length) {
            body = webp;
            outType = 'image/webp';
          }
        }
      }
    }

    const status = upstream.status();
    if (cacheKey && status === 200) {
      this.#cacheSet(cacheKey, { body, type: outType, status, exp: Date.now() + PROXY_CACHE_TTL_MS });
    }
    res.writeHead(status, {
      ...RESPONSE_HEADERS,
      'Content-Type': outType,
      'Content-Length': body.length,
    });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  // Video/audio: streamed, forwarding Range so seeking works. No browser cookies here.
  async stream(req, res, target, lan) {
    const headers = { 'User-Agent': 'Mozilla/5.0' };
    if (req.headers.range) headers.Range = req.headers.range;
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    let url = target;
    let upstream;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await checkTarget(url, lan);
      upstream = await get(url, { headers, signal: controller.signal, lookup: guardedLookup(lan) });
      const location = upstream.headers.location;
      if (!(upstream.statusCode >= 300 && upstream.statusCode < 400 && location)) break;
      upstream.resume();
      url = new URL(location, url);
      if (hop === MAX_REDIRECTS) throw new Error('too many redirects');
    }
    const type = (upstream.headers['content-type'] ?? 'application/octet-stream').toLowerCase();
    if (!ALLOWED_TYPES.some((re) => re.test(type))) {
      upstream.destroy();
      res.writeHead(415, RESPONSE_HEADERS);
      return res.end('unsupported type');
    }
    const out = { ...RESPONSE_HEADERS, 'Content-Type': type, 'Accept-Ranges': 'bytes' };
    for (const h of ['content-length', 'content-range']) {
      const v = upstream.headers[h];
      if (v) out[h] = v;
    }
    res.writeHead(upstream.statusCode, out);
    if (req.method === 'HEAD') {
      upstream.destroy();
      return res.end();
    }
    upstream.on('error', () => res.destroy()).pipe(res);
  }
}

// A GET with Node's http/https (unlike fetch, it takes a custom lookup); resolves with the
// response once its headers arrive.
function get(url, options) {
  const mod = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => mod.get(url, options, resolve).on('error', reject));
}
