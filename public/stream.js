// Stream mode: draws screencast frames and forwards input to the remote page.
//
// Input modes:
//   mouse    - desktop pointer, mapped 1:1 onto the page
//   touch    - touch device, touches forwarded as touch events (the page scrolls itself)
//   trackpad - Chrome Remote Desktop style relative cursor, see lib/gestures.js

import { TrackpadGestures } from './lib/gestures.js';
import { Zoom } from './lib/zoom.js';

const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

export class StreamView {
  constructor({ container, send, settings, onKeyboard }) {
    this.container = container;
    this.send = send;
    this.settings = settings;
    this.onKeyboard = onKeyboard;
    this.frameSize = null; // CSS size of the remote viewport
    // Client-side zoom (trackpad mode only); the layer is the canvas at base scale.
    this.view = new Zoom();
    this.cursor = { x: 0, y: 0 };
    this.buttons = 0;
    this.decoding = false;
    this.pendingMove = null;

    this.stage = document.createElement('div');
    this.stage.className = 'stage';
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'stream-canvas';
    this.ctx2d = this.canvas.getContext('2d', { alpha: false });
    this.cursorEl = document.createElement('div');
    this.cursorEl.className = 'trackpad-cursor';
    this.cursorEl.hidden = true;
    this.stage.append(this.canvas, this.cursorEl);
    container.append(this.stage);

    this.gestures = new TrackpadGestures({
      move: (dx, dy) => this.moveCursor(dx, dy),
      click: (button, count) => this.clickAt(this.cursor, button, count),
      press: (button) => this.mouse('down', this.cursor, button, 1),
      release: (button) => this.mouse('up', this.cursor, button, 1),
      scroll: (dx, dy) => this.send({ type: 'input', t: 'wheel', x: this.cursor.x, y: this.cursor.y, dx, dy }),
      zoom: (factor) => this.zoomBy(factor),
      keyboard: () => this.onKeyboard?.(),
    });

    this.touches = new Map();
    this.bindInput();
    new ResizeObserver(() => this.layout()).observe(container);
  }

  get inputMode() {
    if (!matchMedia('(pointer: coarse)').matches) return 'mouse';
    return this.settings.inputMode === 'trackpad' ? 'trackpad' : 'touch';
  }

  applySettings() {
    this.gestures.speed = this.settings.speed;
    this.gestures.accel = this.settings.accel;
    if (this.inputMode !== 'trackpad') this.resetZoom();
    this.cursorEl.hidden = this.inputMode !== 'trackpad';
    this.placeCursor();
  }

  // --- frames --------------------------------------------------------------

  async showFrame(header, jpeg) {
    if (this.decoding) {
      // Keep only the newest frame while one is being decoded.
      this.queued = { header, jpeg };
      return;
    }
    this.decoding = true;
    try {
      const bitmap = await createImageBitmap(new Blob([jpeg], { type: 'image/jpeg' }));
      if (this.canvas.width !== bitmap.width || this.canvas.height !== bitmap.height) {
        this.canvas.width = bitmap.width;
        this.canvas.height = bitmap.height;
      }
      this.ctx2d.drawImage(bitmap, 0, 0);
      bitmap.close();
      const sizeChanged = !this.frameSize || this.frameSize.w !== header.w || this.frameSize.h !== header.h;
      this.frameSize = { w: header.w, h: header.h };
      if (sizeChanged) {
        if (!this.cursorPlaced) {
          this.cursor = { x: header.w / 2, y: header.h / 2 };
          this.cursorPlaced = true;
        }
        this.layout();
      }
    } catch (err) {
      console.warn('frame decode failed', err);
    } finally {
      this.decoding = false;
      this.send({ type: 'frame.ack' });
    }
    if (this.queued) {
      const next = this.queued;
      this.queued = null;
      this.showFrame(next.header, next.jpeg);
    }
  }

  clear() {
    this.frameSize = null;
    this.ctx2d.fillStyle = '#fff';
    this.ctx2d.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  // --- layout and client-side zoom ----------------------------------------

  // Base scale fits the remote viewport into the container (only shrinks for
  // "desktop site"); client zoom and pan are applied on top as a transform.
  layout() {
    if (!this.frameSize) return;
    const cw = this.container.clientWidth;
    const ch = this.container.clientHeight;
    const base = Math.min(1, cw / this.frameSize.w, ch / this.frameSize.h) || 1;
    this.base = base;
    this.canvas.style.width = `${this.frameSize.w * base}px`;
    this.canvas.style.height = `${this.frameSize.h * base}px`;
    // Resize, rotation, full screen: same zoom, limits re-applied.
    this.view.setView(cw, ch, { x: 0, y: 0, w: this.frameSize.w * base, h: this.frameSize.h * base });
    this.applyTransform();
  }

  applyTransform() {
    this.canvas.style.transform = this.view.transform;
    this.placeCursor();
  }

  // Pinch: zoom about the cursor, so what is under it stays under it.
  zoomBy(factor) {
    if (!this.frameSize) return;
    this.view.zoomAt(factor, this.cursor.x * this.base, this.cursor.y * this.base);
    this.applyTransform();
  }

  resetZoom() {
    this.view.reset();
    this.layout();
    this.applyTransform();
  }

  // Container pixel position of a page coordinate.
  toContainer(p) {
    return this.view.toScreen(p.x * this.base, p.y * this.base);
  }

  // Page coordinate under a client (viewport) point.
  toPage(clientX, clientY) {
    const rect = this.container.getBoundingClientRect();
    const l = this.view.toLayer(clientX - rect.left, clientY - rect.top);
    return {
      x: Math.max(0, Math.min(this.frameSize.w, l.x / this.base)),
      y: Math.max(0, Math.min(this.frameSize.h, l.y / this.base)),
    };
  }

  // --- trackpad cursor -----------------------------------------------------

  moveCursor(dx, dy) {
    if (!this.frameSize) return;
    // Finger movement is in screen pixels; convert to page pixels at the current zoom.
    const s = this.base * this.view.zoom;
    this.cursor.x = Math.max(0, Math.min(this.frameSize.w - 1, this.cursor.x + dx / s));
    this.cursor.y = Math.max(0, Math.min(this.frameSize.h - 1, this.cursor.y + dy / s));
    this.followCursor();
    this.placeCursor();
    this.queueMove(this.cursor);
  }

  // When zoomed in, the view follows the cursor towards the middle.
  followCursor() {
    if (!this.view.active) return;
    this.view.follow(this.cursor.x * this.base, this.cursor.y * this.base);
    this.canvas.style.transform = this.view.transform;
  }

  placeCursor() {
    if (!this.frameSize || this.cursorEl.hidden) return;
    const pos = this.toContainer(this.cursor);
    this.cursorEl.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
  }

  // --- sending input -------------------------------------------------------

  mods(e) {
    return e ? (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0) : 0;
  }

  mouse(action, p, button = 'none', clickCount = 0, e) {
    if (action === 'down') this.buttons |= BUTTON_BITS[button] ?? 0;
    if (action === 'up') this.buttons &= ~(BUTTON_BITS[button] ?? 0);
    this.send({ type: 'input', t: 'mouse', action, x: p.x, y: p.y, button, buttons: this.buttons, clickCount, mods: this.mods(e) });
  }

  clickAt(p, button, count) {
    this.flushMove();
    this.mouse('down', p, button, count);
    this.mouse('up', p, button, count);
  }

  // Mouse moves are coalesced to one per animation frame.
  queueMove(p) {
    const first = !this.pendingMove;
    this.pendingMove = { x: p.x, y: p.y };
    if (first) requestAnimationFrame(() => this.flushMove());
  }

  flushMove() {
    if (!this.pendingMove) return;
    const p = this.pendingMove;
    this.pendingMove = null;
    const button = this.buttons & 1 ? 'left' : this.buttons & 2 ? 'right' : 'none';
    this.mouse('move', p, button);
  }

  sendTouches(action) {
    const points = [...this.touches.entries()].map(([id, p]) => ({ id, ...p }));
    this.send({ type: 'input', t: 'touch', action, points });
  }

  // --- DOM input -----------------------------------------------------------

  bindInput() {
    const el = this.stage;
    let lastDown = { t: 0, x: 0, y: 0, count: 0 };
    let touchMoveQueued = false;

    el.addEventListener('pointerdown', (e) => {
      if (!this.frameSize) return;
      e.preventDefault();
      el.setPointerCapture(e.pointerId);
      this.onPointerDown?.(e);
      const mode = this.inputMode;
      if (mode === 'trackpad') return this.gestures.down(e.pointerId, e.clientX, e.clientY, e.timeStamp);
      const p = this.toPage(e.clientX, e.clientY);
      if (mode === 'touch') {
        this.touches.set(e.pointerId, p);
        return this.sendTouches(this.touches.size === 1 ? 'start' : 'move');
      }
      // Desktop mouse: track multi-click counts ourselves.
      const near = Math.hypot(e.clientX - lastDown.x, e.clientY - lastDown.y) < 5;
      const count = near && e.timeStamp - lastDown.t < 500 ? lastDown.count + 1 : 1;
      lastDown = { t: e.timeStamp, x: e.clientX, y: e.clientY, count };
      this.flushMove();
      this.mouse('down', p, ['left', 'middle', 'right'][e.button] ?? 'left', count, e);
    });

    el.addEventListener('pointermove', (e) => {
      if (!this.frameSize) return;
      const mode = this.inputMode;
      if (mode === 'trackpad') {
        for (const ev of e.getCoalescedEvents?.() ?? [e]) this.gestures.move(e.pointerId, ev.clientX, ev.clientY, ev.timeStamp);
        return;
      }
      const p = this.toPage(e.clientX, e.clientY);
      if (mode === 'touch') {
        if (!this.touches.has(e.pointerId)) return;
        this.touches.set(e.pointerId, p);
        if (!touchMoveQueued) {
          touchMoveQueued = true;
          requestAnimationFrame(() => {
            touchMoveQueued = false;
            if (this.touches.size) this.sendTouches('move');
          });
        }
        return;
      }
      this.queueMove(p);
    });

    const end = (e) => {
      if (!this.frameSize) return;
      const mode = this.inputMode;
      if (mode === 'trackpad') {
        if (e.type === 'pointercancel') this.gestures.cancel(e.pointerId);
        else this.gestures.up(e.pointerId, e.clientX, e.clientY, e.timeStamp);
        return;
      }
      if (mode === 'touch') {
        if (!this.touches.delete(e.pointerId)) return;
        return this.sendTouches(this.touches.size ? 'move' : e.type === 'pointercancel' ? 'cancel' : 'end');
      }
      if (e.type === 'pointercancel') return;
      this.flushMove();
      this.mouse('up', this.toPage(e.clientX, e.clientY), ['left', 'middle', 'right'][e.button] ?? 'left', lastDown.count, e);
    };
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);

    el.addEventListener('wheel', (e) => {
      if (!this.frameSize) return;
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? this.frameSize.h : 1;
      const p = this.inputMode === 'trackpad' ? this.cursor : this.toPage(e.clientX, e.clientY);
      this.send({ type: 'input', t: 'wheel', x: p.x, y: p.y, dx: e.deltaX * scale, dy: e.deltaY * scale, mods: this.mods(e) });
    }, { passive: false });

    el.addEventListener('contextmenu', (e) => e.preventDefault());
  }
}
