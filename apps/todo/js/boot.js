/* ==========================================================================
 * boot.js — 导航与事件绑定 / 启动 boot / 每日自动快照 / 全局快捷键
 * --------------------------------------------------------------------------
 * 最后加载：末尾的 DOMContentLoaded 是整个应用的点火器
 *
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 导航与事件 ---------- */
function goView(v) {
  S.view = v;
  S.selectedList = null;
  S.selectedTag = null;
  // 换视图回到第一屏
  S.listLimit = LIST_PAGE;
  S._listKey = '';
  if (v === 'calendar' && !S.cursor) S.cursor = today0();
  closeDrawer();
  refreshAll();
  var c = document.getElementById('content');
  if (c) c.scrollTop = 0;
}
function openDrawer() {
  var sb = document.getElementById('sidebar');
  var dm = document.getElementById('drawerMask');
  if (sb) sb.classList.add('open');
  if (dm) dm.classList.add('in');
  document.body.classList.add('drawer-open');
}
function closeDrawer() {
  var sb = document.getElementById('sidebar');
  var dm = document.getElementById('drawerMask');
  if (sb) sb.classList.remove('open');
  if (dm) dm.classList.remove('in');
  document.body.classList.remove('drawer-open');
}
function bindGlobalEvents() {
  var nav = document.getElementById('navMain');
  if (nav) nav.addEventListener('click', function (e) {
    var it = e.target.closest('[data-view]');
    if (it) goView(it.getAttribute('data-view'));
  });
  var tb = document.getElementById('tabbar');
  if (tb) tb.addEventListener('click', function (e) {
    var it = e.target.closest('[data-view]');
    if (it) goView(it.getAttribute('data-view'));
  });
  // 顶栏的列表 / 卡片 / 看板 / 时间线切换（按钮在 #content 外面，得单独绑）
  var vsw = document.querySelector('.view-switch');
  if (vsw) vsw.addEventListener('click', function (e) {
    var b = e.target.closest('[data-vmode]');
    if (!b) return;
    var want = b.getAttribute('data-vmode');
    if (S.vmode === want) return;
    S.vmode = want;
    S.listLimit = LIST_PAGE;
    Array.prototype.forEach.call(vsw.querySelectorAll('[data-vmode]'), function (x) {
      x.className = x.getAttribute('data-vmode') === want ? 'on' : '';
    });
    refreshAll();
  });
  var ln = document.getElementById('listNav');
  if (ln) ln.addEventListener('click', onSideListClick);
  var anv = document.getElementById('archivedNav');
  if (anv) anv.addEventListener('click', onSideListClick);
  function onSideListClick(e) {
    var mb = e.target.closest('[data-listmore]');
    if (mb) {
      e.stopPropagation(); e.preventDefault();
      var nm0 = mb.getAttribute('data-listmore');
      var items = [
        { label: '重命名清单', icon: 'edit', fn: function () { renameList(nm0); } }
      ];
      if (isArchived(nm0)) items.push({ label: '取消归档', icon: 'refresh', fn: function () { unarchiveList(nm0); } });
      else items.push({ label: '归档清单', icon: 'box', fn: function () { archiveList(nm0); } });
      items.push({ label: '删除清单', icon: 'trash', danger: true, fn: function () { removeList(nm0); } });
      openMiniMenu(mb, items);
      return;
    }
    var it = e.target.closest('[data-list]');
    if (!it) return;
    S.selectedList = it.getAttribute('data-list');
    S.selectedTag = null;
    if (S.view !== 'today' && S.view !== 'next7' && S.view !== 'inbox') S.view = 'today';
    closeDrawer(); refreshAll();
  }
  var tn = document.getElementById('tagNav');
  if (tn) tn.addEventListener('click', function (e) {
    var mb = e.target.closest('[data-tagmore]');
    if (mb) {
      e.stopPropagation(); e.preventDefault();
      var g0 = mb.getAttribute('data-tagmore');
      openMiniMenu(mb, [
        { label: '重命名标签', icon: 'edit', fn: function () { renameTag(g0); } },
        { label: '删除标签', icon: 'trash', danger: true, fn: function () { removeTag(g0); } }
      ]);
      return;
    }
    var it = e.target.closest('[data-tag]');
    if (!it) return;
    S.selectedTag = it.getAttribute('data-tag');
    S.selectedList = null;
    if (S.view !== 'today' && S.view !== 'next7' && S.view !== 'inbox') S.view = 'today';
    closeDrawer(); refreshAll();
  });
  var sw = document.getElementById('viewSwitch');
  if (sw) sw.addEventListener('click', function (e) {
    var b = e.target.closest('[data-vmode]');
    if (!b) return;
    S.vmode = b.getAttribute('data-vmode');
    refreshAll();
  });
  var qa = document.getElementById('btnQuickAdd');
  if (qa) qa.addEventListener('click', function () { closeDrawer(); openQuickAdd(''); });
  var fab = document.getElementById('btnFabAdd');
  if (fab) fab.addEventListener('click', function () { openQuickAdd(''); });
  var sbtn = document.getElementById('btnSort');
  if (sbtn) sbtn.addEventListener('click', function () {
    S.sortMode = (S.sortMode === 'manual') ? 'time' : 'manual';
    try { localStorage.setItem('wb_schedule_sort', S.sortMode); } catch (e) { }
    refreshAll();
    toast(S.sortMode === 'manual' ? '已切换为手动排序 · 按住任务可拖动' : '已恢复按时间排序');
  });
  var bf = document.getElementById('btnFilter');
  if (bf) bf.addEventListener('click', openFilter);
  var bt = document.getElementById('btnTheme');
  if (bt) bt.addEventListener('click', function () { openThemeMenu(bt); });
  var bs = document.getElementById('btnSearch');
  if (bs) bs.addEventListener('click', function () { openSearch(); });
  var bb = document.getElementById('btnBell');
  if (bb) bb.addEventListener('click', openReminderCenter);
  var bm = document.getElementById('btnMenu');
  if (bm) bm.addEventListener('click', openDrawer);
  var dm = document.getElementById('drawerMask');
  if (dm) dm.addEventListener('click', closeDrawer);
  var bk = document.getElementById('btnBackup');
  if (bk) bk.addEventListener('click', function () { openBackup(); closeDrawer(); });
  var tr = document.getElementById('btnTrash');
  if (tr) tr.addEventListener('click', function () { openTrashModal(); closeDrawer(); });
  var st = document.getElementById('btnSettings');
  if (st) st.addEventListener('click', function () { openSettings(); closeDrawer(); });
  var al = document.getElementById('btnAddList');
  if (al) al.addEventListener('click', function () {
    closeDrawer();
    promptModal('新建清单', '给这一类日程起个名字，比如「工作」「健身」「论文」。', '', '清单名称', function (name) {
      var nm = addCustomList(name);
      S.selectedList = nm;
      S.selectedTag = null;
      refreshAll();
      toast('已创建清单「' + nm + '」');
    });
  });
  var at = document.getElementById('btnAddTag');
  if (at) at.addEventListener('click', function () {
    closeDrawer();
    promptModal('新建标签', '标签可以跨清单使用，比如「会议」「阅读」。', '', '标签名（不含 #）', function (name) {
      var nm = addCustomTag(name);
      S.selectedTag = nm;
      S.selectedList = null;
      refreshAll();
      toast('已创建标签「#' + nm + '」');
    });
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { closeModal(); closeDrawer(); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'k') { e.preventDefault(); openQuickAdd(''); }
    if ((e.metaKey || e.ctrlKey) && e.key === 'n') { e.preventDefault(); openQuickAdd(''); }
  });
  window.addEventListener('resize', function () {
    var bm2 = document.getElementById('btnMenu');
    if (bm2) bm2.style.display = window.innerWidth <= 860 ? '' : 'none';
    var wrap2 = document.querySelector('#modalRoot .modal-mask');
    if (wrap2) applyModalMode(wrap2);
  });
  var bm3 = document.getElementById('btnMenu');
  if (bm3) bm3.style.display = window.innerWidth <= 860 ? '' : 'none';
  enableSideDrag(document.getElementById('listNav'), 'wb_schedule_list_order');
  enableSideDrag(document.getElementById('tagNav'), 'wb_schedule_tag_order');
}

/* ---------- 启动 ---------- */
function watchMainWidth() {
  var el = document.querySelector('.main');
  if (!el) return;
  function apply() {
    var w = el.getBoundingClientRect().width;
    el.classList.toggle('condensed', w < 860);
    el.classList.toggle('tight', w < 700);
  }
  apply();
  if (window.ResizeObserver) {
    new ResizeObserver(apply).observe(el);
  } else {
    window.addEventListener('resize', apply);
  }
}
/* ---------- 每日自动快照 ---------- */
var DAILY_KEY = 'wb_schedule_daily';
function readDailySnaps() {
  try { return JSON.parse(localStorage.getItem(DAILY_KEY) || '[]') || []; } catch (e) { return []; }
}
function autoSnapshotDaily() {
  try {
    var day = ymd(today0());
    var arr = readDailySnaps();
    if (arr.some(function (x) { return x.day === day; })) return;
    if (!S.tasks.length && !S.habits.length && !S.countdowns.length) return;
    arr.push({ day: day, at: Date.now(), tasks: S.tasks, habits: S.habits, countdowns: S.countdowns });
    // 只留最近 7 份，避免把 localStorage 撑爆
    if (arr.length > 7) arr = arr.slice(arr.length - 7);
    localStorage.setItem(DAILY_KEY, JSON.stringify(arr));
  } catch (e) { }
}
function dailySnapHtml() {
  var arr = readDailySnaps();
  if (!arr.length) {
    return '<div style="font-size:13px;color:var(--text-3)">还没有快照，明天首次打开时会自动生成一份。</div>';
  }
  return arr.slice().reverse().map(function (x) {
    var n = (x.tasks || []).length, h = (x.habits || []).length, c = (x.countdowns || []).length;
    return '<div style="display:flex;align-items:center;gap:10px;font-size:13px">' +
      '<span style="flex:1;color:var(--text-2)">' + x.day + ' · ' + n + ' 条日程 / ' + h + ' 个习惯 / ' + c + ' 个纪念日</span>' +
      '<button class="btn btn-sm btn-sec" data-snaprestore="' + x.day + '">恢复</button></div>';
  }).join('');
}
function restoreDailySnap(day) {
  var arr = readDailySnaps();
  var hit = arr.filter(function (x) { return x.day === day; })[0];
  if (!hit) { toast('这份快照已经不在了'); return; }
  typedConfirm('恢复 ' + day + ' 的快照',
    '会用 ' + day + ' 当天的数据覆盖现在的 ' + S.tasks.length + ' 条日程、' + S.habits.length + ' 个习惯、' + S.countdowns.length + ' 个纪念日。当前数据会先存一份快照。',
    '恢复', function () {
      takeSnapshot('恢复每日快照前');
      S.tasks = hit.tasks || [];
      S.habits = hit.habits || [];
      S.countdowns = hit.countdowns || [];
      flushCache();
      refreshAll();
      toast('已恢复到 ' + day);
    });
}

/* ---------- 全局快捷键 ---------- */
var VIEW_KEYS = { '1': 'today', '2': 'calendar', '3': 'quadrant', '4': 'habit', '5': 'countdown', '6': 'focus', '7': 'stats' };
var KEY_HELP = [
  ['N', '新建日程'],
  ['/', '搜索'],
  ['T', '回到今天'],
  ['1 – 7', '切换 清单 / 日历 / 四象限 / 习惯 / 纪念日 / 番茄 / 统计'],
  ['Esc', '关闭弹窗或侧栏'],
  ['?', '打开这份快捷键表']
];
function openShortcuts() {
  openModal('<div class="modal sm shortcuts">' +
    '<div class="m-head"><h3>键盘快捷键</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' + KEY_HELP.map(function (r) {
      return '<div class="sc-row"><kbd>' + r[0] + '</kbd><span>' + r[1] + '</span></div>';
    }).join('') +
    '<div class="hint" style="margin-top:6px">在输入框里打字时不会触发这些快捷键。</div>' +
    '</div></div>');
}
function bindShortcuts() {
  document.addEventListener('keydown', function (e) {
    var t = e.target || {};
    var tag = String(t.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;

    // Esc 任何时候都能关掉最上层
    if (e.key === 'Escape') {
      var top = document.querySelectorAll('.modal-mask.in');
      if (top.length) { closeModal(); e.preventDefault(); return; }
      if (document.body.classList.contains('drawer-open')) { closeDrawer(); return; }
    }
    if (typing || e.metaKey || e.ctrlKey || e.altKey) return;

    var hasModal = !!document.querySelector('.modal-mask.in');
    var k = e.key;

    if (k === '?') { e.preventDefault(); openShortcuts(); return; }
    if (hasModal) return;

    if (k === 'n' || k === 'N') { e.preventDefault(); openTaskEditor(null); return; }
    if (k === '/') { e.preventDefault(); openSearch(); return; }
    if (k === 't' || k === 'T') { e.preventDefault(); S.cursor = today0(); goView('today'); return; }
    if (VIEW_KEYS[k]) { e.preventDefault(); goView(VIEW_KEYS[k]); return; }
  });
}

function boot() {
  try { if (localStorage.getItem('wb_schedule_sort') === 'manual') S.sortMode = 'manual'; } catch (e) { }
  try {
    var pw = parseInt(localStorage.getItem('wb_schedule_panel_w') || '', 10);
    setPanelWidth(pw || 440);
  } catch (e) { setPanelWidth(440); }
  bindGlobalEvents();
  bindShortcuts();
  watchMainWidth();
  (function () {
    var th = THEMES.filter(function (x) { return x.k === currentTheme(); })[0] || THEMES[0];
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', th.bg);
  })();
  loadAll();
  var db = getDB();
  if (db && typeof db.onUpdated === 'function') {
    db.onUpdated(function (payload) {
      var ids = (payload && payload.databaseIds) || [];
      var mine = [DB_IDS.tasks, DB_IDS.habits, DB_IDS.countdowns, DB_IDS.pomodoros];
      var hit = ids.some(function (x) { return mine.indexOf(x) > -1; });
      if (!hit) return;
      clearTimeout(window.__updT);
      window.__updT = setTimeout(function () { loadAll(); }, 320);
    });
  }
  setTimeout(function () {
    if (!S.loaded) {
      var c = document.getElementById('content');
      if (c && c.querySelector('.empty')) {
        c.innerHTML = '<div class="empty"><div class="empty-ico">' + svgIcon('alert') + '</div>' +
          '<h4>暂时读不到云端数据</h4><p>可能是网络或登录状态问题。可以先点下面重试，或继续使用本机缓存。</p>' +
          '<button id="retryLoad">重新加载</button></div>';
        var r = document.getElementById('retryLoad');
        if (r) r.addEventListener('click', function () { S.loaded = false; loadAll(); });
      }
    }
  }, 9000);
}
document.addEventListener('DOMContentLoaded', boot);

