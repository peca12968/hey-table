const byId = id => document.getElementById(id);
const date = new Intl.DateTimeFormat('zh-TW', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Taipei', hourCycle: 'h23',
});
const search = new URLSearchParams(location.search);
const sku = search.get('sku') ?? '';
const limit = search.get('limit') ?? '25';
const after = search.get('after_id');
const query = new URLSearchParams({ sku, limit });
const endpoint = new URLSearchParams(query);
if (after !== null) endpoint.set('after_id', after);
let loading = false, source = null;

byId('sku').value = sku;
byId('limit').value = limit;
byId('first-page').href = '?' + query;
byId('first-page').hidden = after === null;

function message(id, value = '') {
  const node = byId(id);
  node.textContent = value;
  node.hidden = !value;
}

function line(row) {
  const item = document.createElement('li'), title = document.createElement('strong');
  title.textContent = row.reservation_id;
  const details = [
    `保留 ${row.held} 件 · 原 ${row.quantity} 件 · 已出貨 ${row.shipped} 件 · 已減量 ${row.released} 件`,
    row.expires_at_ms === null ? '未設期限' : '期限（台灣） ' + date.format(row.expires_at_ms),
  ];
  item.append(title, ...details.map(textContent => Object.assign(document.createElement('span'), { textContent })));
  if (row.batch_id) {
    const link = document.createElement('a');
    link.href = '/workbench/reservation-batch?' + new URLSearchParams({ batch: row.batch_id, view: 'status' });
    link.textContent = '開啟批次 ' + row.batch_id;
    item.append(link);
  }
  return item;
}

function show(report) {
  const { product, summary, reservations, next_after_id } = report;
  if (product?.sku !== sku || !Array.isArray(reservations) || !Number.isSafeInteger(report.captured_at_ms) ||
      (next_after_id !== null && (typeof next_after_id !== 'string' || !next_after_id)))
    throw new Error('Unexpected allocation response');
  const rows = reservations.map(line);
  const captured = date.format(report.captured_at_ms);
  const deadline = summary.next_expiry_at_ms === null ? '目前沒有到期時間。' :
    '最早到期（台灣） ' + date.format(summary.next_expiry_at_ms);
  byId('scope').textContent = sku + ' · 擷取時間（台灣） ' + captured;
  byId('stock').textContent = `實體 ${product.capacity} 件 · 可用 ${product.available} 件 · 保留 ${summary.held} 件`;
  byId('holds').textContent = `全 SKU 共 ${summary.reservation_count} 筆 · 無期限 ${summary.without_deadline_count} 筆、${summary.without_deadline_held} 件`;
  byId('deadline').textContent = deadline;
  byId('page-copy').textContent = rows.length ? `本頁 ${rows.length} 筆，按保留編號排序。` :
    after === null ? '目前沒有保留單。' : '目前游標後沒有保留單。可回到第一頁重新查詢。';
  byId('items').replaceChildren(...rows);
  byId('items').hidden = !rows.length;
  const next = byId('next-page');
  next.hidden = next_after_id === null;
  if (next_after_id !== null) {
    const continuation = new URLSearchParams(query);
    continuation.set('after_id', next_after_id);
    next.href = '?' + continuation;
  } else {
    next.removeAttribute('href');
  }
  byId('results').hidden = false;
}

async function load() {
  if (loading) return;
  loading = byId('refresh').disabled = true;
  message('status', '正在擷取本頁。');
  message('error');
  try {
    const response = await fetch('/inventory-allocations?' + endpoint, { cache: 'no-store', signal: AbortSignal.timeout(12_000) });
    if (response.status === 404) {
      source = null;
      byId('results').hidden = true;
      message('error', '找不到這個 SKU。');
      return;
    }
    if (!response.ok) throw new Error('Allocation query failed');
    const raw = await response.text();
    show(JSON.parse(raw));
    source = raw;
  } catch {
    message('error', source ? '暫時無法重新擷取，仍顯示上次取得的本頁結果。' : '暫時無法擷取保留來源，請再試一次。');
  } finally {
    message('status');
    loading = byId('refresh').disabled = false;
  }
}

byId('download').addEventListener('click', () => {
  if (source === null) return;
  const url = URL.createObjectURL(new Blob([source], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = 'sku-allocations.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
});

if (search.has('sku')) {
  if (!sku || !/^[0-9]{1,3}$/.test(limit) || Number(limit) < 1 || Number(limit) > 100 ||
      (after !== null && (after.length < 1 || Array.from(after).length > 80))) {
    message('error', '請輸入 SKU 並將每頁筆數設為 1 至 100，或從第一頁重新查詢。');
  } else {
    byId('refresh').hidden = false;
    byId('refresh').addEventListener('click', load);
    window.addEventListener('pageshow', event => { if (event.persisted) void load(); });
    void load();
  }
}
