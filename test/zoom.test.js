import assert from 'node:assert/strict';
import test from 'node:test';
import { MAX_ZOOM, Zoom } from '../public/lib/zoom.js';

const make = (opts) => {
  const z = new Zoom(opts);
  z.setView(500, 300, { x: 0, y: 0, w: 500, h: 300 });
  return z;
};
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} vs ${b}`);

test('zoomAt keeps the chosen layer point where it is on screen', () => {
  const z = make();
  for (const [x, y] of [[250, 150], [100, 60], [420, 240]]) {
    z.reset();
    const before = z.toScreen(x, y);
    z.zoomAt(2, x, y);
    const after = z.toScreen(x, y);
    near(after.x, before.x);
    near(after.y, before.y);
    near(z.zoom, 2);
  }
  // twice in a row, about a point that moved
  z.reset();
  z.zoomAt(2, 200, 100);
  const p = z.toScreen(300, 120);
  z.zoomAt(1.5, 300, 120);
  near(z.toScreen(300, 120).x, p.x);
  near(z.toScreen(300, 120).y, p.y);
});

test('zoom is limited to 1..MAX_ZOOM and the pan limits keep content covering the view', () => {
  const z = make();
  z.zoomAt(100, 250, 150);
  assert.equal(z.zoom, MAX_ZOOM);
  // zoomed about the corner: the content cannot be pulled away from the edges
  z.reset();
  z.zoomAt(2, 0, 0);
  near(z.pan.x, 0);
  near(z.pan.y, 0);
  z.reset();
  z.zoomAt(2, 500, 300);
  near(z.pan.x, -500); // view - content*zoom
  near(z.pan.y, -300);
  z.pan.x = 50;
  z.pan.y = 50;
  z.clamp();
  near(z.pan.x, 0);
  near(z.pan.y, 0);
  z.pan.x = -5000;
  z.pan.y = -5000;
  z.clamp();
  near(z.pan.x, -500);
  near(z.pan.y, -300);
});

test('zooming back out to 1 or below resets the pan', () => {
  const z = make();
  z.zoomAt(3, 400, 250);
  assert.ok(z.pan.x < 0);
  z.zoomAt(0.1, 400, 250);
  assert.equal(z.zoom, 1);
  near(z.pan.x, 0);
  near(z.pan.y, 0);
  assert.equal(z.active, false);
});

test('content smaller than the view is centred horizontally and aligned by alignY', () => {
  for (const [alignY, y] of [['start', 0], ['center', 50]]) {
    const z = new Zoom({ alignY });
    z.setView(500, 300, { x: 0, y: 0, w: 300, h: 200 });
    near(z.pan.x, 100);
    near(z.pan.y, y);
  }
});

test('follow eases the cursor towards the middle and converges', () => {
  const z = make();
  z.zoomAt(2, 250, 150);
  const target = { x: 300, y: 160 };
  const dist = () => {
    const s = z.toScreen(target.x, target.y);
    return Math.hypot(s.x - 250, s.y - 150);
  };
  const d0 = dist();
  z.follow(target.x, target.y);
  assert.ok(dist() < d0, 'one step gets closer');
  for (let i = 0; i < 60; i++) z.follow(target.x, target.y);
  assert.ok(dist() < 0.5, `converged, ${dist()}`);
});

test('follow stops at the content edges', () => {
  const z = make();
  z.zoomAt(2, 250, 150);
  for (let i = 0; i < 80; i++) z.follow(499, 299); // cursor at the bottom right corner
  near(z.pan.x, -500);
  near(z.pan.y, -300);
  const s = z.toScreen(499, 299);
  assert.ok(s.x > 250 && s.y > 150, 'the cursor ends up right of and below the middle');
  for (let i = 0; i < 80; i++) z.follow(1, 1);
  near(z.pan.x, 0);
  near(z.pan.y, 0);
  // not zoomed: follow does nothing
  z.reset();
  z.follow(499, 299);
  near(z.pan.x, 0);
});

test('transform string matches pan and zoom', () => {
  const z = make();
  z.zoomAt(2, 250, 150);
  assert.match(z.transform, /^translate\(-250px, -150px\) scale\(2\)$/);
});
