/* ==========================================================================
 * ui-base.js — 通用 UI：示例数据 / toast / modal / 右侧面板 / 本地快照 / 迷你菜单 / 换肤
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 示例数据 ---------- */
function seededFlag() {
  try { return localStorage.getItem('wb_schedule_seeded') === '1'; } catch (e) { return false; }
}
function markSeeded() {
  try { localStorage.setItem('wb_schedule_seeded', '1'); } catch (e) { }
}
function seedDemo() {
  var t = today0();
  var demo = [
    { title: '整理本周项目周报', list: '工作', tags: ['工作'], prio: 'P1', important: true, urgent: true, date: ymd(addDays(t, -2)), time: '18:00', estimate: 45, remindMode: '艾宾浩斯', remindCfg: { anchor: ymd(addDays(t, -2)) + ' 18:00', offsets: EB_OFFSETS, read: [] }, note: '逾期示例：上周五该交的周报' },
    { title: '产品评审会：日程台二期', list: '工作', tags: ['会议', '工作'], prio: 'P0', important: true, urgent: true, date: ymd(t), time: '10:00', estimate: 90, remindMode: '艾宾浩斯', remindCfg: { anchor: ymd(t) + ' 10:00', offsets: EB_OFFSETS, read: [] }, note: '带上原型和上一版数据', subs: [{ title: '准备原型与数据', min: 30, done: true }, { title: '评审会讨论', min: 45, done: false }, { title: '整理结论与待办', min: 15, done: false }] },
    { title: '给妈妈打个电话', list: '生活', tags: ['生活'], prio: 'P2', important: true, urgent: false, date: ymd(t), time: '20:30', estimate: 30, remindMode: '单次提醒', remindCfg: { anchor: ymd(t) + ' 20:30', offsets: [-10], read: [] } },
    { title: '读完《深度工作》第 3 章', list: '学习', tags: ['学习', '阅读'], prio: 'P2', important: false, urgent: false, date: ymd(addDays(t, 1)), time: '21:00', estimate: 60, remindMode: '不提醒', subs: [{ title: '精读正文', min: 40, done: false }, { title: '做读书笔记', min: 20, done: false }] },
    { title: '预约体检', list: '生活', tags: ['生活'], prio: 'P3', important: false, urgent: true, date: ymd(addDays(t, 3)), time: '', estimate: 15, remindMode: '不提醒' },
    { title: '季度目标复盘', list: '工作', tags: ['工作'], prio: 'P1', important: true, urgent: false, date: ymd(addDays(t, 5)), time: '14:00', estimate: 120, remindMode: '不提醒' }
  ];
  var history = [
    { title: '写周报并同步给团队', list: '工作', tags: ['工作'], prio: 'P1', day: -1 },
    { title: '整理会议纪要', list: '工作', tags: ['会议'], prio: 'P2', day: -1 },
    { title: '跑步 5 公里', list: '生活', tags: ['运动'], prio: 'P3', day: -2 },
    { title: '学完一节数据分析课', list: '学习', tags: ['学习'], prio: 'P2', day: -3 },
    { title: '给客户回邮件', list: '工作', tags: ['工作'], prio: 'P1', day: -3 },
    { title: '读完《深度工作》第 2 章', list: '学习', tags: ['学习', '阅读'], prio: 'P2', day: -4 },
    { title: '整理本月账单', list: '生活', tags: ['生活'], prio: 'P3', day: -5 },
    { title: '准备产品需求文档', list: '工作', tags: ['工作'], prio: 'P0', day: -5 },
    { title: '和朋友吃饭', list: '生活', tags: ['生活'], prio: 'P3', day: -6 },
    { title: '复盘上周目标完成情况', list: '工作', tags: ['工作'], prio: 'P1', day: -7 },
    { title: '做一次冥想', list: '生活', tags: ['生活'], prio: 'P3', day: -8 },
    { title: '看完技术分享视频', list: '学习', tags: ['学习'], prio: 'P3', day: -9 },
    { title: '整理素材库', list: '工作', tags: ['工作'], prio: 'P2', day: -11 },
    { title: '给家里买日用品', list: '生活', tags: ['生活'], prio: 'P3', day: -12 }
  ];
  var h = today0(), dstr = ymd(h);
  function mkLog(rate, span) {
    var log = [];
    for (var i = 1; i <= span; i++) {
      if (Math.random() < rate) log.push(ymd(addDays(h, -i)));
    }
    return log.reverse();
  }
  var habits = [
    { name: '早起 6:30', icon: 'sun', color: '#C8892B', target: 7, log: mkLog(0.78, 34) },
    { name: '阅读 30 分钟', icon: 'book', color: '#177CB0', target: 7, log: mkLog(0.62, 34) },
    { name: '运动打卡', icon: 'fire', color: '#C3272B', target: 4, log: mkLog(0.45, 34) }
  ];
  var cds = [
    { name: '项目上线日', type: '倒数日', date: ymd(addDays(t, 23)), note: '二期正式发布', color: '#177CB0' },
    { name: '和老婆的纪念日', type: '纪念日', date: '2021-06-18', note: '每年都要记住', color: '#7A4E63' },
    { name: '年度旅行出发', type: '倒数日', date: ymd(addDays(t, 47)), note: '大理 · 7 天', color: '#5E8C6A' }
  ];
  S.busy++;
  var jobs = [];
  demo.forEach(function (x) {
    var task = {
      id: '', title: x.title, note: x.note || '', list: x.list, tags: x.tags, prio: x.prio,
      important: x.important, urgent: x.urgent, done: false, remindMode: x.remindMode, subs: x.subs || [],
      remindCfg: x.remindCfg || null, date: x.date, time: x.time, estimate: x.estimate,
      doneAt: '', sort: 0, createdAt: ymd(today0())
    };
    jobs.push(function () { return apiAddTask(task).then(function () { S.tasks.push(task); }); });
  });
  history.forEach(function (x) {
    var task = {
      id: '', title: x.title, note: '', list: x.list, tags: x.tags, prio: x.prio,
      important: false, urgent: false, done: true, remindMode: '不提醒',
      remindCfg: null, date: ymd(addDays(t, x.day)), time: '', estimate: 30,
      doneAt: ymd(addDays(t, x.day)), sort: 0, createdAt: ymd(addDays(t, x.day))
    };
    jobs.push(function () { return apiAddTask(task).then(function () { S.tasks.push(task); }); });
  });
  habits.forEach(function (x) {
    var hb = { id: '', name: x.name, icon: x.icon, color: x.color, target: x.target, streak: 0, total: x.log.length, log: x.log, createdAt: ymd(t) };
    jobs.push(function () {
      return apiSaveHabit(hb).then(function () { hb.streak = calcStreak(hb); S.habits.push(hb); });
    });
  });
  cds.forEach(function (x) {
    var c = { id: '', name: x.name, type: x.type, date: x.date, note: x.note, color: x.color, createdAt: ymd(t) };
    jobs.push(function () { return apiSaveCountdown(c).then(function () { S.countdowns.push(c); }); });
  });
  var pomoSeed = [];
  for (var pi = 0; pi < 9; pi++) {
    var pday = -Math.floor(pi / 3);
    pomoSeed.push({ id: '', task: pi % 2 ? '写方案' : '读文档', type: '专注', duration: 25, start: ymd(addDays(t, pday)), date: ymd(addDays(t, pday)) });
  }
  pomoSeed.forEach(function (p) {
    jobs.push(function () { return apiAddPomo(p).then(function () { S.pomodoros.push(p); }); });
  });
  // 串行写入，避免触发单页 20 QPS 限流
  var qi = 0;
  function runNext() {
    if (qi >= jobs.length) {
      S.busy--;
      markSeeded();
      cacheLocal();
      refreshAll();
      toast('已预置示例数据，可在「备份」里一键清空');
      return;
    }
    var fn = jobs[qi++];
    var r;
    try { r = fn(); } catch (e) { r = null; }
    if (r && typeof r.then === 'function') r.then(runNext, runNext);
    else setTimeout(runNext, 0);
  }
  runNext();
}

/* ---------- 通用 UI ---------- */
function toast(msg, ms) {
  var el = document.getElementById('toast');
  if (!el) return;
  el.textContent = msg;
  el.classList.add('in');
  clearTimeout(el._t);
  /* 长文案（比如同步失败的真实原因）默认 2.1 秒读不完，给调用方传时长 */
  el._t = setTimeout(function () { el.classList.remove('in'); }, ms || 2100);
}
/* 带一个按钮的提示条。toast 是纯文本且 pointer-events:none，点不了；
   而「存好了，但当前这页看不到」必须给出口，否则用户只能以为没存上。 */
function toastAct(msg, btnText, onClick, ms) {
  var el = document.getElementById('tbar');
  if (!el) { toast(msg); return; }   // 老壳子没有这条，退回普通提示
  el.innerHTML = '<span class="tb-msg">' + esc(msg) + '</span>' +
    '<button type="button" class="tb-act" data-tbact>' + esc(btnText) + '</button>' +
    '<button type="button" class="tb-x" data-tbx title="知道了">×</button>';
  el.classList.add('in');
  clearTimeout(el._t);
  function hide() { el.classList.remove('in'); }
  el._t = setTimeout(hide, ms || 7000);
  el.querySelector('[data-tbact]').addEventListener('click', function () {
    clearTimeout(el._t); hide();
    if (onClick) onClick();
  });
  el.querySelector('[data-tbx]').addEventListener('click', function () {
    clearTimeout(el._t); hide();
  });
}
/* 表单输入本地缓存：输到一半刷新 / 误关窗口不丢 */
var DRAFT_KEY = 'wb_schedule_quick_draft';
var draftTimer = null;
function saveDraft(v) {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(function () {
    try {
      if (v && v.trim()) localStorage.setItem(DRAFT_KEY, v);
      else localStorage.removeItem(DRAFT_KEY);
    } catch (e) { }
  }, 300);
}
function readDraft() {
  try { return localStorage.getItem(DRAFT_KEY) || ''; } catch (e) { return ''; }
}
function clearDraft() {
  try { localStorage.removeItem(DRAFT_KEY); } catch (e) { }
}
/* ---------- 桌面端右侧面板 ---------- */
var PANEL_W = 440;
var PANEL_MIN = 360;
var PANEL_MAX = 760;
function setPanelWidth(w) {
  PANEL_W = Math.max(PANEL_MIN, Math.min(PANEL_MAX, Math.round(w || 440)));
  document.documentElement.style.setProperty('--panel-w', PANEL_W + 'px');
}
function bindPanelResize(grip) {
  if (!grip || grip._bound) return;
  grip._bound = true;
  grip.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    var startX = e.clientX, startW = PANEL_W;
    function mv(ev) { setPanelWidth(startW + (startX - ev.clientX)); }
    function up() {
      document.removeEventListener('pointermove', mv, true);
      document.removeEventListener('pointerup', up, true);
      document.removeEventListener('pointercancel', up, true);
      try { localStorage.setItem('wb_schedule_panel_w', String(PANEL_W)); } catch (er) { }
      var el = document.querySelector('.modal-mask.panel .modal');
      if (el) el.style.width = '';
    }
    document.addEventListener('pointermove', mv, true);
    document.addEventListener('pointerup', up, true);
    document.addEventListener('pointercancel', up, true);
  });
  grip.addEventListener('dblclick', function () { setPanelWidth(440); });
}
// 宽弹窗（详情 / 编辑 / 搜索）在电脑端改用右侧停靠面板，页面同步收窄，列表仍可点
function applyModalMode(wrap) {
  if (wrap.classList.contains('stacked')) return;
  var m = wrap.querySelector('.modal');
  if (!m) return;
  var want = m.classList.contains('wide') && window.innerWidth >= 1000;
  var has = wrap.classList.contains('panel');
  var app = document.querySelector('.app');
  if (want === has) {
    if (app) app.classList.toggle('panel-open', want);
    return;
  }
  if (want) {
    wrap.classList.add('panel');
    m.classList.remove('floating');
    ['position', 'left', 'top', 'width', 'maxHeight', 'margin', 'marginTop'].forEach(function (k) { m.style[k] = ''; });
    if (app) app.classList.add('panel-open');
    var grip = m.querySelector('.panel-grip');
    if (!grip) {
      grip = document.createElement('div');
      grip.className = 'panel-grip';
      grip.title = '左右拖动调整宽度，双击恢复默认';
      m.appendChild(grip);
    }
    bindPanelResize(grip);
  } else {
    wrap.classList.remove('panel');
    if (app) app.classList.remove('panel-open');
    var g = m.querySelector('.panel-grip');
    if (g && g.parentNode) g.parentNode.removeChild(g);
    ['position', 'left', 'top', 'width', 'maxHeight', 'margin', 'marginTop'].forEach(function (k) { m.style[k] = ''; });
  }
}
function enableModalDrag(wrap) {
  var modal = wrap.querySelector('.modal');
  if (!modal) return;
  if (wrap.classList.contains('panel')) return;
  // 手机浏览器 100vh 含地址栏，88vh 可能超出可见区域；用 visualViewport 兜底
  try {
    var vv = window.visualViewport;
    var vis = Math.min(
      vv && vv.height ? vv.height : (window.innerHeight || 900),
      (window.screen && window.screen.height) ? window.screen.height : 900
    );
    var cap = Math.round(Math.min(vis * 0.94, 680));
    modal.style.maxHeight = cap + 'px';
    // 放得下才垂直居中；放不下就贴顶，保证标题栏永远可见
    requestAnimationFrame(function () {
      if (wrap.classList.contains('panel')) return;
      var mh = modal.getBoundingClientRect().height;
      // 矮弹窗居中，长弹窗贴顶：贴顶才能保证顶部标题栏一定在可见区
      if (mh <= vis * 0.6) {
        modal.style.marginTop = Math.max(0, Math.round((vis - mh) / 2 - 30)) + 'px';
      } else {
        modal.style.marginTop = '0px';
      }
    });
  } catch (e) { }
  var head = modal.querySelector('.m-head');
  if (!head) return;
  if (window.innerWidth <= 860) return;
  var st = null;
  function onMove(e) {
    if (!st) return;
    var dx = e.clientX - st.x;
    var dy = e.clientY - st.y;
    if (!st.moved) {
      if (Math.abs(dx) < 4 && Math.abs(dy) < 4) return;
      st.moved = true;
      modal.classList.add('floating');
      modal.style.position = 'fixed';
      modal.style.margin = '0';
      modal.style.width = st.w + 'px';
      modal.style.left = st.left + 'px';
      modal.style.top = st.top + 'px';
      modal.style.maxHeight = Math.min(st.h, window.innerHeight - 24) + 'px';
      head.classList.add('dragging');
    }
    e.preventDefault();
    var minVis = 140;
    var nl = Math.max(minVis - st.w, Math.min(window.innerWidth - minVis, st.left + dx));
    var nt = Math.max(8, Math.min(window.innerHeight - 60, st.top + dy));
    modal.style.left = nl + 'px';
    modal.style.top = nt + 'px';
  }
  function onUp() {
    document.removeEventListener('pointermove', onMove, true);
    document.removeEventListener('pointerup', onUp, true);
    document.removeEventListener('pointercancel', onUp, true);
    head.classList.remove('dragging');
    st = null;
  }
  head.addEventListener('pointerdown', function (e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target.closest('button, input, select, textarea, a')) return;
    var r = modal.getBoundingClientRect();
    st = { x: e.clientX, y: e.clientY, left: r.left, top: r.top, w: r.width, h: r.height, moved: false };
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', onUp, true);
    document.addEventListener('pointercancel', onUp, true);
  });
  head.addEventListener('dblclick', function (e) {
    if (e.target.closest('button')) return;
    modal.classList.remove('floating');
    modal.style.position = '';
    modal.style.left = '';
    modal.style.top = '';
    modal.style.width = '';
    modal.style.margin = '';
    modal.style.maxHeight = '';
  });
}

function closeModal() {
  var root = document.getElementById('modalRoot');
  if (!root) return;
  // 「选已有」浮层挂在 body 上，关弹层时一起收掉
  var tm = document.querySelector('.pick-menu');
  if (tm && tm.parentNode) tm.parentNode.removeChild(tm);
  var masks = root.querySelectorAll('.modal-mask');
  var mask = masks.length ? masks[masks.length - 1] : null;
  if (!mask) { root.innerHTML = ''; return; }
  var closedTask = mask.getAttribute('data-task');
  if (closedTask) {
    S.detailId = '';
    markActiveTask('');
  }
  mask.classList.remove('in');
  setTimeout(function () {
    if (mask.parentNode === root) root.removeChild(mask);
    if (!root.querySelector('.modal-mask')) {
      var app = document.querySelector('.app');
      if (app) app.classList.remove('panel-open');
    }
  }, 180);
}
function swapContent(html, cls) {
  var old = document.getElementById('content');
  var c = document.createElement('div');
  c.id = 'content';
  c.className = 'content' + (cls ? ' ' + cls : '');
  c.innerHTML = html;
  if (old && old.parentNode) old.parentNode.replaceChild(c, old);
  return c;
}
// 取色圆点：习惯 / 纪念日编辑器共用，选中项用面板色描边 + 同色外环
function colorSwatches(current, attr) {
  return LIST_COLORS.map(function (c) {
    var on = current === c;
    return '<button ' + attr + '="' + c + '" style="width:28px;height:28px;border-radius:50%;background:' + c +
      ';border:3px solid ' + (on ? 'var(--panel)' : 'transparent') +
      ';box-shadow:0 0 0 ' + (on ? '2px ' + c : '0 transparent') + ';cursor:pointer"></button>';
  }).join('');
}
function openModal(html, opts) {
  opts = opts || {};
  var root = document.getElementById('modalRoot');
  var wrap = document.createElement('div');
  wrap.className = 'modal-mask';
  wrap.innerHTML = html;
  var mEl = wrap.querySelector('.modal');
  var isWide = !!(mEl && mEl.classList.contains('wide'));
  var prev = root.querySelector('.modal-mask');
  // 详情面板之间切换：复用同一个面板壳，只换内容，避免整块重建时闪一下
  // 详情本身是 wide（宽屏下就是 panel），所以这里不能排除 wide
  if (opts.reuse && prev && prev.classList.contains('panel')) {
    prev.innerHTML = html;
    prev.removeAttribute('data-task');
    var c2 = prev.querySelector('.m-close');
    if (c2) c2.addEventListener('click', closeModal);
    if (opts.onMount) opts.onMount(prev);
    applyModalMode(prev);
    enableModalDrag(prev);
    return prev;
  }
  // 面板已开时，小弹窗（确认 / 输入）叠在面板之上，不要把面板整个换掉。
  // opts.stack 同理：在编辑弹窗上再弹一层确认时，底下的表单必须留着 ——
  // 否则用户点「取消」，刚填的一整屏内容跟着弹层一起没了。
  if (prev && (prev.classList.contains('panel') || opts.stack) && !isWide) {
    wrap.classList.add('stacked');
    root.appendChild(wrap);
  } else {
    root.innerHTML = '';
    root.appendChild(wrap);
  }
  requestAnimationFrame(function () { wrap.classList.add('in'); });
  wrap.addEventListener('mousedown', function (e) {
    if (e.target === wrap && opts.maskClose !== false) closeModal();
  });
  var c = wrap.querySelector('.m-close');
  if (c) c.addEventListener('click', closeModal);
  if (opts.onMount) opts.onMount(wrap);
  applyModalMode(wrap);
  enableModalDrag(wrap);
  var first = wrap.querySelector('[autofocus]');
  if (first) setTimeout(function () { try { first.focus(); } catch (e) { } }, 120);
  return wrap;
}
function typedConfirm(title, desc, word, onOk) {
  openModal(
    '<div class="modal sm">' +
    '<div class="m-head"><h3>' + esc(title) + '</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div style="font-size:13px;color:var(--text-2);line-height:1.75">' + desc + '</div>' +
    '<div class="field"><label>输入「' + esc(word) + '」确认<span class="hint">此操作无法撤销</span></label>' +
    '<input class="inp" id="tcInput" placeholder="' + esc(word) + '" style="height:40px;font-size:15px"></div>' +
    '</div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    '<button class="btn btn-sec" id="tcCancel">取消</button>' +
    '<button class="btn btn-danger" id="tcOk" disabled>确认删除</button></div></div>', {
    onMount: function (w) {
      var inp = w.querySelector('#tcInput');
      var ok = w.querySelector('#tcOk');
      inp.addEventListener('input', function () {
        var hit = String(inp.value || '').trim() === word;
        ok.disabled = !hit;
        ok.style.opacity = hit ? 1 : .5;
      });
      w.querySelector('#tcCancel').addEventListener('click', closeModal);
      ok.addEventListener('click', function () {
        if (ok.disabled) return;
        closeModal();
        setTimeout(function () { onOk && onOk(); }, 160);
      });
      setTimeout(function () { try { inp.focus(); } catch (e) { } }, 80);
    }
  });
}

/* ---------- 本地快照（防误删） ---------- */
var SNAP_KEY = 'wb_schedule_snapshot';
function takeSnapshot(reason) {
  try {
    localStorage.setItem(SNAP_KEY, JSON.stringify({
      at: Date.now(), reason: reason,
      tasks: S.tasks, habits: S.habits, countdowns: S.countdowns
    }));
  } catch (e) { }
}
function readSnapshot() {
  try {
    var o = JSON.parse(localStorage.getItem(SNAP_KEY) || 'null');
    return (o && o.tasks) ? o : null;
  } catch (e) { return null; }
}

function promptModal(title, desc, value, placeholder, onOk) {
  openModal(
    '<div class="modal sm">' +
    '<div class="m-head"><h3>' + esc(title) + '</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    (desc ? '<div style="font-size:12.5px;color:var(--text-2);line-height:1.7;margin-bottom:9px">' + desc + '</div>' : '') +
    '<input class="inp" id="pmInput" value="' + esc(value || '') + '" placeholder="' + esc(placeholder || '') + '" style="height:42px;font-size:15px">' +
    '</div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    '<button class="btn btn-sec" id="pmCancel">取消</button>' +
    '<button class="btn btn-pri" id="pmOk">确定</button></div></div>', {
    onMount: function (w) {
      var inp = w.querySelector('#pmInput');
      function submit() {
        var v = String(inp.value || '').trim();
        if (!v) { inp.focus(); return; }
        closeModal();
        if (onOk) onOk(v);
      }
      w.querySelector('#pmCancel').addEventListener('click', closeModal);
      w.querySelector('#pmOk').addEventListener('click', submit);
      inp.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
      });
      setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) { } }, 80);
    }
  });
}

/* ---------- 侧栏迷你菜单 ---------- */
function onDocDown(e) {
  if (e.target.closest && e.target.closest('#miniMenu')) return;
  closeMiniMenu();
}
/* ---------- 换肤 ---------- */
var THEMES = [
  { k: 'paper', name: '宣纸', bg: '#F7F3EA', panel: '#FFFEFA', brand: '#177CB0' },
  { k: 'celadon', name: '青瓷', bg: '#EEF2EE', panel: '#FCFEFB', brand: '#2E7D6F' },
  { k: 'moon', name: '月白', bg: '#EEF1F6', panel: '#FBFCFE', brand: '#3B6EA5' },
  { k: 'dusk', name: '暮色', bg: '#1B1A18', panel: '#232220', brand: '#6FA7C9' },
  { k: 'ink', name: '墨蓝', bg: '#15181F', panel: '#1C212B', brand: '#6FA8DC' }
];
function currentTheme() {
  return document.documentElement.getAttribute('data-theme') || 'paper';
}
function themeDots(t) {
  return '<span class="tdots"><i style="background:' + t.bg + '"></i><i style="background:' + t.panel + '"></i><i style="background:' + t.brand + '"></i></span>';
}
function setTheme(k) {
  if (k === 'paper') document.documentElement.removeAttribute('data-theme');
  else document.documentElement.setAttribute('data-theme', k);
  try { localStorage.setItem('wb_theme', k); } catch (e) { }
  var th = THEMES.filter(function (x) { return x.k === k; })[0] || THEMES[0];
  var meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', th.bg);
  toast('已切换到「' + th.name + '」');
}
function openThemeMenu(anchor) {
  closeMiniMenu();
  if (!anchor) return;
  var cur = currentTheme();
  var m = document.createElement('div');
  m.id = 'miniMenu';
  m.className = 'mini-menu theme-menu';
  m.innerHTML = THEMES.map(function (t) {
    return '<button class="theme-row' + (cur === t.k ? ' on' : '') + '" data-th="' + t.k + '">' +
      themeDots(t) + '<span class="tn">' + t.name + '</span>' +
      (cur === t.k ? svgIcon('check') : '') + '</button>';
  }).join('');
  document.body.appendChild(m);
  var r = anchor.getBoundingClientRect();
  var w = m.offsetWidth || 190, h = m.offsetHeight || 220;
  var left = Math.min(window.innerWidth - w - 10, Math.max(10, r.right - w));
  var top = r.bottom + 8;
  if (top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 8);
  m.style.left = left + 'px';
  m.style.top = top + 'px';
  m.addEventListener('click', function (e) {
    var b = e.target.closest('[data-th]');
    if (!b) return;
    var k = b.getAttribute('data-th');
    closeMiniMenu();
    setTheme(k);
    var chips = document.querySelectorAll('[data-ththeme]');
    Array.prototype.forEach.call(chips, function (x) {
      x.className = 'theme-chip' + (x.getAttribute('data-ththeme') === k ? ' on' : '');
    });
  });
  setTimeout(function () { document.addEventListener('mousedown', onDocDown, true); }, 0);
}

function closeMiniMenu() {
  var m = document.getElementById('miniMenu');
  if (m && m.parentNode) m.parentNode.removeChild(m);
  document.removeEventListener('mousedown', onDocDown, true);
}
function openMiniMenu(anchor, items) {
  closeMiniMenu();
  if (!anchor || !items.length) return;
  var r = anchor.getBoundingClientRect();
  var m = document.createElement('div');
  m.id = 'miniMenu';
  m.className = 'mini-menu';
  m.innerHTML = items.map(function (it, i) {
    return '<button data-mi="' + i + '"' + (it.danger ? ' class="danger"' : '') + '>' +
      (it.icon ? svgIcon(it.icon) : '') + '<span>' + esc(it.label) + '</span></button>';
  }).join('');
  document.body.appendChild(m);
  var w = m.offsetWidth || 148, h = m.offsetHeight || 78;
  var left = Math.min(window.innerWidth - w - 10, Math.max(10, r.left - 6));
  var top = r.bottom + 6;
  if (top + h > window.innerHeight - 10) top = Math.max(10, r.top - h - 6);
  m.style.left = left + 'px';
  m.style.top = top + 'px';
  m.addEventListener('click', function (e) {
    var b = e.target.closest('[data-mi]');
    if (!b) return;
    var idx = parseInt(b.getAttribute('data-mi'), 10);
    closeMiniMenu();
    if (items[idx] && items[idx].fn) items[idx].fn();
  });
  setTimeout(function () { document.addEventListener('mousedown', onDocDown, true); }, 0);
}
function replaceInOrder(key, from, to) {
  var order = readOrder(key);
  var i = order.indexOf(from);
  if (i > -1) { order[i] = to; try { localStorage.setItem(key, JSON.stringify(order)); } catch (e) { } }
}
function dropFromOrder(key, name) {
  var order = readOrder(key).filter(function (x) { return x !== name; });
  try { localStorage.setItem(key, JSON.stringify(order)); } catch (e) { }
}
function renameList(oldName) {
  promptModal('重命名清单', '清单里的 ' + S.tasks.filter(function (t) { return (t.list || '收集箱') === oldName; }).length + ' 条日程会一起改到新名字。', oldName, '清单名称', function (v) {
    var arr = customLists();
    var i = arr.indexOf(oldName);
    if (i > -1) arr.splice(i, 1);
    if (arr.indexOf(v) === -1) arr.push(v);
    writeStrArr(CUSTOM_LISTS_KEY, arr);
    replaceInOrder('wb_schedule_list_order', oldName, v);
    S.tasks.forEach(function (t) {
      if ((t.list || '收集箱') === oldName) { t.list = v; apiUpdateTask(t, ['清单']); }
    });
    if (S.selectedList === oldName) S.selectedList = v;
    cacheLocal(); refreshAll();
    toast('已重命名为「' + v + '」');
  });
}
function removeList(name) {
  var n = S.tasks.filter(function (t) { return (t.list || '收集箱') === name; }).length;
  confirmModal('删除清单', '「' + esc(name) + '」' + (n ? '里有 <b>' + n + '</b> 条日程，删除后这些日程会移到「收集箱」。' : '目前没有日程。') + '<br><br>清单本身会被移除，任务不会被删除。', '删除清单', function () {
    writeStrArr(CUSTOM_LISTS_KEY, customLists().filter(function (x) { return x !== name; }));
    dropFromOrder('wb_schedule_list_order', name);
    S.tasks.forEach(function (t) {
      if ((t.list || '收集箱') === name) { t.list = '收集箱'; apiUpdateTask(t, ['清单']); }
    });
    if (S.selectedList === name) S.selectedList = null;
    cacheLocal(); refreshAll();
    toast('已删除清单「' + name + '」');
  }, true);
}
function renameTag(oldName) {
  promptModal('重命名标签', '会给所有用到 #' + esc(oldName) + ' 的日程换成新标签。', oldName, '标签名（不含 #）', function (raw) {
    var v = String(raw || '').replace(/^#/, '').trim();
    if (!v || v === oldName) return;
    var arr = customTags();
    var i = arr.indexOf(oldName);
    if (i > -1) arr.splice(i, 1);
    if (arr.indexOf(v) === -1) arr.push(v);
    writeStrArr(CUSTOM_TAGS_KEY, arr);
    replaceInOrder('wb_schedule_tag_order', oldName, v);
    S.tasks.forEach(function (t) {
      var j = (t.tags || []).indexOf(oldName);
      if (j > -1) {
        if (t.tags.indexOf(v) === -1) t.tags[j] = v; else t.tags.splice(j, 1);
        apiUpdateTask(t, ['标签']);
      }
    });
    if (S.selectedTag === oldName) S.selectedTag = v;
    cacheLocal(); refreshAll();
    toast('已重命名为 #' + v);
  });
}
function removeTag(name) {
  var n = S.tasks.filter(function (t) { return (t.tags || []).indexOf(name) > -1; }).length;
  confirmModal('删除标签', n ? '有 <b>' + n + '</b> 条日程带着 #' + esc(name) + '，删除后只是去掉这个标签，日程本身不受影响。' : '这个标签还没有被使用。', '删除标签', function () {
    writeStrArr(CUSTOM_TAGS_KEY, customTags().filter(function (x) { return x !== name; }));
    dropFromOrder('wb_schedule_tag_order', name);
    S.tasks.forEach(function (t) {
      var j = (t.tags || []).indexOf(name);
      if (j > -1) { t.tags.splice(j, 1); apiUpdateTask(t, ['标签']); }
    });
    if (S.selectedTag === name) S.selectedTag = null;
    cacheLocal(); refreshAll();
    toast('已删除标签 #' + name);
  }, true);
}

function confirmModal(title, desc, okText, onOk, danger, stack) {
  openModal(
    '<div class="modal sm">' +
    '<div class="m-head"><h3>' + esc(title) + '</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body"><div style="font-size:13px;color:var(--text-2);line-height:1.7">' + desc + '</div></div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    '<button class="btn btn-sec" data-x="no">取消</button>' +
    '<button class="btn ' + (danger ? 'btn-danger' : 'btn-pri') + '" data-x="ok">' + esc(okText || '确定') + '</button>' +
    '</div></div>', {
    stack: !!stack,
    onMount: function (w) {
      w.querySelector('[data-x="no"]').addEventListener('click', closeModal);
      w.querySelector('[data-x="ok"]').addEventListener('click', function () { closeModal(); onOk && onOk(); });
    }
  });
}
