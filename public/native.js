// The native Flash viewer: a full-screen noVNC client for the server's Firefox + Flash
// Player session (server/native.js). With a mouse, noVNC handles input itself. On touch
// screens there are two input modes, as in stream mode: direct touch (noVNC's own: tap =
// click, drag = drag, two fingers = scroll) and a Chrome Remote Desktop style trackpad
// with a visible cursor (lib/gestures.js), which can hover and hit small targets.
//
// Every keyboard (physical, soft, or an input method such as 注音) types into a hidden input
// rather than noVNC's canvas, which an IME cannot compose into. Plain key presses go through
// noVNC's own key handling (held keys, modifiers); composed text is sent as Unicode keysyms.

import { FullScreen } from './fullscreen.js';
import { TrackpadGestures } from './lib/gestures.js';
import { t } from './lib/i18n.js';
import { Zoom } from './lib/zoom.js';

let RFB = null;
let Keyboard = null;

// RFB pointer button mask bits.
const BUTTONS = { left: 1, middle: 2, right: 4 };
const WHEEL = { up: 8, down: 16, left: 32, right: 64 };
const WHEEL_STEP = 40; // px of two-finger scroll per wheel click
const PAD_KEY = 'alight.nativeTrackpad';
const SENTINEL = '\u200B';



// Keypad keysyms -> the main keyboard's. The virtual display's NumLock is off, so KP_1 would
// arrive as KP_End; games read the digit either way.
const KEYPAD = {
  0xffaa: 0x2a, // *
  0xffab: 0x2b, // +
  0xffad: 0x2d, // -
  0xffae: 0x2e, // .
  0xffaf: 0x2f, // /
  0xff8d: 0xff0d, // Enter
};
for (let d = 0; d < 10; d++) KEYPAD[0xffb0 + d] = 0x30 + d;

export const plainKeysym = (sym) => KEYPAD[sym] ?? sym;

export class NativeView {
  constructor({ el, send, onStatus, settings, keyboardMode }) {
    this.el = el;
    this.send = send;
    this.onStatus = onStatus;
    this.settings = settings; // shared trackpad speed / acceleration
    this.screen = el.querySelector('.native-screen');
    this.input = el.querySelector('.native-input');
    this.kbdBar = el.querySelector('.native-kbd-bar');
    this.kbdSend = el.querySelector('.native-kbd-send');
    this.kbdBs = el.querySelector('.native-kbd-bs');
    this.kbdBtns = [...el.querySelectorAll('[data-act="keyboard"]')];
    this.pad = el.querySelector('.native-pad');
    this.padBtn = el.querySelector('[data-act="pad"]');
    this.rememberBtn = el.querySelector('[data-act="remember"]');
    this.rememberBtn.addEventListener('click', () => {
      this.send({ type: 'native.remember', on: !this.state.site });
    });
    this.cursorEl = el.querySelector('.native-pad .trackpad-cursor');
    this.rfb = null;
    this.state = { running: false };
    this.cursor = { x: 0, y: 0 }; // framebuffer pixels
    this.buttons = 0;
    this.wheelRest = { x: 0, y: 0 };
    this.prevMobileValue = '';
    this.lastMobileSubmitAt = -Infinity;
    // Trackpad-mode zoom. The layer is noVNC's own screen element (it fills .native-screen,
    // which clips); the content is the canvas within it. Positions read back through
    // getBoundingClientRect() include the transform, so cursor maths needs no changes.
    this.view = new Zoom({ alignY: 'center' });

    const touch = matchMedia('(pointer: coarse)').matches;
    this.keyboardMode = keyboardMode === 'mobile' || keyboardMode === 'desktop'
      ? keyboardMode
      : (touch ? 'mobile' : 'desktop');
    let saved = null;
    try {
      saved = localStorage.getItem(PAD_KEY);
    } catch {
      // ignore
    }
    this.trackpad = touch && saved !== '0';
    this.padBtn.hidden = !touch;
    this.padBtn.addEventListener('click', () => {
      this.trackpad = !this.trackpad;
      try {
        localStorage.setItem(PAD_KEY, this.trackpad ? '1' : '0');
      } catch {
        // ignore
      }
      this.applyMode();
    });
    this.gestures = new TrackpadGestures({
      move: (dx, dy) => this.moveCursor(dx, dy),
      click: (button, count) => {
        for (let i = 0; i < count; i++) {
          this.pointer(this.buttons | BUTTONS[button]);
          this.pointer(this.buttons);
        }
      },
      press: (button) => this.pointer((this.buttons |= BUTTONS[button])),
      release: (button) => this.pointer((this.buttons &= ~BUTTONS[button])),
      scroll: (dx, dy) => this.wheel(dx, dy),
      zoom: (factor) => this.zoomBy(factor),
      keyboard: () => this.toggleKeyboard(),
    });
    this.bindPad();
    this.applyMode();

    el.querySelector('[data-act="close"]').addEventListener('click', () => this.hide());
    el.querySelector('[data-act="stop"]').addEventListener('click', () => {
      this.send({ type: 'native.close' });
      this.hide();
    });
    for (const btn of this.kbdBtns) {
      btn.addEventListener('pointerdown', (e) => e.preventDefault());
      btn.addEventListener('click', () => this.toggleKeyboard());
    }
    // noVNC rescales the session to the bigger stage by itself (scaleViewport).
    this.full = new FullScreen(el, { cls: 'native-full', onChange: () => this.relayout() });
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => this.relayout()).observe(this.screen);
    for (const btn of el.querySelectorAll('[data-act="full"]')) btn.addEventListener('click', () => this.full.toggle());

    this.bindKeyboard();
    this.syncKeyboardMode();
    // With a mouse in desktop mode, a click on the session gives it the keyboard (noVNC would focus its canvas).
    this.screen.addEventListener('pointerdown', (e) => {
      if (e.pointerType === 'mouse' && this.keyboardMode === 'desktop') setTimeout(() => this.input.focus({ preventScroll: true }));
    });
  }

  setKeyboardMode(mode) {
    const next = mode === 'mobile' ? 'mobile' : 'desktop';
    if (next === this.keyboardMode) return;
    this.keyboard?._allKeysUp();
    this.composing = false;
    this.keyboardMode = next;
    this.resetInput();
    this.syncKeyboardMode();
  }

  syncKeyboardMode() {
    const mobile = this.keyboardMode === 'mobile';
    for (const btn of this.kbdBtns) btn.hidden = !mobile;
    this.syncKbdBar();
    this.relayout();
  }

  syncKbdBar() {
    if (!this.kbdBar) return;
    const mobile = this.keyboardMode === 'mobile';
    const focused = typeof document !== 'undefined' && document.activeElement === this.input;
    this.kbdBar.classList.toggle('mobile', mobile);
    this.kbdBar.classList.toggle('open', mobile && focused);
  }

  resetInput() {
    if (this.keyboardMode === 'mobile') {
      this.input.value = '';
      this.prevMobileValue = '';
      return;
    }
    if (this.composing) return;
    this.input.value = SENTINEL;
    try {
      this.input.setSelectionRange(1, 1);
    } catch {}
  }

  submitMobile(withEnter = false) {
    const text = this.input.value.replace(/[\r\n]+$/, '');
    this.composing = false;
    this.input.value = '';
    this.prevMobileValue = '';
    if (text) this.typeText(text);
    if (withEnter) this.typeKey('Return');
  }

  // Key presses noVNC understands go to its handler (on the hidden input, not the canvas); IME
  // keystrokes (keyCode 229, "Process") are left to the IME, and the text it commits arrives as
  // input/compositionend events. In mobile mode, a visible compose bar lets mobile IMEs compose
  // natively without fighting sentinel/value resets and flushes text on Send or Enter.
  bindKeyboard() {
    this.composing = false;
    let lastCommittedText = '';
    let lastCommittedTime = 0;
    let resetTimer = null;
    let lastBackspace = 0;
    let lastEnter = 0;
    this.resetInput();

    const scheduleReset = (delay = 40) => {
      clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        if (!this.composing && this.keyboardMode === 'desktop') {
          this.resetInput();
        }
      }, delay);
    };

    const sendBackspace = () => {
      if (Date.now() - lastBackspace < 40) return;
      lastBackspace = Date.now();
      this.typeKey('BackSpace');
    };

    const sendEnter = () => {
      if (Date.now() - lastEnter < 40) return;
      lastEnter = Date.now();
      this.typeKey('Return');
    };

    if (this.kbdSend) {
      this.kbdSend.addEventListener('pointerdown', (e) => e.preventDefault());
      this.kbdSend.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.keyboardMode === 'mobile') this.submitMobile(false);
      });
    }
    if (this.kbdBs) {
      this.kbdBs.addEventListener('pointerdown', (e) => e.preventDefault());
      this.kbdBs.addEventListener('click', (e) => {
        e.preventDefault();
        if (this.keyboardMode === 'mobile') sendBackspace();
      });
    }

    // Regex for all CJK ideographs, radicals, Bopomofo, fullwidth/halfwidth forms, and CJK punctuation.
    // Text matching this regex is committed EXCLUSIVELY via compositionend.
    // An input event must NEVER re-send text matching this regex.
    const CJK_REGEX = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF\u2000-\u206F\u3000-\u303F\u3100-\u312F\u31A0-\u31BF]/;

    this.input.addEventListener('focus', () => {
      this.syncKbdBar();
      if (this.keyboardMode === 'desktop' && !this.composing) this.resetInput();
      this.relayout();
    });

    this.input.addEventListener('compositionstart', () => {
      clearTimeout(resetTimer);
      this.composing = true;
      lastCommittedText = '';
    });

    this.input.addEventListener('compositionend', (e) => {
      this.composing = false;
      if (this.keyboardMode === 'mobile') {
        this.prevMobileValue = this.input.value;
        return;
      }
      const text = e.data;
      if (text) {
        lastCommittedText = text;
        lastCommittedTime = performance.now();
        this.typeText(text);
      }
      scheduleReset(50);
    });

    this.input.addEventListener('input', (e) => {
      if (this.keyboardMode === 'mobile') {
        if (this.composing || e.isComposing) return;
        if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
          if (performance.now() - this.lastMobileSubmitAt > 80) {
            this.lastMobileSubmitAt = performance.now();
            this.submitMobile(true);
          } else {
            this.input.value = '';
            this.prevMobileValue = '';
          }
          return;
        }
        if (e.inputType === 'deleteContentBackward' && this.prevMobileValue === '' && this.input.value === '') {
          sendBackspace();
          return;
        }
        this.prevMobileValue = this.input.value;
        return;
      }

      // Desktop mode (unchanged)
      // 1. While composing, NEVER mutate or reset the input element — doing so aborts the IME.
      if (this.composing || e.isComposing) {
        return;
      }

      // 2. All post-composition commit events must be completely ignored.
      // The text was already committed and typed in compositionend!
      if (
        e.inputType === 'insertCompositionText' ||
        e.inputType === 'insertFromComposition' ||
        (lastCommittedText && (e.data === lastCommittedText || lastCommittedText.includes(e.data)) && performance.now() - lastCommittedTime < 1000) ||
        (performance.now() - lastCommittedTime < 150)
      ) {
        return;
      }

      switch (e.inputType) {
        case 'insertText':
        case 'insertReplacementText':
          // CJK characters and Bopomofo symbols are committed exclusively via compositionend.
          // Never re-send CJK characters from input event to prevent duplicate commits.
          if (e.data && !CJK_REGEX.test(e.data)) {
            this.typeText(e.data);
          }
          break;
        case 'insertFromPaste': {
          const text = e.data || this.input.value.replace(SENTINEL, '');
          if (text) this.typeText(text);
          break;
        }
        case 'insertLineBreak':
        case 'insertParagraph':
          sendEnter();
          break;
        case 'deleteContentBackward':
          sendBackspace();
          break;
        case 'deleteContentForward':
          this.typeKey('Delete');
          break;
        default: {
          if (e.data && !CJK_REGEX.test(e.data)) {
            this.typeText(e.data);
          }
        }
      }
      if (!this.composing) {
        this.resetInput();
      }
    });

    this.input.addEventListener('paste', (e) => {
      if (this.keyboardMode === 'mobile') return;
      const text = e.clipboardData?.getData('text');
      if (text) {
        e.preventDefault();
        this.typeText(text);
        if (!this.composing) this.resetInput();
      }
    });

    this.input.addEventListener('keydown', (e) => {
      if (this.keyboardMode === 'mobile') {
        if (this.composing || e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead') return;
        if (e.key === 'Enter') {
          e.preventDefault();
          this.lastMobileSubmitAt = performance.now();
          this.submitMobile(true);
          return;
        }
        if (e.key === 'Backspace' && this.input.value === '') {
          e.preventDefault();
          sendBackspace();
          return;
        }
        return;
      }

      // Desktop mode (unchanged)
      if (this.composing || e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead') return;
      if (e.key && e.key.length === 1 && e.key.codePointAt(0) >= 0x100) return;
      if (e.key === 'Backspace') {
        e.preventDefault();
        sendBackspace();
        return;
      }
      if (e.key === 'Enter') {
        e.preventDefault();
        sendEnter();
        return;
      }
      this.keyboard?._handleKeyDown(e);
    });
    this.input.addEventListener('keyup', (e) => {
      if (this.keyboardMode === 'mobile') return;
      if (this.composing || e.isComposing || e.keyCode === 229 || e.key === 'Process') return;
      if (e.key === 'Backspace' || e.key === 'Enter') return;
      if (e.key && e.key.length === 1 && e.key.codePointAt(0) >= 0x100) return;
      this.keyboard?._handleKeyUp(e);
    });
    // Nothing stays held down in the remote session once the keyboard goes elsewhere.
    this.input.addEventListener('blur', () => {
      this.keyboard?._allKeysUp();
      this.composing = false;
      this.syncKbdBar();
      this.relayout();
    });
  }

  toggleKeyboard() {
    if (document.activeElement === this.input) this.input.blur();
    else this.input.focus();
    this.syncKbdBar();
  }

  // --- trackpad --------------------------------------------------------------

  applyMode() {
    // noVNC's direct touch maps fingers without knowing about our transform.
    if (!this.trackpad) this.resetZoom();
    this.pad.hidden = !this.trackpad;
    this.padBtn.textContent = this.trackpad ? t('native.pad') : t('native.touch');
    this.padBtn.setAttribute('aria-pressed', String(this.trackpad));
    this.placeCursor();
  }

  get fbSize() {
    const w = this.rfb?._fbWidth || this.state.width || 1280;
    const h = this.rfb?._fbHeight || this.state.height || 800;
    return { w, h };
  }

  // Where the framebuffer is drawn: noVNC's canvas, scaled to fit.
  get canvasRect() {
    return this.screen.querySelector('canvas')?.getBoundingClientRect() ?? null;
  }

  // --- zoom ------------------------------------------------------------------

  get layer() {
    return this.screen.firstElementChild;
  }

  // Measures view and content at zoom 1 (layout boxes ignore transforms) and re-applies
  // the limits: after resize, rotation, full screen, or noVNC rescaling its canvas.
  measure() {
    const layer = this.layer;
    const canvas = this.screen.querySelector('canvas');
    if (!layer || !canvas) return false;
    const view = this.screen.getBoundingClientRect();
    // The canvas's rect is transformed; undo the current zoom to get layer coordinates.
    const r = canvas.getBoundingClientRect();
    const a = this.view.toLayer(r.left - view.left, r.top - view.top);
    this.view.setView(view.width, view.height, { x: a.x, y: a.y, w: r.width / this.view.zoom, h: r.height / this.view.zoom });
    return true;
  }

  applyZoom() {
    const layer = this.layer;
    if (!layer) return;
    layer.style.transformOrigin = '0 0';
    layer.style.transform = this.view.active ? this.view.transform : '';
    this.placeCursor();
  }

  relayout() {
    if (this.measure()) this.applyZoom();
    else this.placeCursor();
  }

  // Pinch: zoom about the cursor.
  zoomBy(factor) {
    if (!this.measure()) return;
    const p = this.cursorLayer();
    this.view.zoomAt(factor, p.x, p.y);
    this.applyZoom();
  }

  resetZoom() {
    this.view.reset();
    this.applyZoom();
  }

  // The cursor in layer coordinates (zoom 1 pixels inside noVNC's screen element).
  cursorLayer() {
    const c = this.view.content;
    const { w, h } = this.fbSize;
    return { x: c.x + (this.cursor.x * c.w) / w, y: c.y + (this.cursor.y * c.h) / h };
  }

  bindPad() {
    const pad = this.pad;
    pad.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      pad.setPointerCapture(e.pointerId);
      this.gestures.speed = this.settings?.speed ?? 1.5;
      this.gestures.accel = this.settings?.accel ?? 1;
      this.gestures.down(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    });
    pad.addEventListener('pointermove', (e) => {
      for (const ev of e.getCoalescedEvents?.() ?? [e]) this.gestures.move(e.pointerId, ev.clientX, ev.clientY, ev.timeStamp);
    });
    const end = (e) => {
      if (e.type === 'pointercancel') this.gestures.cancel(e.pointerId);
      else this.gestures.up(e.pointerId, e.clientX, e.clientY, e.timeStamp);
    };
    pad.addEventListener('pointerup', end);
    pad.addEventListener('pointercancel', end);
    pad.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  // Finger movement is in screen pixels; the cursor moves the same distance on screen,
  // i.e. more framebuffer pixels when the session is scaled down.
  moveCursor(dx, dy) {
    const rect = this.canvasRect;
    const { w, h } = this.fbSize;
    const s = rect && rect.width ? rect.width / w : 1;
    this.cursor.x = Math.max(0, Math.min(w - 1, this.cursor.x + dx / s));
    this.cursor.y = Math.max(0, Math.min(h - 1, this.cursor.y + dy / s));
    this.pointer(this.buttons);
    if (this.view.active && this.measure()) {
      const p = this.cursorLayer();
      this.view.follow(p.x, p.y);
      this.applyZoom();
    } else this.placeCursor();
  }

  placeCursor() {
    this.cursorEl.hidden = !this.trackpad;
    const rect = this.canvasRect;
    if (!rect || !this.trackpad) return;
    const { w } = this.fbSize;
    const s = rect.width / w;
    const box = this.pad.getBoundingClientRect();
    const x = rect.left - box.left + this.cursor.x * s;
    const y = rect.top - box.top + this.cursor.y * s;
    this.cursorEl.style.transform = `translate(${x}px, ${y}px)`;
  }

  pointer(mask) {
    const rfb = this.rfb;
    if (!rfb || rfb._rfbConnectionState !== 'connected') return;
    RFB.messages.pointerEvent(rfb._sock, Math.round(this.cursor.x), Math.round(this.cursor.y), mask);
  }

  // Two-finger scroll -> wheel clicks (RFB has no smooth scrolling).
  wheel(dx, dy) {
    this.wheelRest.x += dx;
    this.wheelRest.y += dy;
    const click = (bit) => {
      this.pointer(this.buttons | bit);
      this.pointer(this.buttons);
    };
    while (this.wheelRest.y >= WHEEL_STEP) {
      click(WHEEL.down);
      this.wheelRest.y -= WHEEL_STEP;
    }
    while (this.wheelRest.y <= -WHEEL_STEP) {
      click(WHEEL.up);
      this.wheelRest.y += WHEEL_STEP;
    }
    while (this.wheelRest.x >= WHEEL_STEP) {
      click(WHEEL.right);
      this.wheelRest.x -= WHEEL_STEP;
    }
    while (this.wheelRest.x <= -WHEEL_STEP) {
      click(WHEEL.left);
      this.wheelRest.x += WHEEL_STEP;
    }
  }

  key(sym) {
    this.rfb?.sendKey(sym, null, true);
    this.rfb?.sendKey(sym, null, false);
  }

  // Committed text (IME, soft keyboard, or paste). Instead of sending synthetic Unicode keysyms
  // over RFB (which exhausts x11vnc's limited spare keycodes), this routes committed text to
  // the server to type directly into X11 via native-typer.py, supporting unlimited CJK text without leaks.
  typeText(text) {
    if (!text) return;
    this.typing = (this.typing ?? Promise.resolve()).then(async () => {
      this.send?.({ type: 'native.type', text });
    }).catch(() => {}); // one failed send must not block every later flush
  }

  // Sends a key press (such as BackSpace or Return) through the same queue as typeText so that
  // edits and typing always execute in strict FIFO order on the server without races.
  typeKey(key) {
    if (!key) return;
    this.typing = (this.typing ?? Promise.resolve()).then(async () => {
      this.send?.({ type: 'native.key', key });
    }).catch(() => {});
  }

  get visible() {
    return !this.el.hidden;
  }

  // Server state: { available, running, url, width, height, password }.
  update(state) {
    this.state = state;
    const kept = Boolean(state.site);
    // Short, so the bar still fits on a phone; the site name is in the tooltip.
    this.rememberBtn.textContent = kept ? t('native.remembered') : t('native.remember');
    this.rememberBtn.title = kept ? t('native.remembered.tip', { site: state.site }) : t('native.remember.tip');
    this.rememberBtn.setAttribute('aria-pressed', String(kept));
    this.rememberBtn.hidden = !state.running || (!kept && !state.candidate);
    if (!state.running) {
      if (this.visible) this.onStatus?.(t('native.ended'));
      this.hide();
      return;
    }
    if (this.wanted && !this.rfb) this.connect();
  }

  open(url) {
    this.wanted = true;
    this.el.hidden = false;
    this.onStatus?.(t('native.starting'));
    if (url) this.send({ type: 'native.open', url, width: 1280, height: 800 });
    else if (this.state.running) this.connect();
  }

  hide() {
    this.full.set(false);
    this.resetZoom();
    this.wanted = false;
    this.el.hidden = true;
    this.input.blur();
    this.rfb?.disconnect();
    this.rfb = null;
  }

  applyQuality() {
    if (!this.rfb) return;
    const q = Number.isFinite(this.settings?.nativeQuality) ? this.settings.nativeQuality : 6;
    const c = Number.isFinite(this.settings?.nativeCompression) ? this.settings.nativeCompression : 6;
    this.rfb.qualityLevel = Math.max(0, Math.min(9, Math.round(q)));
    this.rfb.compressionLevel = Math.max(0, Math.min(9, Math.round(c)));
  }

  showLoadError() {
    this.pad.hidden = true;
    const box = document.createElement('div');
    box.className = 'native-error';
    const msg = document.createElement('p');
    msg.textContent = t('native.err.load');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = t('native.reload');
    btn.addEventListener('click', () => location.reload());
    box.append(msg, btn);
    this.screen.replaceChildren(box);
  }

  async connect() {
    try {
      RFB ??= (await import('/vendor/novnc/core/rfb.js')).default;
      Keyboard ??= (await import('/vendor/novnc/core/input/keyboard.js')).default;
    } catch (err) {
      console.error('native: failed to load noVNC', err);
      this.onStatus?.(t('native.err.load'));
      this.showLoadError();
      return;
    }
    if (!this.wanted || this.rfb) return;
    this.applyMode();
    if (!this.keyboard) {
      this.keyboard = new Keyboard(this.input);
      this.keyboard.onkeyevent = (sym, code, down) => {
        if (!sym) return;
        const plain = plainKeysym(sym);
        if (plain >= 0x01000000) {
          return;
        }
        this.rfb?.sendKey(plain, code, down);
      };
    }
    this.screen.replaceChildren();
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    const rfb = new RFB(this.screen, `${proto}://${location.host}/vnc`, {
      credentials: { password: this.state.password },
    });
    // noVNC fits the picture to its screen element's bounding rect, which includes our zoom
    // transform: after a resize while zoomed it would scale the picture up again and again.
    // Give it the untransformed layout size instead.
    const layer = rfb._screen;
    if (layer) rfb._screenSize = () => ({ w: layer.offsetWidth, h: layer.offsetHeight });
    rfb.scaleViewport = true;
    rfb.resizeSession = false;
    // The hidden input takes the keyboard instead (see bindKeyboard).
    rfb.focusOnClick = false;
    this.rfb = rfb;
    this.applyQuality();
    rfb.addEventListener('connect', () => {
      this.onStatus?.(t('native.connected', { url: this.state.url }));
      const { w, h } = this.fbSize;
      this.cursor = { x: w / 2, y: h / 2 };
      this.placeCursor();
    });
    rfb.addEventListener('disconnect', () => {
      if (this.rfb !== rfb) return;
      this.rfb = null;
      if (this.wanted && this.state.running) setTimeout(() => this.wanted && this.connect(), 1000);
    });
    // noVNC rescales its canvas after the container resizes (rotation); follow it, so the
    // cursor stays on the same framebuffer point.
    this.canvasWatch?.disconnect();
    const canvas = this.screen.querySelector('canvas');
    if (canvas && typeof ResizeObserver === 'function') {
      this.canvasWatch = new ResizeObserver(() => this.relayout());
      this.canvasWatch.observe(canvas);
    }
  }
}
