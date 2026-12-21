// 冒烟：课堂检测 →（一键）→ 积分兑换 的单点登录票据（一次性库 + 临时端口，不碰生产）
//
// 链路：lesson /api/points/launch 签票据 → 302 到 points /student/sso?t=… → 验签建会话 → /student/dashboard
// 用法：node tools/_smoke-sso.js
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.join(__dirname, '..');
const LESSON_APP = path.join(ROOT, '..', '_lessonquiz', 'tools', '_tmp', 'certtest', 'app');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'sso-smoke-'));
const DB = path.join(TMP, 'sso.db');
const ACCESS = path.join(TMP, 'access.json');
const SYNC = path.join(TMP, 'sync.json');
const P_PORT = Number(process.env.P_PORT || 3093);
const L_PORT = Number(process.env.L_PORT || 7097);
const P = 'http://127.0.0.1:' + P_PORT;
const L = 'http://127.0.0.1:' + L_PORT;
const KEY = crypto.randomBytes(32).toString('hex');

let pass = 0, fail = 0;
const ok = (c, m, extra) => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m + (extra ? '  → ' + extra : '')); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cookie = (r) => (r.headers.get('set-cookie') || '').split(';')[0];

function sign(obj) {
  const payload = Buffer.from(JSON.stringify(obj)).toString('base64url');
  const sig = crypto.createHmac('sha256', KEY).update(payload).digest('base64url');
  return encodeURIComponent(payload + '.' + sig);
}

async function jfetch(base, p, method, body, ck) {
  const h = {}; if (body) h['Content-Type'] = 'application/json'; if (ck) h.Cookie = ck;
  const r = await fetch(base + p, { method: method || 'GET', headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, j: await r.json().catch(() => ({})), ck: cookie(r) };
}
async function raw(base, p, ck) {
  return fetch(base + p, { headers: ck ? { Cookie: ck } : {}, redirect: 'manual' });
}

(async () => {
  if (!fs.existsSync(path.join(LESSON_APP, 'server.js'))) {
    console.error('找不到隔离的课堂检测副本：', LESSON_APP);
    console.error('先把 _lessonquiz/app 拷一份到 _lessonquiz/tools/_tmp/certtest/app（见 tools/_ui-g4l5.js 的用法说明）');
    process.exit(1);
  }
  const roster = JSON.parse(fs.readFileSync(path.join(LESSON_APP, 'data', 'roster.json'), 'utf8')).list || [];
  const A = roster.find((s) => s.active) || roster[0];
  const B = roster.filter((s) => s.active && s.className === A.className && s.name !== A.name)[0] || null;

  // ---- 临时积分库：A 在名单里（有兑换资格），B 也建进库但不给资格
  for (const f of [DB, DB + '-wal', DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) {} }
  const db = new DatabaseSync(DB);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec(`CREATE TABLE classes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE);
    CREATE TABLE students (id INTEGER PRIMARY KEY AUTOINCREMENT, class_id INTEGER, student_number INTEGER,
      name TEXT, password TEXT DEFAULT '123456', total_points REAL DEFAULT 0);
    CREATE TABLE point_transactions (id INTEGER PRIMARY KEY AUTOINCREMENT, student_id INTEGER, amount REAL,
      type TEXT, reason TEXT, note TEXT, created_at TEXT DEFAULT (datetime('now','localtime')));`);
  const cls = db.prepare('INSERT INTO classes (name) VALUES (?)').run(A.className);
  db.prepare('INSERT INTO students (class_id,student_number,name) VALUES (?,1,?)').run(cls.lastInsertRowid, A.name);
  if (B) db.prepare('INSERT INTO students (class_id,student_number,name) VALUES (?,2,?)').run(cls.lastInsertRowid, B.name);
  db.close();

  fs.writeFileSync(ACCESS, JSON.stringify({
    enabled: true, threshold: 90, updatedAt: new Date().toISOString(),
    students: [{ className: A.className, name: A.name, best: 95 }], unmatched: [],
  }, null, 1));
  fs.writeFileSync(SYNC, JSON.stringify({ apiKey: KEY }));

  const pChild = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: { ...process.env, PORT: String(P_PORT), DB_PATH: DB, POINTS_ACCESS_FILE: ACCESS, SYNC_CONFIG: SYNC },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lChild = spawn(process.execPath, [path.join(LESSON_APP, 'server.js')], {
    env: {
      ...process.env, PORT: String(L_PORT),
      POINTS_SYNC_API_KEY: KEY, POINTS_PUBLIC_URL: P + '/',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let plog = '', llog = '';
  pChild.stdout.on('data', (d) => { plog += d; });
  pChild.stderr.on('data', (d) => { plog += d; });
  lChild.stdout.on('data', (d) => { llog += d; });
  lChild.stderr.on('data', (d) => { llog += d; });

  const done = (code) => {
    try { pChild.kill(); } catch (e) {}
    try { lChild.kill(); } catch (e) {}
    try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
    setTimeout(() => process.exit(code), 150); // 等子进程句柄关掉，免得 Windows 上 exit 时断言
  };

  try {
    for (let i = 0; i < 80; i++) {
      try { await fetch(P + '/api/classes'); break; } catch (e) { await sleep(120); }
    }
    for (let i = 0; i < 80; i++) {
      try { await fetch(L + '/api/points-entry'); break; } catch (e) { await sleep(120); }
    }
    console.log('测试学生：' + A.name + '（' + A.className + '）' + (B ? ' / ' + B.name : ''));

    console.log('\n[1] 没登录时点「积分兑换」→ 老实去积分系统登录页');
    const anon = await raw(L, '/api/points/launch');
    ok(anon.status === 302, '返回 302', anon.status);
    ok((anon.headers.get('location') || '') === P + '/', '跳登录页，不带票据', anon.headers.get('location'));

    console.log('\n[2] 学生登录课堂检测后点「积分兑换」→ 票据带姓名班级');
    const lme = await jfetch(L, '/api/student/login', 'POST', { name: A.name, className: A.className });
    ok(lme.status === 200, '课堂检测登录成功', lme.status + ' ' + JSON.stringify(lme.j).slice(0, 120));
    const launch = await raw(L, '/api/points/launch', lme.ck);
    const loc = launch.headers.get('location') || '';
    ok(launch.status === 302, '按钮 302 出去', launch.status);
    ok(loc.startsWith(P + '/student/sso?t='), '跳到积分系统的 /student/sso', loc.slice(0, 80));
    const t = decodeURIComponent((loc.match(/[?&]t=([^&]+)/) || [])[1] || '');
    const payload = t.split('.')[0];
    let info = null;
    try { info = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (e) {}
    ok(info && info.n === A.name && info.c === A.className, '票据里是本人姓名+班级', JSON.stringify(info));
    ok(info && info.e * 1000 > Date.now() && info.e * 1000 - Date.now() < 4 * 60 * 1000, '票据有效期约 3 分钟', info && info.e);

    console.log('\n[3] 积分系统验票 → 直接建会话进仪表盘');
    const hop = await raw(P, '/student/sso?t=' + encodeURIComponent(t));
    const sid = cookie(hop);
    ok(hop.status === 302, '验票后 302', hop.status);
    ok((hop.headers.get('location') || '') === '/student/dashboard', '直接去仪表盘，不再回登录页', hop.headers.get('location'));
    ok(/student_sid=/.test(sid), '种上了登录 cookie', sid);
    const me = await jfetch(P, '/api/student/me', 'GET', null, sid);
    ok(me.status === 200, '会话有效（/api/student/me 200）', me.status);
    ok(me.j.student && me.j.student.name === A.name, '登进来的正是本人', me.j.student && me.j.student.name);

    console.log('\n[4] 票据不许被乱改');
    const bad = t.slice(0, -2) + (t.slice(-2) === 'AA' ? 'BB' : 'AA');
    const r1 = await raw(P, '/student/sso?t=' + encodeURIComponent(bad));
    ok(r1.status === 302 && (r1.headers.get('location') || '').startsWith('/student/login'), '签名不对 → 回登录页', r1.headers.get('location'));
    ok(!/student_sid=/.test(cookie(r1)), '没给会话', cookie(r1));

    console.log('\n[5] 过期票据');
    const old = sign({ n: A.name, c: A.className, e: Math.floor(Date.now() / 1000) - 5 });
    const r2 = await raw(P, '/student/sso?t=' + old);
    const loc2 = r2.headers.get('location') || '';
    ok(loc2.startsWith('/student/login'), '过期 → 回登录页', loc2);
    ok(/deny=/.test(loc2) && decodeURIComponent(loc2).includes('过期'), '提示「链接过期」', decodeURIComponent(loc2));

    console.log('\n[6] 积分系统里没有这个人');
    const ghost = sign({ n: '查无此人' + Date.now(), c: A.className, e: Math.floor(Date.now() / 1000) + 120 });
    const r3 = await raw(P, '/student/sso?t=' + ghost);
    const loc3 = decodeURIComponent(r3.headers.get('location') || '');
    ok(loc3.startsWith('/student/login') && loc3.includes('没有找到'), '回登录页并说明没这个人', loc3);

    console.log('\n[7] 没有兑换资格的同学');
    if (B) {
      const gated = sign({ n: B.name, c: B.className, e: Math.floor(Date.now() / 1000) + 120 });
      const r4 = await raw(P, '/student/sso?t=' + gated);
      const loc4 = decodeURIComponent(r4.headers.get('location') || '');
      ok(loc4.startsWith('/student/login'), '挡回登录页', loc4.slice(0, 60));
      ok(loc4.includes('90 分'), '提示还是那道门槛', loc4);
      ok(!/student_sid=/.test(cookie(r4)), '没给会话');
    } else {
      console.log('  （隔离副本里没找到第二个同班学生，跳过）');
    }

    console.log('\n[8] 班级对不上（转班了）→ 按姓名还能认出来');
    const moved = sign({ n: A.name, c: '很久以前的老班级', e: Math.floor(Date.now() / 1000) + 120 });
    const r5 = await raw(P, '/student/sso?t=' + moved);
    ok((r5.headers.get('location') || '') === '/student/dashboard', '照样进得去（姓名唯一）', r5.headers.get('location'));
  } catch (e) {
    fail++;
    console.log('  ✗ 脚本异常：' + (e && e.stack || e));
    console.log('--- 积分系统输出 ---\n' + plog.slice(-1500));
    console.log('--- 课堂检测输出 ---\n' + llog.slice(-1500));
  }

  console.log('\n===== ' + pass + ' 通过 / ' + fail + ' 失败 =====');
  done(fail ? 1 : 0);
})();
