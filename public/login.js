import { applyI18n, getLangSetting, setLangSetting, t } from './lib/i18n.js';

const form = document.getElementById('login');
const error = document.getElementById('error');
const langSelect = document.getElementById('login-lang');

function renderLang() {
  applyI18n();
  document.title = t('login.title');
  if (langSelect) langSelect.value = getLangSetting();
}

renderLang();
langSelect?.addEventListener('change', () => {
  setLangSetting(langSelect.value);
  renderLang();
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = form.querySelector('button');
  button.disabled = true;
  error.hidden = true;
  try {
    const res = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: form.password.value }),
    });
    if (res.ok) {
      location.replace('/');
      return;
    }
    const body = await res.json().catch(() => ({}));
    error.textContent = res.status === 429
      ? t('login.err.rate', { min: Math.ceil((body.retryAfter ?? 60) / 60) })
      : t('login.err.invalid');
    error.hidden = false;
    form.password.select();
  } catch {
    error.textContent = t('login.err.network');
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});
