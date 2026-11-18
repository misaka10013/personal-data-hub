/* ============================================================
   学习库 · 应用外壳（启动流程 + 登录壳 + 版本检查）
   ------------------------------------------------------------
   启动顺序（**顺序本身是设计的一部分**，别调换）：
     1. 内联脚本先按 localStorage 里的 token 决定显示登录页还是骨架屏（**避免闪一下登录页**）
     2. DOM 就绪 → 没登录就只绑登录表单，不发任何请求
     3. 有登录 → ping 一次（服务端判定），失效就退回登录页
     4. boot() 拉数据 → 成功才挂路由、渲染第一个视图

   ⚠️ 为什么 ping 一次再 boot：token 存在本地不等于还有效（改过主密码就全废了）。
      不 ping 的话，boot 的第一个请求会 401，报出来是一句「读取项目失败」——
      用户看到的是「加载失败」而不是「请重新登录」，会去查错方向。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U;

  var $ = function (id) { return document.getElementById(id); };

  /* =========================================================
   * 一、状态
   * ========================================================= */
  var S = { booted: false, loggingIn: false };

  function showLogin(msg) {
    document.body.classList.add('need-login');
    document.body.classList.remove('loading');
    var el = $('loginMsg');
    if (el) {
      el.textContent = msg || '';
      el.style.display = msg ? 'block' : 'none';
    }
    var pw = $('loginPass');
    if (pw) { pw.value = ''; pw.focus(); }
  }
  function showApp() {
    document.body.classList.remove('need-login');
  }
  function showLoading(text) {
    document.body.classList.add('loading');
    var el = $('bootText');
    if (el && text) el.textContent = text;
  }
  function hideLoading() {
    document.body.classList.remove('loading');
  }
  function fatal(msg) {
    hideLoading();
    var el = $('bootError');
    if (el) {
      el.style.display = 'block';
      el.innerHTML = '<b>加载失败</b><br>' + U.esc(msg) +
        '<div class="btn-row" style="margin-top:12px">' +
        '<button class="btn btn-primary btn-sm" id="retryBtn">重试</button>' +
        '<button class="btn btn-ghost btn-sm" id="reloginBtn">重新登录</button></div>';
      var rb = $('retryBtn');
      if (rb) rb.onclick = function () { location.reload(); };
      var lb = $('reloginBtn');
      if (lb) lb.onclick = function () { root.API.logout(); location.reload(); };
    } else {
      U.toast('加载失败：' + msg);
    }
  }

  /* =========================================================
   * 二、启动
   * ========================================================= */
  function start() {
    showLoading('正在校验登录态…');
    root.API.ping().then(function (valid) {
      if (!valid) {
        var e = new Error('登录态已失效'); e.code = 'auth'; throw e;
      }
      showLoading('正在加载学习数据…');
      return root.Store.boot();
    }).then(function () {
      showApp();
      /* 停留计时从「真正进入学习库」开始 —— 不能放在脚本加载时，
         否则登录页停留的时间也会被算成学习时长（那个数字就失去意义了）。 */
      if (root.Dwell) root.Dwell.start();
      hideLoading();
      root.App.ready = true;
      /* 数据就绪后才挂路由：否则第一个视图会在空数据上渲染一次，
         用户会先看到「还没有学习目标」再看到真正的列表 —— 闪一下很难看 */
      root.Router.mount();
    }).catch(function (e) {
      if (e && (e.code === 'auth' || /登录态/.test(e.message || ''))) {
        root.API.logout();
        showLogin('登录态已失效，请重新登录');
        return;
      }
      fatal((e && e.message) || '未知错误');
    });
  }

  /* =========================================================
   * 三、登录表单
   * ========================================================= */
  function bindLogin() {
    var form = $('loginForm');
    if (!form) return;
    form.addEventListener('submit', function (ev) {
      ev.preventDefault();
      if (S.loggingIn) return;
      var pw = $('loginPass');
      var val = pw ? pw.value : '';
      if (!val) { showLogin('请输入主密码'); return; }
      S.loggingIn = true;
      var btn = $('loginBtn');
      if (btn) { btn.disabled = true; btn.textContent = '登录中…'; }
      root.API.login(val).then(function () {
        if (btn) { btn.disabled = false; btn.textContent = '登录'; }
        S.loggingIn = false;
        location.reload();   /* 重新走一遍完整启动：比在内存里补一遍状态可靠得多 */
      }).catch(function (e) {
        if (btn) { btn.disabled = false; btn.textContent = '登录'; }
        S.loggingIn = false;
        showLogin((e && e.message) || '登录失败');
      });
    });
  }

  /* =========================================================
   * 四、（原来这里有一个「练习卡左滑＝下一题」的手势，2026-10-16 已删）
   * ---------------------------------------------------------
   * ⚠️ **不要再加回来。** 用户刷题时发现的：宽表格要右划看，一划就跳到下一题。
   *    评估后删掉的理由（不是"体验不佳"，是**数据会被写错**）：
   *      1) `goNext()` 对**未作答**的题会写一条 `result:'skipped'` 的复习事件 ——
   *         误触一次 = 这道题被记成「不会」，进错题本、影响统计与 FSRS 排程。
   *         手势适合"无副作用的浏览"（翻页/滚动），**不适合会写库的动作**。
   *      2) 同一个横滑在练习卡上有两个意图（滚表格 / 翻题），**无法可靠区分**。
   *      3) 收益很低：底部「跳过」「下一题」是 44px 常驻按钮，拇指本来就够得到。
   *      4) `#prevBtn` 从来没做过 —— 所以这个手势其实只有"左滑翻题"单向，右滑是死代码。
   *    删掉之后 `.qcard` 的 `touch-action: pan-y` 也一并放开，
   *    否则 `overflow-x:auto` 的宽表格在手机上**根本滚不动**（卡片把横向平移禁掉了）。
   *    自检里有一条「横滑不翻题」的回归钉着（`learn-page-check.cjs` 第⑨节）。
   * ========================================================= */

  /* ============================================================
     版本检查：标签页挂久了会一直跑着旧代码
     ------------------------------------------------------------
     2026-10-16 用户报了个「手机上找不到标记按钮」的 bug —— 实测当前版本四个按钮都齐，
     他那台手机跑的是几小时前的 JS（手机上的标签页切出去就没再重载过；
     而 `index.html` 只有 ETag、没有 Cache-Control，长期不重载就一直用旧的）。
     与其让他每次去猜「是不是缓存」，不如让页面自己说。

     查的时机（**不在首屏加载时查**，那会白拖慢一次）：
       · 页面重新可见时（`visibilitychange`）—— 手机上最典型的情形就是
         「切出去问了个 AI，切回来接着刷」
       · 每 20 分钟兜底一次；首屏稳定后也查一次（覆盖"打开就切走"）
     比较方式：把当前 DOM 里所有 `script[src]`（自带 `?v=<内容哈希>`）连起来当签名，
     和新拉到的 index.html 里的签名比。**不能只比某一个文件** ——
     改了 practice.js 时 app.js 的版本号是不动的。
     ⚠️ 拉的时候带一个随机查询串：query 是 CDN 缓存键的一部分，
        不带就可能又拿到缓存里的旧 index.html，检查就白做了。
     ⚠️ file:// 下 fetch 会失败 → 整段 try/catch 兜住，绝不能因为这个把页面搞崩。
     ============================================================ */
  function initVersionWatch() {
    if (!root.fetch || typeof DOMParser === 'undefined') return;
    var sig = function (doc) {
      return Array.prototype.slice.call(doc.querySelectorAll('script[src]'))
        .map(function (s) { return s.getAttribute('src'); }).sort().join('|');
    };
    var mine = sig(document);
    if (!mine) return;
    var busy = false, last = 0, shown = false;

    /* force=true 绕过节流与"页面不可见"判断 —— 给自检用（页面自检要能确定性地触发一次） */
    function check(force) {
      if (busy || shown) return;
      if (!force) {
        if (document.hidden) return;
        if (Date.now() - last < 60 * 1000) return;    /* 别查得太勤 */
      }
      last = Date.now(); busy = true;
      var url = location.pathname + '?_cv=' + Date.now();
      root.fetch(url, { cache: 'no-store' })
        .then(function (r) { return r.ok ? r.text() : ''; })
        .then(function (html) {
          if (!html) return;
          var fresh = sig(new DOMParser().parseFromString(html, 'text/html'));
          if (fresh && fresh !== mine) show();
        })
        .catch(function () { /* 离线 / 被拦 / file:// → 忽略 */ })
        .then(function () { busy = false; });
    }

    function show() {
      if (shown || document.getElementById('verBar')) return;
      shown = true;
      var bar = document.createElement('div');
      bar.id = 'verBar';
      bar.className = 'ver-bar';
      bar.innerHTML = '<span>有新版本（你现在跑的是旧代码）</span>' +
        '<button id="verReload">刷新</button><button class="ver-x" id="verClose">✕</button>';
      document.body.appendChild(bar);
      document.getElementById('verReload').onclick = function () { location.reload(); };
      document.getElementById('verClose').onclick = function () { bar.remove(); };
    }

    document.addEventListener('visibilitychange', function () { if (!document.hidden) check(); });
    root.setInterval(check, 20 * 60 * 1000);
    root.setTimeout(check, 8000);
    return check;
  }

  /* =========================================================
   * 五、挂载
   * ========================================================= */
  document.addEventListener('DOMContentLoaded', function () {
    bindLogin();
    initNavDrawer();
    /* 返回值暴露给自检（`window.App.checkVersion(true)` 可以强制查一次）——
       节流 + "页面不可见就不查"这两条都是给真实使用设计的，测试要能绕过去 */
    root.App.checkVersion = initVersionWatch();
    if (root.API.isLoggedIn()) {
      start();
    } else {
      showLogin('');
    }
    /* 任何请求被判 401（Store / 视图里抛出来的 auth 错）都统一退回登录页 */
    root.addEventListener('unhandledrejection', function (ev) {
      var e = ev && ev.reason;
      if (e && (e.code === 'auth' || /登录态/.test(e.message || ''))) {
        root.API.logout();
        showLogin('登录态已失效，请重新登录');
      }
    });
    /* 在线/离线提示：离线时改动会失败，提前说一句比事后报错好 */
    root.addEventListener('offline', function () { U.toast('已离线 —— 现在的改动不会保存'); });
  });

  /* ============================================================
     手机端抽屉侧栏（③a）
     ------------------------------------------------------------
     原来手机端侧栏是固定 68px 一列，内容区永远被切掉一条；
     而且媒体查询里写了 `.nav-toggle { display: none }` —— **把收起按钮自己藏了**，
     于是既关不掉也躲不开（用户 2026-10-16 反馈）。
     现在改成覆盖式抽屉：默认整条移出屏幕外，点顶栏 ☰ 滑进来，
     点遮罩 / 点某个导航项 / 按 Esc 收回。
     桌面端完全不参与：按钮与遮罩在 CSS 里默认 `display: none`。
     ============================================================ */
  function initNavDrawer() {
    var burger = document.getElementById('navBurger');
    var scrim = document.getElementById('navScrim');
    var nav = document.getElementById('sidenav');
    if (!burger || !scrim || !nav) return;

    function close() { document.body.classList.remove('nav-open'); }
    burger.onclick = function () { document.body.classList.toggle('nav-open'); };
    scrim.onclick = close;
    /* 点了导航项就自己收回 —— 手机上多一步「再点一次遮罩」很烦。
       用事件委托而不是给每个 a 绑：renderNav 每次都重建导航项。 */
    nav.addEventListener('click', function (ev) {
      if (ev.target && ev.target.closest && ev.target.closest('a')) close();
    });
    /* 转横屏 / 窗口拉大时清掉抽屉状态，别把 nav-open 留到桌面端 */
    root.addEventListener('resize', function () {
      if (root.innerWidth > 768) close();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') close();
    });
  }

  root.App = { start: start, showLogin: showLogin, fatal: fatal, ready: false };
})(window);
