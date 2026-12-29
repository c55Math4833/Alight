// Lightweight client-side i18n for Alight (zh-TW, zh-CN, en).
// Persists preference in localStorage ('alight.lang') so login.html and index.html stay in sync.

const STORAGE_KEY = 'alight.lang';
const HTML_LANG = { 'zh-TW': 'zh-Hant', 'zh-CN': 'zh-Hans', en: 'en' };

export const MESSAGES = {
  'zh-TW': {
    'login.title': 'Alight 登入',
    'login.password': '密碼',
    'login.submit': '登入',
    'login.err.rate': '嘗試次數過多，請 {min} 分鐘後再試',
    'login.err.invalid': '密碼錯誤',
    'login.err.network': '無法連線到伺服器',

    'nav.back': '上一頁',
    'nav.forward': '下一頁',
    'nav.reload': '重新整理',
    'nav.stop': '停止',
    'nav.address.placeholder': '輸入網址或搜尋',
    'nav.mode.aria': '觀看模式',
    'nav.mode.mirror': '鏡像',
    'nav.mode.stream': '串流',
    'nav.bookmark.add': '加入書籤',
    'nav.bookmark.remove': '移除書籤',
    'nav.fullscreen': '全螢幕',
    'nav.fullscreen.exit': '離開全螢幕',
    'nav.menu': '選單',
    'nav.tabs.aria': '分頁',
    'nav.tab.new': '新分頁',
    'nav.tab.close': '關閉分頁',
    'placeholder.start': '在上方輸入網址開始瀏覽',

    'float.kbd': '鍵盤',
    'float.trackpad.on': '觸控板模式（點一下切換成直接觸控）',
    'float.trackpad.off': '直接觸控（點一下切換成觸控板）',

    'kbd.placeholder': '輸入文字，按送出傳到網頁…',
    'kbd.aria': '輸入到網頁',
    'kbd.send': '送出',

    'conn.connecting': '連線中…',
    'conn.open': '已連線',
    'conn.open.ms': '已連線 · {ms} ms',
    'conn.closed': '連線中斷，重試中…',

    'menu.native.open': '用原生 Flash 開啟',
    'menu.native.return': '回到原生 Flash',
    'menu.bookmarks': '書籤',
    'menu.downloads': '下載',
    'menu.lang': '語言',
    'menu.lang.auto': '自動（跟隨瀏覽器）',
    'menu.desktopSite': '要求桌面版網站',
    'menu.httpsOnly': '僅限 HTTPS（所有裝置共用，http 一律改走 https，連不上就不開）',
    'menu.datasaver.legend': '省流量（鏡像模式）',
    'menu.datasaver': '壓縮圖片，大圖點一下才載入',
    'menu.blockImages': '不論大小，全部圖片都先屏蔽，點一下才載入',
    'menu.allowlist': '一律載入圖片的網站（一行一個網域）',
    'menu.flash.legend': 'Flash（所有裝置共用）',
    'menu.flash.off': '不使用 Flash',
    'menu.flash.ruffle': 'Ruffle（鏡像模式在這台裝置執行、有聲音；串流模式在伺服器執行）',
    'menu.flash.native': '原生 Flash（伺服器上的 Flash Player，有 Flash 的頁面自動開啟，無聲音）',
    'menu.socketAuto': '自動允許 Flash 的所有連線（仍禁止連到區網、Tailscale 與寄信埠號）',
    'menu.nativeTrusted': '原生 Flash 信任的網站（只有清單內的網站能開啟原生 Flash，一行一個網域）',
    'menu.nativeSites': '原生 Flash 記住登入、快取與存檔的網站（一行一個網域，移除即刪除資料）',
    'menu.nativeForget': '清除這些網站的資料',
    'menu.nativeForget.confirm': '刪除原生 Flash 為這些網站保留的登入、快取與存檔？',
    'menu.kbd.legend': '鍵盤模式（串流 / 原生 Flash）',
    'menu.kbd.auto': '自動（電腦用實體鍵盤、手機用輸入列）',
    'menu.kbd.desktop': '電腦版（直接傳送按鍵，不顯示鍵盤圖示）',
    'menu.kbd.mobile': '行動版（顯示輸入列，支援手機中文輸入法）',
    'menu.nativeVnc.legend': '原生 Flash 畫面壓縮',
    'menu.nativeVnc.quality': '畫質',
    'menu.nativeVnc.compression': '壓縮程度',
    'menu.trackpad.legend': '觸控板',
    'menu.trackpad.speed': '速度',
    'menu.trackpad.accel': '加速度',
    'menu.logout': '登出',
    'common.close': '關閉',
    'common.cancel': '取消',

    'bookmarks.title': '書籤',
    'bookmarks.empty': '還沒有書籤，按網址列旁的 ☆ 加入目前的網頁。',
    'bookmarks.rename': '改名',
    'bookmarks.rename.prompt': '書籤名稱',
    'bookmarks.delete': '刪除',

    'downloads.title': '下載',
    'downloads.empty': '沒有下載的檔案。檔案保留 7 天。',
    'downloads.progress': '下載中…',
    'downloads.failed': '失敗：{err}',
    'downloads.save': '存到這台裝置',
    'downloads.status.progress': '下載中：{name}',
    'downloads.status.done': '下載完成：{name}',
    'downloads.status.failed': '下載失敗：{name}（{err}）',

    'upload.title': '網頁要求選擇檔案',
    'upload.pick': '選擇檔案',
    'upload.hint.multi': '可以選多個檔案，每個最多 100 MB',
    'upload.hint.single': '每個檔案最多 100 MB',
    'upload.err.tooLarge': '「{name}」超過 100 MB 上限',
    'upload.progress': '上傳中 {i}/{total}：{name}',
    'upload.err.failed': '上傳失敗：{err}',

    'native.title': '原生 Flash',
    'native.remember': '記住此站',
    'native.remembered': '已記住',
    'native.remember.tip': '下次開啟時保留這個網站的登入、快取與 Flash 存檔',
    'native.remembered.tip': '已記住 {site}：登入、快取與 Flash 存檔會保留（再按一次取消並刪除）',
    'native.pad': '觸控板',
    'native.touch': '直接觸控',
    'native.stop': '結束',
    'native.close': '回到瀏覽器',
    'native.input.placeholder': '輸入文字，按送出傳到 Flash…',
    'native.input.aria': '輸入到原生 Flash',
    'native.bs': '退格',
    'native.starting': '原生 Flash 啟動中…',
    'native.ended': '原生 Flash 已結束',
    'native.connected': '原生 Flash：{url}',
    'native.err.noPage': '沒有可開啟的頁面',
    'native.err.badUrl': '網址格式不正確',
    'native.err.load': '無法載入 VNC 顯示模組，請重新整理頁面（若仍失敗請按 Ctrl+Shift+R 清除快取）',
    'native.reload': '重新整理頁面',
    'native.confirm.replace': '原生 Flash 已在執行，要改開這個頁面嗎？（目前的會結束）',
    'native.confirm.trustManual': '「{host}」不在原生 Flash 信任清單中。\n原生 Flash 僅應對信任的網站開啟，要將「{host}」加入信任清單並開啟嗎？',
    'native.blocked': '已攔截未信任的原生 Flash 網站：{host}',
    'native.confirm.trustAuto': '偵測到 Flash，但「{host}」不在原生 Flash 信任清單中。\n要將「{target}」加入信任清單並用原生 Flash 開啟嗎？',

    'flash.ruffle.err': 'Ruffle 載入失敗',
    'flash.socket.confirm': 'Flash 想連線到 {host}:{port}（TCP）。\n允許後所有裝置與分頁都能連這個位址，要允許嗎？',

    'mirror.img.remove': '移除這張圖片',
    'mirror.video.hint': '這段影片在鏡像模式只顯示截圖，切到「串流」可看動態畫面',
    'mirror.img.orig': '已載入原圖',
    'mirror.editable.hint': '這個編輯區在鏡像模式無法輸入，請切到「串流」',
  },

  'zh-CN': {
    'login.title': 'Alight 登录',
    'login.password': '密码',
    'login.submit': '登录',
    'login.err.rate': '尝试次数过多，请 {min} 分钟后再试',
    'login.err.invalid': '密码错误',
    'login.err.network': '无法连接到服务器',

    'nav.back': '后退',
    'nav.forward': '前进',
    'nav.reload': '刷新',
    'nav.stop': '停止',
    'nav.address.placeholder': '输入网址或搜索',
    'nav.mode.aria': '浏览模式',
    'nav.mode.mirror': '镜像',
    'nav.mode.stream': '串流',
    'nav.bookmark.add': '加入书签',
    'nav.bookmark.remove': '移除书签',
    'nav.fullscreen': '全屏',
    'nav.fullscreen.exit': '退出全屏',
    'nav.menu': '菜单',
    'nav.tabs.aria': '标签页',
    'nav.tab.new': '新标签页',
    'nav.tab.close': '关闭标签页',
    'placeholder.start': '在上方输入网址开始浏览',

    'float.kbd': '键盘',
    'float.trackpad.on': '触控板模式（点一下切换为直接触控）',
    'float.trackpad.off': '直接触控（点一下切换为触控板）',

    'kbd.placeholder': '输入文字，按发送传到网页…',
    'kbd.aria': '输入到网页',
    'kbd.send': '发送',

    'conn.connecting': '连接中…',
    'conn.open': '已连接',
    'conn.open.ms': '已连接 · {ms} ms',
    'conn.closed': '连接中断，重试中…',

    'menu.native.open': '用原生 Flash 打开',
    'menu.native.return': '回到原生 Flash',
    'menu.bookmarks': '书签',
    'menu.downloads': '下载',
    'menu.lang': '语言',
    'menu.lang.auto': '自动（跟随浏览器）',
    'menu.desktopSite': '请求桌面版网站',
    'menu.httpsOnly': '仅限 HTTPS（所有设备共用，http 一律改走 https，连不上就不开）',
    'menu.datasaver.legend': '省流量（镜像模式）',
    'menu.datasaver': '压缩图片，大图点一下才加载',
    'menu.blockImages': '不论大小，全部图片都先屏蔽，点一下才加载',
    'menu.allowlist': '一律加载图片的网站（一行一个域名）',
    'menu.flash.legend': 'Flash（所有设备共用）',
    'menu.flash.off': '不使用 Flash',
    'menu.flash.ruffle': 'Ruffle（镜像模式在本设备运行、有声音；串流模式在服务器运行）',
    'menu.flash.native': '原生 Flash（服务器上的 Flash Player，有 Flash 的页面自动打开，无声音）',
    'menu.socketAuto': '自动允许 Flash 的所有连接（仍禁止连到局域网、Tailscale 与发信端口）',
    'menu.nativeTrusted': '原生 Flash 信任的网站（只有列表内的网站能打开原生 Flash，一行一个域名）',
    'menu.nativeSites': '原生 Flash 记住登录、缓存与存档的网站（一行一个域名，移除即删除数据）',
    'menu.nativeForget': '清除这些网站的数据',
    'menu.nativeForget.confirm': '删除原生 Flash 为这些网站保留的登录、缓存与存档？',
    'menu.kbd.legend': '键盘模式（串流 / 原生 Flash）',
    'menu.kbd.auto': '自动（电脑用实体键盘、手机用输入栏）',
    'menu.kbd.desktop': '桌面版（直接发送按键，不显示键盘图标）',
    'menu.kbd.mobile': '移动版（显示输入栏，支持手机中文输入法）',
    'menu.nativeVnc.legend': '原生 Flash 画面压缩',
    'menu.nativeVnc.quality': '画质',
    'menu.nativeVnc.compression': '压缩程度',
    'menu.trackpad.legend': '触控板',
    'menu.trackpad.speed': '速度',
    'menu.trackpad.accel': '加速度',
    'menu.logout': '退出登录',
    'common.close': '关闭',
    'common.cancel': '取消',

    'bookmarks.title': '书签',
    'bookmarks.empty': '还没有书签，按地址栏旁的 ☆ 加入当前网页。',
    'bookmarks.rename': '重命名',
    'bookmarks.rename.prompt': '书签名称',
    'bookmarks.delete': '删除',

    'downloads.title': '下载',
    'downloads.empty': '没有下载的文件。文件保留 7 天。',
    'downloads.progress': '下载中…',
    'downloads.failed': '失败：{err}',
    'downloads.save': '保存到本设备',
    'downloads.status.progress': '下载中：{name}',
    'downloads.status.done': '下载完成：{name}',
    'downloads.status.failed': '下载失败：{name}（{err}）',

    'upload.title': '网页请求选择文件',
    'upload.pick': '选择文件',
    'upload.hint.multi': '可以选择多个文件，每个最多 100 MB',
    'upload.hint.single': '每个文件最多 100 MB',
    'upload.err.tooLarge': '「{name}」超过 100 MB 上限',
    'upload.progress': '上传中 {i}/{total}：{name}',
    'upload.err.failed': '上传失败：{err}',

    'native.title': '原生 Flash',
    'native.remember': '记住此站',
    'native.remembered': '已记住',
    'native.remember.tip': '下次打开时保留这个网站的登录、缓存与 Flash 存档',
    'native.remembered.tip': '已记住 {site}：登录、缓存与 Flash 存档会保留（再按一次取消并删除）',
    'native.pad': '触控板',
    'native.touch': '直接触控',
    'native.stop': '结束',
    'native.close': '回到浏览器',
    'native.input.placeholder': '输入文字，按发送传到 Flash…',
    'native.input.aria': '输入到原生 Flash',
    'native.bs': '退格',
    'native.starting': '原生 Flash 启动中…',
    'native.ended': '原生 Flash 已结束',
    'native.connected': '原生 Flash：{url}',
    'native.err.noPage': '没有可打开的页面',
    'native.err.badUrl': '网址格式不正确',
    'native.err.load': '无法加载 VNC 显示模块，请刷新页面（若仍失败请按 Ctrl+Shift+R 清除缓存）',
    'native.reload': '刷新页面',
    'native.confirm.replace': '原生 Flash 已在运行，要改开这个页面吗？（当前的会结束）',
    'native.confirm.trustManual': '「{host}」不在原生 Flash 信任列表中。\n原生 Flash 仅应对信任的网站开启，要将「{host}」加入信任列表并打开吗？',
    'native.blocked': '已拦截未信任的原生 Flash 网站：{host}',
    'native.confirm.trustAuto': '检测到 Flash，但「{host}」不在原生 Flash 信任列表中。\n要将「{target}」加入信任列表并用原生 Flash 打开吗？',

    'flash.ruffle.err': 'Ruffle 加载失败',
    'flash.socket.confirm': 'Flash 想连接到 {host}:{port}（TCP）。\n允许后所有设备与标签页都能连这个地址，要允许吗？',

    'mirror.img.remove': '移除这张图片',
    'mirror.video.hint': '这段视频在镜像模式只显示截图，切到「串流」可看动态画面',
    'mirror.img.orig': '已加载原图',
    'mirror.editable.hint': '这个编辑区在镜像模式无法输入，请切到「串流」',
  },

  en: {
    'login.title': 'Sign in - Alight',
    'login.password': 'Password',
    'login.submit': 'Sign in',
    'login.err.rate': 'Too many attempts. Try again in {min} min.',
    'login.err.invalid': 'Incorrect password',
    'login.err.network': 'Cannot reach server',

    'nav.back': 'Back',
    'nav.forward': 'Forward',
    'nav.reload': 'Reload',
    'nav.stop': 'Stop',
    'nav.address.placeholder': 'Enter URL or search',
    'nav.mode.aria': 'View mode',
    'nav.mode.mirror': 'Mirror',
    'nav.mode.stream': 'Stream',
    'nav.bookmark.add': 'Add bookmark',
    'nav.bookmark.remove': 'Remove bookmark',
    'nav.fullscreen': 'Full screen',
    'nav.fullscreen.exit': 'Exit full screen',
    'nav.menu': 'Menu',
    'nav.tabs.aria': 'Tabs',
    'nav.tab.new': 'New tab',
    'nav.tab.close': 'Close tab',
    'placeholder.start': 'Enter a URL above to start browsing',

    'float.kbd': 'Keyboard',
    'float.trackpad.on': 'Trackpad mode (tap to switch to direct touch)',
    'float.trackpad.off': 'Direct touch (tap to switch to trackpad)',

    'kbd.placeholder': 'Type text, tap Send to submit…',
    'kbd.aria': 'Type to page',
    'kbd.send': 'Send',

    'conn.connecting': 'Connecting…',
    'conn.open': 'Connected',
    'conn.open.ms': 'Connected · {ms} ms',
    'conn.closed': 'Disconnected, retrying…',

    'menu.native.open': 'Open in Native Flash',
    'menu.native.return': 'Return to Native Flash',
    'menu.bookmarks': 'Bookmarks',
    'menu.downloads': 'Downloads',
    'menu.lang': 'Language',
    'menu.lang.auto': 'Auto (Browser)',
    'menu.desktopSite': 'Request desktop site',
    'menu.httpsOnly': 'HTTPS only (shared across devices; upgrade http to https, never fall back)',
    'menu.datasaver.legend': 'Data Saver (Mirror mode)',
    'menu.datasaver': 'Compress images; tap large images to load',
    'menu.blockImages': 'Block all images regardless of size; tap to load',
    'menu.allowlist': 'Always load images on these domains (one per line)',
    'menu.flash.legend': 'Flash (shared across devices)',
    'menu.flash.off': 'Disable Flash',
    'menu.flash.ruffle': 'Ruffle (runs locally in Mirror mode with sound; on server in Stream mode)',
    'menu.flash.native': 'Native Flash (server Flash Player; auto-opens on trusted Flash pages, no sound)',
    'menu.socketAuto': 'Auto-allow all Flash sockets (still blocks LAN, Tailscale & mail ports)',
    'menu.nativeTrusted': 'Trusted Native Flash domains (only listed sites may launch Native Flash, one per line)',
    'menu.nativeSites': 'Remember login, cache & Flash data for these domains (one per line; removing deletes data)',
    'menu.nativeForget': 'Clear saved data for these sites',
    'menu.nativeForget.confirm': 'Delete saved logins, cache, and Flash data for all remembered sites?',
    'menu.kbd.legend': 'Keyboard Mode (Stream / Native Flash)',
    'menu.kbd.auto': 'Auto (Desktop for PC, Compose Bar for mobile)',
    'menu.kbd.desktop': 'Desktop (direct key events, hide keyboard icon)',
    'menu.kbd.mobile': 'Mobile (visible compose bar for mobile IMEs)',
    'menu.nativeVnc.legend': 'Native Flash Compression',
    'menu.nativeVnc.quality': 'Quality',
    'menu.nativeVnc.compression': 'Compression',
    'menu.trackpad.legend': 'Trackpad',
    'menu.trackpad.speed': 'Speed',
    'menu.trackpad.accel': 'Acceleration',
    'menu.logout': 'Sign out',
    'common.close': 'Close',
    'common.cancel': 'Cancel',

    'bookmarks.title': 'Bookmarks',
    'bookmarks.empty': 'No bookmarks yet. Tap ☆ next to the address bar to add this page.',
    'bookmarks.rename': 'Rename',
    'bookmarks.rename.prompt': 'Bookmark title',
    'bookmarks.delete': 'Delete',

    'downloads.title': 'Downloads',
    'downloads.empty': 'No downloaded files. Files are kept for 7 days.',
    'downloads.progress': 'Downloading…',
    'downloads.failed': 'Failed: {err}',
    'downloads.save': 'Save to this device',
    'downloads.status.progress': 'Downloading: {name}',
    'downloads.status.done': 'Download complete: {name}',
    'downloads.status.failed': 'Download failed: {name} ({err})',

    'upload.title': 'Page requested files',
    'upload.pick': 'Choose files',
    'upload.hint.multi': 'Multiple files allowed, up to 100 MB each',
    'upload.hint.single': 'Up to 100 MB per file',
    'upload.err.tooLarge': '"{name}" exceeds the 100 MB limit',
    'upload.progress': 'Uploading {i}/{total}: {name}',
    'upload.err.failed': 'Upload failed: {err}',

    'native.title': 'Native Flash',
    'native.remember': 'Remember',
    'native.remembered': 'Remembered',
    'native.remember.tip': 'Keep logins, cache, and Flash storage for this site next time',
    'native.remembered.tip': 'Remembered {site}: logins, cache, and Flash storage are kept (click again to forget)',
    'native.pad': 'Trackpad',
    'native.touch': 'Direct touch',
    'native.stop': 'Stop',
    'native.close': 'Back to browser',
    'native.input.placeholder': 'Type text, tap Send to Flash…',
    'native.input.aria': 'Type to Native Flash',
    'native.bs': 'Backspace',
    'native.starting': 'Starting Native Flash…',
    'native.ended': 'Native Flash ended',
    'native.connected': 'Native Flash: {url}',
    'native.err.noPage': 'No page to open',
    'native.err.badUrl': 'Invalid URL',
    'native.err.load': 'Failed to load VNC viewer modules. Please reload the page (or press Ctrl+Shift+R to bypass cache).',
    'native.reload': 'Reload page',
    'native.confirm.replace': 'Native Flash is already running. Switch to this page? (The current session will end.)',
    'native.confirm.trustManual': '"{host}" is not in the Native Flash trusted list.\nOnly open Native Flash on trusted sites. Trust "{host}" and open?',
    'native.blocked': 'Blocked untrusted Native Flash site: {host}',
    'native.confirm.trustAuto': 'Flash detected, but "{host}" is not in the Native Flash trusted list.\nTrust "{target}" and open in Native Flash?',

    'flash.ruffle.err': 'Failed to load Ruffle',
    'flash.socket.confirm': 'Flash wants to connect to {host}:{port} (TCP).\nAllowing this applies to all devices and tabs. Allow?',

    'mirror.img.remove': 'Remove this image',
    'mirror.video.hint': 'Mirror mode only shows video snapshots; switch to Stream for playback',
    'mirror.img.orig': 'Loaded original image',
    'mirror.editable.hint': 'This rich editor cannot be typed into in Mirror mode; switch to Stream',
  },
};

export function detectLocale(langs) {
  const list = Array.isArray(langs) ? langs
    : typeof navigator !== 'undefined' ? (navigator.languages?.length ? navigator.languages : [navigator.language]) : [];
  for (const raw of list) {
    const tag = String(raw ?? '').toLowerCase();
    if (!tag) continue;
    if (tag.startsWith('zh')) {
      if (tag.includes('hans') || tag.includes('-cn') || tag.includes('-sg')) return 'zh-CN';
      return 'zh-TW';
    }
    if (tag.startsWith('en')) return 'en';
  }
  return 'en';
}

export function getLangSetting() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === 'auto' || saved in MESSAGES) return saved;
  } catch {
    // private mode / non-browser
  }
  return 'auto';
}

let currentLocale = null;

export function getLocale() {
  if (currentLocale) return currentLocale;
  const pref = getLangSetting();
  currentLocale = pref === 'auto' ? detectLocale() : pref;
  return currentLocale;
}

export function setLangSetting(pref) {
  const valid = pref === 'auto' || pref in MESSAGES ? pref : 'auto';
  try {
    localStorage.setItem(STORAGE_KEY, valid);
  } catch {
    // ignore
  }
  currentLocale = valid === 'auto' ? detectLocale() : valid;
  return currentLocale;
}

export function t(key, vars = null) {
  const locale = getLocale();
  const dict = MESSAGES[locale] ?? MESSAGES.en;
  let str = dict[key] ?? MESSAGES.en[key] ?? MESSAGES['zh-TW'][key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v ?? ''));
    }
  }
  return str;
}

export function applyI18n(root = document) {
  const locale = getLocale();
  if (root === document && document.documentElement) {
    document.documentElement.lang = HTML_LANG[locale] ?? 'en';
  }
  for (const el of root.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.dataset.i18n);
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    el.title = t(el.dataset.i18nTitle);
  }
  for (const el of root.querySelectorAll('[data-i18n-aria]')) {
    el.setAttribute('aria-label', t(el.dataset.i18nAria));
  }
  for (const el of root.querySelectorAll('[data-i18n-both]')) {
    const label = t(el.dataset.i18nBoth);
    el.title = label;
    el.setAttribute('aria-label', label);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    el.placeholder = t(el.dataset.i18nPlaceholder);
  }
}
