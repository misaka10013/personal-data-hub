/* ============================================================
   视图 · 学习目标 / 进度看板
   ------------------------------------------------------------
   视觉与结构学 workspace-ref 的「进度看板」（用户 2026-10-16 指定）：
     · 顶部四张统计卡（进行中 / 已达成 / 累计练习 / 累计投入）
     · 卡片网格：环形进度 + 右侧指标行 + 「预案」浅底框 + 最近记录
     · 提前/拖后用绿/红加粗；连续天数带火焰
   算法也来自它：eta（预计完成日）、streak（含休息日）、dailySuggest（今日建议量）
   ⚠️ 与它的两条关键差异：① 用不可变的 `id` 关联，**不用目标名**；
    ② **没有打卡表** —— 进度全部从 reviews 事件流派生（做题即打卡）
     （它用名字关联，改名即历史失联 —— 它的 README 自己标了这是最大缺陷）
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router, Store = root.Store;

  var TOPICS = ['掌握度', '总量', '投入时长', '连续性'];
  var COLORS = ['#7FB069', '#A8C8E1', '#E8A87C', '#D67D7D', '#9B8FD6'];
  var UNIT_BY_TOPIC = { '掌握度': '%', '总量': '题', '投入时长': '分钟', '连续性': '天' };

  function render(box, query) {
    var goals = DB.GOALS;

    /* ---------- 归档：单独一段，排在最后 ----------
       ⚠️ 2026-10-28 修：在那之前**全站没有任何视图读 `g.archived`** ——
          后端 archive 明明写成功了（_id 57021a94… archived:true），
          但看板、今日台、统计计数全都照旧 → 用户点两次「归档」都以为没反应。
          规则定死：归档＝历史，不参与「进行中 / 已达成」这两个计数。 */
    var live = goals.filter(function (g) { return !g.archived; });
    var archs = goals.filter(function (g) { return !!g.archived; });

    box.appendChild(U.el('h1', 'page-title', '🎯 学习目标 · 进度看板'));

    /* ---------- 顶部四张统计卡 ---------- */
    var active = live.filter(function (g) { return DB.goalStatus(g) !== 'done'; }).length;
    var doneN = live.length - active;
    /* ⚠️ 没有「打卡表」—— 累计数据全部从复习事件流派生 */
    var allRev = DB.REVIEWS.length;
    var allMin = Math.round(DB.REVIEWS.reduce(function (s, r) { return s + (r.responseTimeMs || 0); }, 0) / 60000);

    var cards = U.el('div', 'stat-cards');
    cards.appendChild(statCard('🎯', '进行中目标', active, 'var(--bg-accent)'));
    cards.appendChild(statCard('✅', '已达成目标', doneN, 'var(--bg-success)'));
    cards.appendChild(statCard('🔥', '累计练习', allRev + ' 题', 'var(--bg-warn)'));
    cards.appendChild(statCard('⏱', '累计投入',
      (allMin >= 60 ? U.trimNum(allMin / 60) + ' 小时' : allMin + ' 分钟'), '#EFE7F8'));
    box.appendChild(cards);

    box.appendChild(U.el('p', 'page-subtitle',
      '进度<b>自动</b>来自练习记录 —— 做题就是打卡，不用手动记　·　按近期速度推算完成日，落后会标红' +
      (archs.length ? '　·　已归档 ' + archs.length + ' 个（见页面最下方，可取消归档）' : '')));

    var row = U.el('div', 'btn-row');
    row.style.marginTop = '0'; row.style.marginBottom = 'var(--space-5)';
    var add = U.el('button', 'btn btn-primary', '＋ 新建目标');
    add.onclick = function () { openEditor(null); };
    row.appendChild(add);
    box.appendChild(row);

    /* 从「学习项目」页点「＋ 为它建个目标」过来时带 ?new=<项目id>：
       直接把弹窗打开并预选好那个项目，省掉一次「再选一遍」。 */
    if (query && query.new) {
      var pj = DB.PROJECTS.filter(function (x) { return x.id === query.new; })[0];
      if (pj) openEditor(null, pj.id);
    }

    if (!goals.length) {
      box.appendChild(U.el('div', 'empty', '还没有目标。点上面「新建目标」开始。'));
      return;
    }

    /* ---------- 看板网格：进行中 → 已达成 → 已归档 ---------- */
    var grid = U.el('div', 'board-grid');
    var running = live.filter(function (g) { return DB.goalStatus(g) !== 'done'; });
    var finished = live.filter(function (g) { return DB.goalStatus(g) === 'done'; });

    running.forEach(function (g) { grid.appendChild(boardCard(g)); });

    if (finished.length) {
      grid.appendChild(U.el('div', 'board-sec-title',
        '✅ 已达成 <span class="cnt">' + finished.length + '</span>'));
      finished.forEach(function (g) { grid.appendChild(boardCard(g)); });
    }

    /* 归档区：默认**展开但灰化**，不折叠。
       为什么不默认收起：收起来了就等于「归档之后什么也看不见」，
       又回到用户这次踩的坑 —— 他要的是「归档看得见、但不干扰日常」。 */
    if (archs.length) {
      grid.appendChild(U.el('div', 'board-sec-title',
        '📦 已归档 <span class="cnt">' + archs.length + '</span>' +
        '<span class="hint-inline">　不参与今日台与上面两个计数，随时可恢复</span>'));
      archs.forEach(function (g) { grid.appendChild(boardCard(g)); });
    }
    box.appendChild(grid);

    box.appendChild(U.el('p', 'hint',
      '💡 进度全部从练习记录自动派生：<b>做题就是打卡</b>，不需要手动记。「预案」那一栏是把「障碍 + 对策」连起来读的 —— 事先写好，真遇到时不用临场做决定。' +
      '连续天数的算法会识别「休息日」（本周首个漏打日自动算休息），不会因为一天没学就断掉。'));
  }

  function statCard(ico, label, value, icoBg) {
    var c = U.el('div', 'stat-card');
    c.innerHTML =
      '<div class="stat-ico" style="background:' + icoBg + '">' + ico + '</div>' +
      '<div class="stat-text"><div class="stat-num">' + value + '</div>' +
      '<div class="stat-lbl">' + U.esc(label) + '</div></div>';
    return c;
  }

  /* ---------- 单个目标卡（板卡） ---------- */
  function boardCard(goal) {
    var p = DB.goalProgress(goal);
    var e = DB.eta(goal);
    var st = DB.goalStatus(goal);
    var done = DB.goalDone(goal);
    var sk = DB.streak(goal.id);
    var sug = DB.dailySuggest(goal);
    var isArch = !!goal.archived;

    var c = U.el('div', 'board-card' +
      (isArch ? ' is-archived' : '') +
      (st === 'done' ? ' is-done' : '') + (st === 'behind' || st === 'overdue' ? ' is-behind' : ''));

    /* 头：色点 + 名称 + 状态徽章（归档优先于进度状态 —— 「已归档」才是它现在的身份） */
    var head = U.el('div', 'board-head');
    head.innerHTML = '<span class="goal-dot" style="background:' + goal.color + '"></span>' +
      '<span class="goal-name">' + U.esc(goal.name) + '</span>' +
      (isArch ? '<span class="badge" style="background:var(--bg-muted);color:var(--text-soft)">📦 已归档</span>' : badge(st));
    c.appendChild(head);

    /* 环形进度 + 右侧指标行 */
    var etaHtml;
    /* 归档目标不再推算完成日 —— 它已经停了，再标「拖后 12 天」只会造成焦虑 */
    if (isArch) etaHtml = '<span class="hint-inline">已停用（历史）</span>';
    else if (e.status === 'done') etaHtml = '<span class="eta-ahead">已达成</span>';
    else if (e.status === 'unknown') etaHtml = '<span class="hint-inline">近 7 天无记录，暂无推算</span>';
    else {
      etaHtml = U.fmtDate(e.date) + ' · ' +
        (e.diff >= 0
          ? '<span class="eta-ahead">提前 ' + e.diff + ' 天</span>'
          : '<span class="eta-behind">拖后 ' + (-e.diff) + ' 天</span>');
    }

    /* 今日建议：只对**可数的练习量**才有意义。
       · 掌握度型不能直接「每天练 1.2%」，所以不显示
       · 归档目标不派任务（它已经不在「今天做什么」里了）
       · 算出来不足 1 的（说明进度很宽裕）也不该显示「0.3 题」这种噪音 */
    var sugHtml = '';
    if (!isArch && goal.topic !== '掌握度' && st !== 'done') {
      if (sug >= 1) {
        sugHtml = '<div class="stat-line"><span class="ico">🎯</span>今日建议 <b>&nbsp;' + sug +
          '&nbsp;</b> ' + U.esc(goal.unit) + '</div>';
      } else if (sug > 0) {
        sugHtml = '<div class="stat-line"><span class="ico">🎯</span><span class="hint-inline">进度宽裕，随缘练即可</span></div>';
      }
    }

    var wrap = U.el('div', 'ring-wrap');
    wrap.innerHTML = ring(p, goal.color) +
      '<div class="ring-stats">' +
        '<div class="stat-line"><span class="ico">📈</span><b>' + done + '</b>&nbsp;/ ' + goal.total + ' ' + U.esc(goal.unit) + '</div>' +
        '<div class="stat-line"><span class="ico streak-flame">🔥</span>连续 <b>&nbsp;' + sk + '&nbsp;</b> 天</div>' +
        '<div class="stat-line"><span class="ico">🗓</span>预计 <b>&nbsp;' + etaHtml + '</b></div>' +
        sugHtml +
      '</div>';
    c.appendChild(wrap);

    /* 预案（把障碍与对策连成一句） */
    if (goal.obstacle || goal.plan) {
      var pl = U.el('div', 'plan-line-board');
      pl.innerHTML = '<b>预案</b> ' +
        (goal.obstacle && goal.plan
          ? '如果<span class="ob">' + U.esc(goal.obstacle) + '</span>，我就' + U.esc(goal.plan)
          : U.esc(goal.plan || goal.obstacle));
      c.appendChild(pl);
    }

    /* 最近记录（可折叠） */
    var logs = DB.logsOf(goal.id).slice().sort(function (a, b) { return a.date < b.date ? 1 : -1; });
    if (logs.length) {
      var lw = U.el('div', 'recent-logs');
      var btn = U.el('button', 'btn btn-ghost btn-sm', '查看 ' + logs.length + ' 天记录 ▾');
      var list = U.el('div');
      list.style.display = 'none';
      list.style.marginTop = '8px';
      logs.slice(0, 8).forEach(function (l) {
        var r = U.el('div', 'feed-row');
        r.innerHTML = '<span class="feed-dot" style="background:' + goal.color + '"></span>' +
          '<span class="feed-main">练习 <b>' + l.amount + '</b> 题' +
            (l.minutes ? '　·　' + l.minutes + ' 分钟' : '') + '</span>' +
          '<span class="feed-date">' + U.fmtDate(l.date) + '</span>';
        list.appendChild(r);
      });
      if (logs.length > 8) {
        list.appendChild(U.el('div', 'hint-inline', '（只显示最近 8 条，共 ' + logs.length + ' 条）'));
      }
      btn.onclick = function () {
        var open = list.style.display !== 'none';
        list.style.display = open ? 'none' : 'block';
        btn.textContent = open ? ('查看 ' + logs.length + ' 天记录 ▾') : '收起记录 ▴';
      };
      lw.appendChild(btn);
      lw.appendChild(list);
      c.appendChild(lw);
    }

    /* 操作 */
    var acts = U.el('div', 'btn-row');
    acts.style.marginTop = 'var(--space-3)';

    /* 归档目标：不给「去练」（它已退出日常），只给「取消归档」把它救回来。
       ⚠️ 取消归档必须**在卡片上就能点** —— 藏在「编辑」弹窗里的话，
          误归档之后要先找到它再点两层，等于把回头路做成了迷宫。 */
    if (isArch) {
      var bUn = U.el('button', 'btn btn-primary btn-sm', '↩ 取消归档');
      bUn.onclick = function () {
        Store.unarchiveGoal(goal.id).then(repaint, repaint);
      };
      acts.appendChild(bUn);
    } else if (goal.linkedProject) {
      /* ⚠️ 没有「打卡」按钮 —— 做练习题本身就是打卡（用户 2026-10-16 决定）。
         这里给的是「去练」：练完事件流会自动推进这个目标的进度。 */
      var proj = DB.PROJECTS.filter(function (x) { return x.id === goal.linkedProject; })[0];
      if (proj) {
        var bGo = U.el('button', 'btn btn-primary btn-sm', '去练 → 进度自动更新');
        bGo.onclick = function () { Router.go('practice', 'project=' + proj.id); };
        acts.appendChild(bGo);
      }
    } else {
      var bGo2 = U.el('button', 'btn btn-primary btn-sm', '去练 → 进度自动更新');
      bGo2.onclick = function () { Router.go('practice'); };
      acts.appendChild(bGo2);
    }

    var bEd = U.el('button', 'btn btn-ghost btn-sm', '编辑');
    bEd.onclick = function () { openEditor(goal); };
    acts.appendChild(bEd);
    c.appendChild(acts);

    return c;
  }

  /* 写操作之后的统一重绘：成功要重绘（分区变了），失败也要重绘（内存已回滚）。
     ⚠️ 只写 `Router.load()` 在成功路径上会让界面停留在旧分区 —— 这就是「没反应」。 */
  function repaint() { Router.load(); }

  function badge(st) {
    var map = {
      done: ['已完成', 'var(--ok)', 'var(--bg-success)'],
      behind: ['落后', 'var(--danger)', 'var(--bg-danger)'],
      overdue: ['已逾期', 'var(--danger)', 'var(--bg-danger)'],
      ontrack: ['正常', 'var(--brand-strong)', 'var(--bg-brand-soft)']
    };
    var m = map[st] || map.ontrack;
    return '<span class="badge" style="background:' + m[2] + ';color:' + m[1] + '">' + m[0] + '</span>';
  }

  /* 环形进度 SVG（stroke-dasharray 画弧） */
  function ring(pctVal, color) {
    var p = Math.max(0, Math.min(1, pctVal));
    var R = 40, C = 2 * Math.PI * R;
    var off = C * (1 - p);
    return '<div class="ring">' +
      '<svg width="96" height="96" viewBox="0 0 96 96" aria-hidden="true">' +
        '<circle cx="48" cy="48" r="' + R + '" fill="none" stroke="#EEF0F6" stroke-width="10"/>' +
        '<circle cx="48" cy="48" r="' + R + '" fill="none" stroke="' + color + '" stroke-width="10" ' +
          'stroke-linecap="round" stroke-dasharray="' + C.toFixed(1) + '" ' +
          'stroke-dashoffset="' + off.toFixed(1) + '" style="transition:stroke-dashoffset .6s ease"/>' +
      '</svg>' +
      '<div class="pct"><b>' + Math.round(p * 100) + '%</b><span>完成率</span></div>' +
    '</div>';
  }

  /* ---------- 新建 / 编辑弹窗 ---------- */
  function openEditor(goal, presetProject) {
    var isNew = !goal;
    var g = goal || {
      id: U.uid('g'), name: '', unit: '题', total: 100, done: 0,
      deadline: U.addDays(DB.TODAY, 30), color: COLORS[0], topic: '总量',
      obstacle: '', plan: '', linkedProject: presetProject || ''
    };

    var m = U.modal({ title: isNew ? '新建学习目标' : '编辑目标' });
    var f = U.el('div');
    f.innerHTML =
      '<div class="field"><label>目标名称</label><input class="input" id="gName" value="' + U.attr(g.name) + '" placeholder="如：软考一次过"></div>' +
      '<div class="field-row">' +
        '<div class="field"><label>目标类型</label><select class="select" id="gTopic">' +
          TOPICS.map(function (t) { return '<option' + (t === g.topic ? ' selected' : '') + '>' + t + '</option>'; }).join('') +
        '</select></div>' +
        '<div class="field"><label>单位</label><input class="input" id="gUnit" value="' + U.attr(g.unit) + '"></div>' +
      '</div>' +
      '<div class="field-row">' +
        '<div class="field"><label>总量</label><input class="input" id="gTotal" type="number" min="1" value="' + g.total + '"></div>' +
        '<div class="field"><label>截止日期</label><input class="input" id="gDeadline" type="date" value="' + U.attr(g.deadline) + '"></div>' +
      '</div>' +
      '<div class="field"><label>关联学习项目（可选）</label>' +
        '<select class="select" id="gProj"><option value="">不关联</option>' +
          /* ⚠️ 归档项目不给选（它的题没加载，关联了也派不出任务）。
             但**已经关联上的要留着**：否则打开编辑框就把原关联悄悄改成「不关联」，
             保存一下就丢了 ——「看起来什么也没动」的丢失最难发现。 */
          DB.PROJECTS.filter(function (p) {
            return p.status !== 'archived' || p.id === g.linkedProject;
          }).map(function (p) {
            return '<option value="' + p.id + '"' + (p.id === g.linkedProject ? ' selected' : '') + '>' +
              U.esc(p.name) + (p.status === 'archived' ? '（已归档）' : '') + '</option>';
          }).join('') +
        '</select></div>' +
      '<div class="field"><label>配色（用于环形进度与色点）</label><div class="chip-row" id="gColors">' +
        COLORS.map(function (c) {
          return '<span class="chip' + (c === g.color ? ' on' : '') + '" data-c="' + c + '" ' +
            'style="background:' + (c === g.color ? c : '') + ';border-color:' + c + ';min-width:44px">　</span>';
        }).join('') +
      '</div></div>' +
      '<div class="field"><label>最容易拦住我的障碍（选填）</label>' +
        '<input class="input" id="gObstacle" value="' + U.attr(g.obstacle) + '" placeholder="如：下班太累，回家只想躺着"></div>' +
      '<div class="field"><label>如果它出现，我就……（选填）</label>' +
        '<textarea class="textarea" id="gPlan" placeholder="如：把练习量降到 10 题，但不断连续">' + U.esc(g.plan) + '</textarea></div>' +
      '<div class="hint">💡 这两栏会连成一句「如果 X，我就 Y」显示在卡片上 —— ' +
      '长期自学最实用的一环，事先写好，真遇到时不用临场做决定。</div>';
    m.body.appendChild(f);

    var chosen = g.color;
    Array.prototype.forEach.call(f.querySelectorAll('#gColors .chip'), function (ch) {
      ch.onclick = function () {
        chosen = ch.getAttribute('data-c');
        Array.prototype.forEach.call(f.querySelectorAll('#gColors .chip'), function (x) {
          x.classList.remove('on'); x.style.background = '';
        });
        ch.classList.add('on'); ch.style.background = chosen;
      };
    });

    var unitEl = f.querySelector('#gUnit');
    var touched = false;
    unitEl.addEventListener('input', function () { touched = true; });
    f.querySelector('#gTopic').addEventListener('change', function () {
      if (!touched) unitEl.value = UNIT_BY_TOPIC[this.value] || '个';
    });

    m.foot.innerHTML = '<span class="sp"></span>';
    var cancel = U.el('button', 'btn btn-ghost', '取消');
    cancel.onclick = m.close;
    m.foot.appendChild(cancel);

    var save = U.el('button', 'btn btn-primary', isNew ? '创建' : '保存');
    save.onclick = function () {
      var name = f.querySelector('#gName').value.trim();
      if (!name) { U.toast('目标名称不能为空'); return; }
      var total = Number(f.querySelector('#gTotal').value);
      if (!(total > 0)) { U.toast('总量必须是正数'); return; }
      g.name = name;
      g.topic = f.querySelector('#gTopic').value;
      g.unit = f.querySelector('#gUnit').value.trim() || '个';
      g.total = total;
      g.deadline = f.querySelector('#gDeadline').value || U.addDays(DB.TODAY, 30);
      g.color = chosen;
      g.linkedProject = f.querySelector('#gProj').value;
      g.obstacle = f.querySelector('#gObstacle').value.trim();
      g.plan = f.querySelector('#gPlan').value.trim();
      m.close();
      /* ⚠️ 真实页面：写操作走 Store（先改内存让界面立刻响应，再落库，失败回滚 + 报错）。
         原型这里是 `DB.GOALS.push(g)` —— 只改内存、刷新即还原。
         Store 的提示语由 afterWrite 统一给，所以这里不再 toast「已保存」。 */
      if (isNew) Store.addGoal(g);
      else Store.updateGoal(g.id, g);
      Router.load();
    };
    m.foot.appendChild(save);

    /* 删除（编辑态才有） */
    if (!isNew) {
      var del = U.el('button', 'btn btn-danger btn-sm', '删除');
      del.onclick = function () {
        if (!confirm('删除目标「' + g.name + '」？\n\n（已完成的建议用「归档」而不是删除 —— 归档留着当历史）')) return;
        m.close();
        Store.delGoal(g.id);
        Router.load();
      };
      m.foot.insertBefore(del, m.foot.firstChild);

      /* 归档入口：用户说过「已完成的目标就是归档数据」，
         所以「做完了」的默认动作是归档，不是删掉。
         已经归档的，这里换成「取消归档」—— 同一个位置放它的反向操作，不用去别处找。 */
      var arc = U.el('button', 'btn btn-ghost btn-sm', g.archived ? '取消归档' : '归档');
      arc.onclick = function () {
        m.close();
        if (g.archived) {
          Store.unarchiveGoal(g.id).then(repaint, repaint);
          return;
        }
        if (!confirm('把「' + g.name + '」归档？\n\n归档后不再出现在今日台（那里只显示进行中的），但数据保留，随时可取消归档。')) return;
        Store.archiveGoal(g.id).then(repaint, repaint);
      };
      m.foot.insertBefore(arc, m.foot.firstChild);
    }
  }

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.goals = { title: '学习目标', render: render, _ring: ring, _boardCard: boardCard };
})(window);
