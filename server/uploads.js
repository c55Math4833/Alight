// Uploads: when a page opens a file picker (Playwright's 'filechooser' event), the client
// picks files on the device, POSTs each one to /api/upload, then answers the picker with
// the upload ids; the files go to the page with fileChooser.setFiles(). The page may read them
// at any later point (a form submit), so they are deleted when the tab closes or after 30
// minutes, not right away.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { safeName } from './downloads.js';

export const MAX_UPLOAD_BYTES = 100 * 1024 ** 2;
// All uploads waiting on disk (and arriving) together.
export const MAX_TOTAL_BYTES = 1024 ** 3;
// Pickers and uploads nobody answers are dropped after this long.
const STALE_MS = 30 * 60 * 1000;
const MAX_FILES = 20;

export class TooLarge extends Error {}
export class NoRoom extends Error {}

export class Uploads {
  constructor({ dataDir, maxBytes = MAX_UPLOAD_BYTES, maxTotalBytes = MAX_TOTAL_BYTES }) {
    this.dir = path.join(dataDir, 'uploads');
    this.maxBytes = maxBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.arriving = 0; // bytes of uploads still being received
    // Nothing here survives a restart.
    fs.rmSync(this.dir, { recursive: true, force: true });
    fs.mkdirSync(this.dir, { recursive: true });
    this.choosers = new Map(); // id -> { chooser, tabId, multiple, created }
    this.files = new Map(); // id -> { file, name, size, created }
    this.sweeper = setInterval(() => this.sweep(), 5 * 60 * 1000);
    this.sweeper.unref();
  }

  // A page opened a file picker; returns what the client needs to show its own.
  offer(chooser, tabId) {
    const id = crypto.randomBytes(9).toString('base64url');
    this.choosers.set(id, { chooser, tabId, multiple: chooser.isMultiple(), created: Date.now() });
    return { id, tab: tabId, multiple: chooser.isMultiple() };
  }

  // Streams a request body to disk, refusing more than maxBytes.
  async receive(req, name) {
    const declared = Number(req.headers['content-length']);
    if (declared > this.maxBytes) throw new TooLarge();
    const stored = () => [...this.files.values()].reduce((n, f) => n + f.size, 0) + this.arriving;
    if (stored() + (declared || 0) > this.maxTotalBytes) throw new NoRoom();
    const id = crypto.randomBytes(9).toString('base64url');
    const dir = path.join(this.dir, id);
    fs.mkdirSync(dir);
    // Its own directory keeps the original name, which the page sees.
    const file = path.join(dir, safeName(name));
    let size = 0;
    const limit = new Transform({
      transform: (chunk, _enc, done) => {
        size += chunk.length;
        this.arriving += chunk.length;
        if (size > this.maxBytes) done(new TooLarge());
        else if (stored() > this.maxTotalBytes) done(new NoRoom());
        else done(null, chunk);
      },
    });
    try {
      await pipeline(req, limit, fs.createWriteStream(file));
    } catch (err) {
      // pipeline has closed every stream by now, so the directory can go.
      fs.rmSync(dir, { recursive: true, force: true });
      throw err;
    } finally {
      this.arriving -= size;
    }
    this.files.set(id, { file, name: path.basename(file), size, created: Date.now() });
    return { id, name: path.basename(file), size };
  }

  // Answers picker `id` with uploaded files, or cancels it (no files).
  async reply(id, fileIds = []) {
    const entry = this.choosers.get(id);
    if (!entry) throw new Error('檔案選擇已逾時，請再試一次');
    this.choosers.delete(id);
    const files = (Array.isArray(fileIds) ? fileIds : [])
      .slice(0, entry.multiple ? MAX_FILES : 1)
      .map((f) => this.files.get(f))
      .filter(Boolean);
    try {
      if (files.length) await entry.chooser.setFiles(files.map((f) => f.file));
    } finally {
      // Files the page did not get are not needed any more.
      const given = new Set(files);
      for (const f of Array.isArray(fileIds) ? fileIds : []) if (!given.has(this.files.get(f))) this.discard(f);
    }
    // The page reads its files when it likes (on change, or when a form is submitted), so
    // the ones it was given stay until the tab closes or the sweep finds them stale.
    for (const f of files) f.tab = entry.tabId;
    return files.length;
  }

  discard(fileId) {
    const f = this.files.get(fileId);
    if (!f) return;
    this.files.delete(fileId);
    fs.rmSync(path.dirname(f.file), { recursive: true, force: true });
  }

  // Drops a closed tab's pickers.
  forgetTab(tabId) {
    for (const [id, c] of this.choosers) if (c.tabId === tabId) this.choosers.delete(id);
    for (const [id, f] of this.files) if (f.tab === tabId) this.discard(id);
  }

  sweep() {
    const old = Date.now() - STALE_MS;
    for (const [id, c] of this.choosers) if (c.created < old) this.choosers.delete(id);
    for (const [id, f] of this.files) if (f.created < old) this.discard(id);
  }
}
