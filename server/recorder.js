// Builds the script injected into every frame of a remote page for mirror mode.
// It wraps rrweb's record build and adds what the server needs on top: batching events
// to the server, resolving mirror node ids to on-page positions for clicks, and listing
// canvas/video elements that have to be shown as screenshots.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// rrweb's package "exports" hide dist/, so locate it from the main entry point.
export const RRWEB_DIST = path.dirname(createRequire(import.meta.url).resolve('rrweb'));
const rrwebPath = path.join(RRWEB_DIST, 'rrweb.umd.min.cjs');

// Random names per server start, so pages cannot rely on finding them.
export const EMIT_BINDING = `__pf_emit_${crypto.randomBytes(4).toString('hex')}`;
export const RECORDER_GLOBAL = `__pf_rec_${crypto.randomBytes(4).toString('hex')}`;

function bootstrap(rr, EMIT, G) {
  const isTop = window === window.top;
  let stopRecording = null;
  let buffer = [];
  let timer = 0;

  function flush() {
    timer = 0;
    if (!buffer.length) return;
    const out = JSON.stringify(buffer);
    buffer = [];
    window[EMIT]?.(out);
  }

  function emit(event) {
    buffer.push(event);
    if (!timer) timer = setTimeout(flush, 30);
  }

  function start() {
    if (stopRecording) return;
    stopRecording = rr.record({
      // Only the top frame talks to the server; cross-origin child frames post to it.
      emit: isTop ? emit : () => {},
      recordCrossOriginIframes: true,
      recordCanvas: false,
      collectFonts: false,
      inlineStylesheet: true,
      maskAllInputs: false,
      sampling: { mousemove: false, mouseInteraction: false, scroll: 150, media: 800, input: 'last' },
      slimDOMOptions: {
        script: true,
        comment: true,
        headFavicon: true,
        headWhitespace: true,
        headMetaSocial: true,
        headMetaRobots: true,
        headMetaHttpEquiv: true,
        headMetaVerification: true,
        headMetaAuthorship: true,
        headMetaDescKeywords: true,
      },
    });
  }

  function stop() {
    stopRecording?.();
    stopRecording = null;
    buffer = [];
    clearTimeout(timer);
    timer = 0;
  }

  function snapshot() {
    if (stopRecording) rr.record.takeFullSnapshot(true);
  }

  const node = (id) => rr.record.mirror.getNode(id);

  // Viewport position of a point inside `el`, given as fractions of its box. Scrolls the
  // element into view first if needed. Accounts for same-origin iframe offsets.
  function point(el, rx = 0.5, ry = 0.5) {
    const measure = () => {
      const rects = el.getClientRects();
      // Wrapped inline elements (multi-line links): aim at the first line, not the gap.
      const r = rects.length > 1 ? rects[0] : el.getBoundingClientRect();
      let x = r.left + r.width * (rects.length > 1 ? 0.5 : rx);
      let y = r.top + r.height * (rects.length > 1 ? 0.5 : ry);
      let w = el.ownerDocument.defaultView;
      while (w && w !== window) {
        const fe = w.frameElement;
        if (!fe) break;
        const fr = fe.getBoundingClientRect();
        x += fr.left + fe.clientLeft;
        y += fr.top + fe.clientTop;
        w = w.parent;
      }
      return { x, y };
    };
    let p = measure();
    if (p.x < 0 || p.y < 0 || p.x > innerWidth || p.y > innerHeight) {
      el.scrollIntoView({ block: 'center', inline: 'center' });
      p = measure();
    }
    return p;
  }

  function deepActive() {
    let el = document.activeElement;
    for (;;) {
      if (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      else if (el?.tagName === 'IFRAME') {
        try {
          el = el.contentDocument.activeElement;
        } catch {
          return el;
        }
      } else return el;
    }
  }

  const NON_TEXT = ['button', 'checkbox', 'radio', 'submit', 'reset', 'range', 'color', 'file', 'image', 'hidden'];
  const isText = (el) => el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !NON_TEXT.includes(el.type)));
  const visible = (el) => el.getClientRects().length > 0;

  // Typing goes to the field the user typed in, unless the page has since hidden it and
  // moved focus to another field (search overlays do this).
  function typingTarget(el) {
    const active = deepActive();
    if (el && visible(el)) return el;
    return isText(active) ? active : el;
  }

  function act(m) {
    const n = node(m.id);
    if (!n) return { missing: true };
    let el = n.nodeType === 1 ? n : n.nodeType === 3 ? n.parentElement : null;
    if (m.act === 'input' || m.act === 'key') el = typingTarget(el);
    switch (m.act) {
      case 'click':
      case 'hover':
        return el ? { point: point(el, m.rx, m.ry) } : { missing: true };
      case 'scroll':
        if (n.nodeType === 9) n.defaultView.scrollTo(m.x, m.y);
        else el?.scrollTo(m.x, m.y);
        return {};
      case 'focus':
        el?.focus({ preventScroll: true });
        return {};
      case 'input':
        if (!el) return { missing: true };
        el.focus({ preventScroll: true });
        if (typeof el.select === 'function') el.select();
        // Text is typed by the server with Input.insertText, which replaces the selection
        // and produces trusted input events that frameworks like React pick up.
        return { insert: String(m.value ?? '') };
      case 'select':
        if (!el) return { missing: true };
        el.value = m.value;
        el.dispatchEvent(new Event('input', { bubbles: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return {};
      case 'key':
        el?.focus({ preventScroll: true });
        return { key: m.key };
      default:
        return {};
    }
  }

  // Canvas elements and script-fed videos (MSE/blob) cannot be mirrored as DOM; the server
  // screenshots their on-screen area instead.
  function media() {
    const out = [];
    const docs = [document];
    for (let i = 0; i < docs.length; i++) {
      for (const f of docs[i].querySelectorAll('iframe')) {
        try {
          if (f.contentDocument) docs.push(f.contentDocument);
        } catch {
          // cross-origin: skipped
        }
      }
    }
    for (const doc of docs) {
      for (const el of doc.querySelectorAll('canvas, video')) {
        if (el.tagName === 'VIDEO') {
          const src = el.currentSrc || el.src;
          if (src && !src.startsWith('blob:') && !el.srcObject) continue;
        }
        const id = rr.record.mirror.getId(el);
        if (id < 0) continue;
        const r = el.getBoundingClientRect();
        if (r.width < 24 || r.height < 24) continue;
        let x = r.left;
        let y = r.top;
        let w = doc.defaultView;
        while (w && w !== window) {
          const fe = w.frameElement;
          if (!fe) break;
          const fr = fe.getBoundingClientRect();
          x += fr.left + fe.clientLeft;
          y += fr.top + fe.clientTop;
          w = w.parent;
        }
        const x0 = Math.max(0, x);
        const y0 = Math.max(0, y);
        const x1 = Math.min(innerWidth, x + r.width);
        const y1 = Math.min(innerHeight, y + r.height);
        if (x1 - x0 < 8 || y1 - y0 < 8) continue;
        out.push({
          id,
          kind: el.tagName.toLowerCase(),
          // Visible part, in viewport coordinates, plus where it sits inside the element.
          clip: { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
          inner: { x: (x0 - x) / r.width, y: (y0 - y) / r.height, w: (x1 - x0) / r.width, h: (y1 - y0) / r.height },
        });
        if (out.length >= 4) return out;
      }
    }
    return out;
  }

  Object.defineProperty(window, G, {
    value: Object.freeze({
      start,
      stop,
      snapshot,
      act,
      media,
      idOf: (el) => rr.record.mirror.getId(el),
      get recording() {
        return Boolean(stopRecording);
      },
    }),
    enumerable: false,
  });
}

let cached;

export function recorderSource() {
  if (cached) return cached;
  const rrweb = fs.readFileSync(rrwebPath, 'utf8');
  // Load rrweb's UMD build into a local `module` so it never touches the page's globals.
  cached = `(() => {
  if (window[${JSON.stringify(RECORDER_GLOBAL)}]) return;
  const module = { exports: {} };
  (function (module, exports, define) {
${rrweb}
  }).call(globalThis, module, module.exports, undefined);
  (${bootstrap.toString()})(module.exports, ${JSON.stringify(EMIT_BINDING)}, ${JSON.stringify(RECORDER_GLOBAL)});
})();`;
  return cached;
}
