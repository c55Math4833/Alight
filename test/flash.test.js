import assert from 'node:assert/strict';
import test from 'node:test';
import { swfSource } from '../public/flash.js';

// The few DOM members swfSource reads, without a DOM.
function el(tagName, attrs = {}, params = {}) {
  const attributes = Object.entries(attrs).map(([name, value]) => ({ name, value }));
  return {
    tagName,
    attributes,
    getAttribute: (n) => attrs[n] ?? null,
    querySelectorAll: () => Object.entries(params).map(([name, value]) => ({ getAttribute: (k) => (k === 'name' ? name : value) })),
  };
}

const PAGE = 'https://game.example.com/play/index.html';

test('<object data> and <param movie> both find the movie', () => {
  const a = swfSource(el('OBJECT', { type: 'application/x-shockwave-flash', data: 'game.swf?v=2' }), PAGE);
  assert.equal(a.url, 'https://game.example.com/play/game.swf?v=2');
  const b = swfSource(el('OBJECT', { classid: 'clsid:D27CDB6E-AE6D-11cf-96B8-444553540000' }, { Movie: '/m/x.swf', FlashVars: 'a=1&b=2' }), PAGE);
  assert.equal(b.url, 'https://game.example.com/m/x.swf');
  assert.equal(b.flashvars, 'a=1&b=2');
});

test('<embed src> and proxied URLs are unwrapped', () => {
  const e = swfSource(el('EMBED', { src: '/proxy?u=https%3A%2F%2Fcdn.example.com%2Fg.swf&tab=3', type: 'application/x-shockwave-flash', flashvars: 'x=1' }), PAGE);
  assert.equal(e.url, 'https://cdn.example.com/g.swf');
  assert.equal(e.flashvars, 'x=1');
});

test('relative URLs inside the movie resolve against the page, or its base param', () => {
  assert.equal(swfSource(el('EMBED', { src: 'g.swf' }), PAGE).base, PAGE);
  const withBase = swfSource(el('OBJECT', { type: 'application/x-shockwave-flash', data: 'g.swf' }, { base: '/assets/' }), PAGE);
  assert.equal(withBase.base, 'https://game.example.com/assets/');
});

test('things that are not Flash are ignored', () => {
  assert.equal(swfSource(el('OBJECT', { type: 'image/svg+xml', data: 'x.svg' }), PAGE), null);
  assert.equal(swfSource(el('EMBED', { type: 'application/pdf', src: 'a.pdf' }), PAGE), null);
  assert.equal(swfSource(el('EMBED', {}), PAGE), null);
});

test('Ruffle\'s missing-socket warning is recognised with its log decoration', async () => {
  const { MISSING_SOCKET_RE } = await import('../server/flash.js');
  const m = '%cWARN%c core/src/socket.rs:42%c Missing WebSocket proxy for host game.example.com, port 5000'.match(MISSING_SOCKET_RE);
  assert.deepEqual([m[1], m[2]], ['game.example.com', '5000']);
  assert.equal('Loading SWF file https://x/y.swf'.match(MISSING_SOCKET_RE), null);
});

test('silenceHardwareAccelerationModal injects CSS and hides the modal in shadow DOM', async () => {
  const { silenceHardwareAccelerationModal } = await import('../public/flash.js');
  const appended = [];
  const modal = {
    classList: {
      add: (c) => modal._classes.add(c),
      contains: (c) => modal._classes.has(c),
    },
    _classes: new Set(),
    style: {
      setProperty: (k, v, p) => { modal.style[k] = `${v} !${p}`; },
    },
  };
  const fakeDoc = {
    createElement: (tag) => ({ tagName: tag.toUpperCase(), textContent: '' }),
  };
  globalThis.document = fakeDoc;
  try {
    const shadow = {
      appendChild: (node) => appended.push(node),
      getElementById: (id) => (id === 'hardware-acceleration-modal' ? modal : null),
    };
    silenceHardwareAccelerationModal(shadow);
    assert.equal(appended.length, 1);
    assert.match(appended[0].textContent, /#hardware-acceleration-modal\s*\{[^}]*display:\s*none\s*!important/);
    assert.ok(modal._classes.has('hidden'));
    assert.equal(modal.style.display, 'none !important');
  } finally {
    delete globalThis.document;
  }
});

