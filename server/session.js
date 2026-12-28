// One Session per connected client (WebSocket). A client views one tab at a time, in
// either stream mode (screencast frames) or mirror mode (rrweb DOM events).
//
// Client -> server: JSON messages, see `handlers` below.
// Server -> client: JSON messages, plus binary screencast frames laid out as
//   [uint32 BE header length][header JSON][JPEG bytes]


// Skip frames for clients whose socket is this far behind instead of queueing more.
const MAX_BUFFERED = 2 * 1024 * 1024;
// rrweb's full snapshot is a Meta event (page size) followed by the FullSnapshot, which
// may land in the next batch. Mirror viewers start from the batch with the Meta event.
const SNAPSHOT_START_RE = /\{"type":4,/;
const UNQUEUED = new Set(['ping', 'frame.ack', 'dialog.reply']);
// Tab switching has a queue of its own, so it never waits behind a slow page.
const TAB_OPS = new Set(['tab.new', 'tab.attach', 'tab.close']);
// Meant for the tab viewed when they were sent; dropped if the user has switched since.
const TAB_BOUND = new Set(['nav', 'input', 'mirror']);
const HANDLER_TIMEOUT_MS = 10000;

export class Session {
  constructor(ws, browser, bridge, native, { bookmarks, downloads, uploads } = {}) {
    this.ws = ws;
    this.bookmarks = bookmarks;
    this.downloads = downloads;
    this.uploads = uploads;
    this.browser = browser;
    this.bridge = bridge;
    this.native = native;
    this.tab = null;
    this.viewport = null;
    // Stream until the client says otherwise: a page still running pre-mirror scripts (a PWA
    // kept alive across the deploy) never sends 'mode' and can only draw screencast frames,
    // so defaulting to mirror left it with a blank screen.
    this.mode = 'stream';
    this.awaitingSnapshot = true;
    this.seq = 0;
    this.tabQueue = Promise.resolve();
    // Other handlers queue per tab: a page stuck on a JS dialog holds up only its own tab.
    this.queues = new Map();

    this.onTabs = () => this.send({ type: 'tabs', tabs: browser.list(), active: this.tab?.id ?? null });
    this.onPopup = ({ openerId, id }) => {
      if (openerId === this.tab?.id) this.attach(browser.get(id));
    };
    browser.on('tabs', this.onTabs);
    browser.on('popup', this.onPopup);
    // Socket allowlist for Flash: client-side Ruffle (mirror mode) builds its socketProxy
    // from it.
    this.onSockets = (list) => this.send({ type: 'sockets', list });
    bridge.on('changed', this.onSockets);
    this.onSocketPolicy = (auto) => this.send({ type: 'socket-policy', auto });
    bridge.on('policy', this.onSocketPolicy);
    // Native Flash is one shared session; every client sees its state.
    this.onNative = (state) => this.send({ type: 'native', available: native.available, ...state });
    this.onNativeSocket = ({ host, port }) => this.send({ type: 'socket-request', tab: null, native: true, host, port });
    native.on('state', this.onNative);
    this.onFlashMode = (mode) => this.send({ type: 'flash-mode', mode, native: native.available });
    browser.on('flash-mode', this.onFlashMode);
    this.onHttpsOnly = (on) => this.send({ type: 'https-only', on });
    browser.on('https-only', this.onHttpsOnly);
    native.on('socket-request', this.onNativeSocket);
    // Bookmarks and downloads are shared by every device.
    this.onBookmarks = (list) => this.send({ type: 'bookmarks', list });
    this.onDownloads = (list) => this.send({ type: 'downloads', list });
    bookmarks?.on('changed', this.onBookmarks);
    downloads?.on('changed', this.onDownloads);

    this.tabListeners = {
      frame: (frame) => this.mode === 'stream' && this.sendFrame(frame),
      rr: (batch) => this.sendEvents(batch),
      media: (media) => this.mode === 'mirror' && this.send({ type: 'media', tab: this.tab.id, ...media }),
      placeholder: (url) => this.mode === 'mirror' && this.send({ type: 'placeholder', tab: this.tab.id, url }),
      error: (message) => this.send({ type: 'error', message }),
      dialog: (dialog) => this.send({ type: 'dialog', ...dialog }),
      focus: (focus) => this.send({ type: 'focus', ...focus }),
      // Native Flash mode opened (or found) this tab's page in the native browser.
      'native-show': () => this.send({ type: 'native.show', tab: this.tab.id }),
      // Native Flash mode blocked auto-open for a site not in the trust list.
      'native-untrusted': (info) => this.send({ type: 'native.untrusted', tab: this.tab.id, ...info }),
      // Server-side Ruffle (stream mode) wants a TCP connection the user has not allowed.
      'socket-request': ({ host, port }) => {
        if (!this.bridge.isAllowed(host, port)) this.send({ type: 'socket-request', tab: this.tab.id, host, port });
      },
      // The page opened a file picker: only the device driving the tab is asked.
      filechooser: (offer) => {
        if (!this.tab.owner || this.tab.owner === this) this.send({ type: 'filechooser', ...offer });
      },
      closed: () => {
        this.tab = null;
        this.onTabs();
      },
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      const handler = this.handlers[msg.type];
      if (!handler) return;
      if (process.env.ALIGHT_DEBUG && !['input', 'frame.ack', 'mirror'].includes(msg.type)) {
        console.log('ws <-', JSON.stringify(msg));
      }
      const tab = this.tab;
      const run = () => {
        if (TAB_BOUND.has(msg.type) && this.tab !== tab) return;
        return Promise.resolve(handler.call(this, msg)).catch((err) => {
          console.error(`ws ${msg.type}:`, err.message);
          this.send({ type: 'error', message: err.message.split('\n')[0] });
        });
      };
      const timed = () => Promise.race([run(), new Promise((r) => setTimeout(r, HANDLER_TIMEOUT_MS))]);
      // Handlers run one at a time in arrival order (a value sync must land before the
      // Enter that submits it). Pings and acks skip the queue to stay timely, and dialog
      // replies must: while a JS dialog is open, page.evaluate in a queued handler hangs.
      // The timeout keeps one stuck handler from blocking everything after it.
      if (UNQUEUED.has(msg.type)) run();
      else if (TAB_OPS.has(msg.type)) this.tabQueue = this.tabQueue.then(timed);
      else {
        const key = tab?.id ?? null;
        const next = (this.queues.get(key) ?? Promise.resolve()).then(timed);
        this.queues.set(key, next);
        next.then(() => this.queues.get(key) === next && this.queues.delete(key));
      }
    });
    ws.on('close', () => this.dispose());

    this.send({ type: 'hello', maxTabs: browser.maxTabs });
    this.onSockets(bridge.list());
    this.onNative(native.state());
    this.onFlashMode(browser.flashMode);
    this.onHttpsOnly(browser.httpsOnly);
    this.onSocketPolicy(bridge.auto);
    if (bookmarks) this.onBookmarks(bookmarks.list());
    if (downloads) this.onDownloads(downloads.list());
    this.onTabs();
  }

  send(obj) {
    if (this.ws.readyState === this.ws.OPEN) this.ws.send(JSON.stringify(obj));
  }

  sendFrame(frame) {
    if (this.ws.readyState !== this.ws.OPEN || this.ws.bufferedAmount > MAX_BUFFERED) return;
    const header = Buffer.from(JSON.stringify({ tab: this.tab.id, w: frame.width, h: frame.height, seq: ++this.seq }));
    const len = Buffer.alloc(4);
    len.writeUInt32BE(header.length);
    // JPEG does not deflate; compressing it only burns CPU.
    this.ws.send(Buffer.concat([len, header, frame.jpeg]), { binary: true, compress: false });
  }

  // rrweb batches arrive as JSON text from the page and are passed through unparsed.
  sendEvents(batch) {
    if (this.mode !== 'mirror' || this.ws.readyState !== this.ws.OPEN) return;
    if (this.awaitingSnapshot) {
      // Incremental events are useless before the viewer has a full snapshot to apply them to.
      if (!SNAPSHOT_START_RE.test(batch)) return;
      this.awaitingSnapshot = false;
    }
    this.ws.send(`{"type":"rr","tab":${this.tab.id},"events":${batch}}`);
  }

  attach(tab) {
    if (!tab || tab === this.tab) return;
    this.detach();
    this.tab = tab;
    for (const [event, fn] of Object.entries(this.tabListeners)) tab.on(event, fn);
    // Viewport first, so a mirror snapshot is taken at this client's size.
    this.claim();
    this.view();
    this.onTabs();
  }

  // (Re)registers this client as a viewer of its tab in its current mode.
  view() {
    const tab = this.tab;
    if (!tab) return;
    this.awaitingSnapshot = true;
    tab.addViewer(this, this.mode).catch((err) => console.error('viewer', err.message));
    if (this.mode === 'stream' && tab.lastFrame) this.sendFrame(tab.lastFrame);
  }

  // Several devices may view one tab, but its viewport follows whichever one last
  // attached or interacted, so a passive viewer never resizes the page under you.
  claim() {
    const tab = this.tab;
    if (!tab || tab.owner === this) return;
    tab.owner = this;
    if (this.viewport) tab.setViewport(this.viewport).catch((err) => console.error('viewport', err.message));
  }

  detach() {
    const tab = this.tab;
    if (!tab) return;
    for (const [event, fn] of Object.entries(this.tabListeners)) tab.off(event, fn);
    tab.removeViewer(this);
    if (tab.owner === this) tab.owner = null;
    this.tab = null;
  }

  dispose() {
    this.detach();
    this.browser.off('tabs', this.onTabs);
    this.browser.off('popup', this.onPopup);
    this.bridge.off('changed', this.onSockets);
    this.native.off('state', this.onNative);
    this.browser.off('flash-mode', this.onFlashMode);
    this.browser.off('https-only', this.onHttpsOnly);
    this.bridge.off('policy', this.onSocketPolicy);
    this.native.off('socket-request', this.onNativeSocket);
    this.bookmarks?.off('changed', this.onBookmarks);
    this.downloads?.off('changed', this.onDownloads);
  }

  handlers = {
    ping(msg) {
      this.send({ type: 'pong', t: msg.t });
    },

    async viewport(msg) {
      this.viewport = msg.viewport;
      if (this.tab && (this.tab.owner === this || !this.tab.owner)) {
        this.tab.owner = this;
        await this.tab.setViewport(this.viewport);
      }
    },

    mode(msg) {
      const mode = msg.mode === 'stream' ? 'stream' : 'mirror';
      if (mode === this.mode) return;
      this.mode = mode;
      this.view();
    },

    async 'tab.new'(msg) {
      const tab = await this.browser.newTab(typeof msg.url === 'string' ? msg.url : '', this.viewport);
      this.attach(tab);
    },

    'tab.attach'(msg) {
      const tab = this.browser.get(msg.id);
      if (tab) this.attach(tab);
      else this.onTabs();
    },

    async 'tab.close'(msg) {
      await this.browser.closeTab(msg.id);
    },

    nav(msg) {
      if (msg.action === 'goto' && !/^https?:\/\//i.test(String(msg.url))) {
        throw new Error('只支援 http 與 https 網址');
      }
      this.claim();
      this.tab?.navigate(msg.action, msg.url);
    },

    async input(msg) {
      this.claim();
      await this.tab?.input(msg);
    },

    // Actions on mirrored DOM nodes, addressed by rrweb node id.
    async mirror(msg) {
      if (!this.tab) return;
      if (msg.act === 'resync') {
        this.awaitingSnapshot = true;
        await this.tab.mirror.snapshot();
        return;
      }
      this.claim();
      const ok = await this.tab.mirror.act(msg);
      // The client's copy no longer matches the page; resync it.
      if (!ok && msg.act !== 'scroll' && msg.act !== 'hover') {
        this.awaitingSnapshot = true;
        await this.tab.mirror.snapshot();
      }
    },

    'frame.ack'() {
      this.tab?.ackFrame();
    },

    'dialog.reply'(msg) {
      this.tab?.replyDialog(msg.id, msg);
    },

    // Lets Flash content connect to host:port (for every device and tab from now on).
    async 'socket.allow'(msg) {
      this.bridge.allow(msg.host, msg.port);
      // Server-side Ruffle read its socket list when the page loaded; reload to pick it up.
      // Client-side Ruffle is reconfigured by the client itself.
      if (this.tab?.flash.runtime === 'server' && (await this.tab.flash.hasFlash())) this.tab.navigate('reload');
    },

    // Opens a page (default: this tab's) in the native Flash browser.
    async 'native.open'(msg) {
      const url = typeof msg.url === 'string' && msg.url ? msg.url : this.tab?.page.url();
      if (!url) throw new Error('沒有可開啟的網址');
      await this.native.start(url, { width: msg.width, height: msg.height });
    },

    'socket.auto'(msg) {
      this.bridge.setAuto(msg.auto);
    },

    'https.only'(msg) {
      this.browser.setHttpsOnly(msg.on === true);
    },

    'flash.mode'(msg) {
      this.browser.setFlashMode(msg.mode);
    },

    async 'native.close'() {
      await this.native.stop();
    },

    // Sites whose native Flash data is kept (server-wide). Taking a site off deletes its data.
    'native.sites'(msg) {
      this.native.sites?.set(msg.sites);
    },

    // Sites trusted to run in the native Flash browser (server-wide).
    'native.trusted'(msg) {
      this.native.trust?.set(msg.sites);
    },

    'native.trust.add'(msg) {
      this.native.trust?.add(msg.site);
    },

    // Keeps (or stops keeping) the running page's site.
    'native.remember'(msg) {
      const { running, site, candidate } = this.native.state();
      if (!running) return;
      if (msg.on && !site && candidate) this.native.sites?.add(candidate);
      if (!msg.on && site) this.native.sites?.remove(site);
    },

    // Deletes every remembered site's data, keeping the list.
    'native.forget'() {
      this.native.forget();
    },

    // Types text directly using native-typer.py (X11 XTest), without consuming x11vnc spare keycodes
    'native.type'(msg) {
      if (typeof msg.text === 'string' && msg.text) {
        this.native.typeText(msg.text);
      }
    },
    'native.type-cjk'(msg) {
      if (typeof msg.text === 'string' && msg.text) {
        this.native.typeText(msg.text);
      }
    },
    'native.key'(msg) {
      if (typeof msg.key === 'string' && msg.key) {
        this.native.sendKey(msg.key);
      }
    },

    // Bookmarks: msg.url/title default to this tab's page.
    'bookmark.add'(msg) {
      const url = typeof msg.url === 'string' ? msg.url : this.tab?.page.url();
      this.bookmarks.add(url, typeof msg.title === 'string' ? msg.title : this.tab?.title);
    },

    'bookmark.remove'(msg) {
      this.bookmarks.remove(String(msg.id));
    },

    'bookmark.rename'(msg) {
      this.bookmarks.rename(String(msg.id), msg.title);
    },

    'download.cancel'(msg) {
      this.downloads.cancel(String(msg.id));
    },

    'download.remove'(msg) {
      this.downloads.remove(String(msg.id));
    },

    // Files for a page's picker (ids from /api/upload); none cancels it.
    async 'filechooser.reply'(msg) {
      await this.uploads.reply(String(msg.id), Array.isArray(msg.files) ? msg.files.map(String) : []);
    },

  };
}
