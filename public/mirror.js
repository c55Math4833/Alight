// Mirror mode: replays the server page's DOM (rrweb events) in a sandboxed iframe and
// turns local interaction into actions on the real page, addressed by rrweb node id.
//
// The replay iframe is sandboxed with allow-same-origin only, so nothing from the remote
// page ever runs here; this script reaches into it to listen for input.

import { Replayer } from '/vendor/rrweb.mjs';
import { TrackpadGestures } from './lib/gestures.js';
import { t } from './lib/i18n.js';
import { filterEvents, isTextField } from './lib/mirror-events.js';
import { rewriteEvents, unproxy } from './lib/rewrite.js';

const HOVER_MS = 200;
const SCROLL_MS = 100;

export class MirrorView {
  constructor({ container, send, settings, onHint, onFieldFocus, onNoField }) {
    this.container = container;
    this.send = send;
    this.settings = settings;
    this.onHint = onHint;
    this.onFieldFocus = onFieldFocus; // (focused: boolean) a replay text field gained or lost focus
    this.onNoField = onNoField; // a keyboard was asked for with no replay text field to type in
    this.parkedId = null; // field blurred by the keyboard button, to bring back on the next press
    this.replayer = null;
    this.size = null;
    this.focusId = null;
    this.localScroll = new Map(); // node id -> time of last local scroll
    this.remoteScroll = new Map(); // node id -> {x, y} last applied from the server
    this.bound = new WeakSet();
    this.cursor = { x: 40, y: 40 };
    this.placeholders = new Set(); // /proxy paths the server answered with a placeholder
    this.pageHost = '';

    this.root = document.createElement('div');
    this.root.className = 'mirror-root';
    this.layer = document.createElement('div');
    this.layer.className = 'mirror-trackpad';
    this.cursorEl = document.createElement('div');
    this.cursorEl.className = 'trackpad-cursor';
    this.layer.append(this.cursorEl);
    container.append(this.root, this.layer);

    // An X at the top-right corner of the image under the pointer (or last touched), to
    // remove that image from the page. One button, moved to whichever image is active.
    this.removed = new Set(); // /proxy paths (or plain src) of images the user removed
    this.xImg = null;
    this.xTimer = 0;
    this.xBtn = document.createElement('button');
    this.xBtn.type = 'button';
    this.xBtn.className = 'mirror-img-x';
    this.xBtn.textContent = '✕';
    this.xBtn.title = t('mirror.img.remove');
    this.xBtn.hidden = true;
    this.xBtn.addEventListener('pointerenter', () => clearTimeout(this.xTimer));
    this.xBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (this.xImg) this.removeImage(this.xImg);
    });
    container.append(this.xBtn);

    this.gestures = new TrackpadGestures({
      move: (dx, dy) => this.moveCursor(dx, dy),
      click: (button, count) => this.trackpadClick(button, count),
      press: () => {},
      release: () => {},
      scroll: (dx, dy) => this.scrollAtCursor(dx, dy),
      zoom: () => {},
      keyboard: () => this.focusAtCursor(),
    });
    this.bindTrackpad();
    new ResizeObserver(() => this.layout()).observe(container);
    // Nested iframes appear through mutations; bind their documents as they show up.
    setInterval(() => this.bindFrames(), 1000);
  }

  get trackpad() {
    return matchMedia('(pointer: coarse)').matches && this.settings.mirrorTrackpad;
  }

  applySettings() {
    this.layer.hidden = !this.trackpad;
    this.gestures.speed = this.settings.speed;
    this.gestures.accel = this.settings.accel;
    this.placeCursor();
  }

  // --- replay --------------------------------------------------------------

  reset() {
    this.onReset?.();
    this.replayer?.destroy();
    this.root.replaceChildren();
    this.size = null;
    this.focusId = null;
    this.parkedId = null;
    this.localScroll.clear();
    this.remoteScroll.clear();
    this.replayer = new Replayer([], {
      root: this.root,
      liveMode: true,
      mouseTail: false,
      triggerFocus: false,
      pauseAnimation: false,
      showWarning: false,
      speed: 1,
      // Defaults for things the stripped page can no longer do itself.
      insertStyleRules: ['noscript { display: none !important; }'],
    });
    this.replayer.enableInteract();
    // Last line of defence: if anything ever navigates the replay frame itself (a missed
    // link click), throw it away and ask the server for a fresh snapshot.
    this.replayer.iframe.addEventListener('load', () => {
      let navigated;
      try {
        // rrweb rebuilds the frame with document.open(), which makes it adopt this page's
        // URL instead of about:blank. Treating that as a navigation made every rebuild
        // trigger a reset and a resync, i.e. an endless snapshot loop and a blank replay.
        const href = this.replayer.iframe.contentWindow.location.href;
        navigated = href !== 'about:blank' && href !== location.href;
      } catch {
        navigated = true;
      }
      if (navigated) {
        this.reset();
        this.send({ type: 'mirror', act: 'resync' });
      }
    });
    this.replayer.on('fullsnapshot-rebuilded', () => {
      this.bindFrames();
      this.layout();
    });
    this.replayer.on('resize', (dim) => {
      this.size = { w: dim.width, h: dim.height };
      this.layout();
    });
    this.replayer.startLive();
    this.lastTs = 0;
  }

  addEvents(events, tabId) {
    if (!this.replayer) this.reset();
    const now = Date.now();
    const kept = filterEvents(events, {
      focusId: this.focusId,
      recentlyScrolled: (id) => now - (this.localScroll.get(id) ?? 0) < 800,
    });
    const meta = kept.find((e) => e.type === 4);
    if (meta) {
      try {
        this.pageHost = new URL(meta.data.href).hostname;
        if (this.pageUrl !== meta.data.href) this.removed.clear();
        this.pageUrl = meta.data.href;
      } catch {
        this.pageHost = '';
        this.pageUrl = null;
      }
    }
    // Every image, stylesheet, font and video now loads through alight's proxy.
    rewriteEvents(kept, this.resourceOptions(tabId));
    for (const event of kept) {
      // Server clock timestamps are replaced with local arrival time, so live replay
      // applies everything immediately regardless of clock skew.
      this.lastTs = Math.max(now, this.lastTs);
      event.timestamp = this.lastTs;
      if (event.type === 3 && event.data.source === 3) {
        this.remoteScroll.set(event.data.id, { x: event.data.x, y: event.data.y });
      }
      this.replayer.addEvent(event);
    }
  }

  resourceOptions(tabId) {
    const s = this.settings;
    const allowList = (s.imageAllowList ?? []).map((h) => h.trim().toLowerCase()).filter(Boolean);
    const allowed = allowList.some((h) => this.pageHost === h || this.pageHost?.endsWith(`.${h}`));
    return {
      tab: tabId,
      // Resolves the relative URLs that CSS rules and attribute mutations still carry.
      base: this.pageUrl,
      // Images never need more pixels than the screen has.
      width: s.dataSaver || s.blockImages ?Math.ceil(this.container.clientWidth * Math.min(devicePixelRatio, 2)) : 0,
      dataSaver: Boolean(s.dataSaver) && !allowed,
      blockAll: Boolean(s.blockImages) && !allowed,
    };
  }

  // --- data saver placeholders ------------------------------------------------

  // The server replaced this proxied image with a tap-to-load placeholder.
  addPlaceholder(url) {
    this.placeholders.add(url);
  }

  // `/proxy?...` path of an <img>, as the server saw it.
  proxyPath(img) {
    try {
      const u = new URL(img.currentSrc || img.src, location.href);
      return u.pathname === '/proxy' ? u.pathname + u.search : null;
    } catch {
      return null;
    }
  }

  // Swaps an image for its full version: `force` skips the placeholder, `orig` also skips
  // resizing and re-encoding. Responsive sources are dropped so the browser cannot pick
  // another placeholder from srcset.
  loadFullImage(img, { orig = false } = {}) {
    const path = this.proxyPath(img);
    if (!path) return false;
    const u = new URL(path, location.href);
    u.searchParams.set('force', '1');
    if (orig) {
      u.searchParams.set('orig', '1');
      u.searchParams.delete('w');
    }
    img.removeAttribute('srcset');
    if (img.parentElement?.tagName === 'PICTURE') {
      for (const source of img.parentElement.querySelectorAll('source')) source.remove();
    }
    img.src = u.pathname + u.search;
    return true;
  }

  // --- remove-image button -------------------------------------------------

  // The image's own URL, not the /proxy URL it is fetched through: that one changes with the
  // data-saver settings and the tab, and a removed image has to stay removed across those.
  imageKey(img) {
    const src = img.currentSrc || img.src;
    return unproxy(src) ?? src;
  }

  removeImage(img) {
    this.removed.add(this.imageKey(img));
    this.hideImageX();
    this.applyRemoved();
  }

  // Removed images stay hidden when the page re-renders (a resync after a setting change, say)
  // or the same image shows up again.
  applyRemoved() {
    if (!this.removed.size || !this.doc) return;
    for (const img of this.doc.querySelectorAll('img')) {
      if (this.removed.has(this.imageKey(img))) img.style.setProperty('display', 'none', 'important');
    }
  }

  // A finger is imprecise: Chrome snaps a tap near a button to the button, so on a small image
  // the X would swallow taps meant for the image itself (a tap-to-load placeholder). Touch
  // therefore gets the X only on images big enough to leave their centre well clear of it.
  showImageX(img, touch = false) {
    const r = img.getBoundingClientRect();
    if (!img.isConnected || r.width < (touch ? 120 : 48) || r.height < (touch ? 96 : 48)) return;
    clearTimeout(this.xTimer);
    this.xImg = img;
    const scale = this.scale ?? 1;
    const frame = this.replayer.iframe.getBoundingClientRect();
    const box = this.container.getBoundingClientRect();
    const size = 26;
    const left = frame.left - box.left + (r.right * scale) - size - 4;
    const top = frame.top - box.top + (r.top * scale) + 4;
    // Keep it on screen when the image runs past the right or top edge.
    this.xBtn.style.left = `${Math.max(0, Math.min(left, box.width - size))}px`;
    this.xBtn.style.top = `${Math.max(0, top)}px`;
    this.xBtn.hidden = false;
  }

  hideImageX(delay = 0) {
    clearTimeout(this.xTimer);
    this.xTimer = setTimeout(() => {
      this.xBtn.hidden = true;
      this.xImg = null;
    }, delay);
  }

  get mirror() {
    return this.replayer?.getMirror();
  }

  get doc() {
    return this.replayer?.iframe?.contentDocument ?? null;
  }

  // Scale the replay down when the remote page is wider than the screen ("desktop site").
  layout() {
    const wrapper = this.root.querySelector('.replayer-wrapper');
    if (!wrapper || !this.size) return;
    const scale = Math.min(1, this.container.clientWidth / this.size.w);
    this.scale = scale;
    wrapper.style.transform = scale < 1 ? `scale(${scale})` : '';
    wrapper.style.transformOrigin = '0 0';
    this.placeCursor();
  }

  // The server page moved focus to another text field (e.g. Google's mobile search opens
  // an overlay with its own input): follow it, so typing continues in the right field.
  followFocus(id) {
    if (!id || id === this.focusId) return;
    const el = this.mirror?.getNode(id);
    if (!el || !isTextField(el)) return;
    el.focus({ preventScroll: true });
    this.focusId = id;
  }

  // The keyboard button: hides or shows the soft keyboard for the replay field being typed
  // in. Returns false when there is no such field (the caller then uses the page-level
  // keyboard instead).
  toggleKeyboard() {
    const field = this.focusId ? this.mirror?.getNode(this.focusId) : null;
    if (field && isTextField(field)) {
      this.parkedId = this.focusId;
      field.blur();
      return true;
    }
    const parked = this.parkedId ? this.mirror?.getNode(this.parkedId) : null;
    this.parkedId = null;
    if (parked?.isConnected && isTextField(parked)) {
      parked.focus({ preventScroll: true });
      return true;
    }
    return false;
  }

  // --- canvas / video screenshots -------------------------------------------

  showMedia(msg) {
    const el = this.mirror?.getNode(msg.id);
    if (!el) return;
    const img = new Image();
    img.onload = () => {
      if (el.tagName === 'CANVAS') {
        const ctx = el.getContext('2d');
        if (!ctx) return;
        const w = el.width || el.clientWidth;
        const h = el.height || el.clientHeight;
        ctx.drawImage(img, msg.inner.x * w, msg.inner.y * h, msg.inner.w * w, msg.inner.h * h);
      } else if (el.tagName === 'VIDEO') {
        el.poster = img.src;
        if (!this.videoHinted) {
          this.videoHinted = true;
          this.onHint?.(t('mirror.video.hint'));
        }
      }
    };
    img.src = `data:image/jpeg;base64,${msg.data}`;
  }

  // --- local input -> server actions -----------------------------------------

  idOf(node) {
    const id = this.mirror?.getId(node);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  // For nodes in nested iframes, also send the point relative to the outermost iframe
  // element, so the server can still act when it cannot resolve the node itself
  // (cross-origin frames keep their own ids on the server).
  frameFallback(el, clientX, clientY) {
    let win = el.ownerDocument.defaultView;
    let x = clientX;
    let y = clientY;
    let frameEl = null;
    while (win && win.frameElement && win.frameElement.ownerDocument !== this.doc && win.parent !== win) {
      const fe = win.frameElement;
      const r = fe.getBoundingClientRect();
      x += r.left + fe.clientLeft;
      y += r.top + fe.clientTop;
      win = win.parent;
    }
    if (win?.frameElement?.ownerDocument === this.doc) frameEl = win.frameElement;
    if (!frameEl) return undefined;
    const r = frameEl.getBoundingClientRect();
    const id = this.idOf(frameEl);
    return id ? { id, rx: x / r.width, ry: y / r.height } : undefined;
  }

  pointIn(el, clientX, clientY) {
    const r = el.getBoundingClientRect();
    return {
      rx: r.width ? (clientX - r.left) / r.width : 0.5,
      ry: r.height ? (clientY - r.top) / r.height : 0.5,
    };
  }

  sendClick(el, clientX, clientY, { button = 'left', clickCount = 1 } = {}) {
    const id = this.idOf(el);
    if (!id) return;
    const nested = el.ownerDocument !== this.doc;
    this.send({
      type: 'mirror',
      act: 'click',
      id,
      ...this.pointIn(el, clientX, clientY),
      button,
      clickCount,
      frame: nested ? this.frameFallback(el, clientX, clientY) : undefined,
    });
  }

  bindFrames() {
    const top = this.doc;
    if (!top) return;
    this.applyRemoved();
    const docs = [top];
    for (let i = 0; i < docs.length; i++) {
      this.bindDoc(docs[i]);
      for (const f of docs[i].querySelectorAll('iframe')) {
        try {
          if (f.contentDocument) docs.push(f.contentDocument);
        } catch {
          // ignore
        }
      }
    }
  }

  bindDoc(doc) {
    // Keyed on the root element, not the document: rrweb rebuilds with document.open(),
    // which keeps the Document object but drops every listener on it.
    const root = doc.documentElement;
    if (!root || this.bound.has(root)) return;
    this.bound.add(root);
    const fine = matchMedia('(pointer: fine)').matches;
    let hoverTimer = 0;
    let hoverTarget = null;
    const scrollTimers = new Map();

    // The remove-image X follows the pointer over images, and a touch on one.
    doc.addEventListener('pointerover', (e) => {
      if (e.target?.tagName === 'IMG') this.showImageX(e.target, e.pointerType === 'touch');
      else this.hideImageX(300);
    }, true);
    doc.addEventListener('pointerdown', (e) => {
      if (e.target?.tagName === 'IMG') this.showImageX(e.target, e.pointerType === 'touch');
      else this.hideImageX();
    }, true);
    doc.addEventListener('scroll', () => this.hideImageX(), true);

    doc.addEventListener('click', (e) => {
      const el = e.target instanceof doc.defaultView.Element ? e.target : e.target.parentElement;
      if (!el) return;
      // Tapping a data-saver placeholder loads that image instead of clicking through
      // (even when it sits inside a link); the next tap acts normally.
      if (el.tagName === 'IMG' && this.placeholders.has(this.proxyPath(el))) {
        e.preventDefault();
        this.placeholders.delete(this.proxyPath(el));
        this.loadFullImage(el);
        return;
      }
      // Text fields and selects keep their local behaviour (caret, native picker);
      // everything else (links, buttons, checkboxes, labels) acts only on the server.
      if (!isTextField(el) && el.tagName !== 'SELECT' && el.tagName !== 'OPTION') e.preventDefault();
      this.sendClick(el, e.clientX, e.clientY, { clickCount: Math.max(1, e.detail || 1) });
    }, true);

    // Long-press (or right-click) an image: show it uncompressed, at full resolution.
    doc.addEventListener('contextmenu', (e) => {
      const el = e.target;
      if (el?.tagName !== 'IMG' || !this.proxyPath(el)) return;
      if (new URL(this.proxyPath(el), location.href).searchParams.get('orig') === '1') return;
      e.preventDefault();
      this.loadFullImage(el, { orig: true });
      this.onHint?.(t('mirror.img.orig'));
    }, true);

    doc.addEventListener('submit', (e) => e.preventDefault(), true);

    doc.addEventListener('focusin', (e) => {
      const el = e.target;
      if (isTextField(el)) {
        this.focusId = this.idOf(el);
        this.parkedId = null;
        this.onFieldFocus?.(true);
      } else if (el.isContentEditable) this.onHint?.(t('mirror.editable.hint'));
    }, true);
    doc.addEventListener('focusout', (e) => {
      if (this.idOf(e.target) === this.focusId) {
        this.focusId = null;
        this.onFieldFocus?.(false);
      }
    }, true);

    const sendValue = (el) => {
      const id = this.idOf(el);
      if (!id) return;
      const nested = el.ownerDocument !== this.doc;
      const r = el.getBoundingClientRect();
      this.send({
        type: 'mirror',
        act: 'input',
        id,
        value: el.value,
        frame: nested ? this.frameFallback(el, r.left + r.width / 2, r.top + r.height / 2) : undefined,
      });
    };
    // Android soft keyboards (Gboard) send Enter/Go/Search as keydown 229 / 'Unidentified'
    // followed by a line-break edit, never as a real Enter keydown. Without this the server
    // would only get a value with a trailing newline and the page would never submit.
    const isLineBreak = (e) => e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph';
    doc.addEventListener('beforeinput', (e) => {
      const el = e.target;
      if (!isLineBreak(e) || !isTextField(el)) return;
      e.preventDefault();
      sendValue(el); // anything typed or composed so far must land before the Enter
      // Same as a hardware Enter in the keydown handler below: show the newline locally
      // without syncing it, since the server's own Enter adds it if the field takes one.
      if (el.tagName === 'TEXTAREA') el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
      this.send({ type: 'mirror', act: 'key', id: this.idOf(el), key: 'Enter' });
    }, true);
    doc.addEventListener('input', (e) => {
      if (isTextField(e.target) && !e.isComposing && !isLineBreak(e)) sendValue(e.target);
    }, true);
    doc.addEventListener('compositionend', (e) => {
      if (isTextField(e.target)) sendValue(e.target);
    }, true);

    doc.addEventListener('change', (e) => {
      const el = e.target;
      const id = this.idOf(el);
      if (id && el.tagName === 'SELECT') this.send({ type: 'mirror', act: 'select', id, value: el.value });
    }, true);

    doc.addEventListener('keydown', (e) => {
      const el = e.target;
      if (e.isComposing || e.keyCode === 229) return;
      if (isTextField(el)) {
        // Keys with meaning beyond editing text: submit, move between suggestions, etc.
        if (['Enter', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'PageUp', 'PageDown'].includes(e.key)) {
          if (e.key !== 'Escape') e.preventDefault();
          if (e.key === 'Enter' && el.tagName === 'TEXTAREA') {
            // The page decides what Enter means (Google's search box is a textarea that
            // submits). Show the newline locally without syncing the value, since the
            // server's own Enter adds it there if it is one.
            el.setRangeText('\n', el.selectionStart, el.selectionEnd, 'end');
          }
          this.send({ type: 'mirror', act: 'key', id: this.idOf(el), key: e.key });
        }
        return;
      }
      // Page-level keys (shortcuts, games) go straight to the remote page.
      if (['Unidentified', 'Dead', 'Process'].includes(e.key)) return;
      if ([' ', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End'].includes(e.key)) e.preventDefault();
      this.send({ type: 'input', t: 'key', action: 'down', key: e.key });
    }, true);
    doc.addEventListener('keyup', (e) => {
      if (isTextField(e.target) || e.isComposing || ['Unidentified', 'Dead', 'Process'].includes(e.key)) return;
      this.send({ type: 'input', t: 'key', action: 'up', key: e.key });
    }, true);

    doc.addEventListener('scroll', (e) => {
      const target = e.target === doc ? doc : e.target;
      const id = this.idOf(target);
      if (!id) return;
      const pos = target === doc
        ? { x: doc.defaultView.scrollX, y: doc.defaultView.scrollY }
        : { x: target.scrollLeft, y: target.scrollTop };
      // The replayer applying a server scroll fires this too; do not echo it back.
      const remote = this.remoteScroll.get(id);
      if (remote && Math.abs(remote.x - pos.x) < 2 && Math.abs(remote.y - pos.y) < 2) return;
      this.localScroll.set(id, Date.now());
      clearTimeout(scrollTimers.get(id));
      scrollTimers.set(id, setTimeout(() => {
        // The replay may have been rebuilt or destroyed since the scroll happened.
        if (!doc.defaultView) return;
        const now = target === doc
          ? { x: doc.defaultView.scrollX, y: doc.defaultView.scrollY }
          : { x: target.scrollLeft, y: target.scrollTop };
        this.send({ type: 'mirror', act: 'scroll', id, ...now });
      }, SCROLL_MS));
    }, true);

    if (fine) {
      doc.addEventListener('mousemove', (e) => {
        if (e.target === hoverTarget) return;
        hoverTarget = e.target;
        clearTimeout(hoverTimer);
        hoverTimer = setTimeout(() => {
          const id = this.idOf(hoverTarget);
          if (id && hoverTarget.nodeType === 1) {
            this.send({ type: 'mirror', act: 'hover', id, ...this.pointIn(hoverTarget, e.clientX, e.clientY) });
          }
        }, HOVER_MS);
      }, true);
    }
  }

  // --- trackpad (touch devices, opt-in) --------------------------------------

  bindTrackpad() {
    const el = this.layer;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      this.gestures.down(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    });
    el.addEventListener('pointermove', (e) => {
      for (const ev of e.getCoalescedEvents?.() ?? [e]) this.gestures.move(e.pointerId, ev.clientX, ev.clientY, ev.timeStamp);
    });
    el.addEventListener('pointerup', (e) => this.gestures.up(e.pointerId, e.clientX, e.clientY, e.timeStamp));
    el.addEventListener('pointercancel', (e) => this.gestures.cancel(e.pointerId));
  }

  moveCursor(dx, dy) {
    const w = this.container.clientWidth;
    const h = this.container.clientHeight;
    this.cursor.x = Math.max(0, Math.min(w - 1, this.cursor.x + dx));
    this.cursor.y = Math.max(0, Math.min(h - 1, this.cursor.y + dy));
    this.placeCursor();
    clearTimeout(this.hoverTimer);
    this.hoverTimer = setTimeout(() => {
      const hit = this.hitTest();
      if (hit) this.send({ type: 'mirror', act: 'hover', id: this.idOf(hit.el), ...this.pointIn(hit.el, hit.x, hit.y) });
    }, HOVER_MS);
  }

  placeCursor() {
    this.cursorEl.style.transform = `translate(${this.cursor.x}px, ${this.cursor.y}px)`;
  }

  // Element under the trackpad cursor, descending into nested iframes.
  hitTest() {
    const iframe = this.replayer?.iframe;
    if (!iframe) return null;
    const scale = this.scale ?? 1;
    const fr = iframe.getBoundingClientRect();
    const cr = this.container.getBoundingClientRect();
    let x = (cr.left + this.cursor.x - fr.left) / scale;
    let y = (cr.top + this.cursor.y - fr.top) / scale;
    let doc = this.doc;
    let el = doc?.elementFromPoint(x, y);
    while (el?.tagName === 'IFRAME' && el.contentDocument) {
      const r = el.getBoundingClientRect();
      x -= r.left + el.clientLeft;
      y -= r.top + el.clientTop;
      doc = el.contentDocument;
      el = doc.elementFromPoint(x, y);
    }
    return el ? { el, x, y } : null;
  }

  trackpadClick(button, count) {
    const hit = this.hitTest();
    if (!hit) return;
    if (isTextField(hit.el)) hit.el.focus();
    this.sendClick(hit.el, hit.x, hit.y, { button, clickCount: count });
  }

  scrollAtCursor(dx, dy) {
    const hit = this.hitTest();
    const win = hit?.el.ownerDocument.defaultView ?? this.doc?.defaultView;
    // Scroll the nearest scrollable ancestor locally; the scroll listener syncs it.
    let el = hit?.el;
    while (el && el !== el.ownerDocument.documentElement) {
      const style = win.getComputedStyle(el);
      if (/(auto|scroll)/.test(style.overflowY + style.overflowX) && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) {
        el.scrollBy(dx, dy);
        return;
      }
      el = el.parentElement;
    }
    win?.scrollBy(dx, dy);
  }

  focusAtCursor() {
    const hit = this.hitTest();
    if (hit && isTextField(hit.el)) hit.el.focus();
    else this.onNoField?.();
  }
}
