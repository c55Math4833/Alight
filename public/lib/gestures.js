// Chrome Remote Desktop style trackpad: turns raw touch pointers into cursor actions.
//
//   one finger drag          -> move(dx, dy)          relative, accelerated
//   one finger tap           -> click('left', 1)
//   tap, then tap-and-drag   -> press('left') ... move ... release('left')
//   tap twice                -> click('left', 1), click('left', 2)
//   two finger tap           -> click('right', 1)
//   two finger drag          -> scroll(dx, dy)        wheel deltas, natural direction
//   two finger pinch         -> zoom(factor, cx, cy)  client-side view zoom
//   three finger tap         -> keyboard()

export const TAP_MS = 300;
export const DOUBLE_TAP_MS = 300;
export const TAP_SLOP = 10;
const DOUBLE_TAP_SLOP = 40;
const ZOOM_THRESHOLD = 24;
const SCROLL_GAIN = 2;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const centroid = (pts) => ({
  x: pts.reduce((s, p) => s + p.x, 0) / pts.length,
  y: pts.reduce((s, p) => s + p.y, 0) / pts.length,
});

export class TrackpadGestures {
  constructor(handlers, { speed = 1.5, accel = 1 } = {}) {
    this.h = handlers;
    this.speed = speed;
    this.accel = accel;
    this.pointers = new Map();
    this.lastTap = null;
    this.reset();
  }

  reset() {
    this.maxPointers = 0;
    this.moved = false;
    this.startT = 0;
    this.dragArmed = false;
    this.dragging = false;
    this.twoMode = null;
    this.twoStart = null;
  }

  down(id, x, y, t) {
    if (!this.pointers.size) {
      this.reset();
      this.startT = t;
      const last = this.lastTap;
      this.dragArmed = Boolean(last && t - last.t < DOUBLE_TAP_MS && Math.hypot(x - last.x, y - last.y) < DOUBLE_TAP_SLOP);
    }
    this.pointers.set(id, { x, y, sx: x, sy: y, lx: x, ly: y, lt: t });
    this.maxPointers = Math.max(this.maxPointers, this.pointers.size);
    if (this.pointers.size > 1) {
      this.dragArmed = false;
      if (this.dragging) this.endDrag();
    }
    if (this.pointers.size === 2) {
      const [a, b] = [...this.pointers.values()];
      this.twoStart = { d: dist(a, b), c: centroid([a, b]) };
      this.twoPrev = { ...this.twoStart };
    }
  }

  move(id, x, y, t) {
    const p = this.pointers.get(id);
    if (!p) return;
    p.x = x;
    p.y = y;
    if (Math.hypot(x - p.sx, y - p.sy) > TAP_SLOP) this.moved = true;

    if (this.pointers.size === 1 && this.maxPointers === 1) {
      if (this.moved) {
        if (this.dragArmed && !this.dragging) {
          this.dragging = true;
          this.h.press?.('left');
        }
        const dx = x - p.lx;
        const dy = y - p.ly;
        const dt = Math.max(1, t - p.lt);
        const v = Math.hypot(dx, dy) / dt; // px per ms
        const gain = this.speed * (1 + this.accel * Math.min(Math.max(v - 0.2, 0), 2));
        if (dx || dy) this.h.move?.(dx * gain, dy * gain);
      }
    } else if (this.pointers.size === 2 && this.twoStart) {
      const [a, b] = [...this.pointers.values()];
      const d = dist(a, b);
      const c = centroid([a, b]);
      if (!this.twoMode && this.moved) {
        const pinch = Math.abs(d - this.twoStart.d);
        const pan = dist(c, this.twoStart.c);
        if (pinch > ZOOM_THRESHOLD && pinch > pan) this.twoMode = 'zoom';
        else if (pan > TAP_SLOP) this.twoMode = 'scroll';
      }
      if (this.twoMode === 'scroll') {
        const dx = c.x - this.twoPrev.c.x;
        const dy = c.y - this.twoPrev.c.y;
        if (dx || dy) this.h.scroll?.(-dx * SCROLL_GAIN, -dy * SCROLL_GAIN);
      } else if (this.twoMode === 'zoom' && this.twoPrev.d > 0) {
        this.h.zoom?.(d / this.twoPrev.d, c.x, c.y);
      }
      this.twoPrev = { d, c };
    }
    p.lx = x;
    p.ly = y;
    p.lt = t;
  }

  up(id, x, y, t) {
    if (!this.pointers.delete(id)) return;
    if (this.pointers.size === 2) {
      // Going from three fingers back to two: restart two-finger tracking.
      const [a, b] = [...this.pointers.values()];
      this.twoStart = { d: dist(a, b), c: centroid([a, b]) };
      this.twoPrev = { ...this.twoStart };
    }
    if (this.pointers.size) return;

    const quick = !this.moved && t - this.startT < TAP_MS;
    if (this.dragging) {
      this.endDrag();
      this.lastTap = null;
    } else if (quick && this.maxPointers === 1) {
      const count = this.dragArmed ? 2 : 1;
      this.h.click?.('left', count);
      this.lastTap = count === 1 ? { t, x, y } : null;
    } else if (quick && this.maxPointers === 2) {
      this.h.click?.('right', 1);
      this.lastTap = null;
    } else if (quick && this.maxPointers >= 3) {
      this.h.keyboard?.();
      this.lastTap = null;
    } else {
      this.lastTap = null;
    }
  }

  cancel(id) {
    this.pointers.delete(id);
    if (!this.pointers.size && this.dragging) this.endDrag();
  }

  endDrag() {
    this.dragging = false;
    this.h.release?.('left');
  }
}
