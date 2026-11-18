/* ============================================================
   学习库 · 接口层（薄封装，只做「发请求 + 统一错误」）
   ------------------------------------------------------------
   ⚠️ 复用全站统一的 MisakaAuth（source/js/lib/auth.js），**不自己实现登录**：
      · token 走 Authorization 头（云开发会回显任意 Origin 的 CORS，
        把身份放 Cookie 就等于允许任何站点诱导浏览器带身份调写接口）
      · 登录态存 localStorage，key 与博客其它模块共用（一次登录全站可用）

   ⚠️ MisakaAuth.request 的两种失败要分开处理，别混成一句「请求失败」：
      · HTTP 4xx/5xx → 它**不 reject**，返回的是 { ok:false, msg }（业务错，有话说）
      · 网络层失败 / 超时 → 它 reject（网络错，没话说，只能重试）
     统一成 { ok, status, data, msg, network } 之后，调用方只需看 ok。

   ⚠️ 401 要能被单独认出来：登录态过期时必须把界面切回登录页，
      而不是在页面上飘一个「登录态无效」的 toast 让人莫名其妙。
   ============================================================ */
(function (root) {
  'use strict';

  function auth() {
    if (!root.MisakaAuth) throw new Error('未加载 auth.js');
    return root.MisakaAuth;
  }

  /* ---------- 统一请求 ---------- */
  function call(path, opts) {
    opts = opts || {};
    return auth().request(path, opts).then(function (data) {
      if (data && data.ok) return { ok: true, status: 200, data: data };
      /* ⚠️ 兜底文案必须带内容，不能只写「请求失败」。
         2026-10-16 踩过：预检报「服务端预检失败：请求失败」，
         可这一句话既没有状态码也没有原始响应 —— 服务端日志里那次其实是
         全部 200 成功，问题在传输层。当时只能靠翻云函数日志才查得出来。
         现在把收到的东西原样带出来，下次一眼就能分辨「业务错」还是「没通」。 */
      return {
        ok: false,
        status: (data && data.code) || 0,
        data: data,
        msg: (data && data.msg) ||
          ('服务端返回了未预期的响应：' + JSON.stringify(data === undefined ? null : data).slice(0, 160))
      };
    }).catch(function (e) {
      return { ok: false, network: true, status: 0, msg: (e && e.message) || '网络不可达' };
    });
  }
  function get(path, query) { return call(path, { method: 'GET', query: query }); }
  function post(path, body) { return call(path, { method: 'POST', body: body }); }

  /** 登录态是否还有效（服务器侧判定，不是只看本地有没有 token） */
  function ping() { return auth().ping(); }
  function isLoggedIn() { return auth().isLoggedIn(); }
  function login(password) { return auth().login(password); }
  function logout() { auth().logout(); }

  /* ---------- 各资源的薄封装 ---------- */
  var API = {
    call: call, ping: ping, isLoggedIn: isLoggedIn, login: login, logout: logout,

    /* 只读：统计计数（自检/概览用；重统计在前端算，见 derive.js） */
    stats: function () { return get('/learn/stats'); },

    /** 启动聚合（2026-10-27 加）——
     *  一次请求拉齐「项目+题目、复习记录、目标、周复盘」，替代原来 16 个串行请求。
     *  since = 上次拿到的题目指纹；后端一致时**不返回 items**，前端用本地缓存。
     *  ⚠️ 指纹由后端按「每个项目的 total + itemsVersion + status」拼成，
     *     改题、增删题、归档/取消归档都会让它变 —— 所以不会出现「改了题界面还是旧的」。 */
    boot: function (since) { return get('/learn/boot', { since: since || '' }); },

    projects: {
      list: function () { return get('/learn/projects'); },
      add: function (item) { return post('/learn/projects', { action: 'add', item: item }); },
      update: function (id, item) { return post('/learn/projects', { action: 'update', id: id, item: item }); },
      /** 归档 / 取消归档。归档 = 不进启动加载、不进抽题池，数据一条不删 */
      archive: function (id, archived) {
        return post('/learn/projects', { action: archived ? 'archive' : 'unarchive', id: id });
      },
      /* force=true 才允许删「下面还有题」的项目（服务端会返回 409 拦一次） */
      del: function (id, force) { return post('/learn/projects', { action: 'delete', id: id, force: !!force }); }
    },

    items: {
      /* 注意签名：GET 走 query，所以 page/size/q/tag 都放在 query 里 */
      list: function (q) { return get('/learn/items', q); },
      add: function (item) { return post('/learn/items', { action: 'add', item: item }); },
      update: function (id, item) { return post('/learn/items', { action: 'update', id: id, item: item }); },
      del: function (id) { return post('/learn/items', { action: 'delete', id: id }); },
      /** 批量操作（阶段 L）。op: addTag / delTag / delete / copy
       *  extra: { tag } 或 { targetProject } */
      bulk: function (op, ids, extra) {
        return post('/learn/items', Object.assign({ action: 'bulk', op: op, ids: ids }, extra || {}));
      },
      /** 批量导入。dryRun=true 只校验不写库（导入预览用） */
      importItems: function (items, dryRun) {
        return post('/learn/items', { action: 'import', items: items, dryRun: !!dryRun });
      }
    },

    /** 取练习队列 */
    queue: function (projectId, bank, n) {
      return get('/learn/queue', { project: projectId, bank: bank || '', n: n || 20 });
    },
    /** 提交一次或一整场复习 */
    review: function (reviewOrList) {
      return Array.isArray(reviewOrList)
        ? post('/learn/review', { reviews: reviewOrList })
        : post('/learn/review', { review: reviewOrList });
    },
    /* order='desc' = 取**最近**的 max 条（统计用；拿到的还是 asc 顺序，见 store.js）
       offset 让事件流**可以真正翻页**：只有 max 时，事件涨过 max 之后中间那段永远取不到 */
    reviews: function (from, to, max, order, offset) {
      return get('/learn/reviews', {
        from: from || '', to: to || '', max: max || '', order: order || '',
        offset: (offset === undefined || offset === null) ? '' : offset
      });
    },

    /* 错题清单（2026-10-27 加）：服务端聚合，只回「哪道题错了几次」。
       为什么不让前端拉明细自己算：明细已经不再全量下发了（见 /learn/boot），
       而这个榜单必须逐条看事件流 —— 那就把聚合放到服务端，只传结果。 */
    mistakes: function (days) {
      return get('/learn/mistakes', { days: days || 400 });
    },

    /* 日汇总层（2026-10-27 加）——
       明细 learn_reviews 只增不减，但**统计不该逐条拉**：一年后几万条，
       每次开页要几十上百个请求。汇总行一年最多 365×项目数，可以整段读。 */
    daily: {
      list: function (from, to, group) {
        return get('/learn/daily', { from: from || '', to: to || '', group: group || '' });
      },
      /** 从明细覆盖重建（幂等）。前端在发现汇总与明细不同步时自动调用 */
      rebuild: function (from, to) { return post('/learn/daily/rebuild', { from: from || '', to: to || '' }); }
    },

    /** 数据结构版本（自检用：能一眼看出前后端是否同一代） */
    meta: function () { return get('/learn/meta'); },

    goals: {
      list: function () { return get('/learn/goals'); },
      add: function (item) { return post('/learn/goals', { action: 'add', item: item }); },
      update: function (id, item) { return post('/learn/goals', { action: 'update', id: id, item: item }); },
      del: function (id) { return post('/learn/goals', { action: 'delete', id: id }); },
      archive: function (id) { return post('/learn/goals', { action: 'archive', id: id }); },
      /* 归档的回头路（2026-10-28 加）：只有 archive 没有 unarchive 的话，
         误归档就只能删掉重建 —— 数据没丢但历史断了 */
      unarchive: function (id) { return post('/learn/goals', { action: 'unarchive', id: id }); }
    },

    weekly: {
      list: function () { return get('/learn/weekly'); },
      save: function (doc) { return post('/learn/weekly', doc); }
    },

    /** 全量导出（界面不做，留接口当保险） */
    exportAll: function () { return get('/learn/export'); },

    /* 备份分页：offset + limit（默认 1500 条/页）+ only=reviews（只取事件流）
       ⚠️ 返回体里必须有 totalReviews 才能核对「拼回来的是不是全量」——
          没有它，分页备份只能"看起来成功"，而那是备份最危险的失败方式。 */
    exportPage: function (opt) {
      opt = opt || {};
      return get('/learn/export', {
        from: opt.from || '', to: opt.to || '',
        offset: opt.offset == null ? '' : String(opt.offset),
        maxReviews: opt.limit ? String(opt.limit) : '',
        only: opt.only || ''
      });
    },

    /** 一次性体检（手动触发）：计数 / 重复 rid / 孤儿复习 / 汇总与明细偏差 */
    health: function () { return get('/learn/health'); },

    /* 句子库同步（阶段 I 用，先留位） */
    sentenceSync: null
  };

  root.API = API;
})(window);
