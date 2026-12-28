// Full screen for the browser view and the native Flash viewer. Two layers:
//   - the Fullscreen API hides the device's own browser UI where it exists (not on iPhone);
//   - a CSS class hides alight's own bars, which works everywhere, including iPhone and
//     the installed app, which has no browser UI to hide.
// Leaving the API's full screen by other means (Esc, the back gesture) also drops the class.

const api = {
  get element() {
    return document.fullscreenElement ?? document.webkitFullscreenElement ?? null;
  },
  request(el) {
    const fn = el.requestFullscreen ?? el.webkitRequestFullscreen;
    // Some browsers reject (no user gesture, not allowed); the CSS layer still applies.
    return fn ? Promise.resolve(fn.call(el, { navigationUI: 'hide' })).catch(() => {}) : Promise.resolve();
  },
  exit() {
    const fn = document.exitFullscreen ?? document.webkitExitFullscreen;
    return this.element && fn ? Promise.resolve(fn.call(document)).catch(() => {}) : Promise.resolve();
  },
};

export class FullScreen {
  // `el`: what goes full screen; `cls`: the class that hides alight's bars around it.
  constructor(el, { cls = 'full', onChange } = {}) {
    this.el = el;
    this.cls = cls;
    this.onChange = onChange;
    this.on = false;
    const sync = () => {
      if (this.on && api.element !== this.el) this.set(false, false);
    };
    document.addEventListener('fullscreenchange', sync);
    document.addEventListener('webkitfullscreenchange', sync);
  }

  toggle() {
    return this.set(!this.on);
  }

  async set(on, useApi = true) {
    if (on === this.on) return;
    this.on = on;
    this.el.classList.toggle(this.cls, on);
    if (useApi) await (on ? api.request(this.el) : api.exit());
    // Layout changed: let listeners (stream viewport size, noVNC scaling, cursor) catch up.
    window.dispatchEvent(new Event('resize'));
    this.onChange?.(on);
  }
}
