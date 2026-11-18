/* ============================================================
   视图 · 开始练习
   ------------------------------------------------------------
   交互全部沿用用户已确认的版本（2026-10-15 / 10-16）：
     · 记忆题：遮罩默认开、4 档评分常驻、点档自动揭晓、可改选
     · 选择题：单选点选即判；多选保留提交
     · 填空题：提交；多空按「全对才算对」，并显示「N 空对了 M 空」
     · 「下一题」常驻，未作答时是「跳过」（＝不会这道题，记 Again）
     · 练习中显示 S / D / R
     · Markdown 笔记
   抽题：纯优先级 + 少给不补足（已掌握的不入队）
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router, Store = root.Store;

  var BANKS = [
    { type: 'memory', name: '记忆题', ico: '🃏', hint: '自评记住程度 · 遮罩默认开' },
    { type: 'choice', name: '选择题', ico: '☑️', hint: '单选点选即判 · 多选需提交' },
    { type: 'fill',   name: '填空题', ico: '✏️', hint: '输入答案后提交' }
  ];
  function bankOf(t) { for (var i = 0; i < BANKS.length; i++) if (BANKS[i].type === t) return BANKS[i]; return null; }

  /* ---------- 标签（按分类练）----------
     为什么要加：印尼语那 1731 道题分在 32 个分类里，以前只能「整库随机抽」，
     等于把「语言学习该按主题推进」这件事整个跳过了（2026-10-23）。
     口径：it.tags 是数组，一道题挂多个标签时每个标签都能抽到它。 */
  function tagsOf(it) { return (it.tags || []).filter(Boolean); }
  function hasTag(it, t) { return tagsOf(it).indexOf(t) !== -1; }

  /* 每个标签有多少道题，按题量倒序（题量相同按名排序，保证顺序稳定，不随刷新跳动） */
  function countTags(items) {
    var map = {}, order = [];
    items.forEach(function (it) {
      tagsOf(it).forEach(function (t) {
        if (!map[t]) { map[t] = { tag: t, n: 0 }; order.push(t); }
        map[t].n++;
      });
    });
    return order.map(function (t) { return map[t]; })
      .sort(function (a, b) { return b.n - a.n || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0); });
  }

  /* 分类 chip 的展开状态：印尼语有 32 个分类，全铺出来会把「题量＋开始」挤到屏幕外。
     ⚠️ 选中的分类永远会显示（见 renderSetup），否则会出现「被筛着但看不见筛选项」的死角。 */
  var tagExpanded = false;

  /* 某个题库在「当前分类」下的题；分类已被删光时退回整个题库 */
  function itemsOfBank(project, bank, tag) {
    var all = ((project && project.items) || []).filter(function (i) { return i.type === bank; });
    return tag ? all.filter(function (i) { return hasTag(i, tag); }) : all;
  }

  /* ============================================================
     用「一批指定题目」开一轮 + 中断续做
     ------------------------------------------------------------
     为什么要这一层（2026-10-23）：
       · 错题本「就练这些」要的是**指定 id 的一批题**，不是「按题库抽」
       · 练习进度以前只在内存里，刷新 / 切页 / 关浏览器就没了
         （作答记录是即时入库的，丢的只是「练到第几题」）
     做法：题号清单与进度都放 localStorage，路由只带 `?seed=1`。
       ⚠️ 不把 100 多个 id 塞进 hash —— URL 会长得没法看，
          也没法判断「刷新回来的这一轮」是不是同一轮。
     ============================================================ */
  var SEED_KEY = 'learn.seed.v1';
  var RUN_KEY = 'learn.run.v1';
  var RUN_KEEP_MS = 24 * 3600 * 1000;   /* 超过一天不再提示续做：隔天该按 FSRS 重新排 */

  function lsGet(k) { try { return localStorage.getItem(k) || ''; } catch (e) { return ''; } }
  function lsSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* 隐私模式可能禁用 */ } }
  function lsDel(k) { try { localStorage.removeItem(k); } catch (e) { /* 同上 */ } }
  function lsJson(k) { try { return JSON.parse(lsGet(k) || 'null'); } catch (e) { return null; } }

  function itemsByIds(ids) {
    return (ids || []).map(function (id) {
      var hit = DB.findItem(id);
      return hit ? hit.item : null;
    }).filter(Boolean);
  }

  /* 进度只在「练到中途」时才有意义：第 0 题＝还没开始，最后＝已经做完 */
  function saveRun() {
    if (S.stage !== 'run' || !S.queue.length) return;
    lsSet(RUN_KEY, JSON.stringify({
      ids: S.queue.map(function (i) { return i.id; }),
      idx: S.idx, at: Date.now(), round: S.round || 1,
      sessionStart: S.sessionStart,
      bank: S.bank || '', tag: S.tag || '', seed: S.seed || []
    }));
  }
  function clearRun() { lsDel(RUN_KEY); }

  /** 读回可续做的进度；过期 / 有题被删 / 没开始或已做完 → null（并顺手清掉） */
  function loadRun() {
    var r = lsJson(RUN_KEY);
    if (!r || !r.ids || !r.ids.length) return null;
    if (Date.now() - (r.at || 0) > RUN_KEEP_MS) { clearRun(); return null; }
    var items = itemsByIds(r.ids);
    if (items.length !== r.ids.length) { clearRun(); return null; }
    if (!(r.idx > 0) || r.idx >= items.length) { clearRun(); return null; }
    return { raw: r, items: items };
  }

  function timeAgo(ts) {
    var m = Math.round((Date.now() - (ts || 0)) / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    var h = Math.round(m / 60);
    if (h < 24) return h + ' 小时前';
    return Math.round(h / 24) + ' 天前';
  }

  /** 从别处带一批题直接开练（错题本「就练这些」） */
  function launch(ids) {
    var list = (ids || []).filter(Boolean);
    if (!list.length) { U.toast('没有可以练的题'); return; }
    lsSet(SEED_KEY, JSON.stringify({ ids: list, at: Date.now() }));
    /* ⚠️ 必须清掉 _lastQ：上一轮也可能就是从 seed=1 进来的，hash 一模一样，
       不清的话 applyQuery 会以「query 没变」短路，结果页/旧队列原地不动。 */
    S.stage = 'setup';
    S._lastQ = null;
    /* 如果人已经停在 seed 那条 hash 上，改 hash 不会触发事件 —— 直接重渲染 */
    if (/seed=1/.test(String(location.hash || ''))) Router.load();
    else Router.go('practice', 'seed=1');
  }

  /** 真正开一轮：普通练习、指定题、续做三路都从这里落地 */
  function beginRun(items, opt) {
    var o = opt || {};
    S.queue = items;
    S.idx = o.idx || 0;
    S.recs = [];
    S.sessionStart = o.sessionStart || Date.now();
    S.sessionId = U.uid('sess');
    S.round = o.round || 1;
    S.seed = o.seed || [];
    S.stage = 'run';
    saveRun();
    Router.load();
  }

  /* 会话状态（不落库 —— 用户已定 B5）
     ⚠️ _lastQ 的作用：只有在 query **变化**时才重置阶段。
        否则「下一题」调用 Router.load() 会把进行中的练习打回选题页。 */
  var S = {
    stage: 'setup',      // setup | run | result
    project: null, bank: null, want: 20,
    tag: '',             /* 按分类练：'' = 整个题库 */
    queue: [], idx: 0, sessionId: '',
    judged: false, answered: false, picked: [], order: [],
    recs: [], sessionStart: 0, itemStart: 0, extra: 0,
    round: 1,            /* 第几轮：1 是正常一轮，2+ 是「再练没记住的」 */
    _lastQ: null
  };

  /* 清会话状态但**保留** _lastQ —— applyQuery 内部用这个。
     ⚠️ 这两个必须分开：如果 applyQuery 调 reset()，而 reset() 又清 _lastQ，
        那记忆刚写下就被抹掉 → 每次渲染都重新应用 → 会话永远起不来。 */
  function resetSession() {
    S.stage = 'setup'; S.bank = null; S.want = 20; S.tag = '';
    S.queue = []; S.idx = 0; S.recs = []; S.judged = false; S.answered = false;
    S.picked = []; S.order = []; S.extra = 0; S.sessionId = ''; S.round = 1;
  }

  /* 对外/测试用的完整重置：连 _lastQ 一起清，让下次 applyQuery 必定生效 */
  function reset() { resetSession(); S._lastQ = null; }

  /* 回选题页：顺带摘掉 `?seed=1`，否则刷新会莫名其妙又开一轮（题单已作废） */
  function toSetup() {
    S.stage = 'setup';
    S.seed = [];
    lsDel(SEED_KEY);
    if (/(^|[?&])seed=/.test(String(location.hash || ''))) Router.go('practice');
    else Router.load();
  }

  function applyQuery(q) {
    var key = q ? JSON.stringify(q) : '';
    if (key === S._lastQ) return;      // query 没变 → 保持当前阶段（浏览器后退能续上会话）
    resetSession();
    S._lastQ = key;

    /* query 变了 → 开新的一次「准备练习」流程 */
    if (q && q.project) {
      var hit = DB.PROJECTS.filter(function (p) { return p.id === q.project; })[0];
      if (hit) S.project = hit;
    }
    if (q && q.bank) S.bank = q.bank;
    /* 路由带 tag 就能直接分享/收藏「只练食物类」这种入口 */
    if (q && q.tag) S.tag = q.tag;

    /* ?seed=1：从「错题本就练这些」进来。题目清单在 localStorage（见 launch） */
    if (q && q.seed) {
      var sd = lsJson(SEED_KEY);
      var ids = (sd && sd.ids) || [];
      var items = itemsByIds(ids);
      if (!ids.length || !items.length) {
        lsDel(SEED_KEY);
        U.toast('这批题的清单已失效，请重新选择');
        /* 落回选题页（不 return 一个空队列，否则会卡在"练一道就结束"） */
      } else {
        var hit0 = DB.findItem(items[0].id);
        if (hit0 && hit0.project) S.project = hit0.project;
        /* 刷新回来时如果还是同一轮，接着上次的题号；否则从第 1 题起 */
        var saved = lsJson(RUN_KEY);
        var same = saved && saved.ids && saved.ids.length === ids.length &&
          saved.ids.every(function (x, i) { return x === ids[i]; });
        var at = (same && saved.idx > 0 && saved.idx < items.length) ? saved.idx : 0;
        S.queue = items;
        S.idx = at;
        S.recs = [];
        S.sessionStart = (same && saved.sessionStart) || Date.now();
        S.sessionId = U.uid('sess');
        S.round = (same && saved.round) || 1;
        S.seed = ids.slice();
        S.stage = 'run';
        saveRun();
        return;              /* stage 已是 run，render() 会接住 */
      }
    }

    if (!S.project || S.project.status === 'archived') S.project = usableProjects()[0];
  }

  /* 可练的项目（2026-10-27 加）——
     ⚠️ 归档项目的题目**没有加载进内存**（见 store.js 的 boot），
        如果让它们出现在选题器里，用户点了会看到一个「0 题」的题库，
        像是数据坏了。所以抽题入口一律走这个函数。 */
  function usableProjects() {
    return DB.PROJECTS.filter(function (p) { return p.status !== 'archived'; });
  }

  function render(box, q) {
    applyQuery(q);
    if (!S.project || S.project.status === 'archived') S.project = usableProjects()[0];

    if (S.stage === 'run') renderRun(box);
    else if (S.stage === 'result') renderResult(box);
    else renderSetup(box);
  }

  /* ============================================================
     一、准备阶段：选项目 / 选题库 / 选题量
     ============================================================ */
  function renderSetup(box) {
    box.appendChild(U.el('h1', 'page-title', '✍️ 开始练习'));
    box.appendChild(U.el('p', 'page-subtitle', '选项目 → 选题库 → 选分类 → 选题量。算法按「已到期 → 新题 → 偏弱」抽取，不足就给这么多，不拿已掌握的凑数'));

    /* 中断续做：上次那一轮还没做完（刷新 / 切页 / 关浏览器都算）
       ⚠️ 只提示、不自动跳进去 —— 自动进可能正好打断"我今天想练别的"的意图。 */
    var pending = loadRun();
    if (pending) {
      var r0 = pending.raw;
      var rc = U.el('section', 'card');
      rc.style.borderColor = 'var(--brand-primary)';
      rc.innerHTML = '<h2>↩️ 继续上次那一轮？</h2>' +
        '<p class="meta">上次练到第 <b>' + (r0.idx + 1) + ' / ' + pending.items.length + '</b> 题（' +
        timeAgo(r0.at) + '）。已经答过的题都已入库，续做只是接着往下走。</p>';
      var pr = U.el('div', 'btn-row');
      var pgo = U.el('button', 'btn btn-primary', '继续（从第 ' + (r0.idx + 1) + ' 题）');
      pgo.onclick = function () {
        var hit = DB.findItem(pending.items[0].id);
        if (hit && hit.project) S.project = hit.project;
        S.bank = r0.bank || null;
        S.tag = r0.tag || '';
        beginRun(pending.items, {
          idx: r0.idx, sessionStart: r0.sessionStart,
          round: r0.round, seed: r0.seed || []
        });
      };
      pr.appendChild(pgo);
      var pd = U.el('button', 'btn btn-ghost', '不要了，重新选');
      pd.onclick = function () { clearRun(); toSetup(); };
      pr.appendChild(pd);
      rc.appendChild(pr);
      box.appendChild(rc);
    }

    /* 1 选项目 */
    var c1 = U.el('section', 'card');
    c1.innerHTML = '<h2>1️⃣ 选择项目</h2>';
    var chips = U.el('div', 'chip-row');
    usableProjects().forEach(function (p) {
      var ch = U.el('span', 'chip' + (S.project && S.project.id === p.id ? ' on' : ''), U.esc(p.name));
      ch.onclick = function () { S.project = p; S.bank = null; S.tag = ''; Router.load(); };
      chips.appendChild(ch);
    });
    c1.appendChild(chips);
    box.appendChild(c1);

    if (!S.project) return;

    /* 2 选题库 */
    var c2 = U.el('section', 'card');
    c2.innerHTML = '<h2>2️⃣ 选择题库</h2><p class="meta">' + U.esc(S.project.desc) + '</p>';
    BANKS.forEach(function (b) {
      var items = S.project.items.filter(function (i) { return i.type === b.type; });
      var cls = DB.classify(items);
      var core = DB.drawCore(items).length;
      var d = U.el('div', 'todo' + (items.length ? ' clickable' : ''));
      if (S.bank === b.type) {
        d.style.background = 'var(--bg-brand-soft)';
        d.style.borderRadius = 'var(--radius-md)';
      }
      var avg = items.length ? items.reduce(function (s, i) { return s + i.r; }, 0) / items.length : 0;
      d.innerHTML =
        '<div class="left">' +
          '<span style="font-size:20px;flex:none">' + b.ico + '</span>' +
          '<div style="min-width:0">' +
            '<div style="font-weight:600">' + b.name + ' <span class="hint-inline">' + b.hint + '</span></div>' +
            '<div class="hint-inline">' +
              (items.length
                ? items.length + ' 道 · 平均掌握 ' + U.pct(avg) + '% · 该练 ' + core + ' 道'
                : '这个题库还没有题') +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div class="right">' +
          (items.length
            ? '<span class="pill warn">到期 ' + cls.due.length + '</span>' +
              '<span class="pill blue">新题 ' + cls.neu.length + '</span>' +
              '<span class="pill grey">已掌握 ' + cls.solid.length + '</span>'
            : '<span class="pill grey">空</span>') +
        '</div>';
      if (items.length) {
        d.onclick = function () { S.bank = b.type; Router.load(); };
      }
      c2.appendChild(d);
    });
    box.appendChild(c2);

    if (!S.bank) return;

    /* 3️⃣ 按分类练
       ⚠️ 只在「这个题库真的分了类」时出现 —— 软考那种整库一个标签的项目不该多一行按钮。
       但已经带着 tag 进来时**必须**显示，否则被筛着却没地方取消（死角）。 */
    var bankItems = itemsOfBank(S.project, S.bank, '');
    var tstats = countTags(bankItems);
    var tagAlive = !S.tag || tstats.some(function (t) { return t.tag === S.tag; });
    if (!tagAlive) S.tag = '';        /* 分类已被改掉/删掉 → 自动退回全部，不留空列表 */
    if (tstats.length > 1 || S.tag) {
      var c25 = U.el('section', 'card');
      c25.innerHTML = '<h2>3️⃣ 按分类练（可选）</h2>' +
        '<p class="meta">不选就是整个题库一起抽；选了只在该分类里抽。分类来自题目自己的标签。</p>';
      var tr = U.el('div', 'chip-row');
      var allChip = U.el('span', 'chip' + (S.tag ? '' : ' on'), '全部（' + bankItems.length + '）');
      allChip.onclick = function () { S.tag = ''; Router.load(); };
      tr.appendChild(allChip);
      var TAG_SHOW = 12;
      var shownTags = (tagExpanded || S.tag) ? tstats : tstats.slice(0, TAG_SHOW);
      shownTags.forEach(function (t) {
        var ch = U.el('span', 'chip' + (S.tag === t.tag ? ' on' : ''), U.esc(t.tag) + ' ' + t.n);
        ch.onclick = function () { S.tag = t.tag; Router.load(); };
        tr.appendChild(ch);
      });
      if (tstats.length > TAG_SHOW) {
        var more = U.el('span', 'chip', tagExpanded ? '收起' : '展开全部（' + tstats.length + ' 个分类）');
        more.onclick = function () { tagExpanded = !tagExpanded; Router.load(); };
        tr.appendChild(more);
      }
      c25.appendChild(tr);
      box.appendChild(c25);
    }

    /* 4 选题量 */
    var items = itemsOfBank(S.project, S.bank, S.tag);
    var core = DB.drawCore(items);
    var cls = DB.classify(items);

    var c3 = U.el('section', 'card');
    c3.innerHTML = '<h2>4️⃣ 本次练习题量</h2>' +
      (S.tag ? '<p class="meta">当前分类：<b>' + U.esc(S.tag) + '</b>（' + items.length + ' 道）</p>' : '');

    var presets = U.el('div', 'chip-row');
    presets.style.marginBottom = 'var(--space-3)';
    [10, 20, 30, 50, 100].forEach(function (v) {
      var ch = U.el('span', 'chip' + (S.want === v ? ' on' : '') + (v > items.length ? ' dis' : ''), String(v));
      if (v <= items.length) ch.onclick = function () { S.want = v; Router.load(); };
      presets.appendChild(ch);
    });
    var allCh = U.el('span', 'chip' + (S.want === 'all' ? ' on' : ''), '全部该练（' + core.length + '）');
    allCh.onclick = function () { S.want = 'all'; Router.load(); };
    presets.appendChild(allCh);
    c3.appendChild(presets);

    var want = (S.want === 'all') ? core.length : S.want;
    var give = Math.min(want, core.length);
    var hint = U.el('div', 'hint');
    var parts = [];
    if (cls.due.length) parts.push('到期 ' + cls.due.length);
    if (cls.neu.length) parts.push('新题 ' + cls.neu.length);
    if (cls.weak.length) parts.push('偏弱 ' + cls.weak.length);
    hint.innerHTML = '按优先级抽：<b>已到期 → 新题 → 偏弱</b>。' +
      (parts.length ? '池子：' + parts.join('、') + '。' : '') +
      (core.length <= want
        ? ' <b style="color:var(--danger)">该练的只有 ' + core.length + ' 道，不足 ' + want + ' —— 本次就给这 ' + core.length + ' 道（不拿已掌握的凑数）。</b>'
        : ' 本次从 ' + core.length + ' 道里抽 ' + want + ' 道。');
    c3.appendChild(hint);

    var row = U.el('div', 'btn-row');
    var start = U.el('button', 'btn btn-primary', core.length ? '开始练习（' + give + ' 道）' : '这个题库暂时没有该练的题');
    start.disabled = !core.length;
    start.onclick = startPractice;
    row.appendChild(start);

    var edit = U.el('button', 'btn btn-ghost', '编辑题库');
    edit.onclick = function () { Router.go('projects', 'project=' + S.project.id + '&bank=' + S.bank + '&edit=1'); };
    row.appendChild(edit);

    var imp = U.el('button', 'btn btn-ghost', '导入题目');
    /* 同上：占位 toast 已过期，导入器在数据页用着，这里预设当前项目 */
    imp.onclick = function () { root.Import.open(S.project); };
    row.appendChild(imp);
    c3.appendChild(row);

    box.appendChild(c3);
  }

  /* ============================================================
     二、练习中
     ============================================================ */
  function startPractice() {
    /* 指定题会话（错题本「就练这些」）没有题库/题量概念：
       「再练一组」＝把同一批题原样再来一遍（重新按当前 S/D/R 排）。 */
    if (S.seed && S.seed.length) {
      var again = itemsByIds(S.seed);
      if (!again.length) { U.toast('这些题已经不在题库里了'); return; }
      beginRun(again, { seed: S.seed.slice(), round: 1 });
      return;
    }
    var items = itemsOfBank(S.project, S.bank, S.tag);
    var core = DB.drawCore(items);
    if (!core.length) { U.toast('这个题库暂时没有该练的题'); return; }
    var want = (S.want === 'all') ? core.length : S.want;
    S.queue = core.slice(0, want);
    S.idx = 0; S.recs = []; S.sessionStart = Date.now();
    S.sessionId = U.uid('sess');   /* 会话不落库，但事件带 id（见数据契约） */
    S.round = 1;
    S.seed = [];
    S.stage = 'run';
    saveRun();
    Router.load();
  }

  /* ---------- 本轮没记住的（二轮收敛）----------
     来源：印尼语页的「再背没记住的」。区别是它只做当轮循环，
     这里**同步 FSRS** —— 因为我们的自评本来就是 FSRS 评分，
     当轮再练一次会把「没记住」的题按 Again 排到明天，
     明天它自己就该回来，不依赖用户记得点这个按钮。

     口径（与结果页一致）：跳过 = 不会 = 没记住；自评 1/2 也算没记住；
     选择题、填空题答错同理。 */
  function missedItems() {
    var seen = {}, list = [];
    S.recs.forEach(function (r) {
      if (r.correct && !r.skipped) return;
      if (seen[r.itemId]) return;
      seen[r.itemId] = 1;
      var hit = DB.findItem(r.itemId);
      if (hit && hit.item) list.push(hit.item);
    });
    return list;
  }

  function roundAgain() {
    var list = missedItems();
    if (!list.length) { U.toast('这一轮没有需要重练的题'); return; }
    /* ⚠️ 只换队列，**不动 stage 之外的东西**：项目/题库/题量都沿用，
       否则「再练没记住的」会跳回选题页，等于让用户重新选一遍。 */
    S.queue = list;
    S.idx = 0;
    S.recs = [];
    S.sessionStart = Date.now();
    S.sessionId = U.uid('sess');
    S.round = (S.round || 1) + 1;
    S.stage = 'run';
    saveRun();
    Router.load();
  }

  function current() { return S.queue[S.idx]; }

  function renderRun(box) {
    var it = current();
    if (!it) { S.stage = 'result'; Router.load(); return; }
    /* ⚠️⚠️ 这一行会清空判分状态 —— 也就是「**任何内容更新都不要调 Router.load()**」的原因：
       重渲染会把正在做的这道题变回「未作答」（2026-10-16 的真实 bug：存笔记 / 标记有误 /
       问 AI 存笔记 三条路都会撞上）。内容更新请用 syncNoteUI() / syncFlagUI() 就地刷新。
       换题（goNext）走这里是**对的**，所以不能简单删掉。 */
    S.judged = false; S.answered = false; S.picked = []; S.order = [];
    /* ⚠️ itemStart **只在换题时**设：它决定「每题耗时」的起点。
       无条件重设的话，任何一次重渲染都会把计时清零 → 耗时不声不响地变短
       （比判分状态丢失更隐蔽：判分丢了看得见，计时丢了只是数字变小）。 */
    if (S._timedItemId !== it.id) { S.itemStart = Date.now(); S._timedItemId = it.id; }

    /* 顶部进度 */
    var n = S.queue.length;
    var top = U.el('div', 'practice-top');
    top.innerHTML =
      '<span>' + (S.idx + 1) + ' / ' + n +
        (S.tag ? '　<span class="pill blue">' + U.esc(S.tag) + '</span>' : '') +
        (S.round > 1 ? '　<span class="pill warn">第 ' + S.round + ' 轮·重练</span>' : '') + '</span>' +
      '<span class="bar thin" style="flex:1"><i style="width:' + Math.round(S.idx / n * 100) + '%"></i></span>' +
      '<span id="pTimer" class="num">0:00</span>' +
      '<button class="btn btn-ghost btn-sm" id="pQuit">退出</button>';
    box.appendChild(top);
    top.querySelector('#pQuit').onclick = function () {
      if (!confirm('退出本次练习？已作答的记录会保留，但这一轮的进度不会保留。')) return;
      clearRun();
      toSetup();
    };

    /* 题干卡 */
    var qc = U.el('div', 'qcard');
    var meta = U.el('div', 'qmeta');
    meta.innerHTML = '<span class="qtype">' + bankOf(it.type).name + '</span>' +
      (it.tags || []).map(function (t) { return '<span class="tag">' + U.esc(t) + '</span>'; }).join('') +
      '<span style="flex:1"></span>' + sdrHtml(it);
    qc.appendChild(meta);

    var body = U.el('div');
    qc.appendChild(body);
    CUR_BODY = body;              /* 判定横幅要插在底部栏**之前**，这里明确引用，不靠 DOM 反查 */
    if (it.type === 'memory') renderMemory(it, body);
    if (it.type === 'choice') renderChoice(it, body);
    if (it.type === 'fill') renderFill(it, body);

    renderFooter(it, body);
    box.appendChild(qc);

    tick();
  }

  /* 当前题目的内容容器（判定横幅与笔记块都插到这里） */
  var CUR_BODY = null;
  function verdict(html, ok) {
    var v = U.el('div', 'verdict ' + (ok ? 'ok' : 'bad'), html);
    if (CUR_BODY) CUR_BODY.appendChild(v);
    return v;
  }

  /* S / D / R 三元组（用户要求练习中也显示） */
  function sdrHtml(it) {
    var cls = it.r < .4 ? 'r-low' : it.r >= .7 ? 'r-hi' : 'r-mid';
    return '<span class="sdr ' + cls + '" title="R 现在还记得的概率 · S 记忆能撑多少天 · D 这题对你多难（1~10，越高越难）">' +
      '<b>R</b>' + U.pct(it.r) + '%　<b>S</b>' + it.s + '天　<b>D</b>' + it.d + '</span>';
  }

  /* ---------- 朗读（js/speech.js）----------
     只在「这段文字真能读」时挂按钮：纯中文的题干不挂（SRS 里大多数题都不需要），
     语言类项目（印尼语 / 英语句子）自动就有了 —— 判断交给 Speech.worth，不在这里写死。 */
  function speechOpt() {
    return { projectName: S.project ? S.project.name : '' };
  }
  function speakInto(host, text) {
    if (!root.Speech || !root.Speech.worth(text)) return null;
    var b = root.Speech.button(text, speechOpt());
    b.style.marginLeft = '10px';
    b.style.verticalAlign = 'middle';
    host.appendChild(b);
    return b;
  }

  /* 「问 AI」要带上的上下文 —— 全部是库里**已经有**的东西，
     不需要问用户也不消耗任何额度：
       · 我选了哪些（选择题）—— ⚠️ 选项是**乱序展示**的（renderChoice 里 shuffle），
         所以要把原始下标 + 展示顺序一起给出去，由 aiask.js 换算成字母；
         只传下标会让 AI 拿到一个对不上题面的选项，而这种错很难看出来。
       · 我填了什么（填空题）
       · 我自评了几档（记忆题）
       · 项目名 / 题库名 —— AI 知道「这是软考真题」比什么都不知道讲得准 */
  function aiCtx(it) {
    var ctx = {
      meta: {
        projectName: S.project ? S.project.name : '',
        bankName: (bankOf(S.bank) || {}).name || ''
      },
      onSaved: function () { syncNoteUI(it); }
    };
    if (it.type === 'choice') {
      ctx.myPicks = S.picked.slice();
      ctx.myOrder = S.order.slice();
    }
    if (it.type === 'fill') {
      ctx.myTexts = (it.blanks || []).map(function (b, i) {
        var el = U.$('bk' + i);
        return el ? el.value : '';
      });
    }
    for (var i = S.recs.length - 1; i >= 0; i--) {
      if (S.recs[i].itemId === it.id && S.recs[i].fsrsRating) { ctx.rating = S.recs[i].fsrsRating; break; }
    }
    return ctx;
  }

  /* ============================================================
     就地刷新（⚠️ 关键：**不要用 Router.load()**）
     ------------------------------------------------------------
     `renderRun` 一进来就把 `S.judged / S.answered / S.picked` 清空（换题时要清，
     但**重渲染也会清**），所以任何 `Router.load()` 都会把正在做的这道题变回「未作答」——
     存完笔记回来发现题要重做，手机上尤其烦（用户 2026-10-16 报的第 2 个 bug）。
     这里只改**需要变的那几处**：底部按钮文案 + 卡片里的笔记块 / 标记按钮文案。
     Store.updateItem 自己**不会**触发重渲染（它只写库 + toast），所以这样就够了。
     ============================================================ */
  function syncNoteUI(it) {
    var btn = U.$('noteBtn');
    if (btn) btn.textContent = (it.note && it.note.trim()) ? '查看 / 编辑笔记' : '＋ 记录笔记';
    if (!CUR_BODY) return;
    var old = CUR_BODY.querySelector('.note');
    if (old) old.remove();
    if (it.note && it.note.trim()) appendNoteBlock(it, CUR_BODY);
  }
  function syncFlagUI(it) {
    var b = U.$('flagBtn'); if (!b) return;
    var flagged = (it.tags || []).indexOf(Store.FLAG_TAG) >= 0;
    b.textContent = flagged ? '⚑ 已标有误' : '⚑ 标为有误';
    b.title = flagged ? '点一下取消这个标记' : '内容有错/过时？标记后在编辑页按标签筛出来改';
  }
  /** 卡片里的笔记块（渲染时与就地刷新时共用同一份，避免两处走样） */
  function appendNoteBlock(it, body) {
    var nb = U.el('div', 'note');
    nb.innerHTML = '<div class="nh">📝 我的笔记<span class="sp"></span>' +
      '<button id="noteEdit2">编辑</button></div><div class="md">' + U.md(it.note) + '</div>';
    body.appendChild(nb);
    nb.querySelector('#noteEdit2').onclick = function () { openNote(it, null); };
    return nb;
  }

  /* ---------- 底部常驻栏 ---------- */
  function renderFooter(it, body) {
    var bar = U.el('div', 'qfootbar');
    var noteBtn = U.el('button', 'btn btn-ghost btn-sm',
      (it.note && it.note.trim()) ? '查看 / 编辑笔记' : '＋ 记录笔记');
    noteBtn.id = 'noteBtn';
    noteBtn.onclick = function () { openNote(it, null); };
    bar.appendChild(noteBtn);

    /* ⚑ 标记「内容有误」——本质就是**切换一个标签**（`Store.FLAG_TAG`）。
       为什么不做独立字段：题目本来就有标签系统，编辑页也已经有按标签筛选的下拉，
       复用它等于零成本拿到「筛出所有有误的题」，后端一行不用改。
       ⚠️ 标记后**不要 Router.load()**。这里原来那句注释写着「会话在 query 没变时会保留，
       所以不会把题打回选题页」—— 阶段是对的，但**判分状态会丢**（renderRun 一进来就清），
       于是标记完这道题变回「未作答」。已改成就地刷新（syncFlagUI）。 */
    var flagged = (it.tags || []).indexOf(Store.FLAG_TAG) >= 0;
    var flagBtn = U.el('button', 'btn btn-ghost btn-sm', flagged ? '⚑ 已标有误' : '⚑ 标为有误');
    flagBtn.id = 'flagBtn';
    flagBtn.title = flagged ? '点一下取消这个标记' : '内容有错/过时？标记后在编辑页按标签筛出来改';
    flagBtn.onclick = function () {
      var tags = (it.tags || []).slice();
      var k = tags.indexOf(Store.FLAG_TAG);
      if (k >= 0) tags.splice(k, 1); else tags.push(Store.FLAG_TAG);
      it.tags = tags;
      Store.updateItem(it).then(function (ok) {
        if (!ok) return;                       /* afterWrite 已经把提示与回滚做了 */
        U.toast(k >= 0 ? '已取消标记' : '已标记「内容有误」—— 去编辑页按标签筛它');
        syncFlagUI(it);        /* ⚠️ 不 Router.load()：那会把这道题变回「未作答」 */
      });
    };
    bar.appendChild(flagBtn);

    /* 📋 问 AI —— 把这道题拼成一段能直接粘给元宝的提问。
       为什么不只是「复制题干」：AI 拿不到**我选了哪个**、**这题我错了几次**，
       而这两条恰恰是「讲得对不对症」的关键；截图更差（连选项都截不全）。
       ⚠️ 不调任何模型接口、不花钱、不用配 key —— 中间的「问」用户在元宝里完成。
          自动化留到以后（见 js/aiask.js 头部注释）。 */
    var askBtn = U.el('button', 'btn btn-ghost btn-sm', '📋 问 AI 讲这题');
    askBtn.id = 'askBtn';
    askBtn.title = '生成一段提问 → 复制给元宝 → 把回答粘回来存成笔记（不花钱）';
    askBtn.onclick = function () { root.AskAI.open(it, aiCtx(it)); };
    bar.appendChild(askBtn);

    var hint = U.el('span', 'hint-inline');
    hint.id = 'footState';
    bar.appendChild(hint);
    var sp = U.el('span', 'sp');
    sp.style.flex = '1';
    bar.appendChild(sp);

    var next = U.el('button', 'btn', '跳过');
    next.id = 'nextBtn';
    next.onclick = goNext;
    bar.appendChild(next);
    body.appendChild(bar);

    if (it.note && it.note.trim()) appendNoteBlock(it, body);
    syncFooter();
  }

  function syncFooter() {
    var btn = U.$('nextBtn'); if (!btn) return;
    var hint = U.$('footState');
    if (S.answered) {
      btn.textContent = (S.idx + 1 >= S.queue.length) ? '看结果 →' : '下一题 →';
      btn.className = 'btn btn-primary';
      if (hint) hint.textContent = '';
    } else {
      btn.textContent = '跳过';
      btn.className = 'btn';
      if (hint) hint.textContent = '未作答点「跳过」＝ 不会这道题';
    }
  }

  /* 把本次会话里未落库的作答写进复习事件流。
     ⚠️ 这是「目标进度自动更新」的关键一环：写成事件后，
        目标页的进度/连续天数、统计页的各项指标会立刻跟着变 —— 不需要任何手动打卡。
     ⚠️ 只在**离开这道题**时 flush，这样「改选」不会重复计数。 */
  function flushPending() {
    S.recs.forEach(function (rec) {
      if (rec._flushed || !rec.result) return;
      DB.addReview({
        itemId: rec.itemId, projectId: S.project ? S.project.id : '', type: rec.type,
        result: rec.result, fsrsRating: rec.fsrsRating,
        ms: rec.ms, mode: rec.mode,
        sessionId: S.sessionId
      });
      rec._flushed = true;
    });
  }

  function goNext() {
    var it = current();
    if (it && !S.answered) {
      S.recs.push({
        itemId: it.id, type: it.type, stem: it.front,
        result: 'skipped', fsrsRating: 1, correct: false, skipped: true,
        ms: Date.now() - S.itemStart, order: S.order.slice(), mode: 'extra'
      });
    }
    flushPending();                  /* ← 离开本题时才写事件 */
    S.idx++;
    saveRun();                       /* 进度落盘：刷新 / 切页回来能接着做 */
    Router.load();
  }

  /* ---------- 记忆题 ---------- */
  function renderMemory(it, body) {
    /* ⚠️ 题干/答案走 U.md（不是 U.esc）——用户题库里 AI 生成的内容大量用
       表格与嵌套列表，纯转义会把 `| 活动 | 工期 |` 和 `**图**` 原样显示出来。
       U.md 内部是「先 esc 再套行内格式」，所以不会引入 XSS。 */
    var q = U.el('div', 'qstem center', U.md(it.front));
    speakInto(q, it.front);
    body.appendChild(q);

    var ans = U.el('div', 'qanswer');
    ans.innerHTML = '<span class="lbl">答案</span><span id="backTx"></span>';
    body.appendChild(ans);
    var backTx = ans.querySelector('#backTx');
    var backSpk = null;              /* 答案的朗读按钮：**揭开之后**才挂，否则等于念给你听 */

    var useHalf = it.maskType === 'half';
    var maskOn = true;
    var ml = U.el('div', 'masknote');
    function paint() {
      if (!maskOn) {
        backTx.innerHTML = U.md(it.back);
        if (ml) ml.textContent = '已揭开 —— 需要的话点「遮罩」可重新盖上';
        if (!backSpk && root.Speech && root.Speech.worth(it.back)) {
          backSpk = root.Speech.button(it.back, speechOpt());
          backSpk.style.marginLeft = '8px';
          ans.appendChild(backSpk);
        }
        return;
      }
      if (useHalf) {
        var t = String(it.back), cut = Math.floor(t.length / 2);
        backTx.innerHTML = U.esc(t.slice(0, cut)) + '<span class="mask" id="mk">' + U.esc(t.slice(cut)) + '</span>';
      } else {
        backTx.innerHTML = '<span class="mask" id="mk" style="padding:0 6px">' + U.md(it.back) + '</span>';
      }
      var mk = backTx.querySelector('#mk');
      if (mk) mk.onclick = function () { maskOn = false; paint(); };
      if (ml) ml.textContent = '遮罩已开' + (useHalf ? '（盖住后半段）' : '（盖住整段答案）') + ' —— 点墨块可揭开';
    }
    paint();
    body.appendChild(ml);

    body.appendChild(U.el('div', 'ratelabel', '你觉得刚才回忆起来了吗？选一档，答案会自动揭晓'));

    var RATES = [
      { r: 1, t: '没记住', d: '完全想不起来' },
      { r: 2, t: '有点印象', d: '想了一会儿才想起' },
      { r: 3, t: '记住了', d: '顺利想起' },
      { r: 4, t: '太简单', d: '一眼就会' }
    ];
    var wrap = U.el('div', 'rates');
    RATES.forEach(function (x) {
      var b = U.el('button', 'rate', '<div>' + x.t + '</div><small>' + x.d + '</small>');
      b.onclick = function () {
        Array.prototype.forEach.call(wrap.children, function (c) { c.classList.toggle('picked', c === b); });
        maskOn = false; paint();
        ml.textContent = '已揭晓 —— 答对了吗？可以改选上面的档位';
        S.answered = true;
        var rec = pickRec(it);
        rec.result = x.r >= 3 ? 'remembered' : 'forgot';
        rec.fsrsRating = x.r;
        rec.correct = x.r >= 3;
        rec.skipped = false;
        syncFooter();
      };
      wrap.appendChild(b);
    });
    body.appendChild(wrap);
  }

  /* 同题可改选 → 复用同一条记录。
     ⚠️ 这个函数**只在三个判分点被调用**（选择题判定 / 填空题判定 / 记忆题点档），
        也就是"用户真的作答了那一刻"——所以在这里记耗时是**唯一正确的时机**。
     ⚠️⚠️ 2026-10-17 修的 bug：原来 `ms: 0` 写死，而 `ms` 只在「跳过」那条分支里被赋过值
        （goNext 里 `ms: Date.now() - S.itemStart`）—— 于是**答对/答错的题耗时永远是 0**，
        158 条真实记录里 88 条是 0。后果是统计页所有时间类数字全是错的：
        用户看到「每题平均 2 秒」还以为自己刷得快，其实是
        「70 道跳过题的耗时 ÷ 158 道」摊出来的假数。
        修法：创建记录时就把「从本题开始到现在」记下来（改选复用旧记录 → 保留**首次**作答的耗时，
        这是更合理的语义：改选是纠正，不是又想了很久）。 */
  function pickRec(it) {
    for (var i = S.recs.length - 1; i >= 0; i--) {
      if (S.recs[i].itemId === it.id && S.recs[i]._open) return S.recs[i];
    }
    var rec = { itemId: it.id, type: it.type, stem: it.front, result: '', fsrsRating: 0,
      correct: false, skipped: false,
      ms: S.itemStart ? Math.max(0, Date.now() - S.itemStart) : 0,
      order: [], mode: 'due', _open: true };
    S.recs.push(rec);
    return rec;
  }

  /* ---------- 选择题 ---------- */
  function renderChoice(it, body) {
    var isMulti = it.multi === true;
    var order = U.shuffle(it.options.map(function (_, i) { return i; }));
    S.order = order;

    var lead = U.el('div', 'hint-inline');
    lead.style.marginBottom = '8px';
    lead.textContent = isMulti ? '多选 · 选好后点提交' : '单选 · 点选项直接判定';
    body.appendChild(lead);
    var chStem = U.el('div', 'qstem', U.md(it.front));
    speakInto(chStem, it.front);
    body.appendChild(chStem);

    var opts = U.el('div', 'opts');
    var holder = U.el('div');
    var submitBtn = null;

    order.forEach(function (orig, vis) {
      var b = U.el('button', 'opt');
      b.setAttribute('data-orig', orig);
      /* 选项只走**行内**格式（粗体/代码）：块级（表格、列表）会把选项按钮撑变形，
         而选项本来就该是一行短文本 */
      b.innerHTML = '<span class="k">' + String.fromCharCode(65 + vis) + '</span><span>' +
        U.mdInline(U.esc(it.options[orig])) + '</span>';
      b.onclick = function () {
        if (S.judged) return;
        if (isMulti) {
          var i = S.picked.indexOf(orig);
          if (i >= 0) S.picked.splice(i, 1); else S.picked.push(orig);
          Array.prototype.forEach.call(opts.children, function (c) {
            c.classList.toggle('on', S.picked.indexOf(Number(c.getAttribute('data-orig'))) >= 0);
          });
          if (submitBtn) submitBtn.disabled = S.picked.length === 0;
        } else {
          S.picked = [orig];
          Array.prototype.forEach.call(opts.children, function (c) {
            c.classList.toggle('on', Number(c.getAttribute('data-orig')) === orig);
          });
          judgeChoice(it, opts);      /* 单选：立即判定 */
        }
      };
      opts.appendChild(b);
    });
    body.appendChild(opts);
    body.appendChild(holder);

    if (isMulti) {
      submitBtn = U.el('button', 'btn btn-primary', '提交');
      /* 给个 id：键盘的 Enter 在多选题上要"提交"而不是"跳过"，靠它定位 */
      submitBtn.id = 'choiceSubmit';
      submitBtn.disabled = true;
      submitBtn.style.marginTop = 'var(--space-4)';
      submitBtn.onclick = function () { judgeChoice(it, opts); };
      holder.appendChild(submitBtn);
    }
  }

  function judgeChoice(it, opts) {
    if (S.judged) return;
    S.judged = true;
    var holder = opts.nextElementSibling;
    var sb = holder && holder.querySelector ? holder.querySelector('button') : null;
    if (sb) sb.style.display = 'none';

    var ok = it.answer.slice().sort().join(',') === S.picked.slice().sort().join(',');
    Array.prototype.forEach.call(opts.children, function (c) {
      var orig = Number(c.getAttribute('data-orig'));
      var should = it.answer.indexOf(orig) >= 0;
      var chose = S.picked.indexOf(orig) >= 0;
      c.classList.remove('on');
      c.classList.add('locked');
      if (should) c.classList.add('right');
      else if (chose) c.classList.add('wrong');
    });

    verdict((ok ? '✓ 答对了' : '✗ 答错了') +
      (it.explanation ? '<span class="exp">' + U.mdInline(U.esc(it.explanation)) + '</span>' : ''), ok);

    S.answered = true;
    var rec = pickRec(it);
    rec.result = ok ? 'correct' : 'wrong';
    rec.fsrsRating = ok ? 3 : 1;
    rec.correct = ok; rec.skipped = false; rec.order = S.order.slice();
    syncFooter();
  }

  /* ---------- 填空题 ---------- */
  function renderFill(it, body) {
    var fStem = U.el('div', 'qstem', U.md(it.front));
    speakInto(fStem, it.front);
    body.appendChild(fStem);

    var wrap = U.el('div', 'blanks');
    it.blanks.forEach(function (bk, i) {
      var d = U.el('div', 'blank');
      d.innerHTML = '<label>空格 ' + (i + 1) + '</label><input type="text" id="bk' + i + '" autocomplete="off" placeholder="输入答案…">';
      wrap.appendChild(d);
    });
    body.appendChild(wrap);

    var holder = U.el('div');
    var submitBtn = U.el('button', 'btn btn-primary', '提交');
    submitBtn.style.marginTop = 'var(--space-4)';
    submitBtn.onclick = function () { judgeFill(it, submitBtn); };
    holder.appendChild(submitBtn);
    body.appendChild(holder);

    var first = U.$('bk0'); if (first) first.focus();
    Array.prototype.forEach.call(wrap.querySelectorAll('input'), function (inp) {
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); if (!S.judged) judgeFill(it, submitBtn); }
      });
    });
  }

  function judgeFill(it, submitBtn) {
    if (S.judged) return;
    S.judged = true;
    submitBtn.style.display = 'none';
    var allOk = true, okCount = 0;
    it.blanks.forEach(function (bk, i) {
      var inp = U.$('bk' + i);
      var ok = bk.answers.some(function (a) { return U.norm(a) === U.norm(inp.value); });
      inp.classList.add(ok ? 'right' : 'wrong');
      inp.disabled = true;
      if (ok) okCount++; else allOk = false;
      var s = U.el('div', 'bans' + (ok ? '' : ' bad'));
      s.innerHTML = (ok ? '✓ 正确' : '✗ 应为：<b>' + U.mdInline(U.esc(bk.answers[0])) + '</b>') +
        (bk.answers.length > 1 ? ' <span class="hint-inline">（也可：' + U.mdInline(U.esc(bk.answers.slice(1).join(' / '))) + '）</span>' : '');
      inp.parentNode.appendChild(s);
    });

    var total = it.blanks.length;
    verdict((allOk ? '✓ 全部正确' : '✗ 答错了') +
      (total > 1
        ? '<span class="exp">' + total + ' 空对了 ' + okCount + ' 空' + (allOk ? '' : '（判分按「全对才算对」，本次算错）') + '</span>'
        : '<span class="exp">判分按「全对才算对」。</span>') +
      (it.explanation ? '<span class="exp">' + U.mdInline(U.esc(it.explanation)) + '</span>' : ''), allOk);

    S.answered = true;
    var rec = pickRec(it);
    rec.result = allOk ? 'correct' : 'wrong';
    rec.fsrsRating = allOk ? 3 : 1;
    rec.correct = allOk; rec.skipped = false;
    syncFooter();
  }

  /* ============================================================
     三、结果
     ============================================================ */
  function renderResult(box) {
    flushPending();                /* 最后一题也要落库 */
    clearRun();                    /* 这一轮结束了，不该再提示"继续上次" */
    /* 指定题会话结束后把 hash 上的 ?seed=1 抹掉：
       不抹的话，在结果页刷新会拿旧题单**重新开一轮**（题单还在 localStorage）。
       ⚠️ 用 replaceState 而不是 Router.go —— 它不触发 hashchange，结果页不会被顶掉。 */
    if (S.seed && S.seed.length) {
      lsDel(SEED_KEY);
      try { history.replaceState(null, '', location.pathname + location.search + '#practice'); } catch (e) { /* 老浏览器 */ }
    }
    var answered = S.recs.filter(function (r) { return !r.skipped; });
    var right = answered.filter(function (r) { return r.correct; }).length;
    var wrong = answered.length - right;
    var skip = S.recs.length - answered.length;
    var acc = answered.length ? Math.round(right / answered.length * 100) : 0;

    box.appendChild(U.el('h1', 'page-title', '练习结果'));

    var sc = U.el('div', 'score');
    sc.innerHTML = '<div class="p">' + acc + '%</div><div class="l">本次正确率（不含跳过）</div>';
    box.appendChild(sc);

    var g = U.el('div', 'grid c4');
    [['作答', answered.length], ['答错', wrong], ['跳过（＝不会）', skip],
     ['用时', U.mmss(Date.now() - S.sessionStart)]].forEach(function (x) {
      var c = U.el('div', 'card');
      c.style.marginBottom = '0';
      c.innerHTML = '<div class="hint-inline">' + x[0] + '</div><div class="big-num" style="font-size:24px">' + x[1] + '</div>';
      g.appendChild(c);
    });
    box.appendChild(g);

    /* 二轮收敛的判据只算一次：hint 文案与按钮都要用它 */
    var missed = missedItems();

    box.appendChild(U.el('p', 'hint',
      '跳过的题按「没记住」记入复习记录（＝不会这道题）。每题的下一组到期时间由 FSRS 按各自的自评分单独算。' +
      (missed.length ? '　本轮有 <b>' + missed.length + '</b> 题没记住 —— 直接点上面的「再练没记住的」走第二轮，不用等明天。' : '')));

    var listCard = U.el('section', 'card');
    listCard.innerHTML = '<h2>答题明细</h2>';
    S.recs.forEach(function (a) {
      var hit = DB.findItem(a.itemId);
      var it = hit ? hit.item : {};
      var cls = a.skipped ? 'skp' : (a.correct ? 'ok' : 'bad');
      var mk = a.skipped ? '–' : (a.correct ? '✓' : '✗');
      var how;
      if (a.skipped) how = '跳过（＝不会）';
      else if (it.type === 'memory') how = '自评：' + ['', '没记住', '有点印象', '记住了', '太简单'][a.fsrsRating];
      else how = a.correct ? '答对' : '答错';
      var d = U.el('div', 'resitem');
      d.innerHTML = '<span class="mk ' + cls + '">' + mk + '</span>' +
        '<span class="tx"><div>' + U.esc(String(a.stem).slice(0, 60)) + '</div>' +
        '<div class="a">' + how + ' · 用时 ' + U.mmss(a.ms) +
        ((it.note && it.note.trim()) ? ' · 📝 有笔记' : '') + '</div></span>';
      /* 结果页也留朗读：语言类项目「过一遍读不出来的词」才是收尾动作 */
      var tx0 = d.querySelector('.tx > div');
      if (tx0 && root.Speech && root.Speech.worth(a.stem)) {
        var sb = root.Speech.button(a.stem, speechOpt());
        sb.style.marginLeft = '8px';
        sb.style.width = '24px';
        sb.style.height = '24px';
        tx0.appendChild(sb);
      }
      listCard.appendChild(d);
    });
    box.appendChild(listCard);

    var row = U.el('div', 'btn-row');
    /* 二轮收敛：只在还有「没记住」的题时出现 —— 全对时不给这个按钮，
       因为「全对还让你再练一遍」会让这一轮的成就感失效。 */
    if (missed.length) {
      var redo = U.el('button', 'btn btn-accent', '🔁 再练没记住的（' + missed.length + ' 题）');
      redo.onclick = roundAgain;
      row.appendChild(redo);
    }
    var again = U.el('button', 'btn btn-primary', '再练一组');
    again.onclick = startPractice;
    row.appendChild(again);
    var back = U.el('button', 'btn btn-ghost', '返回选题');
    back.onclick = toSetup;
    row.appendChild(back);
    var home = U.el('button', 'btn btn-ghost', '回今日台');
    home.onclick = function () { reset(); Router.go('dashboard'); };
    row.appendChild(home);
    box.appendChild(row);
  }

  /* ============================================================
     四、笔记（Markdown）
     ============================================================ */
  function openNote(it, onSaved) {
    var m = U.modal({ title: '记录笔记' });
    var editing = true;
    var ta = U.el('textarea', 'textarea mono');
    ta.rows = 10;
    ta.value = it.note || '';
    ta.placeholder = '支持 Markdown：\n**加粗**  *斜体*  `代码`\n- 列表\n> 引用\n[链接](url)';
    var view = U.el('div', 'note');
    view.style.display = 'none';
    view.innerHTML = '<div class="nh">预览</div><div class="md"></div>';

    m.body.appendChild(ta);
    m.body.appendChild(U.el('div', 'hint', '这条笔记会在<b>每次</b>练到这道题时显示 —— 不管答对答错。'));
    m.body.appendChild(view);

    var pv = U.el('button', 'btn btn-ghost', '预览');
    pv.onclick = function () {
      editing = !editing;
      ta.style.display = editing ? '' : 'none';
      view.style.display = editing ? 'none' : '';
      pv.textContent = editing ? '预览' : '编辑';
      if (!editing) view.querySelector('.md').innerHTML = U.md(ta.value);
    };
    m.foot.innerHTML = '<span class="sp"></span>';
    m.foot.appendChild(pv);
    var cancel = U.el('button', 'btn btn-ghost', '取消');
    cancel.onclick = m.close;
    m.foot.appendChild(cancel);
    var save = U.el('button', 'btn btn-primary', '保存笔记');
    save.onclick = function () {
      it.note = ta.value;
      m.close();
      /* 笔记属于题目，走和「编辑题库」同一个写入口 —— 不另开一条写路径 */
      Store.updateItem(it);
      /* ⚠️ 这里原来调 Router.load() —— 它会重渲染整张卡，而 renderRun 一进来就把
         判分状态清空，于是「存个笔记回来发现题要重做」。
         改成就地刷新：只更新底部按钮文案 + 卡片里的笔记块。 */
      syncNoteUI(it);
      if (onSaved) onSaved();
    };
    m.foot.appendChild(save);
    ta.focus();
  }

  /* ---------- 计时 ---------- */
  var timer = null;
  function tick() {
    if (timer) clearInterval(timer);
    timer = setInterval(function () {
      var e = U.$('pTimer');
      if (!e || S.stage !== 'run') { clearInterval(timer); return; }
      e.textContent = U.mmss(Date.now() - S.sessionStart);
    }, 500);
  }

  /* ---------- 键盘 ---------- */
  /* ============================================================
     键盘操作（2026-10-20 用户要的：刷题全程不碰鼠标）
     ------------------------------------------------------------
     键位（**全部复用现有按钮的 click，不新增任何判分路径**）：
       1-9   选择题 → 选「屏幕上第 N 个」选项（多选＝切换选中）
       1-4   记忆题 → 第 N 个评分档
       空格   记忆题 → 揭遮罩（遮罩已揭开时什么都不做）
       Enter  多选未判分 → 提交；其余情况已作答 → 下一题
       →      未作答 → 跳过（＝不会这道题）；已作答 → 下一题
       ←      不做 —— 这个库没有「上一题」（#prevBtn 从来没实现过），
              留空比假装有一个更安全
     ⚠️ Enter 在多选、还没选任何选项时**故意不做事**：
        否则按一下就把这题记成「跳过」，等于替用户判了「不会」。

     ⚠️⚠️ 用户的硬性要求：**在笔记框/任何输入框里打字时，数字键和方向键绝不能选题或翻题。**
        所以「能不能接管」这道判定比快捷键本身更重要，五道闸一道都不能少：
          ① 不在练习的答题阶段 → 不管（选题页、结果页按数字没道理有反应）
          ② 有弹窗（`.modal`）打开 → 不管（笔记框、问 AI、导入器、批量管理全在弹窗里）
          ③ 事件目标**或当前焦点**是输入类元素（input/textarea/select/contenteditable）
             → 不管。双重判断是故意的：手一抖点掉焦点、或将来加了富文本编辑器，都不至于误触
          ④ 带 Ctrl/Cmd/Alt、输入法组字中（e.isComposing / keyCode 229）、按住不放的
             重复事件（e.repeat）→ 不管
          ⑤ 数字超过选项数/评分档数 → 不管（按 7 但只有 4 个选项，不该有任何反应）
        ★ ④ 里的 `e.repeat` 尤其关键：**按住 → 不放会连续翻题**，
          每一题都会被记成「跳过」＝不会这道题 —— 那是**写库**操作，不是界面跳一下。
     ============================================================ */
  function kbBlocked(e) {
    if (S.stage !== 'run') return true;
    if (document.querySelector('.modal')) return true;
    var isInput = function (el) {
      var tag = String((el && el.tagName) || '').toLowerCase();
      return tag === 'input' || tag === 'textarea' || tag === 'select' || !!(el && el.isContentEditable);
    };
    if (isInput(e.target) || isInput(document.activeElement)) return true;
    if (e.ctrlKey || e.metaKey || e.altKey) return true;
    if (e.isComposing || e.keyCode === 229) return true;
    if (e.repeat) return true;
    return false;
  }

  document.addEventListener('keydown', function (e) {
    if (kbBlocked(e)) return;
    var it = current(); if (!it) return;

    /* ---- 数字键 ---- */
    var num = /^[1-9]$/.test(e.key) ? Number(e.key) : 0;
    if (num) {
      if (it.type === 'choice') {
        /* ⚠️ 按的是「屏幕上的第 N 个」，**不是原始下标** —— 选项是乱序展示的（S.order）。
           直接拿 num-1 当选项下标的话，用户按 2 会选中一个题面上对不上的选项。 */
        var orig = (S.order || [])[num - 1];
        if (orig == null) return;                       /* 没有第 N 个选项 → 不响应 */
        var btn = document.querySelector('.opts .opt[data-orig="' + orig + '"]');
        if (btn) { btn.click(); e.preventDefault(); }   /* 单选会自动判分，多选只切换 */
        return;
      }
      if (it.type === 'memory') {
        var bs = document.querySelectorAll('.rates .rate');
        var b = bs[num - 1];
        if (b) { b.click(); e.preventDefault(); }
        return;
      }
      return;                                            /* 填空题没有数字快捷键 */
    }

    /* ---- 空格：记忆题揭遮罩（#mk 只在「还盖着」时存在，所以不会误触）---- */
    if (it.type === 'memory' && e.key === ' ') {
      var mk = U.$('mk');
      if (mk) { mk.click(); e.preventDefault(); return; }
    }

    /* ---- Enter ---- */
    if (e.key === 'Enter') {
      if (it.type === 'choice' && it.multi && !S.judged) {
        var sb = U.$('choiceSubmit');
        if (sb && !sb.disabled) { sb.click(); e.preventDefault(); }
        return;                                          /* 一个都没选 → Enter 不做事 */
      }
      if (S.answered) { var n = U.$('nextBtn'); if (n) { n.click(); e.preventDefault(); } }
      return;
    }

    /* ---- → ：跳过 / 下一题 ---- */
    if (e.key === 'ArrowRight') {
      var nx = U.$('nextBtn');
      if (nx) { nx.click(); e.preventDefault(); }
    }
  });

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.practice = {
    title: '开始练习', render: render,
    _reset: reset,
    _state: S,
    _start: startPractice
  };

  /* 给别的视图用的入口（错题本「就练这些」） */
  root.Practice = {
    launch: launch,
    _loadRun: loadRun,
    _state: S
  };
})(window);
