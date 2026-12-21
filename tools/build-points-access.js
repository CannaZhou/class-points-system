// 生成「积分兑换资格名单」：从问卷星成绩表里取每人最高分，≥ 阈值的才能进积分系统。
//
// 用法：
//   node tools/build-points-access.js [xlsx路径] [--threshold=90] [--dry]
//   默认读桌面那份《2026新学期信息科技规则小测验》，默认阈值 90。
//
// 产出 _points/points-access.json（gitignore）：积分系统和课堂检测平台都读它，
// 文件不存在 = 不限制；文件里 enabled:false = 不限制；enabled:true = 只放行名单里的人。
//
// 只读积分系统库（students + classes），不改任何数据。
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const XLSX = require('xlsx');

const ROOT = path.resolve(__dirname, '..');
const DB_PATH = process.env.DB_PATH || path.join(ROOT, 'points.db');
const OUT = process.env.POINTS_ACCESS_FILE || path.join(ROOT, 'points-access.json');
const ALIAS_FILE = path.join(__dirname, 'points-access-alias.json');
const DEFAULT_XLSX = 'F:/桌面/382791288_按序号_2026新学期信息科技规则小测验_992_992.xlsx';

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const thrArg = args.find((a) => a.startsWith('--threshold='));
const THRESHOLD = thrArg ? Number(thrArg.split('=')[1]) : 90;
const xlsxPath = args.find((a) => !a.startsWith('--')) || DEFAULT_XLSX;

// ---------- 班级写法归一：'六（3）' / '六3班' / '63' / '603' / '四零七' → 2021级3班 / 2023级7班
const CN_DIGIT = { 零: '0', 一: '1', 二: '2', 三: '3', 四: '4', 五: '5', 六: '6', 七: '7', 八: '8', 九: '9' };
const CN_GRADE = { 三: 3, 四: 4, 五: 5, 六: 6 };
const GRADE_YEAR = { 3: 2024, 4: 2023, 5: 2022, 6: 2021 };
function normName(s) {
  return String(s == null ? '' : s).replace(/\s+/g, '').trim();
}
function parseClass(raw) {
  let s = String(raw == null ? '' : raw).replace(/\s+/g, '')
    .replace(/[（）()【】[\]]/g, '').replace(/班/g, '');
  if (!s) return null;
  let grade = null;
  const head = s[0];
  if (CN_GRADE[head]) { grade = CN_GRADE[head]; s = s.slice(1); }
  else if (/[3-6]/.test(head)) { grade = Number(head); s = s.slice(1); }
  if (!grade) return null;
  const digits = s.split('').map((c) => CN_DIGIT[c] || c).join('').replace(/[^\d]/g, '');
  if (!digits) return null;
  const no = Number(digits[digits.length - 1]); // '406'→6，'47'→7，'5'→5
  if (!no) return null;
  return { grade, no, className: GRADE_YEAR[grade] + '级' + no + '班' };
}

// ---------- 读问卷星
if (!fs.existsSync(xlsxPath)) {
  console.error('找不到成绩表：' + xlsxPath);
  process.exit(1);
}
const wb = XLSX.readFile(xlsxPath);
const sheet = wb.Sheets[wb.SheetNames[0]];
const rows = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: true }).slice(1);
const NAME_I = 9, CLASS_I = 8, SCORE_I = 7;

const byName = new Map(); // 去空格姓名 → {name, best, attempts, classes:Set}
for (const r of rows) {
  const name = normName(r[NAME_I]);
  if (!name) continue;
  const score = Number(r[SCORE_I]);
  const rec = byName.get(name) || { name, best: -1, attempts: 0, classes: new Set() };
  rec.attempts += 1;
  if (Number.isFinite(score) && score > rec.best) rec.best = score;
  rec.classes.add(String(r[CLASS_I] == null ? '' : r[CLASS_I]).trim());
  byName.set(name, rec);
}

// ---------- 读积分系统名单
const db = new DatabaseSync(DB_PATH, { readOnly: true });
const students = db.prepare(`SELECT s.id, s.name, s.student_number, c.name AS className
  FROM students s JOIN classes c ON c.id = s.class_id`).all();
db.close();
const byClass = new Map();
for (const s of students) {
  if (!byClass.has(s.className)) byClass.set(s.className, new Map());
  byClass.get(s.className).set(normName(s.name), s);
}
const byPlainName = new Map();
for (const s of students) {
  const n = normName(s.name);
  if (!byPlainName.has(n)) byPlainName.set(n, []);
  byPlainName.get(n).push(s);
}

// ---------- 别名（问卷星写法 → 名单写法）
let aliases = {};
try { aliases = JSON.parse(fs.readFileSync(ALIAS_FILE, 'utf8')).aliases || {}; } catch (e) { /* 没有就用空表 */ }

// ---------- 逐个匹配
const picked = new Map(); // uid/id → {className, name, student_number, best}
const unmatched = [];
const notes = [];
for (const rec of byName.values()) {
  if (rec.best < THRESHOLD) continue;
  const cands = [];
  for (const raw of rec.classes) {
    const pc = parseClass(raw);
    if (pc) cands.push(pc.className);
  }
  const names = [rec.name];
  if (aliases[rec.name]) names.push(normName(aliases[rec.name]));
  let hit = null;
  // 1) 同班同名
  for (const cls of cands) for (const n of names) {
    const s = byClass.get(cls) && byClass.get(cls).get(n);
    if (s && !hit) hit = { s, via: 'class+name' };
  }
  // 2) 全校唯一姓名（问卷星班级写法解析失败或写错班时兜底）
  if (!hit) {
    for (const n of names) {
      const list = byPlainName.get(n) || [];
      if (list.length === 1) { hit = { s: list[0], via: aliases[rec.name] ? 'alias' : 'name' }; break; }
    }
  }
  if (hit) {
    const prev = picked.get(hit.s.id);
    if (prev) { if (rec.best > prev.best) prev.best = rec.best; }
    else picked.set(hit.s.id, {
      className: hit.s.className, name: hit.s.name,
      student_number: hit.s.student_number, best: rec.best,
    });
    if (hit.via === 'alias') notes.push(`${rec.name} → ${hit.s.name}（别名，${hit.s.className}）`);
  } else {
    unmatched.push({
      name: rec.name, best: rec.best,
      classRaw: [...rec.classes].join(' / '),
      classGuess: cands.length ? [...new Set(cands)].join(' / ') : '班名解析不出',
    });
  }
}

const list = [...picked.values()].sort((a, b) => (a.className === b.className
  ? (a.student_number || 0) - (b.student_number || 0) : a.className.localeCompare(b.className, 'zh')));

const payload = {
  enabled: true,
  threshold: THRESHOLD,
  updatedAt: new Date().toISOString(),
  source: xlsxPath,
  note: '由 tools/build-points-access.js 生成：这是「2026新学期信息科技规则小测验」最高分达到阈值的同学，只有他们能登录积分系统。',
  students: list,
  unmatched,
};

// ---------- 报告
const totalRows = rows.length;
console.log(`成绩表：${totalRows} 份答卷，${byName.size} 人（最高分取多次作答的最大值）`);
console.log(`阈值：${THRESHOLD} 分；达标 ${[...byName.values()].filter((r) => r.best >= THRESHOLD).length} 人`);
console.log(`积分系统名单：${students.length} 人；匹配上 ${list.length} 人`);
const per = new Map();
for (const s of list) per.set(s.className, (per.get(s.className) || 0) + 1);
for (const [c, n] of [...per.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh'))) {
  const all = students.filter((s) => s.className === c).length;
  console.log(`  ${c}：${n} / ${all} 人达标`);
}
if (notes.length) { console.log('\n别名纠回：'); notes.forEach((n) => console.log('  ' + n)); }
if (unmatched.length) {
  console.log('\n⚠ 达标但没法对应到积分系统名单（这些人不会放行，需要老师人工确认）：');
  unmatched.forEach((u) => console.log(`  ${u.name}  ${u.best} 分  班=${u.classRaw}  推测=${u.classGuess}`));
}
if (dry) { console.log('\n--dry：不写文件'); return; }
fs.mkdirSync(path.dirname(OUT), { recursive: true });
const tmp = OUT + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(payload, null, 1));
fs.renameSync(tmp, OUT);
console.log('\n已写入 ' + OUT);
