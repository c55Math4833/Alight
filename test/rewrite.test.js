import assert from 'node:assert/strict';
import test from 'node:test';
import { proxyUrl, rewriteAttr, rewriteCss, rewriteEvents, rewriteSrcset, unproxy } from '../public/lib/rewrite.js';

const P = (u, extra = '') => `/proxy?u=${encodeURIComponent(u)}${extra}`;

test('proxyUrl wraps only absolute http(s) URLs', () => {
  assert.equal(proxyUrl('https://a.com/x.png'), P('https://a.com/x.png'));
  assert.equal(proxyUrl('data:image/png;base64,AAA'), 'data:image/png;base64,AAA');
  assert.equal(proxyUrl('blob:https://a.com/1'), 'blob:https://a.com/1');
  assert.equal(proxyUrl('https://a.com/v.mp4', 'media'), P('https://a.com/v.mp4', '&m=1'));
  assert.equal(proxyUrl('https://a.com/i.jpg', 'image', { width: 824, dataSaver: true, tab: 3 }), P('https://a.com/i.jpg', '&w=824&ds=1&tab=3'));
  assert.equal(unproxy(P('https://a.com/x?y=1&z=2')), 'https://a.com/x?y=1&z=2');
  assert.equal(unproxy('/other'), null);
});

test('rewriteCss handles url() forms and @import, resolves against a base', () => {
  const css = 'a{background:url(https://a.com/b.png)} b{background:url( "data:x" )} @import "https://a.com/c.css";';
  const out = rewriteCss(css);
  assert.ok(out.includes(`url("${P('https://a.com/b.png')}")`));
  assert.ok(out.includes('url( "data:x" )'));
  assert.ok(out.includes(`@import "${P('https://a.com/c.css')}"`));
  assert.ok(rewriteCss('x{src:url(fonts/f.woff2)}', {}, 'https://a.com/css/s.css').includes(P('https://a.com/css/fonts/f.woff2')));
});

test('rewriteSrcset keeps descriptors', () => {
  assert.equal(
    rewriteSrcset('https://a.com/1.jpg 1x, https://a.com/2.jpg 2x'),
    `${P('https://a.com/1.jpg')} 1x, ${P('https://a.com/2.jpg')} 2x`,
  );
});

test('rewriteAttr leaves links and iframes alone', () => {
  assert.equal(rewriteAttr('a', 'href', 'https://a.com/'), 'https://a.com/');
  assert.equal(rewriteAttr('iframe', 'src', 'https://a.com/'), 'https://a.com/');
  assert.equal(rewriteAttr('img', 'src', 'https://a.com/i.png'), P('https://a.com/i.png'));
  assert.equal(rewriteAttr('video', 'src', 'https://a.com/v.mp4'), P('https://a.com/v.mp4', '&m=1'));
  assert.equal(rewriteAttr('link', 'href', 'https://a.com/favicon.ico', { linkIsResource: true }), P('https://a.com/favicon.ico'));
  // canonical/alternate links point at documents, which the proxy refuses
  assert.equal(rewriteAttr('link', 'href', 'https://a.com/page'), 'https://a.com/page');
});

test('protocol-relative and relative URLs are resolved instead of leaking', () => {
  assert.equal(rewriteAttr('video', 'poster', '//cdn.a.com/p.jpg'), P('https://cdn.a.com/p.jpg'));
  assert.equal(rewriteAttr('img', 'src', '/i.png'), '/i.png', 'no base: left alone');
  assert.equal(rewriteAttr('img', 'src', '/i.png', { base: 'https://a.com/x/y' }), P('https://a.com/i.png'));
  assert.equal(rewriteAttr('img', 'src', 'data:image/gif;base64,AAA', { base: 'https://a.com/' }), 'data:image/gif;base64,AAA');
  assert.ok(rewriteCss('x{background:url(/static/a.svg)}', { base: 'https://a.com/docs/' }).includes(P('https://a.com/static/a.svg')));
});

test('fragments of the page itself are not proxied', () => {
  const base = 'https://a.com/docs/page';
  assert.equal(rewriteCss('x{filter:url(https://a.com/docs/page#f)}', { base }), 'x{filter:url(https://a.com/docs/page#f)}');
  assert.equal(rewriteAttr('image', 'href', 'https://a.com/docs/page#a', { base }), 'https://a.com/docs/page#a');
  assert.ok(rewriteCss('x{mask:url(https://a.com/s.svg#m)}', { base }).includes('/proxy?'), 'other files still go through');
});

test('rewriteEvents only proxies <link> elements that load resources', () => {
  const link = (attributes) => ({ type: 2, data: { node: { type: 2, tagName: 'link', attributes, childNodes: [] } } });
  const [css, canon] = rewriteEvents([
    link({ rel: 'stylesheet', href: 'https://a.com/s.css' }),
    link({ rel: 'canonical', href: 'https://a.com/page' }),
  ]);
  assert.equal(css.data.node.attributes.href, P('https://a.com/s.css'));
  assert.equal(canon.data.node.attributes.href, 'https://a.com/page');
});

test('rewriteEvents walks snapshots, mutations and style rules', () => {
  const events = [
    {
      type: 2,
      data: {
        node: {
          type: 0,
          childNodes: [{
            type: 2,
            tagName: 'html',
            attributes: {},
            childNodes: [
              { type: 2, tagName: 'img', attributes: { src: 'https://a.com/i.png' }, childNodes: [] },
              {
                type: 2,
                tagName: 'video',
                attributes: {},
                childNodes: [{ type: 2, tagName: 'source', attributes: { src: 'https://a.com/v.mp4' }, childNodes: [] }],
              },
              { type: 2, tagName: 'style', attributes: {}, childNodes: [{ type: 3, isStyle: true, textContent: 'p{background:url(https://a.com/bg.png)}' }] },
            ],
          }],
        },
      },
    },
    { type: 3, data: { source: 0, adds: [{ node: { type: 2, tagName: 'img', attributes: { srcset: 'https://a.com/s.png 2x' }, childNodes: [] } }], attributes: [{ id: 5, attributes: { src: 'https://a.com/n.png', style: { background: 'url(https://a.com/x.png)' } } }] } },
    { type: 3, data: { source: 8, id: 1, adds: [{ rule: 'q{background:url(https://a.com/r.png)}', index: 0 }] } },
  ];
  rewriteEvents(events, {});
  const html = events[0].data.node.childNodes[0];
  assert.equal(html.childNodes[0].attributes.src, P('https://a.com/i.png'));
  assert.equal(html.childNodes[1].childNodes[0].attributes.src, P('https://a.com/v.mp4', '&m=1'));
  assert.ok(html.childNodes[2].childNodes[0].textContent.includes(P('https://a.com/bg.png')));
  assert.equal(events[1].data.adds[0].node.attributes.srcset, `${P('https://a.com/s.png')} 2x`);
  assert.equal(events[1].data.attributes[0].attributes.src, P('https://a.com/n.png'));
  assert.ok(events[1].data.attributes[0].attributes.style.background.includes(P('https://a.com/x.png')));
  assert.ok(events[2].data.adds[0].rule.includes(P('https://a.com/r.png')));
});

test('proxyUrl: data saver asks for placeholders of big images, block-all of every image', () => {
  const u = 'https://a.com/x.png';
  assert.equal(proxyUrl(u, 'image', { dataSaver: true }), P(u, '&ds=1'));
  assert.equal(proxyUrl(u, 'image', { blockAll: true }), P(u, '&ds=all'));
  assert.equal(proxyUrl(u, 'image', { dataSaver: true, blockAll: true }), P(u, '&ds=all'), 'block-all wins');
  assert.equal(proxyUrl(u, 'asset', { blockAll: true }), P(u, '&ds=all'), 'stylesheets pass it on to their own images');
  assert.equal(proxyUrl(u, 'media', { blockAll: true }), proxyUrl(u, 'media'), 'media is never affected');
  assert.equal(rewriteCss('a{background:url(https://a.com/x.png)}', { blockAll: true }),
    `a{background:url("${P(u, '&ds=all')}")}`);
  assert.equal(rewriteSrcset('https://a.com/s.png 1x, https://a.com/b.png 2x', { blockAll: true }),
    `${P('https://a.com/s.png', '&ds=all')} 1x, ${P('https://a.com/b.png', '&ds=all')} 2x`);
});
