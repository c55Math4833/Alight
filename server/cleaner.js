// Ad, tracker, cookie-banner and annoyance blocking for every page, using Ghostery's
// engine with its prebuilt "full" lists (EasyList, EasyPrivacy, cookie notices,
// annoyances). Network requests are blocked and cosmetic filters hide what remains,
// before rrweb or the screencast ever see it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { PlaywrightBlocker } from '@ghostery/adblocker-playwright';

const MAX_AGE_MS = 7 * 24 * 3600 * 1000;

export class Cleaner {
  constructor({ dataDir }) {
    this.cachePath = path.join(dataDir, 'adblock-full.bin');
    this.blocker = null;
    this.loading = null;
  }

  async load() {
    // Refresh the lists weekly; the cached engine is reused across restarts meanwhile.
    const stat = await fs.stat(this.cachePath).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > MAX_AGE_MS) await fs.rm(this.cachePath, { force: true });
    const blocker = await PlaywrightBlocker.fromPrebuiltFull(fetch, {
      path: this.cachePath,
      read: fs.readFile,
      write: fs.writeFile,
    });
    console.log('adblock lists loaded');
    return blocker;
  }

  ready() {
    this.loading ??= this.load()
      .then((b) => {
        this.blocker = b;
        return b;
      })
      .catch((err) => {
        // Browsing without blocking beats not browsing; retry on the next page.
        console.error('adblock load failed:', err.message);
        this.loading = null;
        return null;
      });
    return this.loading;
  }

  async enable(page) {
    const blocker = await this.ready();
    if (blocker) await blocker.enableBlockingInPage(page);
  }
}
