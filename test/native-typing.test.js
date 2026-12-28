import assert from 'node:assert/strict';
import test from 'node:test';
import { NativeView } from '../public/native.js';

// typeText and key only need a mock that records what is sent
function fake() {
  const events = [];
  const msgs = [];
  const self = {
    send: (msg) => msgs.push(msg),
    rfb: { sendKey: (sym, _code, down) => events.push({ sym, down }) },
    key: (sym) => NativeView.prototype.key.call(self, sym),
  };
  const type = (text) => NativeView.prototype.typeText.call(self, text);
  return { self, events, msgs, type };
}
const idle = async (self) => {
  // typing is a promise chain; wait for everything queued so far.
  let seen;
  do {
    seen = self.typing;
    await seen;
  } while (self.typing !== seen);
};

test('typeText: sends committed text to server via native.type message', async () => {
  const { self, msgs, type } = fake();
  type('中文');
  await idle(self);
  assert.deepEqual(msgs, [{ type: 'native.type', text: '中文' }]);
});

test('typeText: empty string does not send any message', async () => {
  const { self, msgs, type } = fake();
  type('');
  await idle(self);
  assert.equal(msgs.length, 0);
});

test('typeText: sequential flushes queue behind each other in order', async () => {
  const { self, msgs, type } = fake();
  type('你好');
  type('Flash');
  type('123');
  await idle(self);
  assert.deepEqual(msgs, [
    { type: 'native.type', text: '你好' },
    { type: 'native.type', text: 'Flash' },
    { type: 'native.type', text: '123' },
  ]);
});

test('typeText: a failing send does not block later text', async () => {
  const { self, msgs, type } = fake();
  let fail = true;
  self.send = (msg) => {
    if (fail) {
      fail = false;
      throw new Error('socket closed');
    }
    msgs.push(msg);
  };
  type('x');
  type('y');
  await idle(self);
  assert.deepEqual(msgs, [{ type: 'native.type', text: 'y' }], 'the second flush still went out');
});

test('key: sends press and release pairs via RFB', () => {
  const { self, events } = fake();
  self.key(0x61);
  assert.deepEqual(events.map((e) => [e.sym, e.down]), [[0x61, true], [0x61, false]]);
});

test('typeKey: sends key to server via native.key in FIFO order with typeText', async () => {
  const { self, msgs, type } = fake();
  const sendKey = (k) => NativeView.prototype.typeKey.call(self, k);
  type('測試');
  sendKey('BackSpace');
  type('好');
  await idle(self);
  assert.deepEqual(msgs, [
    { type: 'native.type', text: '測試' },
    { type: 'native.key', key: 'BackSpace' },
    { type: 'native.type', text: '好' },
  ]);
});

function makeEl() {
  const listeners = new Map();
  const classes = new Set();
  return {
    value: '',
    hidden: false,
    classList: {
      toggle(name, on) {
        if (on) classes.add(name);
        else classes.delete(name);
      },
      contains: (name) => classes.has(name),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, props = {}) {
      let prevented = false;
      const ev = {
        type,
        preventDefault() {
          prevented = true;
        },
        ...props,
      };
      for (const fn of listeners.get(type) ?? []) fn(ev);
      return { prevented, ev };
    },
    setSelectionRange() {},
    focus() {
      globalThis.document = { activeElement: this };
      this.dispatch('focus');
    },
    blur() {
      if (globalThis.document?.activeElement === this) globalThis.document = { activeElement: null };
      this.dispatch('blur');
    },
  };
}

function makeNativeHarness(mode) {
  const msgs = [];
  const input = makeEl();
  const kbdBar = makeEl();
  const kbdSend = makeEl();
  const kbdBs = makeEl();
  const kbdBtns = [makeEl(), makeEl()];
  globalThis.document = { activeElement: null };
  const self = {
    send: (msg) => msgs.push(msg),
    input,
    kbdBar,
    kbdSend,
    kbdBs,
    kbdBtns,
    keyboardMode: mode,
    prevMobileValue: '',
    lastMobileSubmitAt: -Infinity,
    relayout() {},
    typeText: NativeView.prototype.typeText,
    typeKey: NativeView.prototype.typeKey,
    resetInput: NativeView.prototype.resetInput,
    submitMobile: NativeView.prototype.submitMobile,
    syncKbdBar: NativeView.prototype.syncKbdBar,
    syncKeyboardMode: NativeView.prototype.syncKeyboardMode,
    setKeyboardMode: NativeView.prototype.setKeyboardMode,
  };
  NativeView.prototype.bindKeyboard.call(self);
  self.syncKeyboardMode();
  return { self, msgs, input, kbdBar, kbdSend, kbdBs, kbdBtns };
}

test('native keyboardMode: desktop hides keyboard icons, mobile shows them and compose bar', async () => {
  const { self, kbdBtns, kbdBar, input } = makeNativeHarness('desktop');
  assert.deepEqual(kbdBtns.map((b) => b.hidden), [true, true]);
  assert.equal(input.value, '\u200B');

  self.setKeyboardMode('mobile');
  assert.deepEqual(kbdBtns.map((b) => b.hidden), [false, false]);
  assert.equal(input.value, '');
  assert.equal(kbdBar.classList.contains('mobile'), true);
  assert.equal(kbdBar.classList.contains('open'), false);

  input.focus();
  assert.equal(kbdBar.classList.contains('open'), true);
});

test('native mobile mode: Chinese IME composes intact, Send flushes text, Enter flushes text + Return, Backspace button works', async () => {
  const { self, msgs, input, kbdSend, kbdBs } = makeNativeHarness('mobile');
  input.focus();

  input.dispatch('compositionstart');
  input.value = 'ㄋㄧˇ';
  input.dispatch('input', { inputType: 'insertCompositionText', data: 'ㄋㄧˇ', isComposing: true });
  input.value = '你好世界';
  input.dispatch('compositionend', { data: '你好世界' });
  input.dispatch('input', { inputType: 'insertFromComposition', data: '你好世界', isComposing: false });
  assert.equal(input.value, '你好世界');
  assert.deepEqual(msgs, []);

  // Send button sends text without Return.
  kbdSend.dispatch('click');
  await idle(self);
  assert.deepEqual(msgs, [{ type: 'native.type', text: '你好世界' }]);
  assert.equal(input.value, '');

  // Enter submits text + Return in FIFO order.
  msgs.length = 0;
  input.value = '測試';
  input.dispatch('input', { inputType: 'insertText', data: '測試', isComposing: false });
  const k = input.dispatch('keydown', { key: 'Enter', keyCode: 13, isComposing: false });
  assert.equal(k.prevented, true);
  await idle(self);
  assert.deepEqual(msgs, [
    { type: 'native.type', text: '測試' },
    { type: 'native.key', key: 'Return' },
  ]);

  // Backspace button sends BackSpace.
  msgs.length = 0;
  kbdBs.dispatch('click');
  await idle(self);
  assert.deepEqual(msgs, [{ type: 'native.key', key: 'BackSpace' }]);
});

