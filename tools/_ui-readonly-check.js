// 只读验收：线上教师端页面渲染检查（不做任何写操作）
// 用法: node tools/_ui-readonly-check.js https://points.aizqxx.top/teacher
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const PORT = 9341;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const url = process.argv[2];
const LOG = path.join(__dirname, '_readonly.out');
fs.writeFileSync(LOG, '');
const show = (t, v) => fs.appendFileSync(LOG, t + ' ' + (typeof v === 'string' ? v : JSON.stringify(v)) + '\n');
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
let msgId = 0;
function mk(ws) {
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  return (method, params) => new Promise((res) => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params: params || {} })); });
}
async function ev(send, expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception || {}).description;
  return r.result && r.result.result ? r.result.result.value : undefined;
}
(async () => {
  const child = spawn(EDGE, ['--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_ro'), '--no-first-run', '--disable-gpu',
    '--window-size=1200,900', url], { stdio: 'ignore' });
  let list = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    try { list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
      if (list.some((t) => t.type === 'page' && t.url.startsWith('http'))) break; } catch (e) {}
  }
  const page = list.find((t) => t.type === 'page' && t.url.startsWith('http'));
  if (!page) { show('NO PAGE', url); child.kill(); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const send = mk(ws);
  await send('Runtime.enable'); await send('Page.enable');
  await sleep(parseInt(process.argv[3] || '3000'));

  show('页面:', await ev(send, `document.title + ' @ ' + location.host`));
  show('渲染:', await ev(send, `JSON.stringify({
    classOptions: document.getElementById('classFilter').options.length,
    classPicked: document.getElementById('classFilter').selectedOptions[0] ? document.getElementById('classFilter').selectedOptions[0].text : null,
    rows: document.querySelectorAll('#studentTableBody tr').length,
    chips: document.querySelectorAll('#reasonChips .chip').length,
    chipsNeg: document.querySelectorAll('#reasonChips .chip.neg').length,
    noteInput: !!document.getElementById('noteInput'),
    batchButtons: document.querySelectorAll('.batch-bar button').length,
    rowCheckboxes: document.querySelectorAll('#studentTableBody input[type=checkbox]').length,
    jsError: window.__err || null
  })`));
  show('控制台报错:', await ev(send, `(window.__errors||[]).join(' | ') || '无'`));

  ws.close(); try { child.kill(); } catch (e) {}
  await sleep(300); process.exit(0);
})();
