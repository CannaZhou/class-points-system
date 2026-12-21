// 冒烟：积分系统「兑换资格」闸门（一次性库 + 空闲端口，不碰生产）
// 用法：node tools/_smoke-access-gate.js
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DIR = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'gate-smoke-'));
const DB = path.join(DIR, 'gate-test.db');
const ACCESS = path.join(DIR, 'gate-access.json');
const PORT = Number(process.env.PORT || 3093);
const BASE = 'http://127.0.0.1:' + PORT;
let pass = 0, fail = 0;
function ok(cond, label, extra) {
  if (cond) { pass++; console.log('  ✓ ' + label); }
  else { fail++; console.log('  ✗ ' + label + (extra ? '  → ' + extra : '')); }
}
function writeAccess(obj) {
  fs.writeFileSync(ACCESS, typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1));
  const t = new Date(Date.now() + Math.floor(Math.random() * 1000) + 5);
  fs.utimesSync(ACCESS, t, t); // 保证 mtime 一定变（热重载）
}
function gate(list, enabled = true) {
  return {
    enabled, threshold: 90, updatedAt: new Date().toISOString(),
    students: list.map(([className, name, best]) => ({ className, name, best: best || 95 })),
    unmatched: [],
  };
}
async function req(p, method, body, ck) {
  const h = {};
  if (body) h['Content-Type'] = 'application/json';
  if (ck) h.Cookie = ck;
  const r = await fetch(BASE + p, { method: method || 'GET', headers: h, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, j, ck: (r.headers.get('set-cookie') || '').split(';')[0] };
}
const login = (name) => req('/api/student/login', 'POST', { name, password: '123456' });

// ---- 准备临时库
for (const f of [DB, DB + '-wal', DB + '-shm', ACCESS]) { try { fs.unlinkSync(f); } catch (e) {} }
const db = new DatabaseSync(DB);
db.exec('PRAGMA journal_mode=WAL');
db.exec(`CREATE TABLE classes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
  CREATE TABLE students (id INTEGER PRIMARY KEY AUTOINCREMENT, class_id INTEGER, student_number INTEGER,
    name TEXT, password TEXT DEFAULT '123456', total_points REAL DEFAULT 0);
  CREATE TABLE point_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, amount REAL,
    type TEXT, reason TEXT, note TEXT, created_at TEXT DEFAULT (datetime('now','localtime')));`);
db.prepare('INSERT INTO classes (name) VALUES (?)').run('2021级1班');
db.prepare('INSERT INTO students (class_id,student_number,name) VALUES (1,1,?)').run('张三');
db.prepare('INSERT INTO students (class_id,student_number,name) VALUES (1,2,?)').run('李四');
db.close();

writeAccess(gate([['2021级1班', '张三']]));
const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
  env: { ...process.env, PORT: String(PORT), DB_PATH: DB, POINTS_ACCESS_FILE: ACCESS },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
child.stdout.on('data', (d) => { log += d; });
child.stderr.on('data', (d) => { log += d; });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  for (let i = 0; i < 60; i++) { try { await fetch(BASE + '/api/classes'); break; } catch (e) { await wait(100); } }
  await wait(200);

  console.log('\n[1] 名单里只有张三');
  let a = await login('张三');
  ok(a.status === 200, '张三进得来', a.status + ' ' + JSON.stringify(a.j));
  let b = await login('李四');
  ok(b.status === 403, '李四被挡', b.status);
  ok(/90 分及以上/.test(b.j.error || ''), '提示里写清 90 分门槛', b.j.error);
  ok(!b.ck, '李四没拿到 cookie');
  const zhangCookie = a.ck;
  ok((await req('/api/student/me', 'GET', null, zhangCookie)).status === 200, '张三 /me 正常');

  console.log('\n[2] 热重载：把李四写进名单');
  writeAccess(gate([['2021级1班', '张三'], ['2021级1班', '李四']]));
  await wait(50);
  b = await login('李四');
  ok(b.status === 200, '不重启也放行（按 mtime 热读）', b.status);
  ok(/李四/.test(JSON.stringify((await req('/api/teacher/access')).j)), '教师端接口看得到名单');

  console.log('\n[3] 名单收紧：已登录的李四立刻被挡');
  writeAccess(gate([['2021级1班', '张三']]));
  await wait(50);
  const liCookie = b.ck;
  const me = await req('/api/student/me', 'GET', null, liCookie);
  ok(me.status === 403, '老会话也挡住', me.status);
  ok((await req('/api/student/me', 'GET', null, zhangCookie)).status === 200, '张三不受影响');

  console.log('\n[4] 关掉限制 / 删文件 / 坏文件');
  writeAccess(gate([], false));
  ok((await login('李四')).status === 200, 'enabled:false → 谁都能进');
  fs.unlinkSync(ACCESS);
  ok((await login('李四')).status === 200, '没有文件 → 不限制（老行为）');
  fs.writeFileSync(ACCESS, '{ 坏掉的 json');
  ok((await login('李四')).status === 200, '文件坏了 → 不限制（别把全校锁外面）');

  console.log('\n[5] 接口形状');
  writeAccess(gate([['2021级1班', '张三', 91], ['2023级4班', '王五', 99]]));
  await wait(50);
  const acc = (await req('/api/teacher/access')).j;
  ok(acc.enabled === true && acc.count === 2, '教师端 enabled/count', JSON.stringify(acc));
  ok(acc.byClass['2021级1班'] === 1 && acc.byClass['2023级4班'] === 1, 'byClass 分组');
  ok(acc.students.length === 2 && acc.students[0].name, '带姓名明细');

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  if (fail) console.log('\n--- 服务端日志 ---\n' + log);
  child.kill();
  setTimeout(() => process.exit(fail ? 1 : 0), 200);
})().catch((e) => { console.error(e); child.kill(); process.exit(1); });
