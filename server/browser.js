import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { FLASH_MODES, FlashSupport } from './flash.js';
import { upgradedUrl } from './https-only.js';
import { Mirror } from './mirror.js';
import { RECORDER_GLOBAL } from './recorder.js';

const ACCEPT_LANGUAGE = 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7';
// "Request desktop site" renders at this CSS width and lets the client scale it down.
const DESKTOP_WIDTH = 1280;
// Screencast frames are capped at this device pixel ratio to bound bandwidth.
const MAX_STREAM_DPR = 2;

function userAgent(major, mobile) {
  return mobile
    ? `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`
    : `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function userAgentMetadata(major, mobile) {
  const brands = [
    { brand: 'Chromium', version: major },
    { brand: 'Google Chrome', version: major },
    { brand: 'Not-A.Brand', version: '99' },
  ];
  return {
    brands,
    fullVersionList: brands.map((b) => ({ ...b, version: `${b.version}.0.0.0` })),
    platform: mobile ? 'Android' : 'Windows',
    platformVersion: mobile ? '10.0.0' : '15.0.0',
    architecture: mobile ? '' : 'x86',
    model: mobile ? 'K' : '',
    mobile,
  };
}

// CDP modifier bitmask: Alt=1, Ctrl=2, Meta=4, Shift=8.
const clampMods = (m) => (Number.isInteger(m) ? m & 15 : 0);
const httpsOnlyMessage = (why) => `僅限 HTTPS：這個網站連不上 https，已擋下 http${why ? `（${why}）` : ''}`;

const num = (v, fallback = 0) => (Number.isFinite(v) ? v : fallback);

export class Tab extends EventEmitter {
  constructor(id, page, cdp, browser) {
    super();
    // An 'error' event with no listener throws and kills the whole server. Messages go to
    // whoever is watching this tab; with nobody connected, they only land in the log.
    this.on('error', (msg) => console.error(`tab ${this.id}:`, msg));
    this.id = id;
    this.page = page;
    this.cdp = cdp;
    this.browser = browser;
    this.viewers = new Map(); // viewer -> 'stream' | 'mirror'
    this.mirror = new Mirror(this);
    this.flash = new FlashSupport(this, browser.flashOptions);
    this.lastSeen = Date.now();
    this.loading = false;
    this.history = { canGoBack: false, canGoForward: false };
    this.viewport = null;
    this.cssSize = null;
    this.uaMobile = null;
    this.streaming = false;
    this.streamWidth = 0;
    this.pendingAck = null;
    this.ackTimer = null;
    this.lastFrame = null;
    this.title = '';
    this.closed = false;

    cdp.on('Page.screencastFrame', (event) => this.onFrame(event));
    cdp.on('Page.frameStartedLoading', ({ frameId }) => frameId === this.mainFrameId && this.setLoading(true));
    cdp.on('Page.frameStoppedLoading', ({ frameId }) => frameId === this.mainFrameId && this.setLoading(false));
    page.on('framenavigated', (frame) => frame === page.mainFrame() && this.refresh());
    page.on('domcontentloaded', () => this.refresh());
    page.on('load', () => this.refresh());
    page.on('dialog', (dialog) => this.onDialog(dialog));
    page.on('crash', () => this.emit('error', '分頁當掉了，請重新整理'));
    // A navigation that was upgraded to https and failed ends in Chromium's error page, which does
    // not make goto() throw; say why the page did not open (and that http was not tried).
    page.on('requestfailed', (request) => {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame() || !this.browser.wasUpgraded(request.url())) return;
      const why = request.failure()?.errorText ?? '';
      if (/ERR_ABORTED/.test(why)) return;
      this.emit('error', httpsOnlyMessage(why));
    });
    page.on('close', () => this.browser.forget(this));
    page.on('download', (download) => {
      this.browser.downloads?.track(download, { tabId: this.id, cdp }).catch((err) => console.error('download', err.message));
    });
    // Listening here also keeps Chromium from opening a picker of its own.
    page.on('filechooser', (chooser) => {
      if (this.browser.uploads) this.emit('filechooser', this.browser.uploads.offer(chooser, this.id));
    });
  }

  async init() {
    const { frameTree } = await this.cdp.send('Page.getFrameTree');
    this.mainFrameId = frameTree.frame.id;
    await this.cdp.send('Page.enable');
  }

  info() {
    return {
      id: this.id,
      url: this.page.url(),
      title: this.title,
      loading: this.loading,
      ...this.history,
    };
  }

  setLoading(loading) {
    if (this.loading === loading) return;
    this.loading = loading;
    this.refresh();
  }

  // Coalesces bursts of navigation events into one update.
  refresh() {
    if (this.refreshTimer || this.closed) return;
    this.refreshTimer = setTimeout(async () => {
      this.refreshTimer = null;
      if (this.closed) return;
      try {
        const [title, nav] = await Promise.all([
          this.page.title(),
          this.cdp.send('Page.getNavigationHistory'),
        ]);
        this.title = title;
        this.history = {
          canGoBack: nav.currentIndex > 0,
          canGoForward: nav.currentIndex < nav.entries.length - 1,
        };
      } catch {
        // The page may be mid-navigation or closing; the next event retries.
      }
      this.emit('update');
    }, 100);
  }

  // --- viewport ------------------------------------------------------------

  async setViewport(v) {
    const viewport = {
      width: Math.max(200, Math.min(4096, Math.round(num(v?.width, 390)))),
      height: Math.max(200, Math.min(4096, Math.round(num(v?.height, 800)))),
      dpr: Math.max(1, Math.min(4, num(v?.dpr, 1))),
      mobile: Boolean(v?.mobile),
      desktopSite: Boolean(v?.desktopSite),
    };
    const prev = this.viewport;
    if (prev && Object.keys(viewport).every((k) => prev[k] === viewport[k])) return;
    this.viewport = viewport;

    const mobile = viewport.mobile && !viewport.desktopSite;
    let { width, height, dpr } = viewport;
    if (viewport.desktopSite && width < DESKTOP_WIDTH) {
      height = Math.round((height * DESKTOP_WIDTH) / width);
      dpr = Math.max(1, (dpr * width) / DESKTOP_WIDTH);
      width = DESKTOP_WIDTH;
    }
    dpr = Math.min(dpr, MAX_STREAM_DPR);
    this.cssSize = { width, height };

    const major = this.browser.majorVersion;
    await Promise.all([
      this.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile }),
      this.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: mobile, maxTouchPoints: mobile ? 5 : 1 }),
      this.cdp.send('Emulation.setUserAgentOverride', {
        userAgent: userAgent(major, mobile),
        acceptLanguage: ACCEPT_LANGUAGE,
        platform: mobile ? 'Linux armv8l' : 'Win32',
        userAgentMetadata: userAgentMetadata(major, mobile),
      }),
    ]);

    // Sites decide mobile vs desktop layout at load time, so switching needs a reload.
    const switched = this.uaMobile !== null && this.uaMobile !== mobile;
    this.uaMobile = mobile;
    if (switched && this.page.url() !== 'about:blank') this.navigate('reload');

    // The frame cap has both dimensions: a height-only change (full screen, the keyboard) needs a restart too.
    if (this.streaming && (Math.round(width * dpr) !== this.streamWidth || Math.round(height * dpr) !== this.streamHeight)) {
      await this.stopScreencast();
      await this.startScreencast();
    }
  }

  // --- screencast ----------------------------------------------------------

  async startScreencast() {
    if (this.streaming || this.closed || !this.cssSize) return;
    this.streaming = true;
    const dpr = Math.min(this.viewport.dpr, MAX_STREAM_DPR);
    this.streamWidth = Math.round(this.cssSize.width * dpr);
    this.streamHeight = Math.round(this.cssSize.height * dpr);
    await this.cdp.send('Page.startScreencast', {
      format: 'jpeg',
      quality: this.browser.streamQuality,
      maxWidth: this.streamWidth,
      maxHeight: this.streamHeight,
      everyNthFrame: 1,
    });
  }

  async stopScreencast() {
    if (!this.streaming) return;
    this.streaming = false;
    clearTimeout(this.ackTimer);
    this.pendingAck = null;
    await this.cdp.send('Page.stopScreencast').catch(() => {});
  }

  onFrame({ data, metadata, sessionId }) {
    const frame = {
      jpeg: Buffer.from(data, 'base64'),
      width: metadata.deviceWidth,
      height: metadata.deviceHeight,
    };
    this.lastFrame = frame;
    this.pendingAck = sessionId;
    this.emit('frame', frame);
    // Chromium sends the next frame only after an ack. Viewers ack once they have drawn
    // the frame, so slow links get fewer frames instead of a growing backlog.
    clearTimeout(this.ackTimer);
    this.ackTimer = setTimeout(() => this.ackFrame(), 1000);
  }

  ackFrame() {
    if (this.pendingAck === null) return;
    const sessionId = this.pendingAck;
    this.pendingAck = null;
    clearTimeout(this.ackTimer);
    this.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
  }

  // --- viewers -------------------------------------------------------------

  // Screencast runs while anyone watches in stream mode, recording while anyone watches
  // in mirror mode; a tab with both kinds of viewers does both.
  async addViewer(viewer, mode) {
    this.dropViewer(viewer);
    this.viewers.set(viewer, mode);
    this.lastSeen = Date.now();
    this.flash.update().catch((err) => console.error('flash runtime', err.message));
    if (mode === 'mirror') {
      await this.mirror.addViewer(viewer);
    } else {
      await this.startScreencast().catch((err) => console.error('screencast', err.message));
    }
  }

  removeViewer(viewer) {
    if (!this.dropViewer(viewer)) return;
    this.flash.update().catch((err) => console.error('flash runtime', err.message));
  }

  // Removes a viewer without re-deciding where Flash runs (addViewer does that once).
  dropViewer(viewer) {
    const mode = this.viewers.get(viewer);
    if (!mode) return false;
    this.viewers.delete(viewer);
    this.lastSeen = Date.now();
    if (mode === 'mirror') this.mirror.removeViewer(viewer);
    else if (![...this.viewers.values()].includes('stream')) this.stopScreencast();
    return true;
  }

  // A trusted tap/click at viewport coordinates: touch on mobile-emulated pages, so
  // touch-only handlers fire, and mouse otherwise.
  async tap(x, y, { button = 'left', clickCount = 1 } = {}) {
    if (this.uaMobile && button === 'left') {
      const points = [{ x, y, id: 0, radiusX: 8, radiusY: 8, force: 1 }];
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points });
      await this.cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await this.cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
      for (const type of ['mousePressed', 'mouseReleased']) {
        await this.cdp.send('Input.dispatchMouseEvent', { type, x, y, button, buttons: type === 'mousePressed' ? 1 : 0, clickCount });
      }
    }
    this.checkFocus();
  }

  // --- navigation ----------------------------------------------------------

  navigate(action, url) {
    this.lastSeen = Date.now();
    const opts = { waitUntil: 'commit', timeout: 30000 };
    let op;
    let upgraded = null;
    switch (action) {
      case 'goto':
        upgraded = this.browser.httpsOnly ? upgradedUrl(url) : null;
        if (upgraded) this.browser.noteUpgrade(upgraded);
        op = this.page.goto(upgraded ?? url, opts);
        break;
      case 'back':
        op = this.page.goBack(opts);
        break;
      case 'forward':
        op = this.page.goForward(opts);
        break;
      case 'reload':
        op = this.page.reload(opts);
        break;
      case 'stop':
        op = this.cdp.send('Page.stopLoading');
        break;
      default:
        return;
    }
    op.catch((err) => {
      const msg = err.message.split('\n')[0];
      // Aborted navigations (stop, or a newer navigation) are not errors worth showing.
      if (/ERR_ABORTED|frame was detached|Target.*closed/.test(msg)) return;
      // The failed upgraded request already said so (requestfailed above).
      if (upgraded && /net::ERR_/.test(msg)) return;
      this.emit('error', upgraded ? httpsOnlyMessage(msg) : msg);
    });
  }

  // --- input ---------------------------------------------------------------

  async input(msg) {
    this.lastSeen = Date.now();
    const endsTap = (msg.t === 'mouse' && msg.action === 'up') || (msg.t === 'touch' && msg.action === 'end')
      || (msg.t === 'key' && msg.key === 'Tab');
    if (endsTap) this.checkFocus();
    switch (msg.t) {
      case 'mouse': {
        const type = { move: 'mouseMoved', down: 'mousePressed', up: 'mouseReleased' }[msg.action];
        if (!type) return;
        await this.cdp.send('Input.dispatchMouseEvent', {
          type,
          x: num(msg.x),
          y: num(msg.y),
          button: ['left', 'middle', 'right'].includes(msg.button) ? msg.button : 'none',
          buttons: Number.isInteger(msg.buttons) ? msg.buttons : 0,
          clickCount: Number.isInteger(msg.clickCount) ? msg.clickCount : 0,
          modifiers: clampMods(msg.mods),
        });
        break;
      }
      case 'wheel':
        await this.cdp.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: num(msg.x),
          y: num(msg.y),
          deltaX: num(msg.dx),
          deltaY: num(msg.dy),
          modifiers: clampMods(msg.mods),
        });
        break;
      case 'touch': {
        const type = { start: 'touchStart', move: 'touchMove', end: 'touchEnd', cancel: 'touchCancel' }[msg.action];
        if (!type) return;
        const points = Array.isArray(msg.points) ? msg.points.slice(0, 10) : [];
        await this.cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: type === 'touchEnd' || type === 'touchCancel'
            ? []
            : points.map((p) => ({ x: num(p.x), y: num(p.y), id: num(p.id), radiusX: 8, radiusY: 8, force: 1 })),
          modifiers: clampMods(msg.mods),
        });
        break;
      }
      case 'key':
        if (typeof msg.key !== 'string' || msg.key.length > 40) return;
        if (msg.action === 'down') await this.page.keyboard.down(msg.key);
        else if (msg.action === 'up') await this.page.keyboard.up(msg.key);
        else await this.page.keyboard.press(msg.key);
        break;
      case 'text':
        if (typeof msg.text === 'string' && msg.text) {
          await this.cdp.send('Input.insertText', { text: msg.text.slice(0, 10000) });
        }
        break;
    }
  }

  // Tells viewers whether a text field has focus, so touch clients can raise the soft
  // keyboard right after the tap that focused it. In mirror mode it also names the
  // field's node id, so the replay can move its focus along.
  checkFocus() {
    clearTimeout(this.focusTimer);
    this.focusTimer = setTimeout(async () => {
      const focus = await this.page.evaluate((G) => {
        const NON_TEXT = ['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden'];
        let el = document.activeElement;
        for (;;) {
          if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
          else if (el?.tagName === 'IFRAME') {
            try {
              el = el.contentDocument.activeElement;
            } catch {
              return { editable: false }; // cross-origin frame: unknown
            }
          } else break;
        }
        if (!el) return { editable: false };
        const editable = el.isContentEditable || el.tagName === 'TEXTAREA'
          || (el.tagName === 'INPUT' && !NON_TEXT.includes(el.type) && !el.readOnly && !el.disabled);
        const id = window[G]?.recording ? window[G].idOf(el) : -1;
        return { editable, id: id > 0 ? id : null };
      }, RECORDER_GLOBAL).catch(() => ({ editable: false }));
      this.emit('focus', focus);
    }, 150);
  }

  // --- dialogs -------------------------------------------------------------

  onDialog(dialog) {
    if (dialog.type() === 'beforeunload') return dialog.accept().catch(() => {});
    if (!this.viewers.size) return dialog.dismiss().catch(() => {});
    const id = `${this.id}:${Date.now()}`;
    const timer = setTimeout(() => this.replyDialog(id, { accept: false }), 60000);
    this.pendingDialog = { id, dialog, timer };
    this.emit('dialog', { id, kind: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue() });
  }

  replyDialog(id, { accept, text }) {
    const pending = this.pendingDialog;
    if (!pending || pending.id !== id) return;
    this.pendingDialog = null;
    clearTimeout(pending.timer);
    const done = accept
      ? pending.dialog.accept(typeof text === 'string' ? text : undefined)
      : pending.dialog.dismiss();
    done.catch(() => {});
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.ackTimer);
    clearTimeout(this.refreshTimer);
    await this.page.close().catch(() => {});
  }
}

export class Browser extends EventEmitter {
  constructor({ dataDir, maxTabs = 4, idleMs = 15 * 60 * 1000, streamQuality = 70, cleaner = null, bridge, internalBase, native, downloads = null, uploads = null }) {
    super();
    this.downloads = downloads;
    this.uploads = uploads;
    this.cleaner = cleaner;
    this.flashModeFile = path.join(dataDir, 'flash-mode.json');
    let mode = 'ruffle';
    try {
      mode = JSON.parse(fs.readFileSync(this.flashModeFile, 'utf8')).mode;
    } catch {
      // first run
    }
    this.upgrades = new Map();
    this.httpsOnlyFile = path.join(dataDir, 'https-only.json');
    try {
      this.httpsOnly = JSON.parse(fs.readFileSync(this.httpsOnlyFile, 'utf8')).on === true;
    } catch {
      this.httpsOnly = false; // first run
    }
    this.flashOptions = { bridge, internalBase, native, prefs: { mode: FLASH_MODES.includes(mode) ? mode : 'ruffle' } };
    this.profileDir = path.join(dataDir, 'profile');
    this.maxTabs = maxTabs;
    this.idleMs = idleMs;
    this.streamQuality = streamQuality;
    this.tabs = new Map();
    this.nextId = 1;
    this.ctx = null;
    this.launching = null;
    this.expectingPages = 0;
    this.emptySince = Date.now();
    this.reaper = setInterval(() => this.reap(), 60 * 1000);
    this.reaper.unref();
  }

  context() {
    if (this.ctx) return Promise.resolve(this.ctx);
    this.launching ??= this.launch().finally(() => {
      this.launching = null;
    });
    return this.launching;
  }

  async launch() {
    fs.mkdirSync(this.profileDir, { recursive: true });
    // A container restart leaves Chromium's profile lock behind, pointing at a dead PID.
    for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
      fs.rmSync(path.join(this.profileDir, name), { force: true });
    }
    const ctx = await chromium.launchPersistentContext(this.profileDir, {
      headless: true,
      viewport: null,
      locale: 'zh-TW',
      timezoneId: 'Asia/Taipei',
      // Server-side Ruffle loads its script and wasm from alight into arbitrary sites,
      // whose CSP would otherwise block them.
      bypassCSP: true,
      // Saved by downloads.js into /data/downloads.
      acceptDownloads: true,
      args: [
        '--disable-blink-features=AutomationControlled',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-default-apps',
        '--disable-translate',
        '--no-first-run',
        '--metrics-recording-only',
        '--mute-audio',
        '--renderer-process-limit=2',
        // Server-side Ruffle and its socket bridge live on 127.0.0.1, which Chromium's local
        // network access checks refuse to a public https page (hua.61.com.tw).
        '--disable-features=LocalNetworkAccessChecks,PrivateNetworkAccessSendPreflights,PrivateNetworkAccessRespectPreflightResults,BlockInsecurePrivateNetworkRequests',
        // Headless screencast captures at this scale regardless of the emulated
        // deviceScaleFactor; startScreencast's maxWidth scales down for low-DPR clients.
        `--force-device-scale-factor=${MAX_STREAM_DPR}`,
      ],
    });
    // A persistent context has no Browser object to ask for the version, so read it from
    // the blank page Chromium opens at startup. That page is reused as the first tab.
    const probe = ctx.pages()[0] ?? (await ctx.newPage());
    const ua = await probe.evaluate(() => navigator.userAgent);
    this.majorVersion = ua.match(/Chrome\/(\d+)/)?.[1] ?? '140';
    this.spare = probe;
    ctx.on('page', (page) => this.onPage(page));
    ctx.on('close', () => {
      this.ctx = null;
      for (const tab of this.tabs.values()) tab.closed = true;
      this.tabs.clear();
      this.emit('tabs');
    });
    this.ctx = ctx;
    console.log(`chromium ${this.majorVersion} started`);
    return ctx;
  }

  list() {
    return [...this.tabs.values()].map((t) => t.info());
  }

  get(id) {
    return this.tabs.get(id);
  }

  async register(page, viewport) {
    // Blocking must be in place before the tab navigates anywhere.
    await this.cleaner?.enable(page).catch((err) => console.error('adblock enable', err.message));
    // Registered after the ad blocker, so it runs first; everything else falls through to it.
    await page.route((url) => url.protocol === 'http:', (route) => {
      const https = this.httpsOnly ? upgradedUrl(route.request().url()) : null;
      if (!https) return route.fallback();
      this.noteUpgrade(https);
      return route.fulfill({ status: 307, headers: { location: https, 'cache-control': 'no-store' } });
    });
    const cdp = await page.context().newCDPSession(page);
    const tab = new Tab(this.nextId++, page, cdp, this);
    await Promise.all([tab.flash.install(), tab.init()]);
    await tab.setViewport(viewport);
    tab.on('update', () => this.emit('tabs'));
    this.tabs.set(tab.id, tab);
    this.emit('tabs');
    return tab;
  }

  async newTab(url, viewport) {
    if (this.tabs.size >= this.maxTabs) throw new Error(`最多只能開 ${this.maxTabs} 個分頁`);
    const ctx = await this.context();
    let page = this.spare;
    this.spare = null;
    if (!page || page.isClosed()) {
      this.expectingPages++;
      page = await ctx.newPage();
    }
    const tab = await this.register(page, viewport);
    if (url) tab.navigate('goto', url);
    return tab;
  }

  // Pages the site opened itself (window.open, target=_blank).
  async onPage(page) {
    if (this.expectingPages > 0) {
      this.expectingPages--;
      return;
    }
    const openerPage = await page.opener().catch(() => null);
    const opener = [...this.tabs.values()].find((t) => t.page === openerPage)
      ?? [...this.tabs.values()].sort((a, b) => b.lastSeen - a.lastSeen)[0];

    if (this.tabs.size < this.maxTabs) {
      const tab = await this.register(page, opener?.viewport);
      this.emit('popup', { openerId: opener?.id, id: tab.id });
      return;
    }
    // Out of tabs: load the popup's URL in the opener instead.
    if (page.url() === 'about:blank') {
      await page.waitForEvent('framenavigated', { timeout: 5000 }).catch(() => {});
    }
    const url = page.url();
    await page.close().catch(() => {});
    if (opener && url !== 'about:blank') opener.navigate('goto', url);
  }

  forget(tab) {
    this.uploads?.forgetTab(tab.id);
    if (!this.tabs.delete(tab.id)) return;
    tab.closed = true;
    tab.emit('closed');
    if (!this.tabs.size) this.emptySince = Date.now();
    this.emit('tabs');
  }

  async closeTab(id) {
    const tab = this.tabs.get(id);
    if (!tab) return;
    await tab.close();
    this.forget(tab);
  }

  get flashMode() {
    return this.flashOptions.prefs.mode;
  }

  // Server-wide: the page runtimes depend on it, and a game must not run twice.
  setFlashMode(mode) {
    if (!FLASH_MODES.includes(mode)) throw new Error('bad Flash mode');
    if (mode === this.flashMode) return;
    this.flashOptions.prefs.mode = mode;
    fs.writeFileSync(this.flashModeFile, JSON.stringify({ mode }));
    for (const tab of this.tabs.values()) tab.flash.update().catch((err) => console.error('flash runtime', err.message));
    this.emit('flash-mode', mode);
  }

  // https URLs that exist only because of the upgrade, so a failure to load one can say so.
  noteUpgrade(url) {
    const now = Date.now();
    this.upgrades.set(url, now);
    for (const [u, t] of this.upgrades) if (now - t > 60000) this.upgrades.delete(u);
  }

  wasUpgraded(url) {
    return this.httpsOnly && Date.now() - (this.upgrades.get(url) ?? 0) < 60000;
  }

  // Server-wide, like the Flash mode: plain-http requests go to https and never fall back.
  setHttpsOnly(on) {
    on = Boolean(on);
    if (on === this.httpsOnly) return;
    this.httpsOnly = on;
    fs.writeFileSync(this.httpsOnlyFile, JSON.stringify({ on }));
    this.emit('https-only', on);
  }

  reap() {
    const now = Date.now();
    // Tabs are never closed for being unwatched: they live until the user closes them, so a
    // game or a login survives a phone going to sleep. maxTabs is the resource cap.
    // Free Chromium's memory when no tab has been open for a while.
    if (this.ctx && !this.tabs.size && now - this.emptySince > this.idleMs) {
      console.log('closing idle browser');
      const ctx = this.ctx;
      this.ctx = null;
      this.spare = null;
      ctx.close().catch(() => {});
    }
  }

  async shutdown() {
    clearInterval(this.reaper);
    await this.ctx?.close().catch(() => {});
  }
}
