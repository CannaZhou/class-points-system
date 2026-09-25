// 无头 Edge CDP 验收：自定义批注 + 常用批注库（教师端）
// 用法: 先在 3099 起一个隔离实例, 再 node tools/_ui-note-presets.js http://127.0.0.1:3099/teacher
const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const PORT = 9338;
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
  if (r.result && r.result.exceptionDetails) return 'ERR: ' + JSON.stringify(r.result.exceptionDetails).slice(0, 400);
  return r.result && r.result.result ? r.result.result.value : undefined;
}
const show = (tag, v) => console.log(tag, typeof v === 'string' ? v : JSON.stringify(v));

(async () => {
  const child = spawn(EDGE, [
    '--headless=new', '--remote-debugging-port=' + PORT,
    '--user-data-dir=' + path.join(os.tmpdir(), 'edge_cdp_points_note'),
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
  await sleep(1600);

  show('1) 初始状态:', await ev(send, `JSON.stringify({
    chips: document.querySelectorAll('#reasonChips .chip').length,
    chipsNeg: document.querySelectorAll('#reasonChips .chip.neg').length,
    noteInput: !!document.getElementById('noteInput'),
    recentList: document.getElementById('noteRecent').children.length
  })`));

  show('2) 点加分chip:', await ev(send, `(function(){
    document.querySelector('#reasonChips .chip:not(.neg)').click();
    return document.getElementById('reasonInput').value;
  })()`));

  show('3) 新增批注:', await ev(send, `(async function(){
    openPresetManager();
    document.getElementById('newPresetText').value = '课堂小测满分';
    document.getElementById('newPresetSign').value = '1';
    await addPreset();
    return JSON.stringify({
      added: presets.filter(p=>p.text==='课堂小测满分').length,
      chips: document.querySelectorAll('#reasonChips .chip').length,
      inServer: (await (await fetch('/api/reason-presets')).json()).filter(p=>p.text==='课堂小测满分').length
    });
  })()`));

  show('4) 重复新增被拒:', await ev(send, `(async function(){
    document.getElementById('newPresetText').value = '课堂小测满分';
    await addPreset();
    await new Promise(r=>setTimeout(r,300));
    var t = document.querySelectorAll('.toast');
    return t.length ? t[t.length-1].textContent : 'no-toast';
  })()`));

  show('5) 改文字:', await ev(send, `(async function(){
    var p = presets.find(x=>x.text==='课堂小测满分');
    startPresetEdit(p.id);
    document.getElementById('editPreset_'+p.id).value = '课堂小测全对';
    await savePresetEdit(p.id);
    var srv = await (await fetch('/api/reason-presets')).json();
    return JSON.stringify({onServer: srv.some(x=>x.text==='课堂小测全对'), chipText: [...document.querySelectorAll('#reasonChips .chip')].map(e=>e.dataset.t).join(',')});
  })()`));

  show('6) 上移排序:', await ev(send, `(async function(){
    var before = presets.filter(p=>p.sign>0).map(p=>p.text);
    var p = presets.filter(x=>x.sign>0)[1];
    await movePreset(p.id, -1);
    var after = presets.filter(p=>p.sign>0).map(p=>p.text);
    var srv = (await (await fetch('/api/reason-presets')).json()).filter(p=>p.sign>0).map(p=>p.text);
    return JSON.stringify({before: before.slice(0,3), after: after.slice(0,3), server: srv.slice(0,3)});
  })()`));

  show('7) 删除:', await ev(send, `(async function(){
    window.confirm = function(){ return true; };
    var p = presets.find(x=>x.text==='课堂小测全对');
    await deletePreset(p.id);
    var srv = await (await fetch('/api/reason-presets')).json();
    return JSON.stringify({onServer: srv.some(x=>x.text==='课堂小测全对'), chips: document.querySelectorAll('#reasonChips .chip').length});
  })()`));

  show('8) 单人加分带批注:', await ev(send, `(async function(){
    closeModal('presetModal');
    document.getElementById('reasonInput').value = '作业优秀';
    document.getElementById('noteInput').value = '第三次提醒仍未交，已联系家长';
    document.getElementById('qp_1').value = '2';
    await quickAddPoints(1);
    var r = await (await fetch('/api/students/1')).json();
    var t = r.transactions[0];
    return JSON.stringify({points: r.student.total_points, reason: t.reason, note: t.note,
      noteCleared: document.getElementById('noteInput').value === '',
      recentOptions: document.getElementById('noteRecent').children.length});
  })()`));

  show('9) 明细显示批注:', await ev(send, `(async function(){
    await showStudentDetail(1);
    await new Promise(r=>setTimeout(r,500));
    var txt = document.querySelector('#transactionTableBody tr').textContent.replace(/\\s+/g,' ').trim();
    return txt;
  })()`));

  show('10) 弹窗单人减分带批注:', await ev(send, `(async function(){
    document.getElementById('pointAmount').value = '1';
    document.getElementById('pointReason').value = '课堂纪律';
    document.getElementById('pointNote').value = '上课玩尺子';
    deductPoints();
    await new Promise(r=>setTimeout(r,900));
    var t = (await (await fetch('/api/students/1')).json()).transactions[0];
    return JSON.stringify({reason:t.reason, note:t.note, amount:t.amount, modalNoteCleared: document.getElementById('pointNote').value===''});
  })()`));

  show('11) 批量带批注:', await ev(send, `(async function(){
    closeModal('studentModal');
    document.getElementById('reasonInput').value = '任务单完成好';
    document.getElementById('noteInput').value = '全班都交了任务单';
    selectAllVisible(true);
    document.getElementById('batchAmount').value = '1';
    await batchPoints(1);
    var out = [];
    for (var i=1;i<=3;i++){
      var r = await (await fetch('/api/students/'+i)).json();
      out.push(i+':'+r.student.total_points+'/'+r.transactions[0].reason+'/'+r.transactions[0].note);
    }
    return JSON.stringify({rows: out, noteCleared: document.getElementById('noteInput').value===''});
  })()`));

  show('12) 窄屏500px:', await ev(send, `(function(){
    return JSON.stringify({opBarOverflow: (function(){var b=document.querySelector('.op-bar');return b.scrollWidth-b.clientWidth;})()});
  })()`));

  ws.close(); try { child.kill(); } catch (e) {}
  await sleep(300); process.exit(0);
})();
