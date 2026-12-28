// Flash in mirror mode: the server page keeps its <object>/<embed> inert, and this device
// runs Ruffle over each one (so sound plays here and input is local). Players live in the
// app's own document, outside the sandboxed replay frame, positioned over the element they
// replace. Players are keyed by rrweb node id, so a fresh snapshot of the same page (which
// rebuilds every replay element) keeps a running game instead of restarting it. Everything a SWF loads goes through /proxy/raw/, and its TCP sockets through
// alight's /socket/ bridge for the host:port pairs the user has allowed.

import { t } from './lib/i18n.js';
import { absolutize, unproxy } from './lib/rewrite.js';

const SWF_SELECTOR = 'embed, object';
const SCAN_MS = 1000;
const MISSING_SOCKET_RE = /Missing WebSocket proxy for host (\S+?),? port (\d+)/;

let ruffleLoading = null;

// Ruffle displays a modal prompt (#hardware-acceleration-modal) whenever software rendering
// (Adapter Device Type: Cpu) is detected, such as when hardware acceleration is disabled in the
// browser. Injects CSS and hides the modal in Ruffle's shadow DOM without breaking player APIs.
export function silenceHardwareAccelerationModal(shadow) {
  if (!shadow || shadow._hwModalSilenced || typeof document === 'undefined') return;
  shadow._hwModalSilenced = true;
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

export function installRuffleShadowHook() {
  if (typeof Element === 'undefined' || !Element.prototype?.attachShadow || Element.prototype.attachShadow._hwSilenced) return;
  const origAttach = Element.prototype.attachShadow;
  Element.prototype.attachShadow = function(...args) {
    const shadow = origAttach.apply(this, args);
    const tag = (this.tagName || this.nodeName || '').toLowerCase();
    if (tag.startsWith('ruffle-') || tag.includes('ruffle')) {
      silenceHardwareAccelerationModal(shadow);
    }
    return shadow;
  };
  Element.prototype.attachShadow._hwSilenced = true;
}

function loadRuffle() {
  ruffleLoading ??= new Promise((resolve, reject) => {
    installRuffleShadowHook();
    window.RufflePlayer = window.RufflePlayer ?? {};
    // Only explicit players: the app page itself has nothing to polyfill.
    window.RufflePlayer.config = { publicPath: '/vendor/ruffle/', polyfills: false };
    const script = document.createElement('script');
    script.src = '/vendor/ruffle/ruffle.js';
    script.onload = () => resolve(window.RufflePlayer.newest());
    script.onerror = () => {
      ruffleLoading = null;
      reject(new Error(t('flash.ruffle.err')));
    };
    document.head.append(script);
  });
  return ruffleLoading;
}

function isSwf(el, url) {
  const type = (el.getAttribute('type') ?? '').toLowerCase();
  const classid = (el.getAttribute('classid') ?? '').toLowerCase();
  return type.includes('flash') || classid.includes('d27cdb6e') || /\.swf(\?|#|$)/i.test(url ?? '');
}

function params(el) {
  const out = {};
  if (el.tagName === 'OBJECT') {
    for (const p of el.querySelectorAll(':scope > param')) {
      const name = p.getAttribute('name');
      if (name) out[name.toLowerCase()] = p.getAttribute('value') ?? '';
    }
  } else {
    for (const a of el.attributes) out[a.name.toLowerCase()] = a.value;
  }
  return out;
}

// The movie behind an <object>/<embed> (null if it is not Flash): its URL, the base that
// relative URLs inside the movie resolve against, and its flashvars.
export function swfSource(el, pageUrl) {
  const p = params(el);
  const raw = el.tagName === 'OBJECT' ? (el.getAttribute('data') || p.movie || p.src) : el.getAttribute('src');
  if (!raw) return null;
  const url = unproxy(raw) ?? absolutize(raw, pageUrl);
  if (!url || !isSwf(el, url)) return null;
  // Flash resolves the SWF's relative URLs against the page (or its base param).
  const base = (p.base && absolutize(p.base, pageUrl)) || pageUrl || url;
  return { url, base, flashvars: p.flashvars ?? '' };
}

export class FlashView {
  constructor({ mirror, send, onHint, onNative }) {
    this.mirror = mirror;
    this.send = send;
    this.onHint = onHint;
    this.onNative = onNative; // (pageUrl) the user wants this movie in native Flash
    this.sockets = [];
    this.players = new Map(); // rrweb node id -> { el, player, key, wantsSocket }
    this.active = false;
    this.asked = new Set();

    this.layer = document.createElement('div');
    this.layer.className = 'flash-layer';
    // Next to the replay root, not in it: a replay reset empties the root.
    mirror.container.append(this.layer);
    mirror.onReset = () => this.clear();

    // Ruffle reports a socket it has no proxy for as a console warning from its wasm core.
    for (const level of ['warn', 'error', 'log']) {
      const orig = console[level].bind(console);
      console[level] = (...args) => {
        const m = args.map(String).join(' ').match(MISSING_SOCKET_RE);
        if (m) this.socketMissing(m[1], Number(m[2]));
        orig(...args);
      };
    }

    setInterval(() => this.active && this.scan(), SCAN_MS);
    const tick = () => {
      if (this.active && this.players.size) this.position();
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  setActive(active) {
    this.active = active;
    this.layer.hidden = !active;
    if (!active) this.clear();
  }

  // Tab switch, page change, or leaving mirror mode.
  clear() {
    for (const { player } of this.players.values()) player?.remove();
    this.players.clear();
  }

  setSockets(list) {
    this.sockets = list ?? [];
    // Players read socketProxy when they load: restart the ones that asked for a socket.
    for (const [id, entry] of this.players) {
      if (!entry.wantsSocket) continue;
      entry.player?.remove();
      this.players.delete(id);
    }
    if (this.active) this.scan();
  }

  socketMissing(host, port) {
    for (const entry of this.players.values()) entry.wantsSocket = true;
    const key = `${host}:${port}`;
    if (this.asked.has(key) || this.sockets.some((s) => s.host === host && s.port === port)) return;
    this.asked.add(key);
    if (this.autoSockets) this.send({ type: 'socket.allow', host, port });
    else askSocket(host, port, this.send);
  }

  // The documents of the replay, nested frames included, with each frame's offset.
  *frames() {
    const top = this.mirror.doc;
    if (!top) return;
    const stack = [{ doc: top, frame: this.mirror.replayer?.iframe }];
    while (stack.length) {
      const item = stack.pop();
      yield item;
      for (const f of item.doc.querySelectorAll('iframe')) {
        try {
          if (f.contentDocument) stack.push({ doc: f.contentDocument, frame: f, parent: item });
        } catch {
          // cross-origin frames in the replay are empty anyway
        }
      }
    }
  }

  sourceOf(el) {
    return swfSource(el, this.mirror.pageUrl);
  }

  scan() {
    const seen = new Set();
    for (const { doc } of this.frames()) {
      for (const el of doc.querySelectorAll(SWF_SELECTOR)) {
        // An <embed> inside an <object> is the same movie for other browsers.
        if (el.tagName === 'EMBED' && el.parentElement?.tagName === 'OBJECT' && this.sourceOf(el.parentElement)) continue;
        const src = this.sourceOf(el);
        const id = this.mirror.idOf(el);
        if (!src || !id) continue;
        seen.add(id);
        const key = `${src.url}|${src.flashvars}`;
        const entry = this.players.get(id);
        if (entry?.key === key) {
          entry.el = el;
          continue;
        }
        entry?.player?.remove();
        this.create(id, el, src, key).catch((err) => this.onHint?.(err.message));
      }
    }
    for (const [id, entry] of this.players) {
      if (seen.has(id)) continue;
      entry.player?.remove();
      this.players.delete(id);
    }
  }

  async create(id, el, src, key) {
    const entry = { el, player: null, key, wantsSocket: false };
    this.players.set(id, entry);
    const ruffle = await loadRuffle();
    if (this.players.get(id) !== entry) return;
    const player = ruffle.createPlayer();
    silenceHardwareAccelerationModal(player.shadowRoot);
    player.style.width = '100%';
    player.style.height = '100%';
    // entry.player is the positioned box: the Ruffle player plus a "native Flash" button
    // for movies Ruffle cannot run.
    const box = document.createElement('div');
    box.className = 'flash-player';
    const native = document.createElement('button');
    native.type = 'button';
    native.className = 'flash-native-btn';
    native.textContent = t('native.title');
    native.style.top = '4px';
    native.style.right = '4px';
    native.addEventListener('click', () => this.onNative?.(this.mirror.pageUrl));
    box.append(player, native);
    entry.player = box;
    this.layer.append(box);
    this.position();
    const api = typeof player.ruffle === 'function' ? player.ruffle() : player;
    const origin = location.origin;
    const wsOrigin = origin.replace(/^http/, 'ws');
    await api.load({
      // Absolute: the rewrite rule below sends it (like everything else it loads) through
      // /proxy/raw/, and would wrap an already proxied URL a second time.
      url: src.url,
      base: src.base,
      parameters: src.flashvars,
      allowScriptAccess: false,
      autoplay: 'on',
      unmuteOverlay: 'visible',
      splashScreen: false,
      letterbox: 'on',
      warnOnUnsupportedContent: false,
      // navigateToURL would leave alight; links go through the address bar instead.
      openUrlMode: 'deny',
      // Every absolute URL the movie loads (resolved against `base`) goes through alight.
      urlRewriteRules: [[/^(https?:\/\/.*)$/i, `${origin}/proxy/raw/$1`]],
      socketProxy: this.sockets.map(({ host, port }) => ({
        host,
        port,
        proxyUrl: `${wsOrigin}/socket/${encodeURIComponent(host)}/${port}`,
      })),
    });
  }

  // Keeps each player over its element: replay frame offset + element rect, times the
  // replay's scale.
  position() {
    const scale = this.mirror.scale ?? 1;
    const rootRect = this.mirror.container.getBoundingClientRect();
    for (const { el, player } of this.players.values()) {
      if (!player || !el.isConnected) continue;
      let rect = el.getBoundingClientRect();
      let x = rect.left;
      let y = rect.top;
      // Walk up through nested replay frames to the top replay iframe.
      let win = el.ownerDocument.defaultView;
      while (win && win.frameElement && win.frameElement !== this.mirror.replayer?.iframe) {
        const fr = win.frameElement.getBoundingClientRect();
        x += fr.left;
        y += fr.top;
        win = win.parent;
      }
      const top = this.mirror.replayer?.iframe?.getBoundingClientRect();
      if (!top) continue;
      const left = top.left - rootRect.left + x * scale;
      const tp = top.top - rootRect.top + y * scale;
      const w = rect.width * scale;
      const h = rect.height * scale;
      player.style.transform = `translate(${left}px, ${tp}px)`;
      player.style.width = `${w}px`;
      player.style.height = `${h}px`;
      player.hidden = w < 2 || h < 2;
    }
  }
}

// Shared by both modes: stream mode hears about missing sockets from the server.
export function askSocket(host, port, send) {
  const ok = confirm(t('flash.socket.confirm', { host, port }));
  if (ok) send({ type: 'socket.allow', host, port });
}
