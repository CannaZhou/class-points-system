// 指尖练字 → 班级积分系统 同步 · 按日隔离自检
// 用法：node tools/_smoke-typing-sync.js
// 自己拉起 3098 端口的临时积分系统 + 临时打字数据目录，不碰生产库/生产数据。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.TYPING_SYNC_PORT || 3098);
const BASE = 'http://127.0.0.1:' + PORT;
const KEY = 'test-key';
const SERVER = path.join(__dirname, '..', 'server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'typing-points-'));
const dbPath = path.join(tmp, 'points.db');
const dataDir = path.join(tmp, 'typing-progress');
fs.mkdirSync(dataDir, { recursive: true });

function writeStu(name, className, days) {
  const total = Object.values(days || {}).reduce((a, b) => a + Number(b || 0), 0);
  const file = path.join(dataDir, encodeURIComponent(name + '｜' + className) + '.json');
  fs.writeFileSync(file, JSON.stringify({ name, className, points: { total, daily: days || {} }, rounds: [] }, null, 1), 'utf8');
}
// A 班：张三两天共5、李四0、王五一天2、赵六不在积分名单
writeStu('张三', '测试A班', { '2026-11-23': 2, '2026-11-24': 3 });
writeStu('李四', '测试A班', {});
writeStu('王五', '测试A班', { '2026-11-25': 2 });
writeStu('赵六', '测试A班', { '2026-11-26': 3 });
// B 班：同名（积分系统里两个同名，跳过）、正常三天共7
writeStu('同名', '测试B班', { '2026-11-27': 1 });
writeStu('正常', '测试B班', { '2026-11-23': 3, '2026-11-24': 3, '2026-11-25': 1 });
// C 班：旧汇总记录迁移测试（先造一条 typing:total）
writeStu('旧汇总', '测试C班', { '2026-11-20': 2, '2026-11-21': 3 });

let pass = 0, fail = 0;
const ok = (c, m, extra) => {
  if (c) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra != null ? '  ' + JSON.stringify(extra).slice(0, 400) : '')); }
};
const eq = (a, b, m) => ok(a === b, m + '（实际 ' + JSON.stringify(a) + '，期望 ' + JSON.stringify(b) + '）');

async function req(method, p, body) {
  const r = await fetch(BASE + p, {
    method,
    headers: Object.assign({ 'X-API-Key': KEY }, body ? { 'Content-Type': 'application/json' } : {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

let child = null;
async function start() {
  child = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT), DB_PATH: dbPath, TYPING_DATA_DIR: dataDir, POINTS_SYNC_API_KEY: KEY,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write('[points] ' + d));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/classes'); if (r.ok) return; } catch (e) {}
    await sleep(200);
  }
  throw new Error('临时积分系统起不来');
}
async function stop() {
  if (!child) return;
  child.kill(); child = null;
  for (let i = 0; i < 20; i++) {
    try { await fetch(BASE + '/api/classes'); await sleep(150); } catch (e) { return; }
  }
}
async function classId(name) {
  const r = await req('POST', '/api/classes', { name });
  if (r.status === 200 || r.status === 201) return r.j.id;
  const all = await req('GET', '/api/classes');
  return (all.j.find((c) => c.name === name) || {}).id;
}
async function addStu(classId, no, name, init) {
  return (await req('POST', '/api/students', { class_id: classId, student_number: no, name, total_points: init })).j;
}
async function getStu(classId, name) {
  const list = (await req('GET', '/api/students?class_id=' + classId)).j;
  return list.find((s) => s.name === name);
}
async function detail(id) { return (await req('GET', '/api/students/' + id)).j; }
const typingTx = (d) => (d.transactions || []).filter((t) => t.source === 'typing');
const dayTx = (d) => typingTx(d).filter((t) => t.external_key !== 'typing:total');

function addLegacy(studentId, amount) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA busy_timeout=5000');
  db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason,note,source,external_key) VALUES (?,?,'add',?,?,'typing','typing:total')")
    .run(studentId, amount, '指尖练字', '累计 ' + amount + ' 分');
  db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?').run(amount, studentId);
  db.close();
}

(async () => {
  console.log('== 指尖练字 → 积分系统 按日同步自检 ==');
  console.log('  ' + BASE + '（临时库 ' + dbPath + '）');
  try {
    await start();
    const A = await classId('测试A班');
    const B = await classId('测试B班');
    const C = await classId('测试C班');
    ok(A && B && C, '建好测试A/B/C班');

    const zhangsan = await addStu(A, 1, '张三', 10);
    const lisi = await addStu(A, 2, '李四', 1);
    const wangwu = await addStu(A, 3, '王五', 0);
    await addStu(B, 1, '同名', 100);
    await addStu(B, 2, '同名', 200);
    const zhengchang = await addStu(B, 3, '正常', 0);
    const jiuhuizong = await addStu(C, 1, '旧汇总', 0);
    addLegacy(jiuhuizong.id, 5);
    ok(zhangsan.id && lisi.id && wangwu.id && zhengchang.id && jiuhuizong.id, '建好积分学生（旧汇总预置 typing:total 5 分）');

    // 1. dry-run：按日只算不写
    let r = await req('POST', '/api/typing/sync', { scope: 'class', class_id: A, dry_run: true });
    ok(r.status === 200 && r.j.ok, 'A班 dry-run 成功', r.j);
    eq(r.j.summary.matched, 3, 'dry-run 匹配 3 人');
    eq(r.j.summary.dayEntries, 3, 'dry-run 按日 3 天（张三2天、王五1天）');
    eq(r.j.summary.inserted, 3, 'dry-run 应新增 3 天');
    eq(r.j.summary.zero, 1, 'dry-run 李四 0 分');
    eq(r.j.summary.deltaPoints, 7, 'dry-run 预计净加 7 分');
    let d = await detail(zhangsan.id);
    eq(d.student.total_points, 10, 'dry-run 不写总分');
    eq(typingTx(d).length, 0, 'dry-run 不写流水');

    // 2. 正式同步
    r = await req('POST', '/api/typing/sync', { scope: 'class', class_id: A });
    ok(r.status === 200 && r.j.ok, 'A班正式同步成功', r.j);
    eq(r.j.summary.inserted, 3, '同步按日新增 3 条');
    eq(r.j.summary.deltaPoints, 7, '同步净加 7 分');
    d = await detail(zhangsan.id);
    eq(d.student.total_points, 15, '张三 10 + 5 = 15');
    eq(dayTx(d).length, 2, '张三有 2 条按日流水');
    const zsTx = dayTx(d).sort((a, b) => a.external_key.localeCompare(b.external_key));
    eq(zsTx[0].external_key, 'typing:2026-11-23', '张三第一天 key 是 typing:2026-11-23');
    eq(Number(zsTx[0].amount), 2, '第一天 2 分');
    eq(zsTx[1].external_key, 'typing:2026-11-24', '张三第二天 key 是 typing:2026-11-24');
    eq(Number(zsTx[1].amount), 3, '第二天 3 分');
    ok(zsTx.some((x) => /指尖练字·2026-11-23/.test(x.reason)), '流水原因带日期');
    d = await detail(wangwu.id);
    eq(d.student.total_points, 2, '王五 0 + 2 = 2');
    eq(dayTx(d).length, 1, '王五 1 条按日流水');
    d = await detail(lisi.id);
    eq(d.student.total_points, 1, '李四 0 分不改总分');
    eq(typingTx(d).length, 0, '李四没有流水');

    // 3. 重复同步：不变、不重复加
    r = await req('POST', '/api/typing/sync', { scope: 'class', class_id: A });
    eq(r.j.summary.unchanged, 3, '重复同步 3 天不变');
    eq(r.j.summary.deltaPoints, 0, '重复同步净加 0');
    d = await detail(zhangsan.id);
    eq(dayTx(d).length, 2, '重复同步不新增流水');
    eq(d.student.total_points, 15, '重复同步总分不变');

    // 4. 改数据：张三 2/3 → 3/3/2（+3）；李四 0 → 2（+2）；王五 2 → 0（-2）
    writeStu('张三', '测试A班', { '2026-11-23': 3, '2026-11-24': 3, '2026-11-25': 2 });
    writeStu('李四', '测试A班', { '2026-11-25': 2 });
    writeStu('王五', '测试A班', {});
    r = await req('POST', '/api/typing/sync', { scope: 'class', class_id: A });
    eq(r.j.summary.inserted, 2, '按日新增 2 天（张三新一天、李四一天）');
    eq(r.j.summary.updated, 1, '张三第一天 2→3 更新 1 天');
    eq(r.j.summary.removed, 1, '王五 2 分撤销 1 天');
    eq(r.j.summary.deltaPoints, 3, '净变化 +3（+3 +2 -2）');
    d = await detail(zhangsan.id);
    eq(d.student.total_points, 18, '张三 15 + 3 = 18');
    eq(dayTx(d).length, 3, '张三 3 条按日流水');
    d = await detail(lisi.id);
    eq(d.student.total_points, 3, '李四 1 + 2 = 3');
    d = await detail(wangwu.id);
    eq(d.student.total_points, 0, '王五 2 - 2 = 0');
    eq(typingTx(d).length, 0, '王五流水已撤销');

    // 5. 旧汇总迁移：C班 typing:total 5 → 两条按日 2+3，净变化 0，总分不变
    r = await req('POST', '/api/typing/sync', { scope: 'class', class_id: C });
    eq(r.j.summary.legacyRemoved, 1, '旧汇总记录迁移 1 条');
    eq(r.j.summary.inserted, 2, '旧汇总改成 2 条按日流水');
    eq(r.j.summary.deltaPoints, 0, '迁移净变化 0（-5 +5）');
    d = await detail(jiuhuizong.id);
    eq(d.student.total_points, 5, '旧汇总总分仍 5');
    eq(typingTx(d).filter((t) => t.external_key === 'typing:total').length, 0, 'typing:total 已删除');
    eq(dayTx(d).length, 2, '旧汇总有 2 条按日流水');

    // 6. 全部班级：B班正常 3 天 +7；两个同名跳过
    r = await req('POST', '/api/typing/sync', { scope: 'all' });
    ok(r.status === 200 && r.j.ok, '全部班级同步成功', r.j);
    const bOut = (r.j.classes || []).find((c) => c.name === '测试B班');
    eq(bOut && bOut.inserted, 3, 'B班正常按日新增 3 天');
    eq(r.j.summary.skipped, 2, 'B班两个同名都跳过');
    eq(r.j.summary.deltaPoints, 7, 'B班净加 7');
    d = await detail(zhengchang.id);
    eq(d.student.total_points, 7, '正常 0 + 7 = 7');
    eq(dayTx(d).length, 3, '正常 3 条按日流水');

    // 7. 缺 class_id / 错误 scope / 无密钥
    r = await req('POST', '/api/typing/sync', { scope: 'class' });
    eq(r.status, 400, '缺 class_id 返回 400');
    r = await req('POST', '/api/typing/sync', { scope: 'xxx' });
    eq(r.status, 400, '错误 scope 返回 400');
    const noKey = await fetch(BASE + '/api/typing/sync', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ scope: 'all' }),
    });
    eq(noKey.status, 401, '无密钥返回 401');

    // 8. 全部预览：按日口径汇总
    r = await req('POST', '/api/typing/sync', { scope: 'all', dry_run: true });
    eq(r.j.summary.dayEntries, 9, '全部预览按日 9 条（张三3+李四1+正常3+旧汇总2）');
    eq(r.j.summary.deltaPoints, 0, '全部预览净变化 0');

    console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  } finally {
    await stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    process.exit(fail ? 1 : 0);
  }
})().catch((e) => {
  console.error(e);
  try { if (child) child.kill(); } catch (e2) {}
  process.exit(1);
});
