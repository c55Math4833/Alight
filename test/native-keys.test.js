import assert from 'node:assert/strict';
import test from 'node:test';
import { plainKeysym } from '../public/native.js';

test('keypad digits become the main keyboard digits', () => {
  for (let d = 0; d < 10; d++) assert.equal(plainKeysym(0xffb0 + d), 0x30 + d);
});

test('keypad operators and Enter map to their main-keyboard keysyms', () => {
  assert.equal(plainKeysym(0xffaa), 0x2a); // KP_Multiply -> *
  assert.equal(plainKeysym(0xffab), 0x2b); // KP_Add -> +
  assert.equal(plainKeysym(0xffad), 0x2d); // KP_Subtract -> -
  assert.equal(plainKeysym(0xffae), 0x2e); // KP_Decimal -> .
  assert.equal(plainKeysym(0xffaf), 0x2f); // KP_Divide -> /
  assert.equal(plainKeysym(0xff8d), 0xff0d); // KP_Enter -> Return
});

test('other keysyms pass through, including the keypad navigation ones', () => {
  assert.equal(plainKeysym(0x61), 0x61);
  assert.equal(plainKeysym(0xff51), 0xff51); // Left
  assert.equal(plainKeysym(0xff9c), 0xff9c); // KP_End stays (NumLock off on the real keyboard)
  assert.equal(plainKeysym(0x01004e2d), 0x01004e2d); // 中
});
