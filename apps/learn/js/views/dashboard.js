/* ============================================================
   视图 · 今日学习台（默认页）
   ------------------------------------------------------------
   这是用户说「工作台薄」的直接修复：
     原来只有「3 张项目卡」，现在是「三张核心数据 + 今日任务清单 + 目标进度 + 热力图 + 最近记录」。
   ⚠️ 按用户 2026-10-16 决定：**不做「一键开始全部」** —— 实际不会一口气练那么多题。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router;

  var AVG_SEC_PER_ITEM = 27;   // 估算用：每题约 27 秒（与实测复习耗时同量级）

  function render(box) {
    var projs = DB.PROJECTS;

    /* ---------- 汇总数字 ---------- */
    var totalDue = 0, totalNeu = 0, totalItems = 0, rSum = 0, reviewsToday = 0;
    projs.forEach(function (p) {
      var c = DB.classify(p.items);
      totalDue += c.due.length;
      totalNeu += c.neu.length;
      totalItems += p.items.length;
      p.items.forEach(function (i) { rSum += i.r; });
    });
    reviewsToday = DB.countOn(DB.TODAY);
    var avgR = totalItems ? rSum / totalItems : 0;
    var todayQ = totalDue + totalNeu;
    var estMin = Math.round(todayQ * AVG_SEC_PER_ITEM / 60);

    /* 环比（近 7 天 vs 前 7 天，按已完成量） */
    var last7 = 0, prev7 = 0;
    for (var i = 0; i < 7; i++) last7 += DB.countOn(U.addDays(DB.TODAY, -i));
    for (var j = 7; j < 14; j++) prev7 += DB.countOn(U.addDays(DB.TODAY, -j));
    var d7 = last7 - prev7;

    box.appendChild(U.el('h1', 'page-title', '📊 今日学习台'));
    box.appendChild(U.el('p', 'page-subtitle',
      '一眼看清今天要做什么、还差多少、以及目标推进到哪了　·　' +
      U.todayStr().replace(/-/g, ' / ')));

    /* ---------- 一、三张核心数据卡 ---------- */
    var g = U.el('section', 'dash-grid');

    g.appendChild(card('📚', '今日待学', todayQ, '题',
      '到期 ' + totalDue + ' · 新题 ' + totalNeu, 'var(--bg-accent)'));

    g.appendChild(card('⏱', '预计耗时', estMin, '分钟',
      '按每题约 ' + AVG_SEC_PER_ITEM + ' 秒估算', 'var(--bg-warn)'));

    var accCard = card('📈', '平均掌握', U.pct(avgR), '%',
      '近 7 天练了 ' + last7 + ' 题' + (d7 === 0 ? '' : '（较前 7 天 ' + (d7 > 0 ? '+' : '') + d7 + '）'),
      'var(--bg-success)');
    g.appendChild(accCard);
    box.appendChild(g);

    /* ---------- 二、今日任务（**由目标下派** —— 用户 2026-10-16 定的模型） ----------
       ⚠️ 为什么不按项目/到期题派任务：
          项目可能几十个，到期题会变成一大堆没有语境的「任务」。
          任务必须有「为什么」和「到什么程度为止」—— 那是目标的属性。
          到期/偏弱的熟练度状态改在「学习项目」页当**提醒**显示，不下派。 */
    var todoCard = U.el('section', 'card');
    todoCard.innerHTML = '<h2>📝 今日任务</h2>' +
      '<p class="meta">任务由<b>目标</b>下派（有终点、有截止日才叫任务）　·　项目的到期/遗忘风险在「学习项目」页看</p>';

    var tasks = DB.todayTasks();

    if (!tasks.length) {
      /* 兜底：没有任何进行中的目标时，今日台不能只是空白
         ⚠️ 判据用「未归档」而不是 GOALS.length：全归档了还提示「所有目标都已达成」
            是错的 —— 归档不等于达成。 */
      var hasGoals = DB.GOALS.filter(function (g) { return !g.archived; }).length > 0;
      var empty = U.el('div', 'empty');
      empty.innerHTML = hasGoals
        ? '所有目标都已达成 🎉<br><br>想继续练的话，可以为项目新建一个目标，或者直接去项目里挑题。'
        : '还没有学习目标。<br><br>目标决定「今天做什么」—— 先建一个，比如「软考刷完 40 题」。';
      todoCard.appendChild(empty);
      var ebtn = U.el('div', 'btn-row');
      var bNew = U.el('button', 'btn btn-primary', '＋ 新建目标');
      bNew.onclick = function () { Router.go('goals'); };
      ebtn.appendChild(bNew);
      var bFree = U.el('button', 'btn btn-ghost', '自由练习（直接挑项目）');
      bFree.onclick = function () { Router.go('practice'); };
      ebtn.appendChild(bFree);
      todoCard.appendChild(ebtn);
    } else {
      tasks.forEach(function (t) {
        var g = t.goal, proj = t.project;
        /* 任务描述：按目标类型给不同的「今天做什么」 */
        var what;
        if (t.topic === '连续性') {
          what = '任选一个项目做 <b>' + Math.max(1, Math.round(t.suggest)) + '</b> 题保底，保住连续性';
        } else if (t.topic === '掌握度') {
          what = proj
            ? '去练 <b>' + U.esc(proj.name) + '</b>，把平均掌握度从 ' + U.pct(DB.goalProgress(g) * g.total / 100) + '% 提上去'
            : '去练相关项目，把平均掌握度提上去';
        } else if (t.suggest >= 1) {
          what = '今天做 <b>' + t.suggest + '</b> ' + U.esc(g.unit);
        } else {
          what = '进度宽裕，随缘练即可';
        }

        var statusPill = t.status === 'behind' || t.status === 'overdue'
          ? '<span class="pill danger">落后</span>'
          : '<span class="pill green">正常</span>';

        var row = U.el('div', 'todo clickable');
        row.innerHTML =
          '<div class="left">' +
            '<span class="goal-dot" style="background:' + g.color + ';width:10px;height:10px;border-radius:50%;flex:none"></span>' +
            '<div style="min-width:0">' +
              '<div style="font-weight:600;font-size:var(--fs-small)">' + U.esc(g.name) + ' ' + statusPill + '</div>' +
              '<div class="hint-inline">' + what + '</div>' +
            '</div>' +
          '</div>' +
          '<div class="right">' +
            '<span class="pill grey">还剩 ' + t.remain + ' ' + U.esc(g.unit) + '</span>' +
            '<span class="btn btn-primary btn-sm">开始 →</span>' +
          '</div>';
        row.onclick = function () {
          Router.go('practice', proj ? ('project=' + proj.id) : '');
        };
        todoCard.appendChild(row);
      });
    }

    /* 今日已完成（自动统计，不派任务） */
    var doneRow = U.el('div', 'todo');
    doneRow.style.borderTop = '1px solid var(--border-soft)';
    doneRow.style.marginTop = 'var(--space-2)';
    doneRow.innerHTML = '<div class="left"><span class="pill green">今日已完成</span>' +
      '<span class="name">已练 <b class="num">' + reviewsToday + '</b> 题' +
      (reviewsToday ? '，用时约 ' +
        Math.round(DB.reviewsOn(DB.TODAY).reduce(function (s, r) { return s + r.responseTimeMs; }, 0) / 60000) +
        ' 分钟' : '') +
      '</span></div>' +
      '<div class="right"><span class="hint-inline">' + (reviewsToday ? '继续保持' : '还没开始') + '</span></div>';
    todoCard.appendChild(doneRow);

    box.appendChild(todoCard);

    /* ---------- 三、目标进度（只显示**进行中**的 —— 用户 2026-10-16 决定） ----------
       ⚠️ 已完成的移出今日台：那是归档数据，天天挂在「今日」看板上没有信息量。
          要看归档去「学习目标」页。
       ⚠️ 2026-10-28 补：`archived` 也要排除。之前只排除 done，
          归档掉的目标照样挂在「今天做什么」里 —— 归档等于没归。 */
    var running = DB.GOALS.filter(function (g) {
      return !g.archived && DB.goalStatus(g) !== 'done';
    });
    var doneCount = DB.GOALS.filter(function (g) {
      return !g.archived && DB.goalStatus(g) === 'done';
    }).length;

    var goalCard = U.el('section', 'card');
    goalCard.innerHTML = '<h2>🎯 目标进度</h2>' +
      '<p class="meta">按近期速度推算完成日期，并与截止日对比 —— 落后了会标红' +
      (doneCount ? '　·　已完成 ' + doneCount + ' 个（见「学习目标」页）' : '') + '</p>';

    if (!running.length) {
      var ge = U.el('div', 'empty');
      var liveN = DB.GOALS.filter(function (g) { return !g.archived; }).length;
      ge.innerHTML = liveN
        ? '进行中的目标都已完成 🎉<br><br>要继续的话，新建一个目标吧。'
        : (DB.GOALS.length
          ? '目标都已经归档了 📦<br><br>要重新开始的话，新建一个目标，或者去「学习目标」页把它们取消归档。'
          : '还没有目标 —— 目标决定「今天做什么」。');
      goalCard.appendChild(ge);
    } else {
      var grid = U.el('div', 'board-grid');
      var renderBoardCard = root.VIEWS.goals && root.VIEWS.goals._boardCard;
      running.forEach(function (goal) {
        grid.appendChild(renderBoardCard ? renderBoardCard(goal)
          : U.el('div', 'empty', '（看板卡渲染器未加载）'));
      });
      goalCard.appendChild(grid);
    }

    var gbtn = U.el('div', 'btn-row');
    var b1 = U.el('button', 'btn btn-ghost btn-sm', '管理目标');
    b1.onclick = function () { Router.go('goals'); };
    gbtn.appendChild(b1);
    goalCard.appendChild(gbtn);

    box.appendChild(goalCard);

    /* ---------- 四、近 12 周热力图 ---------- */
    var heatCard = U.el('section', 'card');
    heatCard.innerHTML = '<h2>🗓 学习热力图</h2><p class="meta">近 12 周每天练了多少题</p>';
    heatCard.appendChild(heatGrid(12));
    box.appendChild(heatCard);

    /* ---------- 五、最近学习记录 ---------- */
    var feedCard = U.el('section', 'card');
    feedCard.innerHTML = '<h2>🕒 最近学习记录</h2>';
    var recent = DB.REVIEWS.slice(-12).reverse();
    if (!recent.length) {
      feedCard.appendChild(U.el('div', 'empty', '还没有学习记录。'));
    } else {
      recent.forEach(function (r) {
        var hit = DB.findItem(r.itemId);
        var name = hit ? U.plain(hit.item.front, 34) : r.itemId;
        var ok = r.result === 'correct' || r.result === 'remembered';
        var lbl = r.result === 'skipped' ? '跳过' : (ok ? '答对/记住' : '答错/没记住');
        var row = U.el('div', 'todo');
        row.innerHTML =
          '<div class="left">' +
            '<span class="pill ' + (r.result === 'skipped' ? 'grey' : (ok ? 'green' : 'danger')) + '">' + lbl + '</span>' +
            '<span class="name">' + U.esc(name) + '</span>' +
          '</div>' +
          '<div class="right"><span class="hint-inline">' + r.timestamp.slice(5, 16).replace('T', ' ') + '</span></div>';
        feedCard.appendChild(row);
      });
    }
    var fbtn = U.el('div', 'btn-row');
    var b2 = U.el('button', 'btn btn-ghost btn-sm', '看完整统计');
    b2.onclick = function () { Router.go('stats'); };
    fbtn.appendChild(b2);
    feedCard.appendChild(fbtn);

    box.appendChild(feedCard);
  }

  function card(ico, title, num, unit, sub, iconBg) {
    var c = U.el('div', 'card');
    c.innerHTML =
      '<div class="dash-head">' +
        '<div class="icon-circle" style="background:' + (iconBg || 'var(--bg-accent)') + '">' + ico + '</div>' +
        '<h2>' + U.esc(title) + '</h2>' +
      '</div>' +
      '<div class="big-num">' + num + '<small>' + U.esc(unit) + '</small></div>' +
      '<div class="stat-sub">' + U.esc(sub) + '</div>';
    return c;
  }

  /* 热力图（列=周，行=周一..周日） */
  function heatGrid(weeks) {
    var wrap = U.el('div');
    var days = ['一', '二', '三', '四', '五', '六', '日'];
    var head = U.el('div', 'heat-days');
    days.forEach(function (d) { head.appendChild(U.el('span', null, d)); });
    wrap.appendChild(head);

    var cols = DB.heatmap(weeks);
    var grid = U.el('div', 'heat-grid');
    grid.style.gridTemplateColumns = 'repeat(' + weeks + ', 1fr)';
    grid.style.gridAutoFlow = 'column';
    grid.style.gridTemplateRows = 'repeat(7, 1fr)';
    cols.forEach(function (col) {
      col.forEach(function (cell) {
        var lv = DB.heatLevel(cell.n);
        var cls = 'heat-cell' + (lv ? ' l' + lv : '') + (cell.today ? ' today' : '') + (cell.future ? ' future' : '');
        var c = U.el('div', cls);
        c.title = cell.date + '：' + cell.n + ' 题';
        grid.appendChild(c);
      });
    });
    wrap.appendChild(grid);

    var lg = U.el('div', 'heat-legend');
    lg.innerHTML = '<span>少</span>' +
      '<div class="heat-cell"></div><div class="heat-cell l1"></div><div class="heat-cell l2"></div>' +
      '<div class="heat-cell l3"></div><div class="heat-cell l4"></div><span>多</span>';
    wrap.appendChild(lg);
    return wrap;
  }

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.dashboard = { title: '今日学习台', render: render, heatGrid: heatGrid };
})(window);
