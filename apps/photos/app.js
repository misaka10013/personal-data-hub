'use strict';
/* =========================================================
 * 照片墙 —— 云端驱动（2026-10-02 云化）
 * ---------------------------------------------------------
 * 数据：云端 photos 数据集（GET /photos/list）
 *   每条 = { id, path, url, cat, craft, w, h, kb, title, desc, date,
 *            order, featured, deleted }
 *   · path  = 云存储对象键（photos/<cat>/<序号>.<ext>）
 *   · url   = 服务端签的 24h 临时链接（桶是私有读，匿名直链 403）
 *   · desc  = 创作者给看这张图的人看的说明（灯箱底部显示）
 *   · craft = 创作信息（这张图的生产信息：摄影=曝光/焦段，绘画=画风/工具，
 *             游戏截图=游戏/地图/画质，AI制图=提示词；只用于灯箱「复制信息」，不占版面）
 *
 * 分类（2026-12-18）：原「创作 art」拆为 绘画 draw / 游戏截图 game / AI制图 ai。
 *   老 24 条照片只改了 cat 元数据，id 与云存储 path 仍是 art/xxxxx（不搬文件）；
 *   后端 PHOTOS_CATS 仍保留 art —— 删老图时路径校验还得认它。
 *
 * 图片：**所有缩略档都不预先生成**，一律由云存储「图片基础处理」在访问时动态产出 ——
 *   在签名 url 后追加 &imageMogr2/thumbnail/<W>x 即可（实测签名与处理参数可解耦）。
 *   所以上传只传一张原图，存储里也没有 .t.jpg 之类的第二个对象。
 *
 * 管理：登录后可多选上传 / 编辑标签信息 / 置顶 / 隐藏 / 真删。
 *   写操作全部走 op 增量 + rev 乐观锁（POST /photos/ops），鉴权走 MisakaAuth。
 *
 * 布局：桌面 ≥900px → justified 画廊式；手机 <900px → 多列 masonry
 * 看图：viewer.js（MIT，自托管 vendor/viewer/）
 * ========================================================= */
(function () {

  var CATS = [
    { key: 'all', cn: '全部' },
    { key: 'photo', cn: '摄影' },
    { key: 'group', cn: '合影' },
    { key: 'draw', cn: '绘画' },
    { key: 'game', cn: '游戏截图' },
    { key: 'ai', cn: 'AI制图' }
  ];
  var CAT_CN = { photo: '摄影', group: '合影', draw: '绘画', game: '游戏截图', ai: 'AI制图' };
  var CAT_ORDER = ['photo', 'group', 'draw', 'game', 'ai'];
  /* 「创作信息」placeholder：随所选大类切换（曝光 / 画风 / 游戏 / 提示词…） */
  var CRAFT_HINT = {
    photo: '例：1/125s · f/2.8 · ISO 100 · 35mm · 尼康 Z6',
    group: '例：1/125s · f/2.8 · ISO 100 · 35mm',
    draw: '例：赛璐璐 · CSP · 数位板 · 约 4h',
    game: '例：剑网3 · 扬州城 · 极致画质',
    ai: '例：cinematic shot, rainy neon street, 35mm, ...（模型 / 参数可一并写）'
  };

  var WIDE = 900;          // ≥ 此宽度用 justified
  var TARGET = 258;        // justified 目标行高（px）
  var FALLBACK_GAP = 6;
  var LB_INIT = 1600;      // 灯箱初始档（进来就是清楚的）
  var LB_SHARP = 2400;     // 放大后升档目标；不足则回落到原图宽
  var SHARP_TRIGGER = 0.72;// 显示宽超过当前档像素宽的此比例才升档
  var CAP_TOL = 1.02;      // 显示宽超过像素宽的此比例就封顶（不再拉虚）
  var UP_MAX_BYTES = 20 * 1024 * 1024;   // 与后端 PHOTOS_MAX_UPLOAD 一致
  var UP_CONC = 2;                        // 上传并发（对存储限流友好）

  function $(id) { return document.getElementById(id); }
  var grid = $('grid'), filters = $('filters'), hdSub = $('hdSub'), ft = $('ft');
  var themeBtn = $('themeBtn'), admBtn = $('admBtn'), barTools = $('barTools');

  // RAW = 云端返回的全部条目（含被隐藏的）；ALL = 当前可见；VIEW = 当前渲染
  var RAW = [], ALL = [], VIEW = [];
  var CLOUD = { rev: 0 };
  var cat = 'all', idx = -1, wide = false, adminMode = false;
  var viewer = null;

  /* ---------------- 小工具 ---------------- */
  /* 缩略档：直接在签名链接后追加处理参数。签名里已有 ?sign=..&t=..，所以一律用 & 拼 */
  function thumb(u, w) {
    if (!u) return '';
    if (!w) return u;
    return u + (u.indexOf('?') === -1 ? '?' : '&') + 'imageMogr2/thumbnail/' + w + 'x';
  }
  function text(s) { return String(s == null ? '' : s); }
  function esc(s) {
    return text(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function todayStr() {
    var d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function fmtKB(kb) {
    var n = Number(kb) || 0;
    if (!n) return '';
    return n >= 1024 ? (n / 1024).toFixed(1) + ' MB' : n + ' KB';
  }
  function debounce(fn, ms) {
    var t;
    return function () {
      var a = arguments;
      clearTimeout(t);
      t = setTimeout(function () { fn.apply(null, a); }, ms);
    };
  }
  function toast(msg, isErr) {
    var el = $('pwToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pwToast';
      el.className = 'pw-toast';
      document.body.appendChild(el);
    }
    el.className = 'pw-toast' + (isErr ? ' err' : '');
    el.textContent = msg;
    el.classList.add('on');
    clearTimeout(el._t);
    el._t = setTimeout(function () { el.classList.remove('on'); }, isErr ? 4200 : 2200);
  }

  /* 某张图「初始档」的宽度：不放大也别给超过原图 */
  function initW(it) { return Math.min(LB_INIT, it.w || LB_INIT); }
  function sharpW(it) {
    var orig = it.w || LB_SHARP;
    return orig <= LB_INIT ? orig : Math.min(LB_SHARP, orig);
  }
  function hasSharper(it) { return !!it.w && sharpW(it) > initW(it); }

  /* 按 src 反查条目。
   * 为什么不用下标：viewer 会把卡片 img 复制一份（只继承 inheritedAttributes 里的属性），
   * 副本上没有我们写的 data-*。
   * ⚠️ 云化后卡片 src 是「带 query 的签名链接」，所以先剥掉 query 再用 path 匹配。 */
  function bySrc(src) {
    if (!src) return null;
    var key = String(src).split('?')[0];
    for (var i = 0; i < VIEW.length; i++) {
      if (VIEW[i].path && key.indexOf(VIEW[i].path) >= 0) return VIEW[i];
    }
    return null;
  }

  /* ---------------- 深浅色 ----------------
   * 优先级：本页自己的选择 > 博客（anzhiyu 主题）的选择 > 系统偏好
   * 博客把深浅色存在同域 localStorage 的 "theme" 键，从博客点进来时就直接跟着走 */
  function blogTheme() {
    try {
      var raw = localStorage.getItem('theme');
      if (!raw) return '';
      var v = raw;
      try {
        var o = JSON.parse(raw);
        if (o && typeof o === 'object') v = o.value || o.theme || '';
      } catch (e) { /* 裸字符串，直接用 */ }
      v = String(v).trim().toLowerCase();
      return (v === 'light' || v === 'dark') ? v : '';
    } catch (e) { return ''; }
  }

  try {
    var saved = localStorage.getItem('photosTheme');
    if (saved !== 'light' && saved !== 'dark') saved = blogTheme();
    if (saved === 'light' || saved === 'dark') document.documentElement.dataset.theme = saved;
  } catch (e) { /* 隐私模式下 localStorage 可能不可用 */ }
  themeBtn.addEventListener('click', function () {
    var cur = document.documentElement.dataset.theme;
    if (!cur) cur = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    var next = cur === 'dark' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('photosTheme', next); } catch (e) {}
  });

  /* ---------------- 卡片 ---------------- */
  function cardEl(it, order) {
    var fig = document.createElement('figure');
    fig.className = 'card';
    fig.setAttribute('tabindex', '0');
    fig.setAttribute('role', 'button');
    fig.setAttribute('aria-label', it.title ? it.title : (CAT_CN[it.cat] || '') + '照片');
    if (it.w && it.h) fig.style.aspectRatio = it.w + ' / ' + it.h;
    if (adminMode) fig.classList.add('admin');
    if (it.deleted) fig.classList.add('is-hidden');

    var img = document.createElement('img');
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = it.title || (CAT_CN[it.cat] || '') + '照片';
    img.addEventListener('load', function () { img.classList.add('ok'); });
    img.addEventListener('error', function () { fig.classList.add('bad'); });
    // 列表一律用 800 一档，不用 srcset —— viewer.js 会把卡片这层 img 的 srcset/sizes
    // 继承进灯箱，导致浏览器按 sizes 挑小图，把我们设的高清档盖掉
    img.src = thumb(it.url, it.w ? Math.min(800, it.w) : 800);
    // viewer 用的高清初始档（列表仍走 800，看图才升上来）
    img.dataset.viewerSrc = thumb(it.url, initW(it));
    img.dataset.origW = String(it.w || '');
    fig.appendChild(img);

    if (it.title) {
      var cap = document.createElement('figcaption');
      cap.textContent = it.title;
      fig.appendChild(cap);
    }
    if (it.deleted) {
      var hd = document.createElement('span');
      hd.className = 'card-hid';
      hd.textContent = '已隐藏';
      fig.appendChild(hd);
    }
    if (adminMode) {
      var eb = document.createElement('button');
      eb.type = 'button';
      eb.className = 'card-ed';
      eb.title = '编辑这张照片';
      eb.setAttribute('aria-label', '编辑');
      eb.innerHTML = '&#9998;';
      eb.addEventListener('click', function (e) {
        e.stopPropagation();
        e.preventDefault();
        openEdit(it);
      });
      fig.appendChild(eb);
    }

    fig.addEventListener('click', function () { openViewer(order); });
    fig.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openViewer(order); }
    });
    return fig;
  }

  /* ---------------- 布局：justified（桌面） ---------------- */
  function renderJustified() {
    grid.className = 'grid justified';
    var cs = getComputedStyle(grid);
    var W = grid.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    var gap = parseFloat(cs.getPropertyValue('--gap')) || FALLBACK_GAP;
    if (!(W > 0)) W = grid.clientWidth || 1000;

    var rows = [], cur = [], sum = 0;
    VIEW.forEach(function (it, i) {
      var r = (it.w && it.h) ? it.w / it.h : 1.5;
      cur.push({ it: it, r: r, i: i });
      sum += r;
      if (sum * TARGET >= W) { rows.push(cur); cur = []; sum = 0; }
    });
    if (cur.length) rows.push(cur);

    rows.forEach(function (row, ri) {
      var rowEl = document.createElement('div');
      rowEl.className = 'row';
      var total = row.reduce(function (s, x) { return s + x.r; }, 0);
      var avail = W - gap * (row.length - 1);
      var h = avail / total;
      if (!isFinite(h) || h < 90) h = TARGET;
      var isLast = ri === rows.length - 1;
      var stretch = !isLast || (total * TARGET >= W * 0.74);

      row.forEach(function (x) {
        var fig = cardEl(x.it, x.i);
        if (stretch) {
          fig.style.flex = x.r + ' 1 0';
          fig.style.height = Math.round(h) + 'px';
        } else {
          fig.style.flex = '0 0 auto';
          fig.style.width = Math.round(x.r * TARGET) + 'px';
          fig.style.height = TARGET + 'px';
        }
        rowEl.appendChild(fig);
      });
      grid.appendChild(rowEl);
    });
  }

  /* ---------------- 布局：masonry（手机） ---------------- */
  function renderMasonry() {
    grid.className = 'grid masonry';
    var n = window.innerWidth < 560 ? 2 : 3;
    var cols = [], hs = [], i;
    for (i = 0; i < n; i++) {
      var c = document.createElement('div');
      c.className = 'mcol';
      grid.appendChild(c);
      cols.push(c);
      hs.push(0);
    }
    VIEW.forEach(function (it, k) {
      var m = 0;
      for (var j = 1; j < n; j++) if (hs[j] < hs[m]) m = j;
      var fig = cardEl(it, k);
      cols[m].appendChild(fig);
      var ratio = (it.w && it.h) ? it.h / it.w : 0.667;
      hs[m] += ratio + (it.title ? 0.14 : 0);
    });
  }

  function render() {
    wide = window.innerWidth >= WIDE;
    grid.innerHTML = '';
    if (!VIEW.length) {
      grid.className = 'grid';
      var e = document.createElement('div');
      e.className = 'empty';
      e.textContent = adminMode ? '这个分类还没有照片（含隐藏）' : '这个分类还没有照片';
      grid.appendChild(e);
      return;
    }
    if (wide) renderJustified(); else renderMasonry();
  }

  /* ---------------- 分类筛选 ---------------- */
  function renderFilters() {
    filters.innerHTML = '';
    var counts = { all: ALL.length };
    CAT_ORDER.forEach(function (k) {
      counts[k] = ALL.filter(function (x) { return x.cat === k; }).length;
    });
    CATS.forEach(function (c) {
      var n = counts[c.key] || 0;
      if (c.key !== 'all' && n === 0) return;   // 没内容的分类不显示
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'f' + (cat === c.key ? ' on' : '');
      b.innerHTML = c.cn + ' <em>' + n + '</em>';
      b.addEventListener('click', function () {
        if (cat === c.key) return;
        cat = c.key;
        applyFilter();
        renderFilters();
      });
      filters.appendChild(b);
    });
  }

  function applyFilter() {
    VIEW = cat === 'all' ? ALL.slice() : ALL.filter(function (x) { return x.cat === cat; });
    // 排序：featured 置顶 → order 升序（order 是云端持久字段，新图插到最前）
    VIEW.sort(function (a, b) {
      var fa = a.featured ? 1 : 0, fb = b.featured ? 1 : 0;
      if (fa !== fb) return fb - fa;
      return (Number(a.order) || 0) - (Number(b.order) || 0);
    });
    render();
    syncViewer();
  }

  /* ---------------- viewer.js 封装 ---------------- */
  function makeViewer() {
    if (typeof Viewer === 'undefined') return null;
    return new Viewer(grid, {
      inline: false,
      button: true,
      navbar: 3,
      // ⚠️ 画布左右两侧的大号翻页箭头由这个顶层选项控制，默认 false 时元素虽在 DOM 里
      //    但尺寸恒为 0×0，桌面端就只剩底部缩略图条能换图。
      navigation: true,
      toolbar: {
        zoomIn: 1, zoomOut: 1, oneToOne: 1, reset: 1,
        rotateLeft: 0, rotateRight: 0, flipHorizontal: 0, flipVertical: 0,
        prev: 1, play: 0, next: 1
      },
      title: function (image) {
        var it = bySrc(image.getAttribute('src'));
        if (!it) return '';
        var tag = CAT_CN[it.cat] ? '[' + CAT_CN[it.cat] + '] ' : '';
        return tag + (it.title || '') + (it.desc ? ' — ' + it.desc : '');
      },
      tooltip: true,
      movable: true,
      zoomable: true,
      zoomOnTouch: true,
      zoomOnWheel: true,
      zoomRatio: 0.1,
      minZoomRatio: 0.15,
      maxZoomRatio: 4,
      rotatable: false,
      scalable: false,
      slideOnTouch: true,
      toggleOnDblclick: true,
      fullscreen: true,
      keyboard: true,
      backdrop: true,
      loading: true,
      loop: false,
      transition: true,
      zIndex: 100,
      url: 'data-viewer-src',
      inheritedAttributes: ['crossOrigin', 'decoding', 'isMap', 'loading', 'referrerPolicy', 'useMap'],
      filter: function (image) {
        image.removeAttribute('srcset');
        image.removeAttribute('sizes');
        return true;
      }
    });
  }

  function syncViewer() {
    if (viewer) { viewer.update(); idx = -1; }
  }

  function openViewer(i) {
    if (!viewer || i < 0 || i >= VIEW.length) return;
    viewer.view(i);
    viewer.show();
  }

  /* ---------------- 灯箱「复制信息」 ----------------
   * 点一下复制整张图的所有信息（空字段自动跳过）：
   *   标题 / 描述 / 创作信息 / 分类 / 日期 / 链接
   * 链接用**站内深链**（/photos/#p-<id>）—— 打开的是本站灯箱，不暴露云存储直链；
   * id 里带斜杠（如 art/00001），不能 encodeURIComponent，否则 openFromHash 对不上。 */
  function buildInfoText(it) {
    var lines = [];
    if (it.title) lines.push('标题：' + it.title);
    if (it.desc) lines.push('描述：' + it.desc);
    if (it.craft) lines.push('创作信息：' + it.craft);
    lines.push('分类：' + (CAT_CN[it.cat] || it.cat || ''));
    if (it.date) lines.push('日期：' + it.date);
    lines.push('链接：' + location.origin + '/photos/#p-' + it.id);
    return lines.join('\n');
  }

  function legacyCopy(t) {
    var ta = document.createElement('textarea');
    ta.value = t;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
    document.body.appendChild(ta);
    ta.select();
    var ok = false;
    try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
    document.body.removeChild(ta);
    return ok;
  }

  function copyInfoNow() {
    var it = VIEW[idx];
    if (!it) return;
    var txt = buildInfoText(it);
    function done(ok) { toast(ok ? '已复制整张图的信息' : '复制失败，请手动复制', !ok); }
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(txt).then(function () { done(true); }, function () { done(legacyCopy(txt)); });
    } else {
      done(legacyCopy(txt));
    }
  }

  function ensureCopyBtn() {
    var ul = document.querySelector('.viewer-toolbar > ul');
    if (!ul || ul.querySelector('.viewer-copy-info')) return;
    var li = document.createElement('li');
    li.className = 'viewer-copy-info';
    li.setAttribute('role', 'button');
    li.setAttribute('tabindex', '0');
    li.setAttribute('aria-label', '复制信息');
    li.setAttribute('title', '复制整张图的信息（标题 / 描述 / 创作信息 / 链接）');
    li.textContent = '复制信息';
    li.addEventListener('click', function (e) { e.stopPropagation(); copyInfoNow(); });
    li.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); copyInfoNow(); }
    });
    ul.appendChild(li);
  }

  function bindViewer() {
    if (!viewer) return;
    var pushedHash = false;

    document.addEventListener('view', function (e) {
      var it = VIEW[e.detail.index];
      if (!it) return;
      idx = e.detail.index;
      ensureCopyBtn();
      var hash = '#p-' + it.id;
      try {
        if (pushedHash) history.replaceState({ v: 1 }, '', hash);
        else { history.pushState({ v: 1 }, '', hash); pushedHash = true; }
      } catch (err) {}
      var img = viewer.image;
      if (img) img.dataset.hi = '';
    });

    /* 缩放：① 按需升档 ② 封顶到原图 1:1
     * ⚠️ 不要在 zoom 里直接 zoomTo —— 会立刻再触发一次 zoom，形成递归。
     *    只记「该封顶的目标比率」，等缩放停下来（静默 160ms）再一次性缩回去。 */
    var capRatio = 0, capTimer = null;
    function capTo(target) {
      if (!(target > 0) || !viewer || target >= viewer.ratio * 0.999) { capRatio = 0; return; }
      capRatio = target;
      if (capTimer) clearTimeout(capTimer);
      capTimer = setTimeout(function () {
        capTimer = null;
        var want = capRatio;
        capRatio = 0;
        if (!viewer || !want || want >= viewer.ratio * 0.999) return;
        try { viewer.zoomTo(want); } catch (e) {}
      }, 160);
    }

    document.addEventListener('zoom', function (e) {
      var img = viewer.image;
      if (!img) return;
      var it = bySrc(img.getAttribute('src'));
      if (!it) return;

      // ① 按需升档：判据用「显示宽 / 图像像素宽」而不是 zoom 倍率（手机与桌面不可比）
      if (!img.dataset.hi && img.naturalWidth && hasSharper(it)) {
        var shown0 = img.getBoundingClientRect().width;
        if (shown0 > img.naturalWidth * SHARP_TRIGGER) {
          var sw = sharpW(it);
          if (sw > img.naturalWidth) {
            img.dataset.hi = '1';
            img.removeAttribute('srcset');
            img.src = thumb(it.url, sw);
            return;
          }
        }
      }

      // ② 封顶
      if (!img.naturalWidth) return;
      var shownW = img.getBoundingClientRect().width;
      if (shownW > img.naturalWidth * CAP_TOL) {
        capTo((e.detail.ratio || 1) * (img.naturalWidth / shownW));
      }
    });

    document.addEventListener('hidden', function () {
      idx = -1;
      if (location.hash && location.hash.indexOf('#p-') === 0) {
        if (pushedHash) {
          pushedHash = false;
          try { history.back(); } catch (err) {}
        } else {
          try { history.replaceState(null, '', location.pathname + location.search); } catch (err) {}
        }
      }
    });

    window.addEventListener('popstate', function () {
      if (!viewer) return;
      var has = location.hash && location.hash.indexOf('#p-') === 0;
      pushedHash = false;
      if (!has && viewer.isShown) { try { viewer.hide(); } catch (e) {} }
    });
  }

  function openFromHash() {
    var m = location.hash.match(/^#p-(.+)$/);
    if (!m || !viewer) return;
    var k = -1;
    for (var i = 0; i < VIEW.length; i++) if (VIEW[i].id === m[1]) { k = i; break; }
    if (k < 0) return;
    viewer.view(k);
    viewer.show();
  }

  /* =========================================================
   * 云端读写
   * ========================================================= */
  function visibleList() {
    // 访客：只看到没被隐藏的；管理员：隐藏的也渲染出来（打「已隐藏」标记，可恢复）
    return RAW.filter(function (x) {
      if (!x || !x.url) return false;
      return adminMode ? true : !x.deleted;
    });
  }

  function renderSub() {
    hdSub.textContent = '共 ' + ALL.length + ' 张' +
      CAT_ORDER.map(function (k) {
        var n = ALL.filter(function (x) { return x.cat === k; }).length;
        return n ? ' · ' + CAT_CN[k] + ' ' + n : '';
      }).join('') + (adminMode ? '　[管理模式]' : '');
  }

  function reload() {
    return MisakaAuth.request('/photos/list').then(function (j) {
      if (!j || !j.ok) throw new Error((j && j.msg) || '云端返回异常');
      CLOUD.rev = Number(j.rev) || 0;
      RAW = Array.isArray(j.items) ? j.items : [];
      ALL = visibleList();
      renderSub();
      renderFilters();
      applyFilter();
    });
  }

  /* 提交前剥掉「派生字段」。
     🔴 `url` 是后端每次读时现签的临时链接，**绝不能写回库** ——
        写进去只会永久留下一条过期链接（后端下次读取会覆盖它，但数据已污染）。
     与 people 的 cleanItem 同一套路：清洗必须无条件、全覆盖。 */
  var DERIVED = ['url', 'type'];
  function cleanItem(it) {
    var o = Object.assign({}, it);
    DERIVED.forEach(function (k) { delete o[k]; });
    return o;
  }

  /** 统一提交一组 op。写前重拉一次 rev；单个写操作是幂等的（pub 按 id 覆盖 / pubdel 对不存在 id 忽略）
   *  🔴 必须串行排队：多张上传并发 2 路时，两个 worker 会同时 GET 到同一个 rev → 后提交的那个必吃
   *     409「云端数据已变化」（2026-12-23 实测：一次传 6 张里 3 张因此失败）。
   *     队列锁必须包住「GET rev → POST」整段，只锁 POST 没用；文件 PUT 不受影响，仍是 2 路并发。 */
  var opsChain = Promise.resolve();
  function opsCommit(ops) {
    var run = function () { return opsCommitOnce(ops, 3); };
    var p = opsChain.then(run, run);       // 上一单失败不堵后面的队列
    opsChain = p.catch(function () {});
    return p;
  }

  /** 单次提交；撞车（REV_MISMATCH，例如别处/别的标签页同时在写）自动重读 rev 再试，最多 tries 次 */
  function opsCommitOnce(ops, tries) {
    return MisakaAuth.request('/photos/list').then(function (j) {
      var rev = Number(j && j.rev) || 0;
      return MisakaAuth.request('/photos/ops', {
        method: 'POST',
        body: { type: 'photos', ops: ops, rev: rev }
      }).then(function (r) {
        if (r && r.ok) {
          CLOUD.rev = Number(r.rev);
          return r;
        }
        if (r && r.code === 'REV_MISMATCH' && tries > 1) return opsCommitOnce(ops, tries - 1);
        var e = new Error((r && r.msg) || '保存失败');
        e.status = r && r.code;
        throw e;
      });
    });
  }

  /* ---------------- 上传 ---------------- */
  var seqCache = null, orderNext = 0;

  function extOf(file) {
    var m = /\.([A-Za-z0-9]+)$/.exec(file.name || '');
    var e = m ? m[1].toLowerCase() : '';
    if (['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].indexOf(e) < 0) {
      var t = String(file.type || '');
      e = t.indexOf('png') >= 0 ? 'png' : (t.indexOf('webp') >= 0 ? 'webp' : (t.indexOf('gif') >= 0 ? 'gif' : 'jpg'));
    }
    return e === 'jpeg' ? 'jpg' : e;
  }

  /** 上传会话内分配序号：从该分类现有最大序号继续递增，绝不覆盖已有文件 */
  function nextSeq(c) {
    if (!seqCache) {
      seqCache = {};
      CAT_ORDER.forEach(function (k) {
        var max = 0;
        RAW.forEach(function (x) {
          var m = new RegExp('^photos/' + k + '/(\\d+)\\.').exec(String(x.path || ''));
          if (m) { var n = parseInt(m[1], 10); if (n > max) max = n; }
        });
        seqCache[k] = max + 1;
      });
    }
    return String(seqCache[c]++).padStart(5, '0');
  }

  function readDims(file) {
    return new Promise(function (resolve, reject) {
      var u = URL.createObjectURL(file);
      var im = new Image();
      im.onload = function () { URL.revokeObjectURL(u); resolve({ w: im.naturalWidth, h: im.naturalHeight }); };
      im.onerror = function () { URL.revokeObjectURL(u); reject(new Error('图片读不出来（格式不支持？）')); };
      im.src = u;
    });
  }

  function putFile(cred, file, onProg) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('PUT', cred.uploadUrl, true);
      // 这 5 个自定义头是照 SDK 内部实现来的，少一个都会 SignatureDoesNotMatch
      xhr.setRequestHeader('Signature', cred.authorization);
      if (cred.token) xhr.setRequestHeader('x-cos-security-token', cred.token);
      if (cred.cosFileId) xhr.setRequestHeader('x-cos-meta-fileid', cred.cosFileId);
      xhr.setRequestHeader('authorization', cred.authorization);
      xhr.setRequestHeader('key', encodeURIComponent(cred.cloudPath));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.upload.onprogress = function (e) {
        if (onProg && e.lengthComputable) onProg(e.loaded / e.total);
      };
      xhr.onload = function () {
        if (xhr.status >= 200 && xhr.status < 300) resolve();
        else reject(new Error('HTTP ' + xhr.status));
      };
      xhr.onerror = function () { reject(new Error('网络错误（跨域被拒？）')); };
      xhr.send(file);
    });
  }

  async function uploadOne(file, c, onProg) {
    var dims = await readDims(file);
    var seq = nextSeq(c);
    var name = c + '/' + seq + '.' + extOf(file);
    var cred = await MisakaAuth.request('/photos/uploadurl', {
      method: 'POST', body: { name: name, size: file.size }
    });
    if (!cred || !cred.ok) throw new Error((cred && cred.msg) || '取上传凭证失败');
    await putFile(cred, file, onProg);
    var item = {
      id: c + '/' + seq,
      path: cred.cloudPath,
      cat: c,
      craft: '',
      w: dims.w, h: dims.h, kb: Math.round(file.size / 1024),
      title: '', desc: '', date: todayStr(),
      order: orderNext++,
      featured: false, deleted: false
    };
    await opsCommit([{ k: 'pub', item: item }]);
    return item;
  }

  /* =========================================================
   * 管理模式
   * ========================================================= */
  function setAdmin(on) {
    adminMode = !!on;
    barTools.hidden = !adminMode;
    admBtn.classList.toggle('on', adminMode);
    admBtn.title = adminMode ? '退出登录' : '管理照片（需登录）';
    admBtn.setAttribute('aria-label', adminMode ? '退出登录' : '管理照片（需登录）');
    admBtn.innerHTML = adminMode ? '&#9989;' : '&#9881;';
    /* 🔴 切视角必须**重算可见集**：ALL 是在 reload() 那刻按当时的 adminMode 算的，
       而页面刷新后是「先 reload（访客态）→ ping → 才 setAdmin(true)」，
       所以不重算的话隐藏照片进了管理态也不出现（得手动点「重新拉取」才行）。
       2026-10-02 由 verify-photos-ui.js 的 b18 抓出来的真缺陷。 */
    ALL = visibleList();
    renderSub();
    renderFilters();
    applyFilter();
  }

  /* ---- 登录弹窗 ---- */
  function askPassword() {
    return new Promise(function (resolve) {
      var el = document.createElement('div');
      el.className = 'pw-modal';
      el.innerHTML =
        '<div class="pw-card" role="dialog" aria-modal="true">' +
          '<h3>🔓 登录照片墙管理</h3>' +
          '<p class="pw-sub">输入博客主密码 —— 与媒体库 / 足迹地图 / 追星档案是同一个口令</p>' +
          '<input type="password" class="pw-in" placeholder="主密码" autocomplete="current-password">' +
          '<div class="pw-btns">' +
            '<button type="button" class="pw-b cancel">取消</button>' +
            '<button type="button" class="pw-b primary ok">登录</button>' +
          '</div>' +
          '<div class="pw-err"></div>' +
        '</div>';
      document.body.appendChild(el);

      var inp = el.querySelector('.pw-in');
      var err = el.querySelector('.pw-err');
      var okB = el.querySelector('.ok');
      setTimeout(function () { inp.focus(); }, 30);

      function close(v) { el.remove(); resolve(v); }
      function go() {
        var pwd = inp.value;
        if (!pwd) { err.textContent = '请输入密码'; return; }
        okB.disabled = true;
        okB.textContent = '登录中…';
        MisakaAuth.login(pwd).then(function () {
          close(true);
        }).catch(function (e) {
          okB.disabled = false;
          okB.textContent = '登录';
          var m = (e && e.message) || '登录失败';
          if (e && e.status === 429) m = '尝试次数过多，请稍后再试';
          err.textContent = m;
          inp.select();
        });
      }
      okB.addEventListener('click', go);
      el.querySelector('.cancel').addEventListener('click', function () { close(false); });
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); go(); }
        if (e.key === 'Escape') { e.preventDefault(); close(false); }
      });
      el.addEventListener('click', function (e) { if (e.target === el) close(false); });
    });
  }

  /* 顶栏右上角按钮 = 登录/退出复用：未登录点它→登录；已是管理态点它→退出登录 */
  admBtn.addEventListener('click', function () {
    if (adminMode) {
      MisakaAuth.logout();
      setAdmin(false);
      toast('已退出登录');
      return;
    }
    if (MisakaAuth.isLoggedIn()) {
      MisakaAuth.ping().then(function (good) {
        if (good) { setAdmin(true); toast('已进入管理模式'); }
        else { MisakaAuth.clearToken(); askPassword().then(function (ok) { if (ok) setAdmin(true); }); }
      });
      return;
    }
    askPassword().then(function (ok) { if (ok) setAdmin(true); });
  });

  $('admReload').addEventListener('click', function () {
    reload().then(function () { toast('已重新拉取云端数据'); })
      .catch(function (e) { toast('拉取失败：' + ((e && e.message) || e), true); });
  });
  $('admUp').addEventListener('click', openUploader);

  /* ---- 上传面板 ---- */
  var upEl = null, upQueue = [], upBusy = false;

  function fmtSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function buildUploader() {
    if (upEl) return upEl;
    upEl = document.createElement('div');
    upEl.className = 'up-modal';
    upEl.hidden = true;
    upEl.innerHTML =
      '<div class="up-card" role="dialog" aria-modal="true">' +
        '<div class="up-head"><h3>上传照片</h3></div>' +
        '<div class="up-cats" id="upCats"></div>' +
        '<div class="up-drop">' +
          '<input type="file" class="up-file" accept="image/*" multiple hidden>' +
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" ' +
            'stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/>' +
            '<path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/></svg>' +
          '<div class="up-droptxt">拖拽图片到这里，或 <button type="button" class="up-pick">点击选择</button></div>' +
          '<div class="up-limit">单张不超过 20 MB · 支持多选</div>' +
        '</div>' +
        '<div class="up-list"></div>' +
        '<div class="up-foot"><span class="up-stat"></span><span class="up-sp"></span>' +
          '<button type="button" class="up-b up-close">关闭</button>' +
          '<button type="button" class="up-b primary up-go">开始上传</button></div>' +
      '</div>';
    document.body.appendChild(upEl);

    // 分类选择（这一批新照片归到哪一类）
    var catBox = upEl.querySelector('#upCats');
    CAT_ORDER.forEach(function (k, i) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'up-cat' + (i === 0 ? ' on' : '');
      b.dataset.cat = k;
      b.textContent = CAT_CN[k];
      b.addEventListener('click', function () {
        if (upBusy) { toast('上传中不能切换分类'); return; }
        Array.prototype.forEach.call(catBox.querySelectorAll('.up-cat'), function (x) { x.classList.remove('on'); });
        b.classList.add('on');
      });
      catBox.appendChild(b);
    });

    var file = upEl.querySelector('.up-file');
    var drop = upEl.querySelector('.up-drop');
    upEl.querySelector('.up-pick').addEventListener('click', function (e) { e.stopPropagation(); file.click(); });
    drop.addEventListener('click', function () { file.click(); });
    file.addEventListener('change', function () { addUpFiles(file.files); file.value = ''; });
    ['dragenter', 'dragover'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); });
    });
    ['dragleave', 'drop'].forEach(function (ev) {
      drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); });
    });
    drop.addEventListener('drop', function (e) {
      if (e.dataTransfer && e.dataTransfer.files) addUpFiles(e.dataTransfer.files);
    });

    upEl.querySelector('.up-go').addEventListener('click', startUpload);
    upEl.querySelector('.up-close').addEventListener('click', closeUploader);
    upEl.addEventListener('click', function (e) { if (e.target === upEl) closeUploader(); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && upEl && !upEl.hidden) { e.stopPropagation(); closeUploader(); }
    }, true);
    return upEl;
  }

  function upCatNow() {
    var on = upEl.querySelector('.up-cat.on');
    return on ? on.dataset.cat : 'photo';
  }

  function addUpFiles(list) {
    Array.prototype.forEach.call(list, function (f) {
      if (!f || !/^image\//.test(f.type || '')) return;
      if (f.size > UP_MAX_BYTES) { toast('跳过「' + f.name + '」：超过 20 MB', true); return; }
      upQueue.push({ file: f, status: 'wait', err: '', pct: 0 });
    });
    renderUpList();
  }

  function renderUpList() {
    var box = upEl.querySelector('.up-list');
    box.innerHTML = '';
    upQueue.forEach(function (q, i) {
      var row = document.createElement('div');
      row.className = 'up-row ' + q.status;
      var st = {
        wait: '待上传',
        doing: '上传中 ' + Math.round(q.pct * 100) + '%',
        ok: '✓ 完成',
        fail: '✗ ' + (q.err || '失败')
      }[q.status];
      row.innerHTML =
        '<span class="up-n">' + (i + 1) + '</span>' +
        '<span class="up-nm" title="' + esc(q.file.name) + '">' + esc(q.file.name) + '</span>' +
        '<span class="up-sz">' + fmtSize(q.file.size) + '</span>' +
        '<span class="up-st">' + esc(st) + '</span>';
      box.appendChild(row);
    });
    var n = upQueue.length;
    var okN = upQueue.filter(function (q) { return q.status === 'ok'; }).length;
    upEl.querySelector('.up-stat').textContent = n ? (n + ' 张，已完成 ' + okN) : '还没有选择图片';
    upEl.querySelector('.up-go').disabled = upBusy || !n;
  }

  async function startUpload() {
    if (upBusy || !upQueue.length) return;
    var pend = upQueue.filter(function (q) { return q.status === 'wait' || q.status === 'fail'; });
    if (!pend.length) { toast('没有待上传的图片'); return; }

    upBusy = true;
    upEl.querySelector('.up-go').disabled = true;
    upEl.querySelector('.up-close').disabled = true;

    // 上传会话：重置序号/顺序分配器，并让这一批整体插到最前
    seqCache = null;
    var min = Infinity;
    RAW.forEach(function (x) { var o = Number(x.order); if (isFinite(o) && o < min) min = o; });
    orderNext = (isFinite(min) ? min : 0) - pend.length;

    var c = upCatNow();
    var queue = pend.slice();
    var done = 0, failed = 0;

    async function worker() {
      for (;;) {
        var q = queue.shift();
        if (!q) return;
        q.status = 'doing'; q.pct = 0;
        renderUpList();
        try {
          await uploadOne(q.file, c, function (p) { q.pct = p; renderUpList(); });
          q.status = 'ok';
          done++;
        } catch (e) {
          q.status = 'fail';
          q.err = (e && e.message) || '失败';
          failed++;
        }
        renderUpList();
      }
    }
    await Promise.all(Array.from({ length: UP_CONC }, worker));

    upBusy = false;
    upEl.querySelector('.up-close').disabled = false;
    renderUpList();
    await reload();
    toast(failed ? ('上传结束：成功 ' + done + ' 张，失败 ' + failed + ' 张') : ('✓ 已上传 ' + done + ' 张'), !!failed);
  }

  async function closeUploader() {
    if (upBusy) { toast('还有图片在上传中，请等它跑完'); return; }
    var okN = upQueue.filter(function (q) { return q.status === 'ok'; }).length;
    if (okN) await reload();
    upQueue = [];
    upEl.hidden = true;
    renderUpList();
  }

  function openUploader() {
    buildUploader();
    upEl.hidden = false;
    renderUpList();
  }

  /* ---- 编辑面板 ---- */
  function openEdit(it) {
    var el = document.createElement('div');
    el.className = 'ed-modal';
    el.innerHTML =
      '<div class="ed-card" role="dialog" aria-modal="true">' +
        '<div class="ed-head"><h3>编辑照片</h3><span class="ed-id">' + esc(it.id) + '</span></div>' +
        '<div class="ed-prev"><img src="' + esc(thumb(it.url, 480)) + '" alt=""></div>' +
        '<div class="ed-rep">' +
          '<button type="button" class="ed-b rep">更换图片</button>' +
          '<span class="ed-rep-tip">只换图，标题 / 描述 / 分类等保持不变</span>' +
          '<input type="file" class="ed-file" accept="image/*" hidden>' +
        '</div>' +
        '<label class="ed-f"><span>标题（卡片悬停与灯箱显示）</span><input data-f="title" maxlength="80"></label>' +
        '<label class="ed-f"><span>描述（给看这张图的人看的说明，灯箱底部显示）</span><textarea data-f="desc" rows="3" maxlength="400"></textarea></label>' +
        '<label class="ed-f"><span>创作信息（这张图的生产信息：曝光 / 画风 / 提示词… 只用于复制）</span><textarea data-f="craft" rows="3" maxlength="1200"></textarea></label>' +
        '<div class="ed-row">' +
          '<label class="ed-f"><span>大分类</span><select data-f="cat"></select></label>' +
          '<label class="ed-f"><span>拍摄日期</span><input data-f="date" type="date"></label>' +
        '</div>' +
        '<div class="ed-chk">' +
          '<label><input type="checkbox" data-f="featured"> 置顶（排到最前）</label>' +
          '<label><input type="checkbox" data-f="deleted"> 隐藏（访客看不到，文件保留）</label>' +
        '</div>' +
        '<div class="ed-meta">' + esc((it.w || '?') + '×' + (it.h || '?') + ' · ' + (fmtKB(it.kb) || '—')) + '</div>' +
        '<div class="ed-btns">' +
          '<button type="button" class="ed-b danger del">删除照片</button>' +
          '<span class="ed-sp"></span>' +
          '<button type="button" class="ed-b cancel">取消</button>' +
          '<button type="button" class="ed-b primary save">保存</button>' +
        '</div>' +
        '<div class="ed-err"></div>' +
      '</div>';
    document.body.appendChild(el);

    var sel = el.querySelector('[data-f="cat"]');
    CAT_ORDER.forEach(function (k) {
      var o = document.createElement('option');
      o.value = k; o.textContent = CAT_CN[k];
      if (it.cat === k) o.selected = true;
      sel.appendChild(o);
    });
    var get = function (f) { return el.querySelector('[data-f="' + f + '"]'); };
    get('title').value = it.title || '';
    get('desc').value = it.desc || '';
    var craftEl = get('craft');
    craftEl.value = it.craft || '';
    /* 「创作信息」placeholder 跟随所选大类：摄影写曝光/焦段，绘画写画风/工具，AI 写提示词 */
    function syncCraftHint() { craftEl.placeholder = CRAFT_HINT[sel.value] || '这张图的生产信息'; }
    syncCraftHint();
    sel.addEventListener('change', syncCraftHint);
    get('date').value = it.date || '';
    get('featured').checked = !!it.featured;
    get('deleted').checked = !!it.deleted;

    var err = el.querySelector('.ed-err');
    var busy = false;
    function close() { if (busy) return; el.remove(); }

    /* 表单当前值（保存与换图共用） */
    function readPatch() {
      return {
        cat: sel.value,
        title: get('title').value.trim(),
        desc: get('desc').value.trim(),
        craft: get('craft').value.trim(),
        date: get('date').value.trim(),
        featured: get('featured').checked,
        deleted: get('deleted').checked
      };
    }
    function setBusy(on, txt) {
      busy = !!on;
      ['save', 'del', 'rep', 'cancel'].forEach(function (k) {
        var b = el.querySelector('.' + k);
        if (b) b.disabled = busy;
      });
      el.querySelector('.rep').textContent = txt || '更换图片';
    }

    el.querySelector('.cancel').addEventListener('click', close);
    el.addEventListener('click', function (e) { if (e.target === el) close(); });

    el.querySelector('.save').addEventListener('click', function () {
      var btn = el.querySelector('.save');
      btn.disabled = true;
      var next = Object.assign(cleanItem(it), readPatch());
      opsCommit([{ k: 'pub', item: next }]).then(function () {
        close();
        reload().then(function () { toast('已保存'); });
      }).catch(function (e) {
        btn.disabled = false;
        err.textContent = (e && e.message) || '保存失败';
      });
    });

    /* ---- 更换图片 ----
       🔴 顺序：新图 PUT 成功 → 写清单（只换 path/w/h/kb，id 不动）→ 写成功才删旧对象。
       反过来就是「清单指着已删对象」破图；中途失败最多多一个无人引用的孤儿文件，无害。
       id 不动 → 分享链接 #p-<id> 继续有效；新图走新路径 → 不会被浏览器/旧签名链接缓存成旧图。 */
    var fileIn = el.querySelector('.ed-file');
    var repBtn = el.querySelector('.rep');
    repBtn.addEventListener('click', function () { if (!busy) fileIn.click(); });

    async function doReplace(f) {
      setBusy(true, '上传中…');
      var oldPath = it.path;
      try {
        var dims = await readDims(f);
        seqCache = null;                  // 序号按最新清单算，绝不覆盖已有文件
        var c = sel.value;
        var name = c + '/' + nextSeq(c) + '.' + extOf(f);
        var cred = await MisakaAuth.request('/photos/uploadurl', {
          method: 'POST', body: { name: name, size: f.size }
        });
        if (!cred || !cred.ok) throw new Error((cred && cred.msg) || '取上传凭证失败');
        await putFile(cred, f, function (p) {
          repBtn.textContent = '上传中… ' + Math.round(p * 100) + '%';
        });
        var next = Object.assign(cleanItem(it), readPatch(), {
          path: cred.cloudPath, w: dims.w, h: dims.h, kb: Math.round(f.size / 1024)
        });
        await opsCommit([{ k: 'pub', item: next }]);
      } catch (e) {
        setBusy(false);
        err.textContent = (e && e.message) || '更换失败';
        return;
      }
      /* 清单已指向新图，再删旧对象；删不掉只是留个孤儿文件，不影响显示 */
      var cleanupFailed = false;
      try {
        await MisakaAuth.request('/photos/photodel', { method: 'POST', body: { paths: [oldPath] } });
      } catch (e) { cleanupFailed = true; }
      busy = false;
      close();
      seqCache = null;
      reload().then(function () {
        toast(cleanupFailed ? '已更换图片（旧文件清理失败，不影响使用）' : '已更换图片');
      }).catch(function () { toast('已更换图片，请手动刷新页面'); });
    }

    fileIn.addEventListener('change', function () {
      var f = fileIn.files && fileIn.files[0];
      fileIn.value = '';
      if (!f || busy) return;
      if (!/^image\//.test(f.type || '')) { err.textContent = '只支持图片文件'; return; }
      if (f.size > UP_MAX_BYTES) { err.textContent = '图片 ' + (f.size / 1048576).toFixed(1) + ' MB 超过 20 MB 上限'; return; }
      err.textContent = '';
      doReplace(f);
    });

    el.querySelector('.del').addEventListener('click', function () {
      if (!window.confirm('删除「' + (it.title || it.id) + '」？\n\n云存储里的图片文件会被永久删除，不可恢复。\n只想让它不显示，请改用「隐藏」。')) return;
      var btn = el.querySelector('.del');
      btn.disabled = true;
      /* 🔴 顺序不能反：先摘清单（ops 成功）再删对象。
         反过来会「对象已删但清单还指着它」→ 破图。现在最坏只留个孤儿文件（无害）。 */
      opsCommit([{ k: 'pubdel', id: it.id }]).then(function () {
        return MisakaAuth.request('/photos/photodel', {
          method: 'POST', body: { paths: [it.path] }
        }).catch(function () { return null; });
      }).then(function () {
        close();
        reload().then(function () { toast('已删除'); });
      }).catch(function (e) {
        btn.disabled = false;
        err.textContent = (e && e.message) || '删除失败';
      });
    });
  }

  /* ---------------- 视口变化重排 ---------------- */
  window.addEventListener('resize', debounce(function () {
    if ((window.innerWidth >= WIDE) !== wide) {
      render();
      if (viewer) { viewer.update(); }
    }
  }, 180));

  /* ---------------- 启动 ---------------- */
  ft.innerHTML = '<a href="/">返回博客首页</a> &nbsp;·&nbsp; YOUR-NAME';

  reload().then(function () {
    viewer = makeViewer();
    if (viewer) {
      viewer.update();
      bindViewer();
      ensureCopyBtn();
      openFromHash();
    }
    if (MisakaAuth.isLoggedIn()) {
      // 上次登录过：静默校验一次，有效就自动进管理模式（个人站点，省一步点击）
      MisakaAuth.ping().then(function (good) { if (good) setAdmin(true); });
    }
  }).catch(function (e) {
    grid.className = 'grid';
    grid.innerHTML = '<div class="empty">云端数据暂时不可达 —— 请稍后刷新重试<br><small>' +
      esc((e && e.message) || e) + '</small></div>';
  });

})();
