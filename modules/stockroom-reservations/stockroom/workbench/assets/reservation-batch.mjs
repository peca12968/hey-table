const byId = id => document.getElementById(id);
const form = byId('draft-form'), batch = byId('batch'), itemsField = byId('items');
const endpoint = '/reservation-batches';
const pendingKey = 'stockroom.reservation-batch.pending.v1';
const validBatch = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,80}$/.test(value);
const time = new Intl.DateTimeFormat('zh-TW', {
  timeZone: 'Asia/Taipei', dateStyle: 'medium', timeStyle: 'medium', hourCycle: 'h23',
});
const states = { held: '保留中', released: '已釋回', expired: '已到期', fulfilled: '已全數出貨' };
let pending = readPending(), preview = null, receipt = null, busy = false, retryable = false;
let statusOpen = false, snapshot = null, baseline = null;

function validItems(items) {
  return Array.isArray(items) && items.length >= 1 && items.length <= 100 &&
    items.every(row => typeof row?.sku === 'string' && row.sku.length > 0 &&
      Array.from(row.sku).length <= 80 && !/[\r\n]/.test(row.sku) &&
      Number.isSafeInteger(row.quantity) && row.quantity >= 1 && row.quantity <= 1_000_000) &&
    new Set(items.map(row => row.sku)).size === items.length;
}

function parseItems(value) {
  return value.split(/\r?\n/).filter(line => line.trim()).map(line => {
    const separator = Math.max(line.lastIndexOf(','), line.lastIndexOf('\t'));
    const quantity = line.slice(separator + 1).trim();
    return { sku: separator < 0 ? '' : line.slice(0, separator).trim(),
      quantity: /^\d+$/.test(quantity) ? Number(quantity) : NaN };
  });
}

function readPending() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingKey));
    if (validBatch(saved?.batch) && validItems(saved.items)) return saved;
  } catch {}
  return null;
}

function persist() {
  try {
    if (pending) sessionStorage.setItem(pendingKey, JSON.stringify(pending));
    else sessionStorage.removeItem(pendingKey);
    return true;
  } catch { return false; }
}

function sameItems(a, b) {
  if (!validItems(a) || a.length !== b.length) return false;
  const bySku = new Map(a.map(row => [row.sku, row.quantity]));
  return b.every(({ sku, quantity }) => bySku.get(sku) === quantity);
}

async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', signal: AbortSignal.timeout(12_000), ...options });
  if (!response.ok) throw Object.assign(new Error('Stockroom request failed'), { status: response.status });
  return response.json();
}

function post(path, items, key) {
  return request(path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(key && { 'Idempotency-Key': key }) },
    body: JSON.stringify({ items }) });
}

function message(kind, text = '') {
  const node = byId(kind);
  node.textContent = text;
  node.hidden = !text;
}

function list(target, texts) {
  byId(target).replaceChildren(...texts.map(text => Object.assign(document.createElement('li'), { textContent: text })));
}

const quantities = ({ sku, quantity }) => sku + ' · 申請 ' + quantity + ' 件';

function render() {
  byId('draft-fields').disabled = busy || pending !== null;
  byId('preview').hidden = !preview || !!pending;
  byId('reserve').disabled = busy || !preview?.can_reserve;
  byId('recovery').hidden = !pending;
  byId('recover').disabled = byId('retry').disabled = busy;
  byId('retry').hidden = !retryable;
  byId('receipt').hidden = !receipt;
  byId('batch-status').hidden = !receipt || !statusOpen;
  byId('batch-status-snapshot').hidden = !snapshot;
  byId('download-batch-status').hidden = !snapshot;
  byId('load-batch-status').disabled = byId('refresh-batch-status').disabled = busy;
  byId('status-comparison').hidden = !snapshot;
  byId('comparison-file').disabled = byId('clear-comparison').disabled = busy;
  byId('clear-comparison').hidden = !baseline;
  if (pending) {
    byId('pending-batch').textContent = '訂單批號 ' + pending.batch;
    list('pending-items', pending.items.map(quantities));
  }
  if (preview) {
    byId('captured').textContent = '擷取時間（台灣）' + time.format(preview.captured_at_ms);
    byId('preview-status').textContent = preview.can_reserve ?
      '各品項庫存足夠。確認時會再核對。' : '請修正缺貨或找不到的品項，再核對庫存。';
    list('preview-items', preview.items.map(row => quantities(row) + ' · ' +
      (row.available === null ? '找不到 SKU' : '可用 ' + row.available + ' 件' + (row.shortfall ? ' · 缺 ' + row.shortfall + ' 件' : ''))));
  }
}

function selectBatch(value, view) {
  batch.value = value;
  history.replaceState(null, '', location.pathname + '?' + new URLSearchParams({ batch: value, ...(view && { view }) }));
}

async function capture(items) {
  const view = await post(endpoint + '/preview', items);
  if (!sameItems(view.items, items)) throw new Error('Unexpected reservation preview');
  preview = view;
}

async function findReceipt(key) {
  try { return await request(endpoint + '/' + encodeURIComponent(key)); }
  catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function displayReceipt(result, key) {
  if (result.batch_id !== key || !validItems(result.items)) throw new Error('Unexpected reservation receipt');
  byId('receipt-batch').textContent = '訂單批號 ' + result.batch_id;
  byId('receipt-deadline').textContent = '初始保留期限（台灣）' + time.format(result.expires_at_ms);
  list('receipt-items', result.items.map(row => row.sku + ' · 已保留 ' + row.quantity + ' 件 · 保留單號 ' + row.id));
  receipt = result;
}

function clearResults() {
  receipt = preview = snapshot = baseline = null;
  statusOpen = false;
  message('batch-status-alert');
  message('comparison-alert');
  byId('comparison-result').hidden = true;
}

function statusProducts(view, original) {
  if (view?.batch_id !== original.batch_id || view.initial_expires_at_ms !== original.expires_at_ms ||
      !sameItems(view.items, original.items)) throw new Error('Unexpected reservation snapshot');
  const ids = new Map(original.items.map(row => [row.sku, row.id]));
  const products = new Map(view.products.map(row => [row.sku, row]));
  if (products.size !== view.items.length || products.size !== view.products.length ||
      view.items.some(row => !products.has(row.sku) || row.id !== ids.get(row.sku) || !Object.hasOwn(states, row.state)))
    throw new Error('Unexpected reservation item snapshot');
  return products;
}

function statusItem(label, lines) {
  const item = document.createElement('li'), title = document.createElement('strong');
  title.textContent = label;
  item.append(title, ...lines.map(textContent => Object.assign(document.createElement('span'), { textContent })));
  return item;
}

function deadline(ms) {
  return ms === null ? '未設期限' : time.format(ms);
}

function statusRows(view, original) {
  const products = statusProducts(view, original);
  return view.items.map(row => {
    const product = products.get(row.sku);
    const lines = [
      `保留 ${row.held} 件 · 已出貨 ${row.shipped} 件 · 已釋回 ${row.returned} 件`,
      row.expires_at_ms === null ? '未設期限' : '最新期限（台灣）' + deadline(row.expires_at_ms),
      `SKU 庫存可用 ${product.available} 件 · 實體 ${product.capacity} 件`,
    ];
    const item = statusItem(row.sku + ' · ' + states[row.state], lines);
    const link = document.createElement('a');
    link.href = '/workbench/sku-allocations?' + new URLSearchParams({ sku: row.sku });
    link.textContent = '查看 ' + row.sku + ' 的保留來源';
    item.append(link);
    return item;
  });
}

const count = value => Number.isSafeInteger(value) && value >= 0;
const timestamp = value => count(value) && value <= 8_640_000_000_000_000;
const optionalTime = value => value === null || timestamp(value);
const signed = n => n > 0 ? '+' + n : String(n);
const progressLabels = { held: '保留', shipped: '已出貨', returned: '已釋回' };

function comparisonProducts(view) {
  const products = statusProducts(view, receipt);
  if (!timestamp(view.captured_at_ms) || !optionalTime(view.cancelled_at_ms) ||
      view.items.some(row => !optionalTime(row.expires_at_ms) ||
        ![row.held, row.shipped, row.returned].every(count) ||
        row.held + row.shipped + row.returned !== row.quantity) ||
      [...products.values()].some(row => !count(row.available) || !count(row.capacity) || row.available > row.capacity))
    throw new Error('Invalid snapshot quantities or times');
  return products;
}

function compareSnapshots(earlier, later) {
  const before = comparisonProducts(earlier), after = comparisonProducts(later);
  if (earlier.captured_at_ms > later.captured_at_ms)
    throw new RangeError('匯入快照比目前快照新，請先重新擷取現況。');

  const fields = Object.keys(progressLabels), delta = { held: 0, shipped: 0, returned: 0 };
  const originals = new Map(earlier.items.map(item => [item.sku, item]));
  const rows = [];
  for (const item of later.items) {
    const previous = originals.get(item.sku);
    const lines = fields.filter(field => item[field] !== previous[field]).map(field => {
      const change = item[field] - previous[field];
      delta[field] += change;
      return `${progressLabels[field]} ${previous[field]} → ${item[field]} 件（${signed(change)}）`;
    });
    if (item.state !== previous.state) lines.push(states[previous.state] + ' → ' + states[item.state]);
    if (item.expires_at_ms !== previous.expires_at_ms)
      lines.push('期限（台灣）' + deadline(previous.expires_at_ms) + ' → ' + deadline(item.expires_at_ms));
    for (const [field, label] of [['available', 'SKU 全庫可用'], ['capacity', 'SKU 全庫實體']]) {
      const was = before.get(item.sku)[field], now = after.get(item.sku)[field];
      if (was !== now) lines.push(`${label} ${was} → ${now} 件（${signed(now - was)}）`);
    }
    if (lines.length) rows.push(statusItem(item.sku, lines));
  }
  const cancellation = earlier.cancelled_at_ms !== later.cancelled_at_ms;
  if (earlier.captured_at_ms === later.captured_at_ms && (rows.length || cancellation))
    throw new RangeError('兩份快照的擷取毫秒相同但內容不同，請重新擷取再比對。');
  const summary = rows.length || cancellation
    ? fields.map(field => progressLabels[field] + ' ' + signed(delta[field]) + ' 件').join(' · ')
    : '同批次在兩份快照間沒有變動。';
  return { rows, summary: summary + (cancellation ? ' · 整批取消紀錄有變動' : '') };
}

function displayComparison(earlier, { rows, summary }) {
  const precise = ms => time.format(ms) + '.' + String(ms % 1000).padStart(3, '0');
  byId('comparison-times').textContent = '擷取時間（台灣） ' + precise(earlier.captured_at_ms) +
    ' → ' + precise(snapshot.captured_at_ms);
  byId('comparison-summary').textContent = summary;
  const items = byId('comparison-items');
  items.replaceChildren(...rows);
  items.hidden = !rows.length;
  byId('comparison-result').hidden = false;
  message('comparison-alert');
}

function refreshComparison() {
  if (!baseline) return;
  try { displayComparison(baseline, compareSnapshots(baseline, snapshot)); }
  catch (error) {
    byId('comparison-result').hidden = true;
    message('comparison-alert', error instanceof RangeError ? error.message : '目前快照暫時無法比對。');
  }
}

async function loadBatchStatus(original) {
  statusOpen = true;
  selectBatch(original.batch_id, 'status');
  message('batch-status-alert');
  render();
  try {
    const view = await request(endpoint + '/' + encodeURIComponent(original.batch_id) + '/status');
    if (receipt !== original) return;
    const rows = statusRows(view, original);
    const captured = time.format(view.captured_at_ms);
    const total = field => view.items.reduce((sum, row) => sum + row[field], 0);
    const cancelled = view.cancelled_at_ms === null ? '' : ' · 整批取消於 ' + time.format(view.cancelled_at_ms);
    byId('batch-captured').textContent = '擷取時間（台灣）' + captured;
    byId('batch-summary').textContent = `保留 ${total('held')} 件 · 已出貨 ${total('shipped')} 件 · 已釋回 ${total('returned')} 件` + cancelled;
    byId('batch-status-items').replaceChildren(...rows);
    snapshot = view;
    refreshComparison();
  } catch {
    if (receipt !== original) return;
    message('batch-status-alert', snapshot ? '暫時無法重新擷取，目前顯示上次取得的現況。' : '暫時無法讀取批次現況，請再試一次。');
  }
}

async function run(action) {
  if (busy) return;
  busy = true;
  message('status');
  message('error');
  render();
  try { await action(); }
  catch { message('error', '暫時無法讀取結果，請再試一次。'); }
  finally { busy = false; render(); }
}

function clearPending() {
  pending = null;
  retryable = false;
  persist();
}

function accept(result, operation, success) {
  if (!sameItems(result.items, operation.items)) {
    clearPending();
    preview = null;
    message('error', '此批號已有不同品項的收據。請更換批號或查詢原收據。');
    return;
  }
  displayReceipt(result, operation.batch);
  clearPending();
  preview = null;
  message('status', success);
}

async function send() {
  const operation = pending;
  retryable = false;
  const saved = persist();
  try {
    accept(await post(endpoint, operation.items, operation.batch), operation, '已確認整批保留，收據可供查詢。');
  } catch (error) {
    if ([404, 409, 422].includes(error.status)) {
      const existing = await findReceipt(operation.batch);
      if (existing) {
        accept(existing, operation, '已查回原保留批次。');
        return;
      }
      clearPending();
      preview = null;
      await capture(operation.items);
      message('error', '整批未保留。已擷取最新庫存，請重新核對。');
      return;
    }
    message('error', '尚未收到保留結果。請先查回原批次。' + (saved ? '' : '此分頁無法暫存，請保持開啟。'));
  }
}

async function lookup(openStatus = false) {
  const key = batch.value;
  if (!validBatch(key)) { batch.reportValidity(); return; }
  await run(async () => {
    selectBatch(key);
    clearResults();
    const existing = await findReceipt(key);
    if (existing) {
      displayReceipt(existing, key);
      if (openStatus) await loadBatchStatus(existing);
    }
    else message('error', '找不到這個批號的保留收據。');
  });
}

form.addEventListener('input', () => {
  clearResults();
  message('status');
  message('error');
  render();
});
form.addEventListener('submit', event => {
  event.preventDefault();
  if (busy || pending) return;
  const items = parseItems(itemsField.value);
  if (!validBatch(batch.value) || !validItems(items)) {
    message('error', '請核對 SKU 與件數。SKU 不可重複，每項須為 1 至 1,000,000 件。');
    return;
  }
  void run(async () => {
    clearResults();
    await capture(items);
  });
});
byId('lookup').addEventListener('click', () => lookup());
byId('reserve').addEventListener('click', () => {
  const items = parseItems(itemsField.value), key = batch.value;
  if (busy || pending || !preview?.can_reserve || !validBatch(key) || !sameItems(preview.items, items)) return;
  pending = { batch: key, items };
  selectBatch(key);
  void run(send);
});
byId('recover').addEventListener('click', () => {
  if (!pending) return;
  void run(async () => {
    retryable = false;
    const existing = await findReceipt(pending.batch);
    if (existing) accept(existing, pending, '已查回原保留批次。');
    else {
      retryable = true;
      message('status', '查無此批次收據，可重送原品項並重新核對庫存。');
    }
  });
});
byId('retry').addEventListener('click', () => { if (pending && retryable) void run(send); });
function downloadJson(data, suffix) {
  const blob = new Blob([JSON.stringify(data, null, 2) + '\n'], { type: 'application/json' });
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url;
  link.download = data.batch_id + '-' + suffix + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
byId('download').addEventListener('click', () => { if (receipt) downloadJson(receipt, 'reservation'); });
byId('download-batch-status').addEventListener('click', () => { if (snapshot) downloadJson(snapshot, 'status'); });
byId('comparison-file').addEventListener('change', event => {
  const file = event.currentTarget.files[0];
  const original = receipt;
  event.currentTarget.value = '';
  if (!snapshot || !file) return;
  void run(async () => {
    try {
      if (file.size > 256 * 1024) throw new RangeError('現況 JSON 必須小於或等於 256 KB。');
      const candidate = JSON.parse(await file.text());
      if (receipt !== original) return;
      const result = compareSnapshots(candidate, snapshot);
      baseline = candidate;
      displayComparison(candidate, result);
    } catch (error) {
      if (receipt !== original) return;
      const fallback = '無法匯入，請選擇同批次且欄位完整的現況 JSON。';
      message('comparison-alert', error instanceof RangeError ? error.message : fallback);
    }
  });
});
byId('clear-comparison').addEventListener('click', () => {
  baseline = null;
  byId('comparison-result').hidden = true;
  message('comparison-alert');
  render();
});
const refreshStatus = () => { if (receipt) void run(() => loadBatchStatus(receipt)); };
byId('load-batch-status').addEventListener('click', refreshStatus);
byId('refresh-batch-status').addEventListener('click', refreshStatus);

const query = new URLSearchParams(location.search), requested = query.get('batch');
if (pending) {
  selectBatch(pending.batch);
  itemsField.value = pending.items.map(row => row.sku + ',' + row.quantity).join('\n');
  message('status', '先查回尚待確認的保留批次。');
  render();
} else if (validBatch(requested)) {
  batch.value = requested;
  void lookup(query.get('view') === 'status');
}
