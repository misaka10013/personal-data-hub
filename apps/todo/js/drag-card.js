/* ==========================================================================
 * drag-card.js — 拖拽②：卡片视图拖动排序
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 卡片视图拖动排序 ---------- */
function enableCardDrag(root) {
  var st = null, ghost = null, target = null, after = false;
  function cleanup() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
    if (st && st.el) st.el.classList.remove('dragging');
    if (target) { target.classList.remove('drop-before', 'drop-after'); target = null; }
    document.body.classList.remove('is-dragging');
    hideDragTip();
    ghost = null; st = null;
  }
  function begin() {
    if (!st || st.active) return;
    st.active = true;
    var r = st.el.getBoundingClientRect();
    ghost = st.el.cloneNode(true);
    ghost.className = 'drag-ghost';
    ghost.style.width = r.width + 'px';
    ghost.style.height = r.height + 'px';
    ghost.style.left = r.left + 'px';
    ghost.style.top = r.top + 'px';
    document.body.appendChild(ghost);
    st.el.classList.add('dragging');
    document.body.classList.add('is-dragging');
    buzz();
    showDragTip('拖到目标位置后松手');
  }
  function onMove(e) {
    if (!st) return;
    if (!st.active) {
      if (Math.abs(e.clientY - st.startY) > 4 || Math.abs(e.clientX - st.startX) > 4) begin();
      else return;
    }
    if (!st.active) return;
    e.preventDefault();
    ghost.style.top = (e.clientY - st.offsetY) + 'px';
    ghost.style.left = (e.clientX - st.offsetX) + 'px';
    var under = document.elementFromPoint(e.clientX, e.clientY);
    var card = under && under.closest ? under.closest('.tcard[data-tid]') : null;
    if (card === st.el) card = null;
    if (card !== target) {
      if (target) target.classList.remove('drop-before', 'drop-after');
      target = card;
    }
    if (target) {
      var rr = target.getBoundingClientRect();
      after = (e.clientX - rr.left) > rr.width / 2;
      target.classList.toggle('drop-after', after);
      target.classList.toggle('drop-before', !after);
    }
  }
  function onUp(e) {
    if (e && e.type === 'pointercancel') { cleanup(); return; }
    if (!st || !st.active) { cleanup(); return; }
    suppressNextClick();
    var grid = st.el.parentNode;
    if (target && target.parentNode === grid) {
      grid.insertBefore(st.el, after ? target.nextSibling : target);
    }
    var ids = Array.prototype.slice.call(grid.children)
      .filter(function (x) { return x.classList && x.classList.contains('tcard'); })
      .map(function (x) { return x.getAttribute('data-tid'); });
    cleanup();
    applySortOrder(ids);
  }
  root.addEventListener('pointerdown', function (e) {
    if (S.vmode !== 'card') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (needHandle(e)) return;
    if (e.target.closest('button, .chk, input, textarea, select, a, .sub-row')) return;
    var el = e.target.closest('.tcard[data-tid]');
    if (!el) return;
    var listEl = el.parentNode;
    if (!listEl || !listEl.classList.contains('card-grid')) return;
    var r = el.getBoundingClientRect();
    st = { el: el, startX: e.clientX, startY: e.clientY, offsetY: e.clientY - r.top, offsetX: e.clientX - r.left, active: false };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}

function kanbanKeyName(group, key) {
  var map = {
    priority: { 'P0': 'P0 最高', 'P1': 'P1 高', 'P2': 'P2 中', 'P3': 'P3 低', 'none': '未分级' },
    status: { 'todo': '待处理', 'doing': '今天到期', 'over': '已逾期', 'done': '已完成' },
    date: { 'over': '已逾期', 'today': '今天', 'week': '本周内', 'later': '更晚', 'none': '未安排' },
    tags: { '__none': '无标签' },
    list: {}
  };
  if (map[group] && map[group][key]) return map[group][key];
  return key;
}
function applyGroupChange(t, group, key) {
  var t0 = today0();
  // 下面几个分支会改日期，提醒基准得跟着挪
  var oldDate = t.date, oldTime = t.time;
  if (group === 'priority') {
    t.prio = (key === 'none' ? '' : key);
    return ['优先级'];
  }
  if (group === 'list') {
    t.list = key;
    return ['清单'];
  }
  if (group === 'tags') {
    if (key === '__none') t.tags = [];
    else if (t.tags.indexOf(key) === -1) t.tags = t.tags.concat([key]);
    return ['标签'];
  }
  if (group === 'status') {
    if (key === 'done') { t.done = true; t.doneAt = ymd(t0); return ['已完成', '完成时间']; }
    t.done = false;
    t.doneAt = '';
    if (key === 'over') t.date = ymd(addDays(t0, -1));
    else if (key === 'doing') t.date = ymd(t0);
    else if (key === 'todo' && (!t.date || t.date < ymd(t0))) t.date = ymd(addDays(t0, 1));
    var f1 = ['已完成', '完成时间', '日期'];
    if (syncRemindAnchor(t, oldDate, oldTime)) f1.push('提醒设置');
    return f1;
  }
  if (group === 'date') {
    if (key === 'over') t.date = ymd(addDays(t0, -1));
    else if (key === 'today') t.date = ymd(t0);
    else if (key === 'week') t.date = ymd(addDays(t0, 3));
    else if (key === 'later') t.date = ymd(addDays(t0, 14));
    else if (key === 'none') { t.date = ''; t.time = ''; }
    var f2 = ['日期', '时间'];
    if (syncRemindAnchor(t, oldDate, oldTime)) f2.push('提醒设置');
    return f2;
  }
  return null;
}
function enableCalendarDrag(root) {
  var st = null, ghost = null, lineEl = null, tipEl = null;

  function clearHover() {
    Array.prototype.forEach.call(
      root.querySelectorAll('.mcell.dragover, .md-day.dragover, .md-allday.dragover, .wcol-body.dragover'),
      function (c) { c.classList.remove('dragover'); }
    );
  }
  function cleanup() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (!st) return;
    if (st.el) st.el.style.opacity = '';
    if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost);
    if (lineEl && lineEl.parentNode) lineEl.parentNode.removeChild(lineEl);
    if (tipEl && tipEl.parentNode) tipEl.parentNode.removeChild(tipEl);
    clearHover();
    document.body.classList.remove('is-dragging');
    hideDragTip();
    ghost = null; lineEl = null; tipEl = null; st = null;
  }
  function begin(e) {
    st.active = true;
    var t = findTask(st.id);
    ghost = document.createElement('div');
    ghost.className = 'cal-ghost';
    ghost.textContent = t ? t.title : '任务';
    ghost.style.left = (e.clientX + 14) + 'px';
    ghost.style.top = (e.clientY - 16) + 'px';
    document.body.appendChild(ghost);
    document.body.classList.add('is-dragging');
    st.el.style.opacity = '.28';
    lineEl = document.createElement('div');
    lineEl.className = 'cal-drag-line';
    document.body.appendChild(lineEl);
    tipEl = document.createElement('div');
    tipEl.className = 'cal-drag-tip';
    document.body.appendChild(tipEl);
    buzz();
    showDragTip('松手放到这个时间');
  }
  function onMove(e) {
    if (!st) return;
    if (!st.active) {
      if (Math.abs(e.clientX - st.startX) > 6 || Math.abs(e.clientY - st.startY) > 6) begin(e);
      else return;
    }
    e.preventDefault();
    ghost.style.left = (e.clientX + 14) + 'px';
    ghost.style.top = (e.clientY - 16) + 'px';

    var under = document.elementFromPoint(e.clientX, e.clientY);
    if (!under || !under.closest) return;
    var dayCol = under.closest('.md-day');
    var cell = under.closest('[data-cdate]');
    clearHover();
    if (cell) cell.classList.add('dragover');

    if (dayCol) {
      var rr = dayCol.getBoundingClientRect();
      var m = Math.round(((e.clientY - rr.top) / HOUR_H * 60) / 30) * 30;
      m = Math.max(0, Math.min(23 * 60 + 30, m));
      var lineTop = rr.top + m / 60 * HOUR_H;
      lineEl.style.display = 'block';
      lineEl.style.left = rr.left + 'px';
      lineEl.style.width = rr.width + 'px';
      lineEl.style.top = lineTop + 'px';
      tipEl.style.display = 'block';
      tipEl.textContent = pad2(Math.floor(m / 60)) + ':' + pad2(m % 60);
      tipEl.style.left = (rr.left + 8) + 'px';
      tipEl.style.top = (lineTop - 24) + 'px';
    } else {
      lineEl.style.display = 'none';
      tipEl.style.display = 'none';
    }
  }
  function onUp(e) {
    // cancel 事件的 clientX/Y 会是 0，elementFromPoint 会落到左上角，
    // 不挡住就会把任务扔到一个完全不相干的日子
    if (e && e.type === 'pointercancel') { cleanup(); return; }
    if (!st || !st.active) { cleanup(); return; }
    suppressNextClick();
    var id = st.id;
    var under = document.elementFromPoint(e.clientX, e.clientY);
    var dayCol = under && under.closest ? under.closest('.md-day') : null;
    var allday = under && under.closest ? under.closest('.md-allday') : null;
    var cell = under && under.closest ? under.closest('[data-cdate]') : null;
    var targetMin = null;
    if (dayCol) {
      var rr = dayCol.getBoundingClientRect();
      var m = Math.round(((e.clientY - rr.top) / HOUR_H * 60) / 30) * 30;
      targetMin = Math.max(0, Math.min(23 * 60 + 30, m));
    }
    cleanup();
    var t = findTask(id);
    if (!t) { refreshAll(); return; }
    var changed = [];
    var oldDate = t.date, oldTime = t.time;
    if (cell) {
      var nd = cell.getAttribute('data-cdate');
      if (nd && t.date !== nd) { t.date = nd; changed.push('日期'); }
    }
    if (allday) {
      if (t.time) { t.time = ''; changed.push('时间'); }
    } else if (dayCol && targetMin !== null) {
      var nt = hmStr(targetMin);
      if (t.time !== nt) { t.time = nt; changed.push('时间'); }
    }
    // 日子或钟点变了，提醒的基准时间跟着挪，不然提醒还挂在旧的那天
    if (changed.length && syncRemindAnchor(t, oldDate, oldTime)) changed.push('提醒设置');
    if (!changed.length) { refreshAll(); toast('位置没有变化'); return; }
    cacheLocal();
    refreshAll();
    apiUpdateTask(t, changed);
    var msg = '「' + t.title + '」→ ' + dateLabel(parseYmd(t.date));
    msg += t.time ? ' ' + t.time : ' 全天';
    toast(msg);
  }
  root.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (isSuppressed()) return;
    var ev = e.target.closest('[data-tid]');
    if (!ev) return;
    var ok = ev.classList.contains('mev') || ev.classList.contains('wev') ||
      ev.classList.contains('md-ev2') || ev.classList.contains('md-adchip');
    if (!ok) return;
    st = { el: ev, id: ev.getAttribute('data-tid'), startX: e.clientX, startY: e.clientY, active: false };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}

