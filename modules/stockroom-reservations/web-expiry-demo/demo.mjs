import { startExpiry } from './assets/expiry.mjs';
import { loadPyodide } from '/transfer-clock/runtime/pyodide.mjs';

const storageKey = 'stockroom-expiry-demo/v1';
const controls = document.querySelector('#demo-controls');
const notice = document.querySelector('#demo-notice');
const clock = document.querySelector('#demo-clock');
const time = new Intl.DateTimeFormat('zh-TW', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Taipei', hourCycle: 'h23',
});

async function textFile(name) {
  const response = await fetch(new URL(name, import.meta.url));
  if (!response.ok) throw new Error('無法載入示範程式。');
  return await response.text();
}

function previous() {
  try { return sessionStorage.getItem(storageKey) ?? ''; }
  catch { return ''; }
}

async function run() {
  const [python, storeSource, demoSource] = await Promise.all([
    loadPyodide({ indexURL: '/transfer-clock/runtime/' }), textFile('store.py'), textFile('demo.py'),
  ]);
  python.FS.writeFile('/home/pyodide/store.py', storeSource);
  python.globals.set('demo_snapshot', previous());
  python.runPython(demoSource + '\ninitialize(demo_snapshot)');

  function persist() {
    const state = python.runPython('snapshot()');
    try { sessionStorage.setItem(storageKey, state); } catch { /* The open tab remains usable. */ }
    clock.textContent = '演練時間 ' + time.format(JSON.parse(state).now * 1000) + '（台灣）';
  }

  function transport(path, init = {}) {
    const url = new URL(path, location.origin);
    python.globals.set('demo_request', JSON.stringify({
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      method: init.method ?? 'GET',
      key: init.headers?.['Idempotency-Key'],
      body: init.body ? JSON.parse(init.body) : undefined,
    }));
    const { status, body } = JSON.parse(python.runPython('run_request(demo_request)'));
    persist();
    if (status === 200 && url.pathname === '/reclaimed-reservations.csv') {
      return new Response(body, { status, headers: { 'Content-Type': 'text/csv; charset=utf-8' } });
    }
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  }

  const page = startExpiry(transport);
  const advance = controls.querySelector('#advance-demo');
  const other = controls.querySelector('#other-renewal');
  advance.onclick = async () => {
    const response = transport('/demo/advance');
    if (response.ok) {
      notice.textContent = '演練時間已前進，可切到已回收紀錄查詢。';
      await page.reload();
    }
  };
  other.onclick = async () => {
    const response = transport('/demo/other-renewal');
    const body = await response.json();
    notice.textContent = response.ok
      ? '同事已更新 ' + body.reservation_id + '。目前畫面保留原查詢結果，可用原預覽核對期限衝突。'
      : body.detail;
  };
  persist();
  controls.hidden = false;
}

run().catch(() => {
  document.querySelector('#status').hidden = true;
  const error = document.querySelector('#error');
  error.textContent = '無法載入 Stockroom 演練，請重新整理再試。';
  error.hidden = false;
});
