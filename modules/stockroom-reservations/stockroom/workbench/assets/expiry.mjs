const byId = id => document.getElementById(id);
const formatTime = new Intl.DateTimeFormat('zh-TW', {
  dateStyle: 'medium', timeStyle: 'medium', timeZone: 'Asia/Taipei', hourCycle: 'h23',
});
const format = value => formatTime.format(value);
const validKey = /^[a-zA-Z0-9_-]{1,80}$/;
const storageKey = 'stockroom-expiry-pending/v1';

function message(id, value = '') {
  const node = byId(id);
  node.textContent = value;
  node.hidden = !value;
}

function item(text) {
  const node = document.createElement('li');
  node.textContent = text;
  return node;
}

function saveJson(value, name) {
  saveFile(new Blob([JSON.stringify(value, null, 2) + '\n'], { type: 'application/json' }), name);
}

function saveFile(file, name) {
  const href = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = href;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 500);
}

function readPending() {
  try {
    const draft = JSON.parse(sessionStorage.getItem(storageKey));
    if (!draft || typeof draft.key !== 'string' || !validKey.test(draft.key) || !Number.isInteger(draft.body?.extend_seconds) ||
        draft.body.extend_seconds < 1 || draft.body.extend_seconds > 86400 ||
        !Array.isArray(draft.body.items) || draft.body.items.length < 1 || draft.body.items.length > 100 ||
        !draft.body.items.every(row => validKey.test(row?.reservation_id ?? '') &&
          Number.isSafeInteger(row?.expected_expires_at_ms) && row.expected_expires_at_ms >= 0)) return null;
    return draft;
  } catch {
    return null;
  }
}

class RequestFailure extends Error {
  constructor(status, detail) {
    super(typeof detail === 'string' ? detail : '');
    this.status = status;
  }
}

export function startExpiry(transport = fetch) {
  const selected = new Map();
  let query, report, preview, receipt, activity;
  let pending = readPending();
  let busy = false;

  function filters() {
    const mode = byId('view').value;
    const history = mode !== 'queue';
    byId('horizon-field').hidden = byId('horizon').disabled = history;
    byId('since-field').hidden = byId('since').disabled = !history;
    byId('until-field').hidden = byId('until').disabled = mode !== 'reclaimed';
  }

  function paintControls() {
    for (const name of ['view', 'sku', 'limit', 'search', 'first', 'next', 'download', 'download-reclaims', 'receipt-key', 'lookup', 'receipt-download', 'activity-key', 'activity-limit', 'activity-search', 'activity-first', 'activity-next-renewals', 'activity-next-releases', 'activity-download']) {
      byId(name).disabled = busy;
    }
    const mode = byId('view').value;
    byId('horizon').disabled = busy || mode !== 'queue';
    byId('since').disabled = busy || mode === 'queue';
    byId('until').disabled = busy || mode !== 'reclaimed';
    const canRenew = !busy && !pending;
    for (const input of byId('rows').querySelectorAll('input')) input.disabled = !canRenew;
    for (const button of byId('rows').querySelectorAll('.activity-open')) button.disabled = busy;
    byId('seconds').disabled = !canRenew;
    byId('preview').disabled = !canRenew || !selected.size;
    byId('apply').disabled = !canRenew || !preview;
    byId('retry').disabled = busy;
    byId('recover').hidden = !pending;
    byId('review').hidden = !preview;
    message('pending-copy', pending ? '未確認送出結果 · ' + pending.key + '。可查原收據或原樣重送。' : '');
    message('selected-count', selected.size ? '已選 ' + selected.size + ' 筆' : '請勾選本頁的保留單。');
  }

  function remember(value) {
    pending = value;
    try {
      if (value) sessionStorage.setItem(storageKey, JSON.stringify(value));
      else sessionStorage.removeItem(storageKey);
    } catch {
      // The current tab can still recover by batch ID when storage is unavailable.
    }
  }

  async function requestResponse(path, init) {
    const response = await transport(path, { cache: 'no-store', signal: AbortSignal.timeout(15000), ...init });
    if (!response.ok) throw new RequestFailure(response.status, (await response.json()).detail);
    return response;
  }

  async function request(path, init) {
    return (await requestResponse(path, init)).json();
  }

  async function operation(label, action) {
    if (busy) return;
    busy = true;
    paintControls();
    message('error');
    message('status', label);
    try {
      await action();
    } catch (error) {
      const invalidDate = error instanceof RequestFailure && error.message === 'Invalid expiry history interval';
      const invalidRange = error instanceof RequestFailure && error.message === 'Invalid reclaim ledger interval';
      message('error', invalidRange ? '請確認回收起始日不晚於今天及結束日。' :
        invalidDate ? '起始日不可晚於擷取時間，請調整後查詢。' : '暫時無法完成操作。請重新查詢。');
    } finally {
      busy = false;
      message('status');
      paintControls();
    }
  }

  function entry(row, isHistory) {
    const line = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = row.reservation_id + ' · ' + row.sku;
    const deadline = document.createElement('span');
    deadline.textContent = '期限 ' + format(row.expires_at_ms);
    const details = document.createElement('span');
    details.textContent = isHistory
      ? `釋回 ${row.reclaimed} 件 · 原 ${row.quantity} 件 · 已出貨 ${row.shipped} 件 · 到期前減量 ${row.released_before_expiry} 件`
      : `仍保留 ${row.held} 件 · 已出貨 ${row.shipped} 件`;
    line.append(title, deadline, details);
    if (isHistory) {
      const recovered = document.createElement('span');
      recovered.textContent = row.reclaimed_at_ms === null ? '舊紀錄未保存實際回收時間' : '回收於 ' + format(row.reclaimed_at_ms);
      line.append(recovered);
    } else if (validKey.test(row.reservation_id)) {
      const label = document.createElement('label');
      label.className = 'expiry-select';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('aria-label', '續期 ' + row.reservation_id);
      checkbox.addEventListener('change', () => {
        if (checkbox.checked) selected.set(row.reservation_id, row);
        else selected.delete(row.reservation_id);
        preview = null;
        paintControls();
      });
      label.append(checkbox, '加入續期批次');
      line.append(label);
    }
    if (row.batch_id) line.append(document.createTextNode('原保留批號 ' + row.batch_id));
    if (validKey.test(row.reservation_id)) {
      const lookup = document.createElement('button');
      lookup.type = 'button';
      lookup.className = 'outline activity-open';
      lookup.textContent = '查看異動';
      lookup.setAttribute('aria-label', '查看異動 ' + row.reservation_id);
      lookup.onclick = async () => {
        if (busy || !byId('activity-limit').reportValidity()) return;
        byId('activity-key').value = row.reservation_id;
        await showActivity(row.reservation_id, byId('activity-limit').value);
        byId('activity-key').focus();
      };
      line.append(lookup);
    }
    return line;
  }

  function formQuery() {
    const mode = byId('view').value;
    const sku = byId('sku').value.trim();
    const params = new URLSearchParams({ limit: byId('limit').value });
    if (sku) params.set('sku', sku);
    if (mode === 'queue') params.set('within_seconds', String(Number(byId('horizon').value) * 60));
    else if (byId('since').value) params.set('since_ms', String(Date.parse(byId('since').value + 'T00:00:00+08:00')));
    if (mode === 'reclaimed' && byId('until').value) {
      const midnight = Date.parse(byId('until').value + 'T00:00:00+08:00');
      params.set('until_ms', String(midnight + 86_400_000));
    }
    return { mode, params };
  }

  async function loadPage(nextQuery, cursor = null) {
    byId('results').hidden = byId('renew').hidden = true;
    selected.clear();
    preview = null;
    report = null;
    paintControls();
    const mode = nextQuery.mode;
    const isHistory = mode !== 'queue';
    const paths = { queue: '/expiring-reservations', history: '/expired-reservations', reclaimed: '/reclaimed-reservations' };
    const path = paths[mode];
    const params = new URLSearchParams(nextQuery.params);
    if (cursor) for (const [key, value] of Object.entries(cursor)) params.set(key, String(value));
    const data = await request(path + '?' + params);
    if (!Array.isArray(data.reservations) || !Number.isSafeInteger(data.captured_at_ms) || !Number.isSafeInteger(data.through_ms)) {
      throw new Error('Invalid queue or expiry history');
    }
    const titles = { queue: '即將到期', history: '已回收紀錄', reclaimed: '依實際回收日' };
    byId('result-title').textContent = titles[mode];
    byId('scope').textContent = (nextQuery.params.get('sku') ?? '全部商品') + ' · 擷取 ' + format(data.captured_at_ms) + ' · 截止 ' + format(data.through_ms) + '（台灣）';
    byId('summary').textContent = data.reservations.length ? '本頁 ' + data.reservations.length + ' 筆' : '這個範圍目前沒有紀錄。';
    byId('reclaim-totals').hidden = byId('download-reclaims').hidden = mode !== 'reclaimed';
    if (mode === 'reclaimed') showReclaimTotals(data);
    byId('rows').replaceChildren(...data.reservations.map(row => entry(row, isHistory)));
    query = nextQuery;
    report = data;
    byId('first').hidden = cursor === null;
    byId('next').hidden = !data.next;
    byId('results').hidden = false;
    byId('renew').hidden = isHistory || !data.reservations.length;
  }

  function showReclaimTotals(data) {
    const list = data.by_sku.map(row => item(row.sku + ' · 釋回 ' + row.reclaimed + ' 件 · ' + row.reservations + ' 筆'));
    byId('sku-totals').replaceChildren(...(list.length ? list : [item('這個範圍沒有已記錄時間的回收。')]));
    const { reservations, reclaimed } = data.undated;
    message('undated-reclaims', reservations ?
      '另有 ' + reservations + ' 筆舊單，期限在此範圍內，釋回 ' + reclaimed + ' 件，實際時間缺漏。' : '');
  }

  async function loadActivity(key, limit, before = null, after = null) {
    byId('activity-result').hidden = true;
    activity = null;
    message('activity-error');
    const params = new URLSearchParams({ limit });
    if (before !== null) params.set('before_expires_at_ms', before);
    if (after !== null) params.set('after_held', after);
    let data;
    try {
      data = await request('/reservations/' + encodeURIComponent(key) + '/activity?' + params);
    } catch (error) {
      message('activity-error', error.status === 404 ? '找不到這張保留單。' : '暫時無法查詢異動。請重試。');
      return;
    }
    const { reservation, expiry } = data;
    const state = { held: '保留中', expired: '已到期', released: '已釋回', fulfilled: '已出完貨' }[reservation.state];
    const deadline = reservation.expires_at_ms === null ? '舊版保留無期限' : '期限 ' + format(reservation.expires_at_ms);
    byId('activity-summary').textContent = reservation.id + ' · ' + reservation.sku + ' · ' + state +
      ' · 原 ' + reservation.quantity + ' 件 · 已出貨 ' + reservation.shipped + ' 件 · 仍保留 ' + reservation.held + ' 件 · ' + deadline;
    message('activity-expiry', expiry ? '到期釋回 ' + expiry.reclaimed + ' 件 · ' +
      (expiry.reclaimed_at_ms === null ? '舊紀錄未保存實際回收時間' : '回收於 ' + format(expiry.reclaimed_at_ms)) : '');
    byId('activity-captured').textContent = '擷取於 ' + format(data.captured_at_ms) + '（台灣）';
    const receiptLabel = row => (row.source === 'batch' ? '批次 ' : '單筆 ') + row.receipt_id;
    const renewals = data.renewals.map(row => item(receiptLabel(row) + ' · ' +
      format(row.previous_expires_at_ms) + ' → ' + format(row.expires_at_ms)));
    const releases = data.releases.map(row => item(receiptLabel(row) + ' · 釋回 ' + row.quantity + ' 件 · 保留 ' +
      row.held_before + ' → ' + row.held_after + ' 件 · ' +
      (row.released_at_ms === null ? '舊收據未保存時間' : format(row.released_at_ms))));
    byId('activity-renewals').replaceChildren(...(renewals.length ? renewals : [item('本頁沒有續期紀錄。')]));
    byId('activity-releases').replaceChildren(...(releases.length ? releases : [item('本頁沒有減量紀錄。')]));
    byId('activity-next-renewals').hidden = data.next_before_expires_at_ms === null;
    byId('activity-next-releases').hidden = data.next_after_held === null;
    byId('activity-first').hidden = before === null && after === null;
    byId('activity-result').hidden = false;
    activity = { key, limit, before, after, data };
  }

  function showActivity(key, limit, before = null, after = null) {
    return operation('正在查詢保留單異動…', () => loadActivity(key, limit, before, after));
  }

  function displayReceipt(value) {
    const rows = value.items.map(row => item(row.reservation_id + ' · ' + format(row.previous_expires_at_ms) + ' → ' + format(row.expires_at_ms)));
    byId('receipt-heading').textContent = '續期批號 ' + value.batch_id;
    byId('receipt-items').replaceChildren(...rows);
    byId('receipt-key').value = value.batch_id;
    byId('receipt').hidden = false;
    receipt = value;
  }

  function renewalError(error) {
    if (!(error instanceof RequestFailure)) return '暫時無法確認續期。請用同一批號查回收據或原樣重送。';
    const separator = error.message.indexOf(':');
    const key = separator < 0 ? '' : error.message.slice(0, separator) + '。';
    if (error.status === 404) return key + '找不到保留單，請重新查詢。';
    if (error.status === 409) return key + '期限或保留狀態已變，整批未續期。請核對最新清單。';
    if (error.status === 422) return '續期資料有誤，請重新查詢後預覽。';
    return '暫時無法確認續期。請用同一批號查回收據或原樣重送。';
  }

  async function submitPending() {
    const draft = pending;
    try {
      const result = await request('/renewal-batches', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': draft.key },
        body: JSON.stringify(draft.body),
      });
      displayReceipt(result);
      remember(null);
    } catch (error) {
      if (error instanceof RequestFailure && [404, 409, 422].includes(error.status)) {
        remember(null);
        if (query) {
          try { await loadPage(query); } catch { /* Refresh remains available. */ }
        }
      }
      message('error', renewalError(error));
      return;
    }
    if (query) {
      try { await loadPage(query); } catch { message('error', '續期已完成。重新查詢可更新清單。'); }
    }
  }

  byId('view').addEventListener('change', filters);
  byId('query').addEventListener('submit', event => {
    event.preventDefault();
    operation('正在擷取保留單…', () => loadPage(formQuery()));
  });
  byId('first').onclick = () => operation('正在回到第一頁…', () => loadPage(query));
  byId('next').onclick = () => operation('正在擷取下一頁…', () => loadPage(query, report.next));
  byId('download').onclick = () => {
    const files = { queue: 'expiry-queue.json', history: 'expiry-history.json', reclaimed: 'reclaim-ledger.json' };
    saveJson(report, files[query.mode]);
  };
  byId('download-reclaims').onclick = () => operation('正在匯出此範圍所有已記錄時間的回收…', async () => {
    const params = new URLSearchParams(query.params);
    params.delete('limit');
    params.set('through_ms', String(report.through_ms));
    try {
      const response = await requestResponse('/reclaimed-reservations.csv?' + params);
      if (!response.headers.get('Content-Type')?.startsWith('text/csv')) throw new Error('Expected CSV');
      saveFile(await response.blob(), 'reclaim-ledger.csv');
    } catch (error) {
      if (error.message !== 'Reclaim CSV exceeds the row limit') throw error;
      message('error', '此範圍超過 10,000 筆。請縮短日期範圍或指定 SKU 後再匯出。');
    }
  });
  byId('seconds').addEventListener('input', () => {
    preview = null;
    paintControls();
  });
  byId('renew-form').addEventListener('submit', event => {
    event.preventDefault();
    const extend_seconds = Number(byId('seconds').value);
    const items = [...selected.values()].map(row => ({
      reservation_id: row.reservation_id, expected_expires_at_ms: row.expires_at_ms,
    }));
    if (!items.length || pending || busy) return;
    preview = { extend_seconds, items };
    byId('preview-items').replaceChildren(...items.map(row => item(row.reservation_id + ' · ' +
      format(row.expected_expires_at_ms) + ' → ' + format(row.expected_expires_at_ms + extend_seconds * 1000))));
    paintControls();
  });
  byId('apply').onclick = () => {
    if (!preview || pending || busy) return;
    const draft = { key: 'renew-' + crypto.randomUUID(), body: preview };
    preview = null;
    remember(draft);
    byId('receipt-key').value = draft.key;
    operation('正在確認續期…', submitPending);
  };
  byId('retry').onclick = () => operation('正在原樣重送…', submitPending);
  byId('receipt-form').addEventListener('submit', event => {
    event.preventDefault();
    const key = byId('receipt-key').value.trim();
    operation('正在查回收據…', async () => {
      byId('receipt').hidden = true;
      try {
        const result = await request('/renewal-batches/' + encodeURIComponent(key));
        displayReceipt(result);
        if (pending?.key === key) remember(null);
      } catch (error) {
        message('error', error.status === 404 ? '這個批號目前沒有收據。' : '暫時無法查回收據。');
      }
    });
  });
  byId('activity-form').addEventListener('submit', event => {
    event.preventDefault();
    const key = byId('activity-key').value.trim();
    if (!validKey.test(key)) {
      byId('activity-result').hidden = true;
      message('activity-error', '請輸入 1 到 80 位英數字、底線或連字號。');
      return;
    }
    showActivity(key, byId('activity-limit').value);
  });
  byId('activity-first').onclick = () => showActivity(activity.key, activity.limit);
  byId('activity-next-renewals').onclick = () => showActivity(activity.key, activity.limit,
    activity.data.next_before_expires_at_ms, activity.after);
  byId('activity-next-releases').onclick = () => showActivity(activity.key, activity.limit,
    activity.before, activity.data.next_after_held);
  byId('activity-download').onclick = () => saveJson(activity.data, 'reservation-' + activity.key + '-activity.json');
  byId('receipt-download').onclick = () => saveJson(receipt, 'renewal-' + receipt.batch_id + '.json');
  if (pending) byId('receipt-key').value = pending.key;
  filters();
  const reload = () => operation('正在擷取保留單…', () => loadPage(formQuery()));
  reload();
  return { reload };
}

if (document.documentElement.dataset.mode !== 'demo') startExpiry();
