import assert from 'node:assert/strict';
import test from 'node:test';
import { toUrl } from '../public/lib/address.js';

const ddg = (q) => `https://duckduckgo.com/?q=${encodeURIComponent(q)}`;

test('URLs pass through', () => {
  assert.equal(toUrl('https://github.com/foo'), 'https://github.com/foo');
  assert.equal(toUrl('  http://example.com  '), 'http://example.com/');
});

test('bare hosts get https', () => {
  assert.equal(toUrl('hua.61.com.tw'), 'https://hua.61.com.tw/');
  assert.equal(toUrl('youtube.com/watch?v=1'), 'https://youtube.com/watch?v=1');
  assert.equal(toUrl('localhost:3000'), 'https://localhost:3000/');
  assert.equal(toUrl('192.168.1.1/admin'), 'https://192.168.1.1/admin');
  assert.equal(toUrl('例子.台灣'), 'https://xn--fsqu00a.xn--kpry57d/');
});

test('everything else is a search', () => {
  assert.equal(toUrl('alight browser'), ddg('alight browser'));
  assert.equal(toUrl('小花仙'), ddg('小花仙'));
  assert.equal(toUrl('node.js'), 'https://node.js/');
  assert.equal(toUrl('javascript:alert(1)'), ddg('javascript:alert(1)'));
  assert.equal(toUrl('file:///etc/passwd'), ddg('file:///etc/passwd'));
  assert.equal(toUrl('   '), null);
});
