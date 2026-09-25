// 复测：批量扣分明细顺序 / 快速选择命中 / 空选择不发请求
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const PORT = 9335;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const url = process.argv[2];

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
let msgId = 0;
function mk(ws) {
  const pending = new Map();
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  });
  return (method, params) => new Promise((res) => {
    const id = ++msgId;
    pending.set(id, res);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}
async function ev(send, expr) {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result && r.result.exceptionDetails) return 'ERR: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 300);
  return r.result && r.result.result ? r.result.result.value : undefined;
}

(async () => {
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_probe2'),
    '--no-first-run', '--disable-gpu', '--window-size=1200,900', url,
  ], { stdio: 'ignore' });

  let list = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    try {
      const r = await fetch('http://127.0.0.1:' + PORT + '/json/list');
      list = await r.json();
      if (list.some((t) => t.type === 'page' && t.url.includes('3099'))) break;
    } catch (e) {}
  }
  const page = list.find((t) => t.type === 'page' && t.url.startsWith('http'));
  if (!page) { console.log('NO PAGE'); child.kill(); process.exit(1); }

  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const send = mk(ws);
  await send('Runtime.enable');
  await send('Page.enable');
  await sleep(1500);

  // A) 批量扣分后，明细首条应是扣分记录（同秒也要按 id 倒序）
  console.log('A) 批量扣分+明细顺序:', await ev(send, `(async function(){
    window.confirm = function(){ return true; };
    selectAllVisible(false);
    toggleSelect(2, true);
    document.getElementById('reasonInput').value = '课堂纪律';
    document.getElementById('reasonInput').dispatchEvent(new Event('input',{bubbles:true}));
    document.getElementById('batchAmount').value = '1';
    await batchPoints(-1);
    var t = await (await fetch('/api/students/2')).json();
    return JSON.stringify({points:t.student.total_points, reason:t.transactions[0].reason, amount:t.transactions[0].amount, type:t.transactions[0].type});
  })()`));

  // B) 快速选择：<22 应命中当前低分学生
  console.log('B) 快速选择<22:', await ev(send, `(async function(){
    window.prompt = function(){ return '<22'; };
    selectByRule();
    await new Promise(function(r){setTimeout(r,200);});
    var names = [];
    document.querySelectorAll('#studentTableBody tr').forEach(function(tr){
      var cb = tr.querySelector('input[type=checkbox]');
      if (cb && cb.checked) names.push(tr.children[2].textContent);
    });
    return JSON.stringify({sel: document.getElementById('selCount').textContent, picked: names});
  })()`));

  // C) 空选择时不应发请求
  console.log('C) 空选择不发请求:', await ev(send, `(async function(){
    selectAllVisible(false);
    document.getElementById('batchAmount').value = '5';
    var hits = 0;
    var origFetch = window.fetch;
    window.fetch = function(u, o){ if (String(u).indexOf('batch-points') >= 0) hits++; return origFetch.apply(window, arguments); };
    await batchPoints(1);
    await new Promise(function(r){setTimeout(r,300);});
    window.fetch = origFetch;
    return JSON.stringify({batchCalls: hits, amountKept: document.getElementById('batchAmount').value,
      toast: (document.querySelector('.toast')||{}).textContent});
  })()`));

  // D) 弹窗里单人加减分仍带原因
  console.log('D) 弹窗单人减分:', await ev(send, `(async function(){
    await showStudentDetail(1);
    document.getElementById('pointAmount').value = '1';
    document.getElementById('pointReason').value = '上课讲话';
    deductPoints();
    await new Promise(function(r){setTimeout(r,800);});
    var t = await (await fetch('/api/students/1')).json();
    return JSON.stringify({points:t.student.total_points, reason:t.transactions[0].reason, type:t.transactions[0].type});
  })()`));

  // E) 移动端窄屏（500px）布局不溢出
  console.log('E) 窄屏溢出:', await ev(send, `(function(){
    var el = document.querySelector('.op-bar');
    return JSON.stringify({docW: document.documentElement.scrollWidth, winW: window.innerWidth, barOverflow: el.scrollWidth > el.clientWidth});
  })()`));

  ws.close();
  try { child.kill(); } catch (e) {}
  await sleep(300);
  process.exit(0);
})();
