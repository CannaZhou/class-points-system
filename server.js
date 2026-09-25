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

const PORT = 3000;
const DB_PATH = path.join(__dirname, 'points.db');

// ============================================================
// Database Setup
// ============================================================
const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode=WAL');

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
// Add note column to point_transactions if not exists (教师自定义批注)
try { db.exec("ALTER TABLE point_transactions ADD COLUMN note TEXT DEFAULT ''"); } catch(e) {}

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

// Migrate all existing student passwords to '123456'
const migrateResult = db.prepare("UPDATE students SET password='123456' WHERE password != '123456'").run();
if (migrateResult.changes > 0) {
  console.log(`✅ 已将 ${migrateResult.changes} 名学生的密码统一为 123456`);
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

function jsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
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

function requireStudent(req, res) {
  const sid = getCookie(req, 'student_sid');
  const session = sid ? getSession(sid) : null;
  if (!session || !session.studentId) {
    sendError(res, '未登录', 401);
    return null;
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
    // STATIC FILES
    // ============================================================
    if (!pathname.startsWith('/api/')) {
      let filePath = path.join(__dirname, 'public', pathname === '/' ? 'student/login.html' : pathname);
      // Default to index.html for directory paths
      if (pathname.endsWith('/')) filePath = path.join(filePath, 'index.html');
      // Specific routes
      if (pathname === '/teacher' || pathname === '/teacher/') filePath = path.join(__dirname, 'public', 'teacher', 'index.html');
      if (pathname === '/student' || pathname === '/student/') filePath = path.join(__dirname, 'public', 'student', 'login.html');

      const ext = path.extname(filePath);
      const mime = MIME[ext] || 'application/octet-stream';

      try {
        const data = fs.readFileSync(filePath);
        res.writeHead(200, { 'Content-Type': mime, ...cors });
        res.end(data);
      } catch (e) {
        // Try appending .html for extensionless URLs (e.g. /teacher/products → products.html)
        if (!path.extname(filePath)) {
          try {
            const htmlPath = filePath + '.html';
            const data = fs.readFileSync(htmlPath);
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...cors });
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
      const r = db.prepare('INSERT INTO products (name,category,points,unit,image_emoji,image_path,stock) VALUES (?,?,?,?,?,?,?)')
        .run(body.name, body.category, body.points, body.unit || '', body.image_emoji || '📦', body.image_path || '', body.stock !== undefined ? parseInt(body.stock) : -1);
      return sendJSON(res, db.prepare('SELECT * FROM products WHERE id=?').get(r.lastInsertRowid));
    }

    const productMatch = apiPath.match(/^\/products\/(\d+)$/);
    if (productMatch) {
      const pid = parseInt(productMatch[1]);
      if (method === 'PUT') {
        const body = await jsonBody(req);
        db.prepare('UPDATE products SET name=?,category=?,points=?,unit=?,image_emoji=?,image_path=?,stock=?,active=? WHERE id=?')
          .run(body.name, body.category, body.points, body.unit || '', body.image_emoji || '📦', body.image_path || '', body.stock !== undefined ? parseInt(body.stock) : -1, body.active !== undefined ? (body.active ? 1 : 0) : 1, pid);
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
      const student = db.prepare("SELECT s.*, c.name as class_name FROM students s JOIN classes c ON s.class_id=c.id WHERE s.name=? AND s.password=?").get(String(body.name).trim(), String(body.password));
      if (!student) return sendError(res, '姓名或密码错误', 401);
      const sid = crypto.randomBytes(16).toString('hex');
      sessions[sid] = { studentId: student.id, created: Date.now() };
      res.setHeader('Set-Cookie', `student_sid=${sid}; Path=/; HttpOnly; Max-Age=86400`);
      return sendJSON(res, {
        id: student.id, student_number: student.student_number,
        name: student.name, total_points: student.total_points,
        class_id: student.class_id, class_name: student.class_name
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
      const student = db.prepare('SELECT * FROM students WHERE id=?').get(studentId);
      if (!student) return sendError(res, '学生不存在', 404);
      const transactions = db.prepare('SELECT * FROM point_transactions WHERE student_id=? ORDER BY created_at DESC LIMIT 200').all(studentId);
      return sendJSON(res, { student, transactions });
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
        orderItems.push({ product_name: product.name, quantity: item.quantity, points_per_item: product.points, product_id: item.product_id });
      }
      if (student.total_points < totalPoints) {
        return sendJSON(res, { error: '积分不足', student_points: student.total_points, cart_total: totalPoints, shortfall: totalPoints - student.total_points }, 400);
      }
      db.prepare('UPDATE students SET total_points = total_points - ? WHERE id=?').run(totalPoints, studentId);
      const ord = db.prepare('INSERT INTO orders (student_id,total_points) VALUES (?,?)').run(studentId, totalPoints);
      const insItem = db.prepare('INSERT INTO order_items (order_id,product_name,quantity,points_per_item,product_id) VALUES (?,?,?,?,?)');
      const decStock = db.prepare('UPDATE products SET stock = stock - ? WHERE id=? AND stock >= 0');
      for (const oi of orderItems) {
        insItem.run(ord.lastInsertRowid, oi.product_name, oi.quantity, oi.points_per_item, oi.product_id || 0);
        if (oi.product_id) decStock.run(oi.quantity, oi.product_id);
      }
      db.prepare("INSERT INTO point_transactions (student_id,amount,type,reason) VALUES (?,?,'redeem',?)").run(studentId, -totalPoints, `兑换商品 #${ord.lastInsertRowid}`);
      const updated = db.prepare('SELECT total_points FROM students WHERE id=?').get(studentId);
      return sendJSON(res, { success: true, order_id: ord.lastInsertRowid, remaining_points: updated.total_points, message: '订单提交成功！请等待老师发货。' });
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

server.listen(PORT, '0.0.0.0', () => {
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
});
