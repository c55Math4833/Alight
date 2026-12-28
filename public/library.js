// Bookmarks, downloads and uploads (M6). Bookmarks and the download list live on the
// server and are shared by every device; this module draws them and sends the changes.
// Uploads: the page's file picker becomes a picker on this device (see server/uploads.js).

const MAX_UPLOAD = 100 * 1024 ** 2;

const $ = (id) => document.getElementById(id);

export function formatSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function button(text, label, onClick) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'icon-btn';
  b.textContent = text;
  b.title = label;
  b.setAttribute('aria-label', label);
  b.addEventListener('click', onClick);
  return b;
}

export class Library {
  // `open(url)`: show url (current tab, or a new one); `activeTab()`: this device's tab id
  // and info; `status(text, isError)`: the status line.
  constructor({ send, open, activeTab, status }) {
    this.send = send;
    this.open = open;
    this.activeTab = activeTab;
    this.status = status;
    this.bookmarks = [];
    this.downloads = null; // null until the first list, so old downloads are not announced
    this.chooser = null;

    $('bookmark').addEventListener('click', () => this.toggleBookmark());
    $('open-bookmarks').addEventListener('click', () => {
      $('menu-dialog').close();
      $('bookmarks-dialog').showModal();
    });
    $('open-downloads').addEventListener('click', () => {
      $('menu-dialog').close();
      $('downloads-dialog').showModal();
    });
    $('upload-input').addEventListener('change', (e) => this.upload([...e.target.files]));
    // Closed without files (Cancel, Esc, back gesture): the page's picker is cancelled too.
    $('upload-dialog').addEventListener('close', () => this.finishChooser([]));
  }

  // --- bookmarks -------------------------------------------------------------

  setBookmarks(list) {
    this.bookmarks = list;
    this.renderBookmarks();
    this.updateStar();
  }

  updateStar() {
    const tab = this.activeTab()?.info;
    const url = tab?.url ?? '';
    const marked = this.bookmarks.some((b) => b.url === url);
    const btn = $('bookmark');
    btn.disabled = !/^https?:/i.test(url);
    btn.textContent = marked ? '★' : '☆';
    btn.classList.toggle('active', marked);
    btn.title = marked ? '移除書籤' : '加入書籤';
    btn.setAttribute('aria-label', btn.title);
  }

  toggleBookmark() {
    const tab = this.activeTab()?.info;
    if (!tab) return;
    const existing = this.bookmarks.find((b) => b.url === tab.url);
    if (existing) this.send({ type: 'bookmark.remove', id: existing.id });
    else this.send({ type: 'bookmark.add', url: tab.url, title: tab.title });
  }

  renderBookmarks() {
    const list = $('bookmark-list');
    list.replaceChildren();
    $('bookmarks-empty').hidden = this.bookmarks.length > 0;
    for (const b of this.bookmarks) {
      const li = document.createElement('li');
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'item-main';
      link.innerHTML = '<span class="item-title"></span><span class="item-sub"></span>';
      link.querySelector('.item-title').textContent = b.title;
      link.querySelector('.item-sub').textContent = b.url;
      link.addEventListener('click', () => {
        $('bookmarks-dialog').close();
        this.open(b.url);
      });
      li.append(
        link,
        button('✎', '改名', () => {
          const title = prompt('書籤名稱', b.title);
          if (title !== null) this.send({ type: 'bookmark.rename', id: b.id, title });
        }),
        button('×', '刪除', () => this.send({ type: 'bookmark.remove', id: b.id })),
      );
      list.append(li);
    }
  }

  // --- downloads -------------------------------------------------------------

  setDownloads(list) {
    const before = this.downloads ? new Map(this.downloads.map((d) => [d.id, d.state])) : null;
    this.downloads = list;
    this.renderDownloads();
    if (!before) return;
    for (const d of list) {
      const was = before.get(d.id);
      if (was === d.state) continue;
      if (!was && d.state === 'progress') this.status(`下載中：${d.name}`);
      if (d.state === 'done') {
        this.status(`下載完成：${d.name}`);
        // The device looking at the tab that started it gets the file right away.
        if (d.tab !== null && d.tab === this.activeTab()?.id) this.fetchDownload(d);
      }
      if (d.state === 'failed') this.status(`下載失敗：${d.name}（${d.error ?? ''}）`, true);
    }
  }

  fetchDownload(d) {
    const a = document.createElement('a');
    a.href = `/api/download/${encodeURIComponent(d.id)}`;
    a.download = d.name;
    document.body.append(a);
    a.click();
    a.remove();
  }

  renderDownloads() {
    const list = $('download-list');
    list.replaceChildren();
    $('downloads-empty').hidden = this.downloads.length > 0;
    for (const d of this.downloads) {
      const li = document.createElement('li');
      const main = document.createElement('div');
      main.className = 'item-main';
      main.innerHTML = '<span class="item-title"></span><span class="item-sub"></span>';
      main.querySelector('.item-title').textContent = d.name;
      main.querySelector('.item-sub').textContent =
        d.state === 'done' ? formatSize(d.size) : d.state === 'progress' ? '下載中…' : `失敗：${d.error ?? ''}`;
      li.append(main);
      if (d.state === 'done') li.append(button('⬇', '存到這台裝置', () => this.fetchDownload(d)));
      li.append(button('×', d.state === 'progress' ? '取消' : '刪除', () => this.send({ type: 'download.remove', id: d.id })));
      list.append(li);
    }
  }

  // --- uploads ---------------------------------------------------------------

  // The page opened a file picker. Browsers only open a picker from a tap, so ask first.
  showChooser(msg) {
    if (this.chooser) this.finishChooser([]);
    this.chooser = msg;
    const input = $('upload-input');
    input.value = '';
    input.multiple = Boolean(msg.multiple);
    $('upload-status').textContent = msg.multiple ? '可以選多個檔案，每個最多 100 MB' : '每個檔案最多 100 MB';
    $('upload-pick').classList.remove('busy');
    $('upload-dialog').showModal();
  }

  async upload(files) {
    if (!this.chooser || !files.length) return;
    const big = files.find((f) => f.size > MAX_UPLOAD);
    if (big) {
      $('upload-status').textContent = `「${big.name}」超過 100 MB 上限`;
      return;
    }
    const chooser = this.chooser;
    $('upload-pick').classList.add('busy');
    const ids = [];
    try {
      for (const [i, file] of files.entries()) {
        $('upload-status').textContent = `上傳中 ${i + 1}/${files.length}：${file.name}`;
        const res = await fetch(`/api/upload?name=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
        ids.push(body.id);
      }
    } catch (err) {
      $('upload-status').textContent = `上傳失敗：${err.message}`;
      $('upload-pick').classList.remove('busy');
      return;
    }
    if (this.chooser !== chooser) return;
    this.finishChooser(ids);
    $('upload-dialog').close();
  }

  finishChooser(files) {
    if (!this.chooser) return;
    this.send({ type: 'filechooser.reply', id: this.chooser.id, files });
    this.chooser = null;
  }
}
