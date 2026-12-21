// ============================================================
// 个性皮肤（2026-12-04）
// 三个平台分开买、分开挑颜色：积分兑换系统 / 课堂检测 / 打字平台。
// 这里负责积分系统页面本身的上色，以及三个平台的选色弹窗。
// 课堂检测和打字平台通过 /api/skin/lookup 取用学生挑好的颜色。
// ============================================================
(function () {
  'use strict';

  var THEMES = null;        // [{id,name,emoji,colors,grad}]
  var TARGETS = null;       // [{id,name,emoji}]
  var skins = {};           // { points:{active,perm,until,theme}, lessonquiz:{...}, typing:{...} }
  var currentTarget = 'points';
  var previewId = 'default'; // 正在预览的主题（还没点「使用」就不保存）
  var applied = [];         // 已写到 <html> 上的 CSS 变量，切换时先清掉
  var expiryTimer = null;

  function root() { return document.documentElement; }

  function loadMeta() {
    if (THEMES && TARGETS) return Promise.resolve();
    return Promise.all([
      fetch('/api/skins').then(function (r) { return r.ok ? r.json() : []; }),
      fetch('/api/skin/targets').then(function (r) { return r.ok ? r.json() : []; }),
    ]).then(function (res) {
      THEMES = Array.isArray(res[0]) ? res[0] : [];
      TARGETS = Array.isArray(res[1]) ? res[1] : [{ id: 'points', name: '积分兑换系统', emoji: '🎨' }];
    }).catch(function () {
      THEMES = THEMES || [];
      TARGETS = TARGETS || [{ id: 'points', name: '积分兑换系统', emoji: '🎨' }];
    });
  }

  function clearVars() {
    applied.forEach(function (k) { root().style.removeProperty(k); });
    applied = [];
  }

  function themeById(id) {
    if (!THEMES) return null;
    for (var i = 0; i < THEMES.length; i++) if (THEMES[i].id === id) return THEMES[i];
    return null;
  }

  // 积分系统页面的上色（只跟 points 这套皮肤走）
  function paint(id) {
    clearVars();
    if (!id || id === 'default') return;
    var t = themeById(id);
    if (!t || !t.colors) return;
    var c = t.colors;
    var vars = {
      '--primary': c.primary,
      '--primary-dark': c.dark,
      '--primary-light': c.light,
      '--bg': c.bg,
      '--header-grad': t.grad || ('linear-gradient(135deg, ' + c.primary + ', ' + c.dark + ')'),
    };
    Object.keys(vars).forEach(function (k) {
      root().style.setProperty(k, vars[k]);
      applied.push(k);
    });
  }

  function fmtUntil(s) {
    return String(s || '').slice(0, 16);
  }

  function targetName(id) {
    var list = TARGETS || [];
    for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i].name;
    return id;
  }

  function statusText(id) {
    var s = skins[id];
    var label = targetName(id) + '：';
    if (!s || !s.active) return label + '🔒 还没有解锁';
    var t = s.theme ? themeById(s.theme) : null;
    var name = t ? t.name : '';
    if (s.perm) return label + '♾️ 永久' + (name ? ' · 正在使用：' + name : '');
    return label + '⏳ 体验至 ' + fmtUntil(s.until) + (name ? ' · 正在使用：' + name : '');
  }

  function buttonTitle() {
    var unlocked = (TARGETS || []).filter(function (t) { return skins[t.id] && skins[t.id].active; }).length;
    if (!unlocked) return '皮肤：还没有解锁';
    return '皮肤：已解锁 ' + unlocked + '/' + (TARGETS || []).length + ' 个平台';
  }

  function init(list) {
    skins = list || {};
    if (!skins.points && list && list.active !== undefined) skins = { points: list }; // 兼容老格式
    loadMeta().then(function () {
      var p = skins.points;
      if (p && p.active && p.theme) paint(p.theme);
      var btn = document.getElementById('skinBtn');
      if (btn) {
        btn.title = buttonTitle();
        if (p && p.active) btn.classList.add('skin-active');
      }
      if (p && p.active && !p.perm && p.until) {
        var left = new Date(String(p.until).replace(' ', 'T')).getTime() - Date.now();
        if (left > 0 && left < 2147483647) {
          if (expiryTimer) clearTimeout(expiryTimer);
          expiryTimer = setTimeout(function () { paint('default'); }, left);
        }
      }
    });
  }

  // 没有点「使用这个颜色」就关掉弹窗：积分系统页面退回已经保存的那套
  function closeModal() {
    var ov = document.getElementById('skinOverlay');
    if (ov) ov.classList.remove('active');
    var p = skins.points;
    if (p && p.active) paint(p.theme || 'default');
  }

  function defaultColors(target) {
    if (target === 'lessonquiz') return { primary: '#3F8A4B', dark: '#275540', light: '#EAF5EB', bg: '#F4F7F3' };
    if (target === 'typing') return { primary: '#1f9d55', dark: '#157347', light: '#e8f6ee', bg: '#f2f7f4' };
    return { primary: '#4A90D9', dark: '#357ABD', light: '#E8F0FE', bg: '#F0F2F5' };
  }

  function mix(hex, pct) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
    if (!m) return hex;
    var n = parseInt(m[1], 16), t = pct > 0 ? 255 : 0, p = Math.abs(pct);
    var f = function (v) { return Math.round(v + (t - v) * p).toString(16).padStart(2, '0'); };
    return '#' + f((n >> 16) & 255) + f((n >> 8) & 255) + f(n & 255);
  }

  // 课堂检测/打字平台的「真实页面预览」地址：局域网跟积分系统同一台机器换端口，
  // 公网走各自域名。带 ?skin_preview=主题id，页面只上色不保存。
  function platformBase(target) {
    var h = location.hostname;
    var lan = h === 'localhost' || h === '127.0.0.1' || /^10\./.test(h) || /^192\.168\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(h);
    if (target === 'lessonquiz') return lan ? location.protocol + '//' + h + ':7000/index.html' : 'https://lesson.aizqxx.top/index.html';
    if (target === 'typing') return lan ? location.protocol + '//' + h + ':7400/index.html' : 'https://dazi.aizqxx.top/index.html';
    return '';
  }

  // 小样窗口：按当前平台画一张迷你界面，点配色就能看到大概效果
  function renderPreview() {
    var box = document.getElementById('skinPreview');
    if (!box) return;
    var t = themeById(previewId) || themeById('default');
    var fallback = defaultColors(currentTarget);
    var c = (t && t.colors) || fallback;
    var isDefault = !t || !t.colors;
    var top;
    if (currentTarget === 'typing') {
      top = isDefault
        ? 'linear-gradient(100deg, #32703C 0%, #3F8A4B 55%, #4C9162 100%)'
        : 'linear-gradient(100deg, ' + mix(c.primary, -0.45) + ' 0%, ' + c.primary + ' 55%, ' + mix(c.primary, 0.18) + ' 100%)';
    } else if (currentTarget === 'points') {
      top = isDefault ? 'linear-gradient(135deg, #275540, #32704A)' : (t.grad || ('linear-gradient(135deg,' + c.primary + ',' + c.dark + ')'));
    } else {
      top = isDefault ? 'linear-gradient(135deg, #275540, #32704A)' : ('linear-gradient(135deg,' + c.dark + ',' + c.primary + ')');
    }
    var side = currentTarget === 'lessonquiz' ? (isDefault ? '#275540' : mix(c.primary, -0.35)) : null;
    var base = platformBase(currentTarget);
    var realLink = '';
    if (currentTarget === 'points') {
      realLink = ' <span class="sp-live">（本页已经实时变色）</span>';
    } else if (base) {
      realLink = ' <a class="sp-open" target="_blank" rel="noopener" href="' +
        base + '?skin_preview=' + encodeURIComponent(previewId) + '">↗ 打开真实页面看效果</a>';
    }
    box.innerHTML =
      '<div class="sp-window">' +
        '<div class="sp-top" style="background:' + top + ';"><span class="sp-brand"></span></div>' +
        '<div class="sp-body" style="background:' + c.bg + ';">' +
          (side ? '<div class="sp-side" style="background:' + side + ';"></div>' : '') +
          '<div class="sp-main">' +
            '<div class="sp-card">' +
              '<span class="sp-line" style="background:' + c.light + ';"></span>' +
              '<span class="sp-line short" style="background:' + c.light + ';"></span>' +
              '<span class="sp-btn" style="background:' + c.primary + ';">按钮</span>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div class="sp-caption">👀 预览：' + targetName(currentTarget) + ' · ' + (t ? t.name : '默认') + realLink + '</div>';
  }

  function renderTabs() {
    var box = document.getElementById('skinTargets');
    if (!box) return;
    box.innerHTML = (TARGETS || []).map(function (t) {
      var s = skins[t.id] || {};
      var on = t.id === currentTarget;
      return '<button type="button" class="skin-target' + (on ? ' on' : '') + '" data-target="' + t.id + '">' +
        t.emoji + ' ' + t.name + '<span class="skin-lock">' + (s.active ? '✅' : '🔒') + '</span>' +
        '</button>';
    }).join('');
    box.querySelectorAll('button[data-target]').forEach(function (b) {
      b.addEventListener('click', function () {
        currentTarget = b.getAttribute('data-target');
        previewId = (skins[currentTarget] || {}).theme || 'default';
        renderModal();
      });
    });
  }

  function renderGrid(active) {
    var grid = document.getElementById('skinGrid');
    if (!grid) return;
    grid.innerHTML = (THEMES || []).map(function (t) {
      var selected = previewId === t.id;
      var bg = !t.colors
        ? 'linear-gradient(135deg, #4A90D9, #357ABD)'
        : 'linear-gradient(135deg, ' + t.colors.light + ', ' + t.colors.primary + ')';
      return '<button type="button" class="skin-swatch' + (selected ? ' selected' : '') + (active ? '' : ' locked') +
        '" data-skin="' + t.id + '">' +
        '<span class="skin-dot" style="background:' + bg + ';">' + t.emoji + '</span>' +
        '<span class="skin-name">' + t.name + '</span>' +
        '</button>';
    }).join('');
    grid.querySelectorAll('button[data-skin]').forEach(function (b) {
      b.addEventListener('click', function () { selectPreview(b.getAttribute('data-skin')); });
    });
  }

  function updateApplyBtn() {
    var btn = document.getElementById('skinApplyBtn');
    if (!btn) return;
    var cur = skins[currentTarget] || {};
    var saved = cur.theme || 'default';
    var active = !!cur.active;
    btn.style.display = active ? 'inline-flex' : 'none';
    var same = active && previewId === saved;
    btn.disabled = same;
    btn.textContent = same ? '✅ 正在使用' : '✅ 使用这个颜色';
  }

  function renderModal() {
    if (!TARGETS || !THEMES) return;
    renderTabs();
    var cur = skins[currentTarget] || {};
    var status = document.getElementById('skinStatus');
    if (status) status.textContent = statusText(currentTarget);
    var goShop = document.getElementById('skinGoShop');
    if (goShop) goShop.style.display = cur.active ? 'none' : 'inline-flex';
    renderGrid(!!cur.active);
    renderPreview();
    updateApplyBtn();
  }

  // 点配色 = 预览，不保存；积分系统页面会当场变，关掉弹窗就退回已保存的
  function selectPreview(id) {
    previewId = id;
    var cur = skins[currentTarget] || {};
    if (currentTarget === 'points' && cur.active) paint(id);
    renderGrid(!!cur.active);
    renderPreview();
    updateApplyBtn();
  }

  function applyPreview() {
    var cur = skins[currentTarget] || {};
    if (!cur.active || previewId === (cur.theme || 'default')) return;
    fetch('/api/student/skin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: currentTarget, theme: previewId }),
    }).then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) { alert(res.j.error || '换皮肤失败，请重试'); return; }
        cur.theme = previewId === 'default' ? '' : previewId;
        if (currentTarget === 'points') paint(previewId);
        renderModal();
        var t = themeById(previewId);
        toast('✅ 已使用' + (t ? '「' + t.name + '」' : '默认配色'));
      })
      .catch(function () { alert('网络问题，请再试一次'); });
  }

  function toast(msg) {
    var t = document.createElement('div');
    t.className = 'toast toast-success';
    t.textContent = msg;
    document.body.appendChild(t);
    setTimeout(function () { t.remove(); }, 2500);
  }

  function showSkinPicker() {
    loadMeta().then(function () {
      if (!THEMES || !THEMES.length) { alert('皮肤列表加载失败，请刷新页面再试'); return; }
      var ov = document.getElementById('skinOverlay');
      if (!ov) {
        ov = document.createElement('div');
        ov.className = 'modal-overlay';
        ov.id = 'skinOverlay';
        ov.innerHTML =
          '<div class="modal" style="max-width:560px;">' +
            '<h3>🎨 个性皮肤</h3>' +
            '<div class="skin-targets" id="skinTargets"></div>' +
            '<div class="skin-status" id="skinStatus"></div>' +
            '<div class="skin-grid" id="skinGrid"></div>' +
            '<div class="skin-preview" id="skinPreview"></div>' +
            '<div class="modal-actions" style="margin-top:16px;">' +
              '<a class="btn btn-outline" href="/student/shop" id="skinGoShop" style="display:none;text-decoration:none;">🛍️ 去商城兑换皮肤</a>' +
              '<button class="btn btn-primary" type="button" id="skinApplyBtn" onclick="PointsSkin.applyPreview()" style="display:none;">✅ 使用这个颜色</button>' +
              '<button class="btn btn-outline" type="button" onclick="PointsSkin.close()">关闭</button>' +
            '</div>' +
          '</div>';
        ov.addEventListener('click', function (e) { if (e.target === ov) closeModal(); });
        document.body.appendChild(ov);
      }
      currentTarget = 'points';
      previewId = (skins.points || {}).theme || 'default';
      renderModal();
      ov.classList.add('active');
    });
  }

  window.PointsSkin = { init: init, show: showSkinPicker, close: closeModal, applyPreview: applyPreview };
  window.showSkinPicker = showSkinPicker;
})();
