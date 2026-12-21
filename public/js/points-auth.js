// 积分平台在跨站 iframe（比如局域网 IP 的课堂检测）里的登录兜底：
// 浏览器会挡第三方 Cookie，所以登录/SSO 另外发一个 token，所有同源 /api 请求带在头上。
(function () {
  'use strict';
  var isTeacher = location.pathname.indexOf('/teacher') === 0;
  var KEY = isTeacher ? 'points.teacher.token' : 'points.student.token';
  var HEADER = isTeacher ? 'X-Points-Teacher-Token' : 'X-Points-Token';
  function save(t) { try { if (t) sessionStorage.setItem(KEY, t); } catch (e) {} }
  function clear() { try { sessionStorage.removeItem(KEY); } catch (e) {} }
  function token() { try { return sessionStorage.getItem(KEY) || ''; } catch (e) { return ''; } }

  // 学生 SSO 重定向会带 ?t=<token>；先存起来，再从地址栏去掉
  try {
    var u = new URL(location.href);
    var t = u.searchParams.get('t');
    if (t && !isTeacher) {
      save(t);
      u.searchParams.delete('t');
      history.replaceState(null, '', u.pathname + (u.search || '') + u.hash);
    }
  } catch (e) {}

  var orig = window.fetch;
  window.fetch = function (input, init) {
    init = init || {};
    var url = typeof input === 'string' ? input : ((input && input.url) || '');
    if (url.indexOf('/api/') === 0 || url.indexOf(location.origin + '/api/') === 0) {
      var h = new Headers(init.headers || {});
      var tk = token();
      if (tk) h.set(HEADER, tk);
      init.headers = h;
    }
    return orig.call(this, input, init);
  };

  window.PointsAuth = { role: isTeacher ? 'teacher' : 'student', save: save, clear: clear, token: token };

  // 教师页：没会话就回登录页。页面 HTML 公开，数据接口仍然要 token/cookie。
  if (isTeacher && location.pathname !== '/teacher/login' && location.pathname !== '/teacher/login.html') {
    document.addEventListener('DOMContentLoaded', function () {
      fetch('/api/teacher/access', { credentials: 'same-origin' }).then(function (r) {
        if (r.status === 401 || r.status === 403) location.replace('/teacher/login');
      }).catch(function () {});
    });
  }
})();
