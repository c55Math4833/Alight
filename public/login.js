const form = document.getElementById('login');
const error = document.getElementById('error');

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
      ? `嘗試次數過多，請 ${Math.ceil((body.retryAfter ?? 60) / 60)} 分鐘後再試`
      : '密碼錯誤';
    error.hidden = false;
    form.password.select();
  } catch {
    error.textContent = '無法連線到伺服器';
    error.hidden = false;
  } finally {
    button.disabled = false;
  }
});
