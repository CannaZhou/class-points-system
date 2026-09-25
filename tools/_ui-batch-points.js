// 无头 Edge CDP 验收：教师端「原因 + 批量加减分」
// 用法: node _tmp/probe_ui.js http://127.0.0.1:3099/teacher
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const PORT = 9334;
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
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_probe'),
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

  // 1) 表格是否渲染出勾选框 + 批量条
  console.log('1) 工具栏/勾选框:', await ev(send, `(function(){
    return JSON.stringify({
      opBar: !!document.querySelector('.op-bar'),
      reasonInput: !!document.getElementById('reasonInput'),
      chips: document.querySelectorAll('#reasonChips .chip').length,
      batchBtns: document.querySelectorAll('.batch-bar button').length,
      rows: document.querySelectorAll('#studentTableBody tr').length,
      rowChecks: document.querySelectorAll('#studentTableBody input[type=checkbox]').length
    });
  })()`));

  // 2) 常用原因 chip 点击后填入输入框
  console.log('2) 点chip:', await ev(send, `(function(){
    document.querySelector('#reasonChips .chip').click();
    return document.getElementById('reasonInput').value;
  })()`));

  // 3) 不改原因时，单个快速加分应沿用原因栏文字
  console.log('3) 单人加分+原因:', await ev(send, `(async function(){
    document.getElementById('reasonInput').value = '主动发言';
    document.getElementById('qp_1').value = '2';
    document.getElementById('reasonInput').dispatchEvent(new Event('input',{bubbles:true}));
    await quickAddPoints(1);
    var r = await (await fetch('/api/students/1')).json();
    return JSON.stringify({points:r.student.total_points, last:r.transactions[0]});
  })()`));

  // 4) 全选本页 -> 计数
  console.log('4) 全选:', await ev(send, `(function(){
    selectAllVisible(true);
    return JSON.stringify({sel: document.getElementById('selCount').textContent,
      checkedBoxes: document.querySelectorAll('#studentTableBody input[type=checkbox]:checked').length});
  })()`));

  // 5) 批量加分（stub confirm）
  console.log('5) 批量加分:', await ev(send, `(async function(){
    window.confirm = function(){ return true; };
    document.getElementById('reasonInput').value = '小组合作好';
    document.getElementById('batchAmount').value = '3';
    await batchPoints(1);
    var r = await (await fetch('/api/students?class_id=1')).json();
    return JSON.stringify(r.map(function(s){return s.id+':'+s.total_points;}));
  })()`));

  // 6) 批量扣分（部分选中）
  console.log('6) 批量扣分:', await ev(send, `(async function(){
    selectAllVisible(false);
    toggleSelect(2, true);
    document.getElementById('reasonInput').value = '课堂纪律';
    document.getElementById('batchAmount').value = '1';
    await batchPoints(-1);
    var r = await (await fetch('/api/students?class_id=1')).json();
    var t = await (await fetch('/api/students/2')).json();
    return JSON.stringify({points:r.map(function(s){return s.id+':'+s.total_points;}), last:t.transactions[0]});
  })()`));

  // 7) 快速选择规则 <12
  console.log('7) 快速选择:', await ev(send, `(async function(){
    window.prompt = function(){ return '<12'; };
    selectByRule();
    await new Promise(function(r){setTimeout(r,200);});
    return JSON.stringify({sel: document.getElementById('selCount').textContent});
  })()`));

  // 8) 空选择批量 -> 应提示不提交
  console.log('8) 空选择:', await ev(send, `(async function(){
    selectAllVisible(false);
    document.getElementById('batchAmount').value = '5';
    await batchPoints(1);
    return document.getElementById('selCount').textContent + '|toast:' + (document.querySelector('.toast')||{}).textContent;
  })()`));

  // 9) 自动刷新后选择是否保留
  console.log('9) 刷新后保留选择:', await ev(send, `(async function(){
    toggleSelect(1, true);
    await loadStudents(true);
    return document.getElementById('selCount').textContent + '|' +
      document.querySelectorAll('#studentTableBody input[type=checkbox]:checked').length;
  })()`));

  ws.close();
  try { child.kill(); } catch (e) {}
  await sleep(300);
  process.exit(0);
})();
