// Downloads: the remote Chromium saves files into /data/downloads/<id>, and clients fetch
// them from /api/download/<id>. The list (/data/downloads.json) is shared by every device
// and announced on change. Files over MAX_BYTES are cancelled while downloading; files are
// deleted KEEP_MS after they finish.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from './bookmarks.js';

export const MAX_BYTES = 2 * 1024 ** 3;
export const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_NAME = 200;
const ID_RE = /^[A-Za-z0-9_-]{8,32}$/;

// A file name that is safe on disk and in a Content-Disposition header.
export function safeName(name) {
  const s = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]/g, '_')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .slice(0, MAX_NAME);
  return s || 'download';
}

export function contentDisposition(name) {
  const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

export class Downloads extends EventEmitter {
  constructor({ dataDir, maxBytes = MAX_BYTES, keepMs = KEEP_MS }) {
    super();
    this.dir = path.join(dataDir, 'downloads');
    this.file = path.join(dataDir, 'downloads.json');
    this.maxBytes = maxBytes;
    this.keepMs = keepMs;
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      this.items = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      this.items = [];
    }
    // A restart interrupts whatever was in progress.
    for (const item of this.items) {
      if (item.state === 'progress') Object.assign(item, { state: 'failed', error: '伺服器重新啟動' });
    }
    this.active = new Map(); // id -> Playwright Download
    this.sweep();
    this.sweeper = setInterval(() => this.sweep(), 3600 * 1000);
    this.sweeper.unref();
  }

  list() {
    return this.items;
  }

  get(id) {
    return ID_RE.test(String(id)) ? (this.items.find((d) => d.id === id) ?? null) : null;
  }

  pathOf(item) {
    return path.join(this.dir, item.id);
  }

  save() {
    writeJsonAtomic(this.file, this.items);
    this.emit('changed', this.items);
  }

  update(item, fields) {
    Object.assign(item, fields);
    this.save();
  }

  // Follows a download started by `tab` (Playwright's 'download' event). `cdp` is the tab's
  // CDP session, whose progress events let a download be stopped at the size limit.
  async track(download, { tabId, cdp } = {}) {
    const item = {
      id: crypto.randomBytes(9).toString('base64url'),
      name: safeName(download.suggestedFilename()),
      url: download.url(),
      tab: tabId ?? null,
      state: 'progress',
      size: 0,
      started: Date.now(),
    };
    this.items = [item, ...this.items];
    this.active.set(item.id, download);
    this.save();

    const onProgress = (e) => {
      if (e.receivedBytes > this.maxBytes && this.active.has(item.id)) {
        item.error = '檔案超過 2 GB 上限';
        download.cancel().catch(() => {});
      }
    };
    // Chromium reports progress per download guid; match ours by URL when it begins.
    let guid = null;
    const onBegin = (e) => {
      if (!guid && e.url === item.url) guid = e.guid;
    };
    const onPageProgress = (e) => e.guid === guid && onProgress(e);
    cdp?.on('Page.downloadWillBegin', onBegin);
    cdp?.on('Page.downloadProgress', onPageProgress);

    try {
      const file = this.pathOf(item);
      await download.saveAs(file);
      const { size } = fs.statSync(file);
      if (size > this.maxBytes) {
        fs.rmSync(file, { force: true });
        this.update(item, { state: 'failed', error: '檔案超過 2 GB 上限', size: 0 });
      } else {
        this.update(item, { state: 'done', size, finished: Date.now() });
      }
    } catch (err) {
      fs.rmSync(this.pathOf(item), { force: true });
      const failure = (await download.failure().catch(() => null)) ?? err.message;
      this.update(item, { state: 'failed', error: item.error ?? (failure === 'canceled' ? '已取消' : String(failure).split('\n')[0]) });
    } finally {
      this.active.delete(item.id);
      cdp?.off('Page.downloadWillBegin', onBegin);
      cdp?.off('Page.downloadProgress', onPageProgress);
    }
    return item;
  }

  cancel(id) {
    this.active.get(id)?.cancel().catch(() => {});
  }

  remove(id) {
    const item = this.get(id);
    if (!item) return;
    this.cancel(id);
    fs.rmSync(this.pathOf(item), { force: true });
    this.items = this.items.filter((d) => d !== item);
    this.save();
  }

  // Drops entries (and files) older than keepMs, and stray files no entry knows about.
  sweep() {
    const now = Date.now();
    const keep = this.items.filter((d) => d.state === 'progress' || now - (d.finished ?? d.started) < this.keepMs);
    const known = new Set(keep.map((d) => d.id));
    for (const name of fs.readdirSync(this.dir)) {
      if (!known.has(name)) fs.rmSync(path.join(this.dir, name), { force: true, recursive: true });
    }
    if (keep.length !== this.items.length) {
      this.items = keep;
      this.save();
    }
  }
}
