// Flash for one tab.
//
// The server's Chromium has no Flash, and pages that detect it (swfobject on
// hua.61.com.tw) then never insert their <object>. So every page gets a fake "Shockwave
// Flash 32" plugin entry. Who actually runs the SWF depends on how the tab is watched:
//   - 'client': mirror mode. The <object>/<embed> stays inert on the server; each viewing
//     device runs Ruffle over it locally (with sound), see public/flash.js.
//   - 'server': stream mode. Ruffle is loaded into the page itself and the screencast
//     shows it.
// One game must never run twice (an MMO would log in twice), so switching runtime while
// a page has Flash content reloads it.
import crypto from 'node:crypto';
import { siteOf } from './native-sites.js';

const MODE_BINDING = `__pf_flash_${crypto.randomBytes(4).toString('hex')}`;
export const MISSING_SOCKET_RE = /Missing WebSocket proxy for host (\S+?),? port (\d+)/;

// Runs at document start in every frame. Kept self-contained: it is serialized.
function pageScript(binding) {
  const MIME = 'application/x-shockwave-flash';
  if (!navigator.mimeTypes[MIME]) {
    const plugin = { name: 'Shockwave Flash', filename: 'pepflashplayer.dll', description: 'Shockwave Flash 32.0 r0', version: '32.0.0.371', length: 1 };
    const mime = { type: MIME, suffixes: 'swf', description: 'Shockwave Flash', enabledPlugin: plugin };
    plugin[0] = mime;
    plugin.item = (i) => (i === 0 ? mime : null);
    plugin.namedItem = (n) => (n === MIME ? mime : null);
    // Wrap the real arrays so everything else about them keeps working.
    const wrap = (real, key, entry) => new Proxy(real, {
      get(target, prop) {
        if (prop === key) return entry;
        if (prop === 'length') return target.length + 1;
        if (prop === String(target.length)) return entry;
        if (prop === 'namedItem') return (n) => (n === key ? entry : target.namedItem(n));
        if (prop === 'item') return (i) => (i === target.length ? entry : target.item(i));
        const v = Reflect.get(target, prop, target);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const plugins = wrap(navigator.plugins, 'Shockwave Flash', plugin);
    const mimeTypes = wrap(navigator.mimeTypes, MIME, mime);
    Object.defineProperty(Navigator.prototype, 'plugins', { get: () => plugins, configurable: true });
    Object.defineProperty(Navigator.prototype, 'mimeTypes', { get: () => mimeTypes, configurable: true });
  }

  // Silence Ruffle's hardware acceleration warning modal in software rendering (e.g. headless Chromium).
  if (typeof Element !== 'undefined' && Element.prototype?.attachShadow && !Element.prototype.attachShadow._hwSilenced) {
    const origAttach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function(...args) {
      const shadow = origAttach.apply(this, args);
      const tag = (this.tagName || this.nodeName || '').toLowerCase();
      if (tag.startsWith('ruffle-') || tag.includes('ruffle')) {
        const style = document.createElement('style');
        style.textContent = `
          #hardware-acceleration-modal {
            display: none !important;
            visibility: hidden !important;
            opacity: 0 !important;
            pointer-events: none !important;
            width: 0 !important;
            height: 0 !important;
            overflow: hidden !important;
            position: absolute !important;
            left: -99999px !important;
          }
          .modal#hardware-acceleration-modal,
          div#hardware-acceleration-modal,
          div[id*="hardware-acceleration"] {
            display: none !important;
            visibility: hidden !important;
            opacity: 0 !important;
            pointer-events: none !important;
            width: 0 !important;
            height: 0 !important;
            overflow: hidden !important;
            position: absolute !important;
            left: -99999px !important;
          }
        `;
        shadow.appendChild(style);

        const silenceModal = (modal) => {
          if (!modal || modal._hwSilenced) return;
          modal._hwSilenced = true;
          modal.classList.add('hidden');
          modal.style?.setProperty?.('display', 'none', 'important');
          modal.style?.setProperty?.('visibility', 'hidden', 'important');
          modal.style?.setProperty?.('opacity', '0', 'important');
          modal.style?.setProperty?.('pointer-events', 'none', 'important');
          modal.style?.setProperty?.('width', '0', 'important');
          modal.style?.setProperty?.('height', '0', 'important');
          modal.style?.setProperty?.('position', 'absolute', 'important');
          modal.style?.setProperty?.('left', '-99999px', 'important');
          modal.textContent = '';

          if (modal.classList?.remove) {
            const origRemove = modal.classList.remove.bind(modal.classList);
            modal.classList.remove = (...args) => {
              const filtered = args.filter((c) => c !== 'hidden');
              if (filtered.length) origRemove(...filtered);
            };
          }
        };

        const check = () => {
          const modal = shadow.getElementById?.('hardware-acceleration-modal')
            || shadow.querySelector?.('#hardware-acceleration-modal, [id*="hardware-acceleration"]');
          if (modal) silenceModal(modal);
        };

        check();
        if (typeof MutationObserver !== 'undefined') {
          const observer = new MutationObserver(() => check());
          observer.observe(shadow, { childList: true, subtree: true });
        }
      }
      return shadow;
    };
    Element.prototype.attachShadow._hwSilenced = true;
  }

  // Ask the server whether this tab runs Flash here; if so, load Ruffle's polyfill.
  const ask = window[binding];
  if (typeof ask !== 'function') return;
  ask().then(({ runtime, config }) => {
    if (runtime !== 'server' || window.RufflePlayer?.invoked) return;
    window.RufflePlayer = Object.assign(window.RufflePlayer ?? {}, { config });
    const script = document.createElement('script');
    script.src = `${config.publicPath}ruffle.js`;
    (document.head ?? document.documentElement).append(script);
  }, () => {});
}

// Which Flash the user wants (a server-wide setting, see Browser.setFlashMode):
//   'off'    - nothing runs SWFs;
//   'ruffle' - Ruffle, on the server or the client as described above;
//   'native' - pages with Flash open in the native Flash browser (native.js) by themselves.
export const FLASH_MODES = ['off', 'ruffle', 'native'];

export class FlashSupport {
  constructor(tab, { bridge, internalBase, native, prefs }) {
    this.tab = tab;
    this.bridge = bridge;
    this.internalBase = internalBase;
    this.native = native;
    this.prefs = prefs; // { mode }, shared by every tab
    this.runtime = this.wantedRuntime();
    this.installed = null;
  }

  // 'server' | 'client' (Ruffle) or 'none'.
  wantedRuntime() {
    if (this.prefs.mode !== 'ruffle') return 'none';
    return [...this.tab.viewers.values()].includes('stream') ? 'server' : 'client';
  }

  ruffleConfig() {
    return {
      publicPath: `${this.internalBase}/vendor/ruffle/`,
      polyfills: true,
      // Our fake plugin would otherwise make Ruffle step aside for "real" Flash.
      favorFlash: false,
      autoplay: 'on',
      unmuteOverlay: 'hidden',
      splashScreen: false,
      warnOnUnsupportedContent: false,
      letterbox: 'on',
      openUrlMode: 'allow',
      socketProxy: this.bridge.ruffleConfig(this.internalBase.replace(/^http/, 'ws'), true),
    };
  }

  install() {
    this.installed ??= (async () => {
      const page = this.tab.page;
      // Asked by every new document, so it always gets the current runtime and socket list.
      await page.exposeBinding(MODE_BINDING, () => ({ runtime: this.runtime, config: this.ruffleConfig() }));
      await page.addInitScript(`(${pageScript.toString()})(${JSON.stringify(MODE_BINDING)});`);
      page.on('console', (msg) => {
        const m = msg.text().match(MISSING_SOCKET_RE);
        if (!m) return;
        const host = m[1].toLowerCase();
        const port = Number(m[2]);
        // Auto-allow: Ruffle read its socket list at load, so reload once to pick up the pair.
        if (this.bridge.request(host, port)) this.tab.navigate('reload');
        else this.tab.emit('socket-request', { host, port });
      });
      page.on('load', () => {
        if (this.prefs.mode !== 'native') return;
        this.openNative().catch((err) => this.tab.emit('error', err.message));
      });
    })();
    return this.installed;
  }

  async hasFlash() {
    return this.tab.page
      .evaluate(() => Boolean(document.querySelector(
        'object[type*="flash" i], object[data$=".swf" i], object[classid*="D27CDB6E" i], embed[type*="flash" i], embed[src*=".swf" i], ruffle-object, ruffle-embed, ruffle-player',
      )))
      .catch(() => false);
  }

  // Native mode: a page with Flash opens in the native Flash browser. A running native
  // session on another page is never replaced behind the user's back (it may be a game).
  async openNative() {
    // swfobject and friends insert their <object> a moment after load.
    await new Promise((r) => setTimeout(r, 1500));
    if (this.prefs.mode !== 'native' || !(await this.hasFlash())) return;
    const url = this.tab.page.url();
    if (!this.native.isTrusted(url)) {
      let host = '';
      try {
        host = new URL(url).hostname;
      } catch {
        return;
      }
      this.tab.emit('native-untrusted', { url, host, site: siteOf(host) });
      return;
    }
    const running = this.native.state();
    if (running.running && running.url !== url) {
      this.tab.emit('error', '原生 Flash 正在執行另一個頁面；要換成這頁，請從選單選「用原生 Flash 開啟」');
      return;
    }
    // Not atomic with the check above (another device may be opening too), hence reuse.
    if (!running.running) await this.native.start(url, { reuse: true });
    this.tab.emit('native-show');
  }

  // Called whenever the tab's viewers or the Flash mode change.
  async update() {
    const wanted = this.wantedRuntime();
    if (wanted === this.runtime) return;
    this.runtime = wanted;
    if (await this.hasFlash()) {
      const why = { server: 'Flash 改在伺服器執行', client: 'Flash 改在你的裝置執行', none: 'Flash 設定已變更' }[wanted];
      this.tab.emit('error', `${why}，頁面重新載入中`);
      this.tab.navigate('reload');
    }
  }
}
