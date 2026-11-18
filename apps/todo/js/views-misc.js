/* ==========================================================================
 * views-misc.js — 次要视图：四象限 / 习惯打卡 / 倒数纪念日 / 下一个假期
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 四象限 ---------- */
function renderQuadrantView() {
  var live = S.tasks.filter(function (t) { return !t.done; });
  var q1 = [], q2 = [], q3 = [], q4 = [];
  live.forEach(function (t) {
    if (t.important && t.urgent) q1.push(t);
    else if (t.important && !t.urgent) q2.push(t);
    else if (!t.important && t.urgent) q3.push(t);
    else q4.push(t);
  });
  var defs = [
    { cls: 'q1', num: 'Ⅰ', name: '重要且紧急', sub: '马上做，别拖', items: q1 },
    { cls: 'q2', num: 'Ⅱ', name: '重要不紧急', sub: '排进日程，决定长期', items: q2 },
    { cls: 'q3', num: 'Ⅲ', name: '紧急不重要', sub: '尽快清掉或转交', items: q3 },
    { cls: 'q4', num: 'Ⅳ', name: '不重要不紧急', sub: '有空再说，别沉迷', items: q4 }
  ];
  var total = live.length || 1;
  var html = '<div class="banner" style="background:var(--brand-softer);border:1px solid var(--line);color:var(--text-2)">' +
    svgIcon('bulb') + '<span>拖动卡片可以换象限；越靠左上越该现在处理。共 ' + live.length + ' 项待办，' +
    '其中「重要」' + (q1.length + q2.length) + ' 项、「紧急」' + (q1.length + q3.length) + ' 项。</span></div>' +
    '<div class="quad-grid">';
  defs.forEach(function (d) {
    var pct = Math.round(d.items.length / total * 100);
    html += '<div class="qbox ' + d.cls + '">' +
      '<div class="qhead">' +
      '<div class="qnum">' + d.num + '</div>' +
      '<div><h4>' + d.name + '</h4><div class="qsub">' + d.sub + '</div></div>' +
      '<div class="qcnt"><b>' + d.items.length + '</b> 项 · ' + pct + '%</div>' +
      '</div>' +
      '<div class="qbody" data-qdrop="' + d.cls + '">' +
      (d.items.length ? sortTasks(d.items).map(function (t) {
        var diff = t.date ? dayDiff(today0(), parseYmd(t.date)) : null;
        return '<div class="kcard" data-tid="' + esc(t.id) + '">' +
          '<div class="kcard-title">' + flagHtml(t) + esc(t.title) + '</div>' +
          subInlineHtml(t) +
          '<div class="kcard-foot">' +
          t.tags.slice(0, 2).map(function (g) { return '<span class="tag-chip ' + tagColor(g) + '">#' + esc(g) + '</span>'; }).join('') +
          (t.date ? '<span class="kcard-date ' + (diff < 0 ? 'over' : diff === 0 ? 'today' : '') + '">' + shortDate(parseYmd(t.date)) + '</span>' : '') +
          '</div>' + dragHandleHtml() + '</div>';
      }).join('') : '<div class="qempty">暂无任务</div>') +
      '</div></div>';
  });
  html += '</div>';
  var c = swapContent(html);
  bindQuadrantEvents(c);
}
function bindQuadrantEvents(root) {
  root.addEventListener('click', function (e) {
    var card = e.target.closest('[data-tid]');
    if (card) toggleDetailFromClick(card.getAttribute('data-tid'));
  });
  /* 象限换组原来用 HTML5 拖放（dragstart/dragover/drop）。移动端浏览器根本不派发这组事件，
     手机上等于没这个功能。改成与看板同一套 pointer 逻辑，鼠标和手指走同一条路。 */
  var st = null, ghost = null, hotBox = null, moved = false;
  function clearHot() {
    if (hotBox) { hotBox.classList.remove('dragover'); hotBox = null; }
  }
  function cleanup() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
    if (st && st.el) st.el.style.opacity = '';
    clearHot();
    document.body.classList.remove('is-dragging');
    hideDragTip();
    ghost = null; st = null; moved = false;
  }
  function begin() {
    moved = true;
    var r = st.el.getBoundingClientRect();
    ghost = st.el.cloneNode(true);
    ghost.className = 'drag-ghost';
    ghost.style.width = r.width + 'px';
    ghost.style.height = r.height + 'px';
    ghost.style.left = r.left + 'px';
    ghost.style.top = r.top + 'px';
    document.body.appendChild(ghost);
    st.el.style.opacity = '.3';
    document.body.classList.add('is-dragging');
    buzz();
    showDragTip('拖到目标象限后松手');
  }
  function onMove(e) {
    if (!st) return;
    if (!moved) {
      if (Math.abs(e.clientX - st.x) < 5 && Math.abs(e.clientY - st.y) < 5) return;
      begin();
    }
    e.preventDefault();
    ghost.style.left = (e.clientX - st.dx) + 'px';
    ghost.style.top = (e.clientY - st.dy) + 'px';
    var under = document.elementFromPoint(e.clientX, e.clientY);
    var box = under && under.closest ? under.closest('[data-qdrop]') : null;
    if (box !== hotBox) {
      clearHot();
      if (box) { hotBox = box; box.classList.add('dragover'); }
    }
  }
  function onUp(e) {
    if (!st) { cleanup(); return; }
    if (e && e.type === 'pointercancel') { cleanup(); return; }
    var box = hotBox, id = st.id, didMove = moved;
    cleanup();
    if (!didMove || !box) return;
    suppressNextClick();
    var t = findTask(id);
    if (!t) { refreshAll(); return; }
    var q = box.getAttribute('data-qdrop');
    t.important = (q === 'q1' || q === 'q2');
    t.urgent = (q === 'q1' || q === 'q3');
    cacheLocal();
    refreshAll();
    apiUpdateTask(t, ['重要', '紧急']);
    toast('已移到「' + ({ q1: '重要且紧急', q2: '重要不紧急', q3: '紧急不重要', q4: '不重要不紧急' })[q] + '」');
  }
  root.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (needHandle(e)) return;
    var el = e.target.closest('.kcard[data-tid]');
    if (!el) return;
    var r = el.getBoundingClientRect();
    st = {
      el: el, id: el.getAttribute('data-tid'),
      x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top
    };
    moved = false;
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}

/* ---------- 习惯打卡 ---------- */
function renderHabitCal() {
  var cur = S.habitCursor || today0();
  var y = cur.getFullYear(), m = cur.getMonth();
  var start = startOfWeek(new Date(y, m, 1));
  var heads = ['一', '二', '三', '四', '五', '六', '日'].map(function (d) { return '<div>' + d + '</div>'; }).join('');
  var cells = '';
  var t0s = ymd(today0());
  for (var i = 0; i < 42; i++) {
    var d = addDays(start, i), ds = ymd(d);
    var out = d.getMonth() !== m;
    var future = ds > t0s;
    var dots = S.habits.map(function (h) {
      var on = h.log.indexOf(ds) > -1;
      return '<button class="hcal-dot' + (on ? ' on' : '') + (future ? ' future' : '') + '" ' +
        'style="--c:' + esc(h.color) + '" data-hcal="' + esc(h.id) + '|' + ds + '" ' +
        'title="' + esc(h.name) + (on ? ' · 已打卡' : ' · 点一下打卡') + '"></button>';
    }).join('');
    var cnt = S.habits.filter(function (h) { return h.log.indexOf(ds) > -1; }).length;
    cells += '<div class="hcal-cell' + (out ? ' out' : '') + (ds === t0s ? ' today' : '') + (future ? ' future' : '') + '">' +
      '<div class="hcal-dnum">' + d.getDate() + (cnt ? '<em>' + cnt + '</em>' : '') + '</div>' +
      '<div class="hcal-dots">' + dots + '</div></div>';
  }
  var legend = '';
  S.habits.forEach(function (h) {
    var total = h.log.filter(function (x) {
      var d2 = parseYmd(x);
      return d2 && d2.getFullYear() === y && d2.getMonth() === m;
    }).length;
    legend += '<span class="hcal-lg"><i style="background:' + esc(h.color) + '"></i>' + esc(h.name) +
      '<b>' + total + '</b></span>';
  });
  return '<div class="hcal-wrap">' +
    '<div class="hcal-head">' +
    '<div class="hcal-title">' + y + ' 年 ' + (m + 1) + ' 月</div>' +
    '<div class="cal-nav"><button data-hcalnav="-1">' + svgIcon('chevL') + '</button>' +
    '<button data-hcalnav="1">' + svgIcon('chevR') + '</button></div>' +
    '<button class="cal-today-btn" data-hcaltoday>本月</button>' +
    '</div>' +
    '<div class="hcal-whead">' + heads + '</div>' +
    '<div class="hcal-grid">' + cells + '</div>' +
    '<div class="hcal-legend">' + legend + '</div>' +
    '</div>';
}

function renderHabitView() {
  var t0 = today0(), t0s = ymd(t0);
  if (!S.habits.length) {
    var ce = swapContent('<div class="empty"><div class="empty-ico">' + svgIcon('repeat') + '</div>' +
      '<h4>还没有习惯</h4><p>每天重复的小事，才是改变的开始。添加第一个习惯吧。</p>' +
      '<button data-habitadd>+ 添加习惯</button></div>');
    bindHabitEvents(ce);
    return;
  }
  var doneToday = S.habits.filter(function (h) { return h.log.indexOf(t0s) > -1; }).length;
  var modeSeg = '<div class="seg" style="margin-left:auto">' +
    '<button data-habmode="cards" class="' + (S.habitMode !== 'cal' ? 'on' : '') + '">卡片</button>' +
    '<button data-habmode="cal" class="' + (S.habitMode === 'cal' ? 'on' : '') + '">日历总览</button>' +
    '</div>';
  var html = '<div class="view-bar">' +
    '<button class="btn btn-pri view-add" data-habitadd>' + svgIcon('plus') + '添加习惯</button>' +
    '<div class="view-note">今日已完成 <b>' + doneToday + ' / ' + S.habits.length + '</b>' +
    (doneToday >= S.habits.length ? ' 个，今天全部打卡完成' : ' 个 · 连续坚持的人最酷') + '</div>' +
    modeSeg +
    '</div>';
  if (S.habitMode === 'cal') {
    var hc = swapContent(html + renderHabitCal());
    bindHabitEvents(hc);
    return;
  }
  html += '<div class="habit-grid">';
  S.habits.forEach(function (h) {
    h.streak = calcStreak(h);
    var checked = h.log.indexOf(t0s) > -1;
    var weekStart = startOfWeek(t0);
    var weekHtml = '';
    var wnames = ['一', '二', '三', '四', '五', '六', '日'];
    for (var i = 0; i < 7; i++) {
      var d = addDays(weekStart, i), ds = ymd(d);
      var on = h.log.indexOf(ds) > -1;
      weekHtml += '<div class="hday"><span class="hdw">' + wnames[i] + '</span>' +
        '<div class="hd-dot' + (on ? ' on' : '') + (sameDay(d, t0) ? ' today' : '') + '" data-hday="' + esc(h.id) + '|' + ds + '">' +
        (on ? svgIcon('check') : d.getDate()) + '</div></div>';
    }
    var heat = '';
    for (var w = 17; w >= 0; w--) {
      var colStart = addDays(weekStart, -w * 7);
      var col = '';
      for (var k = 0; k < 7; k++) {
        var dd = addDays(colStart, k), dds = ymd(dd);
        var hit = h.log.indexOf(dds) > -1;
        var lv = hit ? (h.target >= 7 ? 'l3' : 'l4') : '';
        col += '<div class="hh-cell ' + lv + '" title="' + dds + (hit ? ' 已打卡' : '') + '"></div>';
      }
      heat += '<div class="hh-col">' + col + '</div>';
    }
    var weekDone = h.log.filter(function (x) {
      var d2 = parseYmd(x);
      return d2 && dayDiff(weekStart, d2) >= 0 && dayDiff(weekStart, d2) < 7;
    }).length;
    html += '<div class="hcard">' +
      '<div class="hcard-top">' +
      '<div class="hicon" style="background:' + hexSoft(h.color) + ';color:' + esc(h.color) + '">' + svgIcon(h.icon) + '</div>' +
      '<div class="hinfo"><div class="hn">' + esc(h.name) + '</div>' +
      '<div class="hs">连续 ' + h.streak + ' 天 · 本周 ' + weekDone + '/' + h.target + ' · 累计 ' + h.total + ' 次</div></div>' +
      '<button class="hbtn' + (checked ? ' on' : '') + '" data-hcheck="' + esc(h.id) + '" title="今日打卡">' + svgIcon('check') + '</button>' +
      '</div>' +
      '<div class="hweek">' + weekHtml + '</div>' +
      '<div class="hheat">' + heat + '</div>' +
      '<div style="display:flex;gap:6px"><button class="btn btn-sm btn-sec" data-hedit="' + esc(h.id) + '" style="flex:1">编辑</button>' +
      '<button class="btn btn-sm btn-sec" data-hdel="' + esc(h.id) + '" style="flex:1">删除</button></div>' +
      '</div>';
  });
  html += '</div>';
  var c = swapContent(html);
  bindHabitEvents(c);
}
function hexSoft(hex) {
  var h = String(hex || '#177CB0').replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  var r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return 'rgba(' + r + ',' + g + ',' + b + ',.12)';
}
function bindHabitEvents(root) {
  root.addEventListener('click', function (e) {
    var add = e.target.closest('[data-habitadd]');
    if (add) { openHabitEditor(null); return; }
    var hm = e.target.closest('[data-habmode]');
    if (hm) { S.habitMode = hm.getAttribute('data-habmode'); refreshAll(); return; }
    var hn = e.target.closest('[data-hcalnav]');
    if (hn) {
      var base = S.habitCursor || today0();
      S.habitCursor = new Date(base.getFullYear(), base.getMonth() + parseInt(hn.getAttribute('data-hcalnav'), 10), 1);
      refreshAll(); return;
    }
    if (e.target.closest('[data-hcaltoday]')) { S.habitCursor = today0(); refreshAll(); return; }
    var hd = e.target.closest('[data-hcal]');
    if (hd) {
      var hp = hd.getAttribute('data-hcal').split('|');
      // 未来日期只是虚线提示，真点了也不给打卡
      if (hp[1] > ymd(today0())) { toast('还没到那天'); return; }
      toggleHabit(hp[0], hp[1]);
      return;
    }
    var chk = e.target.closest('[data-hcheck]');
    if (chk) { toggleHabit(chk.getAttribute('data-hcheck'), ymd(today0())); return; }
    var day = e.target.closest('[data-hday]');
    if (day) {
      var parts = day.getAttribute('data-hday').split('|');
      if (parts[1] > ymd(today0())) { toast('还没到那天'); return; }
      toggleHabit(parts[0], parts[1]); return;
    }
    var ed = e.target.closest('[data-hedit]');
    if (ed) { openHabitEditor(ed.getAttribute('data-hedit')); return; }
    var dl = e.target.closest('[data-hdel]');
    if (dl) {
      var h = findHabit(dl.getAttribute('data-hdel'));
      if (!h) return;
      confirmModal('删除习惯', '确定删除「' + esc(h.name) + '」？所有打卡记录将一起删除。', '删除', function () {
        S.habits = S.habits.filter(function (x) { return x.id !== h.id; });
        cacheLocal(); refreshAll(); apiDeleteHabit(h.id); toast('已删除');
      }, true);
      return;
    }
  });
}
function findHabit(id) {
  for (var i = 0; i < S.habits.length; i++) if (S.habits[i].id === id) return S.habits[i];
  return null;
}
function toggleHabit(id, ds) {
  var h = findHabit(id);
  if (!h) return;
  var idx = h.log.indexOf(ds);
  if (idx > -1) h.log.splice(idx, 1);
  else h.log.push(ds);
  h.log.sort();
  h.total = h.log.length;
  h.streak = calcStreak(h);
  cacheLocal();
  refreshAll();
  apiSaveHabit(h);
  if (idx === -1 && ds === ymd(today0())) toast('打卡成功 · 连续 ' + h.streak + ' 天');
}

/* ---------- 倒数纪念日 ---------- */
/* ---------- 下一个假期（holiday.ailcc.com） ---------- */
var HOLIDAY_API = 'https://holiday.ailcc.com/api/holiday/next/';
var HOLIDAY_FALLBACK = [
  { date: '2027-01-01', name: '元旦' },
  { date: '2027-04-05', name: '清明节' },
  { date: '2027-05-01', name: '劳动节' },
  { date: '2027-10-01', name: '国庆节' },
  { date: '2028-01-01', name: '元旦' },
  { date: '2028-04-04', name: '清明节' },
  { date: '2028-05-01', name: '劳动节' },
  { date: '2028-10-01', name: '国庆节' }
];
function fallbackHoliday(today) {
  for (var i = 0; i < HOLIDAY_FALLBACK.length; i++) {
    if (HOLIDAY_FALLBACK[i].date >= today) {
      return { date: HOLIDAY_FALLBACK[i].date, name: HOLIDAY_FALLBACK[i].name, est: true, at: Date.now() };
    }
  }
  var last = HOLIDAY_FALLBACK[HOLIDAY_FALLBACK.length - 1];
  return { date: last.date, name: last.name, est: true, at: Date.now() };
}
function cleanHolidayName(n) {
  return String(n || '节假日').replace(/（[^）]*）/g, '').replace(/\([^)]*\)/g, '').trim() || '节假日';
}
function fetchNextHoliday(cb) {
  var today = ymd(today0());
  var CACHE_KEY = 'wb_holiday_cache_v2';
  var cache = null;
  try { cache = JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { }
  // 缓存 2 小时：假期安排变动不频繁，但跨年公布后要能较快反映出来
  if (cache && cache.date && cache.date >= today && cache.at && (Date.now() - cache.at) < 2 * 3600 * 1000) {
    cb(cache); return;
  }

  var done = false, timer = null;
  function finish(v) {
    if (done) return;
    done = true;
    if (timer) clearTimeout(timer);
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(v)); } catch (e) { }
    cb(v);
  }
  function giveUp() { finish(fallbackHoliday(today)); }

  timer = setTimeout(giveUp, 7000);

  // 1) 走 next 接口拿「下一次放假」
  function tryNext() {
    return fetch(HOLIDAY_API + today + '?type=Y', { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var h = j && j.holiday;
        if (h && h.date && String(h.date) >= today) {
          finish({ date: String(h.date), name: cleanHolidayName(h.name), at: Date.now(), est: false, src: 'next' });
          return true;
        }
        return false;
      })
      .catch(function () { return false; });
  }

  // 2) next 返回 null（次年安排还没公布）时，退到整年日历里找今年/明年剩下的假期
  function fromYear(y) {
    return fetch(HOLIDAY_API.replace('/next/', '/year/') + y, { cache: 'no-store' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        var map = (j && j.holiday) || {};
        var keys = Object.keys(map).sort();
        for (var i = 0; i < keys.length; i++) {
          var it = map[keys[i]];
          if (it && it.holiday && it.date && String(it.date) >= today) {
            finish({ date: String(it.date), name: cleanHolidayName(it.name || it.extra_info), at: Date.now(), est: false, src: 'year' });
            return true;
          }
        }
        return false;
      })
      .catch(function () { return false; });
  }

  try {
    tryNext().then(function (hit) {
      if (hit) return;
      var y = today0().getFullYear();
      return fromYear(y).then(function (ok) {
        if (ok) return;
        return fromYear(y + 1).then(function (ok2) { if (!ok2) giveUp(); });
      });
    });
  } catch (e) { giveUp(); }
}

function ensureHolidayCountdown() {
  fetchNextHoliday(function (h) {
    var item = S.countdowns.filter(function (c) { return c.sys === 'holiday'; })[0];
    var nm = '下一个假期 · ' + h.name;
    var note = h.est ? '预估 · 官方未公布' : '官方放假安排';
    if (!item) {
      item = {
        id: '', name: nm, type: '倒数日', date: h.date, note: note,
        color: '#C3272B', group: '假期', sys: 'holiday', createdAt: ymd(today0())
      };
      S.countdowns.push(item);
      cacheLocal();
      apiSaveCountdown(item);
      if (S.view === 'countdown') refreshAll();
      return;
    }
    if (item.date !== h.date || item.name !== nm || item.note !== note || item.group !== '假期') {
      item.date = h.date;
      item.name = nm;
      item.note = note;
      item.group = '假期';
      item.sys = 'holiday';
      if (!item.color || item.color === '#177CB0') item.color = '#C3272B';
      cacheLocal();
      apiSaveCountdown(item);
      if (S.view === 'countdown') refreshAll();
    }
  });
}

