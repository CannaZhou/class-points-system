// 无头 Edge CDP 验收（第二部分）：批注在真实名单上的加减分流程
// 自动取列表里的第一个学生，不写死 id
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const PORT = 9339;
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
  if (r.result && r.result.exceptionDetails) return 'ERR: ' + (r.result.exceptionDetails.exception || {}).description;
  return r.result && r.result.result ? r.result.result.value : undefined;
}
const fs = require('fs');
const LOG = path.join(__dirname, '_note-flow.out');
const show = (tag, v) => {
  const line = tag + ' ' + (typeof v === 'string' ? v : JSON.stringify(v));
  fs.appendFileSync(LOG, line + '\n');
};

(async () => {
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_note2'),
    '--no-first-run', '--disable-gpu', '--window-size=1200,900', url,
  ], { stdio: 'ignore' });
  let list = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    try {
      list = await (await fetch('http://127.0.0.1:' + PORT + '/json/list')).json();
      if (list.some((t) => t.type === 'page' && t.url.includes('3099'))) break;
    } catch (e) {}
  }
  const page = list.find((t) => t.type === 'page' && t.url.startsWith('http'));
  if (!page) { console.log('NO PAGE'); child.kill(); process.exit(1); }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const send = mk(ws);
  await send('Runtime.enable'); await send('Page.enable');
  await sleep(2000);

  // 无头模式下 confirm()/prompt() 会永久阻塞，必须先打桩
  await ev(send, `window.confirm=function(){return true;};window.prompt=function(){return null;};'stubbed'`);
  // 固定住测试对象：从表格第一行取 id，避免列表刷新后 students[0] 换人
  await ev(send, `(function(){
    var cb = document.querySelector('#studentTableBody input[type=checkbox]');
    window.__sid = cb ? parseInt(cb.getAttribute('onclick').match(/\\d+/)[0]) : null;
    return window.__sid;
  })()`);

  show('A) 名单加载:', await ev(send, `JSON.stringify({
    rows: document.querySelectorAll('#studentTableBody tr').length,
    firstId: students.length ? students[0].id : null, firstName: students.length ? students[0].name : null,
    before: students.length ? students[0].total_points : null
  })`));

  show('B) 单人加分+批注:', await ev(send, `(async function(){
    var s = students.find(x=>x.id===window.__sid);
    document.getElementById('reasonInput').value = '作业优秀';
    document.getElementById('noteInput').value = '第三次提醒仍未交，已联系家长';
    document.getElementById('qp_'+s.id).value = '2';
    await quickAddPoints(s.id);
    var r = await (await fetch('/api/students/'+s.id)).json();
    return JSON.stringify({name:r.student.name, before:s.total_points, after:r.student.total_points,
      reason:r.transactions[0].reason, note:r.transactions[0].note,
      noteCleared: document.getElementById('noteInput').value === ''});
  })()`));

  show('C) 明细显示批注:', await ev(send, `(async function(){
    await showStudentDetail(window.__sid);
    await new Promise(function(r){setTimeout(r,600);});
    var tr = document.querySelector('#transactionTableBody tr');
    return tr ? tr.textContent.replace(/\\s+/g,' ').trim() : 'NO ROW';
  })()`));

  show('D) 弹窗减分+批注:', await ev(send, `(async function(){
    document.getElementById('pointAmount').value = '1';
    document.getElementById('pointReason').value = '课堂纪律';
    document.getElementById('pointNote').value = '上课玩尺子';
    await doPointsInModal(-1, '课堂纪律');
    var r = await (await fetch('/api/students/'+window.__sid)).json();
    var t = r.transactions[0];
    return JSON.stringify({name:r.student.name, amount:t.amount, reason:t.reason, note:t.note,
      cleared: document.getElementById('pointNote').value==='',
      modalFirstRow: (document.querySelector('#transactionTableBody tr')||{}).textContent.replace(/\\s+/g,' ').trim()});
  })()`));

  show('E) 批量(前3人)+批注:', await ev(send, `(async function(){
    closeModal('studentModal');
    document.getElementById('reasonInput').value = '任务单完成好';
    document.getElementById('noteInput').value = '全班都交了任务单';
    selectAllVisible(false);
    var picked = [...document.querySelectorAll('#studentTableBody input[type=checkbox]')].slice(0,3)
      .map(function(cb){ return parseInt(cb.getAttribute('onclick').match(/\\d+/)[0]); });
    picked.forEach(function(id){ toggleSelect(id, true); });
    document.getElementById('batchAmount').value = '1';
    await batchPoints(1);
    var out = [];
    for (var i=0;i<picked.length;i++){
      var r = await (await fetch('/api/students/' + picked[i])).json();
      var t = r.transactions[0];
      out.push(r.student.name+':'+r.student.total_points+'/'+t.reason+'/'+t.note);
    }
    return JSON.stringify({rows: out, noteCleared: document.getElementById('noteInput').value===''});
  })()`));

  show('F) 批注自动补全已有历史:', await ev(send, `(async function(){
    await loadRecentNotes();
    return JSON.stringify([...document.querySelectorAll('#noteRecent option')].map(o=>o.value));
  })()`));

  show('G) 局部刷新不丢勾选:', await ev(send, `(async function(){
    toggleSelect(window.__sid, true);
    await loadStudents(true);
    return JSON.stringify({sel: document.getElementById('selCount').textContent,
      checked: document.querySelectorAll('#studentTableBody input[type=checkbox]:checked').length});
  })()`));

  ws.close(); try { child.kill(); } catch (e) {}
  await sleep(300); process.exit(0);
})();
