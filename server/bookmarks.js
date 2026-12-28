// Bookmarks, shared by every device: a flat list in /data/bookmarks.json. Every change is
// written out and announced ('changed'), and sessions pass it on to their clients.
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BOOKMARKS = 2000;
const MAX_TITLE = 300;
const MAX_URL = 4096;

// Writes via a temporary file, so a crash mid-write never leaves half a JSON file.
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value));
  fs.renameSync(tmp, file);
}

function cleanUrl(url) {
  const s = String(url ?? '');
  if (s.length > MAX_URL || !/^https?:\/\//i.test(s)) throw new Error('只能把 http 與 https 網址加入書籤');
  return s;
}

const cleanTitle = (title, url) => String(title ?? '').trim().slice(0, MAX_TITLE) || url;

export class Bookmarks extends EventEmitter {
  constructor({ dataDir }) {
    super();
    this.file = path.join(dataDir, 'bookmarks.json');
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.items = Array.isArray(list) ? list : [];
    } catch {
      this.items = [];
    }
  }

  list() {
    return this.items;
  }

  find(url) {
    return this.items.find((b) => b.url === url) ?? null;
  }

  save() {
    writeJsonAtomic(this.file, this.items);
    this.emit('changed', this.items);
  }

  // Adding a page that is already bookmarked returns the existing entry.
  add(url, title) {
    url = cleanUrl(url);
    const existing = this.find(url);
    if (existing) return existing;
    if (this.items.length >= MAX_BOOKMARKS) throw new Error('書籤太多了');
    const item = { id: crypto.randomBytes(6).toString('base64url'), title: cleanTitle(title, url), url, added: Date.now() };
    this.items = [item, ...this.items];
    this.save();
    return item;
  }

  remove(id) {
    const before = this.items.length;
    this.items = this.items.filter((b) => b.id !== id);
    if (this.items.length !== before) this.save();
  }

  rename(id, title) {
    const item = this.items.find((b) => b.id === id);
    if (!item) return;
    item.title = cleanTitle(title, item.url);
    this.save();
  }
}
