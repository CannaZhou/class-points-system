// ============================================================
// 班级积分兑换系统 - Zero-dependency Server
// Node.js 24+ 内置 SQLite + HTTP
// ============================================================
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const os = require('node:os');

// 端口和库路径可用环境变量覆盖：验收要在独立端口 + 独立测试库上跑，生产库一分都不能碰
const PORT = Number(process.env.PORT) || 3000;
const DB_PATH = process.env.DB_PATH ? path.resolve(process.env.DB_PATH) : path.join(__dirname, 'points.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

// ============================================================
// Database Setup
// ============================================================
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL');
db.exec('PRAGMA busy_timeout=5000');   // 备份/多进程占锁时先等，别立刻 SQLITE_BUSY

db.exec(`
  CREATE TABLE IF NOT EXISTS classes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE
  );
  CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    class_id INTEGER NOT NULL,
    student_number INTEGER NOT NULL,
    name TEXT NOT NULL,
    password TEXT DEFAULT '123456',
    total_points REAL DEFAULT 0,
    FOREIGN KEY (class_id) REFERENCES classes(id)
  );
  CREATE TABLE IF NOT EXISTS point_transactions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL,
    amount REAL NOT NULL,
    type TEXT NOT NULL CHECK(type IN ('add','deduct','redeem','refund')),
    reason TEXT DEFAULT '',
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (student_id) REFERENCES students(id)
  );
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    points REAL NOT NULL,
    unit TEXT DEFAULT '',
    image_emoji TEXT DEFAULT '📦',
    active INTEGER DEFAULT 1
  );
  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    student_id INTEGER NOT NULL,
    total_points REAL NOT NULL,
    status TEXT DEFAULT 'pending' CHECK(status IN ('pending','shipped','cancelled')),
    created_at TEXT DEFAULT (datetime('now','localtime')),
    FOREIGN KEY (student_id) REFERENCES students(id)
  );
  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL,
    product_name TEXT,
    quantity INTEGER NOT NULL,
    points_per_item REAL NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id)
  );
  CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reason_presets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    text TEXT NOT NULL,
    sign INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 0
  );
`);
// Add image_path column to products if not exists (for custom product images)
try { db.exec("ALTER TABLE products ADD COLUMN image_path TEXT DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE products ADD COLUMN stock INTEGER DEFAULT -1"); } catch(e) {}
try { db.exec("ALTER TABLE order_items ADD COLUMN product_id INTEGER DEFAULT 0"); } catch(e) {}
// 虚拟商品效果：''=无（只自动发放），skin_day=皮肤体验1天，skin_perm=皮肤永久
try { db.exec("ALTER TABLE products ADD COLUMN effect TEXT DEFAULT ''"); } catch(e) {}
// 学生个性皮肤：是否永久、有效期到（本地时间）、当前选的主题
try { db.exec("ALTER TABLE students ADD COLUMN skin_perm INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE students ADD COLUMN skin_until TEXT DEFAULT ''"); } catch(e) {}
try { db.exec("ALTER TABLE students ADD COLUMN skin_theme TEXT DEFAULT ''"); } catch(e) {}
// Add note column to point_transactions if not exists (教师自定义批注)
try { db.exec("ALTER TABLE point_transactions ADD COLUMN note TEXT DEFAULT ''"); } catch(e) {}

// 2026-10-26 课堂检测同步：流水加「来源」和「外部唯一键」，同一课同一项只保留一条。
// 历史流水自动落 source='manual'、external_key=NULL；部分唯一索引不含 NULL，老数据不会撞。
try { db.exec("ALTER TABLE point_transactions ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'"); } catch(e) {}
try { db.exec("ALTER TABLE point_transactions ADD COLUMN external_key TEXT"); } catch(e) {}
try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_point_tx_student_external
  ON point_transactions(student_id, external_key) WHERE external_key IS NOT NULL`); } catch(e) {}

// Seed default 常用批注（教师可在页面上自己增删改）
const presetCnt = db.prepare('SELECT COUNT(*) as c FROM reason_presets').get();
if (presetCnt.c === 0) {
  const insPreset = db.prepare('INSERT INTO reason_presets (text,sign,sort_order) VALUES (?,?,?)');
  [
    ['课堂表现好', 1], ['作业优秀', 1], ['主动发言', 1], ['帮助同学', 1],
    ['小组合作好', 1], ['进步明显', 1], ['竞赛获奖', 1], ['任务单完成好', 1],
    ['课堂纪律', -1], ['未交作业', -1], ['扰乱秩序', -1], ['未带材料', -1],
  ].forEach(([text, sign], i) => insPreset.run(text, sign, i));
  console.log('✅ 默认常用批注已设置');
}

// Seed default settings
const existingRules = db.prepare("SELECT value FROM settings WHERE key='exchange_rules'").get();
if (!existingRules) {
  db.prepare("INSERT INTO settings (key,value) VALUES (?,?)").run('exchange_rules',
    '💡 没兑换的积分不会清零，可以累积使用\n⭐ 上学期发放的星星奖励可以回兑成积分，但实物灯不退不换。本学期兑换的不可回兑。\n💪 每一分都珍贵，愿你心怀感恩，保持努力！'
  );
  console.log('✅ 默认兑换规则已设置');
}

// Seed default class
const row = db.prepare('SELECT id FROM classes WHERE name = ?').get('2021级4班');
if (!row) {
  db.prepare('INSERT INTO classes (name) VALUES (?)').run('2021级4班');
  console.log('✅ 默认班级已创建: 2021级4班');
}

// ============================================================
// 个性皮肤（2026-12-04）
// 三个平台各一套、价格不同，还能买「三平台套餐」。学生买完在积分系统里
// 分开挑颜色，课堂检测/打字平台通过 /api/skin/lookup 按姓名+班级取用。
// ============================================================
const SKIN_TARGETS = [
  { id: 'points',     name: '积分兑换系统', emoji: '🎨' },
  { id: 'lessonquiz', name: '课堂检测',     emoji: '📚' },
  { id: 'typing',     name: '打字平台',     emoji: '⌨️' },
];
const SKIN_TARGET_IDS = new Set(SKIN_TARGETS.map(t => t.id));

// colors 给三个平台共用：积分系统映射 --primary 等，课堂检测映射 --green/--g-*，
// 打字平台映射 --green/--bg。default 不覆盖任何颜色。
const SKIN_THEMES = [
  { id: 'default', name: '默认', emoji: '💙', colors: null, grad: '' },
  { id: 'sakura',  name: '樱花粉', emoji: '🌸', colors: { primary: '#E85D8E', dark: '#C93E70', light: '#FCE7F0', bg: '#FFF0F5' }, grad: 'linear-gradient(135deg, #FF9BB8, #E85D8E)' },
  { id: 'ocean',   name: '海洋蓝', emoji: '🌊', colors: { primary: '#1D9AC4', dark: '#13799D', light: '#DFF4FB', bg: '#EAF7FB' }, grad: 'linear-gradient(135deg, #38BDF8, #1D9AC4)' },
  { id: 'forest',  name: '森林绿', emoji: '🌿', colors: { primary: '#2E9E6B', dark: '#207A51', light: '#E2F5EC', bg: '#EDF8F2' }, grad: 'linear-gradient(135deg, #43B581, #2E9E6B)' },
  { id: 'sunset',  name: '日落橙', emoji: '🌅', colors: { primary: '#F07F3C', dark: '#D65F1E', light: '#FDEBDD', bg: '#FFF3E9' }, grad: 'linear-gradient(135deg, #FFB067, #F07F3C)' },
  { id: 'grape',   name: '葡萄紫', emoji: '🍇', colors: { primary: '#8563D9', dark: '#6A47BF', light: '#EFE9FC', bg: '#F4F0FF' }, grad: 'linear-gradient(135deg, #A78BFA, #8563D9)' },
  { id: 'mint',    name: '薄荷绿', emoji: '🍃', colors: { primary: '#23A99A', dark: '#178277', light: '#DFF6F3', bg: '#ECFAF8' }, grad: 'linear-gradient(135deg, #4FD1C5, #23A99A)' },
];
const SKIN_THEME_IDS = new Set(SKIN_THEMES.map(t => t.id));

// 商品效果 → 解锁哪些平台、是加天数还是永久
const SKIN_EFFECTS = {
  skin_points_day:  { targets: ['points'], days: true },
  skin_points_perm: { targets: ['points'], perm: true },
  skin_lq_day:      { targets: ['lessonquiz'], days: true },
  skin_lq_perm:     { targets: ['lessonquiz'], perm: true },
  skin_typing_day:  { targets: ['typing'], days: true },
  skin_typing_perm: { targets: ['typing'], perm: true },
  skin_all_day:     { targets: ['points', 'lessonquiz', 'typing'], days: true },
  skin_all_perm:    { targets: ['points', 'lessonquiz', 'typing'], perm: true },
};
// 12-04 白天先上架过 skin_day/skin_perm（只算积分系统），保留兼容
const LEGACY_EFFECTS = { skin_day: 'skin_points_day', skin_perm: 'skin_points_perm' };
const PRODUCT_EFFECT_IDS = new Set(['', ...Object.keys(SKIN_EFFECTS)]);
function normalizeEffect(v) {
  const e = String(v || '');
  const c = LEGACY_EFFECTS[e] || e;
  return PRODUCT_EFFECT_IDS.has(c) ? c : '';
}

// SQLite 的 datetime('now','localtime') 格式：YYYY-MM-DD HH:MM:SS，字符串比较即时间比较
function localStamp(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function skinThemeById(id) {
  for (const t of SKIN_THEMES) if (t.id === id) return t;
  return null;
}
function skinState(studentId, target) {
  const row = db.prepare('SELECT * FROM student_skins WHERE student_id=? AND target=?').get(studentId, target);
  const perm = !!(row && row.perm);
  const until = (row && row.until) || '';
  const theme = (row && row.theme) || '';
  return { active: !!(perm || (until && String(until) > localStamp())), perm, until, theme };
}
function allSkinStates(studentId) {
  const out = {};
  for (const t of SKIN_TARGETS) out[t.id] = skinState(studentId, t.id);
  return out;
}
// 给 lookup / 前端用：带上主题名和共用色板
function skinStateWithTheme(studentId, target) {
  const s = skinState(studentId, target);
  const t = s.active && s.theme ? skinThemeById(s.theme) : null;
  return { ...s, themeName: t ? t.name : '', colors: t ? t.colors : null };
}
function grantSkin(studentId, target, days, perm) {
  const row = db.prepare('SELECT * FROM student_skins WHERE student_id=? AND target=?').get(studentId, target);
  let until = (row && row.until) || '';
  let p = !!(row && row.perm);
  if (days > 0) {
    const now = new Date();
    const cur = until && until > localStamp(now) ? new Date(until.replace(' ', 'T')) : now;
    until = localStamp(new Date(cur.getTime() + days * 86400000));
  }
  if (perm) p = true;
  db.prepare(`INSERT INTO student_skins (student_id,target,perm,until,theme) VALUES (?,?,?,?,?)
    ON CONFLICT(student_id,target) DO UPDATE SET perm=excluded.perm, until=excluded.until`)
    .run(studentId, target, p ? 1 : 0, until, (row && row.theme) || '');
}
db.exec(`CREATE TABLE IF NOT EXISTS student_skins (
  student_id INTEGER NOT NULL,
  target TEXT NOT NULL,
  perm INTEGER DEFAULT 0,
  until TEXT DEFAULT '',
  theme TEXT DEFAULT '',
  PRIMARY KEY (student_id, target)
)`);
// 把 12-04 早先写在 students 表上的皮肤字段迁进 student_skins（只迁积分系统那套）
try {
  const legacySkinRows = db.prepare("SELECT id, skin_perm, skin_until, skin_theme FROM students WHERE skin_perm=1 OR (skin_until IS NOT NULL AND skin_until<>'') OR (skin_theme IS NOT NULL AND skin_theme<>'')").all();
  const insLegacy = db.prepare('INSERT OR IGNORE INTO student_skins (student_id,target,perm,until,theme) VALUES (?,?,?,?,?)');
  for (const s of legacySkinRows) insLegacy.run(s.id, 'points', s.skin_perm ? 1 : 0, String(s.skin_until || ''), String(s.skin_theme || ''));
} catch (e) { /* 老库还没加列之类，忽略 */ }

// Seed products
const cnt = db.prepare('SELECT COUNT(*) as c FROM products').get();
if (cnt.c === 0) {
  const insert = db.prepare('INSERT INTO products (name,category,points,unit,image_emoji) VALUES (?,?,?,?,?)');
  const items = [
    ['彩虹糖（小包）','糖果类',50,'包','🍬'],
    ['棒棒糖','糖果类',25,'颗','🍭'],
    ['瑞士糖','糖果类',15,'颗','🍬'],
    ['陈皮糖','糖果类',5,'颗','🍊'],
    ['笔芯','文具类',50,'支','✏️'],
    ['便利贴','文具类',20,'本','📝'],
    ['贴纸（单个图案）','文具类',1,'个图案','🌟'],
    ['本子','文具类',50,'本','📓'],
    ['USB智能语音灯','闪亮类',150,'个','💡'],
    ['手持发光星星灯','闪亮类',150,'个','⭐'],
    ['USB普通暖光灯','闪亮类',100,'个','💡'],
    ['USB迷你暖光灯','闪亮类',30,'个','🔦'],
    ['夜光珠','闪亮类',1.5,'颗','✨'],
  ];
  for (const p of items) insert.run(...p);
  console.log('✅ 商品已初始化（13种）');
}

// 皮肤商品只种一次：老师以后删掉/改价都尊重，不再重复上架。
// v2 扩成三个平台 + 套餐：先把旧的两条改名，再补齐缺的。
const skinSeedV1 = db.prepare("SELECT value FROM settings WHERE key='seed_skin_products_v1'").get();
const skinSeedV2 = db.prepare("SELECT value FROM settings WHERE key='seed_skin_products_v2'").get();
if (!skinSeedV1 || !skinSeedV2) {
  db.prepare("UPDATE products SET effect='skin_points_day', name='积分系统皮肤 · 体验1天' WHERE effect='skin_day'").run();
  db.prepare("UPDATE products SET effect='skin_points_perm', name='积分系统皮肤 · 永久' WHERE effect='skin_perm'").run();
  const skinDefs = [
    ['积分系统皮肤 · 体验1天', 5, '天', '🎨', 'skin_points_day'],
    ['积分系统皮肤 · 永久', 50, '个', '🌈', 'skin_points_perm'],
    ['课堂检测皮肤 · 体验1天', 15, '天', '📚', 'skin_lq_day'],
    ['课堂检测皮肤 · 永久', 150, '个', '🎓', 'skin_lq_perm'],
    ['打字平台皮肤 · 体验1天', 5, '天', '⌨️', 'skin_typing_day'],
    ['打字平台皮肤 · 永久', 50, '个', '⌨️', 'skin_typing_perm'],
    ['三平台皮肤套餐 · 体验1天', 20, '天', '🧩', 'skin_all_day'],
    ['三平台皮肤套餐 · 永久', 200, '个', '🧩', 'skin_all_perm'],
  ];
  const hasEffect = db.prepare('SELECT id FROM products WHERE effect=?');
  const insSkin = db.prepare('INSERT INTO products (name,category,points,unit,image_emoji,image_path,stock,effect) VALUES (?,?,?,?,?,?,?,?)');
  let added = 0;
  for (const [name, points, unit, emoji, effect] of skinDefs) {
    if (!hasEffect.get(effect)) { insSkin.run(name, '虚拟类', points, unit, emoji, '', -1, effect); added++; }
  }
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('seed_skin_products_v1','1')").run();
  db.prepare("INSERT OR REPLACE INTO settings (key,value) VALUES ('seed_skin_products_v2','1')").run();
  if (added) console.log(`✅ 虚拟奖品已上架：三平台皮肤/套餐 ${added} 个`);
}

// Migrate all existing student passwords to '123456'
const migrateResult = db.prepare("UPDATE students SET password='123456' WHERE password != '123456'").run();
if (migrateResult.changes > 0) {
  console.log(`✅ 已将 ${migrateResult.changes} 名学生的密码统一为 123456`);
}

// ============================================================
// 课堂检测同步：密钥（sync.config.json，或环境变量 POINTS_SYNC_API_KEY）
// 文件里只放一把 32 字节 hex；改文件不用重启（按 mtime 热读）。
// ============================================================
const SYNC_CONFIG_PATH = process.env.SYNC_CONFIG ? path.resolve(process.env.SYNC_CONFIG) : path.join(__dirname, 'sync.config.json');
let syncCfg = { mtime: -1, key: '' };
function syncKey() {
  if (process.env.POINTS_SYNC_API_KEY) return String(process.env.POINTS_SYNC_API_KEY).trim();
  try {
    const st = fs.statSync(SYNC_CONFIG_PATH);
    if (st.mtimeMs !== syncCfg.mtime) {
      const j = JSON.parse(fs.readFileSync(SYNC_CONFIG_PATH, 'utf8'));
      syncCfg = { mtime: st.mtimeMs, key: String((j && j.apiKey) || '').trim() };
    }
  } catch (e) {
    syncCfg = { mtime: syncCfg.mtime, key: '' };
  }
  return syncCfg.key;
}
function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// 同步请求的校验：全部在事务前做完，任何一条不合法整班拒绝、零写入
function validateQuizSync(p) {
  if (!p || typeof p !== 'object') return '请求体格式错误';
  if (p.source !== 'lessonquiz') return 'source 必须是 lessonquiz';
  if (!String(p.class || '').trim()) return '缺少班级';
  if (!Array.isArray(p.scopeKeys) || !p.scopeKeys.length) return 'scopeKeys 不能为空';
  if (p.scopeKeys.length > 200) return 'scopeKeys 过多';
  const scope = new Set();
  for (const k of p.scopeKeys) {
    if (typeof k !== 'string' || !k || k.length > 120 || /[\u0000-\u001f]/.test(k)) return 'scopeKeys 含非法键';
    if (scope.has(k)) return 'scopeKeys 有重复键：' + k;
    scope.add(k);
  }
  if (!Array.isArray(p.students) || p.students.length > 300) return 'students 过多';
  const names = new Set();
  for (const s of p.students) {
    if (!s || typeof s !== 'object') return '学生条目格式错误';
    const n = String(s.name || '').trim();
    if (!n || n.length > 40 || /[\u0000-\u001f]/.test(n)) return '学生姓名非法';
    if (names.has(n)) return '同一批里有重复姓名：' + n;
    names.add(n);
    if (!Array.isArray(s.items) || s.items.length > 60) return 'items 过多';
    const ks = new Set();
    for (const it of s.items) {
      if (!it || typeof it !== 'object') return '分数条目格式错误';
      if (it.kind !== 'quiz' && it.kind !== 'task') return 'kind 只能是 quiz / task';
      if (it.key !== 'lq:' + String(it.lessonId) + ':' + it.kind) return 'key 与 lessonId/kind 不一致：' + it.key;
      if (!scope.has(it.key)) return 'key 不在 scopeKeys 里：' + it.key;
      if (!Number.isInteger(it.max) || it.max <= 0) return '满分非法：' + it.key;
      if (!Number.isInteger(it.score) || it.score < 0 || it.score > it.max) return '分数非法：' + it.key;
      if (ks.has(it.key)) return '同一学生有重复 key：' + it.key;
      ks.add(it.key);
    }
  }
  return null;
}

// 覆盖式写入：同一 (学生, 课, 项目) 只保留一条流水，重同步改差额，绝不累加。
// 0 分 / 没分不写流水；以前有旧流水的，删掉并把分退回去。
function applyQuizSync(p) {
  const className = String(p.class).trim();
  const scopeKeys = [...new Set(p.scopeKeys.map(String))];
  const totals = { inserted: 0, updated: 0, unchanged: 0, removed: 0, skipped: 0, zero: 0 };

  const cls = db.prepare('SELECT id FROM classes WHERE name=?').get(className);
  if (!cls) {
    return {
      ok: true, source: 'lessonquiz', className, classFound: false,
      totals: { ...totals, skipped: p.students.length },
      students: [],
      skipped: p.students.map(s => ({ uid: String(s.uid || ''), name: String(s.name || '').trim(), reason: 'class_not_found' })),
    };
  }

  const rows = db.prepare('SELECT id,name FROM students WHERE class_id=?').all(cls.id);
  const byName = new Map();
  for (const r of rows) {
    const n = String(r.name || '').trim();
    if (!byName.has(n)) byName.set(n, []);
    byName.get(n).push(r);
  }

  const findTx = db.prepare('SELECT id, amount, reason, note FROM point_transactions WHERE student_id=? AND external_key=?');
  const insTx = db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason,note,source,external_key) VALUES (?,?,'add',?,?,'lessonquiz',?)");
  const updTx = db.prepare('UPDATE point_transactions SET amount=?, reason=?, note=? WHERE id=?');
  const updTextTx = db.prepare('UPDATE point_transactions SET reason=?, note=? WHERE id=?');
  const delTx = db.prepare('DELETE FROM point_transactions WHERE id=?');
  const addPointsTx = db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?');
  const kindOfKey = (k) => (String(k).endsWith(':quiz') ? 'quiz' : 'task');

  const outStudents = [];
  const skippedStudents = [];

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const stu of p.students) {
      const name = String(stu.name || '').trim();
      const hit = byName.get(name) || [];
      if (!hit.length) {
        skippedStudents.push({ uid: String(stu.uid || ''), name, reason: 'student_not_found' });
        continue;
      }
      if (hit.length > 1) {
        skippedStudents.push({ uid: String(stu.uid || ''), name, reason: 'ambiguous_name' });
        continue;
      }
      const sid = hit[0].id;
      const newMap = new Map();
      for (const it of stu.items) newMap.set(it.key, it);

      const counts = { inserted: 0, updated: 0, unchanged: 0, removed: 0, zero: 0 };
      const changes = [];
      for (const key of scopeKeys) {
        const it = newMap.get(key);
        const old = findTx.get(sid, key);
        const score = it ? Number(it.score) : null;
        const positive = it && score > 0;
        const title = it ? String(it.lessonTitle || it.lessonId).replace(/[\u0000-\u001f]/g, ' ').slice(0, 120) : '';
        // 「课堂检测」这个来源由 source 列 + 前端小标签表示，文案里不再重复一遍
        const reason = it ? (title + ' · ' + (it.kind === 'quiz' ? '小测' : '任务单')) : '';
        const note = it ? (score + '/' + Number(it.max)) : '';

        if (positive) {
          if (!old) {
            insTx.run(sid, score, reason, note, key);
            addPointsTx.run(score, sid);
            counts.inserted++; totals.inserted++;
            changes.push({ key, kind: it.kind, action: 'inserted', oldScore: null, newScore: score });
          } else if (Number(old.amount) !== score) {
            updTx.run(score, reason, note, old.id);
            addPointsTx.run(score - Number(old.amount), sid);
            counts.updated++; totals.updated++;
            changes.push({ key, kind: it.kind, action: 'updated', oldScore: Number(old.amount), newScore: score });
          } else {
            if (old.reason !== reason || old.note !== note) updTextTx.run(reason, note, old.id);
            counts.unchanged++; totals.unchanged++;
          }
        } else {
          if (old) {
            delTx.run(old.id);
            addPointsTx.run(-Number(old.amount), sid);
            counts.removed++; totals.removed++;
            changes.push({ key, kind: it ? it.kind : kindOfKey(key), action: 'removed', oldScore: Number(old.amount), newScore: null });
          } else if (it) {
            counts.zero++; totals.zero++;
          }
          // 没分且从没有过流水：什么都不做，也不计数
        }
      }
      outStudents.push({ uid: String(stu.uid || ''), name, studentId: sid, counts, changes });
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* 忽略 */ }
    throw e;
  }

  totals.skipped += skippedStudents.length;
  return { ok: true, source: 'lessonquiz', className, classFound: true, totals, students: outStudents, skipped: skippedStudents };
}

// ============================================================
// 指尖练字同步：直接读 _typing 的进度文件（同机同仓库），把 points.total
// 同步成一条 external_key='typing:total' 的流水；重同步只改差额，0 分撤销。
// 不依赖打字平台在线，也不改 _typing 的任何数据。
// ============================================================
const TYPING_DATA_DIR = process.env.TYPING_DATA_DIR
  ? path.resolve(process.env.TYPING_DATA_DIR)
  : path.join(__dirname, '..', '_typing', 'app', 'data', 'progress');

function readTypingScores() {
  let files;
  try {
    files = fs.readdirSync(TYPING_DATA_DIR);
  } catch (e) {
    const err = new Error('读不到指尖练字数据目录：' + TYPING_DATA_DIR);
    err.code = 'ENO_TYPING';
    throw err;
  }
  const map = new Map();
  for (const f of files) {
    if (!f.endsWith('.json') || f.endsWith('.bak')) continue;
    let p;
    const full = path.join(TYPING_DATA_DIR, f);
    try { p = JSON.parse(fs.readFileSync(full, 'utf8')); }
    catch (e) {
      // 主文件坏了就读 .bak；两个都坏就跳过，绝不能当成 0 分去撤销学生已有积分
      try { p = JSON.parse(fs.readFileSync(full + '.bak', 'utf8')); } catch (e2) { continue; }
    }
    const name = String(p.name || '').trim();
    const className = String(p.className || '').trim();
    if (!name || !className) continue;
    if (!p.points || !p.points.daily || typeof p.points.daily !== 'object') continue;
    const days = {};
    for (const [d, v] of Object.entries(p.points.daily)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) continue;
      const n = Math.max(0, Math.round(Number(v) || 0));
      if (n > 0) days[d] = n;
    }
    const total = Object.values(days).reduce((a, b) => a + b, 0);
    const key = className + '\u0000' + name;
    const prev = map.get(key);
    if (!prev || total > prev.total) map.set(key, { name, className, total, days });
  }
  return [...map.values()];
}

// 按日覆盖式同步：每个学生每天一条 typing:<YYYY-MM-DD>。
// 以前可能写过一条 typing:total（按累计总分），第一次按日同步时把它删掉并把分退回，
// 再按 points.daily 逐日写；当天分变了只改差额，天消失/变 0 就撤销。
function applyTypingSync(opts) {
  const scope = opts.scope === 'all' ? 'all' : 'class';
  const dryRun = !!opts.dry_run;
  const all = readTypingScores();
  let classNames;
  if (scope === 'class') {
    const cls = opts.class_name
      ? db.prepare('SELECT id,name FROM classes WHERE name=?').get(String(opts.class_name).trim())
      : db.prepare('SELECT id,name FROM classes WHERE id=?').get(Number(opts.class_id));
    if (!cls) {
      const err = new Error('班级不存在');
      err.status = 400;
      throw err;
    }
    classNames = [cls.name];
  } else {
    classNames = [...new Set(all.map((r) => r.className))].sort();
  }

  const summary = {
    classes: 0, matched: 0, dayEntries: 0, inserted: 0, updated: 0, unchanged: 0,
    removed: 0, zero: 0, skipped: 0, legacyRemoved: 0, deltaPoints: 0, totalTypingPoints: 0,
  };
  const classesOut = [];
  const skipped = [];

  const oldTypingTx = db.prepare("SELECT id, amount, reason, note, external_key FROM point_transactions WHERE student_id=? AND external_key LIKE 'typing:%'");
  const insTx = db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason,note,source,external_key) VALUES (?,?,'add',?,?,'typing',?)");
  const updTx = db.prepare("UPDATE point_transactions SET amount=?, reason=?, note=?, source='typing' WHERE id=?");
  const updTextTx = db.prepare('UPDATE point_transactions SET reason=?, note=? WHERE id=?');
  const delTx = db.prepare('DELETE FROM point_transactions WHERE id=?');
  const addPointsTx = db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?');

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const className of classNames) {
      const cls = db.prepare('SELECT id,name FROM classes WHERE name=?').get(className);
      const recs = all.filter((r) => r.className === className);
      const out = {
        name: className, classId: cls ? cls.id : null,
        matched: 0, dayEntries: 0, inserted: 0, updated: 0, unchanged: 0,
        removed: 0, zero: 0, skipped: 0, legacyRemoved: 0, deltaPoints: 0, students: [],
      };
      if (!cls) {
        out.skipped = recs.length;
        summary.skipped += recs.length;
        for (const r of recs) skipped.push({ name: r.name, className, reason: 'class_not_found' });
        classesOut.push(out);
        continue;
      }
      const rows = db.prepare('SELECT id,name FROM students WHERE class_id=?').all(cls.id);
      const byName = new Map();
      for (const r of rows) {
        const n = String(r.name || '').trim();
        if (!byName.has(n)) byName.set(n, []);
        byName.get(n).push(r);
      }

      for (const rec of recs) {
        const hit = byName.get(rec.name) || [];
        if (!hit.length) {
          out.skipped++; summary.skipped++;
          skipped.push({ name: rec.name, className, reason: 'student_not_found' });
          continue;
        }
        if (hit.length > 1) {
          out.skipped++; summary.skipped++;
          skipped.push({ name: rec.name, className, reason: 'ambiguous_name' });
          continue;
        }
        const sid = hit[0].id;
        out.matched++; summary.matched++;

        const oldRows = oldTypingTx.all(sid);
        const oldMap = new Map(oldRows.map((r) => [r.external_key, r]));
        const legacy = oldMap.get('typing:total');
        if (legacy) {
          oldMap.delete('typing:total');
          if (!dryRun) { delTx.run(legacy.id); addPointsTx.run(-Number(legacy.amount), sid); }
          out.legacyRemoved++; summary.legacyRemoved++;
          out.deltaPoints -= Number(legacy.amount); summary.deltaPoints -= Number(legacy.amount);
        }

        const dayKeys = Object.keys(rec.days).sort();
        for (const day of dayKeys) {
          const amount = rec.days[day];
          if (!(amount > 0)) continue;
          const key = 'typing:' + day;
          const old = oldMap.get(key);
          const reason = '指尖练字·' + day;
          const note = '当天 ' + amount + ' 分';
          out.dayEntries++; summary.dayEntries++;
          summary.totalTypingPoints += amount;
          if (!old) {
            if (!dryRun) { insTx.run(sid, amount, reason, note, key); addPointsTx.run(amount, sid); }
            out.inserted++; summary.inserted++;
            out.deltaPoints += amount; summary.deltaPoints += amount;
          } else {
            oldMap.delete(key);
            if (Number(old.amount) !== amount) {
              const delta = amount - Number(old.amount);
              if (!dryRun) { updTx.run(amount, reason, note, old.id); addPointsTx.run(delta, sid); }
              out.updated++; summary.updated++;
              out.deltaPoints += delta; summary.deltaPoints += delta;
            } else {
              if (!dryRun && (old.reason !== reason || old.note !== note)) updTextTx.run(reason, note, old.id);
              out.unchanged++; summary.unchanged++;
            }
          }
        }
        // 以前同步过、但当天分已经从 typing daily 里消失的 key：撤销
        for (const old of oldMap.values()) {
          if (!dryRun) { delTx.run(old.id); addPointsTx.run(-Number(old.amount), sid); }
          out.removed++; summary.removed++;
          out.deltaPoints -= Number(old.amount); summary.deltaPoints -= Number(old.amount);
        }
        if (!dayKeys.length) { out.zero++; summary.zero++; }
        out.students.push({
          name: rec.name, studentId: sid, days: dayKeys.length,
          total: rec.total, legacyRemoved: !!legacy,
        });
      }
      summary.classes++;
      classesOut.push(out);
    }
    if (dryRun) db.exec('ROLLBACK'); else db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (e2) { /* 忽略 */ }
    throw e;
  }

  return {
    ok: true, source: 'typing', scope, dryRun,
    dataDir: TYPING_DATA_DIR,
    classes: classesOut, summary, skipped,
  };
}

// ============================================================
// Helpers
// ============================================================
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
};

function getLocalIP() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) return iface.address;
    }
  }
  return '127.0.0.1';
}

function jsonBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let body = '';
    let tooBig = false;
    req.on('data', chunk => {
      if (tooBig) return;
      body += chunk;
      // 外部同步接口必须给上限，否则谁都能打一个几 MB 的包进来
      if (maxBytes && Buffer.byteLength(body) > maxBytes) {
        tooBig = true;
        const e = new Error('请求体过大');
        e.code = 'TOO_LARGE';
        reject(e);
      }
    });
    req.on('end', () => {
      if (tooBig) return;
      try { resolve(JSON.parse(body || '{}')); }
      catch (e) { reject(new Error('Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

function parseFormData(req) {
  return new Promise((resolve, reject) => {
    const boundary = req.headers['content-type']?.split('boundary=')[1];
    if (!boundary) return reject(new Error('No boundary'));
    const bufs = [];
    req.on('data', chunk => bufs.push(chunk));
    req.on('end', () => {
      const buf = Buffer.concat(bufs);
      const parts = [];
      const delim = Buffer.from('--' + boundary);
      const crlf = Buffer.from('\r\n');
      let pos = 0;
      // Skip preamble
      while (pos < buf.length) {
        const idx = buf.indexOf(delim, pos);
        if (idx === -1) break;
        const endLine = buf.indexOf(crlf, idx + delim.length);
        if (endLine === -1) break;
        const line = buf.slice(idx + delim.length, endLine).toString().trim();
        if (line === '--') break;
        // Find double crlf (headers end)
        const hdrEnd = buf.indexOf(Buffer.from('\r\n\r\n'), endLine);
        if (hdrEnd === -1) break;
        const hdrStr = buf.slice(endLine + 2, hdrEnd).toString();
        const nameMatch = hdrStr.match(/name="([^"]+)"/);
        const filenameMatch = hdrStr.match(/filename="([^"]+)"/);
        // Find next boundary
        const nextDelim = buf.indexOf(delim, hdrEnd + 4);
        if (nextDelim === -1) break;
        // Content is between hdrEnd+4 and nextDelim-2 (strip trailing \r\n)
        let contentEnd = nextDelim;
        if (buf[nextDelim - 2] === 0x0d && buf[nextDelim - 1] === 0x0a) contentEnd = nextDelim - 2;
        const content = buf.slice(hdrEnd + 4, contentEnd);
        parts.push({
          name: nameMatch ? nameMatch[1] : '',
          filename: filenameMatch ? filenameMatch[1] : null,
          data: content
        });
        pos = nextDelim;
      }
      resolve(parts);
    });
    req.on('error', reject);
  });
}

/**
 * Decode a text buffer with automatic encoding detection.
 * 1. Strips UTF-8 BOM if present
 * 2. Tries UTF-8 — if no replacement chars (�), keeps it
 * 3. Falls back to GBK (common for Chinese Windows Excel exports)
 */
function decodeTextBuffer(buf) {
  // Strip UTF-8 BOM (EF BB BF)
  if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
    buf = buf.slice(3);
  }
  // Try UTF-8 first
  const utf8text = buf.toString('utf-8');
  if (!utf8text.includes('�')) {
    return utf8text;
  }
  // Fallback to GBK
  try {
    return new TextDecoder('gbk', { fatal: false }).decode(buf);
  } catch {
    return utf8text;
  }
}

// ============================================================
// 兑换资格：谁可以进积分系统
// ============================================================
// points-access.json 由 tools/build-points-access.js 从「规则小测验」成绩表生成：
// 最高分 ≥ 阈值（默认 90）的同学才放行，其余同学登录直接被挡。
// 文件不存在 / enabled:false = 不限制（等于上线前的行为）。按 mtime 热重载，
// 老师重跑生成脚本后不用重启 3000。
const ACCESS_FILE = process.env.POINTS_ACCESS_FILE
  ? path.resolve(process.env.POINTS_ACCESS_FILE)
  : path.join(__dirname, 'points-access.json');
const NO_GATE = { enabled: false, size: 0, set: null, threshold: null, updatedAt: '', note: '', unmatched: [] };
let accessCache = { mtime: -1, gate: NO_GATE };
function accessKey(className, name) { return String(className) + '\u0000' + String(name); }
function loadAccess(force) {
  let st = null;
  try { st = fs.statSync(ACCESS_FILE); } catch (e) { /* 没这个文件 */ }
  if (!st) {
    if (accessCache.mtime !== 0) console.log('[兑换资格] 没有 points-access.json，学生端不限制');
    accessCache = { mtime: 0, gate: NO_GATE };
    return accessCache.gate;
  }
  if (!force && st.mtimeMs === accessCache.mtime) return accessCache.gate;
  try {
    const j = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
    const set = new Set();
    for (const s of j.students || []) if (s && s.name) set.add(accessKey(s.className, s.name));
    const gate = {
      enabled: j.enabled !== false, set, size: set.size,
      threshold: Number.isFinite(Number(j.threshold)) ? Number(j.threshold) : null,
      updatedAt: j.updatedAt || '', note: j.note || '',
      unmatched: Array.isArray(j.unmatched) ? j.unmatched : [],
    };
    accessCache = { mtime: st.mtimeMs, gate };
    console.log(`[兑换资格] ${gate.enabled ? '已开启' : '已关闭'}：${gate.size} 人（更新于 ${gate.updatedAt || '未知'}）`);
  } catch (e) {
    // 文件坏了宁可当「不限制」，也不能把全校学生锁在门外；老师重跑生成脚本即可修复
    console.error('[兑换资格] points-access.json 读不出来，先按不限制处理：' + e.message);
    accessCache = { mtime: st.mtimeMs, gate: NO_GATE };
  }
  return accessCache.gate;
}
function accessGate() { return loadAccess(false); }
function accessAllowed(className, name) {
  const g = accessGate();
  return !g.enabled || g.set.has(accessKey(className, name));
}
function accessDenyMsg(g) {
  const score = g.threshold ? `${g.threshold} 分及以上` : '达标';
  return `本次积分兑换只对「2026 新学期信息科技规则小测验」得 ${score}的同学开放，`
    + `你的最高分还没到，先回去把规则小测验做到 ${score}再来吧。`;
}

let sessions = {};
const SESSION_TTL = 24 * 60 * 60 * 1000;

function getSession(sid) {
  const s = sessions[sid];
  if (!s) return null;
  if (Date.now() - s.created > SESSION_TTL) {
    delete sessions[sid];
    return null;
  }
  return s;
}

function sendJSON(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function sendError(res, msg, status = 400) {
  sendJSON(res, { error: msg }, status);
}

function getCookie(req, name) {
  const c = req.headers.cookie || '';
  const m = c.match(new RegExp('(?:^|;)\\s*' + name + '=([^;]+)'));
  return m ? decodeURIComponent(m[1]) : null;
}

// ---------- 教师端登录（2026-12-03）----------
// 密码默认 test1234（和校园问卷/课程管理一致），可在 teacher.config.json 或
// 环境变量 POINTS_TEACHER_PASSWORD 里改；只存哈希用于比较。
let TEACHER_PASSWORD = process.env.POINTS_TEACHER_PASSWORD || 'test1234';
try {
  const c = JSON.parse(fs.readFileSync(path.join(__dirname, 'teacher.config.json'), 'utf8'));
  if (c && c.password) TEACHER_PASSWORD = String(c.password);
} catch (e) { /* 没有配置文件就用默认 */ }
const TEACHER_PW_HASH = crypto.createHash('sha256').update(TEACHER_PASSWORD).digest();
const teacherSessions = {};
function teacherPasswordOk(input) {
  const h = crypto.createHash('sha256').update(String(input == null ? '' : input)).digest();
  return h.length === TEACHER_PW_HASH.length && crypto.timingSafeEqual(h, TEACHER_PW_HASH);
}
function getTeacherSession(req) {
  const sid = getCookie(req, 'teacher_sid') || req.headers['x-points-teacher-token'] || '';
  const s = sid ? teacherSessions[sid] : null;
  if (!s) return null;
  if (Date.now() - s.created > SESSION_TTL) { delete teacherSessions[sid]; return null; }
  return s;
}
function teacherLoggedIn(req) { return !!getTeacherSession(req); }
function isTeacherApi(p, method) {
  if (p === '/teacher/login' || p === '/teacher/logout') return false;
  if (p.startsWith('/student/')) return false;
  if (p.startsWith('/external/') || p === '/typing/sync') return false;
  if (p === '/products' && method === 'GET') return false;              // 学生商城
  if (p === '/settings/exchange_rules' && method === 'GET') return false; // 学生规则
  if (p === '/teacher/access') return true;
  if (p.startsWith('/students') || p.startsWith('/classes') || p.startsWith('/reason-presets')
    || p.startsWith('/notes') || p.startsWith('/orders') || p.startsWith('/upload')) return true;
  if (p === '/products/all') return true;
  if (p.startsWith('/products') && method !== 'GET') return true;
  if (p.startsWith('/settings/') && method === 'PUT') return true;
  return false;
}

function requireStudent(req, res) {
  const sid = getCookie(req, 'student_sid') || req.headers['x-points-token'] || '';
  const session = sid ? getSession(sid) : null;
  if (!session || !session.studentId) {
    sendError(res, '未登录', 401);
    return null;
  }
  // 兑换资格：名单外的同学连已经登录的会话也一并挡掉（老师改名单后立刻生效）
  const gate = accessGate();
  if (gate.enabled) {
    const row = db.prepare('SELECT s.name, c.name AS className FROM students s JOIN classes c ON c.id = s.class_id WHERE s.id = ?').get(session.studentId);
    if (!row || !accessAllowed(row.className, row.name)) {
      sendError(res, accessDenyMsg(gate), 403);
      return null;
    }
  }
  return session.studentId;
}

// ============================================================
// Routing
// ============================================================
async function handleRequest(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;
  const method = req.method;

  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
  if (method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  try {
    // ============================================================
    // 从课堂检测平台一键进来：/student/sso?t=<票据>
    // 票据由课堂检测那边用同步用的 apiKey 签（姓名|班级|过期时间，3 分钟有效），
    // 验签通过就直接建会话，学生不用在积分系统里再输一遍姓名和密码。验不过就回登录页，跟手动登一样。
    // ============================================================
    if (pathname === '/student/sso' && method === 'GET') {
      const toLogin = (why) => {
        res.writeHead(302, {
          Location: '/student/login' + (why ? '?deny=' + encodeURIComponent(why) : ''),
          'Cache-Control': 'no-store',
        });
        res.end();
      };
      const key = syncKey();
      if (!key) return toLogin('积分系统还没配置同步密钥，请老师检查 sync.config.json');
      const raw = String(url.searchParams.get('t') || '');
      const dot = raw.lastIndexOf('.');
      if (dot <= 0) return toLogin('');
      const payload = raw.slice(0, dot);
      const sig = raw.slice(dot + 1);
      const want = crypto.createHmac('sha256', key).update(payload).digest('base64url');
      const a = Buffer.from(want);
      const b = Buffer.from(sig);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return toLogin('');
      let info = null;
      try { info = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch (e) { return toLogin(''); }
      if (!info || !info.n || !info.e || info.e * 1000 < Date.now()) {
        return toLogin('链接过期了，请从课堂检测平台重新点一次「积分兑换」');
      }
      // 先按姓名+班级认人；班级对不上（转班了之类）再退回只按姓名找，只有一个才认
      let row = null;
      if (info.c) {
        row = db.prepare('SELECT s.*, c.name AS class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.name=? AND c.name=?')
          .get(info.n, info.c);
      }
      if (!row) {
        const rows = db.prepare('SELECT s.*, c.name AS class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.name=?')
          .all(info.n);
        if (rows.length === 1) row = rows[0];
      }
      if (!row) return toLogin(`积分系统里没有找到「${info.n}」，请让老师把你加进名单`);
      const gate = accessGate();
      if (!accessAllowed(row.class_name, row.name)) return toLogin(accessDenyMsg(gate));
      const sid = crypto.randomBytes(16).toString('hex');
      sessions[sid] = { studentId: row.id, created: Date.now() };
      res.writeHead(302, {
        'Set-Cookie': `student_sid=${sid}; Path=/; HttpOnly; Max-Age=86400`,
        Location: '/student/dashboard?t=' + encodeURIComponent(sid),
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    // ============================================================
    // STATIC FILES
    // ============================================================
    if (!pathname.startsWith('/api/')) {
      const isTeacherLogin = pathname === '/teacher/login' || pathname === '/teacher/login.html';
      // 教师页 HTML 公开（页面里没有数据），数据接口由 /api 统一校验 token/cookie；
      // 页面加载后 points-auth.js 发现没登录会跳 /teacher/login。
      let filePath = path.join(__dirname, 'public', pathname === '/' ? 'student/login.html' : pathname);
      // Default to index.html for directory paths
      // ⚠ 根路径已经指向 student/login.html 了，别再按「目录」补一次 index.html：
      //   补了就成了 public/student/login.html/index.html，根地址一律 404（2026-10-26 修）。
      if (pathname.endsWith('/') && pathname !== '/') filePath = path.join(filePath, 'index.html');
      // Specific routes
      if (pathname === '/teacher' || pathname === '/teacher/') filePath = path.join(__dirname, 'public', 'teacher', 'index.html');
      if (isTeacherLogin) filePath = path.join(__dirname, 'public', 'teacher', 'login.html');
      if (pathname === '/student' || pathname === '/student/') filePath = path.join(__dirname, 'public', 'student', 'login.html');

      const ext = path.extname(filePath);
      const mime = MIME[ext] || 'application/octet-stream';
      // 页面（html）不缓存：老师改了页面，学生下次打开就该是新版，不然会一直跑旧的
      const pageHeaders = ext === '.html' ? { 'Cache-Control': 'no-cache' } : {};

      try {
        const data = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': mime, ...pageHeaders, ...cors });
        res.end(data);
      } catch (e) {
        // Try appending .html for extensionless URLs (e.g. /teacher/products → products.html)
        if (!path.extname(filePath)) {
          try {
            const htmlPath = filePath + '.html';
            const data = fs.readFileSync(htmlPath);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', ...cors });
            res.end(data);
            return;
          } catch (e2) { /* fall through to 404 */ }
        }
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('404 Not Found');
      }
      return;
    }

    // ============================================================
    // API ROUTES
    // ============================================================
    const apiPath = pathname.replace('/api', '');

    // --- 教师登录（密码默认 test1234，可在 teacher.config.json 改）---
    if (apiPath === '/teacher/login' && method === 'POST') {
      const body = await jsonBody(req);
      if (!teacherPasswordOk(body && body.password)) return sendError(res, '教师密码不对', 401);
      const sid = crypto.randomBytes(16).toString('hex');
      teacherSessions[sid] = { created: Date.now() };
      res.setHeader('Set-Cookie', `teacher_sid=${sid}; Path=/; HttpOnly; Max-Age=86400`);
      return sendJSON(res, { success: true, token: sid });
    }
    if (apiPath === '/teacher/logout' && method === 'POST') {
      const sid = getCookie(req, 'teacher_sid');
      if (sid) delete teacherSessions[sid];
      res.setHeader('Set-Cookie', 'teacher_sid=; Path=/; Max-Age=0');
      return sendJSON(res, { success: true });
    }

    // 教师后台/接口统一要教师会话；学生端商品、规则、外部同步不受影响
    if (isTeacherApi(apiPath, method) && !teacherLoggedIn(req)) {
      return sendError(res, '教师未登录', 401);
    }

    // --- 外部系统写入（服务间，X-API-Key）---
    if (apiPath === '/external/quiz-sync' && method === 'POST') {
      const key = syncKey();
      if (!key) return sendError(res, '同步接口未配置（sync.config.json 里没有 apiKey）', 503);
      if (!safeEqual(req.headers['x-api-key'], key)) return sendError(res, '无效的同步密钥', 401);
      const body = await jsonBody(req, 2 * 1024 * 1024);
      const bad = validateQuizSync(body);
      if (bad) return sendError(res, bad, 400);
      return sendJSON(res, applyQuizSync(body));
    }

    // --- 指尖练字同步（教师端按钮；读本机 _typing 数据，不改打字平台）---
    if (apiPath === '/typing/sync' && method === 'POST') {
      const key = syncKey();
      if (!key) return sendError(res, '同步接口未配置（sync.config.json 里没有 apiKey）', 503);
      if (!safeEqual(req.headers['x-api-key'], key)) return sendError(res, '无效的同步密钥', 401);
      const body = await jsonBody(req, 64 * 1024);
      const scope = body.scope === 'all' ? 'all' : body.scope === 'class' ? 'class' : '';
      if (!scope) return sendError(res, 'scope 只能是 class 或 all');
      let classId = null;
      const className = String(body.class || '').trim();
      if (scope === 'class') {
        if (!className) {
          classId = Number(body.class_id);
          if (!Number.isInteger(classId) || classId <= 0) return sendError(res, '缺少 class_id 或 class');
        }
      }
      try {
        return sendJSON(res, applyTypingSync({ scope, class_id: classId, class_name: className, dry_run: !!body.dry_run }));
      } catch (e) {
        if (e.code === 'ENO_TYPING') return sendError(res, e.message, 503);
        return sendError(res, e.message || '同步失败', e.status || 500);
      }
    }

    // --- Students ---
    if (apiPath === '/students' && method === 'GET') {
      const classId = url.searchParams.get('class_id');
      let rows;
      if (classId) {
        rows = db.prepare(`SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.class_id=? ORDER BY s.student_number`).all(parseInt(classId));
      } else {
        rows = db.prepare(`SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id ORDER BY c.name, s.student_number`).all();
      }
      return sendJSON(res, rows);
    }

    if (apiPath === '/students' && method === 'POST') {
      const body = await jsonBody(req);
      if (!body.student_number || !body.name) return sendError(res, '学号和姓名不能为空');
      const classId = body.class_id || (db.prepare('SELECT id FROM classes ORDER BY id LIMIT 1').get() || {}).id || 1;
      const existing = db.prepare('SELECT id FROM students WHERE class_id=? AND student_number=?').get(classId, parseInt(body.student_number));
      if (existing) return sendError(res, '该学号已存在');
      const r = db.prepare('INSERT INTO students (class_id,student_number,name,password,total_points) VALUES (?,?,?,?,?)')
        .run(classId, parseInt(body.student_number), body.name, '123456', parseFloat(body.total_points) || 0);
      return sendJSON(res, db.prepare('SELECT * FROM students WHERE id=?').get(r.lastInsertRowid));
    }

    // Batch add/deduct points for multiple students at once
    if (apiPath === '/students/batch-points' && method === 'POST') {
      const body = await jsonBody(req);
      const ids = Array.isArray(body.student_ids) ? body.student_ids.map(Number).filter(Number.isInteger) : [];
      const amount = parseFloat(body.amount);
      if (ids.length === 0) return sendError(res, '请先选择学生');
      if (!amount) return sendError(res, '请输入有效分值');

      const reason = (body.reason || '').trim() || (amount > 0 ? '批量加分' : '批量扣分');
      const note = String(body.note || '').trim();
      const type = amount > 0 ? 'add' : 'deduct';
      const updateStmt = db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?');
      const txStmt = db.prepare('INSERT INTO point_transactions (student_id,amount,type,reason,note) VALUES (?,?,?,?,?)');
      const existsStmt = db.prepare('SELECT id FROM students WHERE id=?');
      const updated = [];

      db.exec('BEGIN');
      try {
        for (const id of ids) {
          if (!existsStmt.get(id)) continue;
          updateStmt.run(amount, id);
          txStmt.run(id, amount, type, reason, note);
          updated.push(id);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        return sendError(res, '批量操作失败：' + e.message, 500);
      }

      const rows = updated.map(id => db.prepare('SELECT * FROM students WHERE id=?').get(id));
      return sendJSON(res, { success: true, count: updated.length, amount, reason, students: rows });
    }

    if (apiPath === '/students/import' && method === 'POST') {
      const parts = await parseFormData(req);
      const filePart = parts.find(p => p.name === 'file');
      if (!filePart) return sendError(res, '请上传文件');

      const classIdPart = parts.find(p => p.name === 'class_id');
      let classId = classIdPart ? parseInt(classIdPart.data.toString()) : null;
      if (!classId) {
        const cls = db.prepare('SELECT id FROM classes WHERE name=?').get('2021级4班');
        classId = cls ? cls.id : db.prepare('INSERT INTO classes (name) VALUES (?)').run('2021级4班').lastInsertRowid;
      }
      const clearPart = parts.find(p => p.name === 'clear');
      const clear = clearPart && clearPart.data.toString() === 'true';

      if (clear) {
        db.prepare('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE student_id IN (SELECT id FROM students WHERE class_id=?))').run(classId);
        db.prepare('DELETE FROM orders WHERE student_id IN (SELECT id FROM students WHERE class_id=?)').run(classId);
        db.prepare('DELETE FROM point_transactions WHERE student_id IN (SELECT id FROM students WHERE class_id=?)').run(classId);
        db.prepare('DELETE FROM students WHERE class_id=?').run(classId);
      }

      // Detect file type from filename
      const filename = (filePart.filename || '').toLowerCase();
      let rows = [];

      if (filename.endsWith('.csv')) {
        // Parse CSV  (auto-detect encoding: UTF-8 BOM / GBK)
        const text = decodeTextBuffer(filePart.data);
        const lines = text.split(/\r?\n/).filter(l => l.trim());
        for (let i = 1; i < lines.length; i++) {
          const cols = lines[i].split(',');
          if (cols.length < 2) continue;
          const sn = parseInt(cols[0].trim());
          if (isNaN(sn)) continue;
          const name = String(cols[1] || '').trim();
          if (!name) continue;
          const pts = parseFloat(cols[2]) || 0;
          rows.push([sn, name, pts]);
        }
      } else if (filename.endsWith('.xlsx') || filename.endsWith('.xls')) {
        // Try to use a bundled xlsx or fallback with clear error
        try {
          // Check if a local copy exists
          const xlsxPath = path.join(__dirname, 'lib', 'xlsx.full.min.js');
          if (fs.existsSync(xlsxPath)) {
            const XLSX = require(xlsxPath);
            const wb = XLSX.read(filePart.data, { type: 'buffer' });
            const sheet = wb.Sheets[wb.SheetNames[0]];
            const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });
            for (let i = 1; i < data.length; i++) {
              const row = data[i];
              if (!row || !row[0]) continue;
              const sn = parseInt(row[0]);
              if (isNaN(sn)) continue;
              const name = String(row[1] || '').trim();
              if (!name) continue;
              const pts = parseFloat(row[2]) || 0;
              rows.push([sn, name, pts]);
            }
          } else {
            return sendError(res, '请在教师端使用CSV格式导入（或复制 xlsx.full.min.js 到 lib/ 目录）');
          }
        } catch (e) {
          return sendError(res, '解析xlsx失败，请使用CSV格式: ' + e.message);
        }
      } else {
        return sendError(res, '不支持的文件格式，请上传 .csv 或 .xlsx 文件');
      }

      let imported = 0;
      const insertS = db.prepare('INSERT INTO students (class_id,student_number,name,password,total_points) VALUES (?,?,?,?,?)');
      const updateS = db.prepare('UPDATE students SET name=?,total_points=? WHERE class_id=? AND student_number=?');

      for (const [sn, name, pts] of rows) {
        const existing = db.prepare('SELECT id FROM students WHERE class_id=? AND student_number=?').get(classId, sn);
        if (existing) {
          updateS.run(name, pts, classId, sn);
        } else {
          insertS.run(classId, sn, name, '123456', pts);
        }
        imported++;
      }
      return sendJSON(res, { success: true, count: imported, message: `成功导入 ${imported} 名学生` });
    }

    // Seed from pre-built CSV
    if (apiPath === '/students/seed' && method === 'POST') {
      const csvPath = path.join(__dirname, 'data', 'students_import.csv');
      if (!fs.existsSync(csvPath)) return sendError(res, '种子数据文件不存在');

      try {
        const cls = db.prepare('SELECT id FROM classes WHERE name=?').get('2021级4班');
        const classId = cls ? cls.id : 1;

        // Clear existing
        db.prepare('DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE student_id IN (SELECT id FROM students WHERE class_id=?))').run(classId);
        db.prepare('DELETE FROM orders WHERE student_id IN (SELECT id FROM students WHERE class_id=?)').run(classId);
        db.prepare('DELETE FROM point_transactions WHERE student_id IN (SELECT id FROM students WHERE class_id=?)').run(classId);
        db.prepare('DELETE FROM students WHERE class_id=?').run(classId);

        const raw = fs.readFileSync(csvPath);
        const text = decodeTextBuffer(raw);
        const lines = text.split(/\r?\n/).filter(l => l.trim());
        const insertS = db.prepare('INSERT INTO students (class_id,student_number,name,password,total_points) VALUES (?,?,?,?,?)');
        let count = 0;

        for (let i = 1; i < lines.length; i++) {
          const cols = lines[i].split(',');
          if (cols.length < 2) continue;
          const sn = parseInt(cols[0].trim());
          const name = String(cols[1] || '').trim();
          if (!sn || !name) continue;
          const pts = parseFloat(cols[2]) || 0;
          insertS.run(classId, sn, name, '123456', pts);
          count++;
        }

        return sendJSON(res, { success: true, count, message: `成功导入 ${count} 名学生（2021级4班）` });
      } catch (e) {
        return sendError(res, '种子数据导入失败: ' + e.message);
      }
    }

    // --- 常用批注（原因）库：教师可自己增删改 ---
    if (apiPath === '/reason-presets' && method === 'GET') {
      return sendJSON(res, db.prepare('SELECT * FROM reason_presets ORDER BY sign DESC, sort_order, id').all());
    }

    if (apiPath === '/reason-presets' && method === 'POST') {
      const body = await jsonBody(req);
      const text = String(body.text || '').trim();
      if (!text) return sendError(res, '批注内容不能为空');
      const sign = body.sign === -1 || body.sign === '-1' ? -1 : 1;
      const dup = db.prepare('SELECT id FROM reason_presets WHERE text=? AND sign=?').get(text, sign);
      if (dup) return sendError(res, '这条批注已存在');
      const maxRow = db.prepare('SELECT COALESCE(MAX(sort_order),-1) as m FROM reason_presets WHERE sign=?').get(sign);
      const r = db.prepare('INSERT INTO reason_presets (text,sign,sort_order) VALUES (?,?,?)').run(text, sign, maxRow.m + 1);
      return sendJSON(res, db.prepare('SELECT * FROM reason_presets WHERE id=?').get(r.lastInsertRowid));
    }

    if (apiPath === '/reason-presets/reorder' && method === 'POST') {
      const body = await jsonBody(req);
      const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isInteger) : [];
      if (!ids.length) return sendError(res, '缺少排序数据');
      const stmt = db.prepare('UPDATE reason_presets SET sort_order=? WHERE id=?');
      db.exec('BEGIN');
      try {
        ids.forEach((id, i) => stmt.run(i, id));
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        return sendError(res, '排序保存失败: ' + e.message, 500);
      }
      return sendJSON(res, { success: true });
    }

    const presetMatch = apiPath.match(/^\/reason-presets\/(\d+)$/);
    if (presetMatch) {
      const pid = parseInt(presetMatch[1]);
      const preset = db.prepare('SELECT * FROM reason_presets WHERE id=?').get(pid);
      if (!preset) return sendError(res, '批注不存在', 404);

      if (method === 'PUT') {
        const body = await jsonBody(req);
        const text = String(body.text !== undefined ? body.text : preset.text).trim();
        if (!text) return sendError(res, '批注内容不能为空');
        const sign = body.sign !== undefined ? (body.sign === -1 || body.sign === '-1' ? -1 : 1) : preset.sign;
        const sort = body.sort_order !== undefined ? parseInt(body.sort_order) : preset.sort_order;
        db.prepare('UPDATE reason_presets SET text=?,sign=?,sort_order=? WHERE id=?').run(text, sign, sort, pid);
        return sendJSON(res, db.prepare('SELECT * FROM reason_presets WHERE id=?').get(pid));
      }

      if (method === 'DELETE') {
        db.prepare('DELETE FROM reason_presets WHERE id=?').run(pid);
        return sendJSON(res, { success: true });
      }
    }

    // 最近用过的批注（批注输入框的自动补全）
    if (apiPath === '/notes/recent' && method === 'GET') {
      const rows = db.prepare(`SELECT note, MAX(id) as last_id FROM point_transactions
        WHERE note IS NOT NULL AND note <> '' GROUP BY note ORDER BY last_id DESC LIMIT 60`).all();
      return sendJSON(res, rows.map(r => r.note));
    }

    // Single student routes
    const studentMatch = apiPath.match(/^\/students\/(\d+)(?:\/(.+))?$/);
    if (studentMatch) {
      const studentId = parseInt(studentMatch[1]);
      const subPath = studentMatch[2] || '';

      if (method === 'GET' && !subPath) {
        const student = db.prepare('SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.id=?').get(studentId);
        if (!student) return sendError(res, '学生不存在', 404);
        const transactions = db.prepare('SELECT * FROM point_transactions WHERE student_id=? ORDER BY created_at DESC, id DESC LIMIT 200').all(studentId);
        return sendJSON(res, { student, transactions });
      }

      if (method === 'PUT' && !subPath) {
        const body = await jsonBody(req);
        db.prepare('UPDATE students SET name=?,password=? WHERE id=?').run(body.name, body.password, studentId);
        return sendJSON(res, { success: true });
      }

      if (subPath === 'points' && method === 'POST') {
        const body = await jsonBody(req);
        if (body.amount === undefined || body.amount === null || body.amount === 0) {
          return sendError(res, '请输入有效分值');
        }
        const student = db.prepare('SELECT * FROM students WHERE id=?').get(studentId);
        if (!student) return sendError(res, '学生不存在', 404);

        db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?').run(body.amount, studentId);
        const type = body.amount > 0 ? 'add' : 'deduct';
        const note = String(body.note || '').trim();
        db.prepare('INSERT INTO point_transactions (student_id,amount,type,reason,note) VALUES (?,?,?,?,?)').run(
          studentId, body.amount, type,
          String(body.reason || '').trim() || (type === 'add' ? '加分' : '减分'),
          note
        );

        const updated = db.prepare('SELECT * FROM students WHERE id=?').get(studentId);
        return sendJSON(res, updated);
      }
    }

    // --- Image Upload ---
    if (apiPath === '/upload/product-image' && method === 'POST') {
      const parts = await parseFormData(req);
      const filePart = parts.find(p => p.name === 'file');
      if (!filePart) return sendError(res, '请选择图片文件');
      const ext = path.extname(filePart.filename || '.png').toLowerCase();
      const allowed = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
      if (!allowed.includes(ext)) return sendError(res, '仅支持 JPG/PNG/GIF/WebP 格式');
      if (filePart.data.length > 2 * 1024 * 1024) return sendError(res, '图片不能超过 2MB');
      const filename = Date.now() + '_' + Math.random().toString(36).slice(2, 8) + ext;
      fs.writeFileSync(path.join(UPLOAD_DIR, filename), filePart.data);
      return sendJSON(res, { success: true, url: '/uploads/products/' + filename });
    }

    // --- Products ---
    // 主题表也要给课堂检测/打字平台的「真实页面预览」跨域读取
    if (apiPath === '/skins' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(SKIN_THEMES));
      return;
    }
    if (apiPath === '/skin/targets' && method === 'GET') {
      return sendJSON(res, SKIN_TARGETS);
    }
    // 课堂检测/打字平台按姓名+班级来取学生自己挑的皮肤（跨域公开接口，只回主题和颜色）
    if (apiPath === '/skin/lookup' && method === 'GET') {
      const name = String(url.searchParams.get('name') || '').trim();
      const cls = String(url.searchParams.get('class') || '').trim();
      let stu = null;
      if (name && cls) {
        stu = db.prepare('SELECT s.id, s.name, c.name AS className FROM students s JOIN classes c ON c.id=s.class_id WHERE s.name=? AND c.name=?').get(name, cls);
      }
      if (!stu && name) {
        const rows = db.prepare('SELECT s.id, s.name, c.name AS className FROM students s JOIN classes c ON c.id=s.class_id WHERE s.name=?').all(name);
        if (rows.length === 1) stu = rows[0];
      }
      const out = { found: !!stu, name: stu ? stu.name : name, className: stu ? stu.className : cls, skins: {} };
      if (stu) for (const t of SKIN_TARGETS) out.skins[t.id] = skinStateWithTheme(stu.id, t.id);
      res.writeHead(stu ? 200 : 404, {
        'Content-Type': 'application/json; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(out));
      return;
    }
    if (apiPath === '/products' && method === 'GET') {
      const rows = db.prepare('SELECT * FROM products WHERE active=1 ORDER BY category, id').all();
      return sendJSON(res, rows);
    }
    if (apiPath === '/products/all' && method === 'GET') {
      return sendJSON(res, db.prepare('SELECT * FROM products ORDER BY category, id').all());
    }
    if (apiPath === '/products' && method === 'POST') {
      const body = await jsonBody(req);
      if (!body.name || !body.category || body.points === undefined) return sendError(res, '名称、分类、分值不能为空');
      const effect = normalizeEffect(body.effect);
      const r = db.prepare('INSERT INTO products (name,category,points,unit,image_emoji,image_path,stock,effect) VALUES (?,?,?,?,?,?,?,?)')
        .run(body.name, body.category, body.points, body.unit || '', body.image_emoji || '📦', body.image_path || '', body.stock !== undefined ? parseInt(body.stock) : -1, effect);
      return sendJSON(res, db.prepare('SELECT * FROM products WHERE id=?').get(r.lastInsertRowid));
    }

    const productMatch = apiPath.match(/^\/products\/(\d+)$/);
    if (productMatch) {
      const pid = parseInt(productMatch[1]);
      if (method === 'PUT') {
        const body = await jsonBody(req);
        const effect = normalizeEffect(body.effect);
        db.prepare('UPDATE products SET name=?,category=?,points=?,unit=?,image_emoji=?,image_path=?,stock=?,effect=?,active=? WHERE id=?')
          .run(body.name, body.category, body.points, body.unit || '', body.image_emoji || '📦', body.image_path || '', body.stock !== undefined ? parseInt(body.stock) : -1, effect, body.active !== undefined ? (body.active ? 1 : 0) : 1, pid);
        return sendJSON(res, db.prepare('SELECT * FROM products WHERE id=?').get(pid));
      }
      if (method === 'DELETE') {
        db.prepare('UPDATE products SET active=0 WHERE id=?').run(pid);
        return sendJSON(res, { success: true });
      }
    }

    // --- Orders ---
    if (apiPath === '/orders' && method === 'GET') {
      const status = url.searchParams.get('status') || '';
      let rows;
      if (status) {
        rows = db.prepare(`SELECT o.*, s.name as student_name, s.student_number, c.name as class_name FROM orders o JOIN students s ON o.student_id=s.id LEFT JOIN classes c ON s.class_id=c.id WHERE o.status=? ORDER BY o.created_at DESC`).all(status);
      } else {
        rows = db.prepare(`SELECT o.*, s.name as student_name, s.student_number, c.name as class_name FROM orders o JOIN students s ON o.student_id=s.id LEFT JOIN classes c ON s.class_id=c.id ORDER BY o.created_at DESC`).all();
      }
      const getItems = db.prepare('SELECT * FROM order_items WHERE order_id=?');
      const result = rows.map(r => ({ ...r, items: getItems.all(r.id) }));
      return sendJSON(res, result);
    }

    const shipMatch = apiPath.match(/^\/orders\/(\d+)\/ship$/);
    if (shipMatch && method === 'PUT') {
      const oid = parseInt(shipMatch[1]);
      const order = db.prepare('SELECT * FROM orders WHERE id=?').get(oid);
      if (!order) return sendError(res, '订单不存在', 404);
      if (order.status !== 'pending') return sendError(res, '订单已处理');
      db.prepare('UPDATE orders SET status=? WHERE id=?').run('shipped', oid);
      const student = db.prepare('SELECT id,name,student_number,total_points FROM students WHERE id=?').get(order.student_id);
      return sendJSON(res, { success: true, student });
    }

    const cancelMatch = apiPath.match(/^\/orders\/(\d+)\/cancel$/);
    if (cancelMatch && method === 'PUT') {
      const oid = parseInt(cancelMatch[1]);
      const order = db.prepare('SELECT * FROM orders WHERE id=?').get(oid);
      if (!order) return sendError(res, '订单不存在', 404);
      if (order.status !== 'pending') return sendError(res, '只有待发货订单可以取消');
      // Refund points to student
      const student = db.prepare('SELECT * FROM students WHERE id=?').get(order.student_id);
      if (!student) return sendError(res, '学生不存在', 404);
      db.prepare('UPDATE students SET total_points = total_points + ? WHERE id=?').run(order.total_points, order.student_id);
      db.prepare('UPDATE orders SET status=? WHERE id=?').run('cancelled', oid);
      db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason) VALUES (?,?,'refund',?)").run(order.student_id, order.total_points, `取消订单 #${oid} 退款`);
      // Restore stock
      const orderItemsForRestore = db.prepare('SELECT product_id, quantity FROM order_items WHERE order_id=? AND product_id > 0').all(oid);
      const restoreStock = db.prepare('UPDATE products SET stock = stock + ? WHERE id=? AND stock >= 0');
      for (const oi of orderItemsForRestore) restoreStock.run(oi.quantity, oi.product_id);
      const updated = db.prepare('SELECT id,name,total_points FROM students WHERE id=?').get(order.student_id);
      return sendJSON(res, { success: true, refunded: order.total_points, student: updated, message: `已取消订单 #${oid}，退还 ${order.total_points} 积分给 ${student.name}` });
    }

    // --- 兑换资格名单（教师端「兑换资格」卡片）---
    if (apiPath === '/teacher/access' && method === 'GET') {
      const g = accessGate();
      const byClass = {};
      const students = [];
      if (g.set) {
        try {
          const j = JSON.parse(fs.readFileSync(ACCESS_FILE, 'utf8'));
          for (const s of j.students || []) {
            students.push({ className: s.className, name: s.name, best: s.best });
            byClass[s.className] = (byClass[s.className] || 0) + 1;
          }
        } catch (e) { /* 刚被删掉/写坏，按空名单返回 */ }
      }
      return sendJSON(res, {
        enabled: g.enabled, count: g.size, threshold: g.threshold,
        updatedAt: g.updatedAt, note: g.note, unmatched: g.unmatched,
        byClass, students, file: path.basename(ACCESS_FILE),
      });
    }

    // --- Classes ---
    if (apiPath === '/classes' && method === 'GET') {
      return sendJSON(res, db.prepare('SELECT * FROM classes ORDER BY id').all());
    }
    if (apiPath === '/classes' && method === 'POST') {
      const body = await jsonBody(req);
      if (!body.name) return sendError(res, '请输入班级名称');
      try {
        const r = db.prepare('INSERT INTO classes (name) VALUES (?)').run(body.name);
        return sendJSON(res, { id: r.lastInsertRowid, name: body.name });
      } catch (e) {
        return sendError(res, '班级已存在');
      }
    }

    // --- Import All Classes (multi-sheet xlsx) ---
    if (apiPath === '/classes/import-all' && method === 'POST') {
      const parts = await parseFormData(req);
      const filePart = parts.find(p => p.name === 'file');
      if (!filePart) return sendError(res, '请上传文件');
      try {
        const XLSX = require('xlsx');
        const wb = XLSX.read(filePart.data, { type: 'buffer' });
        const classResults = {};
        let totalStudents = 0;

        const insertS = db.prepare('INSERT OR IGNORE INTO classes (name) VALUES (?)');
        const findClass = db.prepare('SELECT id FROM classes WHERE name=?');
        const findStudent = db.prepare('SELECT id FROM students WHERE class_id=? AND student_number=?');
        const insertStudent = db.prepare('INSERT INTO students (class_id,student_number,name,password,total_points) VALUES (?,?,?,?,?)');
        const updateStudent = db.prepare('UPDATE students SET name=?,total_points=? WHERE class_id=? AND student_number=?');

        for (const sheetName of wb.SheetNames) {
          insertS.run(String(sheetName).trim());
          const classRow = findClass.get(String(sheetName).trim());
          if (!classRow) continue;
          const classId = classRow.id;
          const sheet = wb.Sheets[sheetName];
          const data = XLSX.utils.sheet_to_json(sheet, { header: 1 });
          let count = 0;

          for (let i = 1; i < data.length; i++) {
            const row = data[i];
            if (!row || !row[0]) continue;
            const sn = parseInt(row[0]);
            if (isNaN(sn)) continue;
            const name = String(row[1] || '').trim();
            if (!name) continue;
            const pts = parseFloat(row[2]) || 0;

            const existing = findStudent.get(classId, sn);
            if (existing) {
              updateStudent.run(name, pts, classId, sn);
            } else {
              insertStudent.run(classId, sn, name, '123456', pts);
            }
            count++;
          }
          if (count > 0) {
            classResults[sheetName] = count;
            totalStudents += count;
          }
        }

        return sendJSON(res, { success: true, total: totalStudents, classes: classResults, message: `成功导入 ${totalStudents} 名学生（${Object.keys(classResults).length} 个班级）` });
      } catch (e) {
        return sendError(res, '导入失败: ' + e.message);
      }
    }

    // --- Settings ---
    const settingsMatch = apiPath.match(/^\/settings\/(.+)$/);
    if (settingsMatch) {
      const key = settingsMatch[1];
      if (method === 'GET') {
        const row = db.prepare('SELECT value FROM settings WHERE key=?').get(key);
        return sendJSON(res, { key, value: row ? row.value : '' });
      }
      if (method === 'PUT') {
        const body = await jsonBody(req);
        if (body.value === undefined) return sendError(res, '缺少value');
        db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run(key, String(body.value));
        return sendJSON(res, { success: true, key });
      }
    }

    // --- Settings ---

    if (apiPath === '/student/login' && method === 'POST') {
      const body = await jsonBody(req);
      if (!body.name || !body.password) return sendError(res, '请输入姓名和密码');
      const name = String(body.name).trim();
      const password = String(body.password);
      const classId = parseInt(body.class_id);

      // 同名同学的区分：密码全校统一，只靠姓名认人会串号，所以带班级就按班级找
      let student;
      if (Number.isInteger(classId) && classId > 0) {
        student = db.prepare('SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.name=? AND s.password=? AND s.class_id=?').get(name, password, classId);
        if (!student) return sendError(res, `「${name}」不在${db.prepare('SELECT name FROM classes WHERE id=?').get(classId)?.name || '所选班级'}，请确认班级选对了`, 401);
      } else {
        const matches = db.prepare('SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.name=? AND s.password=?').all(name, password);
        if (matches.length === 0) return sendError(res, '姓名或密码错误', 401);
        if (matches.length > 1) {
          // 有重名同学，让前端弹出班级下拉
          return sendJSON(res, {
            need_class: true,
            error: `有 ${matches.length} 位同学都叫「${name}」，请选择你的班级`,
            classes: matches.map(m => ({ id: m.class_id, name: m.class_name }))
          }, 409);
        }
        student = matches[0];
      }

      // 兑换资格：规则小测验没到阈值的同学直接挡在门外（名单见 points-access.json）
      const gate = accessGate();
      if (!accessAllowed(student.class_name, student.name)) {
        return sendError(res, accessDenyMsg(gate), 403);
      }

      const sid = crypto.randomBytes(16).toString('hex');
      sessions[sid] = { studentId: student.id, created: Date.now() };
      res.setHeader('Set-Cookie', `student_sid=${sid}; Path=/; HttpOnly; Max-Age=86400`);
      return sendJSON(res, {
        id: student.id, student_number: student.student_number,
        name: student.name, total_points: student.total_points,
        class_id: student.class_id, class_name: student.class_name,
        token: sid,
      });
    }

    if (apiPath === '/student/logout' && method === 'POST') {
      const sid = getCookie(req, 'student_sid');
      if (sid) delete sessions[sid];
      res.setHeader('Set-Cookie', 'student_sid=; Path=/; Max-Age=0');
      return sendJSON(res, { success: true });
    }

    if (apiPath === '/student/me' && method === 'GET') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const student = db.prepare('SELECT s.*, c.name AS class_name FROM students s JOIN classes c ON c.id=s.class_id WHERE s.id=?').get(studentId);
      if (!student) return sendError(res, '学生不存在', 404);
      const transactions = db.prepare('SELECT * FROM point_transactions WHERE student_id=? ORDER BY created_at DESC LIMIT 200').all(studentId);
      const skins = allSkinStates(studentId);
      // skin 保留为积分系统那一套，老页面（如果有）还能用
      return sendJSON(res, { student, transactions, skins, skin: skins.points });
    }

    // 学生自己改密码（教师端仍可一键重置为 123456）
    if (apiPath === '/student/password' && method === 'POST') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const body = await jsonBody(req);
      const oldPw = String(body.old == null ? '' : body.old);
      const next = String(body.password == null ? '' : body.password);
      const stu = db.prepare('SELECT * FROM students WHERE id=?').get(studentId);
      if (!stu) return sendError(res, '学生不存在', 404);
      if (String(stu.password) !== oldPw) return sendError(res, '原密码不对', 403);
      if (next.length < 4 || next.length > 20) return sendError(res, '新密码要 4-20 位');
      db.prepare('UPDATE students SET password=? WHERE id=?').run(next, studentId);
      return sendJSON(res, { success: true });
    }

    // 学生自己换皮肤：三个平台分开挑，各自必须已解锁（体验期内或永久）
    if (apiPath === '/student/skin' && method === 'POST') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const body = await jsonBody(req);
      const target = String(body.target || 'points');
      const theme = String(body.theme || '');
      if (!SKIN_TARGET_IDS.has(target)) return sendError(res, '没有这个平台');
      if (!SKIN_THEME_IDS.has(theme)) return sendError(res, '没有这个皮肤');
      const stu = db.prepare('SELECT id FROM students WHERE id=?').get(studentId);
      if (!stu) return sendError(res, '学生不存在', 404);
      const st = skinState(studentId, target);
      if (!st.active) return sendError(res, '这个平台还没有解锁个性皮肤，去兑换商城兑换吧', 403);
      db.prepare(`INSERT INTO student_skins (student_id,target,perm,until,theme) VALUES (?,?,?,?,?)
        ON CONFLICT(student_id,target) DO UPDATE SET theme=excluded.theme`)
        .run(studentId, target, st.perm ? 1 : 0, st.until, theme === 'default' ? '' : theme);
      return sendJSON(res, { success: true, target, theme });
    }

    if (apiPath === '/student/checkout' && method === 'POST') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const body = await jsonBody(req);
      if (!body.items || body.items.length === 0) return sendError(res, '购物车为空');
      const student = db.prepare('SELECT id,name,total_points FROM students WHERE id=?').get(studentId);
      if (!student) return sendError(res, '学生不存在', 404);
      let totalPoints = 0;
      const details = [];
      for (const item of body.items) {
        const product = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(item.product_id);
        if (!product) return sendError(res, '商品不存在');
        // Check stock
        if (product.stock >= 0 && product.stock < item.quantity) return sendError(res, `${product.name} 库存不足（剩余 ${product.stock}）`);
        const subtotal = product.points * item.quantity;
        totalPoints += subtotal;
        details.push({ ...product, quantity: item.quantity, subtotal });
      }
      return sendJSON(res, {
        student, totalPoints, items: details,
        sufficient: student.total_points >= totalPoints,
        balance: student.total_points,
        shortfall: Math.max(0, totalPoints - student.total_points)
      });
    }

    if (apiPath === '/student/orders' && method === 'POST') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const body = await jsonBody(req);
      if (!body.items || body.items.length === 0) return sendError(res, '购物车为空');
      const student = db.prepare('SELECT * FROM students WHERE id=?').get(studentId);
      if (!student) return sendError(res, '学生不存在', 404);
      let totalPoints = 0;
      const orderItems = [];
      for (const item of body.items) {
        const product = db.prepare('SELECT * FROM products WHERE id=? AND active=1').get(item.product_id);
        if (!product) return sendError(res, '商品不存在');
        // Check stock
        if (product.stock >= 0 && product.stock < item.quantity) return sendError(res, `${product.name} 库存不足（剩余 ${product.stock}）`);
        const subtotal = product.points * item.quantity;
        totalPoints += subtotal;
        orderItems.push({
          product_name: product.name, quantity: item.quantity, points_per_item: product.points,
          product_id: item.product_id, effect: product.effect || '',
          virtual: !!(product.effect || product.category === '虚拟类'),
        });
      }
      if (student.total_points < totalPoints) {
        return sendJSON(res, { error: '积分不足', student_points: student.total_points, cart_total: totalPoints, shortfall: totalPoints - student.total_points }, 400);
      }
      db.prepare('UPDATE students SET total_points = total_points - ? WHERE id=?').run(totalPoints, studentId);

      // 虚拟商品当场发放：皮肤天数叠加（从今天或原有效期往后加），永久直接点亮；
      // 整单都是虚拟商品就自动「已发货」，不用老师在订单管理里再点一次。
      const allVirtual = orderItems.every(oi => oi.virtual);
      const ord = db.prepare('INSERT INTO orders (student_id,total_points,status) VALUES (?,?,?)')
        .run(studentId, totalPoints, allVirtual ? 'shipped' : 'pending');
      const insItem = db.prepare('INSERT INTO order_items (order_id,product_name,quantity,points_per_item,product_id) VALUES (?,?,?,?,?)');
      const decStock = db.prepare('UPDATE products SET stock = stock - ? WHERE id=? AND stock >= 0');
      for (const oi of orderItems) {
        insItem.run(ord.lastInsertRowid, oi.product_name, oi.quantity, oi.points_per_item, oi.product_id || 0);
        if (oi.product_id) decStock.run(oi.quantity, oi.product_id);
      }
      // 按平台汇总发放量：套餐会同时加到三个平台
      const grantsByTarget = {};
      for (const oi of orderItems) {
        const eff = SKIN_EFFECTS[oi.effect] || SKIN_EFFECTS[LEGACY_EFFECTS[oi.effect]] || null;
        if (!eff) continue;
        for (const target of eff.targets) {
          const g = grantsByTarget[target] || (grantsByTarget[target] = { days: 0, perm: false });
          if (eff.days) g.days += oi.quantity;
          if (eff.perm) g.perm = true;
        }
      }
      const grantedTargets = Object.keys(grantsByTarget);
      for (const target of grantedTargets) {
        const g = grantsByTarget[target];
        grantSkin(studentId, target, g.days, g.perm);
      }
      const skinGranted = grantedTargets.length > 0;

      db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason) VALUES (?,?,'redeem',?)").run(studentId, -totalPoints, `兑换商品 #${ord.lastInsertRowid}`);
      const updated = db.prepare('SELECT total_points FROM students WHERE id=?').get(studentId);
      return sendJSON(res, {
        success: true, order_id: ord.lastInsertRowid, remaining_points: updated.total_points,
        virtual: allVirtual, skinGranted, grantedTargets,
        skins: allSkinStates(studentId),
        message: allVirtual ? '兑换成功，虚拟奖品已自动发放！' : '订单提交成功！请等待老师发货。',
      });
    }

    if (apiPath === '/student/orders' && method === 'GET') {
      const studentId = requireStudent(req, res);
      if (!studentId) return;
      const orders = db.prepare('SELECT * FROM orders WHERE student_id=? ORDER BY created_at DESC').all(studentId);
      const getItems = db.prepare('SELECT * FROM order_items WHERE order_id=?');
      const result = orders.map(o => ({ ...o, items: getItems.all(o.id) }));
      return sendJSON(res, result);
    }

    // 404
    sendError(res, '接口不存在', 404);
  } catch (err) {
    if (err && err.code === 'TOO_LARGE') return sendError(res, '请求体过大', 413);
    console.error('Error:', err);
    sendError(res, '服务器错误: ' + err.message, 500);
  }
}

// (No external XLSX library - use CSV format for imports)

// Create uploads directory for product images
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads', 'products');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// ============================================================
// Create server
// ============================================================
const server = http.createServer(handleRequest);
const localIP = getLocalIP();

server.listen(PORT, process.env.HOST || '0.0.0.0', () => {
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║      🎯 班级积分兑换系统已启动            ║');
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  👨‍🏫 教师端(本机): http://localhost:${PORT}/teacher  ║`);
  console.log(`║  👩‍🎓 学生端(本机): http://localhost:${PORT}/student  ║`);
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  📢 发给学生用这个地址访问：                ║`);
  console.log(`║  👉 http://${localIP}:${PORT}/student          ║`);
  console.log('╠══════════════════════════════════════════╣');
  console.log(`║  🔌 教师端: http://${localIP}:${PORT}/teacher    ║`);
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log('⚠️  重要提示：请将此窗口保持打开状态！关闭窗口=关闭服务器');
  console.log('🔄 按 Ctrl+C 停止服务器');
  console.log('🔗 课堂检测同步接口：' + (syncKey() ? '已配置（/api/external/quiz-sync）' : '未配置（需要 sync.config.json 里的 apiKey）'));
});
