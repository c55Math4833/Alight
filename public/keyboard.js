// Captures typing and forwards it to the remote page.
//
// Two explicit modes:
//   desktop - Hidden textarea. Physical keyboards send real key down/up events so held
//             keys work in games; desktop IMEs compose via compositionstart/end.
//   mobile  - Visible compose bar. Soft keyboards and mobile IMEs (Gboard, iOS 注音/拼音)
//             compose natively inside the visible field with zero sentinel/value interference,
//             then flush committed text on Send or Enter.

const SENTINEL = '​';

// Special key row for touch devices. `hold: true` keys send down on press and up on release.
const MAIN_ROW = [
  { label: 'Esc', key: 'Escape' },
  { label: 'Tab', key: 'Tab' },
  { label: 'Ctrl', mod: 'Control' },
  { label: 'Alt', mod: 'Alt' },
  { label: '⌫', key: 'Backspace', hold: true },
  { label: '␣', key: ' ', hold: true },
  { label: '←', key: 'ArrowLeft', hold: true },
  { label: '↑', key: 'ArrowUp', hold: true },
  { label: '↓', key: 'ArrowDown', hold: true },
  { label: '→', key: 'ArrowRight', hold: true },
  { label: 'Fn', toggle: 'fn' },
];
const FN_ROW = [
  ...Array.from({ length: 12 }, (_, i) => ({ label: `F${i + 1}`, key: `F${i + 1}` })),
  { label: 'Home', key: 'Home' },
  { label: 'End', key: 'End' },
  { label: 'PgUp', key: 'PageUp' },
  { label: 'PgDn', key: 'PageDown' },
  { label: 'Del', key: 'Delete' },
];

export class Keyboard {
  constructor({ textarea, keysBar, send, barWrap = null, sendBtn = null, mode = 'desktop' }) {
    this.ta = textarea;
    this.bar = keysBar;
    this.barWrap = barWrap;
    this.sendBtn = sendBtn;
    this.send = send;
    this.mode = mode === 'mobile' ? 'mobile' : 'desktop';
    this.composing = false;
    this.prevMobileValue = '';
    this.lastMobileSubmitAt = -Infinity;
    this.held = new Set();
    this.sticky = new Set();
    this.syncBar();
    this.reset();
    this.bindTextarea();
    this.bindSendButton();
    this.renderBar(false);
  }

  setMode(mode) {
    const next = mode === 'mobile' ? 'mobile' : 'desktop';
    if (next === this.mode) return;
    for (const key of this.held) this.sendKey('up', key);
    this.held.clear();
    this.composing = false;
    this.mode = next;
    this.reset();
    this.syncBar();
  }

  syncBar() {
    if (!this.barWrap) return;
    const mobile = this.mode === 'mobile';
    this.barWrap.classList.toggle('mobile', mobile);
    this.barWrap.classList.toggle('open', mobile && this.focused);
  }

  reset() {
    if (this.mode === 'mobile') {
      this.ta.value = '';
      this.prevMobileValue = '';
      return;
    }
    this.ta.value = SENTINEL;
    try {
      this.ta.setSelectionRange(1, 1);
    } catch {
      // ignore in non-DOM test doubles
    }
  }

  focus() {
    this.ta.focus({ preventScroll: true });
    this.syncBar();
  }

  blur() {
    this.ta.blur();
    this.syncBar();
  }

  get focused() {
    return typeof document !== 'undefined' && document.activeElement === this.ta;
  }

  sendKey(kind, key) {
    this.send({ type: 'input', t: 'key', key, action: kind });
  }

  // Applies one-shot Ctrl/Alt from the key row to a key press.
  pressWithSticky(key) {
    const mods = [...this.sticky];
    this.sendKey('press', [...mods, key].join('+'));
    if (mods.length) {
      this.sticky.clear();
      this.renderBar(this.fn);
    }
  }

  // Mobile mode: flush whatever is in the compose bar to the remote page, optionally
  // followed by an Enter key press (e.g. submitting a search box).
  submitMobile(withEnter = false) {
    const text = this.ta.value.replace(/[\r\n]+$/, '');
    this.composing = false;
    this.ta.value = '';
    this.prevMobileValue = '';
    if (text) this.text(text);
    if (withEnter) this.pressWithSticky('Enter');
  }

  bindSendButton() {
    if (!this.sendBtn) return;
    // Keep focus in the textarea so the soft keyboard stays open after sending.
    this.sendBtn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
    });
    this.sendBtn.addEventListener('click', (e) => {
      e.preventDefault();
      if (this.mode !== 'mobile') return;
      this.submitMobile(false);
    });
  }

  bindTextarea() {
    const ta = this.ta;

    ta.addEventListener('focus', () => {
      this.syncBar();
    });

    ta.addEventListener('keydown', (e) => {
      if (this.mode === 'mobile') {
        if (this.composing || e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead') return;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          this.lastMobileSubmitAt = performance.now();
          this.submitMobile(true);
          return;
        }
        if (e.key === 'Backspace' && ta.value === '') {
          e.preventDefault();
          this.pressWithSticky('Backspace');
          return;
        }
        // Let the mobile soft keyboard / IME handle all normal typing natively.
        return;
      }

      // Desktop mode (unchanged): forward physical keys down/up directly.
      if (e.isComposing || e.keyCode === 229 || e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead') return;
      e.preventDefault();
      if (!e.repeat) this.held.add(e.key);
      this.sendKey('down', e.key);
    });

    ta.addEventListener('keyup', (e) => {
      if (this.mode === 'mobile') return;
      if (!this.held.delete(e.key)) return;
      e.preventDefault();
      this.sendKey('up', e.key);
    });

    // Never leave keys stuck down on the remote page when focus leaves.
    ta.addEventListener('blur', () => {
      for (const key of this.held) this.sendKey('up', key);
      this.held.clear();
      this.composing = false;
      this.syncBar();
    });

    ta.addEventListener('compositionstart', () => {
      this.composing = true;
    });
    ta.addEventListener('compositionend', (e) => {
      this.composing = false;
      if (this.mode === 'mobile') {
        this.prevMobileValue = ta.value;
        return;
      }
      if (e.data) this.text(e.data);
      this.reset();
    });

    ta.addEventListener('input', (e) => {
      if (this.mode === 'mobile') {
        if (this.composing || e.isComposing) return;
        // Android Gboard often delivers Enter as insertLineBreak / insertParagraph instead of keydown('Enter').
        if (e.inputType === 'insertLineBreak' || e.inputType === 'insertParagraph') {
          if (performance.now() - this.lastMobileSubmitAt > 80) {
            this.lastMobileSubmitAt = performance.now();
            this.submitMobile(true);
          } else {
            ta.value = '';
            this.prevMobileValue = '';
          }
          return;
        }
        if (e.inputType === 'deleteContentBackward' && this.prevMobileValue === '' && ta.value === '') {
          this.pressWithSticky('Backspace');
          return;
        }
        // One-shot Ctrl/Alt from the special keys row + a single typed character (e.g. Ctrl+C).
        if (this.sticky.size && ta.value.length === 1) {
          const ch = ta.value;
          ta.value = '';
          this.prevMobileValue = '';
          this.pressWithSticky(ch);
          return;
        }
        this.prevMobileValue = ta.value;
        return;
      }

      // Desktop mode (unchanged)
      if (this.composing || e.isComposing) return;
      switch (e.inputType) {
        case 'insertText':
        case 'insertReplacementText':
          if (e.data) this.text(e.data);
          break;
        case 'insertLineBreak':
        case 'insertParagraph':
          this.pressWithSticky('Enter');
          break;
        case 'deleteContentBackward':
          this.pressWithSticky('Backspace');
          break;
        case 'deleteContentForward':
          this.pressWithSticky('Delete');
          break;
        default: {
          // Unknown input types: send whatever text appeared after the sentinel.
          const extra = this.ta.value.replace(SENTINEL, '');
          if (extra) this.text(extra);
        }
      }
      this.reset();
    });
  }

  text(text) {
    if (this.sticky.size && text.length === 1) return this.pressWithSticky(text);
    this.send({ type: 'input', t: 'text', text });
  }

  renderBar(fn) {
    this.fn = fn;
    if (!this.bar) return;
    this.bar.replaceChildren();
    for (const def of fn ? [...FN_ROW, { label: 'Fn', toggle: 'fn' }] : MAIN_ROW) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = def.label;
      if (def.mod && this.sticky.has(def.mod)) btn.classList.add('active');
      if (def.toggle && fn) btn.classList.add('active');
      // Keep focus in the textarea so the soft keyboard stays open.
      btn.addEventListener('pointerdown', (e) => {
        e.preventDefault();
        if (def.hold) this.sendKey('down', def.key);
      });
      btn.addEventListener('pointerup', (e) => {
        e.preventDefault();
        if (def.hold) return this.sendKey('up', def.key);
        if (def.toggle) return this.renderBar(!this.fn);
        if (def.mod) {
          if (this.sticky.has(def.mod)) this.sticky.delete(def.mod);
          else this.sticky.add(def.mod);
          return this.renderBar(this.fn);
        }
        this.pressWithSticky(def.key);
      });
      btn.addEventListener('pointercancel', () => def.hold && this.sendKey('up', def.key));
      this.bar.append(btn);
    }
  }
}
