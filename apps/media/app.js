/**
 * 媒体档案库 app.js v4（云端版）
 * =========================================================
 * 数据架构（2026-09-28 云化）：
 *  云端（主）  CloudBase 数据库 media 集合，一条类型一个文档：
 *              { _id:'movie', rev, items:[公开条目明文…], priv:[{id,blob}…], kdf, updatedAt }
 *  快照（备）  data/<type>.json —— 云端不可达时自动回退读它，仍是"零后端可跑"的形态
 *  草稿（本地）localStorage mediaDraft_<type> = { rev, ops:[…] }
 *              **只存 ops 变更日志，不存整份数据** —— 于是公开条目也不必重复落盘，
 *              私密条目天然只有密文，localStorage 里永无明文。
 *
 * 行为：
 *  1. 按类型懒加载：切 Tab 才拉对应类型（云端优先，失败回退 data/<type>.json）；
 *  2. 编辑即写入本地 ops 草稿 → 点「☁️ 提交」才推云端（上云逻辑只有这一处）；
 *  3. 私密条目（🔒）逐条独立加密后进 priv 数组，云端只存密文，访客与腾讯都读不懂；
 *  4. 删除为逻辑删除（deleted 标记），管理模式下有「回收站」可恢复；
 *  5. 导入 = 追加合并、按 id 判重、撞车给新 id；导出 = 当前类型全量（云端文档同构）。
 * =========================================================
 */
(function () {
  'use strict';

  var LS_ADMIN = 'mediaAdmin';
  var LS_FILTER = 'mediaFilter';
  var LS_TYPE = 'mediaType';
  var LS_API_OVERRIDE = 'mediaApiUrl'; // 手动覆盖后端地址（调试 / 迁移环境用）
  var DRAFT_PREFIX = 'mediaDraft_';

  // 会话密钥命名空间：**全站统一为 'main'** —— 同一标签页内，在媒体库解锁过，
  // 打开足迹地图就不必再输一次密码（反过来也一样）。密钥只存 sessionStorage，关标签页即失效。
  var MODULE = 'main';
  var KDF = {                           // 私密密文块的派生参数
    name: 'PBKDF2', hash: 'SHA-256', iterations: 600000,
    // salt 必须是 base64（secrets.js 按 base64 解）—— 'misaka-main-v1' 的 base64。
    // 用固定常量：salt 本就在密文块里公开，随机 salt 对"定向爆破本站"没有帮助，
    // 固定它换来「跨设备、跨模块用同一把钥匙」—— 这是全站共用一个主密码的前提。
    // ⚠️ 改动此值 = 所有已加密的旧密文全部作废（改前必须确认云端 priv 为空或已备份）。
    salt: 'bWlzYWthLW1haW4tdjE='
  };
  var SUBMIT_BATCH_BYTES = 64 * 1024;   // 网关请求体上限约 100 KB，留足余量

  var DEFAULT_TYPES = [
    { key: 'anime', name: '番剧', emoji: '📺', want: '想看', doing: '在看', done: '看过' },
    { key: 'movie', name: '电影', emoji: '🎬', want: '想看', doing: '在看', done: '看过' },
    { key: 'book',  name: '书籍', emoji: '📚', want: '想读', doing: '在读', done: '读完' },
    { key: 'game',  name: '游戏', emoji: '🎮', want: '想玩', doing: '在玩', done: '通关' }
  ];

  var conf = {
    config: { title: '🎬 用户的媒体档案库', quote: '看过的、正在看的、想看的，都记在这里。' },
    types: DEFAULT_TYPES
  };
  var pools = {};   // { anime: { items, privBlobs, pending, rev, loaded, source } }
  var state = { status: 'all', type: 'anime', sort: 'addedDesc', keyword: '', admin: false, limit: 80, stats: false,
                selected: {} };   // 批量勾选：{ [id]: true }，仅当前类型内，切类型/Tab/搜索/退出管理时清空
  var privKey = null;   // 解锁后派生的 AES-GCM 密钥，仅存内存

  /* ---------- DOM 帮助 ---------- */
  function $(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function uuid() {
    return 'm_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  }
  function md(src) {
    if (!src) return '';
    try { return window.marked ? marked.parse(String(src)) : esc(src); }
    catch (e) { return esc(src); }
  }
  function notify(msg, kind, ms) {
    var n = document.createElement('div');
    n.className = 'notice ' + (kind || '');
    n.textContent = msg;
    $('notices').appendChild(n);
    setTimeout(function () { n.remove(); }, ms || 3600);
  }
  function typeByKey(k) {
    for (var i = 0; i < conf.types.length; i++) if (conf.types[i].key === k) return conf.types[i];
    return { key: k, name: k, emoji: '📦', want: '想看', doing: '在看', done: '看过' };
  }
  function statusWord(it) {
    var t = typeByKey(it.type);
    return t[it.status] || '';
  }
  function watchVerb(key) { return { anime: '看', movie: '看', book: '读', game: '玩' }[key] || '看'; }
  function pad(n) { return String(n).padStart(2, '0'); }
  function todayStr() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
  function byteLen(s) { return new TextEncoder().encode(s).length; }
  function idxOf(arr, id) {
    for (var i = 0; i < arr.length; i++) if (arr[i] && arr[i].id === id) return i;
    return -1;
  }

  /* ---------- 当前类型池 ---------- */
  function newPool() { return { items: [], privBlobs: {}, pending: [], rev: 0, loaded: false, source: '' }; }
  function curPool() {
    if (!pools[state.type]) pools[state.type] = newPool();
    return pools[state.type];
  }
  function curItems() { return curPool().items; }
  function curType() { return typeByKey(state.type); }

  /* =========================================================
   * 权限：登录态 + 解锁态
   * ========================================================= */
  function isUnlocked() { return !!privKey; }
  function hasToken() { return window.MisakaAuth ? MisakaAuth.isLoggedIn() : false; }

  function apiUrl() {
    var o = '';
    try { o = localStorage.getItem(LS_API_OVERRIDE) || ''; } catch (e) { /* ignore */ }
    return o || (window.MisakaAuth ? MisakaAuth.base() : '');
  }

  /** 用主密码登录 + 派生解密钥匙（一步到位） */
  function unlockWith(password) {
    if (!window.MisakaAuth || !window.MisakaSecrets) {
      return Promise.reject(new Error('未加载 auth.js / secrets.js'));
    }
    if (!MisakaSecrets.available()) {
      return Promise.reject(new Error('当前环境不支持 WebCrypto（需 HTTPS 或 localhost）'));
    }
    return MisakaAuth.login(password).then(function () {
      return MisakaAuth.unlock(MODULE, password, KDF.salt, KDF.iterations);
    }).then(function (key) {
      privKey = key;
    });
  }

  /** 页面加载时尝试用本标签页缓存恢复解锁态（刷新不丢，关标签页即失效） */
  function restoreKey() {
    if (!window.MisakaAuth || !window.MisakaSecrets || !hasToken()) return Promise.resolve(false);
    return MisakaAuth.cachedKey(MODULE, KDF.salt, KDF.iterations).then(function (key) {
      if (!key) return false;
      privKey = key;
      return true;
    });
  }

  function lockPrivate() {
    privKey = null;
    if (window.MisakaAuth) MisakaAuth.forgetKey(MODULE);
    Object.keys(pools).forEach(function (t) { dropPrivateFromPool(pools[t]); });
  }

  function dropPrivateFromPool(pool) {
    if (!pool) return;
    pool.items = pool.items.filter(function (x) { return !x.private; });
  }

  /* =========================================================
   * 私密条目：解密 / 加密
   * ========================================================= */
  /** 把 pool.privBlobs 全部解开并合并进 pool.items（先清空内存里的私密条目，避免重复） */
  function decryptPoolPrivate(type) {
    var pool = pools[type];
    if (!pool) return Promise.resolve(0);
    dropPrivateFromPool(pool);
    if (!privKey) return Promise.resolve(0);
    var ids = Object.keys(pool.privBlobs);
    if (!ids.length) return Promise.resolve(0);
    return Promise.all(ids.map(function (id) {
      var blob;
      try { blob = JSON.parse(pool.privBlobs[id]); } catch (e) { return Promise.resolve({ id: id, bad: true }); }
      return MisakaSecrets.open(privKey, blob)
        .then(function (item) { return { id: id, item: item }; })
        .catch(function () { return { id: id, bad: true }; });
    })).then(function (res) {
      var failed = 0;
      res.forEach(function (r) {
        if (r.bad || !r.item) { failed++; return; }
        r.item.private = true;
        r.item.type = r.item.type || type;
        r.item.id = r.id;
        pool.items.push(r.item);
      });
      return failed;
    });
  }

  /* =========================================================
   * 本地草稿 = ops 变更日志
   * ========================================================= */
  function draftKey(type) { return DRAFT_PREFIX + type; }

  function saveDraft(type) {
    var pool = pools[type];
    if (!pool) return;
    try {
      if (!pool.pending.length) { localStorage.removeItem(draftKey(type)); }
      else localStorage.setItem(draftKey(type), JSON.stringify({ rev: pool.rev, ops: pool.pending }));
    } catch (e) {
      notify('保存本地草稿失败：' + e.message, 'err');
    }
    syncToolbar();
  }
  function loadDraft(type) {
    try {
      var raw = localStorage.getItem(draftKey(type));
      if (!raw) return null;
      var j = JSON.parse(raw);
      if (j && Array.isArray(j.ops)) return j;
    } catch (e) { /* ignore */ }
    return null;
  }
  function clearDraft(type) {
    try { localStorage.removeItem(draftKey(type)); } catch (e) { /* ignore */ }
  }
  /** 同一 id 只留最后一条 op，避免变更日志无限增长 */
  function dropPendingFor(pool, id) {
    pool.pending = pool.pending.filter(function (o) {
      if (o.k === 'pub' || o.k === 'privdel') return o.id !== id && !(o.item && o.item.id === id);
      if (o.k === 'pubdel' || o.k === 'priv') return o.id !== id;
      return true;
    });
  }
  /** 记录一条条目的新增/修改（私密条目就地加密，草稿里只有密文） */
  function recordItem(pool, type, item, wasPrivate) {
    dropPendingFor(pool, item.id);
    var wasPriv = !!wasPrivate;
    if (item.private) {
      if (!privKey) return Promise.reject(new Error('未解锁，不能写入私密条目'));
      return MisakaSecrets.seal(privKey, item, KDF).then(function (b) {
        var blob = JSON.stringify(b);
        pool.privBlobs[item.id] = blob;
        pool.pending.push({ k: 'priv', id: item.id, blob: blob });
      });
    }
    // 从私密改成公开：先撤掉密文，再写明文
    if (wasPriv) { delete pool.privBlobs[item.id]; pool.pending.push({ k: 'privdel', id: item.id }); }
    var plain = item;
    delete plain.privatePlain;
    pool.pending.push({ k: 'pub', item: plain });
    return Promise.resolve();
  }
  /** 逻辑删除 */
  function markDeleted(pool, type, item) {
    item.deleted = true;
    item.deletedAt = new Date().toISOString();
    return recordItem(pool, type, item, item.private);
  }
  function restoreItem(pool, type, item) {
    delete item.deleted;
    delete item.deletedAt;
    return recordItem(pool, type, item, item.private);
  }
  /** 把变更日志重放到当前内存数据上（每次从云端载入后都要调） */
  function applyPending(pool, type) {
    pool.pending.forEach(function (o) {
      if (o.k === 'pub') {
        var it = o.item;
        it.type = it.type || type;
        var i = idxOf(pool.items, it.id);
        if (i >= 0) pool.items[i] = it; else pool.items.push(it);
      } else if (o.k === 'pubdel') {
        var j = idxOf(pool.items, o.id);
        if (j >= 0) pool.items.splice(j, 1);
      } else if (o.k === 'priv') {
        pool.privBlobs[o.id] = o.blob;
      } else if (o.k === 'privdel') {
        delete pool.privBlobs[o.id];
        var m = idxOf(pool.items, o.id);
        if (m >= 0) pool.items.splice(m, 1);
      }
    });
  }
  function dirtyTypes() {
    return Object.keys(pools).filter(function (t) {
      return pools[t] && pools[t].loaded && pools[t].pending.length > 0;
    });
  }

  /* =========================================================
   * 数据载入：云端优先 → 静态快照兜底
   * ========================================================= */
  function fetchConfig() {
    fetch('data/config.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) {
        conf = { config: j.config || {}, types: (j.types && j.types.length) ? j.types : DEFAULT_TYPES };
      })
      .catch(function (e) {
        notify('加载 config.json 失败：' + e.message + '（使用内置配置）', 'err');
      })
      .then(function () { initApp(); });
  }

  function applyRemote(type, doc, source) {
    var pool = pools[type] || (pools[type] = newPool());
    pool.items = (doc.items || []).slice();
    pool.privBlobs = {};
    (doc.priv || []).forEach(function (p) { if (p && p.id && p.blob) pool.privBlobs[p.id] = p.blob; });
    pool.rev = Number(doc.rev) || 0;
    pool.loaded = true;
    pool.source = source;
    applyPending(pool, type);
  }

  /** 从云端载入（保留未提交的变更日志） */
  function loadFromCloud(type) {
    return MisakaAuth.request('/media/list', { query: { type: type } }).then(function (j) {
      if (!j || !j.ok) throw new Error((j && j.msg) || '云端返回异常');
      applyRemote(type, j, 'cloud');
      return { source: 'cloud', exists: !!j.exists };
    });
  }
  /** 从静态快照载入（云端不可达时兜底） */
  function loadFromStatic(type) {
    return fetch('data/' + type + '.json', { cache: 'no-store' })
      .then(function (r) { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
      .then(function (j) {
        if (!j || !Array.isArray(j.items)) throw new Error('数据格式不正确');
        applyRemote(type, j, 'static');
        return { source: 'static' };
      });
  }

  function loadTypeData(type) {
    var pool = pools[type];
    if (!pool) { pools[type] = newPool(); pool = pools[type]; }
    if (pool.loaded) { renderAll(); return; }
    syncToolbar();
    return loadFromCloud(type).catch(function (e) {
      notify('云端不可达（' + e.message + '），已回退本地快照 data/' + type + '.json', 'err');
      return loadFromStatic(type).catch(function (e2) {
        notify('本地快照也读不到：' + e2.message + '（空库）', 'err');
        applyRemote(type, { items: [] }, 'empty');
        return { source: 'empty' };
      });
    }).then(function () {
      return decryptPoolPrivate(type).then(function (failed) {
        if (failed) notify('有 ' + failed + ' 条私密条目解密失败（密文损坏或密钥不符）', 'err');
      });
    }).then(function () {
      renderAll();
    });
  }

  /** 重载某类型（丢弃内存态，保留 pending） */
  function reloadType(type) {
    var pool = pools[type] || (pools[type] = newPool());
    pool.loaded = false;
    return loadFromCloud(type).then(function () {
      return decryptPoolPrivate(type);
    });
  }

  /* =========================================================
   * 过滤 / 排序 / 分批
   * ========================================================= */
  function viewableItems() {
    // 回收站之外的一切视图都排除已删除条目；未解锁时排除私密条目
    return curItems().filter(function (x) {
      if (x.deleted) return false;
      if (x.private && !isUnlocked()) return false;
      return true;
    });
  }
  function deletedItems() {
    return curItems().filter(function (x) { return !!x.deleted; });
  }
  function visibleItems() {
    var base = (state.status === 'deleted') ? deletedItems() : viewableItems();
    var kw = state.keyword.trim().toLowerCase();
    var arr = base.filter(function (it) {
      if (state.status !== 'all' && state.status !== 'deleted' && it.status !== state.status) return false;
      if (kw) {
        var t = typeByKey(it.type);
        var hay = [it.title, it.comment || '', it.summary || '', (it.tags || []).join(' '),
                   it.creator || '', it.region || '', it.year || '', t.name].join(' ').toLowerCase();
        if (hay.indexOf(kw) === -1) return false;
      }
      return true;
    });
    arr.sort(function (a, b) {
      if (state.sort === 'ratingDesc') return (Number(b.rating) || 0) - (Number(a.rating) || 0);
      if (state.sort === 'yearDesc') return String(b.year || '').localeCompare(String(a.year || ''));
      var c = String(b.added || '').localeCompare(String(a.added || ''));
      if (c !== 0) return c;
      return String(a.title || '').localeCompare(String(b.title || ''), 'zh');
    });
    return arr;
  }

  /* =========================================================
   * 渲染
   * ========================================================= */
  function coverHtml(it) {
    var t = typeByKey(it.type);
    var badge = '<span class="badge-status s-' + esc(it.status) + '">' + esc(statusWord(it)) + '</span>'
      + (it.private ? '<span class="badge-private" title="仅自己可见">🔒</span>' : '')
      + (it.deleted ? '<span class="badge-private" title="已删除（回收站）">🗑️</span>' : '');
    if (it.cover) {
      return '<div class="card-cover" data-emoji="' + esc(t.emoji) + '">' + badge
        + '<img src="' + esc(it.cover) + '" alt="" loading="lazy" onerror="this.remove()"></div>';
    }
    return '<div class="card-cover">' + badge + '<span class="cover-emoji">' + esc(t.emoji) + '</span></div>';
  }
  function cardHtml(it) {
    var stars = '';
    if (it.rating !== undefined && it.rating !== null && it.rating !== '') {
      stars = '<div class="card-stars">' + starBoxesHtml(it.rating)
        + '<span class="val">' + Number(it.rating).toFixed(1).replace('.0', '') + '</span></div>';
    }
    var comment = it.comment ? '<div class="card-comment">' + md(it.comment) + '</div>' : '';
    var tags = (it.tags || []).map(function (x) { return '<span class="tag">' + esc(x) + '</span>'; }).join('');
    /* 只在管理态出现：告诉人这条 AI 已经找过、剩下的得手工补。绝不写进数据，公开渲染看不到。 */
    if (state.admin && aiExhausted(it) && stillEmptyOf(it, AUDIT_FIELDS).length) {
      tags += '<span class="tag" title="AI 已查找但未能补全，需人工补充">🤖 AI未找到</span>';
    }
    var year = it.year ? '<span class="year">' + esc(it.year) + '</span>' : '';
    var metaBits = [];
    if (it.creator) metaBits.push('👤 ' + esc(it.creator));
    if (it.region) metaBits.push('🌏 ' + esc(it.region));
    var meta = metaBits.length ? '<div class="card-meta">' + metaBits.join(' · ') + '</div>' : '';
    var pick = '';
    if (state.admin && !it.deleted) {
      pick = '<label class="card-pick tool-btn" title="勾选以批量操作">'
        + '<input type="checkbox" class="card-check" data-id="' + esc(it.id) + '"'
        + (state.selected[it.id] ? ' checked' : '') + '></label>';
    }
    var actions = '';
    if (state.admin) {
      actions = '<div class="card-actions">'
        + pick
        + (it.deleted
          ? '<button class="tool-btn act-restore" data-id="' + esc(it.id) + '">♻️ 恢复</button>'
          : '<button class="tool-btn act-edit" data-id="' + esc(it.id) + '">✏️ 编辑</button>'
            + '<button class="tool-btn act-del" data-id="' + esc(it.id) + '">🗑️</button>')
        + '</div>';
    }
    return '<div class="card' + (it.deleted ? ' is-deleted' : '') + (state.selected[it.id] ? ' is-picked' : '')
      + '" data-id="' + esc(it.id) + '">'
      + coverHtml(it)
      + '<div class="card-body">'
      + '<div class="card-title">' + esc(it.title) + year + '</div>'
      + meta + stars + comment + (tags ? '<div class="card-tags">' + tags + '</div>' : '')
      + '</div>' + actions + '</div>';
  }
  function renderHeader() {
    if (conf.config.title) {
      $('brandTitle').textContent = conf.config.title;
      document.title = String(conf.config.title).replace(/^[^\w\u4e00-\u9fa5]*/, '');
    }
    if (conf.config.quote != null) $('brandQuote').textContent = conf.config.quote;
  }
  function renderTypeTabs() {
    var html = '';
    conf.types.forEach(function (t) {
      var n = pools[t.key] && pools[t.key].pending ? pools[t.key].pending.length : 0;
      html += '<button class="type-tab' + (t.key === state.type ? ' active' : '')
        + '" data-type="' + esc(t.key) + '">'
        + esc(t.emoji) + ' ' + esc(t.name) + (n ? ' <i class="tab-dot" title="有未提交改动"></i>' : '')
        + '</button>';
    });
    html += '<button class="type-tab stats-tab' + (state.stats ? ' active' : '')
      + '" data-type="' + STATS_KEY + '">📊 统计</button>';
    $('typeTabs').innerHTML = html;
  }
  function renderStatusTabs() {
    var host = $('statusTabs');
    var t = curType();
    var defs = [
      { k: 'all', label: '全部' },
      { k: 'wanted', label: '💡 ' + (t.want || '想看') },
      { k: 'doing', label: '▶️ ' + (t.doing || '在看') },
      { k: 'done', label: '✅ ' + (t.done || '看过') }
    ];
    if (state.admin) {
      var dn = deletedItems().length;
      defs.push({ k: 'deleted', label: '🗑️ 回收站' + (dn ? ' ' + dn : '') });
    }
    host.innerHTML = defs.map(function (d) {
      return '<button class="tab' + (d.k === state.status ? ' active' : '') + '" data-status="' + d.k + '">'
        + d.label + '</button>';
    }).join('');
  }
  function renderStat() {
    var vis = viewableItems();
    var t = curType();
    var want = vis.filter(function (x) { return x.status === 'wanted'; }).length;
    var doing = vis.filter(function (x) { return x.status === 'doing'; }).length;
    var done = vis.filter(function (x) { return x.status === 'done'; }).length;
    var rated = vis.filter(function (x) { return !isNaN(Number(x.rating)); });
    var avg = rated.length
      ? (rated.reduce(function (s, x) { return s + Number(x.rating); }, 0) / rated.length) : 0;
    var srcTag = { cloud: '', static: ' · <span style="color:#e08a00">本地快照</span>',
                   empty: ' · <span style="color:#d33">数据缺失</span>', '': '' }[curPool().source] || '';
    $('statText').innerHTML = '「' + esc(t.name) + '」共 <b>' + vis.length + '</b> 条'
      + ' · ' + esc(t.want || '想看') + ' <b>' + want + '</b>'
      + ' · ' + esc(t.doing || '在看') + ' <b>' + doing + '</b>'
      + ' · ' + esc(t.done || '看过') + ' <b>' + done + '</b>'
      + (rated.length ? ' · 平均评分 <b>' + avg.toFixed(2) + '</b>（' + rated.length + ' 部已评）' : '')
      + srcTag;
  }
  function renderGrid() {
    var list = visibleItems();
    var shown = list.slice(0, state.limit);
    $('grid').innerHTML = shown.map(cardHtml).join('');
    $('emptyTip').style.display = list.length ? 'none' : 'block';
    $('emptyTip').textContent = (state.status === 'deleted')
      ? '🗑️ 回收站是空的。'
      : '📭 这里还没有记录。切到「管理」模式，点「➕ 添加」开始吧。';
    $('loadMoreWrap').style.display = list.length > state.limit ? 'block' : 'none';
    syncBatchBar();
  }

  /* ---------- 批量操作 ---------- */
  function selectedIds() { return Object.keys(state.selected); }
  function clearSelection() { state.selected = {}; syncBatchBar(); }
  function syncBatchBar() {
    var bar = $('batchBar');
    if (!bar) return;
    var n = state.admin ? selectedIds().length : 0;
    bar.style.display = n ? 'flex' : 'none';
    var cnt = $('batchCount');
    if (cnt) cnt.textContent = '已选 ' + n + ' 条';
  }
  /** 批量改状态：复用 recordItem，私密条目会自动重新加密（wasPrivate 传原值） */
  function batchSetStatus(status) {
    var ids = selectedIds();
    if (!ids.length) { notify('先勾选要修改的条目', 'err'); return; }
    var type = state.type, pool = pools[type];
    var t = typeByKey(type), label = t[status] || status;
    var changed = 0, skipped = 0;
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        var it = findItem(id);
        if (!it || it.deleted) { skipped++; return; }
        if (it.status === status) { skipped++; return; }
        var wasPriv = !!it.private;
        it.status = status;
        return recordItem(pool, type, it, wasPriv).then(function () { changed++; });
      });
    });
    chain.then(function () {
      if (!changed) { notify('没有可修改的条目（已跳过状态相同或已删除的）', 'err'); return; }
      saveDraft(type);
      clearSelection();
      renderAll();
      notify('已将 ' + changed + ' 条改为「' + label + '」' + (skipped ? '（跳过 ' + skipped + ' 条）' : '') + '，记得点「☁️ 提交」', 'ok');
    }).catch(function (e) { notify('批量改状态失败：' + e.message, 'err'); });
  }
  /** 批量设为私密：只处理公开条目；已私密的跳过；取消私密仍需逐条编辑 */
  function batchSetPrivate() {
    if (!isUnlocked()) { notify('请先解锁，才能设为私密', 'err'); return; }
    var ids = selectedIds();
    if (!ids.length) { notify('先勾选要设为私密的条目', 'err'); return; }
    var type = state.type, pool = pools[type];
    var changed = 0, skipped = 0;
    var chain = Promise.resolve();
    ids.forEach(function (id) {
      chain = chain.then(function () {
        var it = findItem(id);
        if (!it || it.deleted) { skipped++; return; }
        if (it.private) { skipped++; return; }   // 已是私密 → 跳过（不做取消）
        it.private = true;
        return recordItem(pool, type, it, false).then(function () { changed++; });
      });
    });
    chain.then(function () {
      if (!changed) { notify('没有可设为私密的条目（已跳过私密或已删除的）', 'err'); return; }
      saveDraft(type);
      clearSelection();
      renderAll();
      notify('已将 ' + changed + ' 条设为私密' + (skipped ? '（跳过 ' + skipped + ' 条）' : '') + '，记得点「☁️ 提交」', 'ok');
    }).catch(function (e) { notify('批量设为私密失败：' + e.message, 'err'); });
  }

  /** 批量 AI 补全：逐条调预填，只填空字段；私密条目在解锁态下自动重新加密。每条即存草稿，可中断续用 */
  var batchAiBusy = false;
  var FILL_FIELDS = ['year', 'creator', 'region', 'summary'];
  function batchAiFill() {
    if (batchAiBusy) { notify('正在补全中，请等这一批跑完', 'err'); return; }
    var ids = selectedIds();
    if (!ids.length) { notify('先勾选要补全的条目', 'err'); return; }
    var type = state.type, pool = pools[type];
    var btn = $('btnBatchAi');
    batchAiBusy = true;
    if (btn) { btn.disabled = true; btn.textContent = '🤖 补全中 0/' + ids.length; }

    var done = 0, changed = 0, skipped = 0, failed = 0;
    var chain = Promise.resolve();
    ids.forEach(function (id, idx) {
      chain = chain.then(function () {
        if (btn) btn.textContent = '🤖 补全中 ' + (idx + 1) + '/' + ids.length;
        var it = findItem(id);
        if (!it || it.deleted) { skipped++; return; }
        var empty = FILL_FIELDS.filter(function (k) { return !String(it[k] || '').trim(); });
        if (!it.link || !String(it.link).trim()) empty.push('link');
        if (!Array.isArray(it.tags) || !it.tags.length) empty.push('tags');
        if (!empty.length) { skipped++; return; }   // 资料已全，不打扰 AI
        return callAiPrefill(it.title, type, empty).then(function (j) {
          var n = 0;
          function fill(k, v) {
            if (empty.indexOf(k) < 0 || !v) return;
            if (k === 'tags') {
              if (!Array.isArray(v) || !v.length) return;
              it.tags = v.map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 5);
            } else if (!String(it[k] || '').trim()) {
              it[k] = String(v).trim();
            } else return;
            n++;
          }
          fill('year', j.year); fill('creator', j.creator); fill('region', j.region);
          fill('summary', j.summary); fill('link', j.link); fill('tags', j.tags);
          /* 同全库体检：问过之后还缺的字段就是 AI 给不出，标 nomatch 免得勾选补全时反复重问 */
          if (stillEmptyOf(it, empty).length) markAiExhausted(it);
          var wasPriv = !!it.private;
          return recordItem(pool, type, it, wasPriv).then(function () {
            if (n) changed++; else skipped++;   // AI 没给新东西，但标记已落库
            saveDraft(type); renderGrid();   // 每条即存草稿，中断不丢
          });
        }).catch(function () { failed++; });   // 单条失败不影响后续
      });
    });
    chain.then(function () {
      clearSelection(); renderAll();
      var msg = '批量补全完成：填入 ' + changed + ' 条';
      if (skipped) msg += '、跳过 ' + skipped + ' 条';
      if (failed) msg += '、失败 ' + failed + ' 条';
      msg += '。只填空字段、封面未动，记得点「☁️ 提交」';
      notify(msg, changed ? 'ok' : 'err');
    }).catch(function (e) {
      notify('批量补全异常：' + e.message, 'err');
    }).then(function () {
      batchAiBusy = false;
      if (btn) btn.textContent = '🤖 补全资料';
      if (btn) btn.disabled = false;
    });
  }

  /* =========================================================
   * 全库体检补全（不依赖勾选）
   * 扫描四类库：基础字段任一为空即待补；每批最多 100 条；
   * 补完闸门关闭，必须点☁️提交，提交成功后自动开下一批。
   * 私密条目需先解锁（解密后本就在 pool.items 里）。
   * ========================================================= */
  var AUDIT_BATCH = 100;
  var AUDIT_FIELDS = ['year', 'creator', 'region', 'summary', 'link'];
  var FIELD_CN = { year: '年份', creator: '主创', region: '地区', summary: '简介', link: '链接', tags: '标签' };
  /* AI 体检状态标记：it.ai = { s:'nomatch', t:<毫秒>, v:<版本> }
     · nomatch 表示「AI 找过了，这些字段它确实给不出」→ 永不再体检
     · 请求失败（超时/限流/解析失败）绝不写标记，下次自然重试，避免把偶发故障当成永久无解
     · 换了模型或改了 prompt 想重跑全库：把 AI_MARK_VER +1，旧标记自动失效 */
  var AI_MARK_VER = 1;
  function aiExhausted(it) {
    return !!(it && it.ai && it.ai.s === 'nomatch' && Number(it.ai.v) === AI_MARK_VER);
  }
  function markAiExhausted(it) { it.ai = { s: 'nomatch', t: Date.now(), v: AI_MARK_VER }; }
  /** 这批字段里还剩哪些是空的（tags 单独判数组） */
  function stillEmptyOf(it, keys) {
    return keys.filter(function (k) {
      if (k === 'tags') return !Array.isArray(it.tags) || !it.tags.length;
      return !String(it[k] || '').trim();
    });
  }
  var auditState = { phase: 'idle', queue: [], cursor: 0, batchNo: 0, batchSize: 0, batchDone: 0, filled: 0, total: 0 };
  var auditNextAt = 0;   // 节流：每 6 秒放行一次请求（10 次/分钟，后端限 12 次/分钟）

  function auditIncomplete(it) {
    if (!it || it.deleted) return false;
    if (aiExhausted(it)) return false;   // AI 已找过且明确补不出来，不再重跑
    for (var i = 0; i < AUDIT_FIELDS.length; i++) {
      if (!String(it[AUDIT_FIELDS[i]] || '').trim()) return true;
    }
    if (!Array.isArray(it.tags) || !it.tags.length) return true;
    return false;
  }
  function updateAuditBtn() {
    var btn = $('btnAudit');
    if (!btn) return;
    var s = auditState;
    btn.disabled = false;
    if (s.phase === 'idle' || s.phase === 'done') btn.textContent = '🔍 全库体检补全';
    else if (s.phase === 'scanning') { btn.textContent = '🔍 体检中…'; btn.disabled = true; }
    else if (s.phase === 'filling') {
      btn.textContent = '🤖 第' + s.batchNo + '批 ' + s.batchDone + '/' + s.batchSize;
      btn.disabled = true;
    } else if (s.phase === 'awaitSubmit') { btn.textContent = '⏸ 待提交后继续'; btn.disabled = true; }
  }
  /** 节流并发：所有任务同时建好，按 6 秒间隔放行请求，避免撞后端 12 次/分钟限流 */
  function pacedPrefill(title, type, need) {
    var now = Date.now();
    var at = Math.max(now, auditNextAt);
    auditNextAt = at + 6000;
    return new Promise(function (resolve, reject) {
      setTimeout(function () { callAiPrefill(title, type, need).then(resolve, reject); }, at - now);
    });
  }
  function startAudit() {
    var ph = auditState.phase;
    if (ph !== 'idle' && ph !== 'done') { notify('体检补全正在进行（' + ph + '），请稍候', 'err'); return; }
    if (!state.admin) { notify('请先进入管理模式', 'err'); return; }
    if (!isUnlocked()) { notify('请先解锁：私密条目需要解密后才能补全', 'err'); return; }
    auditState = { phase: 'scanning', queue: [], cursor: 0, batchNo: 0, batchSize: 0, batchDone: 0, filled: 0, total: 0 };
    auditNextAt = 0;
    updateAuditBtn();
    var missing = conf.types.filter(function (t) { return !(pools[t.key] && pools[t.key].loaded); });
    var p = missing.length
      ? Promise.all(missing.map(function (t) { return loadTypeData(t.key) || Promise.resolve(); }))
      : Promise.resolve();
    p.then(function () {
      var q = [];
      conf.types.forEach(function (t) {
        var pool = pools[t.key];
        if (!pool || !pool.loaded) return;
        pool.items.forEach(function (it) {
          if (auditIncomplete(it)) q.push({ type: t.key, id: it.id, title: it.title });
        });
      });
      auditState.queue = q;
      auditState.total = q.length;
      if (!q.length) {
        auditState.phase = 'done'; updateAuditBtn();
        notify('✅ 全库体检完成：基础资料齐全，没有需要补全的条目', 'ok');
        return;
      }
      notify('体检发现 ' + q.length + ' 条资料不全（约 ' + Math.ceil(q.length / AUDIT_BATCH) + ' 批），开始第 1 批', 'ok');
      fillAuditBatch();
    }).catch(function (e) {
      auditState.phase = 'idle'; updateAuditBtn();
      notify('全库体检失败：' + e.message, 'err');
    });
  }
  function fillAuditBatch() {
    var s = auditState;
    if (s.phase !== 'scanning' && s.phase !== 'filling' && s.phase !== 'awaitSubmit') return;
    s.phase = 'filling';
    var sb = $('btnSubmit');
    if (sb) sb.setAttribute('disabled', 'disabled');   // 补全程明确置灰，避免半途点提交撞 pending 竞态
    var batch = s.queue.slice(s.cursor, s.cursor + AUDIT_BATCH);
    s.cursor += batch.length;
    s.batchNo++;
    var changed = 0, skipped = 0, failed = 0, marked = 0;
    var failReasons = [];   // 诊断：记录每条为什么没补进去
    function noteFail(title, why) { if (failReasons.length < 6) failReasons.push(title + '(' + why + ')'); }
    var tasks = [];
    batch.forEach(function (entry) {
      var pool = pools[entry.type];
      var it = null;
      if (pool) {
        for (var i = 0; i < pool.items.length; i++) {
          if (pool.items[i] && pool.items[i].id === entry.id) { it = pool.items[i]; break; }
        }
      }
      var empty = AUDIT_FIELDS.filter(function (k) { return !String(it && it[k] || '').trim(); });
      if (!it || it.deleted) { skipped++; return; }
      if (!Array.isArray(it.tags) || !it.tags.length) empty.push('tags');
      if (!empty.length) { skipped++; return; }
      tasks.push(pacedPrefill(it.title, entry.type, empty).then(function (j) {
        var n = 0;
        function fill(k, v) {
          if (empty.indexOf(k) < 0 || !v) return;
          if (k === 'tags') {
            if (!Array.isArray(v) || !v.length) return;
            it.tags = v.map(function (x) { return String(x).trim(); }).filter(Boolean).slice(0, 5);
          } else if (!String(it[k] || '').trim()) it[k] = String(v).trim();
          else return;
          n++;
        }
        fill('year', j.year); fill('creator', j.creator); fill('region', j.region);
        fill('summary', j.summary); fill('link', j.link); fill('tags', j.tags);
        /* AI 已经就着「缺这几个字段」问过了：填完还剩下空的，就是它确实给不出 → 标 nomatch 落库，
           否则下一轮体检又把这批挑出来重跑，等于无限烧钱。标记本身也要 recordItem 才算真的写进去。 */
        if (stillEmptyOf(it, empty).length) { markAiExhausted(it); marked++; }
        var wasPriv = !!it.private;
        return recordItem(pool, entry.type, it, wasPriv).then(function () {
          if (n) { changed++; s.filled++; }
          else noteFail(it.title, 'AI无新资料/' + j.source + ':' + empty.join(','));
          saveDraft(entry.type); s.batchDone++; updateAuditBtn();
        }).catch(function (err) {
          if (n) failed++;
          noteFail(it.title, '写入失败:' + (err && err.message || '?'));
          s.batchDone++; updateAuditBtn();
        });
      }).catch(function (err) {
        /* 请求失败（超时/限流/解析失败）不写标记 —— 这是偶发故障不是「查无此数据」，下次还要重试 */
        failed++; noteFail(entry.title, '请求失败:' + (err && err.message || '?'));
        s.batchDone++; updateAuditBtn();
      }));
    });
    s.batchSize = tasks.length;
    s.batchDone = 0;
    updateAuditBtn();
    if (!tasks.length) {
      s.phase = 'done'; updateAuditBtn();
      notify('本批无可补全条目（' + skipped + ' 条已跳过），体检结束', 'ok');
      return;
    }
    Promise.all(tasks).then(function () {
      renderAll();
      var left = s.total - s.cursor;
      var msg = '第 ' + s.batchNo + ' 批完成：补入 ' + changed + ' 条';
      if (skipped) msg += '、跳过 ' + skipped;
      if (failed) msg += '、失败 ' + failed;
      if (marked && !changed) msg += '、标记 ' + marked + ' 条为「AI未找到」';
      /* 判据必须看真实 pending（dirtyTypes），不能用 marked 计数：
         marked 只是"打算标"，recordItem 失败时它照样加了，此时提交按钮是灰的，
         若据此进 awaitSubmit 就会卡在"请提交"再也走不了 —— 那正是老注释里说的死局。 */
      if (!changed && !dirtyTypes().length) {
        // 没有任何真实改动 = 没有 pending = 提交按钮仍是灰的。
        // 绝不能进 awaitSubmit 让用户卡在"请提交"，否则就是死局。
        s.phase = 'idle'; updateAuditBtn(); syncToolbar();
        var detail = failReasons.length ? '｜明细：' + failReasons.join('；') : '';
        if (failed) notify(msg + '。本批未产生改动，提交按钮不会亮；请稍后点「全库体检补全」重试' + detail, 'err', 20000);
        else notify(msg + '。本批 AI 没给出可填的新资料' + detail, 'err', 20000);
        return;
      }
      // 有改动：强制同步按钮态，保证☁️提交可点（双保险，不依赖调用时序）
      syncToolbar();
      var submitBtn = $('btnSubmit');
      if (submitBtn && dirtyTypes().length) submitBtn.removeAttribute('disabled');
      if (left > 0) {
        s.phase = 'awaitSubmit'; updateAuditBtn();
        msg += '。还剩 ' + left + ' 条（约 ' + Math.ceil(left / AUDIT_BATCH) + ' 批），请先点☁️提交，之后自动继续';
        if (submitBtn) submitBtn.classList.add('on');   // 高亮提示去点提交
      } else {
        s.phase = 'done'; updateAuditBtn();
        msg += '。全部完成，记得点☁️提交';
      }
      notify(msg, 'ok');
    }).catch(function (e) {
      s.phase = 'awaitSubmit'; updateAuditBtn();
      notify('本批补全异常：' + e.message + '，请提交后重试', 'err');
    });
  }
  /** 由 doSubmit 成功回调调用：闸门放行，自动开下一批 */
  function onAuditSubmitDone() {
    var s = auditState;
    if (s.phase !== 'awaitSubmit') return;
    var left = s.total - s.cursor;
    if (!left) {
      s.phase = 'done'; updateAuditBtn();
      notify('✅ 全库补全已全部完成，共补入 ' + s.filled + ' 条', 'ok');
      return;
    }
    notify('已提交，自动开始第 ' + (s.batchNo + 1) + ' 批（剩 ' + left + ' 条）…', 'ok');
    fillAuditBatch();
  }

  function renderAll() {
    renderHeader();
    renderTypeTabs();
    renderStatusTabs();
    renderStat();
    renderGrid();
    syncAdminUI();
    syncToolbar();
  }
  function switchType(type) {
    if (type === STATS_KEY) { showStats(); return; }
    if (state.stats) hideStats();
    if (!conf.types.some(function (t) { return t.key === type; })) return;
    if (type === state.type && curPool().loaded) return;
    state.type = type;
    state.status = 'all';
    state.limit = 80;
    clearSelection();
    try { localStorage.setItem(LS_TYPE, type); } catch (e) { /* ignore */ }
    loadTypeData(type);
  }

  /** 工具栏按钮态：提交按钮显示待提交数量 */
  function syncToolbar() {
    var btn = $('btnSubmit');
    if (!btn) return;
    var dirty = dirtyTypes();
    var n = 0;
    dirty.forEach(function (t) { n += pools[t].pending.length; });
    btn.querySelector('.btn-text').textContent = n ? ('提交 ' + n + ' 处') : '提交';
    btn.classList.toggle('on', n > 0);
    if (n) btn.removeAttribute('disabled'); else btn.setAttribute('disabled', 'disabled');
  }
  function syncAdminUI() {
    document.body.classList.toggle('admin', state.admin);
    var btn = $('btnAdmin');
    btn.classList.toggle('on', state.admin);
    btn.querySelector('.btn-text').textContent = state.admin ? '退出管理' : '管理';
    btn.title = state.admin
      ? (isUnlocked() ? '管理模式（已解锁，含 🔒 仅自己可见条目）' : '管理模式（未解锁私密条目）')
      : '管理模式（需主人口令）';
    var lb = $('btnLock');
    if (lb) lb.style.display = (state.admin && isUnlocked()) ? '' : 'none';
  }
  function enterAdmin() {
    state.admin = true;
    clearSelection();
    try { localStorage.setItem(LS_ADMIN, '1'); } catch (e) { /* ignore */ }
    syncAdminUI(); renderStatusTabs(); renderGrid(); syncToolbar();
  }
  function leaveAdmin() {
    state.admin = false;
    clearSelection();
    if (state.status === 'deleted') state.status = 'all';
    try { localStorage.setItem(LS_ADMIN, '0'); } catch (e) { /* ignore */ }
    syncAdminUI(); renderStatusTabs(); renderGrid(); syncToolbar();
  }
  function saveFilterPref() {
    try {
      localStorage.setItem(LS_FILTER, JSON.stringify({
        status: state.status, sort: state.sort, keyword: state.keyword, admin: state.admin
      }));
    } catch (e) { /* ignore */ }
  }
  function loadFilterPref() {
    try {
      var j = JSON.parse(localStorage.getItem(LS_FILTER));
      if (j) {
        if (j.status && j.status !== 'deleted') state.status = j.status;
        if (j.sort) state.sort = j.sort;
        if (typeof j.keyword === 'string') state.keyword = j.keyword;
        state.admin = !!j.admin && hasToken();
      }
    } catch (e) { /* ignore */ }
    try {
      var t = localStorage.getItem(LS_TYPE);
      if (t && conf.types.some(function (x) { return x.key === t; })) state.type = t;
    } catch (e) { /* ignore */ }
  }

  /* =========================================================
   * 半星组件
   * ========================================================= */
  function starBoxesHtml(value) {
    var v = Number(value);
    if (isNaN(v) || v < 0) v = 0;
    if (v > 5) v = 5;
    var html = '';
    for (var i = 1; i <= 5; i++) {
      var w = 0;
      if (v >= i) w = 100; else if (v >= i - 0.5) w = 50;
      html += '<span class="star-box"><i class="fill" style="width:' + w + '%"></i></span>';
    }
    return html;
  }
  function paintStars(host, value) {
    var v = Number(value);
    if (isNaN(v) || v < 0) v = 0;
    if (v > 5) v = 5;
    var boxes = host.querySelectorAll('.star-box');
    for (var i = 0; i < boxes.length; i++) {
      var w = 0, n = i + 1;
      if (v >= n) w = 100; else if (v >= n - 0.5) w = 50;
      boxes[i].querySelector('.fill').style.width = w + '%';
    }
  }
  function bindStars(host) {
    var preview = null;
    function byEvent(e) {
      var bx = e.target.closest('.star-box');
      if (!bx) return null;
      var boxIdx = Array.prototype.indexOf.call(host.children, bx);
      var rect = bx.getBoundingClientRect();
      var leftHalf = (e.clientX - rect.left) < rect.width / 2;
      return leftHalf ? (boxIdx + 1) - 0.5 : (boxIdx + 1);
    }
    host.addEventListener('mousemove', function (e) {
      var v = byEvent(e);
      if (v != null) { paintStars(host, v); preview = v; }
    });
    host.addEventListener('mouseleave', function () {
      if (preview != null) { paintStars(host, formRating); preview = null; }
    });
    host.addEventListener('click', function (e) {
      var v = byEvent(e);
      if (v != null) { formRating = v; paintStars(host, v); updateRatingLabel(host.closest('.modal-card')); preview = null; }
    });
  }

  /* =========================================================
   * 详情弹窗
   * ========================================================= */
  function openDetail(id) {
    var it = null;
    var arr = curItems();
    for (var i = 0; i < arr.length; i++) if (arr[i].id === id) it = arr[i];
    if (!it) return;
    var t = typeByKey(it.type);
    var rating = (it.rating !== undefined && it.rating !== null && it.rating !== '')
      ? '<span style="color:#f5b50a;font-size:15px;letter-spacing:2px">' + starBoxesHtml(it.rating) + '</span>'
        + '<span style="font-size:12px;opacity:.8"> ' + Number(it.rating).toFixed(1).replace('.0', '') + '</span>'
      : '';
    var meta = [];
    meta.push('<span class="chip" style="background:var(--status-' + esc(it.status) + ');color:#fff">' + esc(statusWord(it)) + '</span>');
    if (it.deleted) meta.push('<span class="chip" style="background:#888;color:#fff">🗑️ 已删除</span>');
    if (it.year) meta.push('<span class="chip">📅 ' + esc(it.year) + '</span>');
    if (it.creator) meta.push('<span class="chip">👤 ' + esc(it.creator) + '</span>');
    if (it.region) meta.push('<span class="chip">🌏 ' + esc(it.region) + '</span>');
    (it.tags || []).forEach(function (x) { meta.push('<span class="chip">#' + esc(x) + '</span>'); });
    var when = '';
    if (it.added) {
      if (it.status === 'done') when = '<span class="chip chip-when">⏱ ' + esc(t.done) + '于 ' + esc(it.added) + '</span>';
      else if (it.status === 'doing') when = '<span class="chip chip-when">⏱ ' + esc(t.doing) + '中 · 始于 ' + esc(it.added) + '</span>';
      else when = '<span class="chip chip-when">⏱ 标记于 ' + esc(it.added) + '</span>';
    }
    if (when) meta.push(when);

    var cover = it.cover
      ? '<div class="detail-cover hasimg" style="background-image:url(\'' + esc(it.cover) + '\');background-size:contain;background-repeat:no-repeat;background-position:center"></div>'
      : '<div class="detail-cover">' + esc(t.emoji) + '</div>';

    var mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML = '<div class="modal-card">'
      + '<div class="m-header"><span class="t">' + esc(it.title)
      + (it.private ? ' <span class="lock-badge" title="仅自己可见">🔒</span>' : '')
      + '</span><button class="close" type="button">✕</button></div>'
      + '<div class="m-body">' + cover
      + '<div style="display:flex;gap:8px;align-items:center;margin-bottom:10px">' + rating + '</div>'
      + (it.summary ? '<div class="detail-summary">' + esc(it.summary) + '</div>' : '')
      + '<div class="detail-meta">' + meta.join('') + '</div>'
      + (state.admin && aiExhausted(it) && stillEmptyOf(it, AUDIT_FIELDS).length
        ? '<div style="opacity:.65;font-size:13px;margin-top:6px">🤖 AI 已查找过，未能补全：'
          + esc(stillEmptyOf(it, AUDIT_FIELDS).map(function (k) { return FIELD_CN[k] || k; }).join('、'))
          + '（需人工补充）</div>'
        : '')
      + '<div class="md-body">' + md(it.comment) + '</div>'
      + (it.link ? '<div style="margin-top:14px;text-align:center"><a class="btn primary" href="' + esc(it.link) + '" target="_blank" rel="noopener">🔗 前往链接</a></div>' : '')
      + '</div>'
      + '<div class="m-footer">'
      + (state.admin ? '<button class="btn act-edit-detail" type="button">✏️ 编辑</button>' : '')
      + '<button class="btn primary act-close" type="button">关闭</button>'
      + '</div></div>';
    document.body.appendChild(mask);
    mask.addEventListener('click', function (e) {
      if (e.target === mask || e.target.closest('.act-close') || e.target.closest('.close')) { mask.remove(); }
      else if (e.target.closest('.act-edit-detail')) { var iid = it.id; mask.remove(); openForm(iid); }
    });
  }

  /* =========================================================
   * 添加 / 编辑表单
   * ========================================================= */
  var formRating = '';
  function callAiPrefill(title, type, need) {
    // need = 当前缺的字段；后端据此判断库内同名条目是真资料还是"半壳"，避免残缺库记录堵住 AI
    var body = { title: title, type: type };
    if (Array.isArray(need) && need.length) body.need = need;
    var init = {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    };
    var tk = window.MisakaAuth ? MisakaAuth.token() : '';
    if (tk) init.headers.Authorization = 'Bearer ' + tk;
    var ctrl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    var timer = null;
    if (ctrl) { init.signal = ctrl.signal; timer = setTimeout(function () { ctrl.abort(); }, 90000); }
    return fetch(apiUrl() + '/media/aiprefill', init)
      .then(function (r) {
        return r.text().then(function (txt) {
          var j = null;
          try { j = JSON.parse(txt); } catch (e) { throw new Error('响应不是 JSON（HTTP ' + r.status + '）'); }
          if (!r.ok || !j.ok) throw new Error(j.msg || ('HTTP ' + r.status));
          return j;
        });
      })
      .catch(function (e) {
        throw new Error(e && e.name === 'AbortError' ? 'AI 预填超时，请重试' : (e && e.message ? e.message : '网络错误'));
      })
      .then(function (j) {
        if (timer) clearTimeout(timer);
        return j;
      }, function (e) {
        if (timer) clearTimeout(timer);
        throw e;
      });
  }
  function openForm(id) {
    var it = null;
    var arr = curItems();
    if (id) { for (var i = 0; i < arr.length; i++) if (arr[i].id === id) it = arr[i]; }
    var isEdit = !!it;
    formRating = (it && !isNaN(Number(it.rating)) && it.rating !== '') ? Number(it.rating) : '';
    var t = curType();
    var canPrivate = isUnlocked();

    var mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML =
      '<div class="modal-card form-modal">'
      + '<div class="m-header"><span class="t">' + (isEdit ? '✏️ 编辑' : '➕ 添加「' + esc(t.name) + '」') + '</span>'
      + (isEdit ? '<button class="btn danger act-del2" type="button">删除</button>' : '')
      + '<button class="close" type="button">✕</button></div>'
      + '<div class="m-body">'
      + '<div class="form-row"><label>标题 / 名称 <span class="req">*</span>'
      + '<button type="button" class="mini-btn" id="fAiPrefill" style="float:right">✨ AI 预填</button></label>'
      + '<input type="text" id="fTitle" maxlength="200" placeholder="如：孤独摇滚！"></div>'
      + '<div class="form-row form-2col">'
      + '<div><label>状态</label><select id="fStatus"></select></div>'
      + '<div><label>我初次' + watchVerb(state.type) + '的日期（选填）</label>'
      + '<input type="text" id="fAdded" maxlength="10" placeholder="如：2024-08-03"></div></div>'
      + '<div class="form-row"><label>原作品年份（选填）</label>'
      + '<input type="text" id="fYear" maxlength="20" placeholder="如：2022"></div>'
      + '<div class="form-row"><label>评分（可半星：点星星左半边为 -0.5）</label>'
      + '<div class="rating-picker"><span class="stars pick" id="fStars"></span>'
      + '<span class="rating-val" id="fRatingVal">未评分</span>'
      + '<button type="button" class="mini-btn" id="fClearRating">清除</button></div></div>'
      + '<div class="form-row"><label>主创 / 作者 / 导演</label>'
      + '<input type="text" id="fCreator" maxlength="200" placeholder="如：堺雅人 / 刘慈欣 / 宫崎骏"></div>'
      + '<div class="form-row"><label>地区 / 国别</label>'
      + '<input type="text" id="fRegion" maxlength="50" placeholder="如：日本 / 美国"></div>'
      + '<div class="form-row"><label>标签（逗号分隔）</label>'
      + '<input type="text" id="fTags" maxlength="200" placeholder="如：日常, 音乐"></div>'
      + '<div class="form-row"><label>封面图 URL</label>'
      + '<input type="url" id="fCover" placeholder="https://…（建议图床或留空）"></div>'
      + '<div class="form-row"><label>跳转链接</label>'
      + '<input type="url" id="fLink" placeholder="https://…"></div>'
      + '<div class="form-row"><label>内容简介（客观介绍）</label>'
      + '<textarea id="fSummary" rows="4" placeholder="写两句这作品是什么。与短评不同，简介一般不会频繁改动，主要帮自己回忆"></textarea></div>'
      + '<div class="form-row"><label>短评 / 感想（支持 Markdown）</label>'
      + '<textarea id="fComment" rows="4" placeholder="支持 **加粗**、`代码`、![图片](https://…)、列表…"></textarea></div>'
      + '<div class="form-row form-check"><label class="check-label">'
      + '<input type="checkbox" id="fPrivate"' + (canPrivate ? '' : ' disabled') + '> <span>🔒 仅自己可见</span></label>'
      + '<div class="hint">' + (canPrivate
          ? '勾选后内容会在**你的浏览器里加密**再上传，云端只存密文。未解锁的人看不到这条记录（卡片 / 统计 / 导出均不含明文）。'
          : '需先用主人口令解锁才能使用（当前未解锁）。')
      + '</div></div>'
      + '</div>'
      + '<div class="m-footer">'
      + '<button class="btn act-preview" type="button">👁️ 预览</button>'
      + '<div class="grow"></div>'
      + '<button class="btn act-cancel" type="button">取消</button>'
      + '<button class="btn primary act-save" type="button">💾 保存</button>'
      + '</div></div>';
    document.body.appendChild(mask);

    var statusSel = mask.querySelector('#fStatus');
    statusSel.innerHTML = [
      { v: 'wanted', label: '💡 ' + (t.want || '想看') },
      { v: 'doing', label: '▶️ ' + (t.doing || '在看') },
      { v: 'done', label: '✅ ' + (t.done || '看过') }
    ].map(function (o) { return '<option value="' + o.v + '">' + o.label + '</option>'; }).join('');
    statusSel.value = it ? it.status : 'doing';
    if (!it) mask.querySelector('#fAdded').value = todayStr();

    if (it) {
      mask.querySelector('#fTitle').value = it.title || '';
      mask.querySelector('#fAdded').value = it.added || '';
      mask.querySelector('#fYear').value = it.year || '';
      mask.querySelector('#fCreator').value = it.creator || '';
      mask.querySelector('#fRegion').value = it.region || '';
      mask.querySelector('#fTags').value = (it.tags || []).join(', ');
      mask.querySelector('#fCover').value = it.cover || '';
      mask.querySelector('#fLink').value = it.link || '';
      mask.querySelector('#fSummary').value = it.summary || '';
      mask.querySelector('#fComment').value = it.comment || '';
      var pv = mask.querySelector('#fPrivate');
      if (pv) pv.checked = !!it.private;
    }

    var starHost = mask.querySelector('#fStars');
    starHost.innerHTML = starBoxesHtml(formRating);
    paintStars(starHost, formRating);
    bindStars(starHost);
    updateRatingLabel(mask);
    mask.querySelector('#fClearRating').addEventListener('click', function () {
      formRating = ''; paintStars(starHost, 0); updateRatingLabel(mask);
    });

    mask.querySelector('#fTitle').focus();
    var aiBtn = mask.querySelector('#fAiPrefill');
    aiBtn.addEventListener('click', function () {
      var title = mask.querySelector('#fTitle').value.trim();
      if (!title) { notify('先填标题，AI 才知道查什么', 'err'); mask.querySelector('#fTitle').focus(); return; }
      aiBtn.disabled = true;
      aiBtn.textContent = '预填中…';
      // 只把当前空着的字段作为 need 传给后端，避免库内半壳条目（缺这些字段）堵住 AI
      var formNeed = [];
      [['#fYear', 'year'], ['#fCreator', 'creator'], ['#fRegion', 'region'],
       ['#fTags', 'tags'], ['#fSummary', 'summary'], ['#fLink', 'link']].forEach(function (pair) {
        var el = mask.querySelector(pair[0]);
        if (el && !String(el.value || '').trim()) formNeed.push(pair[1]);
      });
      callAiPrefill(title, state.type, formNeed).then(function (j) {
        var filled = 0;
        function fill(id, v) {
          var el = mask.querySelector(id);
          if (el && !String(el.value || '').trim() && v) { el.value = v; filled++; }
        }
        fill('#fYear', j.year);
        fill('#fCreator', j.creator);
        fill('#fRegion', j.region);
        fill('#fTags', Array.isArray(j.tags) ? j.tags.join(', ') : '');
        fill('#fSummary', j.summary);
        fill('#fLink', j.link);
        if (!filled) {
          // 没填任何字段有两种可能：字段本来就填满了，或返回资料全是空的——别一概说"没找到"
          var gotSomething = [j.year, j.creator, j.region, j.summary].some(function (v) { return v && String(v).trim(); })
            || (Array.isArray(j.tags) && j.tags.length > 0) || !!(j.link && String(j.link).trim());
          notify(gotSomething
            ? '这些字段你都填好了，AI 不覆盖已有内容'
            : '没找到这部作品的资料（库里同名条目也是空的，AI 也没认出来），请换个更准确的全名或手动填写', 'err');
          return;
        }
        notify(j.source === 'library'
          ? '已从媒体库找到同名条目，资料已填入（封面未动）'
          : 'AI 预填完成，请检查后保存（封面未动）', 'ok');
      }).catch(function (e) {
        notify('AI 预填失败：' + e.message, 'err');
      }).then(function () {
        aiBtn.disabled = false;
        aiBtn.textContent = '✨ AI 预填';
      });
    });
    mask.querySelector('.close').addEventListener('click', function () { mask.remove(); });
    mask.querySelector('.act-cancel').addEventListener('click', function () { mask.remove(); });
    // 点遮罩空白关窗：必须「按下时」也落在遮罩本体上才算。
    // 否则在输入框里拖选文字、鼠标滑出卡片后松开，click 的 target 会被算成
    // 鼠标按下与松开两处的最近共同祖先（正是 mask 本身），被误判成「点了空白处」而关窗丢数据。
    var downOnMask = false;
    mask.addEventListener('mousedown', function (e) { downOnMask = (e.target === mask); });
    mask.addEventListener('click', function (e) {
      if (downOnMask && e.target === mask) mask.remove();
      downOnMask = false;
    });

    mask.querySelector('.act-preview').addEventListener('click', function () {
      var old = mask.querySelector('.md-preview-box');
      if (old) old.remove();
      var box = document.createElement('div');
      box.className = 'md-preview-box form-row';
      box.innerHTML = '<label>👁️ 预览</label><div class="md-body" style="border:1px dashed var(--border);border-radius:8px;padding:10px 14px">'
        + md(mask.querySelector('#fComment').value) + '</div>';
      mask.querySelector('.m-body').appendChild(box);
    });

    var delBtn = mask.querySelector('.act-del2');
    if (delBtn) delBtn.addEventListener('click', function () {
      if (!it) return;
      if (!confirm('确定删除《' + it.title + '》？\n（逻辑删除，可在「🗑️ 回收站」里恢复）')) return;
      var type = state.type, pool = pools[type];
      markDeleted(pool, type, it).then(function () {
        saveDraft(type); mask.remove(); renderAll();
        notify('已移入回收站（记得点「☁️ 提交」同步到云端）', 'ok');
      }).catch(function (e) { notify(e.message, 'err'); });
    });

    mask.querySelector('.act-save').addEventListener('click', function () { saveForm(mask, isEdit, it); });
  }
  function updateRatingLabel(mask) {
    var el = mask.querySelector('#fRatingVal');
    if (!el) return;
    el.textContent = (formRating === '' || isNaN(Number(formRating)))
      ? '未评分' : Number(formRating).toFixed(1).replace('.0', '') + ' / 5';
  }
  function saveForm(mask, isEdit, oldItem) {
    var title = mask.querySelector('#fTitle').value.trim();
    if (!title) { notify('标题不能为空', 'err'); mask.querySelector('#fTitle').focus(); return; }
    var isPriv = !!(mask.querySelector('#fPrivate') && mask.querySelector('#fPrivate').checked);
    if (isPriv && !isUnlocked()) { notify('未解锁，不能设为「仅自己可见」', 'err'); return; }
    var rec = {
      id: isEdit ? oldItem.id : uuid(),
      title: title,
      type: state.type,
      status: mask.querySelector('#fStatus').value,
      year: mask.querySelector('#fYear').value.trim(),
      creator: mask.querySelector('#fCreator').value.trim(),
      region: mask.querySelector('#fRegion').value.trim(),
      cover: mask.querySelector('#fCover').value.trim(),
      link: mask.querySelector('#fLink').value.trim(),
      tags: mask.querySelector('#fTags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean),
      summary: mask.querySelector('#fSummary').value.trim(),
      comment: mask.querySelector('#fComment').value.trim(),
      rating: (formRating === '' || isNaN(Number(formRating))) ? '' : Number(formRating),
      private: isPriv,
      added: mask.querySelector('#fAdded').value.trim()
    };
    if (isEdit && oldItem.deleted) { rec.deleted = true; rec.deletedAt = oldItem.deletedAt; }
    /* rec 是重建的干净对象，这里必须把 AI 体检标记带过去 ——
       否则人工编辑一次就把「已找过、补不出来」的记录抹掉，下轮体检又整批重跑。 */
    if (isEdit && oldItem.ai) rec.ai = oldItem.ai;
    var type = state.type, pool = pools[type];
    var wasPrivate = !!(isEdit && oldItem.private);
    var items = pool.items;
    var i = isEdit ? idxOf(items, oldItem.id) : -1;
    if (i >= 0) items[i] = rec; else items.push(rec);
    recordItem(pool, type, rec, wasPrivate).then(function () {
      saveDraft(type);
      mask.remove();
      renderAll();
      notify('已保存《' + title + '》到本地草稿，点「☁️ 提交」同步云端', 'ok');
    }).catch(function (e) { notify(e.message, 'err'); });
  }

  /* =========================================================
   * 提交到云端
   * ========================================================= */
  function batchOps(ops) {
    var out = [], cur = [], bytes = 0;
    ops.forEach(function (o) {
      var n = byteLen(JSON.stringify(o)) + 40;
      if (cur.length && bytes + n > SUBMIT_BATCH_BYTES) { out.push(cur); cur = []; bytes = 0; }
      cur.push(o); bytes += n;
    });
    if (cur.length) out.push(cur);
    return out;
  }
  function postOps(type, rev, ops) {
    return MisakaAuth.request('/media/ops', { method: 'POST', body: { type: type, rev: rev, ops: ops } })
      .then(function (j) {
        if (j && j.ok) return j;
        var e = new Error((j && j.msg) || '提交失败');
        e.code = (j && j.code === 'REV_MISMATCH') ? 'rev' : (/登录态/.test((j && j.msg) || '') ? 'auth' : 'api');
        throw e;
      });
  }
  function submitBatches(type, batches, i, rev, healed) {
    if (i >= batches.length) return Promise.resolve(rev);
    return postOps(type, rev, batches[i]).then(function (r) {
      notify('已提交第 ' + (i + 1) + '/' + batches.length + ' 批（' + batches[i].length + ' 处改动）', 'ok');
      return submitBatches(type, batches, i + 1, r.rev, false);
    }).catch(function (e) {
      if (e.code === 'rev' && !healed) {
        notify('云端已被其他设备更新，正在自动同步后重试…');
        return reloadType(type).then(function () {
          return submitBatches(type, batches, i, pools[type].rev, true);
        });
      }
      throw e;
    });
  }
  function submitType(type) {
    var pool = pools[type];
    if (!pool || !pool.pending.length) return Promise.resolve(0);
    if (pool.source === 'static' || pool.source === 'empty') {
      return Promise.reject(new Error('「' + typeByKey(type).name + '」当前是本地快照模式，云端不可达，无法提交。请等云端恢复后点「🔄 重置」重试'));
    }
    var ops = pool.pending.slice();
    var batches = batchOps(ops);
    return submitBatches(type, batches, 0, pool.rev, false).then(function (rev) {
      pool.rev = rev;
      pool.pending = [];
      clearDraft(type);
      return batches.length;
    });
  }
  function doSubmit() {
    if (auditState.phase === 'filling' || auditState.phase === 'scanning') {
      notify('本批正在补全中，请等本批跑完再提交', 'err'); return;
    }
    var types = dirtyTypes();
    if (!types.length) {
      notify('没有待提交的改动', 'ok');
      if (auditState.phase === 'awaitSubmit') {
        auditState.phase = 'idle'; updateAuditBtn();
        notify('体检任务已暂停（草稿被清空），可重新点「全库体检补全」', 'err');
      }
      return;
    }
    var total = 0;
    types.forEach(function (t) { total += pools[t].pending.length; });
    if (!confirm('将把 ' + types.length + ' 个类型、共 ' + total + ' 处改动提交到云端。\n提交后访客立刻可见，确定？')) return;
    var btn = $('btnSubmit');
    btn.setAttribute('disabled', 'disabled');
    var names = types.map(function (t) { return typeByKey(t).name; });
    var chain = Promise.resolve();
    types.forEach(function (t) {
      chain = chain.then(function () { return submitType(t); });
    });
    chain.then(function () {
      renderAll();
      notify('☁️ 全部提交完成：' + names.join('、'), 'ok');
      onAuditSubmitDone();   // 体检闸门：提交成功后自动开下一批
    }).catch(function (e) {
      if (e.code === 'auth') { MisakaAuth.clearToken(); lockPrivate(); state.admin = false; syncAdminUI(); }
      notify('提交失败：' + e.message, 'err');
      syncToolbar();
      renderAll();
    });
  }

  /* =========================================================
   * 导出 / 导入 / 重置
   * ========================================================= */
  function doExport() {
    var pool = curPool();
    var out = {
      type: state.type,
      rev: pool.rev,
      exportedAt: new Date().toISOString(),
      items: pool.items.filter(function (x) { return !x.private; }),  // 公开条目明文
      priv: Object.keys(pool.privBlobs).map(function (id) {          // 私密条目：只导密文
        return { id: id, blob: pool.privBlobs[id] };
      })
    };
    download('media-' + state.type + '.json', JSON.stringify(out, null, 2));
    notify('已导出「' + curType().name + '」' + out.items.length + ' 条公开'
      + (out.priv.length ? ' + ' + out.priv.length + ' 条私密密文' : '')
      + '。放进 source/media/data/' + state.type + '.json 即成为本地快照。', 'ok');
  }
  function download(name, text) {
    var blob = new Blob([text], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 200);
  }
  function doImport(file) {
    var r = new FileReader();
    r.onload = function () {
      try {
        var j = JSON.parse(r.result);
        var arr = (j && Array.isArray(j.items)) ? j.items : (Array.isArray(j) ? j : null);
        if (!arr) throw new Error('文件需包含 items 数组');
        var type = state.type, pool = pools[type];
        var existing = {};
        pool.items.forEach(function (x) { if (x && x.id) existing[x.id] = true; });
        var added = 0, collided = 0, skipped = 0, privImported = 0;
        arr.forEach(function (raw) {
          var it = JSON.parse(JSON.stringify(raw));
          it.type = type;
          if (it.id && existing[it.id]) {
            var cur = pool.items[idxOf(pool.items, it.id)];
            if (cur && JSON.stringify(stripVolatile(cur)) === JSON.stringify(stripVolatile(it))) { skipped++; return; }
            // id 撞车且内容不同：保留老 id 不动，给新导入的重新分配
            it.id = uuid();
            collided++;
          } else if (!it.id) {
            it.id = uuid();
          }
          existing[it.id] = true;
          it.private = false;   // 导入的条目一律先当公开条目；要私密请导入后在页面上勾选
          pool.items.push(it);
          added++;
        });
        // 附带密文块（导出自本页的快照）：按 id 合并，不覆盖已有
        if (Array.isArray(j.priv)) {
          j.priv.forEach(function (p) {
            if (p && p.id && p.blob && !pool.privBlobs[p.id]) { pool.privBlobs[p.id] = p.blob; privImported++; }
          });
        }
        notify('导入完成：新增 ' + added + ' 条'
          + (collided ? '，其中 ' + collided + ' 条因 id 撞车已重新分配 id' : '')
          + (skipped ? '，跳过 ' + skipped + ' 条完全相同的' : '')
          + (privImported ? '，另接收 ' + privImported + ' 个密文块' : ''), 'ok');
        notify('导入的条目仍在本地草稿里，点「☁️ 提交」才同步到云端', 'ok');
      } catch (e) {
        notify('导入失败：' + e.message, 'err');
      }
    };
    r.readAsText(file);
  }
  function stripVolatile(it) {
    var o = {};
    Object.keys(it).forEach(function (k) { if (k !== 'deleted' && k !== 'deletedAt') o[k] = it[k]; });
    return o;
  }
  function doReset() {
    var type = state.type;
    var pool = pools[type];
    var n = pool ? pool.pending.length : 0;
    if (!confirm('重置将丢弃「' + curType().name + '」在本机未提交的 ' + n + ' 处改动，'
      + '并从云端重新拉取。确定？')) return;
    clearDraft(type);
    pools[type] = newPool();
    notify('已重置，正在从云端重新拉取…');
    loadTypeData(type).then(function () {
      notify('已从云端重新载入「' + curType().name + '」', 'ok');
    });
  }

  /* =========================================================
   * 主人口令弹窗
   * ========================================================= */
  function showPinDialog() {
    var mask = document.createElement('div');
    mask.className = 'modal-mask';
    mask.innerHTML =
      '<div class="modal-card form-modal pin-modal">'
      + '<div class="m-header"><span class="t">🔐 主人口令</span><button class="close" type="button">✕</button></div>'
      + '<div class="m-body">'
      + '<div class="form-row"><label>请输入口令</label>'
      + '<input type="password" id="pinInput" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="••••••••">'
      + '<div class="hint">口令由云端校验（连续错 5 次锁 10 分钟）。验证通过后会同时解锁 🔒 私密条目；'
      + '登录态长期保留，解密钥匙只在本标签页内有效，关掉标签页需重新输入。</div></div>'
      + '</div>'
      + '<div class="m-footer"><div class="grow"></div>'
      + '<button class="btn act-cancel" type="button">取消</button>'
      + '<button class="btn primary act-pin-ok" type="button">确认</button>'
      + '</div></div>';
    document.body.appendChild(mask);

    var input = mask.querySelector('#pinInput');
    var okBtn = mask.querySelector('.act-pin-ok');
    var busy = false;
    function submit() {
      if (busy) return;
      var v = input.value;
      if (!v) { notify('请输入口令', 'err'); return; }
      busy = true;
      okBtn.textContent = '验证中…';
      unlockWith(v).then(function () {
        mask.remove();
        enterAdmin();
        return Promise.all(Object.keys(pools).map(function (t) {
          if (!pools[t].loaded) return Promise.resolve(0);
          return decryptPoolPrivate(t);
        }));
      }).then(function () {
        renderAll();
        notify('口令正确，已解锁 🔓', 'ok');
      }).catch(function (e) {
        busy = false;
        okBtn.textContent = '确认';
        notify(e.message || '口令不正确', 'err');
        input.value = '';
        input.focus();
      });
    }
    input.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    okBtn.addEventListener('click', submit);
    mask.querySelector('.act-cancel').addEventListener('click', function () { mask.remove(); });
    mask.querySelector('.close').addEventListener('click', function () { mask.remove(); });
    mask.addEventListener('click', function (e) { if (e.target === mask) mask.remove(); });
    input.focus();
  }

  /* =========================================================
   * 📊 统计 Tab：全库聚合分析（纯前端，复用已加载的类型池）
   * ========================================================= */
  var STATS_KEY = '__stats__';
  var statsCharts = [];

  function stTheme() {
    function v(n, fb) {
      try { var s = getComputedStyle(document.documentElement).getPropertyValue(n).trim(); return s || fb; }
      catch (e) { return fb; }
    }
    return {
      txt: v('--text', '#2c3e50'), sub: v('--text-sub', '#7f8c9b'),
      brd: v('--border', '#e6e8ec'), card: v('--card-bg', '#ffffff'),
      tag: v('--tag-bg', '#eef1f6'),
      pal: ['#3a7afe', '#6a5cf5', '#0fb9b1', '#f5b50a', '#27ae60', '#e74c3c', '#9b59b6', '#f39c12', '#16a085', '#5b8def']
    };
  }
  function stChart(id, opt) {
    var el = document.getElementById(id);
    if (!el || !window.echarts) return;
    var c = window.echarts.init(el);
    c.setOption(opt);
    statsCharts.push(c);
  }
  function stAxColor(th) {
    return { axisLine: { lineStyle: { color: th.brd } }, axisLabel: { color: th.sub, fontSize: 11 },
      splitLine: { lineStyle: { color: th.tag } } };
  }
  function stGrid(top) { return { left: 8, right: 20, top: top || 32, bottom: 8, containLabel: true }; }
  function stTitle(t, th) { return { text: t, left: 8, top: 2, textStyle: { color: th.txt, fontSize: 13, fontWeight: 600 } }; }
  function stTip(th) {
    return { backgroundColor: th.card, borderColor: th.brd, textStyle: { color: th.txt, fontSize: 12 } };
  }
  function statsItems() {
    var out = [];
    conf.types.forEach(function (t) {
      var pool = pools[t.key];
      if (!pool) return;
      pool.items.forEach(function (x) {
        if (!x || x.deleted) return;
        var it = {}; Object.keys(x).forEach(function (k) { it[k] = x[k]; });
        it._type = t.key;
        out.push(it);
      });
    });
    return out;
  }
  function stKpi(n, l) {
    return '<div class="kpi-b"><div class="n">' + esc(n) + '</div><div class="l">' + esc(l) + '</div></div>';
  }
  function stChartBox(id, tall) { return '<div class="chart-box"><div id="' + id + '" class="chart' + (tall ? ' tall' : '') + '"></div></div>'; }

  function showStats() {
    state.stats = true;
    document.body.classList.add('stats-mode');
    renderTypeTabs();
    var sv = $('statsView');
    sv.style.display = 'block';
    var missing = conf.types.filter(function (t) { return !(pools[t.key] && pools[t.key].loaded); });
    if (missing.length) {
      sv.innerHTML = '<div class="stats-loading">📊 正在加载全库数据（' + missing.map(function (t) { return typeByKey(t.key).name; }).join('、') + '）…</div>';
      Promise.all(missing.map(function (t) { return loadTypeData(t.key) || Promise.resolve(); }))
        .then(function () { if (state.stats) buildStats(); });
    } else {
      buildStats();
    }
    try { sv.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch (e) { /* ignore */ }
  }
  function hideStats() {
    if (!state.stats) return;
    state.stats = false;
    document.body.classList.remove('stats-mode');
    renderTypeTabs();
  }

  function buildStats() {
    statsCharts.forEach(function (c) { try { c.dispose(); } catch (e) { /* ignore */ } });
    statsCharts = [];
    var th = stTheme();
    var D = statsItems();
    var TYPES = conf.types.map(function (t) { return t.key; });
    var TNAME = {}; conf.types.forEach(function (t) { TNAME[t.key] = t.name; });
    var num = function (v) {
      if (v === undefined || v === null || String(v).trim() === '') return null;
      var n = Number(v);
      return isFinite(n) ? n : null;
    };
    var filled = function (v) { return v !== undefined && v !== null && String(v).trim() !== ''; };
    var rt = D.filter(function (d) { return num(d.rating) !== null; });
    var avgR = rt.length ? rt.reduce(function (s, d) { return s + num(d.rating); }, 0) / rt.length : 0;
    var avg = function (a) { a = a.filter(function (x) { return x != null; }); return a.length ? a.reduce(function (s, x) { return s + x; }, 0) / a.length : 0; };
    var byType = function (t) { return D.filter(function (d) { return d._type === t; }); };
    var counts = {}; TYPES.forEach(function (t) { counts[t] = byType(t).length; });

    var regions = {}, tagsAll = {}, creators = {};
    D.forEach(function (d) {
      if (filled(d.region)) regions[d.region] = (regions[d.region] || 0) + 1;
      (d.tags || []).forEach(function (t) { tagsAll[t] = (tagsAll[t] || 0) + 1; });
      if (filled(d.creator)) creators[d.creator] = (creators[d.creator] || 0) + 1;
    });
    var nRegion = Object.keys(regions).length, nTag = Object.keys(tagsAll).length, nCreator = Object.keys(creators).length;
    var years = D.map(function (d) { return num(d.year); }).filter(function (y) { return y; }).sort(function (a, b) { return a - b; });
    var yMin = years.length ? years[0] : '-', yMax = years.length ? years[years.length - 1] : '-';
    var pv = D.filter(function (d) { return d.private; }).length;

    var ent = function (m) {
      var tot = 0; Object.keys(m).forEach(function (k) { tot += m[k]; });
      var h = 0; Object.keys(m).forEach(function (k) { var p = m[k] / tot; if (p > 0) h -= p * Math.log2(p); });
      var n = Object.keys(m).length;
      return { h: h, max: n ? Math.log2(n) : 1 };
    };

    var navs = [['ss_overview', '概览'], ['ss_basic', '基础画像'], ['ss_cross', '交叉对比'], ['ss_behavior', '行为心理'], ['ss_text', '文本挖掘'], ['ss_audit', '数据自检']];
    var html = '<div class="stats-head">📊 全库统计 <small>共 ' + D.length + ' 条 · 已评分 ' + rt.length + ' 条'
      + ' · 覆盖 ' + TYPES.map(function (t) { return TNAME[t] + ' ' + counts[t]; }).join(' / ') + '</small></div>'
      + '<nav id="statsNav">' + navs.map(function (n) {
        return '<button class="nav-pill" data-target="' + n[0] + '">' + n[1] + '</button>';
      }).join('') + '</nav>'

      + '<section class="stats-sec" id="ss_overview"><div class="stats-sec-h">🧩 概览 <small>你手里到底有啥</small></div>'
      + '<div class="kpi-grid" id="st_kpi"></div></section>'

      + '<section class="stats-sec" id="ss_basic"><div class="stats-sec-h">🧮 基础画像 <small>数量 / 完成度 / 评分 / 国别 / 年代 / 标签 / 创作者</small></div>'
      + '<div class="chart-grid">'
      + stChartBox('st_type') + stChartBox('st_funnel') + stChartBox('st_star') + stChartBox('st_region')
      + stChartBox('st_year') + stChartBox('st_tag') + stChartBox('st_creator')
      + '</div></section>'

      + '<section class="stats-sec" id="ss_cross"><div class="stats-sec-h">🔀 交叉对比 <small>A 撞 B 才看得出门道</small></div>'
      + '<div class="chart-grid">'
      + stChartBox('st_trate') + stChartBox('st_rrate') + stChartBox('st_grate') + stChartBox('st_heat', 1)
      + stChartBox('st_dec') + stChartBox('st_crate') + stChartBox('st_scatter', 1) + stChartBox('st_co', 1)
      + '</div></section>'

      + '<section class="stats-sec" id="ss_behavior"><div class="stats-sec-h">🧠 行为心理 <small>读自己</small></div>'
      + '<div class="kpi-grid" id="st_beh"></div>'
      + '<div class="chart-grid" style="margin-top:12px">'
      + stChartBox('st_hoard') + stChartBox('st_drop') + stChartBox('st_diver') + stChartBox('st_stick')
      + stChartBox('st_era') + stChartBox('st_echo') + stChartBox('st_polar') + stChartBox('st_pers')
      + '</div></section>'

      + '<section class="stats-sec" id="ss_text"><div class="stats-sec-h">📝 文本挖掘 <small>从简介 / 短评里挖</small></div>'
      + '<div class="chart-grid">'
      + stChartBox('st_kw') + stChartBox('st_cden') + stChartBox('st_silent') + stChartBox('st_gem')
      + '</div>'
      + '<div class="stats-sec-h" style="margin-top:14px">💎 冷门宝藏 <small>小众创作者里的 5 星</small></div>'
      + '<div id="st_gemtable"></div></section>'

      + '<section class="stats-sec" id="ss_audit"><div class="stats-sec-h">🩺 数据自检 <small>帮你决定该补啥</small></div>'
      + '<div class="chart-grid">'
      + stChartBox('st_fill', 1) + stChartBox('st_cov') + stChartBox('st_tail') + stChartBox('st_priv')
      + '</div>'
      + '<div id="st_dup" class="stats-note"></div></section>';
    $('statsView').innerHTML = html;

    Array.prototype.forEach.call(document.querySelectorAll('#statsNav .nav-pill'), function (b) {
      b.addEventListener('click', function () {
        var t = document.getElementById(b.getAttribute('data-target'));
        if (t) t.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    });

    /* ---- 概览 KPI ---- */
    $('st_kpi').innerHTML =
      stKpi(D.length, '总记录') + stKpi(rt.length, '已评分') + stKpi(avgR.toFixed(2), '平均评分') +
      stKpi(nRegion, '覆盖国家/地区') + stKpi(nTag, '标签种类') + stKpi(nCreator, '不同创作者') +
      stKpi(yMin + '–' + yMax, '出品年份跨度') + stKpi(pv, '私藏条目（当前解锁态）');

    /* ---- 基础画像 ---- */
    stChart('st_type', {
      tooltip: stTip(th),
      series: [{ type: 'pie', radius: ['38%', '66%'], center: ['50%', '54%'],
        data: TYPES.map(function (t, i) { return { name: TNAME[t], value: counts[t], itemStyle: { color: th.pal[i] } }; }),
        label: { color: th.txt, fontSize: 11, formatter: '{b}\n{c}' } }],
      title: stTitle('类型数量分布', th)
    });

    var stKeys = ['wanted', 'doing', 'done'], stLabs = ['想看', '在看/在读/在玩', '看过/读完/通关'];
    var stColors = ['#3a7afe', '#f39c12', '#27ae60'];
    stChart('st_funnel', {
      tooltip: stTip(th),
      legend: { top: 24, textStyle: { color: th.sub }, data: stLabs },
      grid: stGrid(56),
      xAxis: { type: 'category', data: TYPES.map(function (t) { return TNAME[t]; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: stKeys.map(function (k, i) {
        return { name: stLabs[i], type: 'bar', stack: 's',
          data: TYPES.map(function (t) { return byType(t).filter(function (d) { return d.status === k; }).length; }),
          itemStyle: { color: stColors[i] } };
      }),
      title: stTitle('各类型完成度', th)
    });

    var starCnt = [1, 2, 3, 4, 5].map(function (s) {
      return rt.filter(function (d) { return Math.round(num(d.rating)) === s; }).length;
    });
    stChart('st_star', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: ['1★', '2★', '3★', '4★', '5★'],
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: [{ type: 'bar', data: starCnt.map(function (v, i) { return { value: v, itemStyle: { color: th.pal[i] } }; }),
        label: { show: true, position: 'top', color: th.sub, fontSize: 10 } }],
      title: stTitle('评分星级分布', th)
    });

    var rTop = Object.keys(regions).map(function (k) { return [k, regions[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 12).reverse();
    stChart('st_region', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      yAxis: { type: 'category', data: rTop.map(function (r) { return r[0]; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: rTop.map(function (r) { return r[1]; }), itemStyle: { color: '#0fb9b1' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('国别/地区 Top12', th)
    });

    var dec = {};
    D.forEach(function (d) { var y = num(d.year); if (y) { var k = Math.floor(y / 10) * 10; dec[k] = (dec[k] || 0) + 1; } });
    var decKeys = Object.keys(dec).map(Number).sort(function (a, b) { return a - b; });
    stChart('st_year', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: decKeys.map(function (k) { return k + 's'; }),
        axisLabel: { color: th.sub, fontSize: 10, rotate: 30 }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: [{ type: 'bar', data: decKeys.map(function (k) { return dec[k]; }), itemStyle: { color: '#6a5cf5' } }],
      title: stTitle('出品年代分布', th)
    });

    var tTop = Object.keys(tagsAll).map(function (k) { return [k, tagsAll[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 25).reverse();
    stChart('st_tag', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      yAxis: { type: 'category', data: tTop.map(function (t) { return t[0]; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: tTop.map(function (t) { return t[1]; }), itemStyle: { color: '#f5b50a' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('标签词频 Top25（主要来自书籍/番剧）', th)
    });

    var cTop = Object.keys(creators).map(function (k) { return [k, creators[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 15).reverse();
    stChart('st_creator', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      yAxis: { type: 'category', data: cTop.map(function (c) { return c[0]; }),
        axisLabel: { color: th.sub, fontSize: 9 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: cTop.map(function (c) { return c[1]; }), itemStyle: { color: '#9b59b6' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('创作者产出 Top15', th)
    });

    /* ---- 交叉对比 ---- */
    var rateBy = function (keyFn, minN) {
      var m = {};
      D.forEach(function (d) { var k = keyFn(d); if (k == null) return; (m[k] = m[k] || []).push(num(d.rating)); });
      return Object.keys(m).filter(function (k) { return m[k].length >= minN; })
        .map(function (k) { return { k: k, v: avg(m[k]), n: m[k].length }; })
        .sort(function (a, b) { return b.v - a.v; });
    };
    var tr = TYPES.map(function (t, i) {
      var rs = byType(t).filter(function (d) { return num(d.rating) !== null; }).map(function (d) { return num(d.rating); });
      return { k: TNAME[t], v: avg(rs), n: rs.length, i: i };
    });
    stChart('st_trate', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: tr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      series: [{ type: 'bar', data: tr.map(function (x) { return { value: +x.v.toFixed(2), itemStyle: { color: th.pal[x.i] } }; }),
        label: { show: true, position: 'top', color: th.sub, fontSize: 10 } }],
      title: stTitle('类型 × 平均评分', th)
    });

    var rr = rateBy(function (d) { return filled(d.region) ? d.region : null; }, 5).slice(0, 12).reverse();
    stChart('st_rrate', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      yAxis: { type: 'category', data: rr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: rr.map(function (x) { return +x.v.toFixed(2); }), itemStyle: { color: '#0fb9b1' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('国别 × 平均评分（样本≥5）', th)
    });

    var gr = rateBy(function (d) { return (d.tags || [])[0] || null; }, 4).slice(0, 15).reverse();
    stChart('st_grate', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      yAxis: { type: 'category', data: gr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: gr.map(function (x) { return +x.v.toFixed(2); }), itemStyle: { color: '#f5b50a' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('首标签 × 平均评分（样本≥4）', th)
    });

    var rKeys = Object.keys(regions).map(function (k) { return [k, regions[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 10).map(function (r) { return r[0]; });
    var heat = [];
    rKeys.forEach(function (rg, ri) {
      TYPES.forEach(function (t, ti) {
        var n = byType(t).filter(function (d) { return d.region === rg; }).length;
        if (n) heat.push([ti, ri, n]);
      });
    });
    var heatMax = 1; heat.forEach(function (h) { if (h[2] > heatMax) heatMax = h[2]; });
    stChart('st_heat', {
      tooltip: Object.assign(stTip(th), { formatter: function (p) { return rKeys[p.value[1]] + ' · ' + TNAME[TYPES[p.value[0]]] + '：' + p.value[2]; } }),
      grid: { left: 8, right: 20, top: 34, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: TYPES.map(function (t) { return TNAME[t]; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } }, splitArea: { show: true } },
      yAxis: { type: 'category', data: rKeys, axisLabel: { color: th.sub, fontSize: 9 },
        axisLine: { lineStyle: { color: th.brd } }, splitArea: { show: true } },
      visualMap: { min: 0, max: heatMax, calculable: true, orient: 'horizontal', left: 'center', bottom: 0,
        inRange: { color: ['#eef4ff', '#3a7afe', '#6a5cf5'] }, textStyle: { color: th.sub, fontSize: 10 } },
      series: [{ type: 'heatmap', data: heat, label: { show: true, color: '#fff', fontSize: 9 } }],
      title: stTitle('国别 × 类型 热力', th)
    });

    var dr = decKeys.map(function (k) {
      var rs = D.filter(function (d) {
        var y = num(d.year); return y && Math.floor(y / 10) * 10 === k && num(d.rating) !== null;
      }).map(function (d) { return num(d.rating); });
      return { k: k, v: avg(rs), n: rs.length };
    }).filter(function (x) { return x.n > 0; });
    stChart('st_dec', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: dr.map(function (x) { return x.k + 's'; }),
        axisLabel: { color: th.sub, fontSize: 10, rotate: 30 }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      series: [{ type: 'bar', data: dr.map(function (x) { return +x.v.toFixed(1); }), itemStyle: { color: '#f39c12' },
        label: { show: true, position: 'top', color: th.sub, fontSize: 9 } }],
      title: stTitle('年代 × 平均评分', th)
    });

    var cr = Object.keys(creators).filter(function (k) { return creators[k] >= 3; }).map(function (k) {
      var rs = D.filter(function (d) { return d.creator === k && num(d.rating) !== null; }).map(function (d) { return num(d.rating); });
      return { k: k, v: avg(rs), n: creators[k] };
    }).sort(function (a, b) { return b.v - a.v; }).slice(0, 15).reverse();
    stChart('st_crate', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      yAxis: { type: 'category', data: cr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub, fontSize: 9 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: cr.map(function (x) { return +x.v.toFixed(2); }), itemStyle: { color: '#9b59b6' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 9 } }],
      title: stTitle('创作者 × 平均评分（作品≥3）', th)
    });

    var scMap = {};
    D.forEach(function (d) {
      var y = num(d.year), r = num(d.rating);
      if (y && r) (scMap[d._type] = scMap[d._type] || []).push([y, r]);
    });
    stChart('st_scatter', {
      tooltip: stTip(th),
      legend: { top: 24, textStyle: { color: th.sub }, data: TYPES.map(function (t) { return TNAME[t]; }) },
      grid: stGrid(56),
      xAxis: Object.assign({ type: 'value', name: '年份', nameTextStyle: { color: th.sub } }, stAxColor(th)),
      yAxis: Object.assign({ type: 'value', name: '评分', max: 5, min: 0, nameTextStyle: { color: th.sub } }, stAxColor(th)),
      series: TYPES.map(function (t, i) {
        return { name: TNAME[t], type: 'scatter', symbolSize: 6,
          data: (scMap[t] || []).slice(0, 600), itemStyle: { color: th.pal[i], opacity: .55 } };
      }),
      title: stTitle('评分 × 年份 散点', th)
    });

    var topTags = Object.keys(tagsAll).map(function (k) { return [k, tagsAll[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 12).map(function (t) { return t[0]; });
    var co = {}, tidx = {};
    topTags.forEach(function (t, i) { tidx[t] = i; });
    D.forEach(function (d) {
      var ts = (d.tags || []).filter(function (t) { return tidx[t] !== undefined; });
      for (var a = 0; a < ts.length; a++) for (var b = a + 1; b < ts.length; b++) {
        var i = tidx[ts[a]], j = tidx[ts[b]];
        var key = i < j ? i + '_' + j : j + '_' + i;
        co[key] = (co[key] || 0) + 1;
      }
    });
    var coData = [];
    for (var i2 = 0; i2 < topTags.length; i2++) for (var j2 = 0; j2 < topTags.length; j2++) {
      coData.push([j2, i2, i2 === j2 ? null : (co[(i2 < j2 ? i2 + '_' + j2 : j2 + '_' + i2)] || 0)]);
    }
    var coMax = 1; coData.forEach(function (c) { if (c[2] > coMax) coMax = c[2]; });
    stChart('st_co', {
      tooltip: Object.assign(stTip(th), { formatter: function (p) { return topTags[p.value[1]] + ' × ' + topTags[p.value[0]] + '：' + (p.value[2] || 0); } }),
      grid: { left: 8, right: 20, top: 34, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: topTags, axisLabel: { color: th.sub, fontSize: 9, rotate: 60 },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: { type: 'category', data: topTags, axisLabel: { color: th.sub, fontSize: 9 },
        axisLine: { lineStyle: { color: th.brd } } },
      visualMap: { min: 0, max: coMax, calculable: true, orient: 'horizontal', left: 'center', bottom: 0,
        inRange: { color: ['#f5f6fa', '#6a5cf5', '#e74c3c'] }, textStyle: { color: th.sub, fontSize: 10 } },
      series: [{ type: 'heatmap', data: coData, label: { show: false } }],
      title: stTitle('标签共生矩阵（Top12 标签）', th)
    });

    /* ---- 行为心理 ---- */
    var p5 = rt.length ? rt.filter(function (d) { return num(d.rating) === 5; }).length / rt.length * 100 : 0;
    var pLow = rt.length ? rt.filter(function (d) { return num(d.rating) <= 2; }).length / rt.length * 100 : 0;
    var th4 = rt.length ? rt.filter(function (d) { return num(d.rating) >= 4; }).length / rt.length * 100 : 0;
    var er = ent(regions), et = ent(tagsAll);
    var doneCnt = D.filter(function (d) { return d.status === 'done'; }).length;
    var wantCnt = D.filter(function (d) { return d.status === 'wanted'; }).length;
    var doingCnt = D.filter(function (d) { return d.status === 'doing'; }).length;
    var hoard = doneCnt ? +(wantCnt / doneCnt).toFixed(2) : wantCnt;
    var stickN = Object.keys(creators).filter(function (k) { return creators[k] >= 3; }).length;
    var recentN = D.filter(function (d) { var y = num(d.year); return y && y >= 2020; }).length;
    var classicN = D.filter(function (d) { var y = num(d.year); return y && y < 2000; }).length;
    var silent = rt.filter(function (d) { return num(d.rating) >= 4 && !filled(d.comment); }).length;
    var mouth = D.filter(function (d) {
      var r = num(d.rating); return r !== null && r <= 2 && filled(d.comment) && String(d.comment).length > 20;
    }).length;
    var topAll = Object.keys(tagsAll).sort(function (a, b) { return tagsAll[b] - tagsAll[a]; })[0];
    var topAllShare = topAll && D.length ? +(tagsAll[topAll] / D.length * 100).toFixed(0) : 0;
    $('st_beh').innerHTML =
      stKpi(hoard, '吃灰指数（想看÷看过）') + stKpi(doingCnt + ' 条', '进行中（弃坑观察）') +
      stKpi(avgR.toFixed(2) + ' / ' + p5.toFixed(0) + '%', '评分通胀（均分 / 5星占比）') +
      stKpi(pLow.toFixed(0) + '%', '挑剔度（≤2星占比）') +
      stKpi((er.max ? +(er.h / er.max * 100).toFixed(0) : 0) + '%', '国别探索度（熵）') +
      stKpi((et.max ? +(et.h / et.max * 100).toFixed(0) : 0) + '%', '题材探索度（熵）') +
      stKpi(stickN + ' 位', '黏性创作者（≥3部）') +
      stKpi(topAllShare + '%', '头部标签集中度（' + (topAll || '—') + '）') +
      stKpi(th4.toFixed(0) + '%', '入坑门槛（≥4星占比）');

    var hoardArr = TYPES.map(function (t, i) {
      var s = byType(t);
      var w = s.filter(function (d) { return d.status === 'wanted' || d.status === 'doing'; }).length;
      var dn = s.filter(function (d) { return d.status === 'done'; }).length;
      return { k: TNAME[t], v: dn ? +(w / dn).toFixed(2) : w, i: i };
    });
    stChart('st_hoard', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: hoardArr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: [{ type: 'bar', data: hoardArr.map(function (x) { return { value: x.v, itemStyle: { color: th.pal[x.i] } }; }),
        label: { show: true, position: 'top', color: th.sub, fontSize: 10 } }],
      title: stTitle('吃灰指数（想看+在看 ÷ 看过）', th)
    });

    var dropArr = TYPES.map(function (t, i) {
      var s = byType(t);
      var dd = s.filter(function (x) { return x.status === 'doing'; }).length;
      return { k: TNAME[t], v: s.length ? +(dd / s.length * 100).toFixed(1) : 0, i: i };
    });
    stChart('st_drop', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: dropArr.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 100 }, stAxColor(th)),
      series: [{ type: 'bar', data: dropArr.map(function (x) { return { value: x.v, itemStyle: { color: th.pal[x.i] } }; }),
        label: { show: true, position: 'top', color: th.sub, fontSize: 10, formatter: '{c}%' } }],
      title: stTitle('弃坑率（在看 ÷ 总数）', th)
    });

    stChart('st_diver', {
      tooltip: stTip(th),
      legend: { top: 24, textStyle: { color: th.sub }, data: ['国别多样性', '题材多样性'] },
      grid: stGrid(56),
      xAxis: { type: 'category', data: ['归一化熵 (0–100%)'], axisLabel: { color: th.sub },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 100 }, stAxColor(th)),
      series: [
        { name: '国别多样性', type: 'bar', data: [er.max ? +(er.h / er.max * 100).toFixed(0) : 0],
          itemStyle: { color: '#0fb9b1' }, barWidth: 26, label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } },
        { name: '题材多样性', type: 'bar', data: [et.max ? +(et.h / et.max * 100).toFixed(0) : 0],
          itemStyle: { color: '#f5b50a' }, barWidth: 26, label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } }
      ],
      title: stTitle('探索度（熵越高 = 口味越分散）', th)
    });

    var rep = Object.keys(creators).map(function (k) { return creators[k]; });
    var b1 = rep.filter(function (v) { return v === 1; }).length,
        b2 = rep.filter(function (v) { return v === 2; }).length,
        b3 = rep.filter(function (v) { return v === 3; }).length,
        b4 = rep.filter(function (v) { return v >= 4; }).length;
    stChart('st_stick', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: ['1部', '2部', '3部', '4+部'], axisLabel: { color: th.sub },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: [{ type: 'bar', data: [b1, b2, b3, b4], itemStyle: { color: '#9b59b6' },
        label: { show: true, position: 'top', color: th.sub, fontSize: 10 } }],
      title: stTitle('创作者黏性（同人作品数分布）', th)
    });

    stChart('st_era', {
      tooltip: stTip(th),
      series: [{ type: 'pie', radius: ['40%', '68%'], center: ['50%', '54%'],
        data: [
          { name: '2020年后新作', value: recentN, itemStyle: { color: '#3a7afe' } },
          { name: '2000–2019', value: D.filter(function (d) { var y = num(d.year); return y && y >= 2000 && y < 2020; }).length, itemStyle: { color: '#0fb9b1' } },
          { name: '2000年前经典', value: classicN, itemStyle: { color: '#f5b50a' } }
        ],
        label: { color: th.txt, fontSize: 11, formatter: '{b}\n{c}' } }],
      title: stTitle('追新 vs 怀旧', th)
    });

    var five = D.filter(function (d) { return num(d.rating) === 5; });
    var fiveT = {};
    five.forEach(function (d) { (d.tags || []).forEach(function (t) { fiveT[t] = (fiveT[t] || 0) + 1; }); });
    var topFive = Object.keys(fiveT).sort(function (a, b) { return fiveT[b] - fiveT[a]; })[0];
    stChart('st_echo', {
      tooltip: stTip(th),
      legend: { top: 24, textStyle: { color: th.sub }, data: ['全站', '5星作品'] },
      grid: stGrid(56),
      xAxis: { type: 'category', data: ['头部标签占比'], axisLabel: { color: th.sub },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 100 }, stAxColor(th)),
      series: [
        { name: '全站', type: 'bar', data: [topAllShare], itemStyle: { color: '#3a7afe' }, barWidth: 24,
          label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } },
        { name: '5星作品', type: 'bar', data: [topFive && five.length ? +(fiveT[topFive] / five.length * 100).toFixed(0) : 0],
          itemStyle: { color: '#e74c3c' }, barWidth: 24, label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } }
      ],
      title: stTitle('信息茧房自检（头部标签：' + (topAll || '—') + ' / ' + (topFive || '—') + '）', th)
    });

    var lh = Object.keys(tagsAll).filter(function (k) { return tagsAll[k] >= 5; }).map(function (k) {
      var rs = D.filter(function (d) { return (d.tags || []).indexOf(k) >= 0 && num(d.rating) !== null; })
        .map(function (d) { return num(d.rating); });
      var m = avg(rs);
      var v = rs.reduce(function (s, x) { return s + (x - m) * (x - m); }, 0) / rs.length;
      return { k: k, v: +Math.sqrt(v).toFixed(2) };
    }).sort(function (a, b) { return b.v - a.v; }).slice(0, 12).reverse();
    stChart('st_polar', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      yAxis: { type: 'category', data: lh.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: lh.map(function (x) { return x.v; }), itemStyle: { color: '#e74c3c' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('爱恨分明度（标签内评分标准差）', th)
    });

    var topType = TYPES.map(function (t) { return { t: t, n: counts[t] }; })
      .sort(function (a, b) { return b.n - a.n; })[0];
    var rTopName = rTop.length ? rTop[rTop.length - 1][0] : '—';
    var persona = '你是 <b>' + esc(TNAME[topType.t]) + '党</b>'
      + (topAll ? ' · <b>' + esc(topAll) + '控</b>' : '')
      + ' · 最偏爱的出品地是 <b>' + esc(rTopName) + '</b>。平均打分 <b>' + avgR.toFixed(2) + '</b>，'
      + (p5 >= 40 ? '是个「习惯性给高分」的宽容派；' : '打分偏克制，不轻易满分；')
      + ((er.max ? er.h / er.max : 0) > 0.7 ? '口味极度分散、啥都尝；' : '口味集中、有鲜明舒适区；')
      + '国别覆盖 ' + nRegion + ' 个、创作者 ' + nCreator + ' 位，囤了 ' + wantCnt + ' 条还没动。';
    $('st_pers').innerHTML = '<div class="persona">🪪 <b>跨类型人格画像</b><br>' + persona + '</div>';

    /* ---- 文本挖掘 ---- */
    var STOP = ['我们', '一个', '自己', '这个', '那个', '什么', '他们', '因为', '所以', '但是', '已经', '可以',
      '或者', '之后', '这样', '现在', '时候', '知道', '觉得', '没有', '就是', '不是', '一种', '一样', '可能',
      '通过', '以及', '由于', '进行', '成为', '表示', '发现', '开始', '对于', '这种', '那些', '一切', '生活',
      '事情', '故事', '人类', '女孩', '男孩', '父亲', '母亲', '朋友', '最后', '原来', '突然', '然后', '于是',
      '看到', '告诉', '怎么', '为什么', '出来', '起来', '一些', '一直', '也许', '如果', '虽然', '不过', '而且',
      '比如', '其中', '非常', '总是', '从不', '曾经', '一定', '不会', '不能', '不知', '不可', '为了', '只是',
      '这个', '他的', '她的', '它们', '并且', '然而', '因此', '如此', '这些', '还有', '正在', '竟然'];
    var stopMap = {}; STOP.forEach(function (w) { stopMap[w] = true; });
    var kw = {};
    D.forEach(function (d) {
      var s = d.summary || '';
      var m = s.match(/[一-龥]{2,}/g) || [];
      m.forEach(function (w) {
        for (var i = 0; i < w.length - 1; i++) {
          var g = w.slice(i, i + 2);
          if (!stopMap[g]) kw[g] = (kw[g] || 0) + 1;
        }
      });
    });
    var kwTop = Object.keys(kw).map(function (k) { return [k, kw[k]]; })
      .sort(function (a, b) { return b[1] - a[1]; }).slice(0, 30).reverse();
    stChart('st_kw', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      yAxis: { type: 'category', data: kwTop.map(function (k) { return k[0]; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: kwTop.map(function (k) { return k[1]; }), itemStyle: { color: '#27ae60' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('简介高频词（2字组）', th)
    });

    var cden = TYPES.map(function (t, i) {
      var s = byType(t);
      var has = s.filter(function (d) { return filled(d.comment); }).length;
      return { k: TNAME[t], v: s.length ? +(has / s.length * 100).toFixed(0) : 0, i: i };
    });
    stChart('st_cden', {
      tooltip: stTip(th), grid: stGrid(),
      xAxis: { type: 'category', data: cden.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub }, axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 100 }, stAxColor(th)),
      series: [{ type: 'bar', data: cden.map(function (x) { return { value: x.v, itemStyle: { color: th.pal[x.i] } }; }),
        label: { show: true, position: 'top', color: th.sub, fontSize: 10, formatter: '{c}%' } }],
      title: stTitle('长评浓度（写了短评的占比）', th)
    });

    stChart('st_silent', {
      tooltip: stTip(th),
      series: [{ type: 'pie', radius: ['40%', '68%'], center: ['50%', '54%'],
        data: [
          { name: '沉默好评(高评无评)', value: silent, itemStyle: { color: '#27ae60' } },
          { name: '嘴上说好(低评长评)', value: mouth, itemStyle: { color: '#e74c3c' } }
        ],
        label: { color: th.txt, fontSize: 10, formatter: '{b}\n{c}' } }],
      title: stTitle('沉默好评 vs 嘴上说好', th)
    });

    var gemRegion = Object.keys(regions).filter(function (k) { return regions[k] <= 3; }).map(function (k) {
      var rs = D.filter(function (d) { return d.region === k && num(d.rating) !== null; }).map(function (d) { return num(d.rating); });
      return { k: k, v: avg(rs), n: rs.length };
    }).filter(function (x) { return x.v >= 4.5 && x.n > 0; })
      .sort(function (a, b) { return b.v - a.v; }).slice(0, 8);
    stChart('st_gem', {
      tooltip: stTip(th), grid: stGrid(32),
      xAxis: Object.assign({ type: 'value', max: 5 }, stAxColor(th)),
      yAxis: { type: 'category', data: gemRegion.map(function (x) { return x.k; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      series: [{ type: 'bar', data: gemRegion.map(function (x) { return +x.v.toFixed(2); }), itemStyle: { color: '#f5b50a' },
        label: { show: true, position: 'right', color: th.sub, fontSize: 10 } }],
      title: stTitle('冷门宝藏 · 小众地区高分（样本≤3）', th)
    });

    var gemRows = D.filter(function (d) {
      var r = num(d.rating);
      if (r === null || r < 5) return false;
      return d.creator && creators[d.creator] <= 2;
    }).slice(0, 10);
    $('st_gemtable').innerHTML = gemRows.length
      ? '<table class="stats-table"><tr><th>类型</th><th>作品</th><th>创作者</th><th>地区</th><th>评分</th></tr>'
        + gemRows.map(function (d) {
          return '<tr><td>' + esc(TNAME[d._type]) + '</td><td>' + esc(d.title) + '</td><td>'
            + esc(d.creator || '—') + '</td><td>' + esc(d.region || '—') + '</td><td>' + esc(num(d.rating)) + '</td></tr>';
        }).join('') + '</table>'
      : '<div class="stats-note">暂无符合条件的记录（需要创作者出现≤2次的 5 星条目）。</div>';

    /* ---- 数据自检 ---- */
    var fields = ['year', 'creator', 'region', 'tags', 'comment', 'summary', 'rating'];
    var fdata = [];
    TYPES.forEach(function (t, ti) {
      var s = byType(t);
      fields.forEach(function (f, fi) {
        var n = 0;
        s.forEach(function (d) {
          var v = d[f];
          if (f === 'tags') { if (Array.isArray(v) && v.length) n++; }
          else if (filled(v)) n++;
        });
        fdata.push([fi, ti, s.length ? +(n / s.length * 100).toFixed(0) : 0]);
      });
    });
    stChart('st_fill', {
      tooltip: Object.assign(stTip(th), { formatter: function (p) { return TNAME[TYPES[p.value[1]]] + ' · ' + fields[p.value[0]] + '：' + p.value[2] + '%'; } }),
      grid: { left: 8, right: 20, top: 34, bottom: 8, containLabel: true },
      xAxis: { type: 'category', data: fields, axisLabel: { color: th.sub, fontSize: 9, rotate: 30 },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: { type: 'category', data: TYPES.map(function (t) { return TNAME[t]; }),
        axisLabel: { color: th.sub, fontSize: 10 }, axisLine: { lineStyle: { color: th.brd } } },
      visualMap: { min: 0, max: 100, calculable: true, orient: 'horizontal', left: 'center', bottom: 0,
        inRange: { color: ['#e74c3c', '#f5b50a', '#27ae60'] }, textStyle: { color: th.sub, fontSize: 10 } },
      series: [{ type: 'heatmap', data: fdata,
        label: { show: true, color: th.txt, fontSize: 9, formatter: function (p) { return p.value[2] + '%'; } } }],
      title: stTitle('字段填充率（红=缺，绿=齐）', th)
    });

    stChart('st_cov', {
      tooltip: stTip(th), grid: stGrid(24),
      xAxis: { type: 'category', data: ['国家/地区', '标签', '创作者'], axisLabel: { color: th.sub },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value' }, stAxColor(th)),
      series: [{ type: 'bar', data: [
        { value: nRegion, itemStyle: { color: '#0fb9b1' } },
        { value: nTag, itemStyle: { color: '#f5b50a' } },
        { value: nCreator, itemStyle: { color: '#9b59b6' } }
      ], label: { show: true, position: 'top', color: th.sub, fontSize: 11 } }],
      title: stTitle('覆盖广度（去重计数）', th)
    });

    var onceR = nRegion ? Object.keys(regions).filter(function (k) { return regions[k] === 1; }).length / nRegion * 100 : 0;
    var onceT = nTag ? Object.keys(tagsAll).filter(function (k) { return tagsAll[k] === 1; }).length / nTag * 100 : 0;
    var onceC = nCreator ? Object.keys(creators).filter(function (k) { return creators[k] === 1; }).length / nCreator * 100 : 0;
    stChart('st_tail', {
      tooltip: stTip(th),
      legend: { top: 24, textStyle: { color: th.sub }, data: ['地区', '标签', '创作者'] },
      grid: stGrid(56),
      xAxis: { type: 'category', data: ['只出现1次的占比'], axisLabel: { color: th.sub },
        axisLine: { lineStyle: { color: th.brd } } },
      yAxis: Object.assign({ type: 'value', max: 100 }, stAxColor(th)),
      series: [
        { name: '地区', type: 'bar', data: [+onceR.toFixed(0)], itemStyle: { color: '#0fb9b1' }, barWidth: 22,
          label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } },
        { name: '标签', type: 'bar', data: [+onceT.toFixed(0)], itemStyle: { color: '#f5b50a' }, barWidth: 22,
          label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } },
        { name: '创作者', type: 'bar', data: [+onceC.toFixed(0)], itemStyle: { color: '#9b59b6' }, barWidth: 22,
          label: { show: true, position: 'top', color: th.sub, formatter: '{c}%' } }
      ],
      title: stTitle('长尾 vs 头部', th)
    });

    stChart('st_priv', {
      tooltip: stTip(th),
      series: [{ type: 'pie', radius: ['40%', '68%'], center: ['50%', '54%'],
        data: [
          { name: '公开', value: D.length - pv, itemStyle: { color: '#0fb9b1' } },
          { name: '私藏（已解锁可见）', value: pv, itemStyle: { color: '#6a5cf5' } }
        ],
        label: { color: th.txt, fontSize: 11, formatter: '{b}\n{c}' } }],
      title: stTitle('公开 vs 私藏', th)
    });

    var byTitle = {};
    D.forEach(function (d) {
      var k = String(d.title || '').trim().toLowerCase();
      if (k) byTitle[k] = (byTitle[k] || 0) + 1;
    });
    var dups = Object.keys(byTitle).filter(function (k) { return byTitle[k] > 1; });
    $('st_dup').innerHTML = dups.length
      ? ('⚠️ 检测到 <b>' + dups.length + '</b> 个重复标题（跨类型同名或重复录入）：'
        + dups.slice(0, 15).map(function (k) { return esc(k) + '×' + byTitle[k]; }).join('、') + ' …')
      : '✅ 未检测到重复标题记录。';
  }

  window.addEventListener('resize', function () {
    if (!state.stats) return;
    statsCharts.forEach(function (c) { try { c.resize(); } catch (e) { /* ignore */ } });
  });

  /* =========================================================
   * 事件绑定 / 启动
   * ========================================================= */
  function findItem(id) {
    var arr = curItems();
    var i = idxOf(arr, id);
    return i >= 0 ? arr[i] : null;
  }
  function bindEvents() {
    $('typeTabs').addEventListener('click', function (e) {
      var b = e.target.closest('.type-tab');
      if (!b) return;
      switchType(b.getAttribute('data-type'));
      saveFilterPref();
    });
    $('statusTabs').addEventListener('click', function (e) {
      var b = e.target.closest('.tab');
      if (!b) return;
      state.status = b.getAttribute('data-status');
      state.limit = 80;
      clearSelection();
      renderAll(); saveFilterPref();
    });
    $('sortSelect').addEventListener('change', function () {
      state.sort = this.value; renderGrid(); saveFilterPref();
    });
    var deb = null;
    $('searchInput').addEventListener('input', function () {
      var self = this;
      clearTimeout(deb);
      deb = setTimeout(function () { state.keyword = self.value; state.limit = 80; clearSelection(); renderGrid(); saveFilterPref(); }, 200);
    });
    $('btnLoadMore').addEventListener('click', function () { state.limit += 80; renderGrid(); });

    $('btnAdmin').addEventListener('click', function () {
      if (state.admin) { leaveAdmin(); notify('已退出管理模式', 'ok'); return; }
      if (hasToken() && isUnlocked()) { enterAdmin(); return; }
      showPinDialog();
    });
    $('btnLock').addEventListener('click', function () {
      if (!state.admin) return;
      state.admin = false;
      clearSelection();
      lockPrivate();
      try { localStorage.setItem(LS_ADMIN, '0'); } catch (e) { /* ignore */ }
      renderAll();
      notify('已锁定：🔒 私密条目已隐藏（☁️ 提交仍可用，登录态未失效）', 'ok');
    });
    $('btnAdd').addEventListener('click', function () { if (state.admin) openForm(null); });
    $('btnSubmit').addEventListener('click', function () { if (state.admin) doSubmit(); });
    var ba = $('btnAudit');
    if (ba) ba.addEventListener('click', function () { if (state.admin) startAudit(); });
    $('btnExport').addEventListener('click', function () { if (state.admin) doExport(); });
    $('btnImport').addEventListener('click', function () { if (state.admin) $('importFile').click(); });
    $('importFile').addEventListener('change', function () {
      if (state.admin && this.files && this.files[0]) doImport(this.files[0]);
      this.value = '';
    });
    $('btnReset').addEventListener('click', function () { if (state.admin) doReset(); });

    /* 批量操作 */
    var batchBar = $('batchBar');
    if (batchBar) {
      batchBar.addEventListener('click', function (e) {
        if (!state.admin) return;
        var sb = e.target.closest('.batch-status');
        if (sb) { batchSetStatus(sb.getAttribute('data-status')); return; }
      });
    }
    var bp = $('btnBatchPrivate');
    if (bp) bp.addEventListener('click', function () { if (state.admin) batchSetPrivate(); });
    var bai = $('btnBatchAi');
    if (bai) bai.addEventListener('click', function () { if (state.admin) batchAiFill(); });
    var bc = $('btnBatchClear');
    if (bc) bc.addEventListener('click', function () { clearSelection(); renderGrid(); });

    $('grid').addEventListener('change', function (e) {
      var cb = e.target.closest('.card-check');
      if (!cb) return;
      var id = cb.getAttribute('data-id');
      if (cb.checked) state.selected[id] = true; else delete state.selected[id];
      var card = cb.closest('.card');
      if (card) card.classList.toggle('is-picked', !!cb.checked);
      syncBatchBar();
    });
    $('grid').addEventListener('click', function (e) {
      var edit = e.target.closest('.act-edit');
      var del = e.target.closest('.act-del');
      var res = e.target.closest('.act-restore');
      var card = e.target.closest('.card');
      if (e.target.closest('.card-pick')) return;   // 勾选框不触发详情
      if (edit) { openForm(edit.getAttribute('data-id')); return; }
      if (res) {
        var rit = findItem(res.getAttribute('data-id'));
        if (!rit) return;
        var rtype = state.type, rpool = pools[rtype];
        restoreItem(rpool, rtype, rit).then(function () {
          saveDraft(rtype); renderAll();
          notify('已恢复《' + rit.title + '》', 'ok');
        }).catch(function (err) { notify(err.message, 'err'); });
        return;
      }
      if (del) {
        var it = findItem(del.getAttribute('data-id'));
        if (!it) return;
        if (!confirm('确定删除《' + it.title + '》？\n（逻辑删除，可在「🗑️ 回收站」里恢复）')) return;
        var dType = state.type, dPool = pools[dType];
        markDeleted(dPool, dType, it).then(function () {
          saveDraft(dType); renderAll();
          notify('已移入回收站（记得点「☁️ 提交」同步到云端）', 'ok');
        }).catch(function (err) { notify(err.message, 'err'); });
        return;
      }
      if (card && !e.target.closest('.card-actions')) openDetail(card.getAttribute('data-id'));
    });

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        var m = document.querySelector('.modal-mask');
        if (m) m.remove();
      }
    });
    window.addEventListener('beforeunload', function (e) {
      if (dirtyTypes().length) { e.preventDefault(); e.returnValue = ''; }
    });
  }

  function initApp() {
    $('searchInput').value = state.keyword || '';
    loadFilterPref();
    $('searchInput').value = state.keyword || '';
    $('sortSelect').value = state.sort;
    // 后端地址可在本机手动覆盖（换环境 / 调试用）
    try {
      var ov = localStorage.getItem(LS_API_OVERRIDE);
      if (ov) window.MISAKA_API_BASE = ov;
    } catch (e) { /* ignore */ }
    syncAdminUI();
    bindEvents();
    restoreKey().then(function () { switchType(state.type); });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', fetchConfig);
  } else {
    fetchConfig();
  }
})();
