import assert from 'node:assert/strict';
import test from 'node:test';
import { detectLocale, MESSAGES, setLangSetting, t } from '../public/lib/i18n.js';

test('detectLocale maps browser languages to zh-TW, zh-CN, or en', () => {
  assert.equal(detectLocale(['zh-TW', 'en-US']), 'zh-TW');
  assert.equal(detectLocale(['zh-Hant-TW']), 'zh-TW');
  assert.equal(detectLocale(['zh-HK']), 'zh-TW');
  assert.equal(detectLocale(['zh-CN', 'en']), 'zh-CN');
  assert.equal(detectLocale(['zh-Hans']), 'zh-CN');
  assert.equal(detectLocale(['zh-SG']), 'zh-CN');
  assert.equal(detectLocale(['en-US']), 'en');
  assert.equal(detectLocale(['ja-JP']), 'en');
  assert.equal(detectLocale([]), 'en');
});

test('all three locales have identical key coverage', () => {
  const tw = Object.keys(MESSAGES['zh-TW']).sort();
  const cn = Object.keys(MESSAGES['zh-CN']).sort();
  const en = Object.keys(MESSAGES.en).sort();
  assert.deepEqual(cn, tw, 'zh-CN keys match zh-TW');
  assert.deepEqual(en, tw, 'en keys match zh-TW');
});

test('setLangSetting switches locale and t interpolates variables', () => {
  setLangSetting('en');
  assert.equal(t('nav.mode.stream'), 'Stream');
  assert.equal(t('conn.open.ms', { ms: 42 }), 'Connected · 42 ms');

  setLangSetting('zh-CN');
  assert.equal(t('nav.mode.mirror'), '镜像');
  assert.equal(t('login.err.rate', { min: 5 }), '尝试次数过多，请 5 分钟后再试');

  setLangSetting('zh-TW');
  assert.equal(t('nav.mode.mirror'), '鏡像');
});
