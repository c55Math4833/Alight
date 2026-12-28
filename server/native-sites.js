// Sites whose native Flash data is kept between sessions. Every other page still gets a
// throwaway profile. For a listed site, the session starts with what the site's store holds
// and saves it back when it ends: cookies and web storage (logins), the HTTP cache (no 20 MB
// re-download), and Flash Player's local storage (games' "remember me").
//
// The list lives in /data/native-sites.json (shared by every device); each site's data in
// /data/native/<site>/. Only those files are carried over, never prefs or extensions, so a
// hostile page cannot make itself permanent through the profile.
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { writeJsonAtomic } from './bookmarks.js';

const MAX_SITES = 100;
// Second-level labels under a country code that are not a site by themselves (61.com.tw).
const SECOND_LEVEL = /^(com|net|org|edu|gov|co|ac|or|ne|go|idv|mil)$/;

// What a session keeps, relative to its directory (the HOME of Firefox and Flash).
export const KEPT = [
  'profile/cookies.sqlite',
  'profile/cookies.sqlite-wal',
  'profile/webappsstore.sqlite',
  'profile/webappsstore.sqlite-wal',
  'profile/storage',
  'cache',
  '.macromedia',
];

// The site a host belongs to: hua.61.com.tw -> 61.com.tw, www.example.com -> example.com.
export function siteOf(host) {
  host = String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (net.isIP(host)) return host;
  const parts = host.split('.');
  const n = parts.length >= 3 && parts.at(-1).length === 2 && SECOND_LEVEL.test(parts.at(-2)) ? 3 : 2;
  return parts.slice(-n).join('.');
}

// A list entry: a domain (or IP) that is safe as a directory name.
export function cleanSite(s) {
  s = String(s ?? '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/[/:].*$/, '').replace(/\.$/, '');
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) || s.length > 253) return null;
  return s;
}

export class NativeSites extends EventEmitter {
  constructor({ dataDir }) {
    super();
    this.file = path.join(dataDir, 'native-sites.json');
    this.dir = path.join(dataDir, 'native');
    fs.mkdirSync(this.dir, { recursive: true });
    try {
      const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.sites = Array.isArray(list) ? list.map(cleanSite).filter(Boolean) : [];
    } catch {
      this.sites = [];
    }
  }

  list() {
    return this.sites;
  }

  // The listed site a page belongs to (the most specific entry), or null.
  match(url) {
    let host;
    try {
      host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      return null;
    }
    const hits = this.sites.filter((s) => host === s || host.endsWith(`.${s}`));
    return hits.sort((a, b) => b.length - a.length)[0] ?? null;
  }

  // Replaces the list; sites taken off it lose their data.
  set(list) {
    const next = [...new Set((Array.isArray(list) ? list : []).map(cleanSite).filter(Boolean))].slice(0, MAX_SITES);
    for (const s of this.sites) if (!next.includes(s)) this.clear(s);
    this.sites = next;
    writeJsonAtomic(this.file, this.sites);
    this.emit('changed', this.sites);
  }

  add(site) {
    if (cleanSite(site)) this.set([...this.sites, site]);
  }

  remove(site) {
    this.set(this.sites.filter((s) => s !== site));
  }

  storeOf(site) {
    return path.join(this.dir, site);
  }

  // Deletes a site's saved data (or every site's), keeping the list.
  clear(site = null) {
    for (const s of site ? [site] : fs.readdirSync(this.dir)) {
      fs.rmSync(this.storeOf(s), { recursive: true, force: true });
    }
  }

  // Copies a site's saved data into a new session directory.
  restore(site, sessionDir) {
    const store = this.storeOf(site);
    for (const rel of KEPT) {
      const from = path.join(store, rel);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(sessionDir, rel), { recursive: true });
    }
  }

  // Saves a finished session's data for its site, replacing what was there. Written aside
  // and swapped in, so a failure halfway leaves the previous copy.
  save(site, sessionDir) {
    if (!this.sites.includes(site)) return;
    const store = this.storeOf(site);
    const tmp = `${store}.new`;
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp, { recursive: true });
    for (const rel of KEPT) {
      const from = path.join(sessionDir, rel);
      if (fs.existsSync(from)) fs.cpSync(from, path.join(tmp, rel), { recursive: true });
    }
    fs.rmSync(store, { recursive: true, force: true });
    fs.renameSync(tmp, store);
  }
}

// Sites trusted to run in the native Flash browser (Firefox 84 + Flash Player 32).
// Stored in /data/native-trust.json (shared by every device). Any URL whose host does
// not match an entry here is refused by NativeFlash.#start() and cannot auto-open.
export class NativeTrust extends EventEmitter {
  constructor({ dataDir, initialSites = [] }) {
    super();
    this.file = path.join(dataDir, 'native-trust.json');
    if (fs.existsSync(this.file)) {
      try {
        const list = JSON.parse(fs.readFileSync(this.file, 'utf8'));
        this.sites = Array.isArray(list) ? [...new Set(list.map(cleanSite).filter(Boolean))].slice(0, MAX_SITES) : [];
      } catch {
        this.sites = [];
      }
    } else {
      // First run after upgrade: seed from already-remembered native sites (empty on a fresh install).
      this.sites = [...new Set((Array.isArray(initialSites) ? initialSites : []).map(cleanSite).filter(Boolean))].slice(0, MAX_SITES);
      if (this.sites.length) writeJsonAtomic(this.file, this.sites);
    }
  }

  list() {
    return this.sites;
  }

  match(url) {
    let host;
    try {
      host = new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    } catch {
      return null;
    }
    const hits = this.sites.filter((s) => host === s || host.endsWith(`.${s}`));
    return hits.sort((a, b) => b.length - a.length)[0] ?? null;
  }

  set(list) {
    const next = [...new Set((Array.isArray(list) ? list : []).map(cleanSite).filter(Boolean))].slice(0, MAX_SITES);
    this.sites = next;
    writeJsonAtomic(this.file, this.sites);
    this.emit('changed', this.sites);
  }

  add(site) {
    const cleaned = cleanSite(site);
    if (cleaned && !this.sites.includes(cleaned)) this.set([...this.sites, cleaned]);
  }

  remove(site) {
    this.set(this.sites.filter((s) => s !== site));
  }
}
