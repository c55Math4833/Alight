import assert from 'node:assert/strict';
import test from 'node:test';
import { exemptFromHttpsOnly, upgradedUrl } from '../server/https-only.js';

test('http URLs on public hosts are upgraded, keeping path, query and a custom port', () => {
  assert.equal(upgradedUrl('http://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
  assert.equal(upgradedUrl('http://example.com:80/x'), 'https://example.com/x');
  assert.equal(upgradedUrl('http://example.com:8080/x'), 'https://example.com:8080/x');
});

test('https, other schemes and junk are left alone', () => {
  assert.equal(upgradedUrl('https://example.com/'), null);
  assert.equal(upgradedUrl('ftp://example.com/'), null);
  assert.equal(upgradedUrl('data:text/html,hi'), null);
  assert.equal(upgradedUrl('not a url'), null);
});

test('loopback, private addresses and single-label or local names are exempt', () => {
  for (const h of ['localhost', '127.0.0.1', '[::1]', '192.168.1.1', '10.0.0.5', '100.64.1.2', 'router', 'nas.local', 'app.localhost', 'x.home.arpa']) {
    assert.equal(exemptFromHttpsOnly(h), true, h);
    assert.equal(upgradedUrl(`http://${h}/`), null, h);
  }
  assert.equal(exemptFromHttpsOnly('example.com'), false);
  assert.equal(exemptFromHttpsOnly('8.8.8.8'), false);
});
