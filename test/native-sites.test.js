import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cleanSite, KEPT, NativeSites, siteOf } from '../server/native-sites.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'alight-sites-'));

test('siteOf: registrable domain, with country-code second levels', () => {
  assert.equal(siteOf('hua.61.com.tw'), '61.com.tw');
  assert.equal(siteOf('mole.61.com.tw'), '61.com.tw');
  assert.equal(siteOf('www.example.com'), 'example.com');
  assert.equal(siteOf('example.com'), 'example.com');
  assert.equal(siteOf('a.b.example.co.uk'), 'example.co.uk');
  assert.equal(siteOf('Example.COM.'), 'example.com');
  assert.equal(siteOf('8.8.8.8'), '8.8.8.8');
  assert.equal(siteOf('localhost'), 'localhost');
});

test('cleanSite: only domains that are safe as a directory name', () => {
  assert.equal(cleanSite(' Hua.61.com.tw '), 'hua.61.com.tw');
  assert.equal(cleanSite('https://mole.61.com.tw/path?q=1'), 'mole.61.com.tw');
  assert.equal(cleanSite('example.com:8080'), 'example.com');
  const bad = ['', '   ', '..', '../etc', 'a/../b.com', '.com', 'com', 'a b.com', 'x.com\\..', null, undefined, 'é.com', `${'a'.repeat(250)}.com`];
  for (const s of bad) assert.equal(cleanSite(s), null, JSON.stringify(s));
});

test('match: the most specific listed entry, subdomains included', () => {
  const sites = new NativeSites({ dataDir: tmp() });
  sites.set(['61.com.tw', 'mole.61.com.tw', 'example.com']);
  assert.equal(sites.match('http://hua.61.com.tw/'), '61.com.tw');
  assert.equal(sites.match('http://mole.61.com.tw/x'), 'mole.61.com.tw');
  assert.equal(sites.match('http://a.mole.61.com.tw/'), 'mole.61.com.tw');
  assert.equal(sites.match('https://example.com'), 'example.com');
  assert.equal(sites.match('http://notexample.com/'), null, 'a suffix of the name is not a subdomain');
  assert.equal(sites.match('http://example.org/'), null);
  assert.equal(sites.match('not a url'), null);
});

test('set: cleans, dedupes, persists, and clears removed sites', () => {
  const dir = tmp();
  const sites = new NativeSites({ dataDir: dir });
  let changed = 0;
  sites.on('changed', () => changed++);
  sites.set(['Example.com', 'example.com', '../x', 'a.org']);
  assert.deepEqual(sites.list(), ['example.com', 'a.org']);
  assert.equal(changed, 1);
  fs.mkdirSync(sites.storeOf('example.com'), { recursive: true });
  fs.writeFileSync(path.join(sites.storeOf('example.com'), 'f'), '1');
  fs.mkdirSync(sites.storeOf('a.org'), { recursive: true });
  sites.set(['a.org']);
  assert.equal(fs.existsSync(sites.storeOf('example.com')), false, 'removed site loses its data');
  assert.equal(fs.existsSync(sites.storeOf('a.org')), true);
  assert.deepEqual(new NativeSites({ dataDir: dir }).list(), ['a.org'], 'the list survives a restart');
  sites.clear();
  assert.equal(fs.existsSync(sites.storeOf('a.org')), false, 'clear() with no argument empties every store');
  assert.deepEqual(sites.list(), ['a.org'], 'and keeps the list');
});

test('a hostile list file is cleaned on load', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'native-sites.json'), JSON.stringify(['../../etc', 'ok.com', 7, null]));
  assert.deepEqual(new NativeSites({ dataDir: dir }).list(), ['ok.com']);
});

test('save then restore round trip carries only the kept items', () => {
  const sites = new NativeSites({ dataDir: tmp() });
  sites.set(['example.com']);
  const session = tmp();
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(session, rel)), { recursive: true });
    fs.writeFileSync(path.join(session, rel), text);
  };
  put('profile/cookies.sqlite', 'cookies');
  put('profile/storage/default/x/ls/data.sqlite', 'ls');
  put('cache/cache2/entries/AA', 'swf');
  put('.macromedia/Flash_Player/#SharedObjects/ID/example.com/game.sol', 'sol');
  put('profile/user.js', 'user_pref("evil", true);');
  put('profile/extensions/e.xpi', 'x');
  put('profile/prefs.js', 'p');
  sites.save('example.com', session);
  const next = tmp();
  sites.restore('example.com', next);
  const read = (rel) => fs.readFileSync(path.join(next, rel), 'utf8');
  assert.equal(read('profile/cookies.sqlite'), 'cookies');
  assert.equal(read('profile/storage/default/x/ls/data.sqlite'), 'ls');
  assert.equal(read('cache/cache2/entries/AA'), 'swf');
  assert.equal(read('.macromedia/Flash_Player/#SharedObjects/ID/example.com/game.sol'), 'sol');
  for (const never of ['profile/user.js', 'profile/extensions', 'profile/prefs.js']) assert.equal(fs.existsSync(path.join(next, never)), false, never);
  // Saving replaces the previous copy rather than merging into it.
  fs.rmSync(path.join(session, 'cache'), { recursive: true });
  sites.save('example.com', session);
  assert.equal(fs.existsSync(path.join(sites.storeOf('example.com'), 'cache')), false);
  assert.equal(fs.existsSync(`${sites.storeOf('example.com')}.new`), false, 'no half-written copy is left');
});

test('save ignores a site that is not listed', () => {
  const sites = new NativeSites({ dataDir: tmp() });
  const session = tmp();
  fs.mkdirSync(path.join(session, 'cache'));
  sites.save('example.com', session);
  assert.equal(fs.existsSync(sites.storeOf('example.com')), false);
});

test('a cookies database copied with its WAL (process killed mid-write) opens with its rows', () => {
  const sites = new NativeSites({ dataDir: tmp() });
  sites.set(['example.com']);
  const session = tmp();
  fs.mkdirSync(path.join(session, 'profile'));
  const file = path.join(session, 'profile', 'cookies.sqlite');
  // Not closed or checkpointed: the rows live only in the -wal file, as after a SIGKILL.
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE moz_cookies (name TEXT, value TEXT);');
  db.exec("INSERT INTO moz_cookies VALUES ('login', 'kept')");
  assert.ok(fs.existsSync(`${file}-wal`) && fs.statSync(`${file}-wal`).size > 0);
  assert.ok(KEPT.includes('profile/cookies.sqlite-wal'));
  sites.save('example.com', session);
  db.close();
  const next = tmp();
  sites.restore('example.com', next);
  const copy = new DatabaseSync(path.join(next, 'profile', 'cookies.sqlite'));
  const rows = copy.prepare('SELECT name, value FROM moz_cookies').all().map((r) => ({ ...r }));
  assert.deepEqual(rows, [{ name: 'login', value: 'kept' }]);
  copy.close();
});
