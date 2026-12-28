import assert from 'node:assert/strict';
import test from 'node:test';
import { TrackpadGestures } from '../public/lib/gestures.js';

function recorder(opts) {
  const log = [];
  const g = new TrackpadGestures(
    {
      move: (dx, dy) => log.push(['move', Math.round(dx), Math.round(dy)]),
      click: (b, n) => log.push(['click', b, n]),
      press: (b) => log.push(['press', b]),
      release: (b) => log.push(['release', b]),
      scroll: (dx, dy) => log.push(['scroll', Math.round(dx), Math.round(dy)]),
      zoom: (f) => log.push(['zoom', Math.round(f * 100) / 100]),
      keyboard: () => log.push(['keyboard']),
    },
    { speed: 1, accel: 0, ...opts },
  );
  return { g, log };
}

test('single tap clicks', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.up(1, 101, 100, 80);
  assert.deepEqual(log, [['click', 'left', 1]]);
});

test('slow press without moving is not a click', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 900);
  assert.deepEqual(log, []);
});

test('one finger drag moves the cursor relatively', () => {
  const { g, log } = recorder({ speed: 2 });
  g.down(1, 100, 100, 0);
  g.move(1, 115, 100, 16);
  g.move(1, 125, 110, 32);
  g.up(1, 125, 110, 48);
  assert.deepEqual(log, [['move', 30, 0], ['move', 20, 20]]);
});

test('acceleration grows with finger speed', () => {
  const slow = recorder({ accel: 1 });
  slow.g.down(1, 0, 0, 0);
  slow.g.move(1, 20, 0, 200);
  const fast = recorder({ accel: 1 });
  fast.g.down(1, 0, 0, 0);
  fast.g.move(1, 20, 0, 10);
  assert.ok(fast.log[0][1] > slow.log[0][1]);
});

test('double tap gives clickCount 2', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 60);
  g.down(2, 102, 101, 200);
  g.up(2, 102, 101, 260);
  assert.deepEqual(log, [['click', 'left', 1], ['click', 'left', 2]]);
});

test('tap then hold-and-drag drags with the button held', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 60);
  g.down(2, 100, 100, 200);
  g.move(2, 130, 100, 220);
  g.up(2, 130, 100, 400);
  assert.deepEqual(log, [['click', 'left', 1], ['press', 'left'], ['move', 30, 0], ['release', 'left']]);
});

test('a late second tap is a new single click', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.up(1, 100, 100, 60);
  g.down(2, 100, 100, 800);
  g.up(2, 100, 100, 860);
  assert.deepEqual(log, [['click', 'left', 1], ['click', 'left', 1]]);
});

test('two finger tap right-clicks', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.down(2, 160, 100, 20);
  g.up(1, 100, 100, 100);
  g.up(2, 160, 100, 110);
  assert.deepEqual(log, [['click', 'right', 1]]);
});

test('two finger drag scrolls in the natural direction', () => {
  const { g, log } = recorder();
  g.down(1, 100, 300, 0);
  g.down(2, 160, 300, 0);
  g.move(1, 100, 280, 16);
  g.move(2, 160, 280, 16);
  g.move(1, 100, 260, 32);
  g.move(2, 160, 260, 32);
  g.up(1, 100, 260, 50);
  g.up(2, 160, 260, 50);
  // Fingers moving up scroll the page down (positive deltaY), no click afterwards.
  assert.ok(log.length > 0);
  assert.ok(log.every(([kind, , dy]) => kind === 'scroll' && dy >= 0));
  assert.ok(log.some(([, , dy]) => dy > 0));
});

test('pinch zooms', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.down(2, 200, 100, 0);
  g.move(1, 70, 100, 16);
  g.move(2, 230, 100, 16);
  const zooms = log.filter(([k]) => k === 'zoom');
  assert.ok(zooms.length > 0);
  assert.ok(zooms.reduce((f, [, z]) => f * z, 1) > 1.4);
});

test('three finger tap opens the keyboard', () => {
  const { g, log } = recorder();
  g.down(1, 100, 100, 0);
  g.down(2, 150, 100, 10);
  g.down(3, 200, 100, 20);
  g.up(1, 100, 100, 100);
  g.up(2, 150, 100, 100);
  g.up(3, 200, 100, 100);
  assert.deepEqual(log, [['keyboard']]);
});
