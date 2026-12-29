// Native Flash: the last resort for SWFs Ruffle cannot run. Firefox 84 with the real
// Flash Player 32.0.0.371 NPAPI plugin, on a virtual X display (Xvfb), shown to the user
// through x11vnc and noVNC over alight's WebSocket (/vnc).
//
// One session at a time, started only when the user asks. Containment:
//   - Firefox and the plugin run under proxychains, whose only route out is alight's
//     SOCKS5 proxy (socks.js): web ports anywhere public, game sockets only by allowlist,
//     never loopback (so not alight, not x11vnc);
//   - a fresh profile per session, deleted when it ends; only sites the user lists keep
//     their logins, cache and Flash storage between sessions (native-sites.js);
//   - x11vnc listens on loopback with a per-session password.
//
// A session is never ended for being unwatched: it runs until the user closes it, the page
// is replaced by another native.open, a child process dies, or the server shuts down. Any
// device can reattach through the shared state message (it is not restored after a restart).
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { siteOf } from './native-sites.js';

const LEGACY_DIR = process.env.ALIGHT_LEGACY_DIR ?? '/opt/legacy';
const DISPLAY = ':91';
const VNC_PORT = 5901;
export const SOCKS_PORT = 1081;

// Firefox preferences for the throwaway profile.
const USER_JS = {
  'browser.shell.checkDefaultBrowser': false,
  'browser.startup.homepage_override.mstone': 'ignore',
  'startup.homepage_welcome_url': '',
  'browser.aboutwelcome.enabled': false,
  'browser.sessionstore.resume_from_crash': false,
  'browser.tabs.warnOnClose': false,
  'datareporting.policy.dataSubmissionEnabled': false,
  'toolkit.telemetry.reportingpolicy.firstRun': false,
  'app.update.auto': false,
  'app.normandy.enabled': false,
  'extensions.update.enabled': false,
  'network.captive-portal-service.enabled': false,
  'network.connectivity-service.enabled': false,
  'network.dns.disableIPv6': true,
  // Flash: always run, never ask, and no Flash-blocking lists.
  'plugin.state.flash': 2,
  // Mozilla's blocklist marks Flash 32.0.0.371 "vulnerable", which forces a click-to-play
  // overlay (and "check for updates") on every page.
  'extensions.blocklist.enabled': false,
  'services.blocklist.update_enabled': false,
  'extensions.blocklist.url': '',
  'plugin.default.state': 2,
  'plugins.show_infobar': false,
  'plugins.notifications.enabled': false,
  'plugin.sessionPermissionNow.intervalInMinutes': 1000000,
  'plugin.persistentPermissionAlways.intervalInDays': 1000000,
  'plugins.flashBlock.enabled': false,
  'plugins.click_to_play': false,
  'dom.ipc.plugins.flash.disable-protected-mode': true,
  'media.autoplay.default': 0,
  // A remembered site's cache is kept between sessions; keep it bounded (KB).
  'browser.cache.disk.smart_size.enabled': false,
  'browser.cache.disk.capacity': 512000,
  'browser.backspace_action': 2,
  // Single kiosk tab: cap extra content processes to cut Firefox idle overhead without shrinking asset cache.
  'dom.ipc.processCount': 1,
  'dom.ipc.processCount.webIsolated': 1,
  'browser.sessionhistory.max_total_viewers': 0,
  'extensions.pocket.enabled': false,
  'toolkit.cosmeticAnimations.enabled': false,
};

// Firefox 84 asks "Run Adobe Flash" on every page, and its click-to-play prompt has nowhere to
// appear in kiosk mode. The per-site permission is what lets the plugin run, so seed it in the
// throwaway profile for the page being opened (the policy engine's Flash allow list did not
// take effect). Layout is Firefox 84's permissions.sqlite (schema version 11).
function allowFlash(profile, url) {
  const db = new DatabaseSync(path.join(profile, 'permissions.sqlite'));
  db.exec(`CREATE TABLE moz_perms (id INTEGER PRIMARY KEY, origin TEXT, type TEXT, permission INTEGER,
             expireType INTEGER, expireTime INTEGER, modificationTime INTEGER);
           CREATE TABLE moz_hosts (id INTEGER PRIMARY KEY, host TEXT, type TEXT, permission INTEGER,
             expireType INTEGER, expireTime INTEGER, modificationTime INTEGER, isInBrowserElement INTEGER);
           PRAGMA user_version = 11;`);
  // permission 1 = allow, expireType 0 = never.
  db.prepare('INSERT INTO moz_perms (origin, type, permission, expireType, expireTime, modificationTime) VALUES (?, ?, 1, 0, 0, ?)')
    .run(new URL(url).origin, 'plugin:flash', Date.now());
  db.close();
}

// Flash Player shows its own "Allow <site> to store information on your computer?" dialog (games
// open it themselves with System.showSettings; mms.cfg and seeded settings.sol files did not stop
// it). It is drawn inside the plugin, not as an X window, so find it by its look in a screenshot
// of the virtual display and click Allow. The Flash profile is thrown away with the session, so
// allowing storage costs nothing. Sizes and colours are from Flash 32's dialog on Linux.
const DIALOG = {
  w: 212,
  h: 135,
  white: [[12, 47], [167, 67], [15, 92], [187, 97], [100, 30], [150, 20]],
  gray: [[4, 112], [207, 112], [67, 107], [207, 127], [2, 3], [100, 3]],
  allow: [91, 119], // the Allow button, from the dialog's top-left corner
};

// Top-left corner of the dialog in an XWD dump (32 bpp), or null.
export function findStorageDialog(xwd) {
  if (xwd.length < 120) return null;
  const headerSize = xwd.readUInt32BE(0);
  const width = xwd.readUInt32BE(16);
  const height = xwd.readUInt32BE(20);
  const bpl = xwd.readUInt32BE(48);
  const base = headerSize + xwd.readUInt32BE(76) * 12;
  if (xwd.readUInt32BE(44) !== 32 || xwd.length < base + bpl * height) return null;
  const at = (x, y) => base + y * bpl + x * 4;
  const is = (x, y, v) => {
    const o = at(x, y); // little-endian BGRX
    return xwd[o] === v && xwd[o + 1] === v && xwd[o + 2] === v;
  };
  for (let y = 0; y <= height - DIALOG.h; y++) {
    for (let x = 0; x <= width - DIALOG.w; x++) {
      if (!is(x + 12, y + 47, 255)) continue;
      if (DIALOG.white.every(([dx, dy]) => is(x + dx, y + dy, 255)) && DIALOG.gray.every(([dx, dy]) => is(x + dx, y + dy, 238))) {
        return { x, y };
      }
    }
  }
  return null;
}

// The cache goes in the session directory (not ~/.cache/<profile>), where native-sites.js
// knows to find it.
function userJs(dir) {
  return Object.entries({ ...USER_JS, 'browser.cache.disk.parent_directory': path.join(dir, 'cache') })
    .map(([k, v]) => `user_pref(${JSON.stringify(k)}, ${JSON.stringify(v)});`)
    .join('\n');
}

// proxychains: every connect() goes to the SOCKS proxy, names resolved there too.
function proxychainsConf() {
  return [
    'strict_chain',
    'proxy_dns',
    'remote_dns_subnet 224',
    'tcp_read_time_out 15000',
    'tcp_connect_time_out 8000',
    'quiet_mode',
    '[ProxyList]',
    `socks5 127.0.0.1 ${SOCKS_PORT}`,
  ].join('\n');
}

export class NativeFlash extends EventEmitter {
  constructor({ sites = null, trust = null, dataDir = null } = {}) {
    super();
    this.sites = sites; // NativeSites, or null when nothing is kept
    this.trust = trust; // NativeTrust, or null when unguarded (unit tests)
    this.dataDir = dataDir;
    this.session = null;
    this.queue = Promise.resolve();
    this.wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
  }

  isTrusted(url) {
    return !this.trust || Boolean(this.trust.match(url));
  }

  // Looks for user-provided libflashplayer.so in /data/flash/ first, then /opt/legacy/flash/.
  flashPluginDir() {
    const candidates = [
      this.dataDir && path.join(this.dataDir, 'flash'),
      path.join(LEGACY_DIR, 'flash'),
    ].filter(Boolean);
    return candidates.find((dir) => fs.existsSync(path.join(dir, 'libflashplayer.so'))) ?? null;
  }

  get available() {
    return fs.existsSync(path.join(LEGACY_DIR, 'firefox', 'firefox'))
      && Boolean(this.flashPluginDir());
  }

  state() {
    const s = this.session;
    const sites = this.sites?.list() ?? [];
    const trusted = this.trust?.list() ?? [];
    if (!s) return { running: false, sites, trusted };
    // site: the listed site this page's data is kept for; candidate: what "remember" would add.
    const site = this.sites?.match(s.url) ?? null;
    let candidate = null;
    try {
      candidate = siteOf(new URL(s.url).hostname);
    } catch {
      // keep null
    }
    return { running: true, url: s.url, width: s.width, height: s.height, password: s.password, sites, trusted, site, candidate };
  }

  // start() and stop() run one at a time. Two opens at once (two devices, or an auto-open
  // racing a menu open) used to interleave: the second one tore down the first mid-startup,
  // whose leftover steps then ran against a deleted profile and a half-killed display,
  // leaving no session at all or a stray profile directory.
  serial(fn) {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }

  // reuse: an open for the page that is already running (or starting) keeps that session
  // instead of restarting it, so a second device's auto-open cannot reset a load in progress.
  start(url, options = {}) {
    return this.serial(() => this.#start(url, options));
  }

  stop() {
    return this.serial(() => this.#stop());
  }

  // Deletes every remembered site's data; the running session will not save its own back.
  forget() {
    this.sites?.clear();
    if (this.session) this.session.forgotten = true;
  }

  async #start(url, { width = 1280, height = 800, reuse = false } = {}) {
    if (!this.available) throw new Error('這台伺服器沒有安裝原生 Flash');
    if (!/^https?:\/\//i.test(url)) throw new Error('只支援 http 與 https 網址');
    if (!this.isTrusted(url)) {
      let host = url;
      try {
        host = new URL(url).hostname;
      } catch {
        // fallback to url
      }
      throw new Error(`這個網站不在原生 Flash 信任清單中（${host}）`);
    }
    if (reuse && this.session?.url === url) return this.state();
    await this.#stop();
    width = Math.max(800, Math.min(1920, Math.round(width)));
    height = Math.max(600, Math.min(1200, Math.round(height)));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alight-native-'));
    const profile = path.join(dir, 'profile');
    fs.mkdirSync(profile);
    const site = this.sites?.match(url) ?? null;
    if (site) {
      try {
        this.sites.restore(site, dir);
      } catch (err) {
        console.error('native restore', site, err.message);
      }
    }
    // Written after the restore, so saved data can never bring its own prefs.
    fs.writeFileSync(path.join(profile, 'user.js'), userJs(dir));
    allowFlash(profile, url);
    fs.writeFileSync(path.join(dir, 'proxychains.conf'), proxychainsConf());
    const password = crypto.randomBytes(6).toString('hex');
    const session = { url, width, height, password, dir, procs: [] };
    this.session = session;

    const run = (name, cmd, args, env = {}) => {
      const p = spawn(cmd, args, { env: { ...process.env, DISPLAY, HOME: dir, LANG: process.env.LANG || 'zh_TW.UTF-8', LC_ALL: process.env.LC_ALL || 'zh_TW.UTF-8', ...env }, stdio: ['ignore', 'ignore', 'pipe'] });
      p.stderr.on('data', (d) => process.env.ALIGHT_DEBUG && console.log(`[${name}]`, String(d).trim()));
      p.on('error', (err) => console.error(`native ${name}:`, err.message));
      p.on('exit', (code) => {
        if (this.session !== session) return;
        console.log(`native ${name} exited (${code}); ending session`);
        this.stop();
      });
      session.procs.push(p);
      return p;
    };

    run('xvfb', 'Xvfb', [DISPLAY, '-screen', '0', `${width}x${height}x24`, '-nolisten', 'tcp', '-ac']);
    await waitFor(() => fs.existsSync(`/tmp/.X11-unix/X${DISPLAY.slice(1)}`), 5000);
    run('x11vnc', 'x11vnc', [
      '-display', DISPLAY, '-rfbport', String(VNC_PORT), '-localhost', '-passwd', password,
      '-forever', '-shared', '-noxdamage', '-nowf', '-wait', '10', '-defer', '10', '-cursor', 'arrow', '-quiet',
    ]);
    run('firefox', 'proxychains4', [
      '-f', path.join(dir, 'proxychains.conf'),
      path.join(LEGACY_DIR, 'firefox', 'firefox'),
      '--no-remote', '--profile', profile, '--kiosk', '--width', String(width), '--height', String(height), url,
    ], {
      MOZ_PLUGIN_PATH: this.flashPluginDir() ?? path.join(LEGACY_DIR, 'flash'),
      MOZ_DISABLE_CONTENT_SANDBOX: '1',
      MOZ_CRASHREPORTER_DISABLE: '1',
    });
    await waitFor(() => portOpen(VNC_PORT), 8000);
    waitFor(async () => {
      const env = { ...process.env, DISPLAY };
      const win = await execOut('xdotool', ['search', '--onlyvisible', '--class', 'firefox'], env)
        .then((o) => o.toString().trim().split('\n')[0])
        .catch(() => '');
      if (!win) return false;
      await execOut('xdotool', ['windowfocus', win], env).catch(() => {});
      return true;
    }, 10000).catch(() => {});
    session.dialogChecks = 0;
    const scheduleDialogCheck = () => {
      if (this.session !== session) return;
      const delay = session.dialogChecks < 15 ? 2000 : 15000;
      session.dialogTimer = setTimeout(async () => {
        session.dialogChecks++;
        await this.answerStorageDialog(session);
        scheduleDialogCheck();
      }, delay);
    };
    scheduleDialogCheck();
    this.emit('state', this.state());
    return this.state();
  }

  async #stop() {
    const s = this.session;
    if (!s) return;
    this.session = null;
    clearTimeout(s.dialogTimer);
    for (const p of s.procs.reverse()) {
      if (p.exitCode === null) p.kill('SIGTERM');
    }
    // Kept data needs Firefox to write cookies and the cache out first: give it longer.
    const site = this.sites?.match(s.url) ?? null;
    await waitFor(() => s.procs.every((p) => p.exitCode !== null || p.signalCode !== null), site ? 5000 : 500).catch(() => {});
    for (const p of s.procs) {
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    }
    if (site && !s.forgotten) {
      try {
        this.sites.save(site, s.dir);
      } catch (err) {
        console.error('native save', site, err.message);
      }
    }
    fs.rmSync(s.dir, { recursive: true, force: true });
    this.emit('state', this.state());
  }

  async answerStorageDialog(session) {
    if (this.session !== session || session.dialogBusy) return;
    session.dialogBusy = true;
    try {
      const env = { ...process.env, DISPLAY };
      const xwd = await execOut('xwd', ['-root', '-silent'], env);
      const at = findStorageDialog(xwd);
      if (at) await execOut('xdotool', ['mousemove', String(at.x + DIALOG.allow[0]), String(at.y + DIALOG.allow[1]), 'click', '1'], env);
    } catch {
      // xwd or xdotool missing, or the display is going away
    } finally {
      session.dialogBusy = false;
    }
  }

  matches(pathname) {
    return pathname === '/vnc';
  }

  // noVNC's WebSocket <-> x11vnc's TCP port. Session cookie required.
  handleUpgrade(req, socket, head, authed) {
    if (!authed || !this.session) {
      socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const tcp = net.connect({ host: '127.0.0.1', port: VNC_PORT });
      const pending = [];
      let open = false;
      tcp.on('connect', () => {
        open = true;
        for (const c of pending) tcp.write(c);
        pending.length = 0;
      });
      tcp.on('data', (d) => ws.readyState === ws.OPEN && ws.send(d, { binary: true }));
      tcp.on('error', () => ws.close(1011));
      tcp.on('close', () => ws.readyState === ws.OPEN && ws.close(1000));
      ws.on('message', (d) => {
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
        if (open) tcp.write(buf);
        else pending.push(buf);
      });
      ws.on('close', () => tcp.destroy());
    });
  }

  #ensureTyper() {
    const s = this.session;
    if (!s) return null;
    if (s.typer && s.typer.exitCode === null) return s.typer;
    const env = { ...process.env, DISPLAY, LANG: process.env.LANG || 'zh_TW.UTF-8', LC_ALL: process.env.LC_ALL || 'zh_TW.UTF-8' };
    const binPath = '/usr/local/bin/native-typer';
    const pyPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'native-typer.py');
    const p = fs.existsSync(binPath)
      ? spawn(binPath, [], { env, stdio: ['pipe', 'pipe', 'inherit'] })
      : spawn('python3', [pyPath], { env, stdio: ['pipe', 'pipe', 'inherit'] });
    p.on('error', (err) => console.error('native-typer spawn error:', err.message));
    p.on('exit', () => { if (s.typer === p) s.typer = null; });
    s.typer = p;
    s.procs.push(p);
    return p;
  }

  // Types text directly into the X display using a persistent ring-buffer keycode injector,
  // preventing x11vnc keycode exhaustion and eliminating XChangeKeyboardMapping race conditions.
  async typeText(text) {
    const s = this.session;
    if (!s || !this.available || !text) return;
    s.typingChain = (s.typingChain ?? Promise.resolve()).then(async () => {
      const p = this.#ensureTyper();
      if (!p || p.exitCode !== null) return;
      await new Promise((resolve) => {
        let done = false;
        const cleanup = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          p.stdout.off('data', onData);
          p.off('exit', cleanup);
          p.off('error', cleanup);
          resolve();
        };
        const timer = setTimeout(cleanup, 5000);
        const onData = (data) => {
          if (data.toString().includes('OK')) cleanup();
        };
        p.stdout.on('data', onData);
        p.once('exit', cleanup);
        p.once('error', cleanup);
        const safeText = String(text).slice(0, 10000).replace(/[\r\n]/g, ' ');
        p.stdin.write(`TEXT ${safeText}\n`);
      });
    }).catch(() => {});
    return s.typingChain;
  }

  // Sends a key press directly via native-typer, serialized through typingChain so BackSpace / Return
  // arrive in strictly correct sequence with typed text.
  async sendKey(key) {
    const s = this.session;
    const safeKey = String(key ?? '');
    if (!s || !this.available || !/^[A-Za-z0-9_]{1,32}$/.test(safeKey)) return;
    s.typingChain = (s.typingChain ?? Promise.resolve()).then(async () => {
      const p = this.#ensureTyper();
      if (!p || p.exitCode !== null) return;
      await new Promise((resolve) => {
        let done = false;
        const cleanup = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          p.stdout.off('data', onData);
          p.off('exit', cleanup);
          p.off('error', cleanup);
          resolve();
        };
        const timer = setTimeout(cleanup, 5000);
        const onData = (data) => {
          if (data.toString().includes('OK')) cleanup();
        };
        p.stdout.on('data', onData);
        p.once('exit', cleanup);
        p.once('error', cleanup);
        p.stdin.write(`KEY ${safeKey}\n`);
      });
    }).catch(() => {});
    return s.typingChain;
  }
}

function execOut(cmd, args, env) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { env, timeout: 5000, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
  });
}

function portOpen(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.on('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

async function waitFor(check, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('原生 Flash 啟動逾時');
}
