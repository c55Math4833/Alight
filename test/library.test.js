import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { Bookmarks } from '../server/bookmarks.js';
import { contentDisposition, Downloads, safeName } from '../server/downloads.js';
import { TooLarge, Uploads } from '../server/uploads.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alight-lib-'));

test('bookmarks: add, dedupe, rename, remove, persist, and only http(s)', () => {
  const dir = tmp();
  const b = new Bookmarks({ dataDir: dir });
  const events = [];
  b.on('changed', (items) => events.push(items.length));
  const a = b.add('https://example.com/', '  Example  ');
  assert.equal(a.title, 'Example');
  assert.equal(b.add('https://example.com/', 'again').id, a.id, 'same url returns the existing bookmark');
  const c = b.add('http://example.org/x', '');
  assert.equal(c.title, 'http://example.org/x', 'an empty title falls back to the url');
  assert.deepEqual(b.list().map((x) => x.id), [c.id, a.id], 'newest first');
  assert.equal(events.length, 2, 'the duplicate announced nothing');
  for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', 'ftp://x/', '', undefined, `https://x/${'a'.repeat(5000)}`]) {
    assert.throws(() => b.add(bad, 't'), undefined, String(bad).slice(0, 30));
  }
  b.rename(a.id, 'Renamed');
  assert.equal(b.find('https://example.com/').title, 'Renamed');
  b.rename('nope', 'x'); // unknown ids are ignored
  const again = new Bookmarks({ dataDir: dir });
  assert.deepEqual(again.list(), b.list(), 'a new process reads the same list');
  b.remove(c.id);
  b.remove('nope');
  assert.deepEqual(new Bookmarks({ dataDir: dir }).list().map((x) => x.id), [a.id]);
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temporary file is left behind');
  fs.rmSync(dir, { recursive: true });
});

test('safeName and contentDisposition', () => {
  assert.equal(safeName('../../etc/passwd'), '_.._etc_passwd', 'no path separators survive');
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j.txt'), 'a_b_c_d_e_f_g_h_i_j.txt');
  assert.equal(safeName('  ..hidden.  '), 'hidden');
  assert.equal(safeName(''), 'download');
  assert.equal(safeName(undefined), 'download');
  assert.equal(safeName('x'.repeat(500)).length, 200);
  assert.equal(safeName('報告 2026.pdf'), '報告 2026.pdf');
  const cd = contentDisposition('報告 "a".pdf');
  assert.match(cd, /^attachment; filename="[\x20-\x7e]*"; filename\*=UTF-8''/);
  assert.ok(!cd.split(';')[1].slice(11, -1).includes('"'), 'no stray quote in the ASCII fallback');
  assert.ok(cd.includes(encodeURIComponent('報告')));
});

const fakeDownload = (name, content, { fail } = {}) => ({
  suggestedFilename: () => name,
  url: () => `https://example.com/${name}`,
  saveAs: async (file) => {
    if (fail) throw new Error(fail);
    fs.writeFileSync(file, content);
  },
  failure: async () => null,
  cancel: async () => {},
});

test('downloads: track saves the file and lists it; failures and the size limit are recorded', async () => {
  const dir = tmp();
  const d = new Downloads({ dataDir: dir, maxBytes: 10 });
  const changes = [];
  d.on('changed', (items) => changes.push(items[0]?.state));
  const ok = await d.track(fakeDownload('a.txt', 'hello'), { tabId: 3 });
  assert.equal(ok.state, 'done');
  assert.equal(ok.size, 5);
  assert.equal(ok.tab, 3);
  assert.equal(fs.readFileSync(d.pathOf(ok), 'utf8'), 'hello');
  assert.equal(d.get(ok.id), ok);
  assert.equal(d.get('../etc/passwd'), null, 'ids are validated');
  const big = await d.track(fakeDownload('big.bin', 'x'.repeat(11)));
  assert.equal(big.state, 'failed');
  assert.match(big.error, /2 GB/);
  assert.ok(!fs.existsSync(d.pathOf(big)), 'an oversized file is deleted');
  const bad = await d.track(fakeDownload('c.txt', '', { fail: 'disk full' }));
  assert.equal(bad.state, 'failed');
  assert.match(bad.error, /disk full/);
  assert.deepEqual(changes.slice(0, 2), ['progress', 'done']);
  d.remove(ok.id);
  assert.ok(!fs.existsSync(d.pathOf(ok)));
  assert.equal(d.list().length, 2);
  fs.rmSync(dir, { recursive: true });
});

test('downloads: sweep drops expired entries and stray files and keeps fresh ones; a restart fails what was in progress', async () => {
  const dir = tmp();
  const d = new Downloads({ dataDir: dir, keepMs: 1000 });
  const fresh = await d.track(fakeDownload('fresh.txt', 'f'));
  const old = await d.track(fakeDownload('old.txt', 'o'));
  old.finished = Date.now() - 5000;
  fs.writeFileSync(path.join(d.dir, 'stray-file'), 'x');
  d.sweep();
  assert.ok(d.get(fresh.id));
  assert.equal(d.get(old.id), null);
  assert.ok(!fs.existsSync(d.pathOf(old)), 'the expired file is gone');
  assert.ok(!fs.existsSync(path.join(d.dir, 'stray-file')), 'stray files are removed');
  assert.ok(fs.existsSync(d.pathOf(fresh)));
  // A restart marks an interrupted download as failed.
  d.items.push({ id: 'inprogress1', name: 'p', state: 'progress', started: Date.now() });
  d.save();
  const restarted = new Downloads({ dataDir: dir, keepMs: 1000 });
  assert.equal(restarted.list().find((x) => x.id === 'inprogress1')?.state, 'failed');
  fs.rmSync(dir, { recursive: true });
});

const body = (data, headers = {}) => Object.assign(Readable.from([Buffer.from(data)]), { headers });

test('uploads: receive stores under the original (safe) name and enforces the limit', async () => {
  const dir = tmp();
  const u = new Uploads({ dataDir: dir, maxBytes: 8 });
  const f = await u.receive(body('1234', { 'content-length': '4' }), '../evil name.txt');
  assert.equal(f.name, '_evil name.txt', 'the path part is neutralised');
  assert.equal(f.size, 4);
  assert.equal(fs.readFileSync(u.files.get(f.id).file, 'utf8'), '1234');
  await assert.rejects(u.receive(body('123456789', {}), 'big.txt'), TooLarge, 'streamed past the limit');
  await assert.rejects(u.receive(body('1', { 'content-length': '999999' }), 'big.txt'), TooLarge, 'declared past the limit');
  assert.equal(u.files.size, 1);
  assert.equal(fs.readdirSync(u.dir).length, 1, 'refused uploads leave nothing on disk');
  fs.rmSync(dir, { recursive: true });
});

test('uploads: reply hands the files to the picker and keeps them for the tab; empty is a cancel; unknown ids fail', async () => {
  const dir = tmp();
  const u = new Uploads({ dataDir: dir });
  const given = [];
  const chooser = (multiple) => ({
    isMultiple: () => multiple,
    setFiles: async (files) => { given.push(files.map((f) => fs.readFileSync(f, 'utf8'))); },
  });
  const a = await u.receive(body('A'), 'a.txt');
  const b = await u.receive(body('B'), 'b.txt');
  const offer = u.offer(chooser(true), 7);
  assert.deepEqual({ tab: offer.tab, multiple: offer.multiple }, { tab: 7, multiple: true });
  assert.equal(await u.reply(offer.id, [a.id, b.id]), 2);
  assert.deepEqual(given, [['A', 'B']]);
  // The page may read its files later (a form submit), so they stay until the tab closes.
  assert.equal(u.files.size, 2);
  assert.ok(fs.existsSync(u.files.get(a.id).file), 'files given to a page are kept');
  u.forgetTab(7);
  assert.equal(u.files.size, 0, 'closing the tab deletes them');
  assert.equal(fs.readdirSync(u.dir).length, 0);
  await assert.rejects(u.reply(offer.id, []), /逾時/, 'a picker is answered once');
  const cancel = u.offer(chooser(false), 7);
  assert.equal(await u.reply(cancel.id, []), 0);
  assert.equal(given.length, 1, 'cancel sets no files');
  // A single-file picker takes one file only.
  const c = await u.receive(body('C'), 'c.txt');
  const d = await u.receive(body('D'), 'd.txt');
  const single = u.offer(chooser(false), 7);
  assert.equal(await u.reply(single.id, [c.id, d.id]), 1);
  assert.deepEqual(given.at(-1), ['C']);
  assert.equal(u.files.size, 1, 'the unused one is deleted, the given one kept');
  assert.ok(u.files.get(c.id) && !u.files.get(d.id));
  // A closed tab's pickers go away.
  const gone = u.offer(chooser(true), 9);
  u.forgetTab(9);
  await assert.rejects(u.reply(gone.id, []));
  fs.rmSync(dir, { recursive: true });
});
