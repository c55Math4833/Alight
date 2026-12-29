import { askSocket, FlashView } from './flash.js';
import { FullScreen } from './fullscreen.js';
import { Library } from './library.js';
import { Keyboard } from './keyboard.js';
import { NativeView } from './native.js';
import { toUrl } from './lib/address.js';
import { parseFrame } from './lib/frame.js';
import { applyI18n, getLangSetting, setLangSetting, t } from './lib/i18n.js';
import { MirrorView } from './mirror.js';
import { StreamView } from './stream.js';

const $ = (id) => document.getElementById(id);
const isTouch = matchMedia('(pointer: coarse)').matches;

// --- settings (per device) -------------------------------------------------

const DEFAULT_SETTINGS = {
  mode: 'mirror',
  inputMode: 'touch',
  keyboardMode: 'auto',
  mirrorTrackpad: false,
  speed: 1.5,
  accel: 1,
  nativeQuality: 6,
  nativeCompression: 6,
  desktopSite: false,
  dataSaver: false,
  blockImages: false,
  imageAllowList: [],
};

function loadSettings() {
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('alight.settings') ?? '{}') };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem('alight.settings', JSON.stringify(settings));
  } catch {
    // Private mode or blocked storage: settings just will not persist.
  }
}

const settings = loadSettings();

// --- state -----------------------------------------------------------------

const state = {
  tabs: [],
  active: null,
  maxTabs: 4,
  editingAddress: false,
  attaching: null,
  // Tab the user picked that the server has not confirmed yet (see selectTab).
  pending: null,
  flashMode: 'ruffle', // server-wide, see the 'flash-mode' message
};

// --- connection ------------------------------------------------------------

let socket;
let retryDelay = 1000;

function send(msg) {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(msg));
}

function setConn(name, text) {
  $('conn').dataset.state = name;
  $('conn').textContent = text;
}

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  socket = new WebSocket(`${proto}//${location.host}/ws`);
  socket.binaryType = 'arraybuffer';
  setConn('connecting', t('conn.connecting'));

  socket.addEventListener('open', () => {
    retryDelay = 1000;
    setConn('open', t('conn.open'));
    send({ type: 'mode', mode: settings.mode });
    sendViewport(true);
  });

  socket.addEventListener('message', (event) => {
    if (event.data instanceof ArrayBuffer) {
      const { header, jpeg } = parseFrame(event.data);
      if (header.tab === state.active) stream.showFrame(header, jpeg);
      else send({ type: 'frame.ack' });
      return;
    }
    const msg = JSON.parse(event.data);
    handlers[msg.type]?.(msg);
  });

  socket.addEventListener('close', async () => {
    setConn('closed', t('conn.closed'));
    const res = await fetch('/api/session').catch(() => null);
    if (res?.status === 401) return location.replace('/login.html');
    setTimeout(connect, retryDelay);
    retryDelay = Math.min(retryDelay * 2, 15000);
  });
}

setInterval(() => send({ type: 'ping', t: performance.now() }), 10000);

const handlers = {
  hello(msg) {
    state.maxTabs = msg.maxTabs;
    state.attaching = null;
    // A new connection is attached to nothing; the first 'tabs' picks the tab again.
    state.pending = null;
    state.active = null;
  },

  pong(msg) {
    setConn('open', t('conn.open.ms', { ms: Math.round(performance.now() - msg.t) }));
  },

  bookmarks(msg) {
    library.setBookmarks(msg.list);
  },

  downloads(msg) {
    library.setDownloads(msg.list);
  },

  filechooser(msg) {
    if (msg.tab === state.active) library.showChooser(msg);
    else send({ type: 'filechooser.reply', id: msg.id, files: [] });
  },

  tabs(msg) {
    state.tabs = msg.tabs;
    const exists = (id) => state.tabs.some((t) => t.id === id);
    let active = msg.active;
    // A pick in flight wins over updates sent before the server handled it (a loading page
    // sends many), unless that tab is gone or the server never answers.
    if (state.pending) {
      if (active === state.pending.id || !exists(state.pending.id) || performance.now() > state.pending.until) state.pending = null;
      else active = state.pending.id;
    }
    setActive(active);
    // Nothing attached (fresh connection, or the viewed tab was closed): prefer the tab this
    // device viewed last, else the newest one.
    if (state.attaching !== null && (msg.active !== null || !exists(state.attaching))) state.attaching = null;
    if (state.active === null && state.tabs.length && state.attaching === null) {
      const last = Number(sessionStorageGet('alight.tab'));
      state.attaching = (state.tabs.find((t) => t.id === last) ?? state.tabs.at(-1)).id;
      // Show it as current before asking: the server sends this tab's last frame as soon as it
      // attaches us, ahead of the next 'tabs' message, and a frame for a tab not yet active is dropped.
      state.pending = { id: state.attaching, until: performance.now() + 5000 };
      setActive(state.attaching);
      send({ type: 'tab.attach', id: state.attaching });
    }
    render();
  },

  error(msg) {
    showStatus(msg.message, true);
  },

  rr(msg) {
    if (msg.tab === state.active && settings.mode === 'mirror') mirror.addEvents(msg.events, msg.tab);
  },

  media(msg) {
    if (msg.tab === state.active && settings.mode === 'mirror') mirror.showMedia(msg);
  },

  placeholder(msg) {
    if (msg.tab === state.active) mirror.addPlaceholder(msg.url);
  },

  sockets(msg) {
    flash.setSockets(msg.list);
  },

  // Server-side Ruffle (stream mode) wants a TCP connection.
  // Also from the native Flash browser (msg.native): its SOCKS proxy refused a game socket.
  'socket-request'(msg) {
    if (state.socketAuto) return;
    if (msg.native ? nativeView.visible : msg.tab === state.active) askSocket(msg.host, msg.port, send);
  },

  // Server-wide: Flash may connect anywhere public without asking.
  'socket-policy'(msg) {
    state.socketAuto = msg.auto;
    flash.autoSockets = msg.auto;
    $('socket-auto').checked = msg.auto;
  },

  // The server-wide "HTTPS only" setting.
  'https-only'(msg) {
    $('set-httpsonly').checked = msg.on;
  },

  // The server-wide Flash setting: 'off' | 'ruffle' | 'native'.
  'flash-mode'(msg) {
    state.flashMode = msg.mode;
    for (const input of document.querySelectorAll('input[name="flash-mode"]')) {
      input.checked = input.value === msg.mode;
      if (input.value === 'native') input.disabled = !msg.native;
    }
    applyMode();
  },

  // Native Flash mode opened the page this device is viewing.
  'native.show'(msg) {
    if (msg.tab === state.active) nativeView.open();
  },

  // Native Flash mode blocked auto-open for an untrusted site.
  'native.untrusted'(msg) {
    if (msg.tab !== state.active) return;
    const target = msg.site || msg.host;
    showStatus(t('native.blocked', { host: msg.host }), true);
    if (target && confirm(t('native.confirm.trustAuto', { host: msg.host, target }))) {
      send({ type: 'native.trust.add', site: target });
      nativeView.open(msg.url);
    }
  },

  native(msg) {
    if (document.activeElement !== $('native-sites')) $('native-sites').value = (msg.sites ?? []).join('\n');
    if (document.activeElement !== $('native-trusted')) $('native-trusted').value = (msg.trusted ?? []).join('\n');
    $('native-open').hidden = !msg.available;
    $('native-vnc-settings').hidden = !msg.available;
    $('native-open').textContent = msg.running ? t('menu.native.return') : t('menu.native.open');
    nativeView.update(msg);
  },

  focus(msg) {
    // Mirror mode has real text fields that bring up the keyboard themselves.
    if (settings.mode === 'mirror') mirror.followFocus(msg.id);
    else if ((isTouch || keyboard.mode === 'mobile') && msg.editable && (!isTouch || settings.inputMode === 'touch')) keyboard.focus();
  },

  dialog(msg) {
    // Native dialogs are fine here: they block only this client's UI, not the remote page.
    let accept = true;
    let text;
    if (msg.kind === 'alert') alert(msg.message);
    else if (msg.kind === 'confirm') accept = confirm(msg.message);
    else if (msg.kind === 'prompt') {
      text = prompt(msg.message, msg.defaultValue);
      accept = text !== null;
    }
    send({ type: 'dialog.reply', id: msg.id, accept, text });
  },
};

function sessionStorageGet(key) {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function sessionStorageSet(key, value) {
  try {
    sessionStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

// --- viewport --------------------------------------------------------------

let viewportTimer;

function sendViewport(now = false) {
  clearTimeout(viewportTimer);
  const go = () => {
    const el = $('viewport');
    send({
      type: 'viewport',
      viewport: {
        width: el.clientWidth,
        height: el.clientHeight,
        dpr: devicePixelRatio,
        mobile: isTouch,
        desktopSite: settings.desktopSite,
      },
    });
  };
  if (now) go();
  else viewportTimer = setTimeout(go, 200);
}

new ResizeObserver(() => sendViewport()).observe($('viewport'));

// --- rendering -------------------------------------------------------------

function currentTab() {
  return state.tabs.find((t) => t.id === state.active);
}

// Switches the view to tab `id` (null: none) on this device.
function setActive(id) {
  if (id === state.active) return;
  state.active = id;
  sessionStorageSet('alight.tab', id ?? '');
  // A view failing to reset must not stop the switch itself (the tab bar, tab.attach).
  for (const fn of [() => stream.clear(), () => stream.resetZoom(), () => mirror.reset()]) {
    try {
      fn();
    } catch (err) {
      console.error('view reset', err);
    }
  }
}

// The user picked a tab: show it as current right away, the server catches up.
function selectTab(id) {
  if (id === state.active && !state.pending) return;
  state.pending = { id, until: performance.now() + 5000 };
  setActive(id);
  render();
  send({ type: 'tab.attach', id });
}

// Tab elements are kept and updated in place, keyed by tab id: a loading page sends
// updates many times a second, and rebuilding the bar swapped the element out between a
// finger going down and coming up, so the tap was lost.
const tabEls = new Map();

function tabEl(id) {
  let el = tabEls.get(id);
  if (el) return el;
  el = document.createElement('div');
  el.className = 'tab';
  el.dataset.id = id;
  el.innerHTML = `<span class="tab-title"></span><button class="tab-close" aria-label="${t('nav.tab.close')}">×</button>`;
  el.addEventListener('click', () => selectTab(id));
  el.querySelector('.tab-close').addEventListener('click', (event) => {
    event.stopPropagation();
    send({ type: 'tab.close', id });
  });
  tabEls.set(id, el);
  return el;
}

function render() {
  const nav = $('tabs');
  const ids = new Set(state.tabs.map((t) => t.id));
  let prev = null;
  for (const [id, el] of tabEls) {
    if (!ids.has(id)) {
      el.remove();
      tabEls.delete(id);
    }
  }
  for (const tab of state.tabs) {
    const el = tabEl(tab.id);
    el.classList.toggle('active', tab.id === state.active);
    el.classList.toggle('loading', !!tab.loading);
    const title = tab.title || hostOf(tab.url) || t('nav.tab.new');
    const span = el.querySelector('.tab-title');
    if (span.textContent !== title) span.textContent = title;
    const closeBtn = el.querySelector('.tab-close');
    if (closeBtn) closeBtn.setAttribute('aria-label', t('nav.tab.close'));
    if (el.title !== tab.url) el.title = tab.url;
    // Only move what is out of place, so a tab being tapped stays in the document.
    const want = prev ? prev.nextElementSibling : nav.firstElementChild;
    if (el !== want) nav.insertBefore(el, want ?? $('new-tab'));
    prev = el;
  }
  $('new-tab').disabled = state.tabs.length >= state.maxTabs;

  const tab = currentTab();
  const blank = !tab || tab.url === 'about:blank';
  $('placeholder').hidden = !blank;
  $('back').disabled = !tab?.canGoBack;
  $('forward').disabled = !tab?.canGoForward;
  $('reload').textContent = tab?.loading ? '✕' : '⟳';
  $('reload').title = tab?.loading ? t('nav.stop') : t('nav.reload');
  $('reload').setAttribute('aria-label', $('reload').title);
  if (!state.editingAddress) $('address').value = blank ? '' : tab.url;
  document.title = tab?.title ? `${tab.title} - Alight` : 'Alight';
  library.updateStar();
}

function hostOf(url) {
  try {
    const u = new URL(url);
    return u.protocol.startsWith('http') ? u.host : '';
  } catch {
    return '';
  }
}

let statusTimer;
function showStatus(text, isError = false) {
  const el = $('status');
  el.textContent = text;
  el.classList.toggle('error', isError);
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => {
    el.textContent = '';
  }, 6000);
}

// --- stream view and keyboard ----------------------------------------------

function resolveKeyboardMode() {
  if (settings.keyboardMode === 'desktop' || settings.keyboardMode === 'mobile') return settings.keyboardMode;
  return isTouch ? 'mobile' : 'desktop';
}

const keyboard = new Keyboard({
  textarea: $('kbd-input'),
  keysBar: $('keys'),
  barWrap: $('kbd-bar'),
  sendBtn: $('kbd-send'),
  mode: resolveKeyboardMode(),
  send,
});

const stream = new StreamView({
  container: $('viewport'),
  send,
  settings,
  onKeyboard: () => toggleKeyboard(),
});
// Desktop keyboard mode: typing goes to the page whenever the page area was clicked last.
stream.onPointerDown = () => {
  if (!isTouch && keyboard.mode === 'desktop') keyboard.focus();
};
stream.applySettings();

const mirror = new MirrorView({
  container: $('viewport'),
  send,
  settings,
  onHint: (text) => showStatus(text),
  onFieldFocus: () => updateKeys(),
  onNoField: () => keyboard.focus(),
});
mirror.applySettings();

const flash = new FlashView({ mirror, send, onHint: (text) => showStatus(text, true), onNative: (url) => openNative(url) });

function toggleKeyboard() {
  // Mirror mode: a replay text field takes the keyboard itself; with none, keys go to
  // whatever has focus on the server page via the hidden textarea, as in stream mode.
  if (settings.mode === 'mirror' && mirror.toggleKeyboard()) return;
  if (keyboard.focused) keyboard.blur();
  else keyboard.focus();
}

// The special key row accompanies the soft keyboard, whether it types into the hidden
// textarea or into a field in the replay.
function updateKeys() {
  const show = keyboard.mode === 'mobile';
  $('keys').hidden = !show || !(keyboard.focused || (settings.mode === 'mirror' && mirror.focusId));
}

$('kbd-input').addEventListener('focus', updateKeys);
$('kbd-input').addEventListener('blur', updateKeys);

// --- toolbar ---------------------------------------------------------------

$('address-form').addEventListener('submit', (event) => {
  event.preventDefault();
  const url = toUrl($('address').value, settings.searchTemplate);
  if (!url) return;
  $('address').blur();
  if (currentTab()) send({ type: 'nav', action: 'goto', url });
  else send({ type: 'tab.new', url });
});

$('address').addEventListener('focus', () => {
  state.editingAddress = true;
  $('address').select();
});
$('address').addEventListener('blur', () => {
  state.editingAddress = false;
  render();
});

$('back').addEventListener('click', () => send({ type: 'nav', action: 'back' }));
$('forward').addEventListener('click', () => send({ type: 'nav', action: 'forward' }));
$('reload').addEventListener('click', () => send({ type: 'nav', action: currentTab()?.loading ? 'stop' : 'reload' }));
$('new-tab').addEventListener('click', () => send({ type: 'tab.new', url: '' }));

// --- view mode ---------------------------------------------------------------

function applyMode() {
  const isMirror = settings.mode === 'mirror';
  for (const [id, m] of [['mode-mirror', 'mirror'], ['mode-stream', 'stream']]) {
    $(id).classList.toggle('active', m === settings.mode);
    $(id).setAttribute('aria-checked', String(m === settings.mode));
  }
  stream.stage.hidden = isMirror;
  mirror.root.hidden = !isMirror;
  // Client-side Ruffle only runs in mirror mode with the Ruffle setting.
  flash.setActive(isMirror && state.flashMode === 'ruffle');
  mirror.layer.hidden = !isMirror || !mirror.trackpad;
  $('kbd-toggle').hidden = keyboard.mode !== 'mobile';
  renderInputToggle();
}

function setMode(mode) {
  if (mode === settings.mode) return;
  settings.mode = mode;
  saveSettings();
  // Update the buttons and views first, so a failure while rebuilding the replay cannot
  // leave the toolbar looking unresponsive.
  applyMode();
  keyboard.blur();
  send({ type: 'mode', mode });
  stream.clear();
  mirror.reset();
  updateKeys();
}

$('mode-mirror').addEventListener('click', () => setMode('mirror'));
$('mode-stream').addEventListener('click', () => setMode('stream'));

// Touch devices: switch between direct touch and trackpad (per view mode).
const inputToggle = $('input-mode');
inputToggle.hidden = !isTouch;
function renderInputToggle() {
  const trackpad = settings.mode === 'mirror' ? settings.mirrorTrackpad : settings.inputMode === 'trackpad';
  inputToggle.textContent = trackpad ? '🖱' : '👆';
  inputToggle.title = trackpad ? t('float.trackpad.on') : t('float.trackpad.off');
  inputToggle.classList.toggle('active', trackpad);
}
// Without this, pressing the button blurs the soft keyboard, the key row collapses and
// the button moves out from under the finger before the click lands.
inputToggle.addEventListener('pointerdown', (e) => e.preventDefault());
inputToggle.addEventListener('click', () => {
  if (settings.mode === 'mirror') settings.mirrorTrackpad = !settings.mirrorTrackpad;
  else settings.inputMode = settings.inputMode === 'trackpad' ? 'touch' : 'trackpad';
  saveSettings();
  stream.applySettings();
  mirror.applySettings();
  applyMode();
});
// pointerdown + preventDefault keeps the click from stealing focus from the textarea.
$('kbd-toggle').addEventListener('pointerdown', (e) => {
  e.preventDefault();
  toggleKeyboard();
});
// Showing the key row shrinks the viewport and moves the float buttons while the finger is
// still down, so the synthesized click would land on the button now under it (the input
// mode toggle). Cancelling touchend suppresses that click.
$('kbd-toggle').addEventListener('touchend', (e) => e.preventDefault());

// --- menu and settings -----------------------------------------------------

$('menu').addEventListener('click', () => {
  $('set-lang').value = getLangSetting();
  $('set-desktop').checked = settings.desktopSite;
  $('set-datasaver').checked = settings.dataSaver;
  $('set-blockimages').checked = settings.blockImages;
  $('set-allowlist').value = settings.imageAllowList.join('\n');
  $('set-speed').value = settings.speed;
  $('set-accel').value = settings.accel;
  $('set-native-quality').value = settings.nativeQuality;
  $('val-native-quality').textContent = settings.nativeQuality;
  $('set-native-compression').value = settings.nativeCompression;
  $('val-native-compression').textContent = settings.nativeCompression;
  for (const input of document.querySelectorAll('input[name="kbd-mode"]')) {
    input.checked = input.value === settings.keyboardMode;
  }
  $('menu-dialog').showModal();
});

function refreshI18n() {
  applyI18n();
  render();
  renderInputToggle();
  library.renderBookmarks();
  if (library.downloads) library.renderDownloads();
  library.updateStar();
  $('native-open').textContent = nativeView.state.running ? t('menu.native.return') : t('menu.native.open');
  nativeView.applyMode();
  nativeView.update(nativeView.state);
}

$('set-lang').addEventListener('change', (e) => {
  setLangSetting(e.target.value);
  refreshI18n();
});

for (const input of document.querySelectorAll('input[name="kbd-mode"]')) {
  input.addEventListener('change', () => {
    if (!input.checked) return;
    settings.keyboardMode = input.value;
    saveSettings();
    const kbdMode = resolveKeyboardMode();
    keyboard.setMode(kbdMode);
    nativeView.setKeyboardMode(kbdMode);
    applyMode();
    updateKeys();
  });
}

$('set-httpsonly').addEventListener('change', (e) => send({ type: 'https.only', on: e.target.checked }));

$('set-desktop').addEventListener('change', (e) => {
  settings.desktopSite = e.target.checked;
  saveSettings();
  sendViewport(true);
});
$('set-speed').addEventListener('input', (e) => {
  settings.speed = Number(e.target.value);
  saveSettings();
  stream.applySettings();
  mirror.applySettings();
});
$('set-accel').addEventListener('input', (e) => {
  settings.accel = Number(e.target.value);
  saveSettings();
  stream.applySettings();
  mirror.applySettings();
});
$('set-native-quality').addEventListener('input', (e) => {
  settings.nativeQuality = Number(e.target.value);
  $('val-native-quality').textContent = settings.nativeQuality;
  saveSettings();
  nativeView.applyQuality();
});
$('set-native-compression').addEventListener('input', (e) => {
  settings.nativeCompression = Number(e.target.value);
  $('val-native-compression').textContent = settings.nativeCompression;
  saveSettings();
  nativeView.applyQuality();
});
$('trackpad-settings').hidden = !isTouch;

// Image rules apply as the page is rewritten, so re-fetch the current page's snapshot.
function resyncMirror() {
  if (settings.mode !== 'mirror') return;
  mirror.reset();
  send({ type: 'mirror', act: 'resync' });
}
$('set-datasaver').addEventListener('change', (e) => {
  settings.dataSaver = e.target.checked;
  saveSettings();
  resyncMirror();
});
$('set-blockimages').addEventListener('change', (e) => {
  settings.blockImages = e.target.checked;
  saveSettings();
  resyncMirror();
});
$('set-allowlist').addEventListener('change', (e) => {
  settings.imageAllowList = e.target.value.split(/[\s,]+/).map((h) => h.trim().toLowerCase()).filter(Boolean);
  saveSettings();
  resyncMirror();
});

for (const input of document.querySelectorAll('input[name="flash-mode"]')) {
  input.addEventListener('change', () => {
    if (input.checked) send({ type: 'flash.mode', mode: input.value });
  });
}

$('socket-auto').addEventListener('change', (e) => send({ type: 'socket.auto', auto: e.target.checked }));
$('native-trusted').addEventListener('change', (e) => {
  send({ type: 'native.trusted', sites: e.target.value.split(/[\s,]+/).filter(Boolean) });
});
$('native-sites').addEventListener('change', (e) => {
  send({ type: 'native.sites', sites: e.target.value.split(/[\s,]+/).filter(Boolean) });
});
$('native-forget').addEventListener('click', () => {
  if (confirm(t('menu.nativeForget.confirm'))) send({ type: 'native.forget' });
});

const library = new Library({
  send,
  open: (url) => (currentTab() ? send({ type: 'nav', action: 'goto', url }) : send({ type: 'tab.new', url })),
  activeTab: () => (state.active === null ? null : { id: state.active, info: currentTab() }),
  status: (text, isError) => showStatus(text, isError),
});

const fullScreen = new FullScreen(document.documentElement, {
  onChange: (on) => {
    $('fullscreen-exit').hidden = !on;
    $('fullscreen').title = on ? t('nav.fullscreen.exit') : t('nav.fullscreen');
    $('fullscreen').setAttribute('aria-label', $('fullscreen').title);
  },
});
$('fullscreen').addEventListener('click', () => fullScreen.toggle());
$('fullscreen-exit').addEventListener('click', () => fullScreen.set(false));

const nativeView = new NativeView({
  el: $('native'),
  send,
  settings,
  keyboardMode: resolveKeyboardMode(),
  onStatus: (text) => showStatus(text),
});
window.addEventListener('resize', () => nativeView.placeCursor());

// In fullscreen mode (and on iOS Safari), the soft keyboard overlays the bottom of the
// layout viewport instead of shrinking it. Track visualViewport so mobile compose bars
// always sit directly above the keyboard without double-offsetting when resizes-content works.
function syncVisualViewport() {
  const vv = window.visualViewport;
  if (!vv) return;
  const layoutH = Math.max(window.innerHeight, document.documentElement.clientHeight);
  const occluded = Math.max(0, Math.round(layoutH - vv.height - vv.offsetTop));
  document.documentElement.style.setProperty('--kbd-inset', `${occluded}px`);
  nativeView.relayout();
}
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncVisualViewport);
  window.visualViewport.addEventListener('scroll', syncVisualViewport);
  syncVisualViewport();
}

function nativeHostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^\[|\]$/g, '');
  } catch {
    return '';
  }
}

function isTrustedNativeUrl(url) {
  const host = nativeHostOf(url);
  if (!host) return false;
  return (nativeView.state.trusted ?? []).some((s) => host === s || host.endsWith(`.${s}`));
}

// Starts a native Flash session for the current page, or returns to the running one.
function openNative(url = currentTab()?.url) {
  if (nativeView.state.running && !url) return nativeView.open();
  if (!url) return showStatus(t('native.err.noPage'), true);
  if (nativeView.state.running && nativeView.state.url !== url) {
    if (!confirm(t('native.confirm.replace'))) return nativeView.open();
  }
  if (!isTrustedNativeUrl(url)) {
    const host = nativeHostOf(url);
    if (!host) return showStatus(t('native.err.badUrl'), true);
    if (!confirm(t('native.confirm.trustManual', { host }))) return;
    send({ type: 'native.trust.add', site: host });
  }
  nativeView.open(url);
}

$('native-open').addEventListener('click', () => {
  $('menu-dialog').close();
  if (nativeView.state.running) nativeView.open();
  else openNative();
});

$('logout').addEventListener('click', async () => {
  await fetch('/api/logout', { method: 'POST' });
  location.replace('/login.html');
});

// --- boot ------------------------------------------------------------------

if ('serviceWorker' in navigator) {
  // A PWA can stay alive in the background for days. When a new service worker takes over,
  // reload so the page does not keep running old scripts against the new server.
  const hadController = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    location.reload();
  });
  navigator.serviceWorker.register('/sw.js').then((reg) => {
    // Check for a new build whenever the app comes back to the foreground.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') reg.update().catch(() => {});
    });
  }).catch((err) => console.warn('service worker', err));
}

applyI18n();
applyMode();
render();
connect();
