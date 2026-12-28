// Client-side view zoom, Chrome Remote Desktop style, shared by stream mode and the native
// Flash viewer. A layer (the element that gets the transform) is drawn at
//   screen = pan + zoom * layer
// relative to the view that holds it (transform-origin 0 0). The content (the remote
// screen) occupies `content` in layer coordinates; panning is limited so the content
// always covers the view, or sits centred when it is smaller than the view.
//
// Pinching zooms about the cursor; moving the cursor while zoomed eases the view so the
// cursor drifts back to the middle, and the view stops at the content's edges.

export const MAX_ZOOM = 4;
// Share of the remaining distance to "cursor in the middle" covered per cursor move.
const FOLLOW = 0.25;

export class Zoom {
  constructor({ max = MAX_ZOOM, alignY = 'start' } = {}) {
    this.max = max;
    this.alignY = alignY; // where content shorter than the view sits: 'start' or 'center'
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.view = { w: 0, h: 0 };
    this.content = { x: 0, y: 0, w: 0, h: 0 };
  }

  get active() {
    return this.zoom > 1;
  }

  // View size and content rect (layer coordinates); re-applies the limits.
  setView(w, h, content) {
    this.view = { w, h };
    if (content) this.content = content;
    this.clamp();
  }

  clamp() {
    const z = this.zoom;
    const axis = (pan, start, size, view, align) => {
      const s = size * z;
      const p = pan + start * z; // content's screen position
      let q;
      if (s <= view) q = align === 'center' ? (view - s) / 2 : 0;
      else q = Math.min(0, Math.max(view - s, p));
      return q - start * z;
    };
    const c = this.content;
    this.pan.x = axis(this.pan.x, c.x, c.w, this.view.w, 'center');
    this.pan.y = axis(this.pan.y, c.y, c.h, this.view.h, this.alignY);
  }

  toScreen(x, y) {
    return { x: this.pan.x + x * this.zoom, y: this.pan.y + y * this.zoom };
  }

  toLayer(x, y) {
    return { x: (x - this.pan.x) / this.zoom, y: (y - this.pan.y) / this.zoom };
  }

  // Zooms by `factor`, keeping layer point (x, y) where it is on screen.
  zoomAt(factor, x, y) {
    const before = this.toScreen(x, y);
    this.zoom = Math.min(this.max, Math.max(1, this.zoom * factor));
    this.pan.x = before.x - x * this.zoom;
    this.pan.y = before.y - y * this.zoom;
    this.clamp();
  }

  // Moves the view part of the way towards layer point (x, y) being in the middle.
  follow(x, y, share = FOLLOW) {
    if (!this.active) return;
    const tx = this.view.w / 2 - x * this.zoom;
    const ty = this.view.h / 2 - y * this.zoom;
    this.pan.x += (tx - this.pan.x) * share;
    this.pan.y += (ty - this.pan.y) * share;
    this.clamp();
  }

  reset() {
    this.zoom = 1;
    this.pan = { x: 0, y: 0 };
    this.clamp();
  }

  get transform() {
    return `translate(${this.pan.x}px, ${this.pan.y}px) scale(${this.zoom})`;
  }
}
