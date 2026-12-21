// 虚拟奖品 · 三平台个性皮肤 自检
// 用法：node tools/_smoke-skin.js
// 自己拉起 3099 端口的临时积分系统 + 临时库，不碰生产 points.db。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.POINTS_SKIN_PORT || 3099);
const BASE = 'http://127.0.0.1:' + PORT;
const TEACHER_PW = 'skin-test-pw';
const SERVER = path.join(__dirname, '..', 'server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'points-skin-'));
const dbPath = path.join(tmp, 'points.db');

let pass = 0, fail = 0;
const ok = (c, m, extra) => {
  if (c) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra != null ? '  ' + JSON.stringify(extra).slice(0, 400) : '')); }
};
const eq = (a, b, m) => ok(a === b, m + '（实际 ' + JSON.stringify(a) + '，期望 ' + JSON.stringify(b) + '）');
const near = (a, b, tol, m) => ok(Math.abs(a - b) <= tol, m + '（差 ' + Math.round(Math.abs(a - b) / 60000) + ' 分钟）');

async function req(method, p, body, headers) {
  const h = Object.assign({}, headers || {});
  if (body) h['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, headers: r.headers, j: await r.json().catch(() => ({})) };
}

let child = null;
async function start() {
  child = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT), DB_PATH: dbPath,
      POINTS_ACCESS_FILE: path.join(tmp, 'no-access.json'),
      POINTS_TEACHER_PASSWORD: TEACHER_PW,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write('[points] ' + d));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/classes'); if (r.ok || r.status === 401) return; } catch (e) {}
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
const untilMs = (s) => new Date(String(s).replace(' ', 'T')).getTime();

(async () => {
  try {
    await start();

    // 1) 主题/平台表
    const skins = await req('GET', '/api/skins');
    eq(skins.status, 200, 'GET /api/skins 可用');
    const ids = (skins.j || []).map((t) => t.id);
    ok(ids.includes('default') && ids.includes('sakura') && skins.j.length >= 7, '主题白名单含 7 种配色', ids);
    const targets = await req('GET', '/api/skin/targets');
    eq(targets.status, 200, 'GET /api/skin/targets 可用');
    eq((targets.j || []).map((t) => t.id).join(','), 'points,lessonquiz,typing', '三个平台');

    // 2) 8 个虚拟商品与价格
    const prods = await req('GET', '/api/products');
    const byEffect = {};
    for (const p of prods.j || []) byEffect[p.effect] = p;
    const priceOf = (e) => byEffect[e] && byEffect[e].points;
    eq(priceOf('skin_points_day'), 5, '积分系统皮肤 5 分/天');
    eq(priceOf('skin_points_perm'), 50, '积分系统皮肤永久 50 分');
    eq(priceOf('skin_lq_day'), 15, '课堂检测皮肤 15 分/天');
    eq(priceOf('skin_lq_perm'), 150, '课堂检测皮肤永久 150 分');
    eq(priceOf('skin_typing_day'), 5, '打字平台皮肤 5 分/天');
    eq(priceOf('skin_typing_perm'), 50, '打字平台皮肤永久 50 分');
    eq(priceOf('skin_all_day'), 20, '三平台套餐 20 分/天');
    eq(priceOf('skin_all_perm'), 200, '三平台套餐永久 200 分');
    ok(Object.values(byEffect).every((p) => !p || p.category !== '虚拟类' || p.stock === -1), '虚拟商品都无限库存');

    // 3) 老师建班建学生
    const tl = await req('POST', '/api/teacher/login', { password: TEACHER_PW });
    eq(tl.status, 200, '教师登录');
    const TH = { 'X-Points-Teacher-Token': tl.j.token };
    const cls = await req('POST', '/api/classes', { name: '测试皮肤班' }, TH);
    eq(cls.status, 200, '建测试班');
    const stu = await req('POST', '/api/students', { class_id: cls.j.id, student_number: 1, name: '测试甲', total_points: 1000 }, TH);
    eq(stu.status, 200, '建测试生（1000 分）');

    // 4) 学生登录 + 初始状态
    const login = await req('POST', '/api/student/login', { name: '测试甲', password: '123456', class_id: cls.j.id });
    eq(login.status, 200, '学生登录');
    const SH = { 'X-Points-Token': login.j.token };
    const me0 = await req('GET', '/api/student/me', null, SH);
    ok(me0.j.skins && me0.j.skins.points && me0.j.skins.lessonquiz && me0.j.skins.typing, '/me 返回三个平台的皮肤状态');
    eq(me0.j.skins.points.active || me0.j.skins.lessonquiz.active || me0.j.skins.typing.active, false, '没买之前三个都未解锁');
    const deny = await req('POST', '/api/student/skin', { target: 'points', theme: 'sakura' }, SH);
    eq(deny.status, 403, '没解锁不能换皮肤');
    eq(deny.j.error && deny.j.error.indexOf('解锁') >= 0, true, '403 给出「去兑换」提示', deny.j);

    // 5) 买积分系统 1 天：只解锁积分系统
    const buy1 = await req('POST', '/api/student/orders', { items: [{ product_id: byEffect.skin_points_day.id, quantity: 1 }] }, SH);
    eq(buy1.status, 200, '兑换积分系统皮肤 1 天');
    eq(buy1.j.virtual, true, '订单标记为虚拟商品');
    eq(buy1.j.grantedTargets.join(','), 'points', '只发放积分系统');
    const me1 = await req('GET', '/api/student/me', null, SH);
    eq(me1.j.skins.points.active, true, '积分系统已解锁');
    eq(me1.j.skins.lessonquiz.active, false, '课堂检测仍锁着');
    eq(me1.j.skins.typing.active, false, '打字平台仍锁着');
    eq(me1.j.student.total_points, 995, '扣掉 5 分');
    near(untilMs(me1.j.skins.points.until), Date.now() + 86400000, 10 * 60000, '有效期约 1 天后');

    const orders = await req('GET', '/api/student/orders', null, SH);
    eq(orders.j[0] && orders.j[0].status, 'shipped', '虚拟订单自动「已发货」');

    // 6) 换皮肤（只限已解锁的平台）+ 白名单
    const pick = await req('POST', '/api/student/skin', { target: 'points', theme: 'sakura' }, SH);
    eq(pick.status, 200, '积分系统换樱花粉');
    const me2 = await req('GET', '/api/student/me', null, SH);
    eq(me2.j.skins.points.theme, 'sakura', '积分系统主题已保存');
    const badTheme = await req('POST', '/api/student/skin', { target: 'points', theme: 'nope' }, SH);
    eq(badTheme.status, 400, '白名单外的主题被拒绝');
    const badTarget = await req('POST', '/api/student/skin', { target: 'nope', theme: 'sakura' }, SH);
    eq(badTarget.status, 400, '不存在的平台被拒绝');
    const lockedTarget = await req('POST', '/api/student/skin', { target: 'lessonquiz', theme: 'ocean' }, SH);
    eq(lockedTarget.status, 403, '没买课堂检测皮肤不能改课堂检测颜色');

    // 7) 课堂检测 1 天、打字 1 天：各自独立
    const buyLq = await req('POST', '/api/student/orders', { items: [{ product_id: byEffect.skin_lq_day.id, quantity: 1 }] }, SH);
    eq(buyLq.status, 200, '兑换课堂检测皮肤 1 天');
    const buyTyping = await req('POST', '/api/student/orders', { items: [{ product_id: byEffect.skin_typing_day.id, quantity: 1 }] }, SH);
    eq(buyTyping.status, 200, '兑换打字平台皮肤 1 天');
    const me3 = await req('GET', '/api/student/me', null, SH);
    eq(me3.j.skins.lessonquiz.active, true, '课堂检测已解锁');
    eq(me3.j.skins.typing.active, true, '打字平台已解锁');
    eq(me3.j.student.total_points, 975, '再扣 15+5 分');
    await req('POST', '/api/student/skin', { target: 'lessonquiz', theme: 'ocean' }, SH);
    await req('POST', '/api/student/skin', { target: 'typing', theme: 'mint' }, SH);

    // 8) 套餐：三个平台同时加 1 天（在各自剩余时间上叠加）
    const pUntilBefore = untilMs((await req('GET', '/api/student/me', null, SH)).j.skins.points.until);
    const lqUntilBefore = untilMs((await req('GET', '/api/student/me', null, SH)).j.skins.lessonquiz.until);
    const tyUntilBefore = untilMs((await req('GET', '/api/student/me', null, SH)).j.skins.typing.until);
    const buyAll = await req('POST', '/api/student/orders', { items: [{ product_id: byEffect.skin_all_day.id, quantity: 1 }] }, SH);
    eq(buyAll.status, 200, '兑换三平台套餐 1 天');
    eq(buyAll.j.grantedTargets.join(','), 'points,lessonquiz,typing', '套餐同时发放三个平台');
    const me4 = await req('GET', '/api/student/me', null, SH);
    near(untilMs(me4.j.skins.points.until) - pUntilBefore, 86400000, 10 * 60000, '积分系统 +1 天');
    near(untilMs(me4.j.skins.lessonquiz.until) - lqUntilBefore, 86400000, 10 * 60000, '课堂检测 +1 天');
    near(untilMs(me4.j.skins.typing.until) - tyUntilBefore, 86400000, 10 * 60000, '打字平台 +1 天');
    eq(me4.j.student.total_points, 955, '再扣 20 分');

    // 9) 套餐永久：三个平台一起点亮
    const buyAllPerm = await req('POST', '/api/student/orders', { items: [{ product_id: byEffect.skin_all_perm.id, quantity: 1 }] }, SH);
    eq(buyAllPerm.status, 200, '兑换三平台永久套餐');
    const me5 = await req('GET', '/api/student/me', null, SH);
    eq(me5.j.skins.points.perm && me5.j.skins.lessonquiz.perm && me5.j.skins.typing.perm, true, '三个平台都是永久');
    eq(me5.j.student.total_points, 755, '再扣 200 分');

    // 10) 跨平台查询：按姓名+班级拿到颜色，并且允许跨域
    const lookup = await req('GET', '/api/skin/lookup?name=' + encodeURIComponent('测试甲') + '&class=' + encodeURIComponent('测试皮肤班'));
    eq(lookup.status, 200, 'lookup 能按姓名+班级找到学生');
    eq(lookup.headers.get('access-control-allow-origin'), '*', 'lookup 带 CORS 头');
    eq(lookup.j.skins.lessonquiz.theme, 'ocean', '课堂检测拿到海洋蓝');
    eq(lookup.j.skins.lessonquiz.colors && lookup.j.skins.lessonquiz.colors.primary, '#1D9AC4', '颜色色板一起返回');
    eq(lookup.j.skins.typing.theme, 'mint', '打字平台拿到薄荷绿');
    eq(lookup.j.skins.points.theme, 'sakura', '积分系统拿到樱花粉');
    const miss = await req('GET', '/api/skin/lookup?name=' + encodeURIComponent('查无此人') + '&class=' + encodeURIComponent('测试皮肤班'));
    eq(miss.status, 404, '查不到学生返回 404');

    // 11) 过期就失效（直接把库里的有效期改成过去）
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare("UPDATE student_skins SET perm=0, until='2000-01-01 00:00:00' WHERE student_id=? AND target='lessonquiz'").run(stu.j.id);
    db.close();
    const me6 = await req('GET', '/api/student/me', null, SH);
    eq(me6.j.skins.lessonquiz.active, false, '课堂检测过期后不再算解锁');
    eq(me6.j.skins.points.perm, true, '积分系统的永久不受影响');
    const deny2 = await req('POST', '/api/student/skin', { target: 'lessonquiz', theme: 'forest' }, SH);
    eq(deny2.status, 403, '过期后不能再换课堂检测皮肤');

    // 12) 老师端：新 effect 能存、旧 effect 自动归一化
    const mk = await req('POST', '/api/products', { name: '测试皮肤商品', category: '虚拟类', points: 1, effect: 'skin_lq_day' }, TH);
    eq(mk.status, 200, '老师新建皮肤商品');
    eq(mk.j.effect, 'skin_lq_day', '新 effect 保存成功');
    const legacy = await req('POST', '/api/products', { name: '测试旧商品', category: '虚拟类', points: 1, effect: 'skin_day' }, TH);
    eq(legacy.j.effect, 'skin_points_day', '旧 effect 自动归一化');
    const ed = await req('PUT', '/api/products/' + mk.j.id, { name: '测试皮肤商品', category: '虚拟类', points: 1, effect: '' }, TH);
    eq(ed.j.effect, '', 'effect 可以清空');

  } catch (e) {
    fail++;
    console.error('异常：' + (e && e.stack || e));
  } finally {
    await stop();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`\n${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
