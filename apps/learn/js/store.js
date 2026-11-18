/* ============================================================
   学习库 · 内存数据仓（Store）
   ------------------------------------------------------------
   为什么不「每个视图各拉各的」：
     原型的 8 个视图与 20 多个派生函数都按「同步读数组」写的。
     如果改成每个视图 async 拉数据，那就是**重写前端** —— 而原型的价值正在于
     「交互已经定型、不该返工」。所以这里一次性把数据拉进内存，
     视图继续同步读，一行不用改。

   代价与取舍（说清楚，别以后忘了）：
     · 启动时多一次全量拉取（个人级数据量：几百到几千条，可接受）
     · 数据要「原地更新」而不是整体替换 —— 见 setList()，这是**关键约束**：
       derive.js 在加载时就抓住了这几个数组的引用，一旦换成重新赋值，
       它会永远读空数组，而表现是「页面没数据」而不是报错，极难查。

   写路径：视图的写操作 → Store 就地改内存（界面立刻响应）→ API 落库（失败回滚 + 报错）
   ============================================================ */
(function (root) {
  'use strict';

  var U = root.U;

  /* ⚠️ 这四个容器**永远不重新赋值**，只原地替换内容 */
  var PROJECTS = [];
  /* 复习事件流的"体检数据"（条数 / 是否被截断 / 读取耗时）——
     统计页据此给一句实话，也是判断「要不要上服务端聚合」的唯一客观依据 */
  var REV_META = { count: 0, max: 0, truncated: false, ms: 0, windowDays: 400 };
  var GOALS = [];
  var REVIEWS = [];
  /* 日汇总（天 × 项目 一行）。**长期统计的唯一来源**（2026-10-27 第五批加）。
     ⚠️ 为什么要有这一层：REVIEWS 现在默认只装「今天」的明细，任何按天/按周的
        历史统计都必须读这里。让视图继续读 REVIEWS 去算历史 = 算出来是空的，
        而且**不报错**（filter 空数组返回 []），是那种「统计页一片 0」的坏法。
     ⚠️ 字段是后端投影过的：day / projectId / correct / wrong / remembered /
        forgot / skipped / ms / fast / slow。当天题数 n = 前五个相加（不存冗余 n）。
     ⚠️ 与 REVIEWS 一样**永不重新赋值**，只 setList 原地替换。 */
  var DAILY = [];
  /* 错题清单（2026-10-27 加）：后端聚合好的 [{itemId, times, last, projectId}]。
     ⚠️ 为什么不在前端算：明细已不再全量下发，而错题榜必须逐条看事件流。
        实测 14050 道题里只有 33 道 lapses>0（那只统计「复习阶段遗忘」），
        用 lapses 顶替会让错题本从几百条缩到 33 条 —— 不可接受。
        所以让服务端算，这里只存结果（几十 KB）。 */
  var MISTAKES = [];
  /** 错题清单是否至少成功拉过一次（视图据此决定要不要显示「整理中」） */
  var MISTAKES_LOADED = false;
  /* 当前 REVIEWS 里明细覆盖的天数（-1 = 还没确认过）。
     boot 给的通常是 0（只有今天）；统计页会调 ensureReviews 拉到 400 天。
     有了它才能判断「这批明细够不够算统计」，避免拿几十条硬算出假数字。 */
  var REVIEW_DAYS = -1;
  /* ⚠️ WEEKLY 是**对象**不是数组（weekStart → 记录）—— 原型就是对象，review.js 按
     `DB.WEEKLY[week]` / `Object.keys(DB.WEEKLY).sort()` 用。这里保持同一形状，
     视图就一行都不用改；换成数组会让复盘页整个失效（而且是「读不到历史」而不是报错）。 */
  var WEEKLY = {};
  var TODAY = U.todayStr();
  var loaded = false;
  var loading = null;
  var lastError = '';

  function setList(arr, items) {
    arr.length = 0;
    if (items && items.length) Array.prototype.push.apply(arr, items);
  }
  function setMap(obj, items) {
    Object.keys(obj).forEach(function (k) { delete obj[k]; });
    (items || []).forEach(function (w) { obj[w.weekStart] = w; });
  }

  /** 题目扁平索引：itemId → item（练习页要按 id 找题，别每次双层遍历） */
  var byItem = {};
  /** 正在进行中的「按需加载题目」请求：projectId → Promise。
      防连点重复拉取（归档项目点一次「加载题目」，用户很容易连点两三下）。 */
  var pendingItems = Object.create(null);
  /** 正在进行的「按需拉复习明细」请求。统计页连点刷新时不该发两轮 400 天请求 */
  var pendingRevs = null;
  /** 正在拉错题清单的请求（错题本连点刷新时合并） */
  var pendingMistakes = null;
  function reindex() {
    byItem = Object.create(null);
    PROJECTS.forEach(function (p) {
      (p.items || []).forEach(function (i) { byItem[i.id] = i; });
    });
  }
  function item(id) { return byItem[id] || null; }
  function project(id) {
    for (var i = 0; i < PROJECTS.length; i++) if (PROJECTS[i].id === id) return PROJECTS[i];
    return null;
  }
  /** 当前日期：跨零点要跟着变，所以是函数不是快照 */
  function today() { return U.todayStr(); }

  /* =========================================================
   * 读：一次性把五张表拉进内存
   * ---------------------------------------------------------
   * ⚠️ 为什么不并行发五个请求：保持简单、也让「哪一个失败了」能报得准。
   *    个人级数据量下这几百毫秒不值得用 Promise.all 换掉可诊断性。
   * ========================================================= */
  /* ---------- 「内容有误」标记 = 一个约定的标签 ----------
     ⚠️ 为什么用**标签**而不是独立字段（用户 2026-10-16 定的方案）：
        题目本来就有标签系统，而编辑页**已经有**「按标签筛选」的下拉。
        复用它等于零成本拿到「筛出所有有误的题」，后端也一行不用改。
        将来想加「存疑」档，多起一个标签就行 —— 比改字段结构还灵活。
     前缀 `⚑` 的作用：一眼可辨，且将来若真要排除（比如统计里不计它）可以按前缀认出来。
     目前的决定是**不排除** —— 标签覆盖率里会含它，交给读数据的 AI 自己过滤。 */
  var FLAG_TAG = '⚑有误';

  /* ---------- 拉一个项目的全部题目（分页循环） ----------
     ⚠️ 单次拉取上限是 500 条（后端 LIST_MAX），所以**必须循环到取完为止**。
        为什么这条不能省：项目一旦超过 500 题，只拉一页会让题库、统计、抽题池
        全都**静默**少一截 —— 界面会显示「500 题」，而 500 是个看起来很正常的数字，
        没有人会怀疑它。2026-10-16 实测：句子库导入 1493 条后前端只看到 500 条。
     上限 2 万条（40 页）只是防死循环；真到了就**报错**而不是悄悄截断 ——
        少给数据比报错危险得多（2026-10-16 实测：1493 条被静默截成 500 条）。 */
  var PAGE_SIZE = 500;
  var MAX_PAGES = 40;
  async function fetchAllItems(projectId) {
    var out = [], page = 1;
    while (page <= MAX_PAGES) {
      var ri = await root.API.items.list({ project: projectId, page: page, size: PAGE_SIZE });
      if (!ri.ok) throw new Error(ri.msg || '读取题目失败');
      var batch = ri.data.items || [];
      for (var k = 0; k < batch.length; k++) out.push(shapeItem(batch[k]));
      if (batch.length < PAGE_SIZE) return out;
      page++;
    }
    throw new Error('这个项目的题目超过 ' + (MAX_PAGES * PAGE_SIZE) + ' 条，超出了一次加载的上限');
  }

  function boot(force) {
    if (loading && !force) return loading;
    loading = (async function () {
      lastError = '';

      /* =========================================================
       * 一次请求拉齐启动数据（2026-10-27 改造）
       * ---------------------------------------------------------
       * 原来：6 个项目逐个拉题 + goals + weekly + reviews = 16 个**串行**请求，
       *       实测 3.2MB / 6.3 秒。瓶颈是往返次数，不是字节数。
       * 现在：一个 /learn/boot。缓存命中时后端连 items 都不传（600KB / 1.7 秒）。
       *
       * ⚠️ 缓存只是加速，不是事实来源：
       *     · 指纹（stamp）由后端按「每个项目的 total + itemsVersion + status」算，
       *       改题 / 增删 / 归档都会让它变，所以不存在「改了题界面还是旧的」。
       *     · 任何一步失败（IndexedDB 不可用、缓存损坏、接口报错）都退回全量，
       *       绝不让缓存把页面挡住。
       * ========================================================= */
      var cached = null;
      try { cached = await root.LearnCache.get('snapshot'); } catch (e) { cached = null; }

      var t0 = Date.now();
      var rb = await root.API.boot((cached && cached.stamp) || '');
      if (!rb.ok) throw new Error(rb.msg || '启动加载失败');
      var d = rb.data || {};

      var projects;
      if (d.itemsChanged || !cached || !cached.raw) {
        /* 题目有变化（或第一次打开）：用后端给的，并把**原始数据**存下来。
           ⚠️ 存原始数据而不是 shapeItem 之后的对象：shapeItem 会现算 R（可提取度），
              那个值随「此刻」变化，存进缓存就等于存了一个必然过期的数。 */
        projects = (d.projects || []).map(function (p) {
          /* 归档项目传 null 而不是 []：要能区分「未加载」和「真的 0 题」，
             否则界面会把归档项目显示成 0 题，看起来像题被删了。 */
          return shapeProject(p, p.status === 'archived' ? null : (p.items || []).map(shapeItem));
        });
        try {
          await root.LearnCache.set('snapshot', { stamp: d.stamp, raw: d.projects, at: Date.now() });
        } catch (e) { /* 存不进去就每次都全量，功能不受影响 */ }
      } else {
        /* 题目没变：明细用缓存的，项目元信息（名称 / 计数 / 归档状态）用后端最新的。
           这样「改个项目名」也能立刻看到，不用等题目变动。 */
        projects = (d.projects || []).map(function (p) {
          if (p.status === 'archived') return shapeProject(p, null);
          var old = (cached.raw || []).filter(function (x) { return x._id === p._id; })[0];
          return shapeProject(p, (old && old.items) ? old.items.map(shapeItem) : null);
        });
      }

      /* -------- 复习明细：后端默认只给「今天」，不再全量 --------
         （2026-10-27 第五批）原来这里拿的是 400 天全部明细，1541 条 / 630KB，
         而其中绝大多数是**已经结束、不会再变**的历史 —— 每次开页都重传一遍，
         一年后会涨到 26MB。现在拆成两层：
           · REVIEWS：只装今天（+ 后端 reviewDays 指定的天数），用于「今天做了什么」
           · DAILY  ：天 × 项目 的汇总，所有历史统计都读它
         需要完整明细的只有统计页，它自己调 ensureReviews() 按需拉。 */
      var from = U.addDays(U.todayStr(), -400);
      var revAll = d.reviews || [];
      REVIEW_DAYS = Number(d.reviewDays) || 0;
      /* 上限只作防呆：后端一次最多给 2 万条，撞到就如实标记 truncated，
         让统计页说出来 —— 少给数据比假装完整安全。 */
      var REV_HARD_MAX = 20000;
      var revCut = revAll.length >= REV_HARD_MAX;
      REV_META = {
        count: revAll.length, max: REV_HARD_MAX, truncated: revCut,
        ms: Date.now() - t0, windowDays: REVIEW_DAYS, pages: 1, complete: !revCut,
        /* partial：明细没覆盖满 400 天 → 统计页必须先 ensureReviews 再算，
           否则拿几十条算出来的图会是「一片 0」，而且不报错 */
        partial: REVIEW_DAYS < 400
      };

      setList(PROJECTS, projects);
      setList(GOALS, (d.goals || []).map(shapeGoal));
      setMap(WEEKLY, (d.weekly || []).map(function (w) {
        return {
          weekStart: w.weekStart, keep: w.keep || '', problem: w.problem || '',
          try: w.tryNext || '', next: w.next || ''
        };
      }));
      setList(REVIEWS, revAll.map(shapeReview));
      setList(DAILY, d.daily || []);

      reindex();
      TODAY = U.todayStr();
      loaded = true;

      /* ---------- 日汇总自愈（后台跑，不阻塞渲染） ----------
         为什么需要：learn_daily 是 2026-10-27 才加的层，此前 1511 条明细都没有对应汇总。
         新环境、换库、或者汇总被误删时，这里会自动从明细重算一次。
         ⚠️ 节流用「上次尝试的时间戳」，**不是「做过一次就永不重做」**：
            第一版写的是 `getItem(KEY) → return`，一次失败就被永久钉死 ——
            当时后端有 bug（set 带 _id 全被拒），rebuild 返回 ok:true 但 rows:0，
            标记写成 done，于是之后每次开页都不再重试，界面永远是「0 行」，
            而代码看起来完全正常。现在：**只要汇总还是空的**，间隔 5 分钟就再试一次；
            真正有汇总了才写 'ready' 彻底不打扰（之后连读请求都不再发）。
         ⚠️ 老版本留下的 'done' / 'failed' 值不是数字，Number() 得 NaN → 视作「很久以前」，
            所以升级后会自动重试一次，不需要用户清 localStorage。 */
      (async function () {
        var KEY = 'learn.dailyHeal.v1';
        var RETRY_MS = 5 * 60 * 1000;
        try {
          var v = localStorage.getItem(KEY);
          if (v === 'ready') return;
          if (v && Date.now() - (Number(v) || 0) < RETRY_MS) return;
        } catch (e) { return; }
        try {
          var rd = await root.API.daily.list('', '', '');
          if (!rd.ok) return;
          var rows = (rd.data && rd.data.items) || [];
          if (rows.length) { try { localStorage.setItem(KEY, 'ready'); } catch (e) {} return; }
          if (!REVIEWS.length) return;
          try { localStorage.setItem(KEY, String(Date.now())); } catch (e) {}
          var rb = await root.API.daily.rebuild(from, U.todayStr());
          if (rb && rb.ok) {
            try { localStorage.setItem(KEY, 'ready'); } catch (e) {}
            /* 重建是在后台跑的，统计页的「数据层」卡可能已经先读过（读到 0 行或半截行数）。
               2026-10-27 实测：库里最终 15 行 · 9 天，界面却停在「7 行 · 4 天」——
               因为读的时候重建正好写到第 7 行。这里补一次刷新，让看到的和库里一致。 */
            try {
              if (String(location.hash || '').indexOf('stats') >= 0) root.Router.load();
            } catch (e) {}
          }
        } catch (e) { /* 自愈失败不影响任何使用：统计页有手动「重建」按钮兜底 */ }
      })();

      return { ok: true, counts: {
        projects: PROJECTS.length, reviews: REVIEWS.length, daily: DAILY.length,
        reviewDays: REVIEW_DAYS, goals: GOALS.length
      } };
    })().catch(function (e) {
      loading = null;
      lastError = e.message || String(e);
      throw e;
    });
    return loading;
  }

  /* =========================================================
   * 字段整形：后端字段名 → 原型里的字段名
   * ---------------------------------------------------------
   * ⚠️ 为什么不在后端直接改成前端的名字：
   *    后端是**长期资产**（数据要活很多年），前端是可替换的；
   *    让存储层的字段跟着某个前端版本的写法走，是本末倒置。
   *    映射只写在这一处，改前端不需要动数据。
   * ========================================================= */
  function shapeItem(it) {
    var o = {
      id: it._id, _id: it._id, rid: it.rid,
      /* ⚠️ projectId 必须带上：后端的 itemSanitize 把它当**必填**校验
         （一条题必须属于某个项目）。我第一版漏了它 —— 于是「编辑题库 → 保存」
         被后端一句「缺少 projectId」拒掉，而界面上只是弹个 toast，
         看起来像「保存了但没生效」，要查很久。由本文件末尾的页面自检抓到。
         addItem 里用 Object.assign 覆盖成目标项目，所以这里带上不会串项目。 */
      projectId: it.projectId || '',
      type: it.type, front: it.front || '', tags: it.tags || [],
      note: it.note || '', source: it.source || 'manual', srcId: it.srcId || '',
      /* FSRS 状态（camelCase 直接用，与 fsrs.js 的 cardOf 对齐） */
      due: it.due || null,
      fsrsDueAt: it.fsrsDueAt || '',
      stability: Number(it.stability) || 0,
      difficulty: Number(it.difficulty) || 0,
      state: Number(it.state) || 0,
      reps: Number(it.reps) || 0,
      lapses: Number(it.lapses) || 0,
      learningSteps: Number(it.learningSteps) || 0,
      lastReview: it.lastReview || null,
      /* lastIvl：上一次排出的间隔天数（2026-10-27 加）。
         ⚠️ 必须出现在这个白名单里 —— shapeItem 是**重建对象**而不是改原对象，
            漏一行字段就等于「写进去但读不回来」。本次差点踩：只改了 addReview
            的写入、没改这里，结果 lastIvl 每次刷新都被重置成 0，等于没做。 */
      lastIvl: Number(it.lastIvl) || 0,
      /* createdAt 保留下来：抽题的稳定兜底排序键要用它（见 derive.js 的 tieBreak） */
      createdAt: it.createdAt || '',
      lastReviewAt: it.lastReviewAt || ''
    };
    /* R 不存库：它是「此刻」的量，每次读的时候按 now 现算（存了必然过期） */
    o.r = root.LearnFSRS ? root.LearnFSRS.retrievabilityOf(o, new Date()) : 0;
    /* ⚠️ s / d 是给视图用的短名（原型里就是 `it.s` / `it.d`）。
       后端字段是 stability / difficulty（写全名，因为那是长期资产），
       短名只活在内存对象上 —— 这样 8 个视图一行都不用改。 */
    o.s = o.stability;
    o.d = o.difficulty;
    if (it.type === 'memory') { o.back = it.back || ''; o.maskType = it.maskType || 'full'; o.maskRange = it.maskRange; }
    if (it.type === 'choice') { o.options = it.options || []; o.answer = it.answer || []; o.multi = !!it.multi; o.explanation = it.explanation || ''; }
    if (it.type === 'fill') {
      /* ⚠️ 字段名映射：后端 `accept`（数组）↔ 视图 `answers`（数组）。
         一个空可以有多种合法写法（EV / 挣值），所以两边都是数组。
         这里做映射是为了让视图一行不用改 —— 视图是原型的，已经验证过。 */
      o.blanks = (it.blanks || []).map(function (b) {
        var acc = b && b.accept;
        return {
          answers: Array.isArray(acc) ? acc.slice() : (acc ? [acc] : ['']),
          hint: (b && b.hint) || ''
        };
      });
    }
    return o;
  }
  function shapeGoal(g) {
    return {
      id: g._id, _id: g._id,
      name: g.name, topic: g.topic || '总量', unit: g.unit || '题',
      total: Number(g.total) || 1, deadline: g.deadline || '',
      color: g.color || '#7FB069', obstacle: g.obstacle || '', plan: g.plan || '',
      linkedProject: g.linkedProject || '', archived: !!g.archived,
      createdAt: g.createdAt || ''
    };
  }

  /** 项目：后端字段 → 内存形状。items 由调用方给（列表接口不带题目明细）
     ⚠️ items === null 表示「这个项目的题目尚未加载」（归档项目就是这种），
        必须和「真的有 0 道题」区分开：界面上前者要显示「已归档 · N 题（点开加载）」，
        后者显示「0 题」。混成一个，会把「没加载」误报成「题丢了」。
     ⚠️ total / fresh 来自后端 count()，即使没加载明细也是准确的真数 ——
        归档项目卡片上的题数全靠它。 */
  function shapeProject(p, items) {
    var hasItems = items !== null && items !== undefined;
    return {
      id: p._id, _id: p._id,
      name: p.name || '', kind: p.kind || '', desc: p.desc || '',
      order: Number(p.order) || 0,
      status: p.status === 'archived' ? 'archived' : 'active',
      archivedAt: p.archivedAt || '',
      total: Number(p.total) || 0,
      fresh: Number(p.fresh) || 0,
      loaded: hasItems,
      items: hasItems ? items : []
    };
  }
  function shapeReview(r) {
    return {
      id: r._id, _id: r._id, rid: r.rid,
      itemId: r.itemId, projectId: r.projectId, type: r.type,
      result: r.result, fsrsRating: r.fsrsRating,
      responseTimeMs: Number(r.responseTimeMs) || 0,
      mode: r.mode || 'due', goalId: r.goalId || '', sessionId: r.sessionId || '',
      optionOrder: r.optionOrder || null,
      timestamp: r.timestamp, day: r.day
    };
  }

  /* =========================================================
   * 写：就地改内存 + 落库
   * ---------------------------------------------------------
   * 顺序是「先改内存再落库」：界面立刻响应（练习时不能卡一下才出下一题）。
   * 落库失败时**必须回滚内存并报错** —— 否则界面显示成功、库里没数据，
   * 而复习事件是唯一事实源，丢了就永远补不回来。
   * ========================================================= */
  function afterWrite(res, rollback, okMsg) {
    if (res.ok) { if (okMsg) U.toast(okMsg); return res; }
    if (rollback) { try { rollback(); } catch (e) { /* 回滚失败也别吞掉原始错误 */ } }
    var msg = res.msg || '保存失败';
    U.toast('⚠️ ' + msg + (res.network ? '（网络问题，改动未保存）' : ''));
    /* 401 单独抛出来，让外壳把界面切回登录页 */
    if (res.status === 401 || /登录态/.test(msg)) {
      var e = new Error(msg); e.code = 'auth'; throw e;
    }
    return res;
  }

  var Store = {
    PROJECTS: PROJECTS, GOALS: GOALS, REVIEWS: REVIEWS, WEEKLY: WEEKLY, DAILY: DAILY,
    MISTAKES: MISTAKES,
    mistakesLoaded: function () { return MISTAKES_LOADED; },
    revMeta: function () { return REV_META; },
    /* 当前明细覆盖的天数：视图据此判断「这批 reviews 够不够算统计」
       （0 = 只有今天；400 = 全窗口）。ensureReviews 成功后会被更新。 */
    reviewDays: function () { return REVIEW_DAYS; },
    today: today, boot: boot, item: item, project: project, reindex: reindex,
    isLoaded: function () { return loaded; },
    lastError: function () { return lastError; },
    shapeItem: shapeItem, shapeGoal: shapeGoal, shapeProject: shapeProject,
    /* 标记「内容有误」用的标签名 —— 练习页与编辑页都从这里取，改名只需改一处 */
    FLAG_TAG: FLAG_TAG,

    /* ---------- 项目 ---------- */
    /** 新建项目。等服务端返回 id 再入内存 —— 没有真实 id 的项目没法往里导题 */
    addProject: function (p) {
      return root.API.projects.add({ name: p.name, kind: p.kind, desc: p.desc, order: p.order || 0 })
        .then(function (res) {
          afterWrite(res, null, '项目已创建');
          if (!res.ok) return null;
          var local = shapeProject({ _id: res.data.id, name: p.name, kind: p.kind, desc: p.desc, order: p.order || 0 }, []);
          PROJECTS.push(local);
          return local;
        });
    },
    updateProject: function (id, p) {
      var cur = project(id);
      var prev = cur ? { name: cur.name, kind: cur.kind, desc: cur.desc } : null;
      if (cur) { cur.name = p.name; cur.kind = p.kind; cur.desc = p.desc; }
      return root.API.projects.update(id, { name: p.name, kind: p.kind, desc: p.desc, order: p.order || 0 })
        .then(function (res) {
          afterWrite(res, function () { if (cur && prev) Object.assign(cur, prev); }, '项目已保存');
          return res.ok;
        });
    },
    /**
     * 删项目。
     * ⚠️ 后端在「项目下还有题」时返回 409 拦一道，要 force 才真删 —— 这是刻意的：
     *    几百道题是花了工夫整理的，误点一下就陪葬不可接受。
     *    所以这里**不自动 force**，把决定权交回界面（让用户看到还有多少题）。
     */
    delProject: function (id, force) {
      var idx = PROJECTS.map(function (x) { return x.id; }).indexOf(id);
      var prev = idx >= 0 ? PROJECTS[idx] : null;
      return root.API.projects.del(id, force).then(function (res) {
        if (!res.ok && res.status === 409) return res;      /* 交给调用方决定要不要 force */
        if (res.ok && idx >= 0) PROJECTS.splice(idx, 1);
        afterWrite(res, function () { if (prev && idx >= 0) PROJECTS.splice(idx, 0, prev); }, '项目已删除');
        return res;
      });
    },

    /**
     * 按需把复习明细补全到最近 N 天（2026-10-27 第五批）。
     * ------------------------------------------------------------
     * 为什么需要：boot 现在只给「今天」的明细，而统计页要算保持曲线、遗忘恢复率、
     * 首次正确率、会话分析 —— 这几个**非逐条不可**，日汇总顶不了。
     *
     * 取舍（故意的，不是没想到）：统计页第一次打开仍然要等 1.5~3 秒。
     * 但那是「偶尔看一次」的页面，不该让每次开首页都为它付代价。
     *
     * ⚠️ 幂等：已经拉到 >= days 就直接返回，不重复请求。
     * ⚠️ 并发合并：pendingRevs 兜住连点。
     * ⚠️ 失败**不抛给视图**：明细拉不到就保持现状，视图靠 revMeta().partial
     *    判断要不要提示「本次统计只含今天」。宁可给一个标了范围的数，
     *    也不要把统计页整页打白。
     * ⚠️ 必须 desc 翻页 + 反转：事件流只会变长，用 asc 时一旦超过单页上限，
     *    拿到的是**最早**那批，最近的反而全丢（2026-10-16 踩过）。
     */
    ensureReviews: function (days) {
      days = Number(days) || 400;
      if (REVIEW_DAYS >= days && REVIEW_DAYS >= 0) return Promise.resolve(REVIEWS);
      if (pendingRevs) return pendingRevs;

      var p = (async function () {
        var to = U.todayStr();
        var from = U.addDays(to, -days);
        var PAGE = 1000, HARD = 20000, asked = 0, cut = false, t0 = Date.now();
        var all = [], seen = Object.create(null);
        while (all.length < HARD) {
          var rr = await root.API.reviews(from, to, PAGE, 'desc', asked);
          if (!rr.ok) throw new Error(rr.msg || '读取复习记录失败');
          var batch = (rr.data && rr.data.items) || [];
          asked += batch.length;
          for (var i = 0; i < batch.length; i++) {
            var b = batch[i];
            /* 按 rid 去重：翻页期间若有新复习写入，同一条会被挤到下一页开头 */
            var key = b.rid || b._id || (b.timestamp + '|' + b.itemId);
            if (seen[key]) continue;
            seen[key] = 1;
            all.push(b);
          }
          if (!(rr.data && rr.data.truncated)) break;
          if (all.length >= HARD) { cut = true; break; }
        }
        all.reverse();   /* desc → asc：derive.js 算连续天数/趋势依赖时间递增 */
        setList(REVIEWS, all.map(shapeReview));
        REVIEW_DAYS = days;
        REV_META = {
          count: REVIEWS.length, max: HARD, truncated: cut,
          ms: Date.now() - t0, windowDays: days,
          pages: Math.max(1, Math.ceil(asked / PAGE)),
          complete: !cut, partial: false
        };
        return REVIEWS;
      })();

      pendingRevs = p;
      p.then(function () { pendingRevs = null; }, function () { pendingRevs = null; });
      return p;
    },

    /**
     * 拉错题清单（2026-10-27 加）—— 服务端聚合，只回「哪道题错了几次」。
     * 每次进错题本都重拉：一次请求、几十 KB，换「刚错的题立刻出现」。
     * ⚠️ 失败不清空已有清单：宁可显示上一次的，也不要让页面变成「还没有错题」。
     */
    loadMistakes: function (days) {
      if (pendingMistakes) return pendingMistakes;
      var p = root.API.mistakes(days || 400).then(function (res) {
        if (!res.ok) throw new Error(res.msg || '读取错题清单失败');
        setList(MISTAKES, (res.data && res.data.items) || []);
        MISTAKES_LOADED = true;
        return MISTAKES;
      });
      pendingMistakes = p;
      p.then(function () { pendingMistakes = null; }, function () { pendingMistakes = null; });
      return p;
    },

    /**
     * 按需加载某个项目的题目明细（归档项目、或启动时被跳过的项目）。
     * 幂等 + 并发合并：同一个项目连点两次只会发一轮请求。
     * ⚠️ 加载完必须 reindex()：byItem 是「题 id → 题」的扁平索引，
     *    新题进来不重建，练习页按 id 找题会找不到（表现是抽到空题）。
     */
    loadItems: function (projectId) {
      var p = project(projectId);
      if (!p) return Promise.reject(new Error('项目不存在'));
      if (p.loaded) return Promise.resolve(p.items);
      if (pendingItems[projectId]) return pendingItems[projectId];
      pendingItems[projectId] = fetchAllItems(projectId).then(function (arr) {
        p.items = arr;
        p.loaded = true;
        delete pendingItems[projectId];
        reindex();
        return arr;
      }).catch(function (e) {
        delete pendingItems[projectId];
        throw e;
      });
      return pendingItems[projectId];
    },

    /** 归档 / 取消归档。数据一条不删，只改标记：下次开页起不再加载它的题目。 */
    archiveProject: function (id, archived) {
      var cur = project(id);
      var prev = cur ? { status: cur.status } : null;
      if (cur) cur.status = archived ? 'archived' : 'active';
      return root.API.projects.archive(id, archived).then(function (res) {
        afterWrite(res, function () { if (cur && prev) Object.assign(cur, prev); },
          archived ? '已归档：下次打开页面起不再加载它' : '已取消归档');
        return res.ok;
      });
    },

    /* ---------- 复习事件：唯一事实源 ---------- */
    /**
     * 写入一次复习。
     * @param ev {itemId, projectId, type, result, rating, ms, mode, goalId, sessionId, optionOrder}
     * @returns 事件对象（已本地入账并算好 FSRS 状态）
     */
    addReview: function (ev) {
      var it = byItem[ev.itemId];
      var now = new Date();
      var F = root.LearnFSRS;

      /* ① 先把 FSRS 算出来（唯一的算法实现，见 fsrs.js）—— 一个前端实现，不写第二遍 */
      var rating = F.ratingOf(ev.result, { rating: ev.rating });
      var g = F.grade(it, rating, now);

      /* ---------- 事件快照（2026-10-27 加） ----------
         ⚠️ 为什么要把 S/D/间隔再存一份进事件里，而不是只更新题目：
            FSRS 要训练**你自己的**参数（而不是用默认 w），需要每张卡的历史序列
            ——每次的 elapsed_days / rating / 复习前后的 S、D。而题目上的 S/D 会被
            下一次复习**覆盖**，一覆盖就永久丢失、无法回溯。Anki 的 revlog 从第一版
            起就是自包含快照（ease/ivl/lastIvl/factor/time/type 全存），就是这个道理。
            已有的 1511 条历史缺这些字段补不回来，但**从今天起不能再缺**。
         ⚠️ 取值时机：这里读的 it.* 还是**复习前**的值（g.state 尚未写回 it），
            正好就是「上次的间隔 / 距今多久」的来源。
         ⚠️ U.diffDays 只吃 YYYY-MM-DD，所以 lastAt 必须先 slice(0,10)。 */
      var lastAt = it && (it.lastReviewAt || it.lastReview);
      var elapsed = 0;
      if (lastAt) {
        var ed = U.diffDays(String(lastAt).slice(0, 10), F.dayOf(now));
        elapsed = ed > 0 ? ed : 0;
      }
      var ivl = Math.round(Number(g.intervalDays) || 0);
      var lastIvl = Number(it && it.lastIvl) || 0;

      var local = {
        id: U.uid('rev'), rid: U.uid('r'),
        itemId: ev.itemId, projectId: ev.projectId, type: ev.type || (it && it.type) || 'memory',
        result: ev.result, fsrsRating: rating,
        responseTimeMs: Number(ev.ms) || 0,
        mode: ev.mode || 'due', goalId: ev.goalId || '', sessionId: ev.sessionId || '',
        optionOrder: ev.optionOrder || null,
        /* 训练原料四件套 + 复习后状态快照 */
        elapsed: elapsed, ivl: ivl, lastIvl: lastIvl,
        s: Number(g.state.stability) || 0, d: Number(g.state.difficulty) || 0,
        state: Number(g.state.state) || 0, reps: Number(g.state.reps) || 0,
        timestamp: F.stampOf(now), day: F.dayOf(now)
      };

      /* ② 就地更新题目的 FSRS 状态（界面上的 S/D/R 与抽题队列立刻跟着变） */
      var prev = null;
      if (it) {
        prev = { due: it.due, fsrsDueAt: it.fsrsDueAt, stability: it.stability, difficulty: it.difficulty,
          state: it.state, reps: it.reps, lapses: it.lapses, learningSteps: it.learningSteps,
          lastReview: it.lastReview, lastReviewAt: it.lastReviewAt, lastIvl: it.lastIvl,
          r: it.r, s: it.s, d: it.d };
        Object.keys(g.state).forEach(function (k) { it[k] = g.state[k]; });
        it.lastIvl = ivl;         /* 本次间隔 → 下次复习时它就是 lastIvl */
        it.r = g.r;
        it.s = it.stability;      /* 短名同步，视图读的是 it.s / it.d */
        it.d = it.difficulty;
      }
      REVIEWS.push(local);

      /* ③ 落库（异步，不阻塞界面） */
      root.API.review({
        itemId: local.itemId, projectId: local.projectId, type: local.type,
        result: local.result, responseTimeMs: local.responseTimeMs,
        mode: local.mode, goalId: local.goalId, sessionId: local.sessionId,
        optionOrder: local.optionOrder, fsrsRating: local.fsrsRating,
        /* 事件快照：后端只做范围钳制后原样落库，不参与任何服务端判断 */
        elapsed: local.elapsed, ivl: local.ivl, lastIvl: local.lastIvl,
        s: local.s, d: local.d, state: local.state, reps: local.reps,
        /* lastIvl 也要写回题目，否则下次复习拿不到「上次隔了多久」 */
        fsrs: Object.assign({}, g.state, { lastIvl: ivl })
      }).then(function (res) {
        afterWrite(res, function () {
          /* 回滚：内存里这条事件与状态都要撤回，否则统计会算上一条不存在的记录 */
          var i = REVIEWS.indexOf(local);
          if (i >= 0) REVIEWS.splice(i, 1);
          if (it && prev) Object.keys(prev).forEach(function (k) { it[k] = prev[k]; });
        }, '');
      });

      return local;
    },

    /* ---------- 目标 ---------- */
    addGoal: function (g) {
      var local = root.Store.shapeGoal(Object.assign({ _id: g.id }, g));
      GOALS.push(local);
      root.API.goals.add(stripGoal(g)).then(function (res) {
        afterWrite(res, function () {
          var i = GOALS.indexOf(local); if (i >= 0) GOALS.splice(i, 1);
        }, '目标已创建');
      });
      return local;
    },
    updateGoal: function (id, g) {
      var cur = GOALS.filter(function (x) { return x.id === id; })[0];
      var prev = cur ? Object.assign({}, cur) : null;
      if (cur) Object.assign(cur, root.Store.shapeGoal(Object.assign({ _id: id }, g)));
      root.API.goals.update(id, stripGoal(g)).then(function (res) {
        afterWrite(res, function () { if (cur && prev) Object.assign(cur, prev); }, '目标已保存');
      });
    },
    delGoal: function (id) {
      var idx = GOALS.map(function (x) { return x.id; }).indexOf(id);
      var prev = idx >= 0 ? GOALS[idx] : null;
      if (idx >= 0) GOALS.splice(idx, 1);
      root.API.goals.del(id).then(function (res) {
        afterWrite(res, function () { if (prev) GOALS.splice(idx, 0, prev); }, '目标已删除');
      });
    },
    /* 归档 / 取消归档：内存先改（界面立刻响应），落库失败再回滚。
       ⚠️ 返回 promise 是有意的：视图要能在**失败回滚之后**再渲染一次，
          否则界面停在「已归档」的样子，而库里其实没变 —— 这种不一致最难发现。
       （2026-10-28：用户点了两次归档都「没反应」，根因就是界面完全不读 archived） */
    archiveGoal: function (id) {
      var cur = GOALS.filter(function (x) { return x.id === id; })[0];
      if (cur) cur.archived = true;
      return root.API.goals.archive(id).then(function (res) {
        afterWrite(res, function () { if (cur) cur.archived = false; }, '目标已归档（不是删除）');
      });
    },
    unarchiveGoal: function (id) {
      var cur = GOALS.filter(function (x) { return x.id === id; })[0];
      var prev = cur ? !!cur.archived : false;
      if (cur) cur.archived = false;
      return root.API.goals.unarchive(id).then(function (res) {
        afterWrite(res, function () { if (cur) cur.archived = prev; }, '已取消归档，回到进行中');
      });
    },

    /* ---------- 题目 ---------- */
    addItem: function (projectId, item) {
      /* 新增题目没有「立刻要看到」的强需求（练习页会重新取队列），
         所以这里**等服务端返回 id 后再入内存** —— 拿不到真实 _id 的题没法编辑/删除。 */
      return root.API.items.add(Object.assign({}, stripItem(item), { projectId: projectId })).then(function (res) {
        afterWrite(res, null, '题目已保存');
        if (!res.ok) return null;
        var p = project(projectId);
        var it = shapeItem(Object.assign({ _id: res.data.id, projectId: projectId }, stripItem(item)));
        if (p) p.items.push(it);
        byItem[it.id] = it;
        return it;
      });
    },
    updateItem: function (item) {
      var prev = {
        front: item.front, note: item.note, tags: (item.tags || []).slice(),
        back: item.back, maskType: item.maskType, options: (item.options || []).slice(),
        answer: (item.answer || []).slice(), multi: item.multi, explanation: item.explanation,
        blanks: JSON.parse(JSON.stringify(item.blanks || []))
      };
      return root.API.items.update(item.id, stripItem(item)).then(function (res) {
        afterWrite(res, function () { Object.assign(item, prev); }, '题目已保存');
        return res.ok;
      });
    },
    delItem: function (item) {
      var p = project(item.projectId) || PROJECTS.filter(function (x) {
        return (x.items || []).some(function (y) { return y.id === item.id; });
      })[0];
      var idx = p ? p.items.indexOf(item) : -1;
      if (idx >= 0) p.items.splice(idx, 1);
      delete byItem[item.id];
      return root.API.items.del(item.id).then(function (res) {
        afterWrite(res, function () { if (idx >= 0) p.items.splice(idx, 0, item); byItem[item.id] = item; }, '题目已删除');
        return res.ok;
      });
    },

    /* ---------- 每周复盘（形状与原型一致：WEEKLY[weekStart] = {...}） ---------- */
    saveWeekly: function (weekStart, doc) {
      var prev = WEEKLY[weekStart] ? Object.assign({}, WEEKLY[weekStart]) : null;
      var next = {
        weekStart: weekStart, keep: doc.keep || '', problem: doc.problem || '',
        try: doc.try || '', next: doc.next || ''
      };
      WEEKLY[weekStart] = next;
      return root.API.weekly.save({
        weekStart: weekStart, keep: next.keep, problem: next.problem,
        tryNext: next['try'], next: next.next
      }).then(function (res) {
        afterWrite(res, function () {
          if (prev) WEEKLY[weekStart] = prev; else delete WEEKLY[weekStart];
        }, '复盘已保存');
        return res.ok;
      });
    },
    delWeekly: function (weekStart) {
      var prev = WEEKLY[weekStart];
      delete WEEKLY[weekStart];
      /* 后端没有「删复盘」的接口（一周一条、幂等覆盖；要清空就写空内容）——
         所以这里只清内存并提示，不假装落库成功。 */
      U.toast('已清空本周内容（点「保存复盘」才会写库）');
      return prev;
    }
  };

  /* 后端字段：只发它认得的（多余的会被忽略，但少发会让必填校验失败） */
  function stripItem(it) {
    var o = {
      type: it.type, tags: it.tags || [], note: it.note || '',
      front: String(it.front == null ? '' : it.front).trim()
    };
    /* 后端必填：条目的归属项目（见 shapeItem 的说明） */
    if (it.projectId) o.projectId = it.projectId;
    if (it.source && it.source !== 'manual') o.source = it.source;   /* manual 是默认值，不必发 */
    if (it.type === 'memory') { o.back = it.back; o.maskType = it.maskType; }
    if (it.type === 'choice') {
      o.options = it.options; o.answer = it.answer; o.explanation = it.explanation || '';
    }
    if (it.type === 'fill') {
      /* 视图的 `answers` → 后端的 `accept`（数组进、数组出，见 shapeItem 的说明） */
      o.blanks = (it.blanks || []).map(function (b) {
        var list = (b && (b.answers || b.accept)) || [];
        if (!Array.isArray(list)) list = list ? [list] : [];
        return { accept: list, hint: (b && b.hint) || '' };
      });
    }
    return o;
  }
  function stripGoal(g) {
    return {
      name: g.name, topic: g.topic, unit: g.unit, total: g.total,
      deadline: g.deadline, color: g.color, obstacle: g.obstacle || '',
      plan: g.plan || '', linkedProject: g.linkedProject || ''
    };
  }

  root.Store = Store;
})(window);
