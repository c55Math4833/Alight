import assert from 'node:assert/strict';
import test from 'node:test';
import { filterEvents, isTextField } from '../public/lib/mirror-events.js';

const inc = (source, id, extra = {}) => ({ type: 3, data: { source, id, ...extra }, timestamp: 1 });

test('snapshots and mutations always pass', () => {
  const events = [{ type: 4, data: {} }, { type: 2, data: {} }, inc(0, undefined, { adds: [] })];
  assert.deepEqual(filterEvents(events), events);
});

test('pointer and selection replay is dropped', () => {
  assert.deepEqual(filterEvents([inc(1), inc(2, 5), inc(6), inc(12), inc(14)]), []);
});

test('value updates for the focused field are dropped, others kept', () => {
  const out = filterEvents([inc(5, 10, { text: 'a' }), inc(5, 11, { text: 'b' })], { focusId: 10 });
  assert.deepEqual(out.map((e) => e.data.id), [11]);
});

test('scrolls of recently scrolled nodes are dropped', () => {
  const out = filterEvents([inc(3, 1, { x: 0, y: 100 }), inc(3, 2, { x: 0, y: 5 })], { recentlyScrolled: (id) => id === 1 });
  assert.deepEqual(out.map((e) => e.data.id), [2]);
});

test('isTextField', () => {
  const el = (tagName, props = {}) => ({ nodeType: 1, tagName, ...props });
  assert.equal(isTextField(el('INPUT')), true);
  assert.equal(isTextField(el('INPUT', { type: 'search' })), true);
  assert.equal(isTextField(el('INPUT', { type: 'checkbox' })), false);
  assert.equal(isTextField(el('INPUT', { type: 'text', readOnly: true })), false);
  assert.equal(isTextField(el('TEXTAREA')), true);
  assert.equal(isTextField(el('DIV')), false);
  assert.equal(isTextField(null), false);
});
