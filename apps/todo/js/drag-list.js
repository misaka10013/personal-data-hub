/* ==========================================================================
 * drag-list.js — 拖拽①：列表排序 / 看板换列 / 日历改期
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 拖拽：列表排序 / 看板换列 / 日历改期 ---------- */
var _dragTipEl = null;
function showDragTip(msg) {
  if (!_dragTipEl) {
    _dragTipEl = document.createElement('div');
    _dragTipEl.className = 'drag-tip';
    document.body.appendChild(_dragTipEl);
  }
  _dragTipEl.textContent = msg;
  _dragTipEl.classList.add('in');
}
function hideDragTip() {
  if (_dragTipEl) _dragTipEl.classList.remove('in');
}
function buzz() {
  try { if (navigator.vibrate) navigator.vibrate(12); } catch (e) { }
}
var _suppressClick = false;
var _suppressTimer = null;
function suppressNextClick() {
  _suppressClick = true;
  clearTimeout(_suppressTimer);
  _suppressTimer = setTimeout(function () { _suppressClick = false; }, 420);
}
function isSuppressed() { return _suppressClick; }

/* 粗指针（手指）判定。CSS 里 html.touch-ui 显示抓手、JS 里 needHandle 拦 pointerdown，
   两边必须用同一个来源，否则会出现「抓手看得见、按它却没反应」。 */
var TOUCH_UI = (function () {
  try { return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches); } catch (e) { return false; }
})();
try { if (TOUCH_UI) document.documentElement.classList.add('touch-ui'); } catch (e) { }
/* 触屏必须从抓手起拖；鼠标（含触屏设备外接的鼠标）保持整卡可拖 */
function needHandle(e) {
  if (!TOUCH_UI) return false;
  if (e.pointerType && e.pointerType !== 'touch' && e.pointerType !== 'pen') return false;
  return !(e.target.closest && e.target.closest('.dh, .cdg-drag'));
}

function enableSortDrag(root) {
  var st = null;
  function dropListeners() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
  }
  function cleanup() {
    dropListeners();
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    if (st.ghost && st.ghost.parentNode) st.ghost.parentNode.removeChild(st.ghost);
    if (st.line && st.line.parentNode) st.line.parentNode.removeChild(st.line);
    if (st.el) st.el.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    hideDragTip();
    st = null;
  }
  function begin() {
    if (!st || st.active) return;
    st.active = true;
    var r = st.el.getBoundingClientRect();
    var g = st.el.cloneNode(true);
    g.className = 'drag-ghost';
    g.style.width = r.width + 'px';
    g.style.height = r.height + 'px';
    g.style.left = r.left + 'px';
    g.style.top = r.top + 'px';
    g.querySelectorAll('[id]').forEach(function (n) { n.removeAttribute('id'); });
    document.body.appendChild(g);
    st.ghost = g;
    st.el.classList.add('dragging');
    document.body.classList.add('is-dragging');
    st.line = document.createElement('div');
    st.line.className = 'drag-line';
    st.listEl.insertBefore(st.line, st.el);
    buzz();
    showDragTip('拖到目标位置后松手');
  }
  function onMove(e) {
    if (!st) return;
    if (!st.active) {
      // 鼠标按住走 4px 就进入拖动，不用先长按等 250ms
      if (Math.abs(e.clientY - st.startY) > 4 || Math.abs(e.clientX - st.startX) > 4) begin();
      else return;
    }
    if (!st.active) return;
    e.preventDefault();
    st.ghost.style.top = (e.clientY - st.offsetY) + 'px';
    var kids = Array.prototype.slice.call(st.listEl.children).filter(function (x) {
      return x !== st.el && x !== st.line && x.classList && x.classList.contains('task');
    });
    var before = null;
    for (var i = 0; i < kids.length; i++) {
      var r = kids[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = kids[i]; break; }
    }
    if (before) st.listEl.insertBefore(st.line, before);
    else st.listEl.appendChild(st.line);
  }
  function onUp(e) {
    // pointercancel = 手势被浏览器抢走（页面滚动、系统手势）。只清理，绝不能当松手落位，
    // 否则手指一甩就会出现任务莫名跳到别的分组/日期。
    if (e && e.type === 'pointercancel') { cleanup(); return; }
    if (!st) { cleanup(); return; }
    if (!st.active) { cleanup(); return; }
    suppressNextClick();
    var listEl = st.listEl, el = st.el, line = st.line;
    if (line && line.parentNode === listEl) listEl.insertBefore(el, line);
    cleanup();
    var ids = Array.prototype.slice.call(listEl.children)
      .filter(function (x) { return x.classList && x.classList.contains('task'); })
      .map(function (x) { return x.getAttribute('data-tid'); });
    applySortOrder(ids);
  }
  root.addEventListener('pointerdown', function (e) {
    if (S.vmode !== 'list') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (needHandle(e)) return;
    if (e.target.closest('button, .chk, input, textarea, select, a, .sub-row')) return;
    var el = e.target.closest('.task[data-tid]');
    if (!el) return;
    var listEl = el.parentNode;
    if (!listEl || !listEl.classList || !listEl.classList.contains('task-list')) return;
    var r = el.getBoundingClientRect();
    st = {
      el: el, listEl: listEl, startX: e.clientX, startY: e.clientY,
      offsetY: e.clientY - r.top, active: false, ghost: null, line: null, timer: null
    };
    st.timer = null;
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}
function applySortOrder(ids) {
  var changed = [];
  ids.forEach(function (id, i) {
    var t = findTask(id);
    if (t && Number(t.sort) !== i) { t.sort = i; changed.push(t); }
  });
  if (!changed.length) { refreshAll(); return; }
  S.sortMode = 'manual';
  try { localStorage.setItem('wb_schedule_sort', 'manual'); } catch (e) { }
  cacheLocal();
  refreshAll();
  toast('顺序已更新 · 已切换为手动排序');
  var qi = 0;
  function step() {
    if (qi >= changed.length) return;
    var t = changed[qi++];
    apiUpdateTask(t, ['排序']).then(step, step);
  }
  step();
}

function enableSideDrag(container, key) {
  if (!container) return;
  var dragEl = null, line = null, startX = 0, startY = 0, moved = false;
  function clearLine() {
    if (line && line.parentNode) line.parentNode.removeChild(line);
    line = null;
  }
  function onMove(e) {
    if (!dragEl) return;
    if (!moved) {
      var dy0 = e.clientY - startY, dx0 = e.clientX - startX;
      if (Math.abs(dy0) < 6) return;
      // 横向手势（比如想把抽屉推回去）不该被当成排序
      if (Math.abs(dy0) < Math.abs(dx0)) return;
      moved = true;
      dragEl.classList.add('side-dragging');
      /* 只移动一条指示线，原项留在原位半透明。
         以前是每帧直接 insertBefore 搬元素，相邻项跟着跳，落点看着"飘"，
         手指稍微抖一下就换位 —— 这是侧栏排序手感差的直接原因。 */
      line = document.createElement('div');
      line.className = 'drag-line side-dr-line';
      container.insertBefore(line, dragEl);
      showDragTip('上下拖动调整顺序');
    }
    e.preventDefault();
    // 必须排除自身，否则 insertBefore(自己, 自己) 会在边界处来回抖
    var items = Array.prototype.slice.call(container.querySelectorAll('.side-item'))
      .filter(function (x) { return x !== dragEl; });
    var before = null;
    for (var i = 0; i < items.length; i++) {
      var r = items[i].getBoundingClientRect();
      if (e.clientY < r.top + r.height / 2) { before = items[i]; break; }
    }
    if (before) container.insertBefore(line, before);
    else container.appendChild(line);
  }
  function onUp(e) {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (!dragEl) { clearLine(); return; }
    dragEl.classList.remove('side-dragging');
    hideDragTip();
    // 手势被抢走：清掉指示线，重渲染回原顺序，不写 localStorage
    if (e && e.type === 'pointercancel') { clearLine(); refreshAll(); dragEl = null; moved = false; return; }
    // 松手才真正落位：指示线在哪，项就插到哪
    if (moved && line && line.parentNode === container) container.insertBefore(dragEl, line);
    clearLine();
    if (moved) {
      var names = [];
      Array.prototype.forEach.call(container.querySelectorAll('.side-item'), function (n) {
        var v = n.getAttribute('data-drag-name');
        if (v !== null) names.push(v);
      });
      try { localStorage.setItem(key, JSON.stringify(names)); } catch (er) { }
      // refreshAll 会重建 #listNav 的 innerHTML，dragEl 随即变成孤儿，先松手再刷新
      dragEl = null; moved = false;
      suppressNextClick();
      refreshAll();
      toast('顺序已保存');
      return;
    }
    dragEl = null; moved = false;
  }
  container.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // 触屏必须从抓手起拖：整行可拖会和侧栏自身的纵滚动抢手势，浏览器判成滚动就发 pointercancel
    if (needHandle(e)) return;
    if (e.target.closest('.side-more')) return;
    var item = e.target.closest('.side-item');
    if (!item || item.parentNode !== container) return;
    dragEl = item; startX = e.clientX; startY = e.clientY; moved = false;
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}

function enableKanbanDrag(root) {
  var st = null;
  var hot = null;
  function cleanup() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    if (st.ghost && st.ghost.parentNode) st.ghost.parentNode.removeChild(st.ghost);
    if (st.el) st.el.classList.remove('dragging');
    document.body.classList.remove('is-dragging');
    if (hot) { hot.classList.remove('dragover'); hot = null; }
    hideDragTip();
    st = null;
  }
  function begin() {
    if (!st || st.active) return;
    st.active = true;
    var r = st.el.getBoundingClientRect();
    var g = st.el.cloneNode(true);
    g.className = 'drag-ghost';
    g.style.width = r.width + 'px';
    g.style.height = r.height + 'px';
    g.style.left = r.left + 'px';
    g.style.top = r.top + 'px';
    document.body.appendChild(g);
    st.ghost = g;
    st.el.classList.add('dragging');
    document.body.classList.add('is-dragging');
    buzz();
    showDragTip('拖到目标分组后松手');
  }
  function onMove(e) {
    if (!st) return;
    if (!st.active) {
      if (Math.abs(e.clientY - st.startY) > 4 || Math.abs(e.clientX - st.startX) > 4) begin();
      else return;
    }
    if (!st.active) return;
    e.preventDefault();
    st.ghost.style.top = (e.clientY - st.offsetY) + 'px';
    st.ghost.style.left = (e.clientX - st.offsetX) + 'px';
    var under = document.elementFromPoint(e.clientX, e.clientY);
    var body = under && under.closest ? under.closest('.kcol-body') : null;
    if (body && body !== hot) {
      if (hot) hot.classList.remove('dragover');
      hot = body;
      hot.classList.add('dragover');
    }
  }
  function onUp(e) {
    if (e && e.type === 'pointercancel') { cleanup(); return; }
    if (!st || !st.active) { cleanup(); return; }
    suppressNextClick();
    var targetKey = null;
    if (hot) {
      var col = hot.closest('.kcol');
      if (col) targetKey = col.getAttribute('data-kkey');
    }
    var t = findTask(st.el.getAttribute('data-tid'));
    cleanup();
    if (!t || !targetKey) { refreshAll(); return; }
    var fields = applyGroupChange(t, S.kanbanGroup, targetKey);
    if (!fields) { refreshAll(); return; }
    cacheLocal();
    refreshAll();
    apiUpdateTask(t, fields);
    toast('已移至「' + kanbanKeyName(S.kanbanGroup, targetKey) + '」');
  }
  root.addEventListener('pointerdown', function (e) {
    if (S.vmode !== 'kanban') return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (needHandle(e)) return;
    var el = e.target.closest('.kcard[data-tid]');
    if (!el) return;
    var r = el.getBoundingClientRect();
    st = {
      el: el, startX: e.clientX, startY: e.clientY,
      offsetY: e.clientY - r.top, offsetX: e.clientX - r.left,
      active: false, ghost: null, timer: null
    };
    st.timer = null;
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
}
