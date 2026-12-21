// 虚拟奖品 · 三平台个性皮肤 界面验收（无头 Edge + CDP）
// 用法：node tools/_ui-skin.js
// 临时积分服务器 3096 + 临时库；截图落在 tools/_shots_skin/
// 最后会打开本机 7000/7400 的真实页面，只调用上色函数验证配色能落下去（不写任何数据）。
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PORT = Number(process.env.POINTS_SKIN_UI_PORT || 3096);
const CDP = 9346;
const BASE = 'http://127.0.0.1:' + PORT;
const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const SERVER = path.join(__dirname, '..', 'server.js');
const SHOT_DIR = path.join(__dirname, '_shots_skin');
const TEACHER_PW = 'skin-ui-pw';
const LQ = 'http://127.0.0.1:7000/quiz.html';
const TYPING = 'http://127.0.0.1:7400/index.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'points-skin-ui-'));
const dbPath = path.join(tmp, 'points.db');

let pass = 0, fail = 0;
const ok = (c, m, extra) => {
  if (c) { pass++; console.log('  ✓ ' + m); }
  else { fail++; console.log('  ✗ ' + m + (extra != null ? '  ' + JSON.stringify(extra).slice(0, 500) : '')); }
};

let server = null;
async function startServer() {
  server = spawn(process.execPath, [SERVER], {
    env: Object.assign({}, process.env, {
      PORT: String(PORT), DB_PATH: dbPath,
      POINTS_ACCESS_FILE: path.join(tmp, 'no-access.json'),
      POINTS_TEACHER_PASSWORD: TEACHER_PW,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', () => {});
  server.stderr.on('data', (d) => process.stderr.write('[points] ' + d));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/api/classes'); if (r.ok || r.status === 401) return; } catch (e) {}
    await sleep(200);
  }
  throw new Error('临时积分系统起不来');
}
async function api(method, p, body, headers) {
  const h = Object.assign({}, headers || {});
  if (body) h['Content-Type'] = 'application/json';
  const r = await fetch(BASE + p, { method, headers: h, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, j: await r.json().catch(() => ({})) };
}

async function up(url) {
  try { const r = await fetch(url); return true; } catch (e) { return false; }
}

(async () => {
  let edge = null, ws = null, send = null;
  try {
    await startServer();

    // --- 种子 ---
    const tl = await api('POST', '/api/teacher/login', { password: TEACHER_PW });
    const TH = { 'X-Points-Teacher-Token': tl.j.token };
    const cls = await api('POST', '/api/classes', { name: '测试皮肤班' }, TH);
    await api('POST', '/api/students', { class_id: cls.j.id, student_number: 1, name: '测试甲', total_points: 1000 }, TH);
    const prods = await api('GET', '/api/products');
    const byEffect = {};
    for (const p of prods.j) byEffect[p.effect] = p;
    if (!byEffect.skin_points_day || !byEffect.skin_lq_day || !byEffect.skin_all_day) throw new Error('皮肤商品没上架');

    // --- 无头 Edge ---
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    edge = spawn(EDGE, ['--headless=new', '--remote-debugging-port=' + CDP,
      '--user-data-dir=' + path.join(tmp, 'edge-profile'), '--no-first-run', '--disable-gpu',
      '--window-size=1200,900', BASE + '/student/login'], { stdio: 'ignore' });
    let page = null;
    for (let i = 0; i < 60; i++) {
      try {
        const list = await (await fetch('http://127.0.0.1:' + CDP + '/json/list')).json();
        page = list.find((t) => t.type === 'page' && t.url.startsWith('http'));
        if (page) break;
      } catch (e) {}
      await sleep(250);
    }
    if (!page) throw new Error('连不上无头 Edge');
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener('open', r));
    const pending = new Map();
    const errors = [];
    let msgId = 0;
    ws.addEventListener('message', (ev2) => {
      const m = JSON.parse(ev2.data);
      if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      if (m.method === 'Runtime.exceptionThrown') {
        const d = m.params.exceptionDetails || {};
        errors.push((d.exception && d.exception.description) || d.text || '未知异常');
      }
      if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
        errors.push(m.params.entry.text + ' ' + (m.params.entry.url || ''));
      }
    });
    send = (method, params) => new Promise((res) => { const id = ++msgId; pending.set(id, res); ws.send(JSON.stringify({ id, method, params: params || {} })); });
    const ev = async (expr) => {
      try { new Function('return ' + expr); }
      catch (e) { throw new Error('表达式语法错（' + e.message + '）：' + expr); }
      const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.result && r.result.exceptionDetails) throw new Error('页面报错：' + JSON.stringify(r.result.exceptionDetails).slice(0, 300));
      return r.result && r.result.result ? r.result.result.value : undefined;
    };
    const waitFor = async (expr, n, ms) => {
      for (let i = 0; i < (n || 30); i++) { if (await ev(expr)) return true; await sleep(ms || 300); }
      return false;
    };
    const shot = async (name) => {
      const r = await send('Page.captureScreenshot', { format: 'png' });
      if (r.result && r.result.data) {
        fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(r.result.data, 'base64'));
        console.log('  📷 ' + name);
      }
    };
    await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');

    console.log('\n-- 1. 学生登录进「我的主页」');
    await waitFor(`document.readyState==='complete'`, 20, 300);
    const login = await ev(`fetch('/api/student/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name:'测试甲',password:'123456',class_id:${cls.j.id}})}).then(r=>r.status)`);
    ok(login === 200, '学生登录接口 200');
    await ev(`(function(){location.href='/student/dashboard';return 1;})()`);
    const dashReady = await waitFor(`document.readyState==='complete' && !!document.getElementById('skinBtn') && document.getElementById('studentPoints') && document.getElementById('studentPoints').textContent==='1000.0'`, 40, 300);
    ok(dashReady, '主页加载完成，余额 1000');
    ok(await ev(`!!window.PointsSkin && typeof showSkinPicker==='function'`), '皮肤模块已加载');

    console.log('\n-- 2. 没解锁时：三个平台都锁着');
    await ev(`(function(){showSkinPicker();return 1;})()`);
    const modalOpen = await waitFor(`document.querySelectorAll('#skinGrid .skin-swatch').length>=7 && document.querySelectorAll('#skinTargets .skin-target').length===3`, 20, 300);
    ok(modalOpen, '皮肤弹窗有 7 个配色、3 个平台');
    ok(await ev(`document.querySelectorAll('#skinGrid .skin-swatch.locked').length>=7`), '未解锁时配色全部禁用');
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('还没有解锁')>=0`), '状态显示未解锁');
    ok(await ev(`document.querySelectorAll('#skinTargets .skin-lock').length===3 && document.getElementById('skinTargets').textContent.indexOf('🔒')>=0`), '三个平台标签都显示锁');
    ok(await ev(`!!document.getElementById('skinPreview') && document.getElementById('skinPreview').textContent.indexOf('预览')>=0`), '弹窗里有预览小样');
    // 没解锁也能点配色预览，但不会真的改页面
    const primaryBeforePreview = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()`);
    await ev(`(function(){document.querySelector('#skinGrid .skin-swatch[data-skin="ocean"]').click();return 1;})()`);
    await sleep(200);
    ok(await ev(`document.getElementById('skinPreview').textContent.indexOf('海洋蓝')>=0`), '没解锁也能预览海洋蓝');
    const lockedPrimary = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()`);
    ok(String(lockedPrimary) === String(primaryBeforePreview), '预览不会偷改页面配色', lockedPrimary + ' / 原 ' + primaryBeforePreview);
    ok(await ev(`document.querySelector('#skinGrid .skin-swatch[data-skin="ocean"]').classList.contains('selected')`), '预览的配色会高亮');
    await sleep(500);
    await shot('1_locked.png');
    await ev(`(function(){PointsSkin.close();return 1;})()`);

    console.log('\n-- 3. 只兑换积分系统 1 天（走真实下单接口）');
    const buy = await ev(`fetch('/api/student/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:[{product_id:${byEffect.skin_points_day.id},quantity:1}]})}).then(r=>r.json()).then(j=>JSON.stringify({virtual:j.virtual,targets:j.grantedTargets}))`);
    ok(/\"targets\":\[\"points\"\]/.test(String(buy)), '整单虚拟商品，只发放积分系统', buy);
    await ev(`(function(){location.reload();return 1;})()`);
    await waitFor(`document.readyState==='complete' && document.getElementById('studentPoints') && document.getElementById('studentPoints').textContent==='995.0'`, 40, 300);
    await waitFor(`!!window.PointsSkin`, 20, 200);
    await ev(`(function(){showSkinPicker();return 1;})()`);
    await waitFor(`document.querySelectorAll('#skinTargets .skin-target').length===3`, 20, 300);
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('体验至')>=0`), '默认停在积分系统，显示「体验至」');
    ok(await ev(`document.querySelectorAll('#skinGrid .skin-swatch.locked').length===0`), '积分系统配色可以点了');
    await ev(`(function(){document.querySelector('#skinTargets .skin-target[data-target="lessonquiz"]').click();return 1;})()`);
    await sleep(200);
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('课堂检测：🔒')>=0`), '切到课堂检测：仍未解锁');
    ok(await ev(`document.querySelectorAll('#skinGrid .skin-swatch.locked').length===7`), '课堂检测配色还是锁着');

    console.log('\n-- 4. 预览樱花粉 → 确认使用 → 关掉弹窗不保存会回退');
    await ev(`(function(){document.querySelector('#skinTargets .skin-target[data-target="points"]').click();return 1;})()`);
    await sleep(200);
    await ev(`(function(){document.querySelector('#skinGrid .skin-swatch[data-skin="sakura"]').click();return 1;})()`);
    await sleep(400);
    const primary = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()`);
    ok(String(primary).toLowerCase() === '#e85d8e', '预览樱花粉：页面当场变粉', primary);
    ok(await ev(`document.getElementById('skinPreview').textContent.indexOf('樱花粉')>=0`), '预览小样跟着樱花粉');
    ok(await ev(`document.getElementById('skinApplyBtn').style.display!=='none' && document.getElementById('skinApplyBtn').textContent.indexOf('使用这个颜色')>=0`), '出现「使用这个颜色」按钮');
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('樱花粉')<0`), '还没确认，状态不算已使用');
    await ev(`(function(){document.getElementById('skinApplyBtn').click();return 1;})()`);
    await sleep(800);
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('樱花粉')>=0`), '确认后状态显示正在用樱花粉');
    const headerBg = await ev(`getComputedStyle(document.querySelector('.shop-header')).backgroundImage`);
    ok(String(headerBg).indexOf('255, 155, 184') >= 0, '顶栏渐变跟着皮肤走', headerBg);
    // 再点海洋蓝只预览，直接关掉 → 退回已保存的樱花粉
    await ev(`(function(){document.querySelector('#skinGrid .skin-swatch[data-skin="ocean"]').click();return 1;})()`);
    await sleep(300);
    ok(await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toLowerCase()==='#1d9ac4'`), '预览海洋蓝生效');
    await ev(`(function(){PointsSkin.close();return 1;})()`);
    await sleep(300);
    ok(await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim().toLowerCase()==='#e85d8e'`), '没点使用就关掉：退回樱花粉');
    await shot('2_sakura_dashboard.png');

    await ev(`(function(){location.reload();return 1;})()`);
    await waitFor(`document.readyState==='complete' && !!window.PointsSkin`, 40, 300);
    await sleep(600);
    const primary2 = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--primary').trim()`);
    ok(String(primary2).toLowerCase() === '#e85d8e', '刷新后皮肤还在', primary2);

    console.log('\n-- 5. 再买课堂检测、打字、套餐；三个平台分开挑色');
    const buyMore = await ev(`(function(){
      var items=[{product_id:${byEffect.skin_lq_day.id},quantity:1},{product_id:${byEffect.skin_typing_day.id},quantity:1},{product_id:${byEffect.skin_all_day.id},quantity:1}];
      return fetch('/api/student/orders',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({items:items})}).then(r=>r.json()).then(j=>JSON.stringify(j.grantedTargets));
    })()`);
    ok(/lessonquiz/.test(String(buyMore)) && /typing/.test(String(buyMore)), '套餐 + 单平台一起发放', buyMore);
    await ev(`(function(){location.reload();return 1;})()`);
    await waitFor(`document.readyState==='complete' && document.getElementById('studentPoints') && document.getElementById('studentPoints').textContent==='955.0'`, 40, 300);
    await waitFor(`!!window.PointsSkin`, 20, 200);
    await ev(`(function(){showSkinPicker();return 1;})()`);
    await waitFor(`document.querySelectorAll('#skinTargets .skin-target').length===3`, 20, 300);
    ok(await ev(`document.querySelectorAll('#skinTargets .skin-lock').length===3 && document.getElementById('skinTargets').textContent.indexOf('🔒')<0`), '三个平台都解锁了（✅）');
    await ev(`(function(){document.querySelector('#skinTargets .skin-target[data-target="lessonquiz"]').click();return 1;})()`);
    await sleep(200);
    await ev(`(function(){document.querySelector('#skinGrid .skin-swatch[data-skin="ocean"]').click();return 1;})()`);
    await sleep(300);
    ok(await ev(`document.getElementById('skinPreview').textContent.indexOf('课堂检测')>=0 && document.getElementById('skinPreview').textContent.indexOf('海洋蓝')>=0`), '课堂检测预览小样是海洋蓝');
    const lqHref = await ev(`document.querySelector('#skinPreview a.sp-open') ? document.querySelector('#skinPreview a.sp-open').href : ''`);
    ok(/127\.0\.0\.1:7000\/index\.html\?skin_preview=ocean$/.test(String(lqHref)), '课堂检测有「打开真实页面」链接', lqHref);
    await ev(`(function(){document.getElementById('skinApplyBtn').click();return 1;})()`);
    await sleep(800);
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('海洋蓝')>=0`), '课堂检测确认使用海洋蓝');
    await ev(`(function(){document.querySelector('#skinTargets .skin-target[data-target="typing"]').click();return 1;})()`);
    await sleep(200);
    await ev(`(function(){document.querySelector('#skinGrid .skin-swatch[data-skin="mint"]').click();return 1;})()`);
    await sleep(300);
    const tyHref = await ev(`document.querySelector('#skinPreview a.sp-open') ? document.querySelector('#skinPreview a.sp-open').href : ''`);
    ok(/127\.0\.0\.1:7400\/index\.html\?skin_preview=mint$/.test(String(tyHref)), '打字平台有「打开真实页面」链接', tyHref);
    await ev(`(function(){document.getElementById('skinApplyBtn').click();return 1;})()`);
    await sleep(800);
    ok(await ev(`document.getElementById('skinStatus').textContent.indexOf('薄荷绿')>=0`), '打字平台确认使用薄荷绿');
    await sleep(300);
    await shot('3_three_targets.png');
    await ev(`(function(){PointsSkin.close();return 1;})()`);

    const lookup = await ev(`fetch('/api/skin/lookup?name='+encodeURIComponent('测试甲')+'&class='+encodeURIComponent('测试皮肤班')).then(r=>r.json()).then(j=>JSON.stringify({lq:j.skins.lessonquiz.theme,ty:j.skins.typing.theme,pt:j.skins.points.theme}))`);
    ok(/\"lq\":\"ocean\"/.test(String(lookup)) && /\"ty\":\"mint\"/.test(String(lookup)) && /\"pt\":\"sakura\"/.test(String(lookup)), '查皮肤接口拿到三套独立颜色', lookup);

    console.log('\n-- 6. 商城：虚拟分类 + 8 个皮肤商品');
    await ev(`(function(){location.href='/student/shop';return 1;})()`);
    await waitFor(`document.readyState==='complete' && document.querySelectorAll('#productGrid .product-card').length>=13`, 40, 300);
    await ev(`(function(){filterCategory('虚拟类');return 1;})()`);
    await sleep(300);
    const names = await ev(`Array.from(document.querySelectorAll('#productGrid .product-card .name')).map(n=>n.textContent).join('|')`);
    ok(String(names).split('|').length === 8, '虚拟分类里正好 8 个皮肤商品', names);
    ok(/课堂检测皮肤/.test(names) && /三平台皮肤套餐/.test(names), '能看到课堂检测皮肤和套餐', names);
    await shot('4_shop_virtual.png');

    // 真走一遍商城下单：成功后应提示「自动发放」并给「去挑皮肤」
    await ev(`(function(){ cart={}; saveCartToStorage(); addToCart(${byEffect.skin_all_day.id}); return 1; })()`);
    await ev(`(function(){ checkBalance(); return 1; })()`);
    await waitFor(`document.getElementById('confirmBtn') && getComputedStyle(document.getElementById('confirmBtn')).display!=='none'`, 25, 300);
    await ev(`(function(){ submitOrder(); return 1; })()`);
    const successText = await waitFor(`document.getElementById('checkoutMsg').textContent.indexOf('虚拟奖品已自动发放')>=0`, 40, 300);
    ok(successText, '商城下单后提示虚拟奖品已自动发放');
    ok(await ev(`Array.from(document.querySelectorAll('#checkoutMsg button')).some(function(b){return b.textContent.indexOf('去挑皮肤')>=0;})`), '成功框里有「去挑皮肤」按钮');

    console.log('\n-- 7. 教师端商品管理：9 种效果');
    await ev(`fetch('/api/teacher/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({password:'${TEACHER_PW}'})}).then(r=>r.status)`);
    await ev(`(function(){location.href='/teacher/products';return 1;})()`);
    const teaReady = await waitFor(`document.readyState==='complete' && document.getElementById('productEffect')`, 40, 300);
    ok(teaReady, '商品管理加载完成');
    ok(await ev(`document.getElementById('productEffect').options.length===9`), '效果下拉有 9 项（无 + 4 类×2）');
    ok(await ev(`document.body.textContent.indexOf('三平台套餐')>=0`), '商品卡上标出套餐效果');
    await shot('5_teacher_products.png');

    console.log('\n-- 8. 课堂检测 / 打字平台：上色函数能落下去');
    if (await up('http://127.0.0.1:7000/api/catalog')) {
      await ev(`(function(){location.href='${LQ}';return 1;})()`);
      const lqReady = await waitFor(`document.readyState==='complete' && !!window.LQSkin`, 40, 300);
      ok(lqReady, '课堂检测页加载了 skin-theme.js');
      await ev(`(function(){LQSkin.apply({primary:'#1D9AC4',dark:'#13799D',light:'#DFF4FB',bg:'#EAF7FB'});return 1;})()`);
      await sleep(200);
      const lqGreen = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(lqGreen).toLowerCase() === '#1d9ac4', '课堂检测 --green 变成海洋蓝', lqGreen);
      const lqSide = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--g-800').trim()`);
      ok(!!lqSide && String(lqSide).toLowerCase() !== '#275540', '侧栏深绿也跟着变', lqSide);
      await shot('6_lessonquiz_skin.png');
      // 用假身份+假 lookup 走一遍完整取色逻辑（不碰真实学生数据）
      await ev(`(function(){
        var orig = window.fetch;
        window.__lqOrig = orig;
        window.fetch = function(u){
          var url = String(u);
          if (url.indexOf('/api/student/me') === 0) return Promise.resolve({ok:true,json:function(){return Promise.resolve({name:'测试甲',className:'测试皮肤班'});}});
          if (url.indexOf('/api/skin/lookup') >= 0) return Promise.resolve({ok:true,json:function(){return Promise.resolve({found:true,skins:{lessonquiz:{active:true,colors:{primary:'#8563D9',dark:'#6A47BF',light:'#EFE9FC',bg:'#F4F0FF'}}}});}});
          return orig.apply(this, arguments);
        };
        LQSkin.refresh(); return 1;
      })()`);
      await sleep(600);
      const lqMock = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(lqMock).toLowerCase() === '#8563d9', '按姓名+班级取到葡萄紫', lqMock);
      await ev(`(function(){window.fetch=window.__lqOrig;LQSkin.clear();return 1;})()`);
      // 真实页面预览模式：URL 带 ?skin_preview=葡萄紫，直接按真实主题上色
      await ev(`(function(){location.href='${LQ}?skin_preview=grape';return 1;})()`);
      const lqPrevReady = await waitFor(`document.readyState==='complete' && !!window.LQSkin && !!document.getElementById('skinPreviewBar')`, 40, 300);
      ok(lqPrevReady, '课堂检测真实页面预览模式可用');
      const lqPrevGreen = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(lqPrevGreen).toLowerCase() === '#8563d9', '课堂检测真实页面按葡萄紫上色', lqPrevGreen);
      ok(await ev(`document.getElementById('skinPreviewBar').textContent.indexOf('不会保存')>=0`), '课堂检测预览页有「不会保存」提示');
      await shot('8_lessonquiz_real_preview.png');
    } else {
      ok(false, '课堂检测 7000 没启动，跳过上色验证');
    }
    if (await up('http://127.0.0.1:7400/')) {
      await ev(`(function(){location.href='${TYPING}';return 1;})()`);
      const tyReady = await waitFor(`document.readyState==='complete' && !!window.TypingSkin`, 40, 300);
      ok(tyReady, '打字平台页加载了 skin-theme.js');
      await ev(`(function(){TypingSkin.apply({primary:'#23A99A',dark:'#178277',light:'#DFF6F3',bg:'#ECFAF8'});return 1;})()`);
      await sleep(200);
      const tyGreen = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(tyGreen).toLowerCase() === '#23a99a', '打字平台 --green 变成薄荷绿', tyGreen);
      const tyTop = await ev(`getComputedStyle(document.querySelector('.topbar')).backgroundImage`);
      ok(String(tyTop).indexOf('35, 169, 154') >= 0, '顶栏也换成薄荷绿（原来写死校绿）', tyTop);
      await shot('7_typing_skin.png');
      // 假 token + 假 lookup 走一遍取色逻辑
      await ev(`(function(){
        sessionStorage.setItem('typing.token','fake-token');
        var orig = window.fetch;
        window.__tyOrig = orig;
        window.fetch = function(u){
          var url = String(u);
          if (url === '/api/student/me') return Promise.resolve({ok:true,json:function(){return Promise.resolve({profile:{name:'测试甲',className:'测试皮肤班'}});}});
          if (url.indexOf('/api/skin/lookup') >= 0) return Promise.resolve({ok:true,json:function(){return Promise.resolve({found:true,skins:{typing:{active:true,colors:{primary:'#F07F3C',dark:'#D65F1E',light:'#FDEBDD',bg:'#FFF3E9'}}}});}});
          return orig.apply(this, arguments);
        };
        TypingSkin.refresh(); return 1;
      })()`);
      await sleep(600);
      const tyMock = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(tyMock).toLowerCase() === '#f07f3c', '打字平台按姓名+班级取到日落橙', tyMock);
      await ev(`(function(){sessionStorage.removeItem('typing.token');window.fetch=window.__tyOrig;TypingSkin.clear();return 1;})()`);
      // 真实页面预览模式：URL 带 ?skin_preview=日落橙
      await ev(`(function(){location.href='${TYPING}?skin_preview=sunset';return 1;})()`);
      const tyPrevReady = await waitFor(`document.readyState==='complete' && !!window.TypingSkin && !!document.getElementById('skinPreviewBar')`, 40, 300);
      ok(tyPrevReady, '打字平台真实页面预览模式可用');
      const tyPrevGreen = await ev(`getComputedStyle(document.documentElement).getPropertyValue('--green').trim()`);
      ok(String(tyPrevGreen).toLowerCase() === '#f07f3c', '打字平台真实页面按日落橙上色', tyPrevGreen);
      ok(await ev(`document.getElementById('skinPreviewBar').textContent.indexOf('不会保存')>=0`), '打字平台预览页有「不会保存」提示');
      await shot('9_typing_real_preview.png');
    } else {
      ok(false, '打字平台 7400 没启动，跳过上色验证');
    }

    const realErrors = errors.filter((e) => !/favicon/i.test(e) && !/ERR_CONNECTION|Failed to load resource/.test(e));
    ok(realErrors.length === 0, '页面无 JS 报错', realErrors.slice(0, 3));
  } catch (e) {
    fail++;
    console.error('异常：' + (e && e.stack || e));
  } finally {
    try { if (ws) ws.close(); } catch (e) {}
    try { if (edge) edge.kill(); } catch (e) {}
    try { if (server) server.kill(); } catch (e) {}
    await sleep(500);
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`\n${pass} 通过，${fail} 失败`);
  process.exit(fail ? 1 : 0);
})();
