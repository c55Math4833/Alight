// Mirror mode for one tab: records the page's DOM with rrweb while somebody watches it in
// mirror mode, replays viewer actions on the real page, and screenshots canvas/video areas.
import crypto from 'node:crypto';
import { EMIT_BINDING, RECORDER_GLOBAL, recorderSource } from './recorder.js';

const MEDIA_INTERVAL_MS = 500;

export class Mirror {
  constructor(tab) {
    this.tab = tab;
    this.viewers = new Set();
    this.installed = null;
    this.mediaTimer = null;
    this.mediaBusy = false;
    this.mediaHashes = new Map();
  }

  get active() {
    return this.viewers.size > 0;
  }

  install() {
    this.installed ??= (async () => {
      const page = this.tab.page;
      await page.exposeBinding(EMIT_BINDING, (_source, data) => {
        if (this.active && typeof data === 'string') this.tab.emit('rr', data);
      });
      // Every future document in every frame gets the recorder before its own scripts run.
      await page.addInitScript(recorderSource());
      page.on('framenavigated', (frame) => {
        if (this.active) this.ensure(frame);
      });
    })();
    return this.installed;
  }

  async addViewer(viewer) {
    // Judge "first viewer" before awaiting: concurrent adds would otherwise all see a
    // larger set afterwards and none would start recording. start() is idempotent, so
    // every add makes sure recording runs, and a later viewer also asks for a fresh snapshot.
    const joining = this.viewers.size > 0;
    this.viewers.add(viewer);
    await this.install();
    await this.startAll();
    if (joining) await this.snapshot();
    this.startMedia();
  }

  removeViewer(viewer) {
    if (!this.viewers.delete(viewer) || this.active) return;
    this.stopMedia();
    for (const frame of this.tab.page.frames()) {
      frame.evaluate((G) => window[G]?.stop(), RECORDER_GLOBAL).catch(() => {});
    }
  }

  // Injects the recorder into a frame that loaded before it was installed, then starts it.
  async ensure(frame) {
    // Chromium's error page (a failed navigation) cannot be recorded, and evaluating in it
    // crashes the tab.
    if (frame.url().startsWith('chrome-error:')) return;
    try {
      const present = await frame.evaluate((G) => Boolean(window[G]), RECORDER_GLOBAL);
      if (!present) await frame.evaluate(recorderSource());
      await frame.evaluate((G) => window[G]?.start(), RECORDER_GLOBAL);
    } catch {
      // The frame navigated or closed meanwhile; the next navigation installs it again.
    }
  }

  async startAll() {
    const [main, ...children] = this.tab.page.frames();
    // The top frame must record first so it accepts the child frames' snapshots.
    await this.ensure(main);
    await Promise.all(children.map((f) => this.ensure(f)));
  }

  async snapshot() {
    const [main, ...children] = this.tab.page.frames();
    const snap = (f) => f.evaluate((G) => window[G]?.snapshot(), RECORDER_GLOBAL).catch(() => {});
    await snap(main);
    await Promise.all(children.map(snap));
  }

  // --- viewer actions ------------------------------------------------------

  evaluateAct(msg) {
    const clamp01 = (v) => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0.5);
    return this.tab.page
      .evaluate(([G, m]) => window[G]?.act(m) ?? { missing: true }, [RECORDER_GLOBAL, {
        act: String(msg.act),
        id: Number(msg.id),
        rx: clamp01(msg.rx),
        ry: clamp01(msg.ry),
        x: Number(msg.x) || 0,
        y: Number(msg.y) || 0,
        value: typeof msg.value === 'string' ? msg.value.slice(0, 100000) : '',
        key: typeof msg.key === 'string' ? msg.key.slice(0, 40) : '',
      }])
      .catch(() => ({ missing: true }));
  }

  // Returns false when the node could not be found on the page.
  async act(msg) {
    const tab = this.tab;
    const res = await this.evaluateAct(msg);
    if (process.env.ALIGHT_DEBUG) console.log('mirror act', msg.act, msg.id, JSON.stringify(res).slice(0, 200));

    // Nodes inside cross-origin iframes have ids only the client knows about. Fall back to
    // acting at the same relative point of the outermost iframe element.
    if (res.missing && msg.frame && Number.isInteger(msg.frame.id)) {
      const at = await this.evaluateAct({ act: 'hover', id: msg.frame.id, rx: msg.frame.rx, ry: msg.frame.ry });
      if (!at.point) return false;
      if (msg.act === 'click') {
        await tab.tap(at.point.x, at.point.y, { button: msg.button === 'right' ? 'right' : 'left' });
      } else if (msg.act === 'input') {
        await tab.tap(at.point.x, at.point.y);
        await tab.page.keyboard.press('ControlOrMeta+A');
        if (msg.value) await tab.cdp.send('Input.insertText', { text: String(msg.value).slice(0, 100000) });
        else await tab.page.keyboard.press('Backspace');
      } else if (msg.act === 'key' && typeof msg.key === 'string') {
        await tab.page.keyboard.press(msg.key.slice(0, 40));
      }
      return true;
    }

    if (res.missing) return false;
    if (res.point) {
      if (msg.act === 'hover') {
        await tab.input({ t: 'mouse', action: 'move', x: res.point.x, y: res.point.y });
      } else {
        await tab.tap(res.point.x, res.point.y, {
          button: msg.button === 'right' ? 'right' : 'left',
          clickCount: Number.isInteger(msg.clickCount) ? msg.clickCount : 1,
        });
      }
    }
    if ('insert' in res) {
      if (res.insert) await tab.cdp.send('Input.insertText', { text: res.insert });
      else await tab.page.keyboard.press('Backspace');
    }
    if (res.key) await tab.page.keyboard.press(res.key);
    return true;
  }

  // --- canvas / video screenshots ------------------------------------------

  startMedia() {
    if (this.mediaTimer) return;
    this.mediaTimer = setInterval(() => this.sampleMedia(), MEDIA_INTERVAL_MS);
  }

  stopMedia() {
    clearInterval(this.mediaTimer);
    this.mediaTimer = null;
    this.mediaHashes.clear();
  }

  async sampleMedia() {
    if (this.mediaBusy || this.tab.closed) return;
    this.mediaBusy = true;
    try {
      const items = await this.tab.page.evaluate((G) => window[G]?.media() ?? [], RECORDER_GLOBAL).catch(() => []);
      for (const item of items) {
        const big = item.clip.width * item.clip.height > 400 * 300;
        const jpeg = await this.tab.page
          .screenshot({ clip: item.clip, type: 'jpeg', quality: big ? 55 : 70, scale: 'css', animations: 'allow', caret: 'initial', timeout: 2000 })
          .catch(() => null);
        if (!jpeg) continue;
        const hash = crypto.createHash('sha1').update(jpeg).digest('base64');
        if (this.mediaHashes.get(item.id) === hash) continue;
        this.mediaHashes.set(item.id, hash);
        this.tab.emit('media', { id: item.id, kind: item.kind, inner: item.inner, data: jpeg.toString('base64') });
      }
    } finally {
      this.mediaBusy = false;
    }
  }
}
