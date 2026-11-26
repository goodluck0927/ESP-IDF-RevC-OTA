const health = document.querySelector('#health');
const checked = document.querySelector('#checked');

async function refresh() {
  let ok = false;
  try {
    const response = await fetch('/api/backend-health', { signal: AbortSignal.timeout(5500) });
    ok = response.ok && (await response.json()).status === 'ok';
  } catch {
    ok = false;
  }
  health.textContent = ok ? '可用' : '暂不可用';
  health.dataset.status = ok ? 'ok' : 'unavailable';
  checked.textContent = `上次检查 ${new Date().toLocaleTimeString()}`;
  window.setTimeout(refresh, 10000);
}

refresh();
