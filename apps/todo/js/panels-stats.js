/* ==========================================================================
 * panels-stats.js — 数据统计视图 / 番茄专注
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 数据统计 ---------- */
function renderStatsView() {
  var t0 = today0(), t0s = ymd(t0);
  var doneAll = S.tasks.filter(function (t) { return t.done; });
  var doneToday = doneAll.filter(function (t) { return t.doneAt === t0s; }).length;
  var ws = startOfWeek(t0);
  var doneWeek = doneAll.filter(function (t) {
    var d = parseYmd(t.doneAt);
    return d && dayDiff(ws, d) >= 0 && dayDiff(ws, d) < 7;
  }).length;
  var live = S.tasks.filter(function (t) { return !t.done; }).length;
  var overdue = S.tasks.filter(function (t) { return !t.done && t.date && t.date < t0s; }).length;
  var monthAgo = addDays(t0, -29);
  var inMonth = S.tasks.filter(function (t) { return t.date && dayDiff(monthAgo, parseYmd(t.date)) >= 0 && dayDiff(monthAgo, parseYmd(t.date)) <= 29; });
  var doneMonth = inMonth.filter(function (t) { return t.done; }).length;
  var rate = inMonth.length ? Math.round(doneMonth / inMonth.length * 100) : 0;

  var weekPomos = S.pomodoros.filter(function (p) {
    var d = parseYmd(p.date);
    return p.type === '专注' && d && dayDiff(ws, d) >= 0 && dayDiff(ws, d) < 7;
  });
  var weekFocusMin = weekPomos.reduce(function (a, b) { return a + b.duration; }, 0);
  var weekPomoCount = weekPomos.length;

  var weekDays = [], maxDone = 1;
  for (var i = 6; i >= 0; i--) {
    var d = addDays(t0, -i), ds = ymd(d);
    var dn = doneAll.filter(function (t) { return t.doneAt === ds; }).length;
    var created = S.tasks.filter(function (t) { return t.date === ds; }).length;
    if (dn > maxDone) maxDone = dn;
    if (created > maxDone) maxDone = created;
    weekDays.push({ d: d, done: dn, total: created });
  }

  var bars = weekDays.map(function (w) {
    return '<div class="bar-col"><div class="bar-wrap">' +
      '<div class="bar" style="height:' + Math.max(4, w.done / maxDone * 100) + '%" title="完成 ' + w.done + '"></div>' +
      '<div class="bar alt" style="height:' + Math.max(4, w.total / maxDone * 100) + '%" title="安排 ' + w.total + '"></div>' +
      '</div><span class="bar-lbl">' + (w.d.getMonth() + 1) + '/' + w.d.getDate() + '</span></div>';
  }).join('');

  var tagMap = {};
  S.tasks.forEach(function (t) { t.tags.forEach(function (g) { tagMap[g] = (tagMap[g] || 0) + 1; }); });
  var tagKeys = Object.keys(tagMap).sort(function (a, b) { return tagMap[b] - tagMap[a]; }).slice(0, 6);
  var tagTotal = tagKeys.reduce(function (a, k) { return a + tagMap[k]; }, 0) || 1;
  var colors = ['#177CB0', '#7A4E63', '#5E8C6A', '#C8892B', '#0ea5b7', '#C3272B'];
  var ringC = 2 * Math.PI * 52;
  var offset = 0;
  var ringSegs = tagKeys.map(function (k, i) {
    var frac = tagMap[k] / tagTotal;
    var seg = '<circle cx="66" cy="66" r="52" fill="none" stroke="' + colors[i % colors.length] + '" stroke-width="17" ' +
      'stroke-dasharray="' + (frac * ringC) + ' ' + ringC + '" stroke-dashoffset="' + (-offset * ringC) + '"/>';
    offset += frac;
    return seg;
  }).join('');
  var legend = tagKeys.length ? tagKeys.map(function (k, i) {
    return '<div class="dl"><i style="background:' + colors[i % colors.length] + '"></i>' +
      '<span class="dn2">#' + esc(k) + '</span><span class="dv2">' + tagMap[k] + '</span></div>';
  }).join('') : '<div style="font-size:12px;color:var(--text-3)">还没有给任务打标签</div>';

  var heat = '';
  var heatStart = addDays(startOfWeek(t0), -17 * 7);
  for (var w2 = 0; w2 < 18; w2++) {
    var col = '';
    for (var k2 = 0; k2 < 7; k2++) {
      var dd = addDays(heatStart, w2 * 7 + k2), dds = ymd(dd);
      var n = doneAll.filter(function (t) { return t.doneAt === dds; }).length;
      var lv = n === 0 ? '' : n <= 1 ? 'l1' : n <= 2 ? 'l2' : n <= 4 ? 'l3' : 'l4';
      col += '<div class="heat-cell ' + lv + '" title="' + dds + ' 完成 ' + n + ' 项"></div>';
    }
    heat += '<div class="heat-col">' + col + '</div>';
  }

  var habitBars = S.habits.map(function (h) {
    var st = calcStreak(h);
    var last30 = 0;
    for (var q = 0; q < 30; q++) if (h.log.indexOf(ymd(addDays(t0, -q))) > -1) last30++;
    return '<div class="pomo-item"><span class="pi-dot" style="background:' + esc(h.color) + '"></span>' +
      '<span class="pi-t">' + esc(h.name) + '</span>' +
      '<span class="pi-m">30 天 ' + last30 + ' 次 · 连续 ' + st + ' 天</span></div>';
  }).join('') || '<div style="font-size:12px;color:var(--text-3)">还没有习惯</div>';

  swapContent(
    '<div class="stat-cards">' +
    '<div class="scard"><div class="sl">' + svgIcon('inbox') + '待办任务</div>' +
    '<div class="sv"><b data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + live + '</b><small>项</small></div>' +
    '<div class="sd">其中逾期 <b style="color:var(--red)" data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + overdue + '</b> 项</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('check') + '今日完成</div>' +
    '<div class="sv"><b data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + doneToday + '</b><small>项</small></div>' +
    '<div class="sd">本周累计 <b data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + doneWeek + '</b> 项</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('trend') + '近 30 天完成率</div>' +
    '<div class="sv"><b data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + rate + '</b><small>%</small></div>' +
    '<div class="sd">完成 ' + doneMonth + ' / ' + inMonth.length + ' 项</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('clock') + '本周专注</div>' +
    '<div class="sv"><b data-sp-bindable="database" data-sp-database-id="6ny2WVjivlBujxY3ICpYGT">' + Math.round(weekFocusMin / 60) + '</b><small>小时</small></div>' +
    '<div class="sd"><b data-sp-bindable="database" data-sp-database-id="6ny2WVjivlBujxY3ICpYGT">' + weekPomoCount + '</b> 个番茄 · ' + weekFocusMin + ' 分钟</div></div>' +
    '</div>' +

    '<div class="chart-grid">' +
    '<div class="chart-card"><h4>近 7 天任务趋势</h4><div class="csub">实心为已完成，浅色为当天安排的任务数</div>' +
    '<div class="bar-chart">' + bars + '</div>' +
    '<div class="legend"><span><i style="background:var(--brand)"></i>已完成</span><span><i style="background:var(--heat-1)"></i>安排</span></div></div>' +
    '<div class="chart-card"><h4>任务标签分布</h4><div class="csub">看看你的时间都花在哪类事上 · 多标签任务会重复计数</div>' +
    '<div class="donut-wrap"><div class="donut"><svg width="132" height="132" viewBox="0 0 132 132">' +
    '<circle cx="66" cy="66" r="52" fill="none" stroke="#eef2f8" stroke-width="17"/>' + ringSegs + '</svg>' +
    '<div class="donut-center"><b data-sp-bindable="database" data-sp-database-id="RBTQ4jwngkyjWiZE7VqCJZ">' + S.tasks.length + '</b><span>总任务</span></div></div>' +
    '<div class="donut-legend">' + legend + '</div></div></div>' +
    '</div>' +

    '<div class="chart-grid">' +
    '<div class="chart-card"><h4>完成热力图</h4><div class="csub">近 18 周 · 每格一天，颜色越深完成越多</div>' +
    '<div class="heat-wrap"><div class="heat">' + heat + '</div></div>' +
    '<div class="legend"><span>少</span><span><i style="background:var(--line-2)"></i>' +
      [1, 2, 3, 4].map(function (i) { return '<i style="background:var(--heat-' + i + ');margin-left:3px"></i>'; }).join('') +
      '</span><span>多</span></div></div>' +
    '<div class="chart-card"><h4>习惯坚持情况</h4><div class="csub">连续天数与近 30 天打卡次数</div>' +
    '<div class="pomo-list">' + habitBars + '</div></div>' +
    '</div>' +
    /* 时间账本板块（2026-11-15 加）：数据来自只读接口，异步填充，
       上面这些卡片一行没改；接口失败也只影响这一块，见 panels-timestats.js */
    tsBlockHtml());
  tsMount();
}

/* ---------- 番茄专注 ---------- */
var FOCUS_MODES = {
  focus: { name: '专注', min: 25, color: '#177CB0' },
  short: { name: '短休息', min: 5, color: '#5E8C6A' },
  long: { name: '长休息', min: 15, color: '#7A4E63' }
};
function renderFocusView() {
  var T = S.timer;
  var mode = FOCUS_MODES[T.mode] || FOCUS_MODES.focus;
  var totalSec = T.total || mode.min * 60;
  var leftSec = T.left;
  var frac = totalSec > 0 ? leftSec / totalSec : 0;
  var r = 92, circ = 2 * Math.PI * r;
  var t0s = ymd(today0());
  var todayPomos = S.pomodoros.filter(function (p) { return p.date === t0s && p.type === '专注'; });
  var todayMin = todayPomos.reduce(function (a, b) { return a + b.duration; }, 0);
  var ws = startOfWeek(today0());
  var weekMin = S.pomodoros.filter(function (p) {
    var d = parseYmd(p.date);
    return p.type === '专注' && d && dayDiff(ws, d) >= 0 && dayDiff(ws, d) < 7;
  }).reduce(function (a, b) { return a + b.duration; }, 0);
  var recent = S.pomodoros.filter(function (p) { return p.type === '专注'; }).slice(-6).reverse();
  var recentHtml = recent.length ? recent.map(function (p) {
    return '<div class="pomo-item"><span class="pi-dot"></span><span class="pi-t">' + esc(p.task || '未命名专注') +
      (p.sub ? ' · ' + esc(p.sub) : '') + '</span>' +
      '<span class="pi-m">' + esc(p.date || '') + ' · ' + p.duration + ' 分' +
      (p.pauseCount ? ' · 暂停' + p.pauseCount : '') + '</span></div>';
  }).join('') : '<div style="font-size:12px;color:var(--text-3)">今天还没开始专注，先来一个 25 分钟吧</div>';

  var taskOpts = S.tasks.filter(function (t) { return !t.done; }).slice(0, 40);
  var selHtml = '<option value="">不关联任务</option>' + taskOpts.map(function (t) {
    return '<option value="' + esc(t.id) + '"' + (T.taskId === t.id ? ' selected' : '') + '>' + esc(t.title) + '</option>';
  }).join('');

  var curTask = T.taskId ? findTask(T.taskId) : null;
  var subSel = '';
  if (curTask && curTask.subs && curTask.subs.length) {
    subSel = '<select class="focus-task" id="focusSubSel"><option value="">不指定子项（整条日程）</option>' +
      curTask.subs.map(function (x, i) {
        return '<option value="' + i + '"' + (String(T.subIndex) === String(i) ? ' selected' : '') + '>' +
          (x.done ? '✓ ' : '') + esc(x.title) + '</option>';
      }).join('') + '</select>';
  }
  var pauseInfo = '';
  if (T.mode === 'focus' && (T.pauseCount || T.pauseSec)) {
    pauseInfo = '<div class="focus-pause">' + svgIcon('clock') + '已暂停 ' + (T.pauseCount || 0) + ' 次 · 合计 ' +
      Math.round((T.pauseSec || 0) / 60) + ' 分' + (T.pauseStart ? '（暂停中）' : '') + '</div>';
  }
  var c = swapContent('<div class="focus-wrap">' +    '<div class="focus-card">' +
    '<div class="focus-modes">' +
    Object.keys(FOCUS_MODES).map(function (k) {
      return '<button data-fmode="' + k + '" class="' + (T.mode === k ? 'on' : '') + '">' + FOCUS_MODES[k].name + ' ' + FOCUS_MODES[k].min + "'" + '</button>';
    }).join('') + '</div>' +
    '<div class="focus-ring"><svg width="216" height="216" viewBox="0 0 216 216">' +
    '<circle class="fr-bg" cx="108" cy="108" r="' + r + '"/>' +
    '<circle class="fr-fg" cx="108" cy="108" r="' + r + '" stroke="' + mode.color + '" ' +
    'stroke-dasharray="' + circ + '" stroke-dashoffset="' + (circ * (1 - frac)) + '"/></svg>' +
    '<div class="focus-time-wrap"><div class="focus-time">' + pad2(Math.floor(leftSec / 60)) + ':' + pad2(leftSec % 60) + '</div>' +
    '<div class="focus-state">' + (T.running ? mode.name + '中 · 第 ' + T.round + ' 轮' : (leftSec === totalSec ? '准备开始' : '已暂停')) + '</div></div></div>' +
    '<select class="focus-task" id="focusTaskSel">' + selHtml + '</select>' +
    subSel + pauseInfo +
    '<div class="focus-ctrl">' +
    '<button class="fbtn fbtn-main" data-ftoggle>' + svgIcon(T.running ? 'pause' : 'play') + (T.running ? '暂停' : (leftSec === totalSec ? '开始专注' : '继续')) + '</button>' +
    '<button class="fbtn fbtn-ghost" data-freset title="重置">' + svgIcon('reset') + '</button>' +
    '<button class="fbtn fbtn-ghost" data-fskip title="跳过本轮">跳过</button>' +
    '</div>' +
    '<div style="font-size:11.5px;color:var(--text-3);text-align:center;line-height:1.7;max-width:330px">' +
    '一个番茄 = 25 分钟专注 + 5 分钟休息。<br>完成 4 轮后休息 15 分钟，效率比时长更重要。</div>' +
    '</div>' +
    '<div class="focus-side">' +
    '<div class="fside-card"><h4>' + svgIcon('target') + '今日专注</h4>' +
    '<div class="pomo-stat">' +
    '<div><b data-sp-bindable="database" data-sp-database-id="6ny2WVjivlBujxY3ICpYGT">' + todayPomos.length + '</b><span>番茄数</span></div>' +
    '<div><b data-sp-bindable="database" data-sp-database-id="6ny2WVjivlBujxY3ICpYGT">' + todayMin + '</b><span>分钟</span></div>' +
    '<div><b data-sp-bindable="database" data-sp-database-id="6ny2WVjivlBujxY3ICpYGT">' + Math.round(weekMin / 60) + '</b><span>本周小时</span></div>' +
    '</div>' +
    (todayPomos.some(function (p) { return p.pauseCount; })
      ? '<div class="pomo-pause">今日暂停 ' + todayPomos.reduce(function (a, b) { return a + (b.pauseCount || 0); }, 0) +
        ' 次 · ' + Math.round(todayPomos.reduce(function (a, b) { return a + (b.pauseSec || 0); }, 0) / 60) + ' 分钟</div>'
      : '') +
    '</div>' +
    '<div class="fside-card"><h4>' + svgIcon('clock') + '最近专注</h4><div class="pomo-list">' + recentHtml + '</div></div>' +
    '<div class="fside-card"><h4>' + svgIcon('bulb') + '专注小贴士</h4>' +
    '<div style="font-size:12px;color:var(--text-2);line-height:1.8">' +
    '· 开始前先选一个具体任务，避免「假专注」<br>' +
    '· 25 分钟内被打断，记下来等休息时再处理<br>' +
    '· 休息时真的离开屏幕，喝水或走动</div></div>' +
    '</div></div>');
  bindFocusEvents(c);
}
function bindFocusEvents(root) {
  root.addEventListener('click', function (e) {
    var m = e.target.closest('[data-fmode]');
    if (m) { setFocusMode(m.getAttribute('data-fmode')); return; }
    if (e.target.closest('[data-ftoggle]')) { toggleFocus(); return; }
    if (e.target.closest('[data-freset]')) { resetFocus(); return; }
    if (e.target.closest('[data-fskip]')) { finishFocus(true); return; }
  });
  var sel = root.querySelector('#focusTaskSel');
  if (sel) sel.addEventListener('change', function () {
    S.timer.taskId = sel.value;
    var t = findTask(sel.value);
    S.timer.taskTitle = t ? t.title : '';
    S.timer.subIndex = '';
    S.timer.subTitle = '';
    refreshAll();
  });
  var ssel = root.querySelector('#focusSubSel');
  if (ssel) ssel.addEventListener('change', function () {
    S.timer.subIndex = ssel.value;
    var t2 = findTask(S.timer.taskId);
    var idx = parseInt(ssel.value, 10);
    S.timer.subTitle = (t2 && t2.subs && t2.subs[idx]) ? t2.subs[idx].title : '';
  });
}
function setFocusMode(mode) {
  var m = FOCUS_MODES[mode];
  stopTick();
  S.timer.mode = mode;
  S.timer.total = m.min * 60;
  S.timer.left = m.min * 60;
  S.timer.running = false;
  refreshAll();
}
function toggleFocus() {
  var T = S.timer;
  if (T.running) {
    T.running = false;
    stopTick();
    // 只有专注阶段记录暂停；休息不计
    if (T.mode === 'focus' && T.left > 0) {
      T.pauseCount = (T.pauseCount || 0) + 1;
      T.pauseStart = Date.now();
    }
    refreshAll();
  } else {
    if (T.pauseStart) {
      T.pauseSec = (T.pauseSec || 0) + Math.max(0, Math.round((Date.now() - T.pauseStart) / 1000));
      T.pauseStart = 0;
    }
    T.running = true;
    startTick();
    refreshAll();
  }
}
function resetFocus() {
  stopTick();
  S.timer.running = false;
  S.timer.left = S.timer.total;
  S.timer.pauseCount = 0;
  S.timer.pauseSec = 0;
  S.timer.pauseStart = 0;
  refreshAll();
}
function startTick() {
  stopTick();
  S.tick = setInterval(function () {
    if (!S.timer.running) return;
    S.timer.left--;
    if (S.timer.left <= 0) { finishFocus(false); return; }
    var el = document.querySelector('.focus-time');
    if (el) el.textContent = pad2(Math.floor(S.timer.left / 60)) + ':' + pad2(S.timer.left % 60);
    var ring = document.querySelector('.fr-fg');
    if (ring) {
      var r = 92, circ = 2 * Math.PI * r;
      ring.setAttribute('stroke-dashoffset', circ * (1 - S.timer.left / S.timer.total));
    }
  }, 1000);
}
function stopTick() { if (S.tick) { clearInterval(S.tick); S.tick = null; } }
function finishFocus(skipped) {
  stopTick();
  var T = S.timer;
  var used = Math.round((T.total - T.left) / 60);
  T.running = false;
  if (T.mode === 'focus' && T.pauseStart) {
    T.pauseSec = (T.pauseSec || 0) + Math.max(0, Math.round((Date.now() - T.pauseStart) / 1000));
    T.pauseStart = 0;
  }
  if (T.mode === 'focus' && (used >= 1 || !skipped)) {
    var ft = findTask(T.taskId);
    var p = {
      id: '', task: T.taskTitle || (ft ? ft.title : '') || '专注',
      type: '专注', duration: Math.max(1, used), start: ymd(today0()), date: ymd(today0()),
      sub: T.subTitle || '', pauseCount: T.pauseCount || 0, pauseSec: T.pauseSec || 0
    };
    S.pomodoros.push(p);
    apiAddPomo(p);
    var msg = '完成一个 ' + Math.max(1, used) + ' 分钟番茄';
    if (T.pauseCount) msg += ' · 暂停 ' + T.pauseCount + ' 次';
    toast(msg);
    T.round = T.round >= 4 ? 1 : T.round + 1;
    T.pauseCount = 0;
    T.pauseSec = 0;
  } else if (!skipped) {
    toast('休息结束，继续加油');
  }
  T.left = T.total;
  cacheLocal();
  refreshAll();
}
