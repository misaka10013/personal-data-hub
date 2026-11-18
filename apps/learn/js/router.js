/* ============================================================
   学习库 · 路由（hash 路由，零依赖）
   ------------------------------------------------------------
   为什么不用 study-desk 那种 fetch('views/*.html')：
     它只能跑在 HTTP 服务下（file:// 会被 CORS 拦），用户要能双击直接看。
   实测 file:// 下 <script src> 是**可以**加载的，所以视图用 .js 注册：
       VIEWS.dashboard = { title, nav, render(root, query) {...} }
   好处：多文件拆分（不再单文件失控）+ 双击可看 + 无构建步骤。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U;

  /* 导航（顺序即左侧栏顺序） */
  var NAV = [
    { id: 'dashboard', hash: '#dashboard', ico: '📊', label: '今日台' },
    { id: 'goals',     hash: '#goals',     ico: '🎯', label: '学习目标' },
    { id: 'projects',  hash: '#projects',  ico: '📚', label: '学习项目' },
    { id: 'practice',  hash: '#practice',  ico: '✍️', label: '开始练习' },
    { id: 'mistakes',  hash: '#mistakes',  ico: '📌', label: '错题本' },
    { id: 'stats',     hash: '#stats',     ico: '📈', label: '学习统计' },
    { id: 'review',    hash: '#review',    ico: '📝', label: '每周复盘' },
    { id: 'data',      hash: '#data',      ico: '⚙️', label: '数据' }
  ];

  var current = null;

  /* 侧栏收起状态（用户 2026-10-16：要能往左缩，把工作台让大）
     ⚠️ file:// 下某些浏览器禁用 localStorage，所以全部 try/catch 包住 —— 
        存不上最多是「刷新后复原」，不能让整页崩掉。 */
  var NAV_KEY = 'learnlib.nav.collapsed';
  function readCollapsed() {
    try { return localStorage.getItem(NAV_KEY) === '1'; } catch (e) { return false; }
  }
  function writeCollapsed(v) {
    try { localStorage.setItem(NAV_KEY, v ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }
  function applyCollapsed(v) {
    document.body.classList.toggle('nav-collapsed', !!v);
    var btn = U.$('navToggle');
    if (btn) {
      btn.textContent = v ? '»' : '«';
      btn.title = v ? '展开侧栏' : '收起侧栏（让工作台更宽）';
      btn.setAttribute('aria-expanded', v ? 'false' : 'true');
    }
  }
  function toggleNav() {
    var next = !document.body.classList.contains('nav-collapsed');
    writeCollapsed(next);
    applyCollapsed(next);
  }

  function parseHash() {
    var raw = String(location.hash || '').replace(/^#/, '');
    var qi = raw.indexOf('?');
    return {
      name: (qi >= 0 ? raw.slice(0, qi) : raw) || 'dashboard',
      query: qi >= 0 ? raw.slice(qi + 1) : ''
    };
  }
  function queryObj(qs) {
    var o = {};
    String(qs || '').split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('=');
      var k = i < 0 ? kv : kv.slice(0, i);
      var v = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1));
      o[decodeURIComponent(k)] = v;
    });
    return o;
  }

  /* 左侧导航渲染（带选中态与角标） */
  function renderNav(active) {
    var nav = U.$('sidenav');
    if (!nav) return;
    U.clear(nav);

    /* 标题行 + 收起按钮 */
    var head = U.el('div', 'nav-head');
    head.appendChild(U.el('h3', null, '学习导航'));
    var tg = U.el('button', 'nav-toggle');
    tg.id = 'navToggle';
    tg.type = 'button';
    tg.onclick = toggleNav;
    head.appendChild(tg);
    nav.appendChild(head);

    var ul = U.el('ul');

    /* 今日台显示「今日待练」角标 */
    var dueBadge = 0;
    root.DB.PROJECTS.forEach(function (p) {
      var c = root.DB.classify(p.items);
      dueBadge += c.due.length + c.neu.length;
    });
    var mistakeBadge = root.DB.mistakeList().length;

    NAV.forEach(function (n) {
      var a = U.el('a');
      a.href = n.hash;
      a.className = (n.id === active) ? 'active' : '';
      a.title = n.label;          /* 收起时靠它当提示 */
      var badge = '';
      if (n.id === 'dashboard' && dueBadge) badge = '<span class="nav-badge">' + dueBadge + '</span>';
      if (n.id === 'mistakes' && mistakeBadge) badge = '<span class="nav-badge">' + mistakeBadge + '</span>';
      a.innerHTML = '<span class="ico">' + n.ico + '</span>' +
        '<span class="label">' + U.esc(n.label) + '</span>' + badge;
      ul.appendChild(a);
    });
    nav.appendChild(ul);

    /* 底部：回博客的出口（2026-10-28 加）
       ⚠️ 刻意**不放进 NAV**：NAV 里的条目渲染时会算 active 态、挂角标，
          Router.mount 还会按 id 去 VIEWS 里找视图。塞一个外链进去，
          等于让每个用到 NAV 的地方都要多判一次「这条是不是假路由」。
       ⚠️ 用 <a href="/"> 而不是 JS 跳转：能右键新标签打开、能长按复制。 */
    var back = U.el('div', 'nav-back');
    var ba = U.el('a');
    ba.href = '/';
    ba.title = '回到博客首页';
    ba.innerHTML = '<span class="ico">🏠</span><span class="label">回到博客</span>';
    back.appendChild(ba);
    nav.appendChild(back);

    applyCollapsed(readCollapsed());   /* 重绘后把收起态补回去 */
  }

  function go(hash, query) {
    location.hash = '#' + String(hash).replace(/^#/, '') + (query ? '?' + query : '');
  }

  function load() {
    var r = parseHash();
    var view = root.VIEWS[r.name];
    if (!view) {
      var c = U.$('view');
      c.innerHTML = '<div class="empty">没有这个页面：' + U.esc(r.name) + '</div>';
      return;
    }
    /* ⚠️ 只有**换页面**才滚回顶部。
       全站有 39 处 Router.load()，其中绝大多数是**页内重渲染**（点分页、选题库、
       保存后刷新）。原来这里无条件 scrollTo(0,0) —— 于是用户按下方的按钮，
       页面就跳回顶端，还得重新滚下去（2026-10-16 反馈的第一个问题）。
       判据用「view 名有没有变」：换页面滚顶，页内重渲染保持位置。
       这样 39 个调用点**一个都不用改**，也不会有人将来忘了传参数。 */
    var changedView = (r.name !== current);
    current = r.name;
    renderNav(r.name);
    document.title = (view.title || '学习库') + ' · 学习库';
    var box = U.$('view');
    U.clear(box);
    var wrap = U.el('div', 'content-inner');
    box.appendChild(wrap);
    view.render(wrap, queryObj(r.query));
    if (changedView) window.scrollTo(0, 0);
  }

  /* 拦截站内 hash 链接（a[href^="#"] 默认就会触发 hashchange，这里只做兜底） */
  window.addEventListener('hashchange', load);

  /* ⚠️ 与原型的关键区别：路由**不再自己启动**，改由 app.js 在数据就绪后调 mount()。
     原型里是「DOM 就绪就渲染」——因为它的数据是内存里现成的。
     真实页面如果也这样，第一个视图会在空数组上渲染一次（先闪「还没有学习目标」
     再闪成真正的列表），而且渲染时机与数据到达时机是竞争关系，偶发、难复现。 */
  var mounted = false;
  function mount() {
    if (mounted) return;
    mounted = true;
    applyCollapsed(readCollapsed());   /* 首屏先落收起态，避免闪一下 */
    if (!location.hash) location.hash = '#dashboard';
    else load();
    /* hash 已有值时 hashchange 不会触发，手动来一次 */
    setTimeout(function () {
      var v = U.$('view');
      if (v && (!v.firstChild || !v.firstChild.firstChild)) load();
    }, 0);
  }

  root.Router = {
    go: go, load: load, mount: mount, NAV: NAV,
    current: function () { return current; }
  };
})(window);
