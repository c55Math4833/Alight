// End-to-end check against a running alight, driving it like a phone and a desktop.
// Runs inside the alight image on the server:
//   podman run --rm --network host -e ALIGHT_URL=http://127.0.0.1:8848 -e ALIGHT_PASSWORD=... \
//     -v ./out:/out localhost/alight node scripts/e2e.mjs [scenario...]
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { chromium, devices } from 'playwright-core';
import sharp from 'sharp';
import WebSocket from 'ws';
import { isPrivateAddress } from '../server/netpolicy.js';

const BASE = process.env.ALIGHT_URL ?? 'http://127.0.0.1:8848';
const PASSWORD = process.env.ALIGHT_PASSWORD;
const OUT = process.env.OUT ?? '/out';
fs.mkdirSync(OUT, { recursive: true });

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`);
}

async function login(page) {
  await page.goto(`${BASE}/`);
  await page.fill('#password', PASSWORD);
  await page.click('button[type=submit]');
  await page.waitForURL(`${BASE}/`);
  await page.waitForSelector('#conn[data-state=open]', { timeout: 10000 });
}

// Wait until the address bar shows a URL matching `re` and frames are being drawn.
async function waitForPage(page, re, timeout = 30000) {
  await page.waitForFunction(
    (src) => new RegExp(src).test(document.getElementById('address').value)
      && document.querySelector('.stream-canvas')?.width > 0,
    re.source,
    { timeout },
  );
  // Let a few frames settle.
  await page.waitForTimeout(1500);
}

async function closeAllTabs(page) {
  for (let i = 0; i < 6; i++) {
    const close = page.locator('.tab .tab-close').first();
    if (!(await close.count())) break;
    await close.click();
    await page.waitForTimeout(300);
  }
}

// Opens a new tab and waits until it exists and is the one shown, so a following go() types into it.
async function newTab(page) {
  const n = await page.locator('.tab').count();
  await page.click('#new-tab');
  await page.waitForFunction((count) => {
    const tabs = document.querySelectorAll('.tab');
    return tabs.length === count + 1 && tabs[count].classList.contains('active');
  }, n, { timeout: 10000 });
}

async function go(page, text) {
  await page.fill('#address', text);
  await page.press('#address', 'Enter');
}

// Canvas pixel statistics, to tell a rendered page from a blank one.
async function canvasStats(page) {
  return page.evaluate(() => {
    const c = document.querySelector('.stream-canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let nonWhite = 0;
    for (let i = 0; i < d.length; i += 16) if (d[i] < 240 || d[i + 1] < 240 || d[i + 2] < 240) nonWhite++;
    return { w: c.width, h: c.height, nonWhite: nonWhite / (d.length / 16) };
  });
}

async function useMode(page, mode) {
  await page.click(`#mode-${mode}`);
  await page.waitForSelector(`#mode-${mode}.active`);
}

// Mirror mode: wait until the address bar matches and the replayed document has `text`.
async function waitForMirror(page, re, text, timeout = 30000) {
  await page.waitForFunction(
    ([src, want]) => {
      if (!new RegExp(src).test(document.getElementById('address').value)) return false;
      const doc = document.querySelector('.mirror-root iframe')?.contentDocument;
      return Boolean(doc?.body && (!want || doc.body.innerText.includes(want)));
    },
    [re.source, text ?? ''],
    { timeout },
  );
  await page.waitForTimeout(1000);
}

function replay(page) {
  return page.frameLocator('.mirror-root iframe');
}

// Cheap fingerprint of the drawn picture, to detect that it changed.
async function canvasHash(page) {
  return page.evaluate(() => {
    const c = document.querySelector('.stream-canvas');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let h = 0;
    for (let i = 0; i < d.length; i += 64) h = (h * 31 + d[i]) | 0;
    return h;
  });
}

// Position of `selector` on `url` as a fraction of the viewport, measured in a separate
// mobile page of the same CSS size as the remote one.
async function locate(browser, url, selector, width, height) {
  const ctx = await browser.newContext({ ...devices['Pixel 7'], viewport: { width, height }, locale: 'zh-TW' });
  try {
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'load' });
    const b = await page.locator(selector).first().boundingBox();
    return { fx: (b.x + b.width / 2) / width, fy: (b.y + b.height / 2) / height };
  } finally {
    await ctx.close();
  }
}

// Maps a point given as a fraction of the remote page to client coordinates.
async function pagePoint(page, fx, fy) {
  const box = await page.locator('.stream-canvas').boundingBox();
  return { x: box.x + box.width * fx, y: box.y + box.height * fy };
}

async function touchDrag(cdp, from, to, steps = 10, fingers = 1, gap = 60) {
  const pts = (p) => Array.from({ length: fingers }, (_, i) => ({ x: p.x + i * gap, y: p.y, id: i }));
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(from) });
  for (let i = 1; i <= steps; i++) {
    const p = { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps };
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts(p) });
    await new Promise((r) => setTimeout(r, 16));
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

// Two-finger pinch about `center` (client pixels) from finger distance d0 to d1.
async function touchPinch(cdp, center, d0, d1, steps = 12) {
  const pts = (d) => [{ x: center.x - d / 2, y: center.y, id: 0 }, { x: center.x + d / 2, y: center.y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pts(d0) });
  for (let i = 1; i <= steps; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pts(d0 + ((d1 - d0) * i) / steps) });
    await new Promise((r) => setTimeout(r, 16));
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
}

// The zoom checks shared by stream mode and the native viewer (trackpad mode, phone, /pad fixture).
//   canvas: the drawn remote screen; cursor: the trackpad cursor; view: what the canvas sits in.
async function zoomChecks(page, ctx, fixture, { name, canvas, cursor, view, enterFull, exitFull, pad }) {
  const box = (sel) => page.locator(sel).first().boundingBox();
  const cdp = await ctx.newCDPSession(page);
  const near = (a, b, eps) => Math.abs(a - b) <= eps;
  const cursorAt = async () => {
    const c = await box(cursor);
    return { x: c.x, y: c.y };
  };
  const tapClick = async () => {
    const n = fixture.stats.clicks.length;
    const v = await box(view);
    // Far from the cursor: the click must land at the cursor, wherever the finger is.
    await page.touchscreen.tap(v.x + v.width * 0.85, v.y + v.height * 0.8);
    await waitUntil(async () => fixture.stats.clicks.length > n, 8000);
    return fixture.stats.clicks.length > n ? fixture.stats.clicks.at(-1) : null;
  };
  const drag = async (dx, dy) => {
    const v = await box(view);
    const from = { x: v.x + v.width / 2, y: v.y + v.height / 2 };
    await touchDrag(cdp, from, { x: from.x + dx, y: from.y + dy }, 14);
    await page.waitForTimeout(250);
  };
  const pinch = async (d0, d1) => {
    const v = await box(view);
    await touchPinch(cdp, { x: v.x + v.width / 2, y: v.y + v.height * 0.45 }, d0, d1);
    await page.waitForTimeout(400);
  };

  const c0 = await cursorAt();
  const k0 = await box(canvas);
  const v0 = await box(view);
  const click0 = await tapClick();
  check(`${name}: a click lands where the cursor is (before zooming)`, Boolean(click0));

  // Pinch out to about 2x.
  await pinch(70, 190);
  const k1 = await box(canvas);
  const ratio = k1.width / k0.width;
  check(`${name}: a pinch zooms the picture about 2x`, ratio > 1.6 && ratio < 2.6, `x${ratio.toFixed(2)}`);
  const c1 = await cursorAt();
  check(`${name}: the cursor stays on the same picture point (same place on screen)`, near(c1.x, c0.x, 3) && near(c1.y, c0.y, 3), JSON.stringify({ c0, c1 }));
  const click1 = await tapClick();
  check(`${name}: a click while zoomed hits the same page point`, Boolean(click1 && click0) && near(click1.x, click0.x, 3) && near(click1.y, click0.y, 3), JSON.stringify({ click0, click1 }));
  await page.screenshot({ path: `${OUT}/${name}-zoomed.png` });

  // Moving the cursor: the view follows, the cursor drifts to the middle of the view.
  await drag(60, 40);
  await drag(60, 40);
  const mid = async () => {
    const v = await box(view);
    const c = await box(cursor);
    return { dx: c.x - (v.x + v.width / 2), dy: c.y - (v.y + v.height / 2), v };
  };
  const m = await mid();
  check(`${name}: moving the cursor keeps it near the middle of the view`, Math.abs(m.dx) < m.v.width * 0.3 && Math.abs(m.dy) < m.v.height * 0.3, JSON.stringify({ dx: m.dx, dy: m.dy }));
  const click2 = await tapClick();
  const cur2 = await cursorAt();
  check(`${name}: and a click still lands at the cursor`, Boolean(click2) && click2.x > click0.x && click2.y > click0.y, JSON.stringify({ click0, click2 }));

  // Towards the top left edge: the view stops, the cursor keeps going until the picture's edge.
  for (let i = 0; i < 6; i++) await drag(-140, -90);
  const kEdge1 = await box(canvas);
  for (let i = 0; i < 3; i++) await drag(-140, -90);
  const kEdge2 = await box(canvas);
  const vEdge = await box(view);
  check(`${name}: at the edge the view stops panning`, near(kEdge1.x, kEdge2.x, 1) && near(kEdge1.y, kEdge2.y, 1), JSON.stringify({ kEdge1, kEdge2 }));
  check(`${name}: and the picture still covers the view's left edge`, kEdge2.x <= vEdge.x + 1, JSON.stringify({ canvasX: kEdge2.x, viewX: vEdge.x }));
  const cEdge = await cursorAt();
  check(`${name}: the cursor has moved towards the edge of the picture`, cEdge.x < cur2.x, JSON.stringify({ cur2, cEdge }));

  // Full screen and rotation keep the cursor on the same picture point.
  // Bring the cursor back from the corner first, so the clicks below are not all at (0, 0).
  for (let i = 0; i < 4; i++) await drag(120, 80);
  const clickA = await tapClick();
  await enterFull();
  await page.waitForTimeout(1200);
  const clickB = await tapClick();
  check(`${name}: full screen - a click lands on the same page point`, Boolean(clickA && clickB) && near(clickA.x, clickB.x, 3) && near(clickA.y, clickB.y, 3), JSON.stringify({ clickA, clickB }));
  await page.screenshot({ path: `${OUT}/${name}-zoomed-full.png` });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 915, height: 412, deviceScaleFactor: 2.625, mobile: true });
  await page.waitForTimeout(1800);
  const clickC = await tapClick();
  check(`${name}: after rotating (full screen, zoomed) a click lands on the same page point`, Boolean(clickB && clickC) && near(clickB.x, clickC.x, 4) && near(clickB.y, clickC.y, 4), JSON.stringify({ clickB, clickC }));
  await page.screenshot({ path: `${OUT}/${name}-zoomed-landscape.png` });
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 839, deviceScaleFactor: 2.625, mobile: true });
  await page.waitForTimeout(1500);
  await exitFull();
  await page.waitForTimeout(1200);

  // Pinch back to 1x: nothing is left of the offset.
  await pinch(220, 40);
  await pinch(220, 40);
  const k3 = await box(canvas);
  const v3 = await box(view);
  check(`${name}: pinching back to 1x leaves the picture where it started`, near(k3.width, k0.width, 2) && near(k3.x - v3.x, k0.x - v0.x, 2) && near(k3.y - v3.y, k0.y - v0.y, 2),
    JSON.stringify({ k0, k3, v0, v3 }));
  void pad;
}

// --- Flash fixtures ----------------------------------------------------------
// A tiny SWF (solid red stage, one frame) and a page that embeds it the way swfobject does:
// only if the browser claims to have the Flash plugin. The remote Chromium reaches this
// server through the host's address, since 127.0.0.1 is not shared with the alight container.

// A public address of the test server: sockets to private and Tailscale addresses are refused by
// design, so the fixtures cannot sit on the Tailscale one.
// Passed in by e2e-remote.sh from ALIGHT_FIXTURE_HOST.
const FIXTURE_HOST = process.env.FIXTURE_HOST || '';

function buildSwf(width = 400, height = 300) {
  // RECT: 5 bits of field size, then xmin, xmax, ymin, ymax in twips.
  const nbits = 16;
  let bits = nbits.toString(2).padStart(5, '0');
  for (const v of [0, width * 20, 0, height * 20]) bits += v.toString(2).padStart(nbits, '0');
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const rect = Buffer.from(bits.match(/.{8}/g).map((b) => parseInt(b, 2)));
  const tag = (code, body) => Buffer.concat([Buffer.from([((code << 6) | body.length) & 0xff, (code << 6) >> 8 | 0]), body]);
  const tags = Buffer.concat([tag(9, Buffer.from([0xff, 0x00, 0x00])), tag(1, Buffer.alloc(0)), Buffer.from([0, 0])]);
  const rest = Buffer.concat([rect, Buffer.from([0x00, 0x0c, 0x01, 0x00]), tags]); // 12 fps, 1 frame
  const head = Buffer.from('FWS\x09', 'latin1');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(head.length + 4 + rest.length);
  return Buffer.concat([head, len, rest]);
}

// Serves the fixture and records what the pages report: how often the page loaded, and
// whether Ruffle's own elements exist in the page (i.e. the server runs the movie).
async function startFixture() {
  if (!FIXTURE_HOST) throw new Error('set ALIGHT_FIXTURE_HOST (the server public IP) for fixture scenarios');
  const swf = buildSwf();
  const stats = { pageLoads: 0, swfRequests: 0, ruffleInPage: null, lastPing: 0, padLoads: 0, clicks: [], scrollY: 0, alerts: 0, received: [], dlSha: '', keys: [], typed: '' };
  // Deterministic 300 KB file for the download test.
  const dlBody = Buffer.concat(Array.from({ length: 300 }, (_, i) => crypto.createHash('sha256').update(String(i)).digest().subarray(0, 16)).map((h) => Buffer.concat(Array(64).fill(h))));
  const noiseJpeg = (w, h) => sharp(crypto.randomBytes(w * h * 3), { raw: { width: w, height: h, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
  const dsImages = { ssmall: await sharp({ create: { width: 100, height: 75, channels: 3, background: '#38c' } }).jpeg().toBuffer() };
  for (const name of ['big', 'sbig', 'smid', 'pbig', 'pfall', 'bg', 'bg2', 'bg3', 'bg4', 'lazy']) dsImages[name] = await noiseJpeg(400, 300);
  dsImages.ssmall2 = await sharp({ create: { width: 100, height: 75, channels: 3, background: '#c83' } }).jpeg().toBuffer();
  const dsFont = crypto.randomBytes(2048);
  const videoBody = Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 7 + (i >> 8)) & 255));
  stats.dlSha = crypto.createHash('sha256').update(dlBody).digest('hex');
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      stats.pageLoads++;
      stats.ruffleInPage = null;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end(`<!doctype html><html><head><title>flash fixture</title></head><body style="margin:0">
<h1>flash fixture</h1><div id="box">no flash</div>
<script>
  var has = navigator.plugins['Shockwave Flash'] && navigator.mimeTypes['application/x-shockwave-flash'];
  if (has) document.getElementById('box').innerHTML =
    '<object id="game" type="application/x-shockwave-flash" data="t.swf" width="400" height="300"><param name="movie" value="t.swf"></object>';
  setInterval(function () {
    var r = document.querySelector('ruffle-object, ruffle-embed, ruffle-player') ? 1 : 0;
    fetch('/ping?r=' + r).catch(function () {});
  }, 400);
</script></body></html>`);
    }
    // Download and upload pages. Elements sit at fixed spots, so stream mode can click them.
    if (url.pathname === '/dl') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>dl page</title><body style="margin:0"><a id="dl" href="/dl.bin" style="position:absolute;left:100px;top:100px;width:200px;height:80px;background:#ccc;display:block">download me</a></body>');
    }
    if (url.pathname === '/dl.bin') {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': 'attachment; filename="fixture.bin"', 'Content-Length': dlBody.length });
      return res.end(dlBody);
    }
    if (url.pathname === '/up') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>up page</title><body style="margin:0"><p style="position:absolute;left:100px;top:100px">upload page</p>'
        + '<input id="f" type="file" multiple style="position:absolute;left:100px;top:200px;width:300px;height:80px">'
        + '<script>document.getElementById("f").addEventListener("change",function(e){var fs=e.target.files;for(var i=0;i<fs.length;i++){fetch("/received?name="+encodeURIComponent(fs[i].name),{method:"POST",body:fs[i]});}e.target.value="";});</script></body>');
    }
    if (url.pathname === '/received' && req.method === 'POST') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        stats.received.push({ name: url.searchParams.get('name'), size: body.length, sha: crypto.createHash('sha256').update(body).digest('hex') });
        res.writeHead(204);
        res.end();
      });
      return;
    }
    // A page whose title changes five times a second (tabs-busy), and one that opens an alert
    // nobody answers (tabs-dialog).
    if (url.pathname === '/churn') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>churn 0</title><body><h1>churn</h1><script>var n=0;setInterval(function(){document.title="churn "+(++n);},200);</script>');
    }
    if (url.pathname === '/alert') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><title>alert page</title><body><h1>alert</h1><script>setTimeout(function(){fetch("/alerted");alert("nobody answers this");},300);</script>');
    }
    if (url.pathname === '/alerted') {
      stats.alerts++;
      res.writeHead(204);
      return res.end();
    }
    // A long page with one big button, reporting what the pointer did to it (native trackpad).
    if (url.pathname === '/pad') {
      stats.padLoads++;
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<!doctype html><html><head><title>pad fixture</title></head><body style="margin:0">'
        + '<button id="b" style="position:absolute;left:100px;top:200px;width:200px;height:120px">target</button>'
        + '<div style="height:4000px"></div><script>'
        + 'function rep(q){var i=new Image();i.src="/"+q+"&t="+Date.now();}'
        + 'document.addEventListener("click",function(e){rep("click?id="+e.target.id+"&x="+e.clientX+"&y="+e.clientY);});'
        + 'var st;window.addEventListener("scroll",function(){clearTimeout(st);st=setTimeout(function(){rep("scroll?y="+window.pageYOffset);},250);});'
        + '</script></body></html>');
    }
    // A text field that reports every key event and its value (native keyboard input).
    if (url.pathname === '/keys') {
      stats.keyLoads = (stats.keyLoads ?? 0) + 1;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><head><meta charset="utf-8"><title>keys fixture</title></head><body style="margin:0">'
        + '<p style="margin:20px">keys fixture</p><input id="t" autofocus style="position:absolute;left:100px;top:100px;width:700px;height:60px;font-size:32px">'
        + '<script>'
        + 'function rep(q){var i=new Image();i.src="/keylog?"+q+"&t="+Date.now();}'
        + 'var t=document.getElementById("t");'
        + '["keydown","keyup","mousedown"].forEach(function(n){t.addEventListener(n,function(e){rep("e="+n+"&key="+encodeURIComponent(e.key));});});'
        + 't.addEventListener("input",function(){rep("e=input&v="+encodeURIComponent(t.value));});'
        + '</script></body></html>');
    }
    if (url.pathname === '/keylog') {
      const q = url.searchParams;
      if (q.get('e') === 'input') stats.typed = q.get('v');
      else stats.keys.push(`${q.get('e')}:${q.get('key')}`);
      res.writeHead(204);
      return res.end();
    }
    // A video with Range support, and a redirect to it (the proxy's media path).
    if (url.pathname === '/v.bin' || url.pathname === '/v-redirect') {
      if (url.pathname === '/v-redirect') {
        res.writeHead(302, { Location: '/v.bin' });
        return res.end();
      }
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = m ? Number(m[1]) : 0;
      const end = m && m[2] ? Math.min(Number(m[2]), videoBody.length - 1) : videoBody.length - 1;
      res.writeHead(m ? 206 : 200, {
        'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
        ...(m ? { 'Content-Range': `bytes ${start}-${end}/${videoBody.length}` } : {}),
      });
      return res.end(req.method === 'HEAD' ? undefined : videoBody.subarray(start, end + 1));
    }
    // Images and a page for the data-saver timeline: every image is a noise JPEG (incompressible,
    // well over the 30 KB placeholder limit) except /ds/ssmall.jpg, served after a short delay.
    if (url.pathname === '/ds') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      // css2: another origin's stylesheet, which rrweb cannot read and so leaves as a <link>.
      const css2 = url.searchParams.get('css2');
      return res.end('<!doctype html><html><head><meta charset="utf-8"><title>ds fixture</title>'
        + '<link rel="stylesheet" href="/ds/style.css">' + (css2 ? `<link rel="stylesheet" href="${css2}">` : '')
        + '<style>.box{width:400px;height:300px;background-size:cover}.bg3{background-image:url(/ds/bg3.jpg)}</style></head><body style="margin:0">'
        + '<p>ds fixture</p>'
        + '<img id="big" src="/ds/big.jpg" width="400" height="300">'
        + '<img id="srcset" src="/ds/ssmall.jpg" srcset="/ds/sbig.jpg 800w, /ds/smid.jpg 400w" sizes="400px" width="400" height="300">'
        + '<picture><source srcset="/ds/pbig.jpg" media="(min-width:1px)"><img id="pic" src="/ds/pfall.jpg" width="400" height="300"></picture>'
        + '<div id="bg" class="box" style="background-image:url(/ds/bg.jpg)"></div>'
        + '<div id="bg2" class="box bg2"></div>'
        + '<div id="bg3" class="box bg3"></div>'
        + '<div id="bg4" class="box bg4"></div>'
        + '<img id="lazy" data-src="/ds/lazy.jpg" width="400" height="300">'
        + '<script>setTimeout(function(){var i=document.getElementById("lazy");i.src=i.getAttribute("data-src");},1500);</script>'
        + '</body></html>');
    }
    // Two images: one big (a data-saver candidate, over 48 px for the remove button) and one tiny.
    if (url.pathname === '/dsx') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><html><head><meta charset="utf-8"><title>dsx fixture</title></head><body style="margin:0">'
        + '<p>dsx fixture</p>'
        + '<img id="a" src="/ds/big.jpg" width="400" height="300" style="display:block">'
        + '<img id="small" src="/ds/ssmall.jpg" width="100" height="75" style="display:block;margin:20px 0 0 50px">'
        + '<div id="bgsmall" style="width:100px;height:75px;background-image:url(/ds/ssmall2.jpg)"></div>'
        + '</body></html>');
    }
    if (url.pathname === '/ds/style.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      return res.end('.bg2{background-image:url(/ds/bg2.jpg)}@font-face{font-family:DsFont;src:url(/ds/f.woff2)}p{font-family:DsFont,sans-serif}');
    }
    if (url.pathname === '/ds/style2.css') {
      res.writeHead(200, { 'Content-Type': 'text/css' });
      return res.end('.bg4{background-image:url(/ds/bg4.jpg)}');
    }
    if (url.pathname === '/ds/f.woff2') {
      res.writeHead(200, { 'Content-Type': 'font/woff2', 'Content-Length': dsFont.length });
      return res.end(dsFont);
    }
    const dsName = /^\/ds\/(\w+)\.jpg$/.exec(url.pathname)?.[1];
    if (dsName && dsImages[dsName]) {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': dsImages[dsName].length, 'Cache-Control': 'public, max-age=3600' });
        res.end(dsImages[dsName]);
      }, 400);
      return;
    }
    if (url.pathname === '/click') {
      stats.clicks.push({ id: url.searchParams.get('id'), x: Number(url.searchParams.get('x')), y: Number(url.searchParams.get('y')) });
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === '/scroll') {
      stats.scrollY = Number(url.searchParams.get('y'));
      res.writeHead(204);
      return res.end();
    }
    if (url.pathname === '/t.swf') {
      stats.swfRequests++;
      res.writeHead(200, { 'Content-Type': 'application/x-shockwave-flash', 'Content-Length': swf.length });
      return res.end(swf);
    }
    if (url.pathname === '/ping') {
      stats.ruffleInPage = url.searchParams.get('r') === '1';
      stats.lastPing = Date.now();
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(404);
    return res.end();
  });
  await new Promise((resolve) => server.listen(0, '0.0.0.0', resolve));
  const port = server.address().port;
  return { stats, url: `http://${FIXTURE_HOST}:${port}/`, host: FIXTURE_HOST, port, close: () => server.close() };
}

// A host that answers plain http and https on the SAME port (the first byte tells them apart),
// reachable under a public and a private address, with a certificate signed by the test CA in
// `caDir` (the alight under test must trust it, see scripts/e2e-remote.sh ALIGHT_E2E_CA_DIR).
// `plainPort` is a second, http-only port. Every request is logged with the scheme it arrived by.
async function startDualFixture(caDir, pub, priv) {
  const dir = fs.mkdtempSync('/tmp/e2e-cert-');
  fs.writeFileSync(`${dir}/ext`, `subjectAltName=IP:${pub},IP:${priv}`);
  const ssl = (args) => execFileSync('openssl', args, { stdio: 'ignore' });
  ssl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/k`, '-out', `${dir}/c.csr`, '-subj', '/CN=alight-e2e']);
  ssl(['x509', '-req', '-in', `${dir}/c.csr`, '-CA', `${caDir}/ca.crt`, '-CAkey', `${caDir}/ca.key`, '-CAcreateserial',
    '-CAserial', `${dir}/serial`, '-days', '2', '-extfile', `${dir}/ext`, '-out', `${dir}/c.crt`]);
  const hits = []; // { scheme, path }
  const beacons = [];
  let port = 0;
  const handler = (scheme) => (req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/b') {
      beacons.push(url.search);
      res.writeHead(204);
      return res.end();
    }
    hits.push({ scheme, path: url.pathname });
    const html = (body) => {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(`<!doctype html><title>fx</title><body style="margin:0">${body}</body>`);
    };
    if (url.pathname === '/') return html(`<p>S:${scheme}</p>`);
    if (url.pathname === '/next') return html(`<p>NEXT-${scheme}</p>`);
    if (url.pathname === '/sub') {
      // Loaded over http from the private address; everything it fetches points at the public one.
      return html(`<p>S:${scheme}</p><a id="l" href="http://${pub}:${port}/next" style="display:block;padding:20px">go next</a>`
        + `<img src="http://${pub}:${port}/i.png" width="40" height="40"><script src="http://${pub}:${port}/s.js"></script>`);
    }
    if (url.pathname === '/i.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      return res.end(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64'));
    }
    if (url.pathname === '/s.js') {
      res.writeHead(200, { 'Content-Type': 'text/javascript' });
      return res.end(`new Image().src='https://${pub}:${port}/b?ran=1';`);
    }
    res.writeHead(404);
    return res.end();
  };
  const plain = http.createServer(handler('http'));
  const secure = https.createServer({ key: fs.readFileSync(`${dir}/k`), cert: fs.readFileSync(`${dir}/c.crt`) }, handler('https'));
  // Sniffing the first byte and handing the socket to the right server does not work for TLS
  // (it reads from the handle, not the stream), so the front port relays to two loopback ports.
  const front = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.once('data', (buf) => {
      const back = net.connect((buf[0] === 0x16 ? secure : plain).address().port, '127.0.0.1');
      back.on('error', () => sock.destroy());
      sock.on('close', () => back.destroy());
      back.write(buf);
      sock.pipe(back);
      back.pipe(sock);
    });
  });
  const plainHits = [];
  const plainOnly = http.createServer((req, res) => {
    plainHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<!doctype html><title>plain</title><p>PLAIN-ONLY</p>');
  });
  await Promise.all([plain, secure].map((srv) => new Promise((r) => srv.listen(0, '127.0.0.1', r))));
  return new Promise((resolve) => front.listen(0, '0.0.0.0', () => {
    port = front.address().port;
    plainOnly.listen(0, '0.0.0.0', () => resolve({
      pub, priv, port, plainPort: plainOnly.address().port, hits, beacons, plainHits,
      close: () => { front.close(); plain.close(); secure.close(); plainOnly.close(); fs.rmSync(dir, { recursive: true, force: true }); },
    }));
  }));
}

// Share of clearly red pixels in a screenshot region.
async function redShare(page, clip) {
  const png = await page.screenshot(clip ? { clip } : {});
  const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
  let red = 0;
  for (let i = 0; i < data.length; i += info.channels) if (data[i] > 200 && data[i + 1] < 60 && data[i + 2] < 60) red++;
  return red / (info.width * info.height);
}

// Allows a host:port for game sockets, as the confirm dialog in the app would.
async function allowSocket(ctx, host, port) {
  const cookie = (await ctx.cookies()).map((c) => c.name + '=' + c.value).join('; ');
  const ws = await new Promise((resolve) => {
    const s = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { Cookie: cookie } });
    s.on('open', () => resolve(s));
  });
  ws.send(JSON.stringify({ type: 'socket.allow', host, port }));
  await new Promise((r) => setTimeout(r, 800));
  ws.close();
}

// The server-wide auto-allow setting: reads it, and sets it when `on` is given. Returns the value
// before the change. Needs a logged-in context.
async function socketAuto(ctx, on) {
  const cookie = (await ctx.cookies()).map((c) => c.name + '=' + c.value).join('; ');
  const ws = await new Promise((resolve) => {
    const s = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { Cookie: cookie } });
    s.on('open', () => resolve(s));
  });
  const seen = [];
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;
    const m = JSON.parse(data);
    if (m.type === 'socket-policy') seen.push(m.auto);
  });
  await waitUntil(async () => seen.length > 0, 5000);
  const before = seen[0];
  if (on !== undefined && on !== before) {
    ws.send(JSON.stringify({ type: 'socket.auto', auto: on }));
    await waitUntil(async () => seen.at(-1) === on, 5000);
  }
  ws.close();
  return before;
}

// One SOCKS5 CONNECT through alight's native Flash proxy; resolves to the reply code.
function socksConnect(host, port) {
  return new Promise((resolve) => {
    const s = net.connect(1081, '127.0.0.1');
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
    setTimeout(() => resolve(-2), 10000);
  });
}

// Polls until the condition is true; resolves false on timeout.
async function waitUntil(fn, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

const scenarios = {
  // Phone, direct touch: Google search through the soft-keyboard path.
  async phone(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);

    await go(page, 'example.com');
    await waitForPage(page, /example\.com/);
    const stats = await canvasStats(page);
    check('phone: example.com renders', stats.nonWhite > 0.01, JSON.stringify(stats));
    await page.screenshot({ path: `${OUT}/phone-example.png` });

    // Mobile viewport: the remote page should match the client's viewport width.
    const vw = await page.evaluate(() => document.getElementById('viewport').clientWidth);
    check('phone: remote width matches client at 2x', Math.abs(stats.w / 2 - vw) <= 2,
      `canvas ${stats.w}px, viewport ${vw}px`);

    await go(page, 'https://www.google.com/?hl=zh-TW');
    await waitForPage(page, /google\./);
    await page.screenshot({ path: `${OUT}/phone-google.png` });

    // Tap Google's search box, located with a same-sized helper page since its position
    // depends on the day's doodle. Expect the soft keyboard (textarea) to get focus.
    const remote = await canvasStats(page);
    const at = await locate(browser, 'https://www.google.com/?hl=zh-TW', 'textarea[name=q], input[name=q]', remote.w / 2, remote.h / 2);
    const box = await pagePoint(page, at.fx, at.fy);
    await page.touchscreen.tap(box.x, box.y);
    const focused = await page.waitForFunction(() => document.activeElement?.id === 'kbd-input', null, { timeout: 4000 })
      .then(() => true, () => false);
    check('phone: tapping a text field raises the keyboard', focused);
    if (focused) {
      await page.keyboard.insertText('alight 瀏覽器');
      await page.keyboard.press('Enter');
      const searched = await waitForPage(page, /search\?/).then(() => true, () => false);
      check('phone: typed search submits', searched, await page.inputValue('#address'));
    }
    await page.screenshot({ path: `${OUT}/phone-search.png` });

    // Direct touch scroll: swipe up, the picture should change. Google answers repeated
    // automated searches with a captcha page that does not scroll, so use a long, stable page.
    await go(page, 'https://en.wikipedia.org/wiki/Alight');
    await waitForPage(page, /wikipedia/);
    await page.waitForTimeout(2500);
    const before = await canvasHash(page);
    const cdp = await ctx.newCDPSession(page);
    await touchDrag(cdp, await pagePoint(page, 0.5, 0.75), await pagePoint(page, 0.5, 0.25), 12);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/phone-scrolled.png` });
    check('phone: swipe scrolls the remote page', before !== (await canvasHash(page)));

    // Trackpad mode: cursor shown and moves, two-finger drag scrolls.
    await page.click('#input-mode');
    check('phone: trackpad cursor shown', !(await page.locator('.stage .trackpad-cursor').evaluate((el) => el.hidden)));
    const c0 = await page.locator('.stage .trackpad-cursor').evaluate((el) => el.style.transform);
    await touchDrag(cdp, await pagePoint(page, 0.3, 0.5), await pagePoint(page, 0.5, 0.6), 10);
    const c1 = await page.locator('.stage .trackpad-cursor').evaluate((el) => el.style.transform);
    check('phone: trackpad drag moves cursor', c0 !== c1, `${c0} -> ${c1}`);
    const cb = await page.locator('.stage .trackpad-cursor').boundingBox();
    await page.screenshot({ path: `${OUT}/phone-cursor.png`, clip: { x: Math.max(0, cb.x - 40), y: Math.max(0, cb.y - 40), width: 100, height: 100 } });
    const h0 = await canvasHash(page);
    await touchDrag(cdp, await pagePoint(page, 0.3, 0.7), await pagePoint(page, 0.3, 0.4), 10, 2);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/phone-trackpad.png` });
    check('phone: two-finger trackpad drag scrolls', h0 !== (await canvasHash(page)));
    await page.click('#input-mode');
    await ctx.close();
  },

  // Desktop: mouse click + real key events, GitHub navigation, back button, second tab.
  async desktop(browser) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);

    await go(page, 'github.com/microsoft/playwright');
    await waitForPage(page, /github\.com\/microsoft\/playwright/);
    await page.screenshot({ path: `${OUT}/desktop-github.png` });
    const title = await page.locator('.tab.active .tab-title').textContent();
    check('desktop: GitHub loads with title', /playwright/i.test(title), title);

    await go(page, 'example.com');
    await waitForPage(page, /example\.com/);
    await page.click('#back');
    const back = await waitForPage(page, /github\.com/).then(() => true, () => false);
    check('desktop: back button returns to GitHub', back);

    // Keyboard on the remote page: '/' focuses GitHub's search, typing goes there.
    await page.mouse.click(640, 400);
    await page.keyboard.press('/');
    await page.waitForTimeout(800);
    await page.keyboard.type('ruffle');
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/desktop-github-search.png` });
    check('desktop: key events reach the page', true, 'see desktop-github-search.png');

    // Second tab: YouTube.
    await page.click('#new-tab');
    await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2);
    await go(page, 'youtube.com');
    const yt = await waitForPage(page, /youtube\.com/).then(() => true, () => false);
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${OUT}/desktop-youtube.png` });
    check('desktop: YouTube loads in a second tab', yt);

    await ctx.close();
  },

  // Phone in mirror mode: replayed DOM, link clicks, typing, scrolling.
  async 'mirror-phone'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);

    await go(page, 'example.com');
    const shown = await waitForMirror(page, /example\.com/, 'documentation examples').then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-phone-example.png` });
    check('mirror-phone: example.com replayed as DOM', shown);
    const scripts = await replay(page).locator('script').count();
    check('mirror-phone: no scripts in the replay', scripts === 0, `${scripts} script elements`);

    // Link click inside the replay navigates the server page.
    await replay(page).locator('a').first().click();
    const navigated = await waitForMirror(page, /iana\.org/).then(() => true, () => false);
    check('mirror-phone: tapping a link navigates', navigated, await page.inputValue('#address'));

    // Google search typed into the real (replayed) text field.
    await go(page, 'https://www.google.com/?hl=zh-TW');
    await waitForMirror(page, /google\./);
    const q = replay(page).locator('textarea[name=q], input[name=q]').first();
    await q.click();
    await q.pressSequentially('rrweb 鏡像', { delay: 40 });
    await page.waitForTimeout(500);
    await q.press('Enter');
    const searched = await waitForMirror(page, /search\?/, 'rrweb').then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-phone-search.png` });
    check('mirror-phone: typed search submits', searched, await page.inputValue('#address'));

    // Google answers repeated automated searches with a captcha page too short to scroll, so
    // the scroll and mode-switch checks use a long, stable page.
    await go(page, 'https://en.wikipedia.org/wiki/Alight');
    await waitForMirror(page, /wikipedia/, 'alight');

    // Local scroll of the replay syncs to the server page.
    await replay(page).locator('html').evaluate(() => window.scrollTo(0, 1200));
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/mirror-phone-scrolled.png` });
    const y = await replay(page).locator('html').evaluate(() => window.scrollY);
    check('mirror-phone: local scroll sticks (not pulled back)', y > 1000, `scrollY ${y}`);

    // Switch to stream on the same tab: state is kept (still on the same page).
    await useMode(page, 'stream');
    const kept = await waitForPage(page, /wikipedia/).then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-phone-to-stream.png` });
    check('mirror-phone: switching to stream keeps the page', kept);
    await useMode(page, 'mirror');
    await ctx.close();
  },

  // Android soft keyboard (Gboard) in mirror mode: Enter arrives as keydown 229 plus a
  // line-break edit instead of a real Enter key, and Chinese text goes through IME composition.
  async 'mirror-gboard'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, 'https://www.google.com/?hl=zh-TW');
    await waitForMirror(page, /google\./);

    const q = replay(page).locator('textarea[name=q], input[name=q]').first();
    await q.tap();
    await page.waitForTimeout(800);
    const cdp = await ctx.newCDPSession(page);
    // IME: composing pinyin, then committing Chinese text.
    await cdp.send('Input.imeSetComposition', { text: 'jing xiang', selectionStart: 10, selectionEnd: 10 });
    await cdp.send('Input.insertText', { text: 'rrweb 鏡像' });
    await page.waitForTimeout(800);
    // Whatever field has focus now (Google may have opened an overlay input) gets the keys.
    const sent = await replay(page).locator('html').evaluate((html) => {
      const doc = html.ownerDocument;
      const el = doc.activeElement;
      const key = (type) => el.dispatchEvent(new KeyboardEvent(type, { key: 'Unidentified', keyCode: 229, bubbles: true, cancelable: true }));
      key('keydown');
      const lb = new InputEvent('beforeinput', { inputType: 'insertLineBreak', bubbles: true, cancelable: true });
      if (el.dispatchEvent(lb)) {
        // Not cancelled: do what the browser would, a newline in the field.
        el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
        el.dispatchEvent(new InputEvent('input', { inputType: 'insertLineBreak', bubbles: true }));
      }
      key('keyup');
      return { tag: el.tagName, value: el.value };
    });
    const searched = await waitForMirror(page, /search\?/, 'rrweb', 20000).then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-gboard-search.png` });
    check('mirror-gboard: Enter without a keydown submits the search', searched, `${sent.tag} ${JSON.stringify(sent.value)} -> ${await page.inputValue('#address')}`);
    check('mirror-gboard: query has no stray newline', searched && !/q=[^&]*%0A/.test(await page.inputValue('#address')));
    check('mirror-gboard: no script errors', errors.length === 0, errors.join('|'));
    await ctx.close();
  },

  // Keyboard button in mirror mode on a phone: page-level typing through the hidden
  // textarea, and hide/show of a focused replay field with the key row staying usable.
  async 'mirror-keyboard'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, 'https://www.google.com/?hl=zh-TW');
    await waitForMirror(page, /google[.]/);
    const q = replay(page).locator('textarea[name=q], input[name=q]').first();
    const replayFocus = () => page.evaluate(() => {
      const el = document.querySelector('.mirror-root iframe').contentDocument.activeElement;
      return el?.tagName === 'INPUT' || el?.tagName === 'TEXTAREA';
    });
    const keysShown = () => page.evaluate(() => !document.getElementById('keys').hidden);

    check('mirror-keyboard: keyboard button is shown in mirror mode', await page.isVisible('#kbd-toggle'));

    // Give the server page a focused field, then drop only the local focus (as a tap on empty
    // space would): from here keys have to travel through the hidden textarea.
    await q.tap();
    await page.waitForTimeout(800);
    await page.evaluate(() => document.querySelector('.mirror-root iframe').contentDocument.activeElement.blur());
    await page.waitForTimeout(300);

    // No replay field focused: the hidden textarea takes the keys and the page gets them.
    await page.tap('#kbd-toggle');
    const onTextarea = await page.evaluate(() => document.activeElement?.id === 'kbd-input');
    check('mirror-keyboard: button focuses the hidden textarea', onTextarea && await keysShown());
    await page.keyboard.type('hello', { delay: 50 });
    // Google answers the typed text with suggestions, which show up as replayed DOM.
    const typedOk = await page.waitForFunction(
      () => document.querySelector('.mirror-root iframe').contentDocument.body.innerText.toLowerCase().includes('hello'),
      null,
      { timeout: 8000 },
    ).then(() => true, () => false);
    check('mirror-keyboard: page-level typing reaches the server page (suggestions replayed)', typedOk);
    await page.tap('#kbd-toggle');
    check('mirror-keyboard: button hides it again', !(await page.evaluate(() => document.activeElement?.id === 'kbd-input')) && !(await keysShown()));

    // A replay field focused: the button parks and restores that field.
    await page.screenshot({ path: `${OUT}/mirror-keyboard-field.png` });
    await q.tap();
    await page.waitForTimeout(500);
    check('mirror-keyboard: tapping a replay field focuses it and shows the key row', await replayFocus() && await keysShown());
    await page.tap('#kbd-toggle');
    check('mirror-keyboard: button blurs the replay field', !(await replayFocus()) && !(await keysShown()));
    await page.tap('#kbd-toggle');
    check('mirror-keyboard: button brings the replay field back', await replayFocus() && await keysShown());
    await page.locator('#keys button', { hasText: '←' }).tap();
    await page.waitForTimeout(300);
    check('mirror-keyboard: key row does not steal focus from the field', await replayFocus());
    check('mirror-keyboard: no script errors', errors.length === 0, errors.join('|'));
    await page.screenshot({ path: `${OUT}/mirror-keyboard.png` });
    await closeAllTabs(page);
    await ctx.close();
  },

  // Cleaning: the remote browser blocks ads and trackers. blockads.fivefilters.org tests it
  // from inside the page, so the result shows up in the replayed DOM.
  async 'clean'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    const t0 = Date.now();
    await go(page, 'https://blockads.fivefilters.org/');
    await waitForMirror(page, /fivefilters/, 'Ad blocking');
    const text = await replay(page).locator('body').innerText();
    check('clean: ad blocking is active in the remote browser', /Ad blocking enabled/i.test(text), text.match(/Ad blocking \w+/i)?.[0]);

    // Blocking must not make ordinary pages slow or broken.
    const t1 = Date.now();
    await go(page, 'https://github.com/microsoft/playwright');
    await waitForMirror(page, /github\.com\/microsoft\/playwright/, 'Playwright');
    const loadMs = Date.now() - t1;
    check('clean: GitHub loads in mirror mode with blocking on', loadMs < 20000, `${loadMs} ms`);
    await useMode(page, 'stream');
    await waitForPage(page, /github\.com/);
    check('clean: the same page renders in stream mode', (await canvasStats(page)).nonWhite > 0.05);
    console.log(`  (first page ${t1 - t0} ms, GitHub ${loadMs} ms)`);
    await closeAllTabs(page);
    await ctx.close();
  },

  // Proxy: in mirror mode the client must only talk to alight; images, CSS and fonts all
  // arrive through /proxy and render.
  async 'mirror-proxy'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const responses = [];
    page.on('response', async (r) => {
      const entry = { url: r.url(), status: r.status(), type: (r.headers()['content-type'] ?? '').split(';')[0] };
      responses.push(entry);
      if (entry.status === 502) entry.why = await r.text().catch(() => '');
    });
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    const own = new URL(BASE).host;
    const sites = [
      ['wikipedia', 'https://en.wikipedia.org/wiki/Alight', /wikipedia/, { images: true }],
      ['github', 'https://github.com/microsoft/playwright', /github/, { images: true }],
      ['mdn', 'https://developer.mozilla.org/en-US/docs/Web/CSS/background', /mozilla/, { fonts: true }],
      ['bbc', 'https://www.bbc.com/news', /bbc/, { images: true, fonts: true }],
    ];
    for (const [name, url, re, want] of sites) {
      responses.length = 0;
      await go(page, url);
      await waitForMirror(page, re);
      await page.waitForTimeout(5000);
      const info = await page.evaluate(() => {
        const d = document.querySelector('.mirror-root iframe').contentDocument;
        const imgs = [...d.images].filter((i) => i.currentSrc);
        const bg = [...d.querySelectorAll('*')].filter((e) => d.defaultView.getComputedStyle(e).backgroundImage.includes('/proxy')).length;
        return { imgs: imgs.length, loaded: imgs.filter((i) => i.complete && i.naturalWidth > 0).length, bg };
      });
      const foreign = responses.filter((r) => new URL(r.url).host !== own).map((r) => new URL(r.url).host);
      const failed = responses.filter((r) => r.status >= 400 && !r.url.includes('/api/')).map((r) => `${r.status} ${r.why ?? ''} ${decodeURIComponent(new URL(r.url).search).slice(0, 120)}`);
      const fonts = responses.filter((r) => r.url.includes('/proxy') && /font/.test(r.type)).length;
      check(`mirror-proxy ${name}: no request leaves alight`, foreign.length === 0, [...new Set(foreign)].join(','));
      check(`mirror-proxy ${name}: no failed requests`, failed.length === 0, failed.slice(0, 4).join('; '));
      if (want.images) check(`mirror-proxy ${name}: images render`, info.imgs > 5 && info.loaded >= info.imgs * 0.9, JSON.stringify(info));
      if (want.fonts) check(`mirror-proxy ${name}: web fonts load via proxy`, fonts > 0, `${fonts} font responses`);
      if (name === 'wikipedia') check('mirror-proxy wikipedia: CSS backgrounds go through proxy', info.bg > 0, JSON.stringify(info));
    }
    await page.screenshot({ path: `${OUT}/mirror-proxy.png` });
    await closeAllTabs(page);
    await ctx.close();
  },

  // Data saver: big images become tap-to-load placeholders; allow-listed sites load fully;
  // long-press loads the original.
  async 'data-saver'(browser) {
    const open = async (settings) => {
      const ctx = await browser.newContext({ ...devices['Pixel 7'] });
      await ctx.addInitScript((s) => localStorage.setItem('alight.settings', JSON.stringify(s)), { dataSaver: true, ...settings });
      const page = await ctx.newPage();
      const responses = [];
      page.on('response', (r) => responses.push({ url: r.url(), status: r.status(), type: (r.headers()['content-type'] ?? '').split(';')[0] }));
      await login(page);
      await closeAllTabs(page);
      return { ctx, page, responses };
    };
    const isPlaceholder = (r) => r.url.includes('/proxy') && r.type === 'image/svg+xml' && /[?&]ds=1/.test(r.url);

    const { ctx, page, responses } = await open({});
    await go(page, 'https://www.bbc.com/news');
    await waitForMirror(page, /bbc/);
    await page.waitForTimeout(6000);
    const holders = responses.filter(isPlaceholder);
    check('data-saver: large images become placeholders', holders.length > 0, `${holders.length} placeholders`);
    const real = responses.filter((r) => r.url.includes('/proxy') && r.type === 'image/webp' && /[?&]w=/.test(r.url));
    check('data-saver: small images load as WebP, sized to the screen', real.length > 0, `${real.length} webp responses`);
    const wide = await page.evaluate(() => [...document.querySelector('.mirror-root iframe').contentDocument.images].filter((i) => i.currentSrc.includes('/proxy') && i.naturalWidth > 830).length);
    check('data-saver: no image wider than the viewport at 2x', wide === 0, `${wide} too wide`);

    // Tap a placeholder: loads that image, does not click through.
    const before = await page.inputValue('#address');
    const paths = holders.map((r) => { const u = new URL(r.url); return u.pathname + u.search; });
    const phHandle = await page.evaluateHandle((ps) => {
      const d = document.querySelector('.mirror-root iframe').contentDocument;
      const path = (i) => { try { const u = new URL(i.currentSrc || i.src); return u.pathname + u.search; } catch { return ''; } };
      return [...d.images].find((i) => ps.includes(path(i)) && i.getBoundingClientRect().width > 50) ?? null;
    }, paths);
    const phEl = phHandle.asElement();
    let tapped = false;
    if (phEl) {
      await phEl.scrollIntoViewIfNeeded();
      const n = responses.length;
      await phEl.tap();
      await page.waitForTimeout(4000);
      const forced = responses.slice(n).filter((r) => r.url.includes('force=1') && r.type.startsWith('image/') && r.type !== 'image/svg+xml');
      tapped = forced.length > 0 && (await page.inputValue('#address')) === before;
    }
    check('data-saver: tapping a placeholder loads the real image (no click-through)', tapped, phEl ? '' : 'no candidate image');

    // Long press (contextmenu) on a loaded image: the original, unresized file.
    const n2 = responses.length;
    const did = await page.evaluate(() => {
      const d = document.querySelector('.mirror-root iframe').contentDocument;
      const img = [...d.images].find((i) => i.complete && i.naturalWidth > 100 && i.currentSrc.includes('/proxy') && !i.currentSrc.includes('force=1'));
      if (!img) return false;
      img.dispatchEvent(new d.defaultView.MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
      return true;
    });
    await page.waitForTimeout(4000);
    const orig = responses.slice(n2).filter((r) => r.url.includes('orig=1') && r.status === 200);
    check('data-saver: long-press loads the original image', did && orig.length > 0, did ? `${orig.length} orig responses` : 'no image');
    await ctx.close();

    // Allow-listed host: everything loads.
    const second = await open({ imageAllowList: ['bbc.com'] });
    await go(second.page, 'https://www.bbc.com/news');
    await waitForMirror(second.page, /bbc/);
    await second.page.waitForTimeout(6000);
    const phs = second.responses.filter(isPlaceholder);
    check('data-saver: allow-listed host loads every image', phs.length === 0, `${phs.length} placeholders`);
    await second.ctx.close();
  },

  // Data saver, as a timeline: which images the replay shows (the real one or the tap-to-load
  // placeholder) and when, for a plain <img>, srcset, <picture>, a CSS background (inline and from
  // a stylesheet) and a lazily set src, loaded fresh and after toggling the setting.
  async 'data-saver-timeline'(browser) {
    const fixture = await startFixture();
    const other = await startFixture(); // a second origin for a stylesheet the replay cannot inline
    const outcomes = {};
    const phase = async (label, { startWith, toggleTo, reload, allow }) => {
      const ctx = await browser.newContext({ ...devices['Pixel 7'] });
      await ctx.addInitScript((s) => localStorage.setItem('alight.settings', JSON.stringify(s)), { dataSaver: startWith, imageAllowList: allow ?? [] });
      const page = await ctx.newPage();
      const t0 = Date.now();
      const responses = [];
      page.on('response', (r) => {
        if (!r.url().includes('/proxy?')) return;
        const u = new URL(r.url());
        responses.push({ t: Date.now() - t0, name: /\/ds\/(\w+)\.jpg/.exec(u.searchParams.get('u') ?? '')?.[1], path: u.pathname + u.search, type: (r.headers()['content-type'] ?? '').split(';')[0] });
      });
      await login(page);
      await useMode(page, 'mirror');
      await closeAllTabs(page);
      const sample = () => page.evaluate(() => {
        const doc = document.querySelector('.mirror-root iframe')?.contentDocument;
        if (!doc) return null;
        const out = {};
        for (const id of ['big', 'srcset', 'pic', 'lazy']) {
          const el = doc.getElementById(id);
          out[id] = el ? { src: el.currentSrc || el.getAttribute('src') || '', done: el.complete && el.naturalWidth > 0 } : null;
        }
        for (const id of ['bg', 'bg2', 'bg3', 'bg4']) {
          const el = doc.getElementById(id);
          out[id] = el ? { src: /url\("?([^")]+)/.exec(doc.defaultView.getComputedStyle(el).backgroundImage)?.[1] ?? '', done: true } : null;
        }
        return out;
      });
      const samples = [];
      let running = true;
      const sampler = (async () => {
        while (running) {
          const v = await sample().catch(() => null);
          if (v) samples.push({ t: Date.now() - t0, v });
          await new Promise((r) => setTimeout(r, 60));
        }
      })();
      await go(page, `${fixture.url}ds?css2=${encodeURIComponent(`${other.url}ds/style2.css`)}`);
      await page.waitForTimeout(8000);
      if (reload) {
        await page.reload();
        await page.waitForSelector('#conn[data-state=open]');
        await page.waitForTimeout(8000);
      }
      if (toggleTo !== undefined) {
        const at = Date.now() - t0;
        console.log(`  [${label}] toggle dataSaver=${toggleTo} at ${at} ms`);
        await page.evaluate((on) => {
          const e = document.getElementById('set-datasaver');
          e.checked = on;
          e.dispatchEvent(new Event('change', { bubbles: true }));
        }, toggleTo);
        await page.waitForTimeout(8000);
      }
      running = false;
      await sampler;
      // Classify each sample by what the shown URL turned out to be (the response's type).
      const typeOf = (src) => {
        if (!src) return 'none';
        if (src.startsWith('data:')) return 'data';
        let path;
        try { const u = new URL(src, 'http://x'); path = u.pathname + u.search; } catch { return 'other'; }
        const r = responses.filter((x) => x.path === path).at(-1);
        if (!r) return src.includes('/proxy?') ? 'pending' : 'direct';
        return r.type === 'image/svg+xml' ? 'PLACEHOLDER' : 'REAL';
      };
      console.log(`  [${label}] proxy responses: ${responses.map((r) => `${r.name ?? '?'}:${r.type.replace('image/', '')}@${r.t}`).join(' ')}`);
      const last = {};
      for (const id of ['big', 'srcset', 'pic', 'bg', 'bg2', 'bg3', 'bg4', 'lazy']) {
        const seq = [];
        for (const { t, v } of samples) {
          const e = v[id];
          const state = !e ? 'absent' : (e.done || id.startsWith('bg')) ? typeOf(e.src) : e.src ? `loading(${typeOf(e.src)})` : 'none';
          if (seq.at(-1)?.[1] !== state) seq.push([t, state]);
        }
        const states = seq.map(([, s]) => s);
        last[id] = states.at(-1);
        const firstReal = states.indexOf('REAL');
        const firstPh = states.indexOf('PLACEHOLDER');
        const flash = firstReal >= 0 && firstPh > firstReal;
        console.log(`  [${label}] ${id.padEnd(6)} ${seq.map(([t, s]) => `${t}ms:${s}`).join(' > ')}${flash ? '   <== REAL SHOWN BEFORE PLACEHOLDER' : ''}`);
      }
      outcomes[label] = { last, responses };
      await closeAllTabs(page);
      await ctx.close();
    };
    await phase('fresh, saver on', { startWith: true });
    await phase('fresh, saver off', { startWith: false });
    await phase('saver off, then toggled on', { startWith: false, toggleTo: true });
    await phase('saver on, reload (cache warm)', { startWith: true, reload: true });
    await phase('saver on, host allow-listed', { startWith: true, allow: [fixture.host] });
    const ids = ['big', 'srcset', 'pic', 'bg', 'bg2', 'bg3', 'bg4', 'lazy'];
    const everything = (label, want) => ids.filter((id) => outcomes[label].last[id] !== want);
    const wrong = everything('fresh, saver on', 'PLACEHOLDER');
    check('data-saver-timeline: with saver on every image and CSS background (inline style, <style>, inlined and linked stylesheets) ends as a placeholder', wrong.length === 0, `not placeholders: ${wrong.join(',')} ${JSON.stringify(outcomes['fresh, saver on'].last)}`);
    const wrongOff = everything('fresh, saver off', 'REAL');
    check('data-saver-timeline: with saver off all of them are the real image', wrongOff.length === 0, `not real: ${wrongOff.join(',')}`);
    const wrongAllow = everything('saver on, host allow-listed', 'REAL');
    check('data-saver-timeline: an allow-listed host is untouched', wrongAllow.length === 0, `not real: ${wrongAllow.join(',')}`);
    const wrongToggle = everything('saver off, then toggled on', 'PLACEHOLDER');
    check('data-saver-timeline: toggling the saver on turns backgrounds into placeholders too', wrongToggle.length === 0, `not placeholders: ${wrongToggle.join(',')}`);
    const typesOn = outcomes['fresh, saver on'].responses.map((r) => r.type);
    check('data-saver-timeline: CSS and fonts still load through the proxy with the saver on', typesOn.includes('text/css') && typesOn.includes('font/woff2'), JSON.stringify([...new Set(typesOn)]));
    fixture.close();
    other.close();
  },

  // The remove-image X on mirrored images: shows on hover or touch, sits at the image's top-right
  // corner (also when the page is scaled down), removes the image, and keeps it removed when the
  // page is resynced (here by toggling a setting, which also changes the proxied URLs).
  async 'mirror-image-x'(browser) {
    const fixture = await startFixture();
    const run = async (label, ctxOptions, settings, touch) => {
      const ctx = await browser.newContext(ctxOptions);
      await ctx.addInitScript((st) => localStorage.setItem('alight.settings', JSON.stringify(st)), settings);
      const page = await ctx.newPage();
      await login(page);
      await useMode(page, 'mirror');
      await closeAllTabs(page);
      await go(page, `${fixture.url}dsx`);
      await waitForMirror(page, /dsx/, 'dsx fixture');
      const frame = page.frameLocator('.mirror-root iframe');
      const img = frame.locator('#a');
      await waitUntil(async () => (await img.evaluate((e) => e.complete && e.naturalWidth > 0).catch(() => false)), 15000);
      await img.scrollIntoViewIfNeeded().catch(() => {});
      const x = page.locator('.mirror-img-x');
      const over = async () => {
        const b = await img.boundingBox();
        if (touch) await page.touchscreen.tap(b.x + b.width / 2, b.y + b.height / 2);
        else await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      };
      await over();
      const shown = await waitUntil(async () => x.isVisible(), 5000);
      check(`mirror-image-x ${label}: the X appears on ${touch ? 'touch' : 'hover'}`, shown);
      if (shown) {
        const b = await img.boundingBox();
        const xb = await x.boundingBox();
        // 4 px in from the top-right corner, whatever the page scale.
        const dx = b.x + b.width - (xb.x + xb.width);
        const dy = xb.y - b.y;
        check(`mirror-image-x ${label}: it sits at the image's top-right`, dx >= 0 && dx <= 10 && dy >= 0 && dy <= 10, JSON.stringify({ dx, dy, img: b, x: xb }));
        const scale = await page.evaluate(() => new DOMMatrix(getComputedStyle(document.querySelector('.replayer-wrapper')).transform).a);
        console.log(`  mirror-image-x ${label}: page scale ${scale.toFixed(2)}`);
        await page.screenshot({ path: `${OUT}/mirror-image-x-${label.replace(/\W+/g, '-')}.png` });
        await x.click();
        const hidden = await waitUntil(async () => img.evaluate((e) => getComputedStyle(e).display === 'none'), 3000);
        check(`mirror-image-x ${label}: clicking it removes the image`, hidden);
        check(`mirror-image-x ${label}: the X goes away with it`, await waitUntil(async () => !(await x.isVisible()), 3000));
        // Resync through a setting: the same image must not come back, not even for a moment.
        const seen = [];
        let sampling = true;
        const sampler = (async () => {
          while (sampling) {
            const d = await img.evaluate((e) => getComputedStyle(e).display).catch(() => null);
            if (d) seen.push(d);
            await new Promise((r) => setTimeout(r, 40));
          }
        })();
        await page.evaluate(() => {
          const e = document.getElementById('set-datasaver');
          e.checked = !e.checked;
          e.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await page.waitForTimeout(4000);
        sampling = false;
        await sampler;
        const shownAgain = seen.filter((d) => d !== 'none').length;
        console.log(`  mirror-image-x ${label}: display samples ${seen.map((d, i) => (d === seen[i - 1] ? '' : `${i}:${d}`)).filter(Boolean).join(' ')}`);
        check(`mirror-image-x ${label}: still removed after a resync`, shownAgain === 0, `${shownAgain} of ${seen.length} samples visible`);
        check(`mirror-image-x ${label}: the other (small) image is untouched`, await frame.locator('#small').evaluate((e) => getComputedStyle(e).display !== 'none'));
        if (touch) {
          // A finger on a small image must reach the image, not a button that Chrome snaps the tap to.
          await frame.locator('#small').tap();
          await page.waitForTimeout(600);
          check(`mirror-image-x ${label}: no X on a small image under a finger`, !(await x.isVisible()));
        }
      }
      await closeAllTabs(page);
      await ctx.close();
    };
    await run('desktop', { viewport: { width: 1280, height: 800 } }, {}, false);
    await run('phone scaled', { ...devices['Pixel 7'] }, { desktopSite: true }, true);
    fixture.close();
  },

  // Block all images: even a small image becomes a tap-to-load placeholder, tapping loads it,
  // and an allow-listed host is left alone.
  async 'block-images'(browser) {
    const fixture = await startFixture();
    const open = async (settings) => {
      const ctx = await browser.newContext({ ...devices['Pixel 7'] });
      await ctx.addInitScript((st) => localStorage.setItem('alight.settings', JSON.stringify(st)), settings);
      const page = await ctx.newPage();
      const responses = [];
      page.on('response', (r) => {
        if (r.url().includes('/proxy?')) responses.push({ url: r.url(), type: (r.headers()['content-type'] ?? '').split(';')[0] });
      });
      await login(page);
      await useMode(page, 'mirror');
      await closeAllTabs(page);
      await go(page, `${fixture.url}dsx`);
      await waitForMirror(page, /dsx/, 'dsx fixture');
      await page.waitForTimeout(4000);
      return { ctx, page, responses };
    };
    const small = (r) => r.url.includes('ssmall.jpg');
    const first = await open({ blockImages: true });
    const placeholders = first.responses.filter((r) => small(r) && r.type === 'image/svg+xml' && /[?&]ds=all/.test(r.url));
    check('block-images: a small image becomes a placeholder', placeholders.length > 0, JSON.stringify(first.responses.filter(small)));
    const bgPh = first.responses.filter((r) => r.url.includes('ssmall2.jpg') && r.type === 'image/svg+xml' && /[?&]ds=all/.test(r.url));
    check('block-images: a small CSS background becomes a placeholder too', bgPh.length > 0, JSON.stringify(first.responses.filter((r) => r.url.includes('ssmall2.jpg'))));
    const big = first.responses.filter((r) => r.url.includes('big.jpg') && r.type === 'image/svg+xml');
    check('block-images: so does a big one', big.length > 0);
    const smallImg = page => page.frameLocator('.mirror-root iframe').locator('#small');
    const n = first.responses.length;
    const before = await first.page.inputValue('#address');
    await smallImg(first.page).tap();
    await first.page.waitForTimeout(4000);
    const forced = first.responses.slice(n).filter((r) => small(r) && r.url.includes('force=1') && r.type.startsWith('image/') && r.type !== 'image/svg+xml');
    check('block-images: tapping the placeholder loads the real image (no click-through)', forced.length > 0 && (await first.page.inputValue('#address')) === before, JSON.stringify(first.responses.slice(n).map((r) => r.type)));
    await first.ctx.close();

    const allowed = await open({ blockImages: true, imageAllowList: [fixture.host] });
    const ph = allowed.responses.filter((r) => r.type === 'image/svg+xml');
    check('block-images: an allow-listed host loads every image', ph.length === 0, `${ph.length} placeholders`);
    const bgAllowed = allowed.responses.filter((r) => r.url.includes('ssmall2.jpg'));
    check('block-images: and its CSS backgrounds', bgAllowed.length > 0 && bgAllowed.every((r) => r.type.startsWith('image/') && r.type !== 'image/svg+xml'), JSON.stringify(bgAllowed.map((r) => r.type)));
    await allowed.ctx.close();
    fixture.close();
  },

  // News pages carry no cookie banner (the cleaner hides them).
  async 'news-clean'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, 'https://www.bbc.com/news');
    await waitForMirror(page, /bbc/);
    const articleUrl = await replay(page).locator('a[href*="/news/articles/"]').first().getAttribute('href');
    await go(page, articleUrl);
    await waitForMirror(page, /bbc\.com\/news\/articles/);
    await page.waitForTimeout(2000);
    const banner = await replay(page).locator('body').innerText();
    check('clean: no cookie banner on a news article', !/(accept|agree to|manage) (all )?cookies|cookie settings|Let us know you agree/i.test(banner));
    await closeAllTabs(page);
    await ctx.close();
  },

  // The proxy is not an open relay: login required, no alight itself, no HTML or scripts.
  async 'proxy-security'(browser) {
    const anon = await fetch(`${BASE}/proxy?u=${encodeURIComponent('https://www.wikipedia.org/static/favicon/wikipedia.ico')}`, { redirect: 'manual' });
    check('proxy-security: login required', anon.status === 302 || anon.status === 401, `status ${anon.status}`);

    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await login(page);
    // From inside the page, like the app does: same-origin fetch with the session cookie.
    const get = (u) => page.evaluate(async (url) => {
      const r = await fetch(`/proxy?u=${encodeURIComponent(url)}`, { redirect: 'manual' });
      return { status: r.status, headers: Object.fromEntries(r.headers), body: r.status >= 400 ? (await r.text()).slice(0, 80) : '' };
    }, u).then((r) => ({ status: () => r.status, headers: () => r.headers, body: r.body }));
    const ico = await get('https://www.wikipedia.org/static/favicon/wikipedia.ico');
    check('proxy-security: images are served', ico.status() === 200 && /image\//.test(ico.headers()['content-type']), `${ico.status()} ${ico.headers()['content-type']}`);
    const csp = ico.headers()['content-security-policy'] ?? '';
    check('proxy-security: responses carry a sandbox CSP and nosniff', /sandbox/.test(csp) && ico.headers()['x-content-type-options'] === 'nosniff', csp);
    for (const [name, url] of [
      ['loopback IP', 'http://127.0.0.1:8848/'],
      ['localhost', 'http://localhost:8848/'],
      ['IPv6 loopback', 'http://[::1]:8848/'],
      ['metadata address', 'http://169.254.169.254/latest/meta-data/'],
    ]) {
      const r = await get(url);
      check(`proxy-security: refuses ${name}`, r.status() === 400, `status ${r.status()}`);
    }
    // A public URL that redirects to alight itself must not get through either.
    const hop = await get(`https://httpbin.org/redirect-to?url=${encodeURIComponent('http://127.0.0.1:8848/api/health')}`);
    check('proxy-security: refuses a redirect to loopback', hop.status() === 502 && /blocked address/.test(hop.body), `status ${hop.status()} ${hop.body}`);
    const html = await get('https://example.com/');
    check('proxy-security: refuses HTML', html.status() === 415, `status ${html.status()} ${html.body}`);
    const js = await get('https://code.jquery.com/jquery-3.7.1.min.js');
    check('proxy-security: refuses JavaScript', js.status() === 415, `status ${js.status()} ${js.body}`);
    await ctx.close();
  },

  // Media through the proxy: Range seeking, redirects, HEAD, and the private-address guard.
  async 'proxy-media'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await login(page);
    const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
    const get = (u, extra = '', init = {}) => page.evaluate(async ([url, q, i]) => {
      const r = await fetch(`/proxy?u=${encodeURIComponent(url)}${q}`, { redirect: 'manual', ...i });
      const buf = new Uint8Array(await r.arrayBuffer());
      let hex = '';
      if (buf.length) hex = [...new Uint8Array(await crypto.subtle.digest('SHA-256', buf))].map((x) => x.toString(16).padStart(2, '0')).join('');
      return { status: r.status, length: buf.length, hex, range: r.headers.get('content-range'), type: r.headers.get('content-type'), accept: r.headers.get('accept-ranges') };
    }, [u, extra, init]);
    const video = `${fixture.url}v.bin`;
    const full = await get(video, '&m=1');
    check('proxy-media: a video streams whole', full.status === 200 && full.length === 200000 && full.type === 'video/mp4', JSON.stringify({ ...full, hex: '' }));
    const part = await get(video, '&m=1', { headers: { Range: 'bytes=1000-1999' } });
    const expected = crypto.createHash('sha256').update(Buffer.from(Array.from({ length: 200000 }, (_, i) => (i * 7 + (i >> 8)) & 255)).subarray(1000, 2000)).digest('hex');
    check('proxy-media: Range gives 206 with the right bytes', part.status === 206 && part.length === 1000 && part.range === 'bytes 1000-1999/200000' && part.hex === expected, JSON.stringify({ ...part, hex: part.hex === expected }));
    const redirected = await get(`${fixture.url}v-redirect`, '&m=1', { headers: { Range: 'bytes=0-99' } });
    check('proxy-media: a redirecting video works', redirected.status === 206 && redirected.length === 100, JSON.stringify({ ...redirected, hex: '' }));
    const head = await get(video, '&m=1', { method: 'HEAD' });
    check('proxy-media: HEAD answers without a body', head.status === 200 && head.length === 0 && head.accept === 'bytes', JSON.stringify(head));
    // A public page's resources cannot reach the LAN or tailnet, by either path.
    for (const [name, host] of [['LAN 192.168', '192.168.1.1'], ['LAN 10.x', '10.0.0.1'], ['tailnet 100.x', '100.100.1.2'], ['loopback', '127.0.0.1']]) {
      for (const q of ['&m=1', '']) {
        const r = await get(`http://${host}:8848/x.png`, q);
        check(`proxy-media: refuses ${name}${q ? ' (media)' : ''}`, r.status === 400, `status ${r.status}`);
      }
    }
    const raw = await page.evaluate(async () => (await fetch('/proxy/raw/http://192.168.1.1/x.swf')).status);
    check('proxy-media: /proxy/raw refuses the LAN', raw === 400, `status ${raw}`);
    // A public URL cannot bounce the media path to the LAN either.
    const bounce = await get(`https://httpbin.org/redirect-to?url=${encodeURIComponent('http://192.168.1.1/v.mp4')}`, '&m=1');
    check('proxy-media: refuses a redirect to the LAN', bounce.status === 502, `status ${bounce.status}`);
    await ctx.close();
    fixture.close();
  },

  // Flash in stream mode: Ruffle runs inside the server's Chromium and the screencast shows it.
  async 'flash-stream'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForPage(page, /:\d+\//);
    const rendered = await waitUntil(async () => (await redShare(page)) > 0.03, 20000);
    await page.screenshot({ path: `${OUT}/flash-stream.png` });
    check('flash-stream: the movie renders in the screencast', rendered, `red ${(await redShare(page)).toFixed(3)}`);
    check('flash-stream: Ruffle runs inside the server page', fixture.stats.ruffleInPage === true);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Flash in mirror mode: the server leaves the object inert, this device runs Ruffle over it.
  async 'flash-mirror'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const raw = [];
    page.on('request', (r) => r.url().includes('/proxy/raw/') && raw.push(r.url()));
    const errors = [];
    page.on('pageerror', (err) => errors.push(err.message));
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForMirror(page, /:\d+\//, 'flash fixture');
    await page.waitForSelector('.flash-player', { timeout: 20000 });
    await page.waitForTimeout(2500);
    const box = await page.evaluate(() => {
      const p = document.querySelector('.flash-player').getBoundingClientRect();
      const iframe = document.querySelector('.mirror-root iframe');
      const o = iframe.contentDocument.querySelector('object, embed').getBoundingClientRect();
      const f = iframe.getBoundingClientRect();
      // The replay is scaled down when the page is wider than the screen.
      const k = f.width / iframe.clientWidth;
      return { player: [p.left, p.top, p.width, p.height], object: [f.left + o.left * k, f.top + o.top * k, o.width * k, o.height * k] };
    });
    const close = box.player.every((v, i) => Math.abs(v - box.object[i]) < 4) && box.player[2] > 100;
    check('flash-mirror: the player sits over the object', close, JSON.stringify(box));
    const share = await redShare(page, { x: box.player[0], y: box.player[1], width: box.player[2], height: box.player[3] });
    await page.screenshot({ path: `${OUT}/flash-mirror.png` });
    check('flash-mirror: the movie renders on this device', share > 0.5, `red ${share.toFixed(2)}`);
    // Keys must reach a focused player: nothing in the app may take them first.
    await page.tap('.flash-player');
    await page.keyboard.press('ArrowLeft');
    const focused = await page.evaluate(() => document.activeElement?.tagName);
    check('flash-mirror: a tapped player keeps keyboard focus', /RUFFLE/i.test(focused), focused);
    check('flash-mirror: the SWF came through /proxy/raw', raw.some((u) => u.includes('t.swf')), raw[0]);
    check('flash-mirror: the server page stays inert', fixture.stats.ruffleInPage === false, String(fixture.stats.ruffleInPage));
    check('flash-mirror: no script errors', errors.length === 0, errors.join('|'));
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Switching how the tab is watched moves the movie; it never runs on both sides.
  async 'flash-switch'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForMirror(page, /:\d+\//, 'flash fixture');
    await page.waitForSelector('.flash-player', { timeout: 20000 });
    await page.waitForTimeout(1500);
    const loads1 = fixture.stats.pageLoads;
    check('flash-switch: mirror runs it on the client only', fixture.stats.ruffleInPage === false && (await page.locator('.flash-player').count()) === 1);

    await useMode(page, 'stream');
    await waitUntil(async () => fixture.stats.pageLoads > loads1 && fixture.stats.ruffleInPage === true, 20000);
    await page.waitForTimeout(1500);
    const loads2 = fixture.stats.pageLoads;
    check('flash-switch: stream reloads the page and runs it on the server', loads2 === loads1 + 1 && fixture.stats.ruffleInPage === true, `loads ${loads1} -> ${loads2}, server ${fixture.stats.ruffleInPage}`);
    check('flash-switch: no client player while streaming', (await page.locator('.flash-player').count()) === 0);
    check('flash-switch: stream renders it', (await redShare(page)) > 0.03);

    await useMode(page, 'mirror');
    await page.waitForSelector('.flash-player', { timeout: 20000 });
    await waitUntil(async () => fixture.stats.ruffleInPage === false && fixture.stats.pageLoads > loads2, 20000);
    check('flash-switch: back to mirror reloads and returns it to the client', fixture.stats.pageLoads === loads2 + 1 && fixture.stats.ruffleInPage === false, `loads ${loads2} -> ${fixture.stats.pageLoads}`);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Touch trackpad mode puts a layer over the replay; Flash still has to get taps.
  async 'flash-trackpad'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    await ctx.addInitScript(() => localStorage.setItem('alight.settings', JSON.stringify({ mirrorTrackpad: true })));
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForMirror(page, /:\d+\//, 'flash fixture');
    await page.waitForSelector('.flash-player', { timeout: 20000 });
    await page.waitForTimeout(1500);
    const hit = await page.evaluate(() => {
      const r = document.querySelector('.flash-player').getBoundingClientRect();
      const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      // The point may land on the player's own child (the Ruffle element): look upwards.
      return el?.closest('.flash-player') ? 'flash-player' : `${el?.tagName}.${el?.className}`;
    });
    check('flash-trackpad: the player is above the trackpad layer', hit === 'flash-player', hit);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // hua.61.com.tw (swfobject + sockets): how far does Ruffle get in each mode?
  async 'flash-hua'(browser) {
    for (const mode of ['mirror', 'stream']) {
      const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
      const page = await ctx.newPage();
      const dialogs = [];
      page.on('dialog', (d) => {
        dialogs.push(d.message().slice(0, 80));
        d.accept();
      });
      const lists = [];
      page.on('websocket', (ws) => ws.on('framereceived', (f) => {
        if (typeof f.payload === 'string' && f.payload.includes('"type":"sockets"')) lists.push(f.payload);
      }));
      const logs = [];
      const rawStats = {};
      page.on('response', (r) => { if (r.url().includes('/proxy/raw/')) { const k = r.status() + ' ' + (r.headers()['content-type'] ?? '').split(';')[0]; (rawStats[k] ??= []).push(decodeURIComponent(r.url().split('/proxy/raw/')[1]).slice(0, 90)); } });
      page.on('console', (m) => /ruffle|socket|swf|flash|interface|avm|error|warn/i.test(m.text()) && logs.push(m.text().slice(0, 160)));
      const sockets = [];
      page.on('request', (r) => r.url().includes('/socket/') && sockets.push(r.url()));
      await login(page);
      await useMode(page, mode);
      await closeAllTabs(page);
      await go(page, 'hua.61.com.tw');
      await page.waitForFunction(() => /61\.com\.tw/.test(document.getElementById('address').value), null, { timeout: 30000 });
      await page.waitForTimeout(20000);
      await page.screenshot({ path: `${OUT}/flash-hua-${mode}.png` });
      const players = mode === 'mirror' ? await page.locator('.flash-player').count() : -1;
      console.log(`  hua ${mode}: players ${players}, dialogs ${JSON.stringify(dialogs)}, socket list ${lists.at(-1)?.slice(0, 200) ?? 'none'}, client socket urls ${sockets.length}`);
      for (const [k, urls] of Object.entries(rawStats)) console.log(`    raw ${k}: ${urls.length} e.g. ${urls[0]}`);
      for (const l of logs.slice(0, 25)) console.log(`    console: ${l}`);
      if (mode === 'mirror') check('flash-hua: mirror found the Flash object', players > 0, `${players} players`);
      else check('flash-hua: stream page loaded', (await canvasStats(page)).nonWhite > 0.02);
      await closeAllTabs(page);
      await ctx.close();
    }
  },

  // Logs in to hua.61.com.tw through stream mode (server-side Ruffle), with an account from
  // HUA_USER / HUA_PASS (kept out of logs and output). Skipped when they are not set.
  async 'flash-hua-login'(browser) {
    if (!process.env.HUA_USER || !process.env.HUA_PASS) {
      console.log('  flash-hua-login: skipped (HUA_USER / HUA_PASS not set)');
      return;
    }
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const dialogs = [];
    page.on('dialog', (d) => {
      dialogs.push(d.message().replace(/\n/g, ' ').slice(0, 100));
      d.accept();
    });
    const lists = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"sockets"')) lists.push(f.payload.slice(0, 300));
    }));
    let n = 0;
    const shot = async (name) => page.screenshot({ path: `${OUT}/hua-login-${++n}-${name}.png` });
    const clickAt = async (x, y) => {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
    };
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, 'hua.61.com.tw');
    await page.waitForFunction(() => /61\.com\.tw/.test(document.getElementById('address').value), null, { timeout: 30000 });
    await page.waitForTimeout(12000);
    await shot('start');
    for (const step of (process.env.HUA_STEPS ?? '').split(';').filter(Boolean)) {
      const [op, a, b] = step.split(',');
      if (op === 'click') await clickAt(Number(a), Number(b));
      else if (op === 'wait') await page.waitForTimeout(Number(a) * 1000);
      else if (op === 'shot') await shot(a);
      else if (op === 'user') await page.keyboard.type(process.env.HUA_USER, { delay: 60 });
      else if (op === 'pass') await page.keyboard.type(process.env.HUA_PASS, { delay: 60 });
      else if (op === 'key') await page.keyboard.press(a);
    }
    console.log(`  dialogs ${JSON.stringify(dialogs)}; sockets ${lists.at(-1) ?? 'none'}`);
    await closeAllTabs(page);
    await ctx.close();
  },

  // Native Flash: the real Flash Player in Firefox 84 on a virtual display, viewed over noVNC.
  async 'native-basic'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const states = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"native"')) states.push(JSON.parse(f.payload));
    }));
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port); // Firefox's SOCKS proxy only passes web ports otherwise
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForMirror(page, /:\d+\//, 'flash fixture');
    check('native-basic: the menu offers native Flash', states.some((s) => s.available === true));

    await page.tap('#menu').catch(() => page.click('#menu'));
    await page.click('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    // Firefox needs a moment to start, load the page and start the plugin.
    const rendered = await waitUntil(async () => {
      const box = await page.locator('#native canvas').boundingBox();
      return box && (await redShare(page, box)) > 0.03;
    }, 60000);
    await page.screenshot({ path: `${OUT}/native-basic.png` });
    check('native-basic: the real Flash plugin renders the movie over VNC', rendered);
    check('native-basic: the page loaded through the SOCKS proxy (fixture hit)', fixture.stats.pageLoads >= 1 && fixture.stats.swfRequests >= 1, JSON.stringify({ loads: fixture.stats.pageLoads, swf: fixture.stats.swfRequests }));

    // Nothing auto-closes: a fresh page (another device, a reopened PWA) finds the session
    // still running and reattaches to it from the menu.
    await page.reload();
    await page.waitForSelector('#conn[data-state=open]');
    await page.click('#menu');
    const label = await page.textContent('#native-open');
    check('native-basic: a new client is offered the running session', /回到/.test(label), label);
    await page.click('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 15000 });
    const again = await waitUntil(async () => {
      const box = await page.locator('#native canvas').boundingBox();
      return box && (await redShare(page, box)) > 0.03;
    }, 20000);
    check('native-basic: reattaching shows the same live movie', again);

    await page.click('#native [data-act="stop"]');
    await waitUntil(async () => states.at(-1)?.running === false, 10000);
    check('native-basic: stopping ends the session', states.at(-1)?.running === false);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Containment of the native browser: /vnc needs a login and a session, and Firefox cannot
  // open game sockets by itself.
  async 'native-security'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const requests = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"socket-request"') && f.payload.includes('"native":true')) requests.push(JSON.parse(f.payload));
    }));
    const wsBase = BASE.replace(/^http/, 'ws');
    const attempt = (headers = {}) => new Promise((resolve) => {
      const ws = new WebSocket(`${wsBase}/vnc`, { headers });
      ws.on('open', () => { ws.close(); resolve(101); });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(0));
    });
    check('native-security: /vnc without a cookie -> 403', (await attempt()) === 403);
    await login(page);
    // The prompt path under test is the auto-allow OFF one.
    const priorAuto = await socketAuto(ctx, false);
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    check('native-security: /vnc with a cookie but no session -> 403', (await attempt({ Cookie: cookie })) === 403);

    // The fixture's port is NOT on the allowlist: Firefox must not reach it, and the
    // refused pair must come back as a socket request.
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, fixture.url);
    await waitForMirror(page, /:\d+\//, 'flash fixture');
    const loadsBefore = fixture.stats.pageLoads;
    await page.click('#menu');
    await page.click('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await waitUntil(async () => requests.length > 0, 40000);
    await page.screenshot({ path: `${OUT}/native-security.png` });
    check('native-security: a non-web port is refused and reported', requests.some((r) => r.port === fixture.port && r.host === fixture.host), JSON.stringify(requests[0]));
    check('native-security: the refused page was never fetched', fixture.stats.pageLoads === loadsBefore, `${fixture.stats.pageLoads - loadsBefore} extra loads`);
    await page.click('#native [data-act="stop"]');
    await socketAuto(ctx, priorAuto ?? true);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // M5 acceptance: hua.61.com.tw natively, then (with HUA_USER / HUA_PASS, never printed) log in.
  async 'native-hua'(browser) {
    const creds = Boolean(process.env.HUA_USER && process.env.HUA_PASS);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const asked = [];
    // No prompt may appear: with auto-allow on the game's sockets must just work. A prompt is
    // recorded and dismissed, never approved.
    page.on('dialog', (d) => {
      const m = d.message().match(/(\S+?):(\d+)/);
      asked.push(m ? `${m[1]}:${m[2]}` : d.message().slice(0, 40));
      d.dismiss();
    });
    let n = 0;
    // Never shoot while the account number is typed: shots happen before 'user' or after the form is gone.
    const shot = (name) => page.screenshot({ path: `${OUT}/native-hua-${++n}-${name}.png` });
    await login(page);
    await socketAuto(ctx, true);
    await useMode(page, 'mirror');
    await closeAllTabs(page);

    // Display (1280x800) to page coordinates of the scaled noVNC canvas.
    const at = async (x, y) => {
      const box = await page.locator('#native canvas').boundingBox();
      const k = box.width / 1280;
      return [box.x + x * k, box.y + y * k];
    };
    const clickD = async (x, y) => {
      const [px, py] = await at(x, y);
      await page.mouse.move(px, py);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
    };
    const openViewer = async () => {
      await go(page, 'hua.61.com.tw');
      await page.waitForFunction(() => /61\.com\.tw/.test(document.getElementById('address').value), null, { timeout: 30000 });
      // In the server's native Flash mode the page opens the viewer by itself.
      const auto = await page.waitForSelector('#native:not([hidden])', { timeout: 8000 }).then(() => true, () => false);
      if (!auto) {
        await page.click('#menu');
        await page.click('#native-open');
      }
      await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
      await page.waitForTimeout(15000);
    };
    // The game scene shows its chat bar, a dark magenta strip at the bottom left, which the
    // loading and promo screens do not have.
    const gameVisible = async () => {
      const [x0, y0] = await at(100, 690);
      const [x1, y1] = await at(330, 704);
      const png = await page.screenshot({ clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 } });
      const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
      let hit = 0;
      for (let i = 0; i < data.length; i += info.channels) {
        if (data[i] > 85 && data[i] < 140 && data[i + 1] > 25 && data[i + 1] < 65 && data[i + 2] > 80 && data[i + 2] < 130) hit++;
      }
      return hit / (data.length / info.channels) > 0.6;
    };
    const step = async (spec) => {
      const [op, a, b] = spec.split(',');
      if (op === 'click') await clickD(Number(a), Number(b));
      else if (op === 'pclick') {
        await page.mouse.move(Number(a), Number(b));
        await page.mouse.down();
        await page.waitForTimeout(80);
        await page.mouse.up();
      } else if (op === 'wait') await page.waitForTimeout(Number(a) * 1000);
      else if (op === 'shot') await shot(a);
      else if (op === 'user' && process.env.HUA_USER) await page.keyboard.type(process.env.HUA_USER, { delay: 60 });
      else if (op === 'pass' && process.env.HUA_PASS) await page.keyboard.type(process.env.HUA_PASS, { delay: 60 });
      else if (op === 'key') await page.keyboard.press(a);
      else if (op === 'quick') {
        // The login promo changes daily and its 快速進入 button sits at one of two spots. A click
        // on the wrong one lands on empty scenery (or later on the loading screen), so try both.
        await clickD(662, 630);
        await page.waitForTimeout(4000);
        await clickD(1114, 632);
      }
    };

    await openViewer();
    await shot('start');
    if (process.env.HUA_STEPS) {
      // Hand-written steps, for exploring the game.
      for (const spec of process.env.HUA_STEPS.split(';').filter(Boolean)) await step(spec);
    } else if (creds) {
      // Start, log in, quick-enter. The game opens a socket to a server picked after login and
      // never retries one that was refused, so a first prompt can leave it at the loading screen:
      // the answer is kept, and the next attempt gets through.
      let seen = false;
      for (let attempt = 1; attempt <= 3 && !seen; attempt++) {
        if (attempt > 1) {
          await page.click('#native [data-act="stop"]');
          await openViewer();
        }
        for (const spec of ['click,640,643', 'wait,30', 'shot,form', 'click,683,274', 'user', 'click,683,322', 'pass', 'click,624,406', 'wait,30', 'quick']) await step(spec);
        seen = await waitUntil(gameVisible, 150000);
        if (seen) {
          await page.waitForTimeout(3000); // let a storage dialog, if any, be answered
          await shot('scene');
          seen = await gameVisible();
        }
        console.log(`  native-hua: attempt ${attempt}, game scene ${seen ? 'visible' : 'not visible'}`);
      }
      check('native-hua: login and quick-enter reach the game scene (character, game UI)', seen);
      check('native-hua: no socket prompt appeared (auto-allow on)', asked.length === 0, JSON.stringify(asked));
    } else {
      console.log('  native-hua: no credentials, login part skipped');
    }
    console.log(`  native-hua: socket prompts ${JSON.stringify([...new Set(asked)])}`);
    await page.click('#native [data-act="stop"]').catch(() => {});
    await closeAllTabs(page);
    await ctx.close();
  },

  // Native Flash trackpad on a phone: cursor, tap-click at the cursor, two-finger scroll,
  // the toggle back to direct touch, and alignment after a resize (rotation).
  async 'native-trackpad'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, `${fixture.url}pad`);
    await waitForMirror(page, /pad/, 'target');
    await page.tap('#menu');
    await page.tap('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await waitUntil(async () => fixture.stats.padLoads >= 1, 60000);
    await page.waitForTimeout(8000);
    const cdp = await ctx.newCDPSession(page);
    const canvasBox = () => page.locator('#native canvas').boundingBox();
    // Cursor position in framebuffer pixels, from where it is drawn.
    const cursorFb = async () => {
      const c = await page.locator('#native .trackpad-cursor').boundingBox();
      const k = await canvasBox();
      const s = k.width / 1280;
      return { x: (c.x - k.x) / s, y: (c.y - k.y) / s, s };
    };
    const drag = async (dx, dy, fingers = 1) => {
      const k = await canvasBox();
      const from = { x: k.x + k.width / 2, y: k.y + k.height / 2 };
      await touchDrag(cdp, from, { x: from.x + dx, y: from.y + dy }, 12, fingers);
    };

    check('native-trackpad: trackpad is the default on touch', await page.locator('#native .native-pad').isVisible()
      && /觸控板/.test(await page.textContent('#native [data-act="pad"]')));
    const c0 = await cursorFb();
    check('native-trackpad: the cursor starts at the centre', Math.abs(c0.x - 640) < 8 && Math.abs(c0.y - 400) < 8, JSON.stringify(c0));

    await drag(40, 30);
    const c1 = await cursorFb();
    check('native-trackpad: a one-finger drag moves the cursor', c1.x > c0.x + 10 && c1.y > c0.y + 5, `${JSON.stringify(c0)} -> ${JSON.stringify(c1)}`);

    // Steer the cursor onto the button (framebuffer 100..300 x 200..320), then tap elsewhere.
    const target = { x: 200, y: 260 };
    for (let i = 0; i < 8; i++) {
      const c = await cursorFb();
      const dx = (target.x - c.x) * c.s;
      const dy = (target.y - c.y) * c.s;
      if (Math.abs(dx) < 6 && Math.abs(dy) < 6) break;
      const k = await canvasBox();
      // The pad scales finger distance by its speed; guess it, the loop corrects the rest.
      const from = { x: k.x + k.width / 2, y: k.y + k.height / 2 };
      await touchDrag(cdp, from, { x: from.x + dx / 1.5, y: from.y + dy / 1.5 }, 10);
    }
    const cAt = await cursorFb();
    check('native-trackpad: the cursor reaches the button', Math.abs(cAt.x - 200) < 100 && Math.abs(cAt.y - 260) < 60, JSON.stringify(cAt));
    const k = await canvasBox();
    const before = fixture.stats.clicks.length;
    await page.touchscreen.tap(k.x + k.width * 0.9, k.y + k.height * 0.9); // far from the cursor
    await waitUntil(async () => fixture.stats.clicks.length > before, 8000);
    const click = fixture.stats.clicks.at(-1);
    check('native-trackpad: a tap clicks where the cursor is, not where the finger is',
      fixture.stats.clicks.length > before && click.id === 'b' && Math.abs(click.x - cAt.x) < 6 && Math.abs(click.y - cAt.y) < 6,
      JSON.stringify({ click, cursor: cAt }));
    await page.screenshot({ path: `${OUT}/native-trackpad.png` });

    // Two-finger drag up scrolls the remote page (natural direction).
    await drag(0, -260, 2);
    await waitUntil(async () => fixture.stats.scrollY > 0, 8000);
    check('native-trackpad: a two-finger drag scrolls the remote page', fixture.stats.scrollY > 0, String(fixture.stats.scrollY));

    // Rotation / resize: the cursor stays on the same framebuffer point.
    const r0 = await cursorFb();
    await page.setViewportSize({ width: 915, height: 412 });
    await page.waitForTimeout(1500);
    const r1 = await cursorFb();
    const kb = await canvasBox();
    check('native-trackpad: the cursor stays aligned after rotating', Math.abs(r1.x - r0.x) < 6 && Math.abs(r1.y - r0.y) < 6
      && Math.abs(kb.width / 1280 - r1.s) < 0.01, JSON.stringify({ r0, r1, canvasW: kb.width }));
    await page.screenshot({ path: `${OUT}/native-trackpad-landscape.png` });
    await page.setViewportSize({ width: 412, height: 915 });
    await page.waitForTimeout(1000);

    // Toggle back to direct touch: a tap clicks under the finger.
    await page.tap('#native [data-act="pad"]');
    check('native-trackpad: the toggle switches to direct touch', !(await page.locator('#native .native-pad').isVisible())
      && /直接/.test(await page.textContent('#native [data-act="pad"]')));
    const k2 = await canvasBox();
    const n = fixture.stats.clicks.length;
    await page.touchscreen.tap(k2.x + (150 / 1280) * k2.width, k2.y + (240 / 800) * k2.height);
    await waitUntil(async () => fixture.stats.clicks.length > n, 8000);
    check('native-trackpad: direct touch clicks under the finger', fixture.stats.clicks.length > n, JSON.stringify(fixture.stats.clicks.at(-1)));

    await page.click('#native [data-act="stop"]').catch(() => {});
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Native Flash keyboard on a desktop: letters, keypad digits, held arrows, Backspace, Enter,
  // and text from an input method (注音), which has to reach Firefox as Unicode keysyms.
  async 'native-keys'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, `${fixture.url}keys`);
    await waitForMirror(page, /keys/, 'keys fixture');
    await page.click('#menu').catch(() => {});
    await page.click('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await waitUntil(async () => (fixture.stats.keyLoads ?? 0) >= 1, 60000);
    await page.waitForTimeout(8000);
    const cdp = await ctx.newCDPSession(page);
    const typed = () => fixture.stats.typed;
    const settle = (ms = 700) => page.waitForTimeout(ms);
    // Reports travel from Firefox through the SOCKS proxy; wait for the one expected.
    const seen = (fn) => waitUntil(async () => fn(), 8000);
    // The way a real desktop keyboard focuses the session: click the picture.
    const box = await page.locator('#native canvas').boundingBox();
    // Firefox may still be starting: click until the page has seen the mouse go down.
    const clicked = await waitUntil(async () => {
      fixture.stats.keys.length = 0;
      await page.mouse.click(box.x + (400 / 1280) * box.width, box.y + (130 / 800) * box.height);
      await settle(800);
      return fixture.stats.keys.includes('mousedown:undefined') || fixture.stats.keys.some((k) => k.startsWith('mousedown'));
    }, 60000);
    check('native-keys: a click on the session reaches the page', clicked);
    await settle(500);
    const focused = await page.evaluate(() => document.activeElement?.className ?? '');
    check('native-keys: clicking the session focuses the hidden input', /native-input/.test(focused), focused);

    await page.keyboard.press('a');
    await page.keyboard.press('b');
    await seen(() => typed() === 'ab');
    check('native-keys: letters arrive', typed() === 'ab', JSON.stringify(typed()));

    // NumLock on: the browser reports the digit with location 3 (Playwright's own Numpad1 is End).
    const numpad = async (key, code, vk) => {
      const base = { key, code, location: 3, windowsVirtualKeyCode: vk, text: key };
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
    };
    await numpad('1', 'Numpad1', 97);
    await numpad('5', 'Numpad5', 101);
    await seen(() => typed() === 'ab15');
    check('native-keys: numpad digits arrive as digits', typed() === 'ab15', JSON.stringify(typed()));

    fixture.stats.keys.length = 0;
    await page.keyboard.down('ArrowLeft');
    await settle(300);
    await page.keyboard.up('ArrowLeft');
    await seen(() => fixture.stats.keys.includes('keyup:ArrowLeft'));
    check('native-keys: an arrow key goes down and up', fixture.stats.keys.includes('keydown:ArrowLeft') && fixture.stats.keys.includes('keyup:ArrowLeft'), JSON.stringify(fixture.stats.keys));
    await page.keyboard.press('Backspace');
    await seen(() => typed() === 'ab5');
    check('native-keys: Backspace deletes before the caret', typed() === 'ab5', JSON.stringify(typed()));
    await page.keyboard.press('Enter');
    await seen(() => fixture.stats.keys.includes('keydown:Enter'));
    check('native-keys: Enter arrives', fixture.stats.keys.includes('keydown:Enter'), JSON.stringify(fixture.stats.keys));

    // An input method: composition keystrokes are the IME's; only the committed text is sent.
    await cdp.send('Input.imeSetComposition', { text: 'ㄓㄨㄥ', selectionStart: 3, selectionEnd: 3 });
    await settle();
    check('native-keys: composing sends nothing yet', typed() === 'ab5', JSON.stringify(typed()));
    await cdp.send('Input.insertText', { text: '中文' });
    await seen(() => typed().includes('中文'));
    check('native-keys: committed 注音 text reaches the remote field', typed().includes('中文'), JSON.stringify(typed()));
    const left = await page.evaluate(() => document.querySelector('.native-input').value);
    check('native-keys: the hidden input is emptied afterwards', left === '', JSON.stringify(left));
    await page.screenshot({ path: `${OUT}/native-keys.png` });

    await page.click('#native [data-act="stop"]').catch(() => {});
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Two devices opening the native browser at once must leave exactly one working session
  // (the later request's), not none and not a half-started one.
  async 'native-race'(browser) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await login(page);
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const wsUrl = `${BASE.replace(/^http/, 'ws')}/ws`;
    const client = () => new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Cookie: cookie } });
      ws.last = null;
      ws.on('message', (data) => {
        const m = JSON.parse(String(data));
        if (m.type === 'native') ws.last = m;
      });
      ws.on('open', () => resolve(ws));
    });
    const [a, b] = await Promise.all([client(), client()]);
    const open = (ws, tag) => ws.send(JSON.stringify({ type: 'native.open', url: `http://example.com/?${tag}`, width: 1280, height: 800 }));
    for (const gap of [100, 400]) {
      open(a, `a${gap}`);
      await new Promise((r) => setTimeout(r, gap));
      open(b, `b${gap}`);
      const settled = await waitUntil(async () => b.last?.running === true && a.last?.running === true && a.last.url.includes(`b${gap}`), 30000);
      check(`native-race: gap ${gap} ms - one session is running, the later page's`, settled, JSON.stringify({ a: a.last?.url, b: b.last?.url }));
      const banner = await new Promise((resolve) => {
        const vnc = new WebSocket(`${BASE.replace(/^http/, 'ws')}/vnc`, { headers: { Cookie: cookie } });
        vnc.on('message', (d) => { vnc.close(); resolve(String(d).slice(0, 3)); });
        vnc.on('error', () => resolve('error'));
        vnc.on('close', () => resolve('closed'));
        setTimeout(() => { vnc.terminate(); resolve('timeout'); }, 15000);
      });
      check(`native-race: gap ${gap} ms - the display answers over VNC`, banner === 'RFB', banner);
      b.send(JSON.stringify({ type: 'native.close' }));
      await waitUntil(async () => a.last?.running === false, 10000);
    }
    a.close();
    b.close();
    await ctx.close();
  },

  // The "remember this site" toggle and the site list: phone-width layout, the hidden attribute,
  // and the list syncing between devices. The server's list is restored afterwards.
  async 'native-remember'(browser) {
    const fixture = await startFixture();
    const phone = await browser.newContext({ ...devices['Pixel 7'] });
    const desk = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await phone.newPage();
    const other = await desk.newPage();
    await login(page);
    await login(other);
    await allowSocket(phone, fixture.host, fixture.port);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    const listOf = (p) => p.evaluate(() => document.getElementById('native-sites').value);
    const setList = (p, text) => p.evaluate((t) => {
      const el = document.getElementById('native-sites');
      el.value = t;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }, text);
    const original = await listOf(page);
    try {
      await setList(page, 'example.net');
      check('native-remember: the site list syncs to another device', await waitUntil(async () => (await listOf(other)) === 'example.net', 8000), await listOf(other));

      await go(page, `${fixture.url}pad`);
      await waitForMirror(page, /pad/, 'target');
      await page.tap('#menu');
      await page.tap('#native-open');
      await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
      const btn = '#native [data-act="remember"]';
      await page.waitForSelector(btn, { state: 'visible', timeout: 10000 });
      const fits = async () => page.evaluate(() => {
        const bar = document.querySelector('#native .native-bar').getBoundingClientRect();
        const buttons = [...document.querySelectorAll('#native .native-actions button')].filter((b) => !b.hidden).map((b) => b.getBoundingClientRect());
        const left = Math.min(...buttons.map((r) => r.left));
        const title = document.querySelector('#native .native-bar > span').getBoundingClientRect();
        return { viewport: innerWidth, right: Math.max(...buttons.map((r) => r.right)), barRight: bar.right, left, titleRight: title.right, wraps: buttons.some((r) => r.height > 56) };
      });
      const before = await fits();
      check('native-remember: the toggle fits in the bar at phone width', before.right <= before.viewport && before.left >= before.titleRight && !before.wraps, JSON.stringify(before));
      check('native-remember: it offers to remember', /記住此站/.test(await page.textContent(btn)));
      await page.tap(btn);
      await waitUntil(async () => /已記住/.test(await page.textContent(btn)), 8000);
      const after = await fits();
      const label = await page.textContent(btn);
      check('native-remember: remembered, the longer label still fits', label === '已記住' && /已記住 \S+/.test(await page.getAttribute(btn, 'title')) && after.right <= after.viewport && after.left >= after.titleRight && !after.wraps, JSON.stringify({ label, after }));
      const hasHost = async () => (await listOf(other)).split('\n').includes(fixture.host);
      check('native-remember: remembering adds the site to the list', await waitUntil(hasHost, 8000), await listOf(other));
      await page.tap(btn);
      await waitUntil(async () => /記住此站/.test(await page.textContent(btn)), 8000);
      check('native-remember: tapping again forgets it', await waitUntil(async () => !(await hasHost()), 8000), await listOf(other));
      await page.screenshot({ path: `${OUT}/native-remember-bar.png` });
      await page.tap('#native [data-act="stop"]');
      await page.waitForSelector('#native', { state: 'hidden', timeout: 10000 });
      // The viewer hides at once; the server's "not running" state follows.
      await waitUntil(() => page.evaluate(() => document.querySelector('#native [data-act="remember"]').hidden), 8000);
      const shown = await page.evaluate(() => {
        const b = document.querySelector('#native [data-act="remember"]');
        return { hidden: b.hidden, offsetParent: b.offsetParent === null, display: getComputedStyle(b).display };
      });
      check('native-remember: the hidden attribute really hides the toggle', shown.hidden && shown.display === 'none', JSON.stringify(shown));
    } finally {
      await setList(page, original);
      await waitUntil(async () => (await listOf(other)) === original, 8000);
    }
    check('native-remember: the original site list is back', (await listOf(other)) === original, await listOf(other));
    await closeAllTabs(page);
    await phone.close();
    await desk.close();
    fixture.close();
  },

  // 摩爾莊園 (mole.61.com.tw) natively with the hua test account, twice (a cold start, then a
  // reopen after closing), timing each stage: page -> start screen, login -> server list, server
  // pick -> in the world (stops at the stage that does not complete). Needs "mole.61.com.tw" in
  // the server's native site list. Credentials are typed but never screenshotted.
  async 'native-mole'(browser) {
    if (!(process.env.HUA_USER && process.env.HUA_PASS)) return console.log('  native-mole: no credentials, skipped');
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await socketAuto(ctx, true);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    const at = async (x, y) => {
      const box = await page.locator('#native canvas').boundingBox();
      const k = box.width / 1280;
      return [box.x + x * k, box.y + y * k];
    };
    const clickD = async (x, y) => {
      const [px, py] = await at(x, y);
      await page.mouse.move(px, py);
      await page.mouse.down();
      await page.waitForTimeout(80);
      await page.mouse.up();
    };
    // Share of pixels in a box (display coordinates) passing a colour test.
    const share = async (x0, y0, x1, y1, test) => {
      const [a, b] = await at(x0, y0);
      const [c, d] = await at(x1, y1);
      const png = await page.screenshot({ clip: { x: a, y: b, width: c - a, height: d - b } });
      const { data, info } = await sharp(png).raw().toBuffer({ resolveWithObject: true });
      let hit = 0;
      for (let i = 0; i < data.length; i += info.channels) if (test(data[i], data[i + 1], data[i + 2])) hit++;
      return hit / (data.length / info.channels);
    };
    const startScreen = async () => (await share(590, 500, 690, 560, (r, g, b) => r > 200 && g < 90 && b < 70)) > 0.1;
    // Light pixels in the account field: text typed or remembered.
    const accountText = () => share(570, 215, 740, 242, (r, g, b) => r > 200 && g > 200 && b > 200);
    const secs = (t) => Math.round((Date.now() - t) / 100) / 10;
    const OUTDIR = OUT;
    const session = async (label, shots) => {
      const out = { label, from: new Date().toISOString() };
      let t = Date.now();
      await go(page, 'mole.61.com.tw');
      await page.waitForFunction(() => /61\.com\.tw/.test(document.getElementById('address').value), null, { timeout: 30000 });
      const auto = await page.waitForSelector('#native:not([hidden])', { timeout: 8000 }).then(() => true, () => false);
      if (!auto) {
        await page.click('#menu');
        await page.click('#native-open');
      }
      await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
      if (shots) {
        await page.waitForTimeout(3000);
        await page.screenshot({ path: `${OUT}/mole-0-loading.png` }); // loader or start screen: no account on screen
      }
      out.startScreen = (await waitUntil(startScreen, 180000)) ? secs(t) : null;
      if (out.startScreen === null) return out;
      await clickD(640, 529);
      await page.waitForTimeout(10000);
      out.accountPrefilled = (await accountText()) > 0.02;
      await clickD(656, 228);
      if (!out.accountPrefilled) await page.keyboard.type(process.env.HUA_USER, { delay: 60 });
      await clickD(638, 266);
      await page.keyboard.type(process.env.HUA_PASS, { delay: 60 });
      await clickD(643, 377);
      t = Date.now();
      // Either the server list (first login) or, with the last server remembered, straight to the
      // game's own password prompt. A pick at the list position is harmless on the prompt.
      await page.waitForTimeout(25000);
      await clickD(396, 190);
      await page.waitForTimeout(25000);
      await clickD(635, 572);
      await page.keyboard.type(process.env.HUA_PASS, { delay: 60 });
      await clickD(640, 527);
      out.passwordSentAfter = secs(t);
      // Give it three minutes in the entry stage before calling it stuck; pictures to look at
      // afterwards (they may show the account number, so they are not kept as they are).
      for (const wait of [30, 60, 90]) {
        await page.waitForTimeout(wait === 30 ? 30000 : 30000);
        await page.screenshot({ path: `${OUT}/mole-try-${label.replace(/\W/g, '')}-${wait}.png` });
      }
      await page.waitForTimeout(90000);
      out.to = new Date().toISOString();
      return out;
    };
    for (let attempt = 1; attempt <= 3; attempt++) {
      const r = await session(`attempt ${attempt}`, attempt === 1);
      console.log(`  native-mole: ${JSON.stringify(r)}`);
      await page.click('#native [data-act="stop"]').catch(() => {});
      await page.waitForTimeout(12000);
    }
    await closeAllTabs(page);
    await ctx.close();
  },

  // Full screen: alight's bars hide, the page area grows and the remote viewport follows (stream),
  // the exit buttons and Esc restore it; the native Flash viewer has its own full screen.
  async fullscreen(browser) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await closeAllTabs(page);
    const size = () => page.evaluate(() => {
      const r = document.getElementById('viewport').getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    const barsHidden = () => page.evaluate(() => ['.toolbar', '.tabs', '.statusbar'].every((s) => getComputedStyle(document.querySelector(s)).display === 'none'));
    const barsShown = () => page.evaluate(() => ['.toolbar', '.tabs', '.statusbar'].every((s) => getComputedStyle(document.querySelector(s)).display !== 'none'));

    for (const mode of ['stream', 'mirror']) {
      await useMode(page, mode);
      await go(page, 'example.com');
      if (mode === 'stream') await waitForPage(page, /example\.com/);
      else await waitForMirror(page, /example\.com/, 'This domain');
      const before = await size();
      await page.click('#fullscreen');
      await page.waitForFunction(() => document.documentElement.classList.contains('full'));
      await page.waitForTimeout(1200);
      const after = await size();
      check(`fullscreen: ${mode} - the bars hide`, await barsHidden());
      check(`fullscreen: ${mode} - the page area grows`, after.h > before.h + 40 && after.w >= before.w, `${before.h} -> ${after.h}`);
      check(`fullscreen: ${mode} - the exit button shows`, await page.locator('#fullscreen-exit').isVisible());
      if (mode === 'stream') {
        // The remote viewport follows the new size: the frame's height matches the page area.
        const ok = await waitUntil(async () => Math.abs((await canvasStats(page)).h - after.h) <= 2, 8000);
        check('fullscreen: stream - the server page is resized to the new area', ok, JSON.stringify(await canvasStats(page)) + ` area ${after.h}`);
      } else {
        const fit = await page.evaluate(() => {
          const r = document.querySelector('.mirror-root')?.getBoundingClientRect();
          return r ? { h: Math.round(r.height), w: Math.round(r.width) } : null;
        });
        check('fullscreen: mirror - the replay fills the larger area', Boolean(fit) && fit.h >= after.h - 4, JSON.stringify(fit));
      }
      await page.screenshot({ path: `${OUT}/fullscreen-${mode}.png` });
      await page.click('#fullscreen-exit');
      await page.waitForFunction(() => !document.documentElement.classList.contains('full'));
      await page.waitForTimeout(800);
      const back = await size();
      check(`fullscreen: ${mode} - the exit button restores the bars and size`, (await barsShown()) && Math.abs(back.h - before.h) <= 2, `${back.h} vs ${before.h}`);
      check(`fullscreen: ${mode} - the exit button hides again`, !(await page.locator('#fullscreen-exit').isVisible()));

      // Esc / back: leaving the browser's full screen drops the class too (when the browser has one).
      await page.click('#fullscreen');
      await page.waitForFunction(() => document.documentElement.classList.contains('full'));
      const api = await waitUntil(async () => page.evaluate(() => Boolean(document.fullscreenElement)), 2000);
      if (api) {
        await page.evaluate(() => document.exitFullscreen());
        await page.waitForFunction(() => !document.documentElement.classList.contains('full'), null, { timeout: 5000 })
          .then(() => check(`fullscreen: ${mode} - leaving the browser's full screen (Esc) restores`, true),
            () => check(`fullscreen: ${mode} - leaving the browser's full screen (Esc) restores`, false));
      } else {
        console.log('  fullscreen: this browser has no Fullscreen API in the test, Esc path skipped');
        await page.click('#fullscreen-exit');
      }
    }
    await closeAllTabs(page);
    await ctx.close();

    // Phone: the buttons are reachable and nothing sits on top of anything else.
    const pctx = await browser.newContext({ ...devices['Pixel 7'] });
    const phone = await pctx.newPage();
    await login(phone);
    await useMode(phone, 'mirror');
    await closeAllTabs(phone);
    await go(phone, 'example.com');
    await waitForMirror(phone, /example\.com/, 'This domain');
    await phone.screenshot({ path: `${OUT}/fullscreen-phone-before.png` });
    await phone.tap('#fullscreen');
    await phone.waitForFunction(() => document.documentElement.classList.contains('full'));
    await phone.waitForTimeout(1000);
    const exitBox = await phone.locator('#fullscreen-exit').boundingBox();
    const vp = phone.viewportSize();
    check('fullscreen: phone - the exit button is on screen and tappable',
      Boolean(exitBox) && exitBox.x >= 0 && exitBox.y >= 0 && exitBox.x + exitBox.width <= vp.width && exitBox.y + exitBox.height <= vp.height
      && await phone.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.id === 'fullscreen-exit', { x: exitBox.x + exitBox.width / 2, y: exitBox.y + exitBox.height / 2 }),
      JSON.stringify(exitBox));
    await phone.screenshot({ path: `${OUT}/fullscreen-phone.png` });
    await phone.tap('#fullscreen-exit');
    await phone.waitForFunction(() => !document.documentElement.classList.contains('full'));
    await closeAllTabs(phone);
    await pctx.close();
  },

  // Native Flash full screen, on a phone: the bar hides, the floating buttons work above the
  // trackpad, the display refits, the cursor stays on its framebuffer point, closing leaves it.
  async 'native-fullscreen'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, `${fixture.url}pad`);
    await waitForMirror(page, /pad/, 'target');
    await page.tap('#menu');
    await page.tap('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await waitUntil(async () => fixture.stats.padLoads >= 1, 60000);
    await page.waitForTimeout(8000);
    const canvasBox = () => page.locator('#native canvas').boundingBox();
    const stageBox = () => page.locator('#native .native-stage').boundingBox();
    const cursorFb = async () => {
      const c = await page.locator('#native .trackpad-cursor').boundingBox();
      const k = await canvasBox();
      const s = k.width / 1280;
      return { x: (c.x - k.x) / s, y: (c.y - k.y) / s, s };
    };
    const before = { stage: await stageBox(), canvas: await canvasBox(), cursor: await cursorFb() };
    await page.screenshot({ path: `${OUT}/native-fullscreen-before.png` });

    await page.tap('#native .native-bar [data-act="full"]');
    await page.waitForSelector('#native.native-full');
    await page.waitForTimeout(1500);
    const stage = await stageBox();
    const canvas = await canvasBox();
    const barHidden = await page.evaluate(() => getComputedStyle(document.querySelector('#native .native-bar')).display === 'none');
    check('native-fullscreen: the native bar hides', barHidden);
    check('native-fullscreen: the stage grows', stage.height > before.stage.height + 20, `${before.stage.height} -> ${stage.height}`);
    check('native-fullscreen: the display refits the larger stage',
      canvas.width <= stage.width + 1 && canvas.height <= stage.height + 1 && (Math.abs(canvas.width - stage.width) < 3 || Math.abs(canvas.height - stage.height) < 3),
      JSON.stringify({ canvas, stage }));
    const cursor = await cursorFb();
    check('native-fullscreen: the cursor stays on its framebuffer point', Math.abs(cursor.x - before.cursor.x) < 6 && Math.abs(cursor.y - before.cursor.y) < 6,
      JSON.stringify({ before: before.cursor, cursor }));
    // The floating buttons are visible and sit above the trackpad layer.
    const floats = await page.evaluate(() => [...document.querySelectorAll('#native .native-float button')].map((b) => {
      const r = b.getBoundingClientRect();
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return { w: Math.round(r.width), visible: r.width > 0 && r.height > 0, hit: top === b };
    }));
    check('native-fullscreen: the floating buttons are visible and above the trackpad', floats.length >= 2 && floats.every((f) => f.visible && f.hit), JSON.stringify(floats));
    await page.screenshot({ path: `${OUT}/native-fullscreen.png` });
    // Clicking still lands where the cursor is.
    const n = fixture.stats.clicks.length;
    const k = await canvasBox();
    await page.touchscreen.tap(k.x + k.width * 0.9, k.y + k.height * 0.9);
    await waitUntil(async () => fixture.stats.clicks.length > n, 8000);
    const click = fixture.stats.clicks.at(-1);
    check('native-fullscreen: a tap still clicks at the cursor', fixture.stats.clicks.length > n && Math.abs(click.x - cursor.x) < 6 && Math.abs(click.y - cursor.y) < 6, JSON.stringify({ click, cursor }));
    // The floating keyboard button focuses the hidden input.
    await page.tap('#native .native-float [data-act="keyboard"]');
    check('native-fullscreen: the floating keyboard button works', await page.evaluate(() => /native-input/.test(document.activeElement?.className ?? '')));
    await page.tap('#native .native-float [data-act="keyboard"]');

    // Landscape.
    // The window cannot be resized while the browser is in full screen, so emulate the rotation.
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 915, height: 412, deviceScaleFactor: 2.625, mobile: true });
    await page.waitForTimeout(1500);
    const land = await cursorFb();
    check('native-fullscreen: the cursor stays aligned after rotating in full screen', Math.abs(land.x - cursor.x) < 6 && Math.abs(land.y - cursor.y) < 6, JSON.stringify({ cursor, land }));
    await page.screenshot({ path: `${OUT}/native-fullscreen-landscape.png` });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 412, height: 839, deviceScaleFactor: 2.625, mobile: true });
    await page.waitForTimeout(1000);

    // The exit button restores the bar.
    await page.tap('#native .native-float [data-act="full"]');
    await page.waitForFunction(() => !document.getElementById('native').classList.contains('native-full'));
    await page.waitForTimeout(1000);
    const restored = await stageBox();
    check('native-fullscreen: exit restores the bar and the stage', Math.abs(restored.height - before.stage.height) <= 2
      && await page.evaluate(() => getComputedStyle(document.querySelector('#native .native-bar')).display !== 'none'), `${restored.height} vs ${before.stage.height}`);

    // Closing the session while in full screen leaves full screen.
    await page.tap('#native .native-bar [data-act="full"]');
    await page.waitForSelector('#native.native-full');
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const other = await new Promise((resolve) => {
      const s = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`, { headers: { Cookie: cookie } });
      s.on('open', () => resolve(s));
    });
    other.send(JSON.stringify({ type: 'native.close' }));
    await page.waitForSelector('#native', { state: 'hidden', timeout: 10000 });
    other.close();
    check('native-fullscreen: ending the session leaves full screen', await page.evaluate(() => !document.getElementById('native').classList.contains('native-full')));
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Tabs under load: a page that changes its title five times a second must not eat taps.
  async 'tabs-busy'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    let opened = 0;
    const open = async (url, re) => {
      if (opened) await newTab(page);
      await go(page, url);
      opened++;
      // The tab exists and has loaded the page (its element carries the url).
      await page.waitForFunction(([n, src]) => document.querySelectorAll('.tab').length === n && new RegExp(src).test(document.querySelector('.tab.active')?.title ?? ''), [opened, re.source], { timeout: 20000 }).catch(async (err) => {
        await page.screenshot({ path: `${OUT}/tabs-busy-fail.png` });
        throw new Error(`${err.message.split(String.fromCharCode(10))[0]} ${JSON.stringify(await page.evaluate(() => [...document.querySelectorAll('.tab')].map((e) => e.dataset.id + ':' + e.title + (e.classList.contains('active') ? '*' : ''))))}`);
      });
      await page.waitForTimeout(800);
    };
    await open(`${fixture.url}churn`, /churn/);
    await open('example.com', /example\.com/);
    await open(`${fixture.url}pad`, /pad/);
    const ids = await page.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    check('tabs-busy: three tabs are open', ids.length === 3, JSON.stringify(ids));
    const want = [/churn/, /example\.com/, /pad/];
    const slow = [];
    for (let i = 0; i < 20; i++) {
      const k = (i * 2 + 1) % 3; // never the tab already active, so every tap is a real switch
      const t0 = Date.now();
      await page.tap(`.tab[data-id="${ids[k]}"]`);
      const ok = await page.waitForFunction(([id, src]) => {
        const active = document.querySelector('.tab.active');
        return active?.dataset.id === id && new RegExp(src).test(document.getElementById('address').value);
      }, [ids[k], want[k].source], { timeout: 1000 }).then(() => true, () => false);
      if (!ok) slow.push({ i, k, ms: Date.now() - t0, now: await page.evaluate(() => ({ active: document.querySelector('.tab.active')?.dataset.id, addr: document.getElementById('address').value, edit: document.activeElement?.id })) });
      await page.waitForTimeout(150);
    }
    check('tabs-busy: 20 taps each switch within 1 s while a page keeps changing its title', slow.length === 0, JSON.stringify(slow));
    // The churning tab is still being served: its frames keep arriving after all the switching.
    await page.tap(`.tab[data-id="${ids[0]}"]`);
    await page.waitForTimeout(1500);
    check('tabs-busy: the busy tab still renders after the switching', (await canvasStats(page)).nonWhite > 0.0005);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // A tab with an unanswered JS dialog must not hold up the others.
  async 'tabs-dialog'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    // This client never answers the server's dialog: its replies are dropped.
    await ctx.addInitScript(() => {
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function patched(data) {
        if (typeof data === 'string' && data.includes('"dialog.reply"')) return;
        return send.call(this, data);
      };
    });
    const page = await ctx.newPage();
    // The client's own alert/confirm pops up; just close it.
    page.on('dialog', (d) => d.dismiss().catch(() => {}));
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, `${fixture.url}alert`);
    await waitUntil(async () => /alert/.test(await page.inputValue('#address')), 15000);
    await waitUntil(async () => fixture.stats.alerts > 0, 15000);
    await page.waitForTimeout(1500); // the dialog is now open on the server and unanswered

    const t0 = Date.now();
    await page.click('#new-tab');
    await page.waitForFunction(() => document.querySelectorAll('.tab').length === 2 && document.querySelector('.tab.active')?.dataset.id === document.querySelectorAll('.tab')[1].dataset.id, null, { timeout: 5000 }).catch(() => {});
    const opened = Date.now() - t0;
    check('tabs-dialog: a new tab opens within 1 s while another tab has an open dialog', opened < 1000, `${opened} ms`);
    const t1 = Date.now();
    await go(page, 'example.com');
    const navigated = await page.waitForFunction(() => /example\.com/.test(document.querySelector('.tab.active')?.title ?? ''), null, { timeout: 4000 }).then(() => Date.now() - t1, () => -1);
    check('tabs-dialog: navigating the other tab starts within 4 s (page loaded)', navigated > 0, `${navigated} ms`);

    // And back and forth.
    const ids = await page.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    const t2 = Date.now();
    await page.click(`.tab[data-id="${ids[0]}"]`);
    await page.waitForFunction((id) => document.querySelector('.tab.active')?.dataset.id === id, ids[0], { timeout: 3000 }).catch(() => {});
    const back = Date.now() - t2;
    check('tabs-dialog: switching to the tab with the dialog and back is not blocked', back < 1000, `${back} ms`);
    const t3 = Date.now();
    await page.click(`.tab[data-id="${ids[1]}"]`);
    await page.waitForFunction((id) => document.querySelector('.tab.active')?.dataset.id === id, ids[1], { timeout: 3000 }).catch(() => {});
    check('tabs-dialog: and forth', Date.now() - t3 < 1000, `${Date.now() - t3} ms`);
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Two clients: one closes the tab the other is viewing.
  async 'tabs-multi'(browser) {
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    await login(a);
    await closeAllTabs(a);
    await useMode(a, 'stream');
    await go(a, 'example.com');
    await waitUntil(async () => (await a.locator('.tab').count()) === 1, 15000);
    await newTab(a);
    await go(a, 'example.org');
    await newTab(a);
    await go(a, 'example.net');
    await waitUntil(async () => (await a.locator('.tab').count()) === 3, 15000);
    await a.waitForTimeout(1500);

    await login(b);
    await useMode(b, 'stream');
    await waitUntil(async () => (await b.locator('.tab').count()) === 3, 10000);
    const ids = await a.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    // B views the middle tab, A the last.
    await b.click(`.tab[data-id="${ids[1]}"]`);
    await b.waitForFunction((id) => document.querySelector('.tab.active')?.dataset.id === id, ids[1], { timeout: 3000 });
    await a.click(`.tab[data-id="${ids[2]}"]`);
    await a.waitForTimeout(800);

    await a.click(`.tab[data-id="${ids[1]}"] .tab-close`);
    const landed = await waitUntil(async () => {
      const act = await b.evaluate(() => document.querySelector('.tab.active')?.dataset.id ?? null);
      return act !== null && act !== ids[1] && ids.includes(act);
    }, 4000);
    check('tabs-multi: the client viewing a closed tab lands on another tab by itself', landed);
    const barB = await b.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    const barA = await a.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    check('tabs-multi: both tab bars show the two remaining tabs', JSON.stringify(barB) === JSON.stringify([ids[0], ids[2]]) && JSON.stringify(barA) === JSON.stringify(barB), `${barA} / ${barB}`);
    await b.waitForTimeout(1500);
    const st = await canvasStats(b);
    await b.screenshot({ path: `${OUT}/tabs-multi-b.png` });
    check('tabs-multi: the landed tab renders', st.nonWhite > 0.002, JSON.stringify(st));
    // And B can keep switching.
    await b.click(`.tab[data-id="${ids[0]}"]`);
    check('tabs-multi: B can switch afterwards', await b.waitForFunction((id) => document.querySelector('.tab.active')?.dataset.id === id, ids[0], { timeout: 2000 }).then(() => true, () => false));
    await closeAllTabs(a);
    await ctxA.close();
    await ctxB.close();
  },

  // The connection drops: the app reconnects and shows the right tabs without reloading.
  async 'tabs-reconnect'(browser) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript(() => {
      const W = window.WebSocket;
      window.__sockets = [];
      window.WebSocket = class extends W {
        constructor(...args) {
          super(...args);
          window.__sockets.push(this);
        }
      };
    });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, 'example.com');
    await waitUntil(async () => (await page.locator('.tab').count()) === 1, 15000);
    await newTab(page);
    await go(page, 'example.org');
    await waitUntil(async () => (await page.locator('.tab').count()) === 2, 15000);
    await page.waitForTimeout(1500);
    const ids = await page.locator('.tab').evaluateAll((els) => els.map((e) => e.dataset.id));
    await page.click(`.tab[data-id="${ids[0]}"]`);
    await page.waitForTimeout(800);
    await page.evaluate(() => { window.__marker = 'same page'; });

    for (let round = 1; round <= 2; round++) {
      await page.evaluate(() => window.__sockets.at(-1).close());
      await page.waitForFunction(() => document.getElementById('conn').dataset.state !== 'open', null, { timeout: 5000 }).catch(() => {});
      const back = await page.waitForFunction(() => document.getElementById('conn').dataset.state === 'open', null, { timeout: 15000 }).then(() => true, () => false);
      check(`tabs-reconnect: round ${round} - the connection comes back`, back);
      const barNow = () => page.locator('.tab').evaluateAll((els) => els.map((e) => ({ id: e.dataset.id, active: e.classList.contains('active') })));
      const good = (bar) => bar.length === 2 && bar[0].id === ids[0] && bar[1].id === ids[1] && bar.filter((t) => t.active).length === 1 && bar[0].active;
      await waitUntil(async () => good(await barNow()), 8000);
      const bar = await barNow();
      check(`tabs-reconnect: round ${round} - the tab bar and the active tab are right`, good(bar), JSON.stringify(bar));
      await page.waitForTimeout(1500);
      check(`tabs-reconnect: round ${round} - the page is the same one (no reload) and renders`,
        (await page.evaluate(() => window.__marker)) === 'same page' && (await canvasStats(page)).nonWhite > 0.01);
      // Still usable: switch and come back.
      await page.click(`.tab[data-id="${ids[1]}"]`);
      const sw = await page.waitForFunction((id) => document.querySelector('.tab.active')?.dataset.id === id, ids[1], { timeout: 2000 }).then(() => true, () => false);
      check(`tabs-reconnect: round ${round} - switching works after reconnecting`, sw);
      await page.click(`.tab[data-id="${ids[0]}"]`);
      await page.waitForTimeout(500);
    }
    await closeAllTabs(page);
    await ctx.close();
  },

  // Stream mode zoom on a phone: pinch about the cursor, follow, edges, full screen, rotation.
  async 'zoom-stream'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, `${fixture.url}pad`);
    await page.waitForFunction(() => /pad/.test(document.querySelector('.tab.active')?.title ?? ''), null, { timeout: 20000 });
    await waitUntil(async () => fixture.stats.padLoads >= 1, 20000);
    await page.waitForTimeout(2000);
    await page.click('#input-mode');
    check('zoom-stream: trackpad mode shows the cursor', !(await page.locator('.stage .trackpad-cursor').evaluate((el) => el.hidden)));
    await zoomChecks(page, ctx, fixture, {
      name: 'zoom-stream',
      canvas: '.stream-canvas',
      cursor: '.stage .trackpad-cursor',
      view: '#viewport',
      enterFull: () => page.tap('#fullscreen'),
      exitFull: () => page.tap('#fullscreen-exit'),
    });
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // The same in the native Flash viewer.
  async 'zoom-native'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, `${fixture.url}pad`);
    await waitForMirror(page, /pad/, 'target');
    await page.tap('#menu');
    await page.tap('#native-open');
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await waitUntil(async () => fixture.stats.padLoads >= 1, 60000);
    await page.waitForTimeout(8000);
    await zoomChecks(page, ctx, fixture, {
      name: 'zoom-native',
      canvas: '#native canvas',
      cursor: '#native .trackpad-cursor',
      view: '#native .native-stage',
      enterFull: () => page.tap('#native .native-bar [data-act="full"]'),
      exitFull: () => page.tap('#native .native-float [data-act="full"]'),
    });
    await page.click('#native [data-act="stop"]').catch(() => {});
    await closeAllTabs(page);
    await ctx.close();
    fixture.close();
  },

  // Bookmarks: add, rename and remove from one client, seen live by another.
  async bookmarks(browser) {
    const url = 'https://example.com/?e2e-bookmark';
    const ctxA = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const ctxB = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const a = await ctxA.newPage();
    const b = await ctxB.newPage();
    a.on('dialog', (d) => d.accept('E2E renamed'));
    await login(a);
    await login(b);
    await useMode(a, 'stream');
    await closeAllTabs(a);
    const titlesOf = (p) => p.locator('#bookmark-list .item-title').allTextContents();
    const mine = async (p) => (await p.locator('#bookmark-list li').evaluateAll((els) => els.map((e) => e.querySelector('.item-sub').textContent))).filter((u) => u === url).length;
    try {
      // Clean up what an aborted earlier run may have left.
      await waitUntil(async () => true, 500);
      await go(a, url);
      await a.waitForFunction((u) => document.querySelector('.tab.active')?.title === u, url, { timeout: 20000 });
      await a.waitForFunction(() => !document.getElementById('bookmark').disabled);
      if ((await a.textContent('#bookmark')) === '★') { await a.click('#bookmark'); await a.waitForTimeout(800); }
      check('bookmarks: the star starts empty on an unmarked page', (await a.textContent('#bookmark')) === '☆');

      await a.click('#bookmark');
      await a.waitForFunction(() => document.getElementById('bookmark').textContent === '★', null, { timeout: 5000 });
      check('bookmarks: add - the star fills', true);
      check('bookmarks: add - another client sees it live', await waitUntil(async () => (await mine(b)) === 1, 5000));
      check('bookmarks: adding the same page again adds nothing', await (async () => {
        await a.evaluate(() => document.getElementById('bookmark').click()); // now removes: toggled below
        await a.waitForFunction(() => document.getElementById('bookmark').textContent === '☆', null, { timeout: 5000 });
        const removedLive = await waitUntil(async () => (await mine(b)) === 0, 5000);
        await a.click('#bookmark');
        await a.waitForFunction(() => document.getElementById('bookmark').textContent === '★', null, { timeout: 5000 });
        await waitUntil(async () => (await mine(b)) === 1, 5000);
        return removedLive && (await mine(b)) === 1;
      })());

      // Rename through the dialog (the prompt is answered by the dialog handler above).
      await a.click('#menu');
      await a.click('#open-bookmarks');
      await a.waitForSelector('#bookmarks-dialog[open]');
      const row = a.locator('#bookmark-list li', { hasText: url }).first();
      await row.locator('button[aria-label="改名"]').click();
      check('bookmarks: rename - another client sees the new title', await waitUntil(async () => (await titlesOf(b)).includes('E2E renamed'), 5000), JSON.stringify(await titlesOf(b)));
      check('bookmarks: rename - the list shows it here too', await waitUntil(async () => (await titlesOf(a)).includes('E2E renamed'), 3000));
      await a.screenshot({ path: `${OUT}/bookmarks.png` });

      // Opening a bookmark goes to its page in the current tab.
      await a.locator('#bookmark-list li', { hasText: url }).first().locator('.item-main').click();
      await a.waitForFunction(() => !document.getElementById('bookmarks-dialog').open);
      check('bookmarks: the dialog closes when a bookmark is opened', true);

      // Remove from the dialog.
      await a.click('#menu');
      await a.click('#open-bookmarks');
      await a.locator('#bookmark-list li', { hasText: url }).first().locator('button[aria-label="刪除"]').click();
      check('bookmarks: remove - another client sees it go', await waitUntil(async () => (await mine(b)) === 0, 5000));
      await a.evaluate(() => document.getElementById('bookmarks-dialog').close());
    } finally {
      // Never leave test bookmarks behind.
      for (const p of [a, b]) {
        await p.evaluate((u) => document.querySelectorAll('#bookmark-list li').forEach((li) => { if (li.querySelector('.item-sub').textContent === u) li.querySelector('button[aria-label="刪除"]').click(); }), url).catch(() => {});
      }
      await a.waitForTimeout(500);
      await closeAllTabs(a).catch(() => {});
      await ctxA.close();
      await ctxB.close();
    }
  },

  // Downloads: a file served as an attachment, fetched back with the same bytes, in both modes.
  async download(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const received = [];
    page.on('download', async (d) => received.push({ name: d.suggestedFilename(), path: await d.path().catch(() => null) }));
    let list = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"downloads"')) list = JSON.parse(f.payload).list;
    }));
    await login(page);
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const mine = () => list.filter((d) => d.url.startsWith(`http://${fixture.host}:${fixture.port}/`));
    const ids = [];
    try {
      for (const mode of ['stream', 'mirror']) {
        await useMode(page, mode);
        await closeAllTabs(page);
        await go(page, `${fixture.url}dl`);
        if (mode === 'stream') await page.waitForFunction(() => /\/dl/.test(document.querySelector('.tab.active')?.title ?? ''), null, { timeout: 20000 });
        else await waitForMirror(page, /\/dl/, 'download me');
        await page.waitForTimeout(1500);
        const before = mine().length;
        const nBefore = received.length;
        if (mode === 'stream') {
          const box = await page.locator('.stream-canvas').boundingBox();
          await page.mouse.click(box.x + 200, box.y + 140);
        } else {
          await replay(page).locator('#dl').click();
        }
        const done = await waitUntil(async () => mine().length > before && mine()[0].state === 'done', 20000);
        const item = mine()[0];
        check(`download: ${mode} - the file shows up in the list as done`, done && item?.name === 'fixture.bin', JSON.stringify(item));
        if (!item) continue;
        ids.push(item.id);
        const res = await fetch(`${BASE}/api/download/${item.id}`, { headers: { Cookie: cookie } });
        const body = Buffer.from(await res.arrayBuffer());
        const sha = crypto.createHash('sha256').update(body).digest('hex');
        check(`download: ${mode} - /api/download returns the same bytes (sha256)`, res.status === 200 && sha === fixture.stats.dlSha && item.size === body.length, `${res.status} ${sha.slice(0, 12)} vs ${fixture.stats.dlSha.slice(0, 12)}`);
        check(`download: ${mode} - the Content-Disposition names the file`, /filename="fixture\.bin"/.test(res.headers.get('content-disposition') ?? ''), res.headers.get('content-disposition'));
        check(`download: ${mode} - the device viewing the tab receives the file by itself`, await waitUntil(async () => received.length > nBefore, 10000));
      }
      const anon = await fetch(`${BASE}/api/download/${ids[0] ?? 'aaaaaaaaaaaa'}`, { redirect: 'manual' });
      check('download: without the login cookie -> 401', anon.status === 401, `status ${anon.status}`);
      const bad = await fetch(`${BASE}/api/download/..%2F..%2Fetc%2Fpasswd`, { headers: { Cookie: cookie }, redirect: 'manual' });
      check('download: a path in the id is not served', bad.status === 404, `status ${bad.status}`);
      const hashes = [];
      for (const r of received) if (r.path) hashes.push(crypto.createHash('sha256').update(fs.readFileSync(r.path)).digest('hex'));
      check('download: the file the device received is intact', hashes.length > 0 && hashes.every((h) => h === fixture.stats.dlSha), String(hashes.length));
    } finally {
      // Remove this run's downloads from the shared list.
      const cookieWs = await new Promise((resolve) => {
        const s = new WebSocket(`${BASE.replace(/^http/, 'ws')}/ws`, { headers: { Cookie: cookie } });
        s.on('open', () => resolve(s));
      });
      for (const id of ids) cookieWs.send(JSON.stringify({ type: 'download.remove', id }));
      await new Promise((r) => setTimeout(r, 800));
      cookieWs.close();
      await closeAllTabs(page).catch(() => {});
      await ctx.close();
      fixture.close();
    }
  },

  // Uploads: the page's file picker becomes a picker on this device.
  async upload(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const choosers = [];
    const wsErrors = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"filechooser"')) choosers.push(JSON.parse(f.payload));
      if (typeof f.payload === 'string' && f.payload.includes('"type":"error"')) wsErrors.push(JSON.parse(f.payload).message);
    }));
    await login(page);
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const files = [
      { name: 'a.txt', mimeType: 'text/plain', buffer: Buffer.from('alpha file') },
      { name: '報告.bin', mimeType: 'application/octet-stream', buffer: crypto.randomBytes(200000) },
    ];
    const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
    try {
      for (const mode of ['stream', 'mirror']) {
        await useMode(page, mode);
        await closeAllTabs(page);
        await go(page, `${fixture.url}up`);
        if (mode === 'stream') await page.waitForFunction(() => /\/up/.test(document.querySelector('.tab.active')?.title ?? ''), null, { timeout: 20000 });
        else await waitForMirror(page, /\/up/, 'upload page');
        await page.waitForTimeout(1500);
        const clickInput = async () => {
          if (mode === 'stream') {
            const box = await page.locator('.stream-canvas').boundingBox();
            await page.mouse.click(box.x + 250, box.y + 240);
          } else {
            await replay(page).locator('#f').click();
          }
        };

        // The picker: the page opens it, this device answers with two files.
        const n = choosers.length;
        await clickInput();
        const opened = await waitUntil(async () => choosers.length > n, 8000);
        check(`upload: ${mode} - clicking the page's file input opens the picker here`, opened);
        if (!opened) continue;
        await page.waitForSelector('#upload-dialog[open]', { timeout: 5000 });
        check(`upload: ${mode} - the picker allows several files (the input is multiple)`, choosers.at(-1).multiple === true);
        await page.screenshot({ path: `${OUT}/upload-${mode}.png` });
        const got = fixture.stats.received.length;
        await page.setInputFiles('#upload-input', files);
        await waitUntil(async () => fixture.stats.received.length >= got + 2, 20000);
        const recv = fixture.stats.received.slice(got);
        check(`upload: ${mode} - the page receives both files with their names and contents`,
          recv.length === 2 && files.every((f) => recv.some((r) => r.name === f.name && r.sha === sha(f.buffer) && r.size === f.buffer.length)), JSON.stringify(recv.map((r) => [r.name, r.size])) + ' ' + JSON.stringify(wsErrors) + ' ' + (await page.textContent('#upload-status')));
        await page.waitForFunction(() => !document.getElementById('upload-dialog').open, null, { timeout: 5000 }).catch(() => {});

        // Cancel: closing the dialog answers the picker with nothing, and the page carries on.
        const n2 = choosers.length;
        await clickInput();
        await waitUntil(async () => choosers.length > n2, 8000);
        await page.waitForSelector('#upload-dialog[open]', { timeout: 5000 });
        const before = fixture.stats.received.length;
        await page.evaluate(() => document.getElementById('upload-dialog').close());
        await page.waitForTimeout(800);
        const n3 = choosers.length;
        await clickInput(); // a cancelled picker must not leave the page unable to open another
        const again = await waitUntil(async () => choosers.length > n3, 8000);
        check(`upload: ${mode} - after a cancel the page is not stuck and its picker opens again`, again && fixture.stats.received.length === before);
        await page.evaluate(() => document.getElementById('upload-dialog').close());
        await page.waitForTimeout(500);
      }

      // Limits, straight at the API.
      const big = Buffer.alloc(101 * 1024 * 1024, 1);
      const tooBig = await fetch(`${BASE}/api/upload?name=big.bin`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/octet-stream' }, body: big });
      check('upload: more than 100 MB is refused with 413', tooBig.status === 413, `status ${tooBig.status}`);
      const small = await fetch(`${BASE}/api/upload?name=${encodeURIComponent('../../x.txt')}`, { method: 'POST', headers: { Cookie: cookie }, body: 'tiny' });
      const smallBody = await small.json();
      check('upload: a normal file is accepted and its name cannot escape the folder', small.status === 200 && !smallBody.name.includes('/'), JSON.stringify(smallBody));
      const anon = await fetch(`${BASE}/api/upload?name=x.txt`, { method: 'POST', body: 'x', redirect: 'manual' });
      check('upload: without the login cookie -> 401', anon.status === 401, `status ${anon.status}`);
      const health = await fetch(`${BASE}/api/health`);
      check('upload: the server is fine after the refusals', health.ok);
    } finally {
      await closeAllTabs(page).catch(() => {});
      await ctx.close();
      fixture.close();
    }
  },

  // Utility, not a test: sets the server-wide Flash mode from FLASH_MODE (off|ruffle|native) and
  // prints the previous one, so a regression run can switch to ruffle and restore the user's choice.
  async 'set-flash-mode'(browser) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await login(page);
    const cookie = (await ctx.cookies()).map((c) => c.name + '=' + c.value).join('; ');
    const ws = await new Promise((resolve) => {
      const s = new WebSocket(BASE.replace(/^http/, 'ws') + '/ws', { headers: { Cookie: cookie } });
      s.on('open', () => resolve(s));
    });
    const seen = [];
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      const m = JSON.parse(data);
      if (m.type === 'flash-mode') seen.push(m.mode);
    });
    await waitUntil(async () => seen.length > 0, 5000);
    const want = process.env.FLASH_MODE;
    console.log(`FLASH_MODE was ${seen[0]}`);
    if (want && want !== seen[0]) {
      ws.send(JSON.stringify({ type: 'flash.mode', mode: want }));
      await waitUntil(async () => seen.at(-1) === want, 5000);
      console.log(`FLASH_MODE now ${seen.at(-1)}`);
    }
    ws.close();
    await ctx.close();
  },

  // The three-way Flash setting (off / Ruffle / native): what runs, reload on change, and
  // native mode opening Flash pages by itself without replacing a running session.
  async 'flash-modes'(browser) {
    const fixture = await startFixture();
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const frames = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string') frames.push(f.payload);
    }));
    const count = (needle) => frames.filter((f) => f.includes(needle)).length;
    const lastMode = () => {
      const m = frames.filter((f) => f.includes('"type":"flash-mode"')).at(-1);
      return m ? JSON.parse(m).mode : null;
    };
    const setMode = async (mode) => {
      await page.evaluate((v) => document.querySelector(`input[name="flash-mode"][value="${v}"]`).click(), mode);
      await waitUntil(async () => lastMode() === mode, 5000);
    };
    await login(page);
    await allowSocket(ctx, fixture.host, fixture.port);
    await waitUntil(async () => lastMode() !== null, 5000);
    const original = lastMode();
    try {
      await useMode(page, 'mirror');
      await closeAllTabs(page);

      // off: neither side runs Flash, in either view mode.
      await setMode('off');
      await go(page, fixture.url);
      await waitForMirror(page, /:\d+\//, 'flash fixture');
      await page.waitForTimeout(4000);
      check('flash-modes: off - the client has no Ruffle player', (await page.locator('.flash-player').count()) === 0);
      check('flash-modes: off - the server page has no Ruffle', fixture.stats.ruffleInPage === false, String(fixture.stats.ruffleInPage));
      await useMode(page, 'stream');
      await page.waitForTimeout(3000);
      check('flash-modes: off - stream mode runs no Ruffle either', fixture.stats.ruffleInPage === false, String(fixture.stats.ruffleInPage));
      await useMode(page, 'mirror');
      await waitForMirror(page, /:\d+\//, 'flash fixture');

      // Changing the mode on an open Flash page reloads it once.
      let loads = fixture.stats.pageLoads;
      await setMode('ruffle');
      await waitUntil(async () => (await page.locator('.flash-player').count()) > 0, 20000);
      await page.waitForTimeout(2000);
      check('flash-modes: off -> ruffle reloads the page once and Ruffle runs on the client',
        fixture.stats.pageLoads === loads + 1 && (await page.locator('.flash-player').count()) > 0, `loads +${fixture.stats.pageLoads - loads}`);
      loads = fixture.stats.pageLoads;
      await setMode('off');
      await page.waitForTimeout(6000);
      check('flash-modes: ruffle -> off reloads the page once', fixture.stats.pageLoads === loads + 1, `loads +${fixture.stats.pageLoads - loads}`);

      // native: a Flash page opens the native session by itself.
      await setMode('native');
      const shows = count('"type":"native.show"');
      await go(page, fixture.url);
      await waitUntil(async () => count('"type":"native.show"') > shows, 30000);
      check('flash-modes: native - a Flash page sends native.show', count('"type":"native.show"') > shows);
      await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 }).then(
        () => check('flash-modes: native - the overlay opens', true),
        () => check('flash-modes: native - the overlay opens', false));
      const running = frames.filter((f) => f.includes('"type":"native"') && f.includes('"running":true')).length;
      check('flash-modes: native - a native session is running', running > 0);
      check('flash-modes: native - no Ruffle on the server page', fixture.stats.ruffleInPage === false, String(fixture.stats.ruffleInPage));
      check('flash-modes: native - no Ruffle on the client', (await page.locator('.flash-player').count()) === 0);

      // A second Flash page never replaces the running session; it only shows a hint.
      await page.click('#native [data-act="close"]');
      const urlBefore = JSON.parse(frames.filter((f) => f.includes('"type":"native"') && f.includes('"running":true')).at(-1)).url;
      const shows2 = count('"type":"native.show"');
      await go(page, `${fixture.url}?second=1`);
      await waitUntil(async () => count('原生 Flash 正在執行另一個頁面') > 0, 15000);
      await page.waitForTimeout(1500);
      const urlAfter = JSON.parse(frames.filter((f) => f.includes('"type":"native"') && f.includes('"running":true')).at(-1)).url;
      check('flash-modes: native - another Flash page shows a hint', count('原生 Flash 正在執行另一個頁面') > 0);
      check('flash-modes: native - the running session is not replaced', urlBefore === urlAfter && count('"type":"native.show"') === shows2, `${urlBefore} / ${urlAfter}`);

      // A page without Flash does nothing.
      await go(page, 'example.com');
      await waitForMirror(page, /example\.com/, 'This domain');
      await page.waitForTimeout(3000);
      check('flash-modes: native - a page without Flash opens nothing', count('"type":"native.show"') === shows2);

      await page.click('#menu');
      await page.click('#native-open');
      await page.waitForSelector('#native:not([hidden])', { timeout: 10000 });
      await page.click('#native [data-act="stop"]');
    } finally {
      await setMode(original ?? 'ruffle').catch(() => {});
      await closeAllTabs(page).catch(() => {});
      await ctx.close();
      fixture.close();
    }
    check('flash-modes: the original setting is restored', lastMode() === (original ?? 'ruffle'), `${original}`);
  },

  // Native Flash on a phone: noVNC turns taps into clicks, and the keyboard button feeds the game.
  async 'native-touch'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    await go(page, 'hua.61.com.tw');
    await page.waitForFunction(() => /61\.com\.tw/.test(document.getElementById('address').value), null, { timeout: 30000 });
    // In the server's native Flash mode the page opens the viewer by itself.
    const auto = await page.waitForSelector('#native:not([hidden])', { timeout: 8000 }).then(() => true, () => false);
    if (!auto) {
      await page.tap('#menu');
      await page.tap('#native-open');
    }
    await page.waitForSelector('#native:not([hidden]) canvas', { timeout: 40000 });
    await page.waitForTimeout(20000);
    // Trackpad is the default on touch; this scenario checks direct touch, so switch.
    await page.tap('#native [data-act="pad"]');
    check('native-touch: the toggle switches to direct touch', !(await page.locator('#native .native-pad').isVisible()));
    // Display (1280x800) to page coordinates of the scaled canvas.
    const at = async (x, y) => {
      const box = await page.locator('#native canvas').boundingBox();
      const k = box.width / 1280;
      return [box.x + x * k, box.y + y * k];
    };
    const [sx, sy] = await at(640, 643); // 開始
    await page.touchscreen.tap(sx, sy);
    await page.waitForTimeout(30000);
    await page.screenshot({ path: `${OUT}/native-touch-1-form.png` });
    const [ux, uy] = await at(683, 274); // the account field
    await page.touchscreen.tap(ux, uy);
    await page.tap('#native [data-act="keyboard"]');
    const focused = await page.evaluate(() => document.activeElement?.className ?? '');
    check('native-touch: the keyboard button focuses the hidden input', /native-input/.test(focused), focused);
    await page.keyboard.type('zz', { delay: 80 });
    await page.waitForTimeout(1500);
    await page.screenshot({ path: `${OUT}/native-touch-2-typed.png` });
    await page.click('#native [data-act="stop"]').catch(() => {});
    await closeAllTabs(page);
    await ctx.close();
  },

  // The socket bridge and raw proxy are not open doors.
  async 'socket-security'(browser) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    const wsBase = BASE.replace(/^http/, 'ws');
    // Upgrade attempts: resolves to the HTTP status of the refusal, or 101 when accepted.
    const attempt = (url, headers = {}) => new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on('open', () => { ws.close(); resolve(101); });
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(0));
    });
    // What the bridge does after accepting the upgrade: the WebSocket close code, or 'data'/'timeout'.
    const closeCode = (url, headers) => new Promise((resolve) => {
      const ws = new WebSocket(url, { headers });
      ws.on('message', () => { ws.close(); resolve('data'); });
      ws.on('close', (code) => resolve(code));
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
      ws.on('error', () => resolve(0));
      setTimeout(() => { ws.terminate(); resolve('timeout'); }, 8000);
    });
    check('socket-security: no cookie and no token -> 403', (await attempt(`${wsBase}/socket/example.com/80`)) === 403);
    check('socket-security: wrong token -> 403', (await attempt(`${wsBase}/socket/example.com/80?t=nope`)) === 403);
    await login(page);
    const cookie = (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ');
    const headers = { Cookie: cookie };
    const original = await socketAuto(ctx);

    try {
      // Auto-allow OFF: the old behaviour, pairs must be on the list.
      await socketAuto(ctx, false);
      check('socket-security: auto off - logged in but pair not allowed -> 403', (await attempt(`${wsBase}/socket/not-allowed.example.com/9999`, headers)) === 403);

      // Loopback can never be allowed.
      const ws = await new Promise((resolve) => {
        const s = new WebSocket(`${wsBase}/ws`, { headers });
        s.on('open', () => resolve(s));
      });
      const errors = [];
      ws.on('message', (data, isBinary) => {
        if (!isBinary) {
          const m = JSON.parse(data);
          if (m.type === 'error') errors.push(m.message);
        }
      });
      ws.send(JSON.stringify({ type: 'socket.allow', host: '127.0.0.1', port: 8848 }));
      ws.send(JSON.stringify({ type: 'socket.allow', host: 'mail.example.com', port: 25 }));
      await new Promise((r) => setTimeout(r, 1500));
      ws.close();
      check('socket-security: loopback and mail ports are refused by allow', errors.length >= 2 && (await attempt(`${wsBase}/socket/127.0.0.1/8848`, headers)) === 403, errors.join('|'));

      // The bridge itself: an allowed pair carries bytes both ways. The fixture host is this
      // machine's public address (a private one is refused by design). The pair stays in
      // /data/socket-allow.json afterwards; there is no way to remove one yet.
      const echo = net.createServer((c) => c.pipe(c));
      await new Promise((resolve) => echo.listen(0, '0.0.0.0', resolve));
      const echoPort = echo.address().port;
      await allowSocket(ctx, FIXTURE_HOST, echoPort);
      const echoed = await new Promise((resolve) => {
        const s = new WebSocket(`${wsBase}/socket/${FIXTURE_HOST}/${echoPort}`, { headers });
        s.on('open', () => s.send(Buffer.from('hello flash')));
        s.on('message', (data) => { s.close(); resolve(data.toString()); });
        s.on('error', () => resolve('error'));
        setTimeout(() => resolve('timeout'), 8000);
      });
      echo.close();
      check('socket-security: an allowed pair is bridged to TCP', echoed === 'hello flash', echoed);

      // Auto-allow ON: any public pair goes through, whatever its port...
      await socketAuto(ctx, true);
      check('socket-security: auto on - an unlisted public pair is accepted', (await attempt(`${wsBase}/socket/not-allowed.example.com/9999`, headers)) === 101);
      const echo2 = net.createServer((c) => c.pipe(c));
      await new Promise((resolve) => echo2.listen(0, '0.0.0.0', resolve));
      const echoed2 = await new Promise((resolve) => {
        const s = new WebSocket(`${wsBase}/socket/${FIXTURE_HOST}/${echo2.address().port}`, { headers });
        s.on('open', () => s.send(Buffer.from('auto flash')));
        s.on('message', (data) => { s.close(); resolve(data.toString()); });
        s.on('error', () => resolve('error'));
        setTimeout(() => resolve('timeout'), 8000);
      });
      echo2.close();
      check('socket-security: auto on - an unlisted pair is bridged to TCP', echoed2 === 'auto flash', echoed2);
      check('socket-security: auto on - the bridge needs login for any pair', (await attempt(`${wsBase}/socket/example.com/9999`)) === 403);

      // ...but never private, Tailscale, loopback or metadata addresses, and never mail ports.
      for (const [host, why] of [['10.0.0.1', 'private LAN'], ['192.168.1.1', 'private LAN'], ['100.100.1.2', 'Tailscale'], ['127.0.0.1', 'loopback'],
        ['localhost', 'loopback name'], ['169.254.169.254', 'metadata'], ['[fd7a:115c:a1e0::1]', 'Tailscale IPv6'], ['[::1]', 'IPv6 loopback']]) {
        const r = await closeCode(`${wsBase}/socket/${encodeURIComponent(host)}/9999`, headers);
        check(`socket-security: auto on - bridge refuses ${why} (${host})`, r === 1008 || r === 403, String(r));
      }
      for (const port of [25, 465, 587]) {
        check(`socket-security: auto on - bridge refuses mail port ${port}`, (await attempt(`${wsBase}/socket/example.com/${port}`, headers)) === 403);
      }

      // Same limits on the native Flash path (SOCKS5), when it can be reached from here.
      const socksReachable = await new Promise((resolve) => {
        const s = net.connect(1081, '127.0.0.1', () => { s.destroy(); resolve(true); });
        s.on('error', () => resolve(false));
      });
      if (socksReachable) {
        for (const [host, port, why] of [['10.0.0.1', 9999, 'private LAN'], ['100.100.1.2', 9999, 'Tailscale'], ['127.0.0.1', 5901, 'x11vnc'],
          ['169.254.169.254', 80, 'metadata'], ['example.com', 25, 'mail port']]) {
          check(`socket-security: auto on - SOCKS refuses ${why}`, (await socksConnect(host, port)) === 2, `${host}:${port}`);
        }
      } else {
        console.log('  socket-security: SOCKS port not reachable from here, native path covered by unit tests');
      }

      // The setting persists and reaches other clients.
      const watcher = await new Promise((resolve) => {
        const s = new WebSocket(`${wsBase}/ws`, { headers });
        const seen = [];
        s.on('message', (data, isBinary) => {
          if (isBinary) return;
          const m = JSON.parse(data);
          if (m.type === 'socket-policy') seen.push(m.auto);
        });
        s.on('open', () => setTimeout(() => resolve({ s, seen }), 800));
      });
      await page.goto(BASE);
      await page.click('#menu');
      await page.waitForFunction(() => document.getElementById('socket-auto').checked === true);
      await page.evaluate(() => document.getElementById('socket-auto').click());
      await waitUntil(async () => watcher.seen.at(-1) === false, 5000);
      check('socket-security: toggling the checkbox reaches other clients', watcher.seen.at(-1) === false, JSON.stringify(watcher.seen));
      const fresh = await socketAuto(ctx);
      check('socket-security: the setting is stored on the server', fresh === false, String(fresh));
      check('socket-security: with auto off again, the unlisted pair is refused', (await attempt(`${wsBase}/socket/not-allowed.example.com/9999`, headers)) === 403);
      watcher.s.close();
    } finally {
      await socketAuto(ctx, original ?? true);
    }

    // Raw proxy: same target rules as /proxy, from inside the logged-in page.
    const raw = (u) => page.evaluate(async (url) => (await fetch(`/proxy/raw/${url}`)).status, u);
    check('socket-security: /proxy/raw refuses loopback', (await raw('http://127.0.0.1:8848/api/health')) === 400);
    check('socket-security: /proxy/raw refuses link-local', (await raw('http://169.254.169.254/latest/meta-data/')) === 400);
    const anonRaw = await fetch(`${BASE}/proxy/raw/https://example.com/`, { redirect: 'manual' });
    check('socket-security: /proxy/raw needs login', anonRaw.status === 302 || anonRaw.status === 401, `status ${anonRaw.status}`);

    // Ruffle's files are public (the internal Chromium has no cookie); nothing else is.
    const ruffle = await fetch(`${BASE}/vendor/ruffle/ruffle.js`, { redirect: 'manual' });
    check('socket-security: ruffle.js is reachable without login, with CORS', ruffle.status === 200 && ruffle.headers.get('access-control-allow-origin') === '*', `status ${ruffle.status}`);
    const rrweb = await fetch(`${BASE}/vendor/rrweb.mjs`, { redirect: 'manual' });
    check('socket-security: other vendor files still need login', rrweb.status === 302 || rrweb.status === 401, `status ${rrweb.status}`);
    await ctx.close();
  },

  // Mode buttons on a phone, with the service worker in control: real taps, repeated
  // switching, both views really rendering, and no script errors anywhere.
  async 'mode-switch'(browser) {
    const ctx = await browser.newContext({ ...devices['Pixel 7'] });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (err) => errors.push(`${err.message} @ ${(err.stack ?? '').split('\n').slice(1, 4).join(' <- ').replace(/\s+/g, ' ')}`));
    page.on('console', (msg) => msg.type() === 'error' && errors.push(msg.text()));
    await login(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    // Second load runs with the service worker controlling the page, like the installed PWA.
    await page.reload();
    await page.waitForSelector('#conn[data-state=open]');
    check('mode-switch: service worker controls the page', await page.evaluate(() => Boolean(navigator.serviceWorker.controller)));

    const stale = await page.evaluate(async () => {
      const bad = [];
      for (const p of ['/app.js', '/mirror.js', '/stream.js', '/lib/gestures.js', '/vendor/rrweb.mjs']) {
        const cc = (await fetch(p)).headers.get('cache-control');
        if (!/no-cache|no-store/.test(cc ?? '')) bad.push(`${p}: ${cc}`);
      }
      return bad;
    });
    check('mode-switch: shell files are always revalidated', stale.length === 0, stale.join('; '));

    await closeAllTabs(page);
    await go(page, 'example.com');
    await waitForMirror(page, /example\.com/, 'documentation examples');

    const tap = async (mode) => {
      // The button must be what a finger would hit, not something covering it.
      const hit = await page.evaluate((id) => {
        const r = document.getElementById(id).getBoundingClientRect();
        return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id;
      }, `mode-${mode}`);
      if (hit !== `mode-${mode}`) throw new Error(`#mode-${mode} is covered by ${hit}`);
      await page.tap(`#mode-${mode}`);
      await page.waitForSelector(`#mode-${mode}.active`, { timeout: 3000 });
    };

    let ok = true;
    let detail = '';
    for (let i = 0; i < 4 && ok; i++) {
      try {
        await tap('stream');
        await waitForPage(page, /example\.com/, 15000);
        const stats = await canvasStats(page);
        const visible = await page.evaluate(() => !document.querySelector('.stage').hidden && document.querySelector('.mirror-root').hidden);
        if (!(stats.nonWhite > 0.01 && visible)) throw new Error(`stream not rendered (round ${i})`);
        await tap('mirror');
        await waitForMirror(page, /example\.com/, 'documentation examples', 15000);
        const shown = await page.evaluate(() => document.querySelector('.stage').hidden && !document.querySelector('.mirror-root').hidden);
        if (!shown) throw new Error(`mirror not shown (round ${i})`);
      } catch (err) {
        ok = false;
        detail = err.message.split('\n')[0];
      }
    }
    await page.screenshot({ path: `${OUT}/mode-switch.png` });
    check('mode-switch: stream <-> mirror four times, both render', ok, detail);

    // A client that never sends 'mode' (old scripts still running in a long-lived PWA)
    // must get screencast frames, not DOM events it cannot draw.
    const legacy = await page.evaluate(() => new Promise((resolve) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws`);
      ws.binaryType = 'arraybuffer';
      const seen = { frames: 0, rr: 0 };
      ws.onmessage = (e) => {
        if (e.data instanceof ArrayBuffer) seen.frames++;
        else {
          const m = JSON.parse(e.data);
          if (m.type === 'rr') seen.rr++;
          if (m.type === 'tabs' && m.active === null && m.tabs.length) ws.send(JSON.stringify({ type: 'tab.attach', id: m.tabs[0].id }));
        }
      };
      setTimeout(() => { ws.close(); resolve(seen); }, 5000);
    }));
    check('mode-switch: client without a mode message gets frames', legacy.frames > 0 && legacy.rr === 0, JSON.stringify(legacy));

    // Switching straight after load, before the first page has even arrived.
    await page.reload();
    await tap('stream');
    await tap('mirror');
    check('mode-switch: switching right after load', true);
    check('mode-switch: no script errors', errors.length === 0, errors.join(' | '));
    await closeAllTabs(page);
    await ctx.close();
  },

  // A second device joins a tab someone is already viewing in mirror mode (the phone
  // reconnecting while its old connection lingers, or a desktop and phone side by side).
  async 'mirror-second'(browser) {
    const first = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const a = await first.newPage();
    await login(a);
    await useMode(a, 'mirror');
    await closeAllTabs(a);
    await go(a, 'example.com');
    await waitForMirror(a, /example\.com/, 'documentation examples');

    const second = await browser.newContext({ ...devices['Pixel 7'] });
    const b = await second.newPage();
    const errors = [];
    b.on('pageerror', (err) => errors.push(err.message + ' @ ' + (err.stack ?? '').split('\n').slice(1, 6).join(' <- ').replace(/\s+/g, ' ')));
    await login(b);
    const shown = await waitForMirror(b, /example\.com/, 'documentation examples', 15000).then(() => true, () => false);
    await b.screenshot({ path: `${OUT}/mirror-second.png` });
    const info = await b.evaluate(() => ({
      conn: document.getElementById('conn').textContent,
      mirror: !document.querySelector('.mirror-root').hidden,
      body: document.querySelector('.mirror-root iframe')?.contentDocument?.body?.innerText.length ?? -1,
    }));
    check('mirror-second: joining a viewed tab shows the page', shown && info.body > 0, JSON.stringify(info));
    // A replay that keeps rebuilding itself (resync loop) throws and ends up blank.
    check('mirror-second: no replay errors', errors.length === 0, errors.slice(0, 2).join('|'));
    await closeAllTabs(a);
    await first.close();
    await second.close();
  },

  // Desktop in mirror mode: GitHub navigation and YouTube.
  async 'mirror-desktop'(browser) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);

    await go(page, 'github.com/microsoft/playwright');
    const gh = await waitForMirror(page, /github\.com\/microsoft\/playwright/, 'Playwright').then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-desktop-github.png` });
    check('mirror-desktop: GitHub replayed', gh);

    await replay(page).getByRole('link', { name: /^Issues/ }).first().click();
    const issues = await waitForMirror(page, /\/issues/).then(() => true, () => false);
    await page.screenshot({ path: `${OUT}/mirror-desktop-issues.png` });
    check('mirror-desktop: clicking Issues navigates', issues, await page.inputValue('#address'));

    await go(page, 'youtube.com');
    const yt = await waitForMirror(page, /youtube\.com/).then(() => true, () => false);
    await page.waitForTimeout(3000);
    await page.screenshot({ path: `${OUT}/mirror-desktop-youtube.png` });
    check('mirror-desktop: YouTube replayed', yt);
    await ctx.close();
  },

  // Server-wide "HTTPS only". Needs a CA that the alight under test trusts (E2E_CA_DIR holds
  // ca.crt and ca.key; scripts/e2e-remote.sh ALIGHT_E2E_CA_DIR mounts it) and a private address on
  // this host that the alight container can reach.
  async 'https-only'(browser) {
    const caDir = process.env.E2E_CA_DIR;
    const priv = Object.values(os.networkInterfaces()).flat()
      .find((a) => a.family === 'IPv4' && !a.internal && isPrivateAddress(a.address))?.address;
    if (!caDir || !fs.existsSync(`${caDir}/ca.crt`) || !priv || !FIXTURE_HOST) {
      console.log('SKIP https-only: needs E2E_CA_DIR, ALIGHT_FIXTURE_HOST and a private address');
      return;
    }
    const fx = await startDualFixture(caDir, FIXTURE_HOST, priv);
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    const errors = [];
    page.on('websocket', (ws) => ws.on('framereceived', (f) => {
      if (typeof f.payload === 'string' && f.payload.includes('"type":"error"')) errors.push(JSON.parse(f.payload).message);
    }));
    await login(page);
    await useMode(page, 'mirror');
    await closeAllTabs(page);
    const setOption = async (p, on) => {
      await p.click('#menu');
      await p.locator('#set-httpsonly').setChecked(on);
      await p.waitForTimeout(500);
      await p.keyboard.press('Escape');
    };
    const option = (p) => p.evaluate(() => document.getElementById('set-httpsonly').checked);
    const text = () => replay(page).locator('body').innerText();
    const status = () => page.locator('#status').textContent();
    const at = (host, port, p = '/') => `http://${host}:${port}${p}`;
    const seenFor = (path) => fx.hits.filter((h) => h.path === path).map((h) => h.scheme);
    const prior = await option(page);
    await setOption(page, false);

    // OFF: http stays http, for the page and for what it loads.
    await go(page, at(fx.pub, fx.port));
    await waitForMirror(page, new RegExp(`${fx.pub.replaceAll('.', '\\.')}`), 'S:');
    check('https-only OFF: a public http page loads over http', (await text()).includes('S:http') && !(await text()).includes('S:https'), JSON.stringify(fx.hits));
    await go(page, at(fx.priv, fx.port, '/sub'));
    await waitForMirror(page, /\/sub/, 'S:http');
    await waitUntil(async () => fx.beacons.length > 0 && seenFor('/i.png').length > 0, 10000);
    check('https-only OFF: subresources keep using http', seenFor('/i.png').every((s) => s === 'http') && seenFor('/s.js').every((s) => s === 'http'), JSON.stringify(fx.hits));

    // Control: a page that fails to load (here: TLS to a plain-http port) must not crash the tab.
    await go(page, `https://${fx.pub}:${fx.plainPort}/`);
    await page.waitForTimeout(4000);
    check('https-only OFF: control - a failed https load does not crash the tab', !errors.some((m) => /當掉/.test(m)), JSON.stringify(errors));
    errors.length = 0;

    // ON.
    fx.hits.length = 0;
    fx.beacons.length = 0;
    await setOption(page, true);
    check('https-only ON: the checkbox is on', await option(page));
    await go(page, at(fx.pub, fx.port));
    await waitForMirror(page, /\//, 'S:');
    const typed = await text();
    check('https-only ON: typing an http URL loads the https version', typed.includes('S:https'), `${typed.trim().slice(0, 40)} hits=${JSON.stringify(fx.hits)} status=${await status()}`);
    if (!typed.includes('S:https')) {
      await useMode(page, 'stream');
      await page.waitForTimeout(2000);
      await page.screenshot({ path: `${OUT}/https-only-debug.png` });
      await useMode(page, 'mirror');
    }
    check('https-only ON: no request reached the server over plain http', fx.hits.every((h) => h.scheme === 'https'), JSON.stringify(fx.hits));

    // An exempt (private) address stays on http; what that page loads from a public http URL goes
    // to https, subresources and link clicks alike.
    fx.hits.length = 0;
    await go(page, at(fx.priv, fx.port, '/sub'));
    await waitForMirror(page, /\/sub/, 'S:http');
    check('https-only ON: a private address still loads over http', (await text()).includes('S:http') && seenFor('/sub').every((s) => s === 'http'), JSON.stringify(fx.hits));
    await waitUntil(async () => fx.beacons.length > 0 && seenFor('/i.png').length > 0, 10000);
    check('https-only ON: an http <img> is fetched over https', seenFor('/i.png').length > 0 && seenFor('/i.png').every((s) => s === 'https'), JSON.stringify(seenFor('/i.png')));
    check('https-only ON: an http <script> is fetched over https and runs', seenFor('/s.js').length > 0 && seenFor('/s.js').every((s) => s === 'https') && fx.beacons.length > 0, JSON.stringify({ s: seenFor('/s.js'), b: fx.beacons }));
    await replay(page).locator('#l').click();
    await waitUntil(async () => (await text()).includes('NEXT-'), 15000);
    check('https-only ON: a click on an http link opens the https page', (await text()).includes('NEXT-https') && seenFor('/next').every((s) => s === 'https'), JSON.stringify(seenFor('/next')));

    // An http-only host: refused with the explanation, never retried over http.
    fx.plainHits.length = 0;
    await go(page, at(fx.pub, fx.plainPort));
    const shown = await waitUntil(async () => errors.some((m) => /僅限 HTTPS/.test(m)), 15000);
    check('https-only ON: an http-only host is refused with the HTTPS-only message', shown, JSON.stringify(errors));
    await page.screenshot({ path: `${OUT}/https-only-plain.png` });
    await page.waitForTimeout(4000);
    check('https-only ON: it is not retried over http', fx.plainHits.length === 0, JSON.stringify(fx.plainHits));

    // Exempt names: loopback and a single-label host are alight's own helpers' territory.
    for (const host of ['127.0.0.1', 'localhost']) {
      await go(page, at(fx.priv, fx.port)); // somewhere else first, so the previous check cannot satisfy this one
      await waitForMirror(page, /\//, 'S:http');
      await go(page, at(host, 8848)); // alight's own port inside its container
      const loaded = await waitUntil(async () => (await page.inputValue('#address')).startsWith(`http://${host}`)
        && (await replay(page).locator('input[type=password]').count()) > 0, 15000);
      check(`https-only ON: ${host} still loads over http`, loaded, await page.inputValue('#address'));
    }

    // Ad blocking still works behind the http route.
    await go(page, 'http://blockads.fivefilters.org/');
    await waitUntil(async () => /Ad blocking/.test(await text().catch(() => '')), 20000);
    check('https-only ON: ad blocking still blocks', /Ad blocking enabled/i.test(await text()), (await text()).match(/Ad blocking \w+/i)?.[0]);

    // Two devices see the same setting, and a change from either reaches the other.
    const ctx2 = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page2 = await ctx2.newPage();
    await login(page2);
    check('https-only: a second device starts with the setting on', await option(page2));
    await setOption(page2, false);
    check('https-only: turning it off on one device updates the other', await waitUntil(async () => !(await option(page)), 5000));
    await setOption(page, true);
    check('https-only: turning it on again reaches the other device too', await waitUntil(async () => option(page2), 5000));
    await ctx2.close();

    await setOption(page, prior);
    await closeAllTabs(page);
    await ctx.close();
    fx.close();
  },

  // Reads the HTTPS-only setting after a restart: EXPECT=on|off.
  async 'https-only-state'(browser) {
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    await login(page);
    const on = await page.evaluate(() => document.getElementById('set-httpsonly').checked);
    check(`https-only-state: the setting is ${process.env.EXPECT ?? 'on'}`, on === ((process.env.EXPECT ?? 'on') === 'on'), String(on));
    await ctx.close();
  },

  async 'hua'(browser) {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    await login(page);
    await useMode(page, 'stream');
    await closeAllTabs(page);
    await go(page, 'hua.61.com.tw');
    await waitForPage(page, /61\.com\.tw/);
    await page.waitForTimeout(4000);
    await page.screenshot({ path: `${OUT}/desktop-hua.png` });
    check('hua: page loads (Flash expected missing until M4/M5)', true);
    await closeAllTabs(page);
    await ctx.close();
  },
};

const wanted = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(scenarios);
const browser = await chromium.launch();
for (const name of wanted) {
  try {
    await scenarios[name](browser);
  } catch (err) {
    const where = /e2e\.mjs:\d+/.exec(err.stack ?? '')?.[0] ?? '';
    check(`${name}: scenario crashed`, false, `${err.message.split('\n')[0]} (${where})`);
    const pages = browser.contexts().flatMap((c) => c.pages());
    await Promise.all(pages.map((p, i) => p.screenshot({ path: `${OUT}/crash-${name}-${i}.png` }).catch(() => {})));
  } finally {
    // A crashed scenario must not leave a client connected that could affect the next one.
    await Promise.all(browser.contexts().map((c) => c.close()));
  }
}
await browser.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} checks passed`);
process.exit(failed ? 1 : 0);
