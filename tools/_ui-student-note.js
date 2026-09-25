// 无头 Edge CDP 验收：学生端「我的积分」明细里能看到老师写的批注
// 用法: node tools/_ui-student-note.js http://127.0.0.1:3099/student 曹伊涵
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const PORT = 9340;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const url = process.argv[2];
const who = process.argv[3] || '';
const LOG = path.join(__dirname, '_student-note.out');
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
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_stu'), '--no-first-run', '--disable-gpu',
    '--window-size=1200,900', url], { stdio: 'ignore' });
  let list = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    try { list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
      if (list.some((t) => t.type === 'page' && t.url.includes('3099'))) break; } catch (e) {}
  }
  const page = list.find((t) => t.type === 'page' && t.url.startsWith('http'));
  if (!page) { show('NO PAGE', ''); child.kill(); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const send = mk(ws);
  await send('Runtime.enable'); await send('Page.enable');
  await sleep(1200);

  show('1a) 填表点登录:', await ev(send, `(function(){
    document.getElementById('studentName').value = ${JSON.stringify(who)};
    document.getElementById('password').value = '123456';
    login();
    return 'clicked';
  })()`));
  await sleep(2500);
  show('1b) 登录后地址:', await ev(send, `location.pathname + ' | ' + (document.getElementById('studentName') ? 'login页' : 'dashboard')`));

  show('2) 明细前3条:', await ev(send, `(function(){
    var out = [];
    document.querySelectorAll('#transactionList .tx-item').forEach(function(el, i){
      if (i < 3) out.push(el.textContent.replace(/\\s+/g,' ').trim());
    });
    return out;
  })()`));

  show('3) 批注样式已渲染:', await ev(send, `JSON.stringify({
    noteEls: document.querySelectorAll('#transactionList .tx-note').length,
    sample: (document.querySelector('#transactionList .tx-note')||{}).textContent || null
  })`));

  ws.close(); try { child.kill(); } catch (e) {}
  await sleep(300); process.exit(0);
})();
