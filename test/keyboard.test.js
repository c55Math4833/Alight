import assert from 'node:assert/strict';
import test from 'node:test';
import { Keyboard } from '../public/keyboard.js';

function makeEl() {
  const listeners = new Map();
  const classes = new Set();
  return {
    value: '',
    selectionStart: 0,
    selectionEnd: 0,
    focused: false,
    classList: {
      toggle(name, on) {
        if (on === undefined) {
          if (classes.has(name)) classes.delete(name);
          else classes.add(name);
        } else if (on) classes.add(name);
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
    setSelectionRange(a, b) {
      this.selectionStart = a;
      this.selectionEnd = b;
    },
    focus() {
      this.focused = true;
      globalThis.document = { activeElement: this };
      this.dispatch('focus');
    },
    blur() {
      this.focused = false;
      if (globalThis.document?.activeElement === this) globalThis.document = { activeElement: null };
      this.dispatch('blur');
    },
  };
}

function setup(mode) {
  const ta = makeEl();
  const barWrap = makeEl();
  const sendBtn = makeEl();
  const sent = [];
  globalThis.document = { activeElement: null };
  const kbd = new Keyboard({
    textarea: ta,
    keysBar: null,
    barWrap,
    sendBtn,
    mode,
    send: (msg) => sent.push(msg),
  });
  return { kbd, ta, barWrap, sendBtn, sent };
}

test('desktop mode: forwards physical keydown/keyup and releases held keys on blur', () => {
  const { ta, sent } = setup('desktop');
  assert.equal(ta.value, '\u200B');

  const d = ta.dispatch('keydown', { key: 'a', keyCode: 65, isComposing: false, repeat: false });
  assert.equal(d.prevented, true);
  assert.deepEqual(sent, [{ type: 'input', t: 'key', key: 'a', action: 'down' }]);

  ta.dispatch('keyup', { key: 'a' });
  assert.deepEqual(sent.at(-1), { type: 'input', t: 'key', key: 'a', action: 'up' });

  ta.dispatch('keydown', { key: 'w', keyCode: 87, isComposing: false, repeat: false });
  ta.blur();
  assert.deepEqual(sent.at(-1), { type: 'input', t: 'key', key: 'w', action: 'up' });
});

test('desktop mode: IME compositionend sends text and resets to sentinel', () => {
  const { ta, sent } = setup('desktop');
  const d = ta.dispatch('keydown', { key: 'Process', keyCode: 229, isComposing: true });
  assert.equal(d.prevented, false);

  ta.dispatch('compositionstart');
  ta.value = '\u200B你好';
  ta.dispatch('compositionend', { data: '你好' });

  assert.deepEqual(sent, [{ type: 'input', t: 'text', text: '你好' }]);
  assert.equal(ta.value, '\u200B');
});

test('mobile mode: does not use sentinel, does not preventDefault on typing/IME, keeps text until Send', () => {
  const { ta, barWrap, sendBtn, sent } = setup('mobile');
  assert.equal(ta.value, '');
  assert.equal(barWrap.classList.contains('mobile'), true);
  assert.equal(barWrap.classList.contains('open'), false);

  ta.focus();
  assert.equal(barWrap.classList.contains('open'), true);

  // Typing Chinese via mobile IME (Bopomofo -> Chinese) must not be interrupted or reset.
  const k = ta.dispatch('keydown', { key: 'Unidentified', keyCode: 229, isComposing: true });
  assert.equal(k.prevented, false);
  ta.dispatch('compositionstart');
  ta.value = 'ㄋㄧˇ';
  ta.dispatch('input', { inputType: 'insertCompositionText', data: 'ㄋㄧˇ', isComposing: true });
  assert.equal(ta.value, 'ㄋㄧˇ');
  assert.deepEqual(sent, []);

  // Commit candidate: still stays in visible compose bar without mutating ta.value.
  ta.value = '你好';
  ta.dispatch('compositionend', { data: '你好' });
  ta.dispatch('input', { inputType: 'insertFromComposition', data: '你好', isComposing: false });
  assert.equal(ta.value, '你好');
  assert.deepEqual(sent, []);

  // Tapping Send flushes text without Enter and clears the compose bar.
  const pd = sendBtn.dispatch('pointerdown');
  assert.equal(pd.prevented, true);
  sendBtn.dispatch('click');
  assert.deepEqual(sent, [{ type: 'input', t: 'text', text: '你好' }]);
  assert.equal(ta.value, '');
});

test('mobile mode: Enter submits buffered text plus remote Enter, or Enter alone when empty', () => {
  const { ta, sent } = setup('mobile');
  ta.focus();
  ta.value = 'alight 瀏覽器';
  ta.dispatch('input', { inputType: 'insertText', data: 'alight 瀏覽器', isComposing: false });

  const k = ta.dispatch('keydown', { key: 'Enter', keyCode: 13, isComposing: false });
  assert.equal(k.prevented, true);
  assert.deepEqual(sent, [
    { type: 'input', t: 'text', text: 'alight 瀏覽器' },
    { type: 'input', t: 'key', key: 'Enter', action: 'press' },
  ]);
  assert.equal(ta.value, '');

  // Pressing Enter when empty sends only remote Enter.
  sent.length = 0;
  ta.dispatch('keydown', { key: 'Enter', keyCode: 13, isComposing: false });
  assert.deepEqual(sent, [{ type: 'input', t: 'key', key: 'Enter', action: 'press' }]);
});

test('mobile mode: Android Gboard insertLineBreak submits text plus remote Enter', () => {
  const { ta, sent } = setup('mobile');
  ta.focus();
  ta.value = '測試搜尋\n';
  ta.dispatch('input', { inputType: 'insertLineBreak', isComposing: false });

  assert.deepEqual(sent, [
    { type: 'input', t: 'text', text: '測試搜尋' },
    { type: 'input', t: 'key', key: 'Enter', action: 'press' },
  ]);
  assert.equal(ta.value, '');
});

test('mobile mode: Backspace deletes locally when non-empty and forwards to remote when empty', () => {
  const { ta, sent } = setup('mobile');
  ta.focus();
  ta.value = 'a';
  ta.dispatch('input', { inputType: 'insertText', data: 'a', isComposing: false });

  // Deleting local char 'a' -> must NOT forward Backspace to remote.
  const k1 = ta.dispatch('keydown', { key: 'Backspace', keyCode: 8, isComposing: false });
  assert.equal(k1.prevented, false);
  ta.value = '';
  ta.dispatch('input', { inputType: 'deleteContentBackward', isComposing: false });
  assert.deepEqual(sent, []);

  // Now box is empty: Backspace forwards to remote.
  const k2 = ta.dispatch('keydown', { key: 'Backspace', keyCode: 8, isComposing: false });
  assert.equal(k2.prevented, true);
  assert.deepEqual(sent, [{ type: 'input', t: 'key', key: 'Backspace', action: 'press' }]);
});

test('setMode switches cleanly between desktop and mobile', () => {
  const { kbd, ta, barWrap, sent } = setup('desktop');
  ta.focus();
  ta.dispatch('keydown', { key: 'Shift', keyCode: 16, isComposing: false, repeat: false });
  kbd.setMode('mobile');

  assert.deepEqual(sent, [
    { type: 'input', t: 'key', key: 'Shift', action: 'down' },
    { type: 'input', t: 'key', key: 'Shift', action: 'up' },
  ]);
  assert.equal(ta.value, '');
  assert.equal(barWrap.classList.contains('mobile'), true);
  assert.equal(barWrap.classList.contains('open'), true);

  kbd.setMode('desktop');
  assert.equal(ta.value, '\u200B');
  assert.equal(barWrap.classList.contains('mobile'), false);
  assert.equal(barWrap.classList.contains('open'), false);
});
