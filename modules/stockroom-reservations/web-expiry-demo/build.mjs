import assert from 'node:assert/strict';
import { copyFile, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const source = resolve(here, '../stockroom');
const [output, commit] = process.argv.slice(2);
assert.ok(output && /^[a-f0-9]{40}$/.test(commit ?? ''), 'Provide destination and full Git SHA');
const target = resolve(output);
if (process.platform === 'win32') {
  for (const path of [here, await realpath(resolve(target, '..'))]) assert.match(path, /^F:\\/i);
}
await mkdir(join(target, 'assets'), { recursive: true });
const html = (await readFile(join(source, 'workbench', 'expiry.html'), 'utf8'))
  .replace('<html lang="zh-Hant">', '<html lang="zh-Hant" data-mode="demo">')
  .replace('href="/workbench/assets/workbench.css"', 'href="./assets/workbench.css"')
  .replace('src="/workbench/assets/expiry.mjs"', 'src="./demo.mjs"')
  .replace('<p class="meta" id="related"><a href="/workbench/sku-allocations">查 SKU 保留來源</a></p>',
    '<p class="meta" id="related"><a href="https://peca-github-demo.peca12968.chatgpt.site/#projects">GitHub Demo 工作台</a></p>')
  .replace('<main class="shell">', `<main class="shell">
    <section class="panel" id="demo-controls" aria-labelledby="demo-title" hidden>
      <h2 id="demo-title">試玩資料</h2>
      <p class="meta">使用合成庫存與目前分頁的 SQLite。可前進時間或模擬其他店員更新期限。</p>
      <p id="demo-clock"></p>
      <div class="actions">
        <button id="advance-demo" type="button" class="outline">前進 2 分鐘</button>
        <button id="other-renewal" type="button" class="outline">模擬另一位店員續期</button>
      </div>
      <p id="demo-notice" role="status"></p>
    </section>`);
assert.match(html, /data-mode="demo"[\s\S]*id="demo-controls"/);
await writeFile(join(target, 'index.html'), html);
for (const name of ['expiry.mjs', 'workbench.css']) {
  await copyFile(join(source, 'workbench', 'assets', name), join(target, 'assets', name));
}
await copyFile(join(source, 'store.py'), join(target, 'store.py'));
for (const name of ['demo.py', 'demo.mjs']) await copyFile(join(here, name), join(target, name));
await writeFile(join(target, 'build.json'), JSON.stringify({ repository: 'hey-table', commit }) + '\n');
