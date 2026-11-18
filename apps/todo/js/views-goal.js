/* ==========================================================================
 * views-goal.js — 目标视图：进度 / 健康度 / 下一步 / 事项执行顺序（goalSort）
 * --------------------------------------------------------------------------
 * 数据全部来自后端算好的 self / roll，前端只负责措辞和排版
 *
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* =========================================================
 * 目标视图（2026-10-31 加）
 * ---------------------------------------------------------
 * 只回答三个问题，别的一概不做：
 *   ① 这个目标最近动过没有（休眠几天）
 *   ② 还差多少（几项 / 完成几项 / 几项没排期）
 *   ③ 下一步是哪一条（不用去翻那 40 条任务）
 *
 * ★ 刻意没做：依赖箭头、关键路径、工期甘特条。
 *   「获得稳定养老工作」这种目标是 any-of 的路径集合（考公/考编/国企三选一），
 *   不是 all-of 的工作包。画成甘特会得到「还差 3 条路径没完成」的假进度，
 *   而这三条本来就是三选一。详见后端 todo.js 里 GOAL_ROLES 那段注释。
 *
 * 数据全部来自后端算好的 self / roll，前端只负责措辞和排版 ——
 * 健康度如果前端自己算，日历/看板/统计三处迟早算出三个不一样的数。
 * ========================================================= */

/* 哪些状态算「该看一眼了」。
   ★ 只在这里定义一次：顶栏副标题和侧边栏徽标都用它。
     各写一份的后果是「顶部说 1 个在休眠、侧边栏显示 2」，用户不知道该信哪个。 */
var GOAL_ATTENTION = ['idle', 'stale', 'parked', 'never'];
function goalNeedAttention(st) {
  return !!(st && GOAL_ATTENTION.indexOf(st.state) > -1);
}

/* 状态枚举 → 中文 + 配色。文案放前端：改措辞不用重新部署云函数。 */
function goalStateOf(st) {
  if (!st) return { label: '—', cls: 'idle' };
  switch (st.state) {
    case 'done': return { label: '全部完成', cls: 'ok' };
    case 'empty': return { label: '还没挂事项', cls: 'idle' };
    case 'active': return { label: '在推进', cls: 'ok' };
    case 'idle': return { label: (st.idleDays || 0) + ' 天没动', cls: 'warn' };
    case 'stale': return { label: '休眠 ' + (st.idleDays || 0) + ' 天', cls: 'bad' };
    case 'parked': return { label: '全都没排期', cls: 'warn' };
    case 'never': return { label: '还没开始', cls: 'warn' };
    default: return { label: '—', cls: 'idle' };
  }
}
function goalRoleOf(role) {
  if (role === 'path') return { label: '路径', cls: 'path' };
  if (role === 'enabler') return { label: '解锁', cls: 'enabler' };
  return { label: '根目标', cls: 'root' };
}
/* 日期显示成 11-02；空日期给中性词而不是空白 */
function goalDayTxt(d) {
  return d ? String(d).slice(5) : '未排期';
}

/**
 * 拉目标数据。
 * ⚠️ 失败时**必须**把 S.goals 从 null 变成 []：renderGoalsView 用
 *    `S.goals === null` 判断「还没加载并顺手发起请求」，一直是 null 就会
 *    每次渲染都发一次请求 → 失败 → 再渲染，变成死循环刷接口。
 */
function loadGoals(cb) {
  var db = getDB();
  if (!db || !db.goalsList) {
    S.goals = []; S.goalsLegacy = [];
    S.goalsHint = '目标功能要登录后才能用';
    if (cb) cb();
    return;
  }
  db.goalsList().then(function (j) {
    S.goals = j.goals || [];
    S.goalsLegacy = j.legacy || [];
    S.goalsHint = j.hint || '';
    if (cb) cb();
  }).catch(function (e) {
    console.error('[goals] 读取失败:', e);
    S.goals = []; S.goalsLegacy = [];
    S.goalsHint = '读取目标失败：' + errBrief(e);
    if (cb) cb();
  });
}

/** 挂在这个目标下的事项（前端只认 goalId，字符串 goal 不管） */
function goalItemsOf(gid) {
  if (!gid) return [];
  var list = (S.tasks || []).filter(function (t) { return t.goalId === gid; });
  /* 手动排过顺序（goalSort>0）就完全按它走，**已完成的也不下沉**。
     「第 1 周做完了、第 2 周还没开始」，第 1 周必须留在原位才能看出走到哪儿了；
     按完成状态重排会把它踢到最末尾，顺序信息就白排了。 */
  var ordered = false;
  for (var i = 0; i < list.length; i++) {
    if (Number(list[i].goalSort) > 0) { ordered = true; break; }
  }
  return list.sort(function (a, b) {
    if (ordered) {
      var oa = Number(a.goalSort) || 9999, ob = Number(b.goalSort) || 9999;
      if (oa !== ob) return oa - ob;
    } else if (!!a.done !== !!b.done) {
      return a.done ? 1 : -1;
    }
    if (!a.date && !b.date) return (Number(a.sort) || 0) - (Number(b.sort) || 0);
    if (!a.date) return 1;
    if (!b.date) return -1;
    return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
  });
}

function renderGoalsView() {
  if (S.goals === null) {
    swapContent('<div class="empty"><div class="empty-ico">' + svgIcon('flag') + '</div>' +
      '<h4>正在读目标…</h4><p>目标树 + 每个目标的健康度</p></div>');
    loadGoals(function () { if (S.view === 'goals') refreshAll(); });
    return;
  }

  var gs = S.goals || [];
  var byId = {};
  gs.forEach(function (g) { byId[g._id] = g; });

  /* 归档的判断放在最前面：已归档的目标既不算进「N 个目标」，也不铺卡片。
     ★ 只按 root 分组：子目标跟着它爹一起去归档区，不单独判断 ——
       否则会出现「父目标收起来了，子目标还在上面飘着」的怪样子。 */
  var roots = [], loose = [], kidsBy = {}, archRoots = [];
  gs.forEach(function (g) {
    var p = (g.parentId && byId[g.parentId]) ? g.parentId : '';
    if (p) { (kidsBy[p] = kidsBy[p] || []).push(g); return; }
    if (g.role !== 'root') { loose.push(g); return; }
    if (g.status === 'archived') archRoots.push(g);
    else roots.push(g);
  });

  var linked = 0;
  (S.tasks || []).forEach(function (t) { if (t.goalId) linked++; });

  var html = '<div class="view-bar">' +
    '<button class="btn btn-pri view-add" data-goaladd>' + svgIcon('plus') + '新建目标</button>' +
    '<div class="view-note">' +
    (gs.length
      ? (roots.length + ' 个目标' +
        (archRoots.length ? ' · ' + archRoots.length + ' 个已归档' : '') +
        ' · ' + linked + ' / ' + (S.tasks || []).length + ' 条事项挂了目标')
      : '目标回答的是「这条事为了什么」，不是「哪天做」') +
    '</div></div>';

  if (S.goalsHint) {
    html += '<div class="goal-none" style="margin-bottom:12px">' + esc(S.goalsHint) + '</div>';
  }

  if (!gs.length) {
    html += '<div class="empty"><div class="empty-ico">' + svgIcon('flag') + '</div>' +
      '<h4>还没有目标</h4>' +
      '<p>比如「获得稳定养老工作」：底下挂考公 / 考编 / 国开本科几条路径，' +
      '再把已经排上日历的事挂到对应路径上。</p>' +
      '<button data-goaladd>+ 新建第一个目标</button></div>';
  } else {
    roots.forEach(function (g) { html += goalCardHtml(g, kidsBy[g._id] || []); });
    if (loose.length) {
      html += '<div class="goal-sec"><h4>没挂在根目标下的 <span class="n">' + loose.length + '</span></h4></div>';
      loose.forEach(function (g) { html += goalCardHtml(g, kidsBy[g._id] || []); });
    }
    /* 已归档的单独一格，默认只留一个展开按钮。
       归档要解决的正是「一直堆在列表里」，所以收起是默认而不是可选。 */
    if (archRoots.length) {
      var openArc = !!S.showArchivedGoals;
      html += '<div class="goal-sec"><h4>已归档 <span class="n">' + archRoots.length + '</span></h4>' +
        '<button class="goal-more-items" data-archtoggle="1">' +
        (openArc ? '收起' : '展开这 ' + archRoots.length + ' 个已归档的目标') + '</button></div>';
      if (openArc) {
        archRoots.forEach(function (g) { html += goalCardHtml(g, kidsBy[g._id] || []); });
      }
    }
  }

  /* 存量数据兜底：200 条里有 28 条只带 goal 字符串、没有 goalId（当年 AI 写的）。
     ★ 用户 2026-10-31 的实际反应是「我不认识这几个目标，我也没建过」——
       所以这里必须写明白：它们**不是目标**，是几条事项上的一句话标签。
       不自动迁移（迁移错了没法回滚），但也不该只有「认领」一条出路：
       认领→删目标→又冒出来，是个绕不出去的圈，所以补了「不要了」。 */
  var lg = S.goalsLegacy || [];
  if (lg.length) {
    var lgItems = 0;
    lg.forEach(function (x) { lgItems += (x.self && x.self.total) || 0; });
    html += '<div class="goal-sec"><h4>还没挂到目标的旧标签 <span class="n">' + lg.length + '</span></h4>' +
      '<div class="goal-none" style="margin-bottom:8px">这 ' + lg.length +
      ' 个<b>不是目标</b>，是早年 AI 写事项时顺手填在「目标」那一栏里的标签，' +
      '一共 ' + lgItems + ' 条事项带着它们。认领＝变成正式目标；' +
      '不要了＝只把这个标签从事项上摘掉，事项本身一条都不动。</div>' +
      lg.map(function (x) {
        var st = x.self || {};
        return '<div class="gl-row">' +
          '<span class="nm">' + esc(x.name) + '</span>' +
          '<span class="mt">' + (st.total || 0) + ' 项' +
          (st.open ? ' · ' + st.open + ' 未完成' : '') +
          (st.undated ? ' · ' + st.undated + ' 没排期' : '') + '</span>' +
          '<button class="gl-btn" data-claim="' + esc(x.name) + '">认领成目标</button>' +
          '<button class="gl-btn gl-btn-ghost" data-disown="' + esc(x.name) + '">不要了</button>' +
          '</div>';
      }).join('') + '</div>';
  }

  var c = swapContent(html);
  bindGoalEvents(c);
}

function goalCardHtml(g, kids) {
  var roll = g.roll || g.self || {};
  var st = goalStateOf(roll);
  var rl = goalRoleOf(g.role);

  /* 事项按「这个目标 + 它下面的子目标」一起看 —— 根目标通常自己一条都不挂，
     事项全在子目标下面。只看自己的话，头部的「下一步」永远是空的。 */
  var mine = goalItemsOf(g._id);
  var tree = mine.slice();
  /* 只要这棵树里有一条手动排过顺序，就整体保留 goalItemsOf 给的顺序，
     不再按日期重排 —— 否则「下一步」会被日期抢走，P0 还没做就指向 P3。 */
  var anyOrder = mine.some(function (t) { return Number(t.goalSort) > 0; });
  (kids || []).forEach(function (k) {
    var ks = goalItemsOf(k._id);
    if (!anyOrder && ks.some(function (t) { return Number(t.goalSort) > 0; })) anyOrder = true;
    tree = tree.concat(ks);
  });
  var openTree = tree.filter(function (t) { return !t.done; });
  if (!anyOrder) {
    openTree = openTree.sort(function (a, b) {
      if (!a.date && !b.date) return 0;
      if (!a.date) return 1;
      if (!b.date) return -1;
      return a.date < b.date ? -1 : (a.date > b.date ? 1 : 0);
    });
  }

  var t0s = ymd(today0());
  var meta = [];
  if (g.why) meta.push(esc(g.why));
  if (g.deadline) meta.push('截止 ' + esc(g.deadline));

  var h = '<div class="goal-card">' +
    '<div class="goal-hd">' +
    '<span class="goal-ico">' + svgIcon('flag') + '</span>' +
    '<h3>' + esc(g.name) + '</h3>' +
    '<span class="goal-tag ' + rl.cls + '">' + rl.label + '</span>' +
    '<span class="goal-st ' + st.cls + '">' + st.label + '</span>' +
    '<button class="goal-more" data-goaledit="' + esc(g._id) + '" title="编辑目标">' + svgIcon('more') + '</button>' +
    '</div>';

  if (meta.length) h += '<div class="goal-why">' + meta.join(' · ') + '</div>';

  h += '<div class="goal-bar"><i class="' + ((roll.progress || 0) >= 100 ? 'done' : '') +
    '" style="width:' + Math.max(0, Math.min(100, roll.progress || 0)) + '%"></i></div>' +
    '<div class="goal-nums">' +
    '<span><b>' + (roll.total || 0) + '</b> 项</span>' +
    '<span><b>' + (roll.done || 0) + '</b> 完成</span>' +
    (roll.open ? '<span class="warn">' + roll.open + ' 未完成</span>' : '') +
    (roll.undated ? '<span class="warn">' + roll.undated + ' 没排期</span>' : '') +
    (roll.overdue ? '<span class="warn">' + roll.overdue + ' 逾期</span>' : '') +
    '</div>';

  /* 下一步：这是整块卡片的重点，排在事项列表前面 */
  if (openTree.length) {
    var nx = openTree[0];
    var isOver = nx.date && nx.date < t0s;
    h += '<div class="goal-next" data-goalitem="' + esc(nx.id) + '">' +
      '<span class="lb">下一步</span>' +
      '<span class="tt">' + esc(nx.title) + '</span>' +
      '<span class="dd' + (isOver ? ' over' : '') + '">' + esc(goalDayTxt(nx.date)) + '</span>' +
      '</div>';
  } else if (roll.total) {
    h += '<div class="goal-none">这个目标下的事都做完了' +
      (roll.total ? '（共 ' + roll.total + ' 项）' : '') + '</div>';
  } else {
    h += '<div class="goal-none">还没把任何事项挂到这个目标上 —— 挂上去才会有「下一步」</div>';
  }

  /* 只列这个目标自己的事项（子目标各有各的卡片行，不在这里重复铺）。
     序号 = 在这个目标里的执行顺序；第一条没完成的标「现在做」，
     这是全站唯一能回答「我现在该动哪一条」的地方。 */
  var nowId = '';
  for (var ni = 0; ni < mine.length; ni++) {
    if (!mine[ni].done) { nowId = mine[ni].id; break; }
  }
  var reordering = (S.goalReorder === g._id);

  function itemRow(t, idx) {
    var ddCls = !t.date ? ' none' : (t.date < t0s ? ' over' : '');
    /* 排序模式下把日期让位给 ▲▼：正在排顺序的时候不关心哪天做，
       两个日期和两个按钮挤一行在手机上必折行。
       首/尾那颗置灰 —— 点了没反应又没有反馈是最气人的（其实也没法挪）。 */
    var canUp = idx > 0, canDn = idx < mine.length - 1;
    var ordCell = reordering
      ? '<button class="goal-mv" data-goalmv="up" data-gid="' + esc(g._id) +
      '" data-iid="' + esc(t.id) + '" title="上移"' + (canUp ? '' : ' disabled') + '>▲</button>' +
      '<button class="goal-mv" data-goalmv="down" data-gid="' + esc(g._id) +
      '" data-iid="' + esc(t.id) + '" title="下移"' + (canDn ? '' : ' disabled') + '>▼</button>'
      : '';
    var ddCell = reordering ? '' :
      '<span class="dd' + ddCls + '">' + esc(goalDayTxt(t.date)) + '</span>';
    return '<div class="goal-item' + (t.done ? ' done' : '') + (t.id === nowId ? ' now' : '') +
      '" data-goalitem="' + esc(t.id) + '">' +
      '<span class="no">' + (idx + 1) + '</span>' + ordCell +
      '<span class="ck">' + (t.done ? svgIcon('check') : '') + '</span>' +
      '<span class="tt">' + esc(t.title) + '</span>' +
      (t.id === nowId ? '<span class="nowtag">现在做</span>' : '') +
      ddCell +
      '</div>';
  }
  var allRows = mine.map(function (t, i) { return itemRow(t, i); });
  /* 排序时必须全部铺开 —— 只给前 5 条排序，第 6 条永远挪不上来 */
  var headRows = reordering ? allRows : allRows.slice(0, 5);
  var restRows = reordering ? [] : allRows.slice(5);
  if (headRows.length) {
    h += '<div class="goal-items">' + headRows.join('') + '</div>';
    /* ★ 2026-10-31：原来这里是一行死的文字「还有 N 条…」—— 点了没反应，
       于是超过 5 条的目标（「2027省考备考」正好 6 条）永远看不全剩下那些。
       改成按钮，点开就把剩下的铺出来，再点收起。 */
    if (restRows.length) {
      h += '<div class="goal-items" data-goalrest="' + esc(g._id) + '" hidden>' +
        restRows.join('') + '</div>' +
        '<button class="goal-more-items" data-goalmore="' + esc(g._id) + '">' +
        '还有 ' + restRows.length + ' 条 · 展开</button>';
    }
    if (mine.length > 1) {
      h += '<button class="goal-more-items goal-ordbtn" data-goalreorder="' + esc(g._id) + '">' +
        (reordering ? '✓ 排好了' : '⇅ 调整顺序') + '</button>';
    }
  }

  if (kids.length) {
    h += '<div class="goal-kids">' + kids.map(function (k) {
      var kroll = k.roll || k.self || {};
      var kst = goalStateOf(kroll);
      var krl = goalRoleOf(k.role);
      var mt = (kroll.total || 0) + ' 项';
      if (kst.cls !== 'ok' || kst.label === '全部完成') {
        mt += ' · ' + kst.label;
      } else if (kroll.lastDone) {
        /* 只在真的有完成记录时才写「最近 X」——
           没有 lastDone 却显示「还没动」是误导：明明在推进，只是没完成过。 */
        mt += ' · 最近 ' + String(kroll.lastDone).slice(5);
      }
      /* ★ 2026-11-03：原来写死 slice(0,6)，子目标超过 6 条就永远看不全
         （「2027省考练习」正好 8 条 → 只显示 6 条，还找不到"展开"按钮）。
         子目标的 kbox 本来就是 hidden、点行才铺开的，既然用户主动点了，
         就没有再截断的理由，全铺。父目标那层的 5 条+展开按钮保持不变
         —— 那是为了控制卡片默认高度。 */
      var kitems = goalItemsOf(k._id);
      var kbox = '';
      if (kitems.length) {
        kbox = '<div class="goal-kidbox" data-kidbox="' + esc(k._id) + '" hidden>' +
          kitems.map(function (t) {
            var ddCls = !t.date ? ' none' : (t.date < t0s ? ' over' : '');
            return '<div class="goal-item' + (t.done ? ' done' : '') + '" data-goalitem="' + esc(t.id) + '">' +
              '<span class="ck">' + (t.done ? svgIcon('check') : '') + '</span>' +
              '<span class="tt">' + esc(t.title) + '</span>' +
              '<span class="dd' + ddCls + '">' + esc(goalDayTxt(t.date)) + '</span></div>';
          }).join('') + '</div>';
      }
      return '<div class="goal-kid" data-goalkid="' + esc(k._id) + '">' +
        '<span class="br">└</span>' +
        '<span class="goal-tag ' + krl.cls + '">' + krl.label + '</span>' +
        '<span class="nm">' + esc(k.name) + '</span>' +
        '<span class="mt">' + esc(mt) + '</span>' +
        '<button class="goal-more" data-goaledit="' + esc(k._id) + '" title="编辑这个目标">' + svgIcon('more') + '</button>' +
        '</div>' + kbox;
    }).join('') + '</div>';
  }

  return h + '</div>';
}

function bindGoalEvents(root) {
  root.addEventListener('click', function (e) {
    var add = e.target.closest('[data-goaladd]');
    if (add) { e.stopPropagation(); openGoalEditor(null); return; }
    var claim = e.target.closest('[data-claim]');
    if (claim) { e.stopPropagation(); goalClaim(claim.getAttribute('data-claim'), claim); return; }
    var dis = e.target.closest('[data-disown]');
    if (dis) {
      e.stopPropagation();
      var dn = dis.getAttribute('data-disown');
      /* 这是不可逆的（goal 字符串一清就找不回），所以确认一次。
         stack=true：目标视图上有别的浮层时，不能把底下一屏清掉。 */
      confirmModal('把「' + dn + '」这个旧标签摘掉？',
        '只从事项上清掉这个标签，事项本身一条都不删。清掉之后它不会再出现在这里。',
        '摘掉', function () { goalDisown(dn, dis); }, true, true);
      return;
    }
    /* 「还有 N 条 · 展开」：就地铺开剩余事项，不跳页不弹窗 */
    var more = e.target.closest('[data-goalmore]');
    if (more) {
      e.stopPropagation();
      var gid = more.getAttribute('data-goalmore');
      var restBox = root.querySelector('[data-goalrest="' + gid + '"]');
      if (restBox) {
        restBox.hidden = !restBox.hidden;
        var n = restBox.querySelectorAll('.goal-item').length;
        more.textContent = restBox.hidden ? ('还有 ' + n + ' 条 · 展开') : '收起';
      }
      return;
    }
    /* 展开/收起已归档那一格 */
    var at = e.target.closest('[data-archtoggle]');
    if (at) {
      e.stopPropagation();
      S.showArchivedGoals = !S.showArchivedGoals;
      refreshAll();
      return;
    }
    /* 进/出「调整顺序」模式。进出都不写库 —— 每次 ▲▼ 都已经存过了。 */
    var ordBtn = e.target.closest('[data-goalreorder]');
    if (ordBtn) {
      e.stopPropagation();
      var ogid = ordBtn.getAttribute('data-goalreorder');
      S.goalReorder = (S.goalReorder === ogid) ? '' : ogid;
      refreshAll();
      return;
    }
    var mv = e.target.closest('[data-goalmv]');
    if (mv) {
      e.stopPropagation();
      goalMoveItem(mv.getAttribute('data-gid'), mv.getAttribute('data-iid'),
        mv.getAttribute('data-goalmv'));
      return;
    }
    var ed = e.target.closest('[data-goaledit]');
    if (ed) { e.stopPropagation(); openGoalEditor(ed.getAttribute('data-goaledit')); return; }
    /* 点子目标行 = 就地展开它下面的事项（不跳页、不弹窗）；
       它一条事项都没有时才退回「打开编辑」—— 点了没反应最让人困惑。 */
    var kid = e.target.closest('[data-goalkid]');
    if (kid) {
      e.stopPropagation();
      var kbox = root.querySelector('[data-kidbox="' + kid.getAttribute('data-goalkid') + '"]');
      if (kbox) {
        kbox.hidden = !kbox.hidden;
        kid.classList.toggle('open', !kbox.hidden);
      } else {
        openGoalEditor(kid.getAttribute('data-goalkid'));
      }
      return;
    }
    var it = e.target.closest('[data-goalitem]');
    if (it) { e.stopPropagation(); openTaskDetail(it.getAttribute('data-goalitem')); return; }
  });
}

/* 认领：把「只有 goal 字符串」的一批存量事项挂到一个新建或同名的目标上。
   后端只回填 goalId，绝不改标题/日期/状态 —— 认领不是批量编辑。 */
function goalClaim(name, btn) {
  var db = getDB();
  if (!db || !db.goalsWrite) return;
  if (btn) { btn.disabled = true; btn.textContent = '认领中…'; }
  db.goalsWrite({ action: 'claim', name: name }).then(function (j) {
    toast('「' + name + '」已变成目标' + (j.patched ? '，' + j.patched + ' 条事项挂了上来' : '（这些事项之前已挂过）'));
    loadGoals(function () { refreshAll(); });
  }).catch(function (e) {
    console.error('[goals] 认领失败:', e);
    toastErr('认领失败', e);
    if (btn) { btn.disabled = false; btn.textContent = '认领成目标'; }
  });
}

/* 目标内顺序调整（2026-11-01 加）
   ★ 每次改动都把这个目标下**所有**事项的 goalSort 重写成 1..N。
     只改被挪动的那两条会跟邻居撞号（比如两条都是 3），之后顺序就随缘了。
   先本地改好再发请求：▲ 点下去界面立刻动，失败才回滚 —— 等一个来回再动会像卡住。
   顺带说明为什么不做「前一条没完成就锁住后一条」：
   同一个目标下经常混着并列的事（牙齿矫正的换牙套和复诊有先后，
   打造个人产出的四条想法却是并行的），硬判依赖会把并行的锁死。
   顺序只用来回答「现在该动哪条」，不用来禁止操作。 */
function goalMoveItem(gid, iid, dir) {
  if (!gid || !iid) return;
  var list = goalItemsOf(gid);
  var i = -1;
  for (var k = 0; k < list.length; k++) { if (list[k].id === iid) { i = k; break; } }
  if (i < 0) return;
  var j = dir === 'up' ? i - 1 : i + 1;
  if (j < 0 || j >= list.length) return;

  var backup = {};
  list.forEach(function (t) { backup[t.id] = Number(t.goalSort) || 0; });

  var tmp = list[i]; list[i] = list[j]; list[j] = tmp;
  var ids = list.map(function (t) { return t.id; });
  list.forEach(function (t, idx) { t.goalSort = idx + 1; });
  refreshAll();

  var db = getDB();
  if (!db || !db.goalsWrite) { toast('没登录，顺序改不了'); return; }
  db.goalsWrite({ action: 'reorder', goalId: gid, ids: ids }).then(function (r) {
    if (r && r.failed) toast('有 ' + r.failed + ' 条顺序没存上，再挪一次');
  })['catch'](function (e) {
    console.error('[goals] 排序失败:', e);
    S.tasks.forEach(function (t) {
      if (Object.prototype.hasOwnProperty.call(backup, t.id)) t.goalSort = backup[t.id];
    });
    refreshAll();
    toastErr('调整顺序失败', e);
  });
}

/* 丢弃一个旧标签（2026-11-01 加）
   起因就是用户踩的那个圈：认领 → 删目标 → 事项 goalId 被清空、可 goal 字符串
   还在 → 又回到「未认领」。删目标时特意**不清** goal（那是历史信息，删了找不回），
   所以得单独给一个明确的「不要了」：只清 goal 字符串，事项一条都不删。 */
function goalDisown(name, btn) {
  var db = getDB();
  if (!db || !db.goalsWrite) return;
  if (btn) { btn.disabled = true; btn.textContent = '清理中…'; }
  db.goalsWrite({ action: 'disown', name: name }).then(function (j) {
    toast('「' + name + '」这个旧标签清掉了 —— ' +
      (j.cleared || 0) + ' 条事项去掉了它，事项本身没动');
    loadGoals(function () { refreshAll(); });
  })['catch'](function (e) {
    console.error('[goals] 丢弃标签失败:', e);
    toastErr('清掉失败', e);
    if (btn) { btn.disabled = false; btn.textContent = '不要了'; }
  });
}

/* 目标编辑器。新建和编辑共用一套 —— 两套 UI 改起来必然有一边漏字段。
 * opts.stack     —— 叠在别的弹窗上面（从事项编辑器点「＋ 新建」时用），
 *                   不传的话底下那屏刚填的任务内容会被 root.innerHTML='' 清掉。
 * opts.onCreated —— 新建成功后的回调，参数是刚建的目标对象。 */
function openGoalEditor(id, opts) {
  opts = opts || {};
  var g = null;
  (S.goals || []).forEach(function (x) { if (x._id === id) g = x; });
  var isNew = !g;
  if (isNew) g = { _id: '', name: '', role: 'root', parentId: '', deadline: '', why: '' };
  var role = g.role || 'root';

  /* 父目标只允许是「根目标」。
     ★ 这是刻意的硬限制：只有 root 能当爹、root 自己不能有爹 → 树深固定为 2，
       天然不可能成环（A 的爹是 B、B 的爹是 A 那种脏数据根本建不出来）。
       两层对「方向 → 路径」这个用途足够；真需要三层再放开，那时得先加环检测。 */
  var others = (S.goals || []).filter(function (x) {
    return x._id !== id && x.role === 'root';
  });
  var ROLE_HELP = [
    ['root', '根目标', '我要的方向，可能永远不「完成」'],
    ['path', '路径', '达成一条就够（考公 / 考编 / 国企 三选一）'],
    ['enabler', '解锁', '不是路径，但抬高所有路径的成功率']
  ];

  var html = '<div class="modal sm">' +
    '<div class="m-head"><h3>' + (isNew ? '新建目标' : '编辑目标') + '</h3>' +
    '<button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><label>目标</label>' +
    '<input class="inp" id="glName" placeholder="例如：获得稳定养老工作" value="' + esc(g.name) + '" maxlength="40" autofocus></div>' +
    '<div class="field"><label>它在体系里是什么<span class="hint" id="glRoleHint">' + esc(ROLE_HELP[0][2]) + '</span></label>' +
    '<div class="chip-pick" id="glRole">' +
    ROLE_HELP.map(function (o) {
      return '<button class="chip-p' + (role === o[0] ? ' on' : '') + '" data-role="' + o[0] + '">' + esc(o[1]) + '</button>';
    }).join('') + '</div></div>' +
    '<div class="field"><label>挂在哪个目标下<span class="hint">可选，只能挂根目标</span></label>' +
    '<select class="inp" id="glParent">' +
    '<option value="">（不挂 —— 独立目标）</option>' +
    others.map(function (x) {
      return '<option value="' + esc(x._id) + '"' + (g.parentId === x._id ? ' selected' : '') + '>' +
        esc(x.name) + '</option>';
    }).join('') + '</select></div>' +
    '<div class="field"><label>为什么<span class="hint">一句话就够</span></label>' +
    '<input class="inp" id="glWhy" placeholder="例如：为了不为难自己" value="' + esc(g.why || '') + '" maxlength="120"></div>' +
    '<div class="field"><label>截止<span class="hint">可选，模糊的也行</span></label>' +
    '<input class="inp" type="date" id="glDeadline" value="' + esc(g.deadline || '') + '"></div>' +
    '</div>' +
    '<div class="m-foot">' +
    (isNew ? '' : '<button class="btn btn-danger" data-x="del">删除</button>') +
    (isNew ? '' : '<button class="btn btn-sec" data-x="arch">' +
      (g.status === 'archived' ? '取消归档' : '归档') + '</button>') +
    '<div class="spacer"></div>' +
    '<button class="btn btn-sec" data-x="no">取消</button>' +
    '<button class="btn btn-pri" data-x="ok">' + (isNew ? '建立' : '保存') + '</button>' +
    '</div></div>';

  openModal(html, {
    stack: !!opts.stack,
    onMount: function (w) {
      var roleBox = w.querySelector('#glRole');
      var hint = w.querySelector('#glRoleHint');
      roleBox.addEventListener('click', function (e) {
        var b = e.target.closest('[data-role]');
        if (!b) return;
        role = b.getAttribute('data-role');
        Array.prototype.forEach.call(roleBox.querySelectorAll('button'), function (x) {
          x.className = 'chip-p' + (x.getAttribute('data-role') === role ? ' on' : '');
        });
        var hit = ROLE_HELP.filter(function (o) { return o[0] === role; })[0];
        if (hint && hit) hint.textContent = hit[2];
      });

      w.addEventListener('click', function (e) {
        var b = e.target.closest('[data-x]');
        if (!b) return;
        var act = b.getAttribute('data-x');
        if (act === 'no') { closeModal(); return; }

        if (act === 'del') {
          /* 删除是不可撤销的，而且此操作会把事项从目标上摘下来 ——
             所以要说清「事项不会删」，否则没人敢点。 */
          confirmModal('删除这个目标？',
            '目标会被删掉，但它下面的 <b>事项一条都不会删</b>，' +
            '只是不再属于任何目标。子目标会变成独立目标。',
            '删除目标', function () {
              goalWrite({ action: 'delete', id: id }, '目标已删除');
            }, true, true);
          return;
        }

        if (act === 'arch') {
          /* 归档可逆，所以不弹确认 —— 弹了反而显得像危险操作。
             含义要说清：不是删除，事项全留着，只是不在这页占位置了。 */
          var toArc = (g.status !== 'archived');
          closeModal();
          goalWrite({ action: 'update', id: id, status: toArc ? 'archived' : 'active' },
            toArc ? '已归档，在列表最下面能展开找到' : '已取消归档');
          return;
        }

        if (act === 'ok') {
          var name = String((w.querySelector('#glName') || {}).value || '').trim();
          if (!name) { toast('目标名不能为空'); return; }
          var body = {
            action: isNew ? 'add' : 'update',
            id: id,
            name: name,
            role: role,
            parentId: String((w.querySelector('#glParent') || {}).value || ''),
            why: String((w.querySelector('#glWhy') || {}).value || '').trim(),
            deadline: String((w.querySelector('#glDeadline') || {}).value || '')
          };
          if (isNew) delete body.id;
          closeModal();
          goalWrite(body, isNew ? '目标已建立' : '已保存', function (j) {
            if (opts.onCreated) opts.onCreated((j && j.goal) || null);
          });
        }
      });
    }
  });
}

/**
 * 目标写操作的统一出口：成功提示 + 重拉 + 失败提示，别在四处各写一遍。
 * cb(j) 拿到的是服务端原样返回（add/update 会带 goal 字段），
 * 从事项编辑器新建目标时靠它把新目标直接塞进下拉并选中。
 */
function goalWrite(body, okMsg, cb) {
  var db = getDB();
  if (!db || !db.goalsWrite) { toast('目标功能未就绪'); return; }
  db.goalsWrite(body).then(function (j) {
    if (okMsg) toast(okMsg);
    loadGoals(function () {
      /* 目标页才需要重绘；在事项编辑器里叠着弹窗时，重绘目标页会把
         底下的编辑弹窗状态搞乱 —— refreshAll 只重绘 #content，弹窗在
         #modalRoot 里不受影响，但没必要白跑一次 */
      if (S.view === 'goals') refreshAll();
    });
    if (cb) cb(j);
  }).catch(function (e) {
    console.error('[goals] 写入失败:', e);
    toastErr('目标未同步', e);
  });
}

/**
 * 事项编辑器里的「目标」下拉。
 * ★ 目标是用户随时能新建的，所以不能用写死的 select 选项 —— 旁边配一个「新建」，
 *   建完立刻选中，不然用户得先跑去目标页建完再回来改这条事。
 */
function goalPickHtml(curGoalId) {
  var gs = S.goals || [];
  var opts = '<option value="">（不挂目标）</option>' + gs.map(function (g) {
    return '<option value="' + esc(g._id) + '"' + (g._id === curGoalId ? ' selected' : '') + '>' +
      esc(g.name) + (g.role === 'path' ? ' · 路径' : (g.role === 'enabler' ? ' · 解锁' : '')) +
      '</option>';
  }).join('');
  return '<div class="goal-pick">' +
    '<select class="inp" id="edGoal">' + opts + '</select>' +
    '<button type="button" class="gnew" id="edGoalNew">＋ 新建</button>' +
    '</div>' +
    (S.goals === null
      ? '<div class="hint" style="margin-top:5px">正在读目标列表…</div>'
      : (gs.length ? '' : '<div class="hint" style="margin-top:5px">还没有目标，点「新建」建第一个</div>'));
}

function renderCountdownView() {
  var t0 = today0();
  if (!S.countdowns.length) {
    var ce = swapContent('<div class="empty"><div class="empty-ico">' + svgIcon('heart') + '</div>' +
      '<h4>还没有纪念日</h4><p>生日、纪念日、旅行出发日… 把重要的日子放进来，不再错过。</p>' +
      '<button data-cdadd>+ 添加纪念日</button></div>');
    bindCountdownEvents(ce);
    return;
  }
  var all = S.countdowns.slice().sort(function (a, b) {
    return nextOccur(a).getTime() - nextOccur(b).getTime();
  });
  var firstCd = all[0];
  var firstDiff = firstCd ? dayDiff(t0, nextOccur(firstCd)) : 0;
  var cdNote = '共 <b>' + all.length + '</b> 个日子';
  if (firstCd) {
    cdNote += ' · 最近「' + esc(firstCd.name) + '」' +
      (firstDiff === 0 ? '就是今天' : firstDiff > 0 ? '还有 <b>' + firstDiff + '</b> 天' : '已过去 ' + Math.abs(firstDiff) + ' 天');
  }
  var map = {}, gnames = [];
  all.forEach(function (cd) {
    var g = cdGroupOf(cd);
    if (!map[g]) { map[g] = []; gnames.push(g); }
    map[g].push(cd);
  });
  gnames = orderNames(gnames, 'wb_schedule_cdgroup_order');
  var html = '<div class="view-bar">' +
    '<button class="btn btn-pri view-add" data-cdadd>' + svgIcon('plus') + '添加纪念日</button>' +
    '<div class="view-note">' + cdNote + ' · 拖动分组标题可调整顺序</div>' +
    '</div><div class="cd-grid cd-flat">';
  gnames.forEach(function (g) {
    var list = map[g].slice().sort(function (a, b) {
      return nextOccur(a).getTime() - nextOccur(b).getTime();
    });
    var soon = list[0];
    var sdiff = soon ? dayDiff(t0, nextOccur(soon)) : 0;
    html += '<div class="cdgroup" data-cdgroup="' + esc(g) + '">' +
      '<div class="cdgroup-head" data-cdgh="' + esc(g) + '">' +
      '<span class="cdg-drag">' + svgIcon('drag') + '</span>' +
      '<h3>' + esc(g) + '</h3>' +
      '<span class="cdg-cnt">' + list.length + '</span>' +
      '<span class="cdg-line"></span>' +
      (soon ? '<span class="cdg-next">' + (sdiff >= 0 ? '还有 ' + sdiff + ' 天' : '已过 ' + Math.abs(sdiff) + ' 天') + '</span>' : '') +
      '</div>';
    list.forEach(function (cd) {
      var next = nextOccur(cd);
      var diff = dayDiff(t0, next);
      var isRepeat = cd.type !== '倒数日';
      var label = diff === 0 ? '就是今天' : diff > 0 ? '还有' : '已过去';
      html += '<div class="cdcard' + (cd.sys === 'holiday' ? ' cd-holiday' : '') + '" data-cid="' + esc(cd.id || (cd.sys ? 'sys:' + cd.sys : '')) + '" style="background:linear-gradient(135deg,' + esc(cd.color) + ',' + darken(cd.color) + ')">' +
        (cd.sys === 'holiday' ? '<span class="cd-ribbon">' + ((cd.note || '').indexOf('预估') > -1 ? '预估' : 'API') + '</span>' : '') +
        '<div class="cdn">' + esc(cd.name) + '<small>' + esc(cd.type) + (isRepeat ? ' · 每年' : '') + '</small></div>' +
        '<div class="cdv"><b>' + Math.abs(diff) + '</b><span>天 · ' + label + '</span></div>' +
        '<div class="cdfoot">' + svgIcon('calendar') + next.getFullYear() + '-' + pad2(next.getMonth() + 1) + '-' + pad2(next.getDate()) +
        (cd.note ? ' · ' + esc(cd.note) : '') + '</div></div>';
    });
    html += '</div>';
  });
  html += '</div>';
  var c = swapContent(html);
  bindCountdownEvents(c);
}
function nextOccur(cd) {
  var base = parseYmd(cd.date) || today0();
  if (cd.type === '倒数日') return base;
  var t0 = today0();
  var thisYear = new Date(t0.getFullYear(), base.getMonth(), base.getDate());
  if (thisYear.getTime() >= t0.getTime()) return thisYear;
  return new Date(t0.getFullYear() + 1, base.getMonth(), base.getDate());
}
function darken(hex) {
  var h = String(hex || '#177CB0').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  var r = Math.max(0, parseInt(h.slice(0, 2), 16) - 52);
  var g = Math.max(0, parseInt(h.slice(2, 4), 16) - 42);
  var b = Math.max(0, parseInt(h.slice(4, 6), 16) - 24);
  return 'rgb(' + r + ',' + g + ',' + b + ')';
}
function bindCountdownEvents(root) {
  root.addEventListener('click', function (e) {
    var add = e.target.closest('[data-cdadd]');
    if (add) { openCountdownEditor(null); return; }
    var card = e.target.closest('[data-cid]');
    if (card) { openCountdownEditor(card.getAttribute('data-cid')); return; }
  });
  enableCdGroupDrag(root);
}
function enableCdGroupDrag(root) {
  var el = null, startY = 0, moved = false, overEl = null;
  function groups() {
    return Array.prototype.slice.call(root.querySelectorAll('.cdgroup'));
  }
  function clearMarks() {
    groups().forEach(function (g) { g.classList.remove('drop-before', 'drop-after'); });
  }
  function onMove(e) {
    if (!el) return;
    if (!moved) {
      if (Math.abs(e.clientY - startY) < 6) return;
      moved = true;
      el.classList.add('dragging');
      showDragTip('上下拖动调整分组顺序');
    }
    e.preventDefault();
    var list = groups().filter(function (g) { return g !== el; });
    var before = null, after = null;
    for (var i = 0; i < list.length; i++) {
      var r = list[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = list[i]; break; }
      after = list[i];
    }
    clearMarks();
    if (before) { before.parentNode.insertBefore(el, before); before.classList.add('drop-before'); }
    else if (after) { after.parentNode.insertBefore(el, after.nextSibling); after.classList.add('drop-after'); }
    else if (list.length) { list[list.length - 1].parentNode.appendChild(el); }
  }
  function onUp(e) {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (!el) return;
    el.classList.remove('dragging');
    clearMarks();
    hideDragTip();
    if (e && e.type === 'pointercancel') { refreshAll(); el = null; moved = false; return; }
    if (moved) {
      var order = groups().map(function (g) { return g.getAttribute('data-cdgroup'); });
      try { localStorage.setItem('wb_schedule_cdgroup_order', JSON.stringify(order)); } catch (e) { }
      suppressNextClick();
      refreshAll();
      toast('分组顺序已保存');
    }
    el = null; moved = false;
  }
  root.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (needHandle(e)) return;
    var head = e.target.closest('[data-cdgh]');
    if (!head) return;
    el = head.parentNode;
    startY = e.clientY;
    moved = false;
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}
