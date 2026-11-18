/* ============================================================
   学习库 · 派生算法层（从原型的 data.js 原样搬来，只换数据来源）
   ------------------------------------------------------------
   ⚠️ 这一层是**纯函数**：输入数组、输出数字，不碰网络、不碰 DOM。
      所以原型里那 20 多个统计/抽题/目标函数**一行没改**就搬到了真实页面 ——
      它们以前算 mock 数组，现在算接口返回的数组，签名完全一样。
      这就是「原型不重写、直接进化」这句话的具体含义。

   ⚠️ 服务端**不做这些聚合**（见 cloudfunctions/api/learn.js 的 /learn/stats 注释）：
      同一套逻辑两处实现必然漂移，所以聚合只在**这一处**。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U;
  var Store = root.Store;

  /* 与原型同名 —— 让 8 个视图一行都不用改。
     ⚠️ 这几个数组由 Store **原地更新**（length=0 再 push），不是整体替换。
        一旦改成重新赋值，这里的引用会永远指向加载完成前那个空数组，
        而且表现是「页面没数据」而不是报错 —— 那种错要查很久。 */
  var PROJECTS = Store.PROJECTS;
  var GOALS = Store.GOALS;
  var REVIEWS = Store.REVIEWS;
  var WEEKLY = Store.WEEKLY;
  /* 日汇总（天 × 项目）。**历史统计的唯一来源**（2026-10-27 第五批）。
     ⚠️ REVIEWS 现在默认只装「今天」的明细 —— 凡是按天/按周算的东西
        都不能再读 REVIEWS，否则算出来是空数组，而且不报错。 */
  var DAILY = Store.DAILY || [];

  /* ============================================================
     六、抽题（纯优先级 · 少给不补足 —— 用户已拍板）
     ============================================================ */
  var LOW_R = 0.6;

  function isDue(it) { return !!it.due && it.due <= U.todayStr(); }

  function classify(items) {
    var due = [], neu = [], weak = [], solid = [];
    items.forEach(function (i) {
      if (isDue(i)) due.push(i);
      else if (i.reps === 0) neu.push(i);
      else if (i.r < LOW_R) weak.push(i);
      else solid.push(i);
    });
    return { due: due, neu: neu, weak: weak, solid: solid };
  }

  /* 该练的全部候选，已按优先级排好（已掌握的不入队） */
  /* ⚠️ 每组都要有一个**全序**的排序键，不能只按 r / due 排。
     原因（2026-10-16 由「服务端 ↔ 客户端抽题顺序一致性」那条断言暴露）：
       新题的 r 全是 0（没练过）→ 只按 r 排等于没排，顺序完全由输入顺序决定。
       而两边的输入顺序恰好相反：
         · 客户端 items 来自 /learn/items，是 createdAt **降序**（编辑题库要最新的在前）
         · 服务端 fetchAll 原本没有 orderBy → 数据库自然序，约等于 createdAt **升序**
       于是「同一条抽题规则」在两端算出不同题序。危害不只是不好看：
       配合「少给不补足」，同一批题每次抽到的子集都不同 —— 严重时某几道题永远轮不到。
     修法：补一个稳定兜底键 createdAt，再不行用 id（两边都一定有的唯一值）。 */
  function tieBreak(a, b) {
    var x = String(a.createdAt || ''), y = String(b.createdAt || '');
    if (x !== y) return x < y ? -1 : 1;
    return String(a.id) < String(b.id) ? -1 : 1;
  }
  function sortBy(primary) {
    return function (a, b) {
      var p = primary(a, b);
      return p !== 0 ? p : tieBreak(a, b);
    };
  }

  function drawCore(items) {
    var c = classify(items);
    var p1 = c.due.slice().sort(sortBy(function (a, b) { return String(a.due) < String(b.due) ? -1 : (String(a.due) > String(b.due) ? 1 : 0); }));
    var p2 = c.neu.slice().sort(sortBy(function (a, b) { return a.r - b.r; }));
    var p3 = c.weak.slice().sort(sortBy(function (a, b) { return a.r - b.r; }));
    return p1.concat(p2, p3);
  }

  /* ============================================================
     七、目标指标 —— **全部从 reviews 事件流派生**（无手动打卡）
     ------------------------------------------------------------
     一个目标的作用范围（scope）：
       · linkedProject 有值 → 只看该项目的复习事件
       · linkedProject 为空 → 看全部复习事件（如「连续学习 100 天」跨所有项目）
     再按 topic 用不同口径算「已完成量」：
       总量      → 练过的**不同题数**（刷完 N 题）
       投入时长  → 累计分钟数（所有事件的 responseTimeMs 之和）
       连续性    → 连续天数（含休息日判定）
       掌握度    → 作用范围内题目的平均 R（百分数）
     ============================================================ */
  function goalById(id) {
    for (var i = 0; i < GOALS.length; i++) if (GOALS[i].id === id) return GOALS[i];
    return null;
  }

  /* 目标作用范围内的复习事件 */
  function scopeReviews(goal) {
    if (typeof goal === 'string') goal = goalById(goal);
    if (!goal) return [];
    if (goal.linkedProject) {
      return REVIEWS.filter(function (r) { return r.projectId === goal.linkedProject; });
    }
    return REVIEWS.slice();
  }
  function revDate(r) { return r.timestamp.slice(0, 10); }

  /* 作用范围内的复习事件按日期分组（等价于原来的「打卡记录」） */
  /* ============================================================
     日汇总索引（DAILY → 按天聚合）
     ------------------------------------------------------------
     2026-10-27 第五批：boot 不再把 400 天明细塞给前端（1541 条 630KB，
     一年后会到 26MB），改成「今天明细 + 全年日汇总」。所以凡是
     「按天/按周」的统计都必须走这里，不能再读 REVIEWS。

     ⚠️ 行形状由后端的 shapeDaily() 统一给出：day / projectId / n / answered /
        skipped / right / acc / ms / fast / slow / byResult。
        **不要自己去加 correct+wrong+…** —— 库里存的是扁平计数，
        接口返回的是转换后的形状，两套混读会算出「题数少了一大截」。
     ⚠️ 「对」直接用 row.right（= correct + remembered），与 isRight() 同口径。
     ⚠️ 每次现算不缓存：DAILY 是几百行，遍历一次是微秒级；加缓存就要处理
        「复习后 DAILY 变了但缓存没失效」，而那种错的表现是统计数字停住不动。
     ============================================================ */
  function dayIdx() {
    var idx = {};
    for (var i = 0; i < DAILY.length; i++) {
      var r = DAILY[i];
      if (!r || !r.day) continue;
      var n = Number(r.n) || 0;
      var right = Number(r.right) || 0;
      var ms = Number(r.ms) || 0;
      var o = idx[r.day] || (idx[r.day] = { n: 0, right: 0, ms: 0, byProj: {} });
      o.n += n; o.right += right; o.ms += ms;
      o.byProj[r.projectId] = { n: n, right: right, ms: ms };
    }
    return idx;
  }

  /* 目标作用范围内的「每天推进量」，口径与原来的打卡记录一致 */
  function logsOf(gid) {
    var goal = goalById(gid);
    var idx = dayIdx();
    var want = (goal && goal.linkedProject) ? goal.linkedProject : '';
    var t = U.todayStr();
    var days = Object.keys(idx);
    /* ⚠️ 今天可能还没有汇总行（刚复习完、汇总那一步还没写），但明细一定在手 ——
       漏掉它会让「连续天数」在刚打完卡的当天显示为断掉，是最扎眼的一种错。 */
    if (days.indexOf(t) < 0) days.push(t);
    var out = [];
    days.forEach(function (d) {
      var n, ms;
      if (d === t) {
        n = 0; ms = 0;
        for (var i = 0; i < REVIEWS.length; i++) {
          var r = REVIEWS[i];
          if (revDate(r) !== t) continue;
          if (want && r.projectId !== want) continue;
          n++;
          ms += (r.responseTimeMs || 0);
        }
      } else if (want) {
        var pr = idx[d].byProj[want];
        n = pr ? pr.n : 0; ms = pr ? pr.ms : 0;
      } else {
        n = idx[d].n; ms = idx[d].ms;
      }
      if (!n) return;
      out.push({ goalId: gid, date: d, amount: n, minutes: Math.round(ms / 60000) });
    });
    return out.sort(function (a, b) { return a.date < b.date ? -1 : 1; });
  }
  function hasLogOn(gid, date) {
    var logs = logsOf(gid);
    for (var i = 0; i < logs.length; i++) if (logs[i].date === date) return true;
    return false;
  }
  function dateSetOf(gid) {
    var s = {};
    logsOf(gid).forEach(function (l) { s[l.date] = 1; });
    return s;
  }

  /* 近 7 天的「推进量」—— 口径随 topic 变，保证 eta 的单位一致 */
  function last7Sum(gid) {
    var goal = goalById(gid);
    var t = U.todayStr(), from = U.addDays(t, -6);
    /* 走 logsOf（日汇总 + 今天的明细），不读 REVIEWS —— 明细现在只有今天 */
    var logs = logsOf(gid).filter(function (l) { return l.date >= from && l.date <= t; });
    if (goal && goal.topic === '投入时长') {
      return logs.reduce(function (s, l) { return s + (l.minutes || 0); }, 0);
    }
    return logs.reduce(function (s, l) { return s + (l.amount || 0); }, 0);
  }

  /* 休息日：本周内、从周一（不早于首次记录）到当天，之前没有更早的漏打日 → 当天算休息日
     → 不打断连续天数（这是 workspace-ref 教的做法，对坚持很重要） */
  function isRestDay(gid, d, dates) {
    var days = logsOf(gid).map(function (l) { return l.date; });
    if (!days.length) return false;
    var earliest = days.reduce(function (m, x) { return x < m ? x : m; }, days[0]);
    var mon = U.mondayOf(d);
    var start = mon < earliest ? earliest : mon;
    var cur = start;
    while (cur < d) {
      if (!dates[cur]) return false;
      cur = U.addDays(cur, 1);
    }
    return true;
  }
  function streak(gid) {
    var days = logsOf(gid).map(function (l) { return l.date; });
    if (!days.length) return 0;
    var earliest = days.reduce(function (m, x) { return x < m ? x : m; }, days[0]);
    var dates = dateSetOf(gid);
    var d = U.todayStr();
    if (!dates[d]) d = U.addDays(d, -1);
    var s = 0, guard = 0;
    while (d >= earliest && guard++ < 800) {
      if (dates[d]) { s++; d = U.addDays(d, -1); continue; }
      if (isRestDay(gid, d, dates)) { d = U.addDays(d, -1); continue; }
      break;
    }
    return s;
  }

  /* 已完成量 —— 按 topic 用不同口径 */
  function goalDone(g) {
    if (g.topic === '连续性') return Math.min(streak(g.id), g.total);
    if (g.topic === '投入时长') {
      /* 走日汇总（logsOf）：明细现在只有今天，scopeReviews 全历史求和会**明显偏小** */
      var mins = logsOf(g.id).reduce(function (s, l) { return s + (l.minutes || 0); }, 0);
      return Math.min(mins, g.total);
    }
    if (g.topic === '掌握度') {
      /* 作用范围内题目的平均 R（百分数） */
      var proj = g.linkedProject ? PROJECTS.filter(function (p) { return p.id === g.linkedProject; })[0] : null;
      var items = [];
      if (proj) items = proj.items;
      else PROJECTS.forEach(function (p) { items = items.concat(p.items); });
      if (!items.length) return 0;
      var avg = items.reduce(function (s, i) { return s + i.r; }, 0) / items.length;
      return Math.min(Math.round(avg * 100), g.total);
    }
    /* 总量：练过（reps>0）的不同题数。
       原来靠事件流去重 itemId，那要求全历史明细在手；
       题目自身就有 reps，直接数更准，也不受「明细加载到哪一天」影响。 */
    var pw = g.linkedProject ? PROJECTS.filter(function (p) { return p.id === g.linkedProject; })[0] : null;
    var pool = [];
    if (pw) pool = pw.items;
    else PROJECTS.forEach(function (p) { pool = pool.concat(p.items); });
    var n = 0;
    pool.forEach(function (i) { if (Number(i.reps) > 0) n++; });
    return Math.min(n, g.total);
  }
  function goalProgress(g) { return g.total > 0 ? Math.min(1, goalDone(g) / g.total) : 0; }
  /* 预计完成日 + 与截止日的差（正则提前，负则落后） */
  function eta(g) {
    var done = goalDone(g), remain = g.total - done;
    if (remain <= 0) return { status: 'done' };
    var speed = last7Sum(g.id) / 7;
    if (speed <= 0) return { status: 'unknown' };
    var days = Math.ceil(remain / speed);
    var date = U.addDays(U.todayStr(), days);
    return { status: 'ok', date: date, diff: U.diffDays(date, g.deadline), days: days };
  }
  function dailySuggest(g) {
    var remain = g.total - goalDone(g);
    if (remain <= 0) return 0;
    var left = U.diffDays(U.todayStr(), g.deadline);
    if (left < 0) return Math.ceil(remain);
    return U.trimNum(Math.ceil(remain / Math.max(1, left + 1) * 10) / 10);
  }
  function goalStatus(g) {
    var p = goalProgress(g);
    if (p >= 1) return 'done';
    var e = eta(g);
    if (e.status === 'ok' && e.diff < 0) return 'behind';
    if (U.diffDays(U.todayStr(), g.deadline) < 0) return 'overdue';
    return 'ontrack';
  }

  /* ============================================================
     八、统计派生（热力图 / 周节奏 / 环比）
     ============================================================ */
  function reviewsOn(date) { return REVIEWS.filter(function (r) { return r.timestamp.slice(0, 10) === date; }); }

  /* 某天做了多少题。
     ⚠️ 今天必须走明细：当天那条日汇总是「复习时异步累加」出来的，
        练习过程中刚答完的题还没进去 —— 用汇总会让今日台的数字停在刷新前。
     ⚠️ 历史走日汇总：REVIEWS 现在默认只装今天，拿 filter 数历史天会**永远得到 0**。 */
  function countOn(date) {
    if (date === U.todayStr()) return reviewsOn(date).length;
    var row = dayIdx()[date];
    return row ? row.n : 0;
  }

  /* 某天的作答总毫秒（今天走明细，历史走日汇总）。
     ⚠️ 别用 reviewsOn(date) 算历史天 —— 明细只有今天，那会得到 0，
        而 0 在界面上显示成「答 0 秒」，看起来像那天没学，实则是没数据。 */
  function dayMs(date) {
    if (date === U.todayStr()) {
      return reviewsOn(date).reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
    }
    var row = dayIdx()[date];
    return row ? row.ms : 0;
  }

  /* 全库复习总数（历史累计）。
     ⚠️ 不能用 REVIEWS.length —— 那现在只代表「今天加载了的那批」，
        直接拿来当总数会让「数据概览」和「备份校验」给出严重偏小的数字。 */
  function totalReviews() {
    var idx = dayIdx();
    var s = 0;
    Object.keys(idx).forEach(function (d) { s += idx[d].n; });
    var t = U.todayStr();
    var tn = reviewsOn(t).length;
    s = idx[t] ? (s - idx[t].n + tn) : (s + tn);
    return s;
  }

  /* 区间聚合（含首尾）：n / right / ms / activeDays。
     历史走日汇总，今天走明细 —— 周复盘、周报都靠它，
     原来用 REVIEWS.filter 按日期筛，明细只剩今天之后会算出「0 天有记录」。 */
  function rangeAgg(from, to) {
    var idx = dayIdx();
    var t = U.todayStr();
    var rsToday = reviewsOn(t);
    var n = 0, right = 0, ms = 0, active = 0;
    var d = from, guard = 0;
    while (d <= to && guard++ < 1000) {
      if (d === t) {
        if (rsToday.length) {
          active++; n += rsToday.length;
          right += rsToday.filter(function (r) { return r.result === 'correct' || r.result === 'remembered'; }).length;
          ms += rsToday.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
        }
      } else if (idx[d] && idx[d].n) {
        active++; n += idx[d].n; right += idx[d].right; ms += idx[d].ms;
      }
      d = U.addDays(d, 1);
    }
    return { n: n, right: right, ms: ms, activeDays: active };
  }

  /* 近 N 周热力图（按周 × 7 天网格，列=周） */
  function heatmap(weeks) {
    weeks = weeks || 12;
    var thisMon = U.mondayOf(U.todayStr());
    var start = U.addDays(thisMon, -7 * (weeks - 1));
    var idx = dayIdx();
    var t = U.todayStr();
    /* 索引建一次就够：这函数要取 84 天，逐天调 dayIdx() 就是 84 次全表遍历 */
    var todayN = reviewsOn(t).length;
    var cols = [];
    for (var w = 0; w < weeks; w++) {
      var col = [];
      for (var d = 0; d < 7; d++) {
        var date = U.addDays(start, w * 7 + d);
        var n = date === t ? todayN : ((idx[date] && idx[date].n) || 0);
        col.push({ date: date, n: n, future: date > t, today: date === t });
      }
      cols.push(col);
    }
    return cols;
  }
  function heatLevel(n) { return n === 0 ? 0 : n <= 5 ? 1 : n <= 12 ? 2 : n <= 22 ? 3 : 4; }

  /* 按天聚合（近 N 天），用于柱状图 */
  function dailySeries(days) {
    days = days || 21;
    var idx = dayIdx();
    var t = U.todayStr();
    var rsToday = reviewsOn(t);   /* 今天走明细，理由同 countOn */
    var out = [];
    for (var i = days - 1; i >= 0; i--) {
      var date = U.addDays(t, -i);
      if (date === t) {
        var r2 = rsToday.filter(function (r) { return r.result === 'correct' || r.result === 'remembered'; }).length;
        var m2 = rsToday.reduce(function (s, r) { return s + r.responseTimeMs; }, 0);
        out.push({ date: date, total: rsToday.length, right: r2, minutes: Math.round(m2 / 60000) });
        continue;
      }
      var row = idx[date];
      out.push({
        date: date,
        total: row ? row.n : 0,
        right: row ? row.right : 0,
        minutes: Math.round((row ? row.ms : 0) / 60000)
      });
    }
    return out;
  }

  /* 同口径周对比（本周一到今天 vs 上周同期） */
  function weekStats() {
    var thisMon = U.mondayOf(U.todayStr());
    var lastMon = U.addDays(thisMon, -7);
    var span = U.diffDays(thisMon, U.todayStr());   // 0=周一
    function agg(from, to) {
      var rs = REVIEWS.filter(function (r) {
        var d = r.timestamp.slice(0, 10);
        return d >= from && d <= to;
      });
      var right = rs.filter(function (r) { return r.result === 'correct' || r.result === 'remembered'; }).length;
      var ms = rs.reduce(function (s, r) { return s + r.responseTimeMs; }, 0);
      return { n: rs.length, right: right, acc: rs.length ? right / rs.length : 0, minutes: Math.round(ms / 60000) };
    }
    var cur = agg(thisMon, U.todayStr());
    var prev = agg(lastMon, U.addDays(lastMon, span));
    return {
      thisWeek: cur, lastWeek: prev,
      deltaN: cur.n - prev.n,
      deltaAcc: cur.acc - prev.acc,
      deltaMin: cur.minutes - prev.minutes,
      days: span + 1
    };
  }

  /* 项目级统计 */
  function projectStats(p) {
    var items = p.items;
    var c = classify(items);
    var avgR = items.length ? items.reduce(function (s, i) { return s + i.r; }, 0) / items.length : 0;
    var rs = REVIEWS.filter(function (r) { return r.projectId === p.id; });
    var right = rs.filter(function (r) { return r.result === 'correct' || r.result === 'remembered'; }).length;
    return {
      total: items.length, due: c.due.length, neu: c.neu.length, weak: c.weak.length, solid: c.solid.length,
      avgR: avgR, reviews: rs.length, acc: rs.length ? right / rs.length : 0,
      notes: items.filter(function (i) { return i.note && i.note.trim(); }).length,
      core: drawCore(items).length
    };
  }

  /* ============================================================
     八·B、学习统计（全部从事件流算，零 AI）
     ============================================================ */
  function isRight(r) { return r.result === 'correct' || r.result === 'remembered'; }
  function isWrong(r) { return r.result === 'wrong' || r.result === 'forgot'; }

  /* —— 1. 投入时间（用户 2026-10-16 要求）—— */
  function timeStats(days) {
    var t = U.todayStr(), from = U.addDays(t, -(days - 1));
    var rs = REVIEWS.filter(function (r) { return revDate(r) >= from && revDate(r) <= t; });
    var totalMs = rs.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
    var active = {};
    rs.forEach(function (r) { active[revDate(r)] = 1; });
    var activeDays = Object.keys(active).length;

    /* 按项目 */
    var byProject = PROJECTS.map(function (p) {
      var sub = rs.filter(function (r) { return r.projectId === p.id; });
      var ms = sub.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
      return { name: p.name, n: sub.length, ms: ms, minutes: Math.round(ms / 60000) };
    }).filter(function (x) { return x.n > 0; });
    /* ⚠️ 项目被删掉之后，它的历史事件还在（事件流只追加，这是对的），
       但按项目列不出来 → 「按项目」加起来 ≠ 总题数，看着像统计在乱算。
       （用户 2026-10-17 就是这么发现的：按项目 100 题、按题型 158 题。）
       补一行汇总，宁可多一行也不要数字对不上。 */
    var knownP = {};
    PROJECTS.forEach(function (p) { knownP[p.id] = 1; });
    var orphanN = 0, orphanMs = 0;
    rs.forEach(function (r) { if (!knownP[r.projectId]) { orphanN++; orphanMs += (r.responseTimeMs || 0); } });
    if (orphanN) byProject.push({ name: '（已删除的项目）', n: orphanN, ms: orphanMs, minutes: Math.round(orphanMs / 60000) });
    byProject.sort(function (a, b) { return b.n - a.n; });

    /* 按题型 */
    var byType = ['memory', 'choice', 'fill'].map(function (tp) {
      var sub = rs.filter(function (r) { return r.type === tp; });
      var right = sub.filter(isRight).length;
      var ms = sub.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
      return {
        type: tp, n: sub.length, ms: ms, minutes: Math.round(ms / 60000),
        avgMs: sub.length ? Math.round(ms / sub.length) : 0,
        avgSec: sub.length ? Math.round(ms / sub.length / 1000) : 0,
        acc: sub.length ? right / sub.length : 0
      };
    }).filter(function (x) { return x.n > 0; });

    /* 一天中的时段分布（0-23 小时） */
    var byHour = new Array(24).fill(0);
    rs.forEach(function (r) {
      var h = Number(r.timestamp.slice(11, 13));
      if (h >= 0 && h < 24) byHour[h]++;
    });

    return {
      /* ⚠️ 同时给 ms 原值：视图用 U.dur 显示时不足一分钟要显示「45 秒」，
         用四舍五入过的 minutes 反推会失真（40 秒会在显示层变成「1 分钟」） */
      n: rs.length, ms: totalMs, minutes: Math.round(totalMs / 60000),
      avgSecPerItem: rs.length ? Math.round(totalMs / rs.length / 1000) : 0,
      activeDays: activeDays, days: days,
      avgPerActiveDay: activeDays ? Math.round(rs.length / activeDays) : 0,
      avgMsPerActiveDay: activeDays ? Math.round(totalMs / activeDays) : 0,
      minutesPerActiveDay: activeDays ? Math.round(totalMs / 60000 / activeDays) : 0,
      byProject: byProject, byType: byType, byHour: byHour
    };
  }

  /* —— 2. 掌握度分布（FSRS 的 R 分段）—— */
  function rDistribution() {
    var buckets = [
      { label: '0–20%', min: 0, max: .2, n: 0 },
      { label: '20–40%', min: .2, max: .4, n: 0 },
      { label: '40–60%', min: .4, max: .6, n: 0 },
      { label: '60–80%', min: .6, max: .8, n: 0 },
      { label: '80–100%', min: .8, max: 1.01, n: 0 }
    ];
    var items = [];
    PROJECTS.forEach(function (p) { items = items.concat(p.items); });
    items.forEach(function (i) {
      for (var k = 0; k < buckets.length; k++) {
        if (i.r >= buckets[k].min && i.r < buckets[k].max) { buckets[k].n++; break; }
      }
    });
    return { buckets: buckets, total: items.length };
  }

  /* —— 3. 未来到期预报（复习负载）—— 提前知道哪天忙 —— */
  function dueForecast(days) {
    var out = [];
    for (var i = 0; i < days; i++) {
      var d = U.addDays(U.todayStr(), i);
      var n = 0;
      PROJECTS.forEach(function (p) {
        p.items.forEach(function (it) {
          if (it.due && it.due <= d && it.reps > 0) n++;
        });
      });
      out.push({ date: d, n: n });
    }
    return out;
  }

  /* —— 4. 首次正确率（比总正确率更诚实）—— */
  function firstTryStats() {
    var seen = {}, first = {};
    /* 事件流按时间顺序扫，每题第一次出现时记一笔 */
    var sorted = REVIEWS.slice().sort(function (a, b) { return a.timestamp < b.timestamp ? -1 : 1; });
    var firstTotal = 0, firstRight = 0;
    sorted.forEach(function (r) {
      if (r.result === 'skipped') return;
      if (!seen[r.itemId]) {
        seen[r.itemId] = 1;
        firstTotal++;
        if (isRight(r)) firstRight++;
        first[r.itemId] = isRight(r) ? 1 : 0;
      }
    });
    /* 总正确率（不含跳过） */
    var ans = REVIEWS.filter(function (r) { return r.result !== 'skipped'; });
    var right = ans.filter(isRight).length;
    return {
      firstTotal: firstTotal, firstRight: firstRight,
      firstAcc: firstTotal ? firstRight / firstTotal : 0,
      allAcc: ans.length ? right / ans.length : 0,
      allTotal: ans.length
    };
  }

  /* —— 5. 笔记有效性（有笔记的题 vs 没笔记）—— */
  function noteEffect() {
    function agg(hasNote) {
      var ids = {};
      PROJECTS.forEach(function (p) {
        p.items.forEach(function (i) {
          var hn = !!(i.note && i.note.trim());
          if (hn === hasNote) ids[i.id] = 1;
        });
      });
      var rs = REVIEWS.filter(function (r) { return ids[r.itemId] && r.result !== 'skipped'; });
      /* 按题去重统计（避免练得多的题权重过大） */
      var byItem = {};
      rs.forEach(function (r) {
        byItem[r.itemId] = byItem[r.itemId] || { n: 0, right: 0 };
        byItem[r.itemId].n++;
        if (isRight(r)) byItem[r.itemId].right++;
      });
      var keys = Object.keys(byItem);
      var accSum = 0;
      keys.forEach(function (k) { accSum += byItem[k].right / byItem[k].n; });
      return {
        items: Object.keys(ids).length, practiced: keys.length,
        acc: keys.length ? accSum / keys.length : 0,
        reviews: rs.length
      };
    }
    return { withNote: agg(true), withoutNote: agg(false) };
  }

  /* —— 6. 诚实性指标：跳过率 / 速答率 —— */
  function honestyStats() {
    var total = REVIEWS.length;
    var skip = REVIEWS.filter(function (r) { return r.result === 'skipped'; }).length;
    var fast = REVIEWS.filter(function (r) { return (r.responseTimeMs || 0) < 4000; }).length;
    var slow = REVIEWS.filter(function (r) { return (r.responseTimeMs || 0) > 60000; }).length;
    return {
      total: total,
      skip: skip, skipRate: total ? skip / total : 0,
      fast: fast, fastRate: total ? fast / total : 0,
      slow: slow, slowRate: total ? slow / total : 0
    };
  }

  /* —— 7. 自评偏差：记忆题自评「记住了」，但下次又「没记住」的比例 —— */
  function selfReportGap() {
    var byItem = {};
    var sorted = REVIEWS.slice().sort(function (a, b) { return a.timestamp < b.timestamp ? -1 : 1; });
    sorted.forEach(function (r) {
      if (r.type !== 'memory' || r.result === 'skipped') return;
      var rec = byItem[r.itemId] = byItem[r.itemId] || { saidOk: 0, thenForgot: 0, pending: false };
      if (rec.pending) {
        rec.pending = false;
        if (r.result === 'forgot') rec.thenForgot++;
      }
      if (r.result === 'remembered') { rec.saidOk++; rec.pending = true; }
    });
    var saidOk = 0, thenForgot = 0;
    Object.keys(byItem).forEach(function (k) {
      saidOk += byItem[k].saidOk;
      thenForgot += byItem[k].thenForgot;
    });
    return { saidOk: saidOk, thenForgot: thenForgot, rate: saidOk ? thenForgot / saidOk : 0 };
  }

  /* —— 8. 遗忘曲线实况：正确率 vs 距上次复习的天数 —— */
  function retentionCurve() {
    var lastSeen = {};
    var buckets = [
      { label: '当天', max: 0, n: 0, right: 0 },
      { label: '1–2 天', max: 2, n: 0, right: 0 },
      { label: '3–7 天', max: 7, n: 0, right: 0 },
      { label: '8–30 天', max: 30, n: 0, right: 0 },
      { label: '30 天以上', max: 1e9, n: 0, right: 0 }
    ];
    var sorted = REVIEWS.slice().sort(function (a, b) { return a.timestamp < b.timestamp ? -1 : 1; });
    sorted.forEach(function (r) {
      var d = revDate(r);
      var prev = lastSeen[r.itemId];
      if (prev && r.result !== 'skipped') {
        var gap = U.diffDays(prev, d);
        for (var k = 0; k < buckets.length; k++) {
          if (gap <= buckets[k].max) {
            buckets[k].n++;
            if (isRight(r)) buckets[k].right++;
            break;
          }
        }
      }
      lastSeen[r.itemId] = d;
    });
    buckets.forEach(function (b) { b.acc = b.n ? b.right / b.n : 0; });
    return buckets;
  }

  /* ============================================================
     八·C、任务分派 vs 状态提醒（用户 2026-10-16 定的模型）
     ------------------------------------------------------------
     核心区分：
       · **学习任务** ← 只由**未完成的目标**下派。
         理由：任务必须有「为什么」和「到什么程度为止」。目标有终点、有截止日，
         所以「今天做 13 题」是有语境的；而「你有 32 题到期」只是状态。
         更要紧的是：项目可能几十个，若到期题直接变任务，就会冒出一大堆没有语境的任务。
       · **熟练度状态** ← 留在**项目页**当提醒（多少要回顾 / 有遗忘风险 / 还没练过），
         可以引导你「为该项目建设目标」，但**不下派任务**。
     ============================================================ */

  /* 今日任务：由未完成的目标下派 */
  function todayTasks() {
    var out = [];
    GOALS.forEach(function (g) {
      var st = goalStatus(g);
      if (st === 'done') return;                 /* 已完成目标不下派（用户：那是归档数据） */
      /* ⚠️ 归档目标也**绝不下派**（2026-10-28 补）：
         这里才是「归档有没有生效」的真正关卡 —— 界面上藏起来但任务照派，
         等于归档只是一个装饰。今日台的目标区、tasks、统计口径必须是同一套过滤。 */
      if (g.archived) return;
      var proj = g.linkedProject
        ? PROJECTS.filter(function (p) { return p.id === g.linkedProject; })[0] : null;
      out.push({
        goal: g, project: proj, status: st,
        topic: g.topic,
        suggest: dailySuggest(g),
        eta: eta(g),
        remain: Math.max(0, g.total - goalDone(g))
      });
    });
    return out;
  }

  /* 项目状态信号（提醒，不是任务） */
  function projectSignals(p) {
    var c = classify(p.items);
    var risky = 0, never = 0, mastered = 0;
    p.items.forEach(function (i) {
      if (i.reps === 0) never++;
      else if (i.r < LOW_R) risky++;
      else mastered++;
    });
    /* 归档的目标不再挂在项目卡上（否则项目页会显示「关联目标：进行中」，
       而它其实已经停用了）—— 已完成和已归档是两回事，都要排除 */
    var linkedGoals = GOALS.filter(function (g) {
      return g.linkedProject === p.id && !g.archived && goalStatus(g) !== 'done';
    });
    var doneGoals = GOALS.filter(function (g) {
      return g.linkedProject === p.id && !g.archived && goalStatus(g) === 'done';
    });
    /* 风险等级：到期堆积得多 → 红；有一些 → 黄；干净 → 绿 */
    var level = c.due.length >= 10 ? 'danger' : (c.due.length >= 1 || risky >= 3) ? 'warn' : 'ok';
    return {
      due: c.due.length, neu: c.neu.length, weak: c.weak.length, solid: c.solid.length,
      risky: risky, never: never, mastered: mastered, level: level,
      linkedGoals: linkedGoals, doneGoals: doneGoals,
      hasGoal: linkedGoals.length > 0
    };
  }

  /* ============================================================
     八·B·2、追加统计（用户 2026-10-16：把提议的都整上）
     ============================================================ */

  /* —— 9. S（稳定度）分布：多少题真进了长期记忆 —— */
  function sDistribution() {
    var buckets = [
      { label: '< 1 天', min: 0, max: 1, n: 0 },
      { label: '1–7 天', min: 1, max: 7, n: 0 },
      { label: '7–30 天', min: 7, max: 30, n: 0 },
      { label: '30–90 天', min: 30, max: 90, n: 0 },
      { label: '> 90 天', min: 90, max: 1e9, n: 0 }
    ];
    var items = [];
    PROJECTS.forEach(function (p) { items = items.concat(p.items); });
    items.forEach(function (i) {
      if (!i.reps) return;                 /* 没练过的不计入 */
      for (var k = 0; k < buckets.length; k++) {
        if (i.s >= buckets[k].min && i.s < buckets[k].max) { buckets[k].n++; break; }
      }
    });
    var longTerm = buckets[3].n + buckets[4].n;
    var practiced = items.filter(function (i) { return i.reps > 0; }).length;
    return {
      buckets: buckets, practiced: practiced, longTerm: longTerm,
      longTermRate: practiced ? longTerm / practiced : 0,
      unpracticed: items.length - practiced
    };
  }

  /* —— 10. 最难 Top10（D 最高）：该换记法，而不是硬背 —— */
  function hardestItems(limit) {
    var out = [];
    PROJECTS.forEach(function (p) {
      p.items.forEach(function (i) {
        if (i.reps > 0) out.push({ item: i, project: p });
      });
    });
    out.sort(function (a, b) { return b.item.d - a.item.d || a.item.r - b.item.r; });
    return limit ? out.slice(0, limit) : out;
  }

  /* —— 11. 答错后的恢复率：错了之后下次能答对的比例 —— */
  function recoveryRate() {
    var byItem = {};
    var sorted = REVIEWS.slice().sort(function (a, b) { return a.timestamp < b.timestamp ? -1 : 1; });
    sorted.forEach(function (r) {
      if (r.result === 'skipped') return;
      var rec = byItem[r.itemId] = byItem[r.itemId] || { pendingWrong: false, wrong: 0, recovered: 0 };
      if (rec.pendingWrong) {
        rec.pendingWrong = false;
        rec.recovered++;                 /* 下一次遇到：不管是对是错都算「已回应」 */
        if (!isRight(r)) rec.recovered--; /* 又错 → 不算恢复 */
      }
      if (isWrong(r)) { rec.wrong++; rec.pendingWrong = true; }
    });
    var wrong = 0, recovered = 0;
    Object.keys(byItem).forEach(function (k) { wrong += byItem[k].wrong; recovered += byItem[k].recovered; });
    return { wrong: wrong, recovered: recovered, rate: wrong ? recovered / wrong : 0 };
  }

  /* —— 12. 每次会话时长分布（从 sessionId 聚合）—— */
  function sessionStats() {
    var bySess = {};
    REVIEWS.forEach(function (r) {
      if (!r.sessionId) return;
      var rec = bySess[r.sessionId] = bySess[r.sessionId] || { n: 0, ms: 0, date: r.timestamp.slice(0, 10) };
      rec.n++;
      rec.ms += (r.responseTimeMs || 0);
    });
    var list = Object.keys(bySess).map(function (k) { return bySess[k]; })
      .filter(function (s) { return s.n >= 2; });
    list.sort(function (a, b) { return b.date < a.date ? -1 : 1; });
    var totalMs = list.reduce(function (s, x) { return s + x.ms; }, 0);
    return {
      count: list.length,
      /* ⚠️ 除分钟外**再给一份毫秒原值**：不足一分钟时视图要显示「45 秒」而不是「0 分钟」。
         （旧字段保留，避免动到别处调用。） */
      avgMs: list.length ? Math.round(totalMs / list.length) : 0,
      maxMs: list.length ? Math.max.apply(null, list.map(function (x) { return x.ms; })) : 0,
      avgMinutes: list.length ? Math.round(totalMs / list.length / 60000) : 0,
      maxMinutes: list.length ? Math.round(Math.max.apply(null, list.map(function (x) { return x.ms; })) / 60000) : 0,
      avgItems: list.length ? Math.round(list.reduce(function (s, x) { return s + x.n; }, 0) / list.length) : 0,
      recent: list.slice(0, 10)
    };
  }

  /* —— 13. 每题耗时趋势（变快＝变熟练）—— */
  function speedTrend(buckets) {
    buckets = buckets || 6;
    /* 把有复习记录的题按「第几次作答」分组，看平均耗时怎么变 */
    var byItem = {};
    REVIEWS.slice().sort(function (a, b) { return a.timestamp < b.timestamp ? -1 : 1; })
      .forEach(function (r) {
        var seq = byItem[r.itemId] = (byItem[r.itemId] || 0) + 1;
        var k = Math.min(seq, buckets) - 1;
        byItem['__b' + k] = byItem['__b' + k] || { n: 0, ms: 0, right: 0 };
        byItem['__b' + k].n++;
        byItem['__b' + k].ms += (r.responseTimeMs || 0);
        if (isRight(r)) byItem['__b' + k].right++;
      });
    var out = [];
    for (var i = 0; i < buckets; i++) {
      var b = byItem['__b' + i];
      out.push({
        label: (i === buckets - 1) ? ('第 ' + (i + 1) + '+ 次') : ('第 ' + (i + 1) + ' 次'),
        n: b ? b.n : 0,
        avgSec: b && b.n ? Math.round(b.ms / b.n / 1000) : 0,
        acc: b && b.n ? b.right / b.n : 0
      });
    }
    return out;
  }

  /* —— 14. 标签覆盖率（标签是 AI 分析的前提）—— */
  function tagCoverage() {
    var items = [], tagged = 0, tagCount = {};
    PROJECTS.forEach(function (p) {
      p.items.forEach(function (i) {
        items.push(i);
        if ((i.tags || []).length) tagged++;
        (i.tags || []).forEach(function (t) { tagCount[t] = (tagCount[t] || 0) + 1; });
      });
    });
    var tags = Object.keys(tagCount).map(function (t) { return { tag: t, n: tagCount[t] }; })
      .sort(function (a, b) { return b.n - a.n; });
    return {
      total: items.length, tagged: tagged, untagged: items.length - tagged,
      rate: items.length ? tagged / items.length : 0,
      tagKinds: tags.length, tags: tags
    };
  }

  /* —— 15. 导入题 vs 手写题的正确率对比 —— */
  function sourceEffect() {
    function agg(src) {
      var ids = {};
      PROJECTS.forEach(function (p) {
        p.items.forEach(function (i) { if ((i.source || 'manual') === src) ids[i.id] = 1; });
      });
      var rs = REVIEWS.filter(function (r) { return ids[r.itemId] && r.result !== 'skipped'; });
      var byItem = {};
      rs.forEach(function (r) {
        byItem[r.itemId] = byItem[r.itemId] || { n: 0, right: 0 };
        byItem[r.itemId].n++;
        if (isRight(r)) byItem[r.itemId].right++;
      });
      var keys = Object.keys(byItem), s = 0;
      keys.forEach(function (k) { s += byItem[k].right / byItem[k].n; });
      return { items: Object.keys(ids).length, practiced: keys.length, acc: keys.length ? s / keys.length : 0 };
    }
    return { manual: agg('manual'), import: agg('import'), sentence: agg('sentence') };
  }

  /* —— 16. 周/月粒度趋势（不只本周 vs 上周）—— */
  function trendByWeeks(weeks) {
    weeks = weeks || 8;
    var thisMon = U.mondayOf(U.todayStr());
    var out = [];
    for (var i = weeks - 1; i >= 0; i--) {
      var mon = U.addDays(thisMon, -7 * i);
      var end = U.addDays(mon, 6);
      var rs = REVIEWS.filter(function (r) {
        var d = r.timestamp.slice(0, 10);
        return d >= mon && d <= end;
      });
      var right = rs.filter(isRight).length;
      var ms = rs.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0);
      out.push({
        label: U.fmtDate(mon), weekStart: mon, n: rs.length,
        acc: rs.length ? right / rs.length : 0,
        minutes: Math.round(ms / 60000)
      });
    }
    return out;
  }

  /* ============================================================
     九、写入复习事件（练习完成后调用 → 目标进度/统计自动跟着动）
     ⚠️ 原型里只写内存；真实系统里这是云函数的活。
     ============================================================ */
  /* ============================================================
     九、写入复习事件
     ------------------------------------------------------------
     ⚠️ 与原型唯一的区别：真正的写入落在 Store.addReview 里 ——
        它会先用 fsrs.js 算出新的 S/D/R、就地更新题目状态、再落库。
        这一层只做转发，**不重复实现任何算法**（算法只有 fsrs.js 一处）。
     ============================================================ */
  function addReview(rec) {
    return Store.addReview({
      itemId: rec.itemId, projectId: rec.projectId, type: rec.type,
      result: rec.result,
      /* 记忆题自评的档位是「用户明确选的」，要原样传下去；
         选择题/填空题没有档位，由 fsrs.js 从 result 派生（对→Good / 错→Again） */
      rating: rec.fsrsRating,
      ms: rec.ms, mode: rec.mode, goalId: rec.goalId, sessionId: rec.sessionId,
      optionOrder: rec.optionOrder
    });
  }

  /* 题目的 S/D/R —— 转发给 fsrs.js（算法只有那一处实现） */
  function sdr(item) { return root.LearnFSRS.sdrOf(item); }
  /* ⚠️ 原型里的 `deriveSD(r, reps)` 已删除，不是搬漏了：
     它本来是「mock 数据阶段按 r/reps 编一个 S、D 出来」的占位函数，
     真实系统里 S/D 由 ts-fsrs 从复习历史算出（fsrs.js），**没有任何视图调用它**。
     留着一个假实现比删掉更危险 —— 以后有人会以为它是真的。 */

  /* 错题本（2026-10-27 第五批：改读服务端聚合结果）
     ------------------------------------------------------------
     原来扫 REVIEWS 事件流统计「答错/跳过」次数 —— 那要求全部历史明细在手，
     而明细已经不再全量下发了。三条路都试过：
       · 前端拉全量明细自己算 → 又回到「一年 26MB」
       · 改用题目的 lapses 字段 → 实测 14050 道题只有 33 道 lapses>0
         （lapses 只统计「复习阶段遗忘」，学习阶段答错不计），
         错题本会从几百条缩到 33 条 —— 用户的定位就是「专属错题库」，不能这么缩
       · **服务端聚合，前端只拿结果** ← 现在这条，也就是 Anki 的做法
     口径与改造前完全一致（wrong / forgot / skipped 都算错），不顺手改口径：
     口径一改，所有历史数字都要重新解释一遍。
     ------------------------------------------------------------ */
  function mistakeList(limit) {
    var raw = Store.MISTAKES || [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var rec = raw[i];
      var found = findItem(rec.itemId);
      /* 题目已被删 → 跳过。复习记录会因此变成孤儿，那是数据层的事（health 会报），
         不该在错题本里塞一条点不开的幽灵。 */
      if (!found) continue;
      out.push({
        itemId: rec.itemId, times: Number(rec.times) || 0, last: rec.last || '',
        projectId: found.project.id, item: found.item, project: found.project
      });
    }
    out.sort(function (a, b) { return b.times - a.times; });
    return limit ? out.slice(0, limit) : out;
  }

  /* 按标签统计薄弱点 */
  function tagStats() {
    var byTag = {};
    REVIEWS.forEach(function (r) {
      var found = null;
      PROJECTS.forEach(function (p) {
        if (found) return;
        if (p.id !== r.projectId) return;
        p.items.forEach(function (i) { if (i.id === r.itemId) found = i; });
      });
      if (!found) return;
      (found.tags || []).forEach(function (t) {
        byTag[t] = byTag[t] || { tag: t, n: 0, wrong: 0 };
        byTag[t].n++;
        if (r.result === 'wrong' || r.result === 'forgot' || r.result === 'skipped') byTag[t].wrong++;
      });
    });
    var out = Object.keys(byTag).map(function (k) {
      var v = byTag[k];
      v.rate = v.n ? v.wrong / v.n : 0;
      return v;
    });
    out.sort(function (a, b) { return b.rate - a.rate || b.n - a.n; });
    return out;
  }

  function findItem(id) {
    var hit = null;
    PROJECTS.forEach(function (p) {
      if (hit) return;
      p.items.forEach(function (i) { if (i.id === id) hit = { item: i, project: p }; });
    });
    return hit;
  }

  /* ============================================================
     导出
     ============================================================ */
  root.DB = {
    PROJECTS: PROJECTS, GOALS: GOALS, REVIEWS: REVIEWS, WEEKLY: WEEKLY,
    LOW_R: LOW_R,
    isDue: isDue, classify: classify, drawCore: drawCore,
    goalById: goalById, logsOf: logsOf, hasLogOn: hasLogOn, streak: streak,
    goalDone: goalDone, goalProgress: goalProgress, eta: eta, dailySuggest: dailySuggest, goalStatus: goalStatus,
    last7Sum: last7Sum, scopeReviews: scopeReviews,
    reviewsOn: reviewsOn, countOn: countOn, heatmap: heatmap, heatLevel: heatLevel,
    /* 2026-10-27 第五批：明细不再全量进内存，这几个是「读日汇总」的官方入口 ——
       视图要按天算历史时必须走它们，不能自己 filter REVIEWS（只会得到 0）。 */
    dayMs: dayMs, totalReviews: totalReviews, dayIdx: dayIdx, rangeAgg: rangeAgg,
    dailySeries: dailySeries, weekStats: weekStats, projectStats: projectStats,
    mistakeList: mistakeList, tagStats: tagStats, findItem: findItem,
    /* 学习统计（第八·B 节） */
    timeStats: timeStats, rDistribution: rDistribution, dueForecast: dueForecast,
    firstTryStats: firstTryStats, noteEffect: noteEffect, honestyStats: honestyStats,
    selfReportGap: selfReportGap, retentionCurve: retentionCurve,
    /* 追加统计（第八·B·2 节） */
    sDistribution: sDistribution, hardestItems: hardestItems, recoveryRate: recoveryRate,
    sessionStats: sessionStats, speedTrend: speedTrend, tagCoverage: tagCoverage,
    sourceEffect: sourceEffect, trendByWeeks: trendByWeeks,
    /* 任务分派 vs 状态提醒（第八·C 节） */
    todayTasks: todayTasks, projectSignals: projectSignals,
    /* 写入（真正的落库在 Store.addReview 里，这里只转发） */
    addReview: addReview,
    sdr: sdr
  };

  /* TODAY 必须是 **getter**：它跨零点会变，而原型里到处直接读 DB.TODAY。
     如果写成快照值，页面开着过了一夜，「今天」还算在昨天上 ——
     这种错只有跨天才会出现，测的时候永远看不到。 */
  Object.defineProperty(root.DB, 'TODAY', {
    get: function () { return Store.today(); }, enumerable: true, configurable: true
  });
})(window);
