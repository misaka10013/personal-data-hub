/* ==========================================================================
 * compute.js — 计算层：过滤、排序、分组、四象限判定 —— 只算不画
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 计算层 ---------- */
var ARCHIVED_KEY = 'wb_schedule_archived_lists';
function archivedLists() { return readStrArr(ARCHIVED_KEY); }
function isArchived(name) { return archivedLists().indexOf(name) > -1; }
function archiveList(name) {
  var arr = archivedLists();
  if (arr.indexOf(name) === -1) arr.push(name);
  writeStrArr(ARCHIVED_KEY, arr);
  if (S.selectedList === name) S.selectedList = null;
  refreshAll();
  toast('已归档「' + name + '」，在侧栏底部可以找回');
}
function unarchiveList(name) {
  writeStrArr(ARCHIVED_KEY, archivedLists().filter(function (x) { return x !== name; }));
  refreshAll();
  toast('已取消归档「' + name + '」');
}
var CUSTOM_LISTS_KEY = 'wb_schedule_custom_lists';
var CUSTOM_TAGS_KEY = 'wb_schedule_custom_tags';
function readStrArr(key) {
  try {
    var v = JSON.parse(localStorage.getItem(key) || '[]');
    return Object.prototype.toString.call(v) === '[object Array]' ? v : [];
  } catch (e) { return []; }
}
function writeStrArr(key, arr) {
  try { localStorage.setItem(key, JSON.stringify(arr)); } catch (e) { }
}
function customLists() { return readStrArr(CUSTOM_LISTS_KEY); }
function customTags() { return readStrArr(CUSTOM_TAGS_KEY); }
function addCustomList(name) {
  name = String(name || '').trim();
  if (!name) return '';
  var arr = customLists();
  if (arr.indexOf(name) === -1) { arr.push(name); writeStrArr(CUSTOM_LISTS_KEY, arr); }
  return name;
}
function addCustomTag(name) {
  name = String(name || '').trim().replace(/^#/, '');
  if (!name) return '';
  var arr = customTags();
  if (arr.indexOf(name) === -1) { arr.push(name); writeStrArr(CUSTOM_TAGS_KEY, arr); }
  return name;
}
function readOrder(key) {
  try {
    var v = JSON.parse(localStorage.getItem(key) || '[]');
    return Object.prototype.toString.call(v) === '[object Array]' ? v : [];
  } catch (e) { return []; }
}
function orderNames(names, key) {
  var order = readOrder(key);
  if (!order.length) return names;
  var idx = {};
  order.forEach(function (n, i) { idx[n] = i; });
  var base = {};
  names.forEach(function (n, i) { base[n] = i; });
  return names.slice().sort(function (a, b) {
    var ia = idx[a], ib = idx[b];
    if (ia === undefined && ib === undefined) return base[a] - base[b];
    if (ia === undefined) return 1;
    if (ib === undefined) return -1;
    return ia - ib;
  });
}
function allTags() {
  var map = {};
  S.tasks.forEach(function (t) { t.tags.forEach(function (g) { map[g] = (map[g] || 0) + 1; }); });
  customTags().forEach(function (n) { if (!map[n]) map[n] = 0; });
  var names = Object.keys(map).sort(function (a, b) { return map[b] - map[a]; });
  return orderNames(names, 'wb_schedule_tag_order');
}
function allLists() {
  var map = {};
  S.tasks.forEach(function (t) { var k = t.list || '收集箱'; map[k] = (map[k] || 0) + 1; });
  customLists().forEach(function (n) { if (!map[n]) map[n] = 0; });
  if (!map['收集箱']) map['收集箱'] = 0;
  var names = Object.keys(map).sort(function (a, b) {
    if (a === '收集箱') return -1;
    if (b === '收集箱') return 1;
    return map[b] - map[a];
  });
  return orderNames(names, 'wb_schedule_list_order');
}
function taskTimeVal(t) {
  var m = parseHM(t.time);
  return m === null ? 24 * 60 + 1 : m;
}
function sortTasks(arr) {
  var manual = S.sortMode === 'manual';
  return arr.slice().sort(function (a, b) {
    if (a.done !== b.done) return a.done ? 1 : -1;
    if (a.done && b.done) return (b.doneAt || '').localeCompare(a.doneAt || '');
    var da = a.date || '9999-99-99', db2 = b.date || '9999-99-99';
    if (da !== db2) return da < db2 ? -1 : 1;
    var sa = Number(a.sort) || 0, sb = Number(b.sort) || 0;
    var ta = taskTimeVal(a), tb = taskTimeVal(b);
    if (manual) {
      if (sa !== sb) return sa - sb;
      if (ta !== tb) return ta - tb;
    } else {
      if (ta !== tb) return ta - tb;
      if (sa !== sb) return sa - sb;
    }
    var pa = PRIOS.indexOf(a.prio), pb = PRIOS.indexOf(b.prio);
    if (pa < 0) pa = 99; if (pb < 0) pb = 99;
    return pa - pb;
  });
}
function inScope(t) {
  var t0 = today0();
  if (S.selectedList) return (t.list || '收集箱') === S.selectedList;
  if (S.selectedTag) return t.tags.indexOf(S.selectedTag) > -1;
  if (S.view === 'today') return t.date === ymd(t0) || (t.date && t.date < ymd(t0));
  if (S.view === 'next7') {
    if (!t.date) return false;
    var d = parseYmd(t.date);
    var diff = dayDiff(t0, d);
    return diff >= 0 && diff < 7;
  }
  if (S.view === 'inbox') return !t.date || (t.list || '收集箱') === '收集箱';
  return true;
}
function applyFilters(arr) {
  var f = S.filters;
  var today = ymd(today0());
  return arr.filter(function (t) {
    if (f.status === 'todo') {
      if (t.done && t.doneAt !== today) return false;
    } else if (f.status === 'done') {
      if (!t.done) return false;
    }
    if (f.prio.length && f.prio.indexOf(t.prio || 'none') === -1) return false;
    if (f.tags.length && !f.tags.some(function (g) { return t.tags.indexOf(g) > -1; })) return false;
    if (f.from && (!t.date || t.date < f.from)) return false;
    if (f.to && (!t.date || t.date > f.to)) return false;
    if (f.kw) {
      var kw = f.kw.toLowerCase();
      var subTxt = (t.subs || []).map(function (x) { return x.title; }).join(' ');
      var hay = (t.title + ' ' + t.note + ' ' + t.tags.join(' ') + ' ' + t.list + ' ' + subTxt).toLowerCase();
      if (hay.indexOf(kw) === -1) return false;
    }
    return true;
  });
}
function visibleTasks() {
  return sortTasks(applyFilters(S.tasks.filter(inScope)));
}
/* 这条任务在当前视图 + 当前筛选下，用户真的看得见吗？
   存完用它决定是「已保存」还是「存好了，但它在别处」。 */
function taskVisibleNow(t) {
  if (!t) return true;
  try {
    if (!inScope(t)) return false;
    return applyFilters([t]).length > 0;
  } catch (e) { return true; }
}
function openInbox() {
  goView('inbox');
  toast('没排时间的都在这儿，给它排上日期就会回到「今天」');
}
/* 写库成功、但当前这页看不到 —— 只回一句「已保存」等于让人以为丢了 */
function notifyOffscreen(t) {
  var name = (t && t.list) || '收集箱';
  toastAct('已存进「' + name + '」的未排期 —— 这页看不到它', '去看看', openInbox, 8000);
}
/* 新建落库：先本地插进去（马上能看到），再异步同步云端。
   确认框可能还叠在表单上，两层一起收掉。 */
function commitNewTask(nt) {
  closeModal();
  var mroot = document.getElementById('modalRoot');
  if (mroot) mroot.innerHTML = '';
  nt.id = uid();
  S.tasks.push(nt);
  cacheLocal();
  refreshAll();
  apiAddTask(nt).then(function () {
    cacheLocal(); refreshAll();
    if (taskVisibleNow(nt)) toast('任务已添加');
    else notifyOffscreen(nt);
  });
}
function activeFilterCount() {
  var f = S.filters, n = 0;
  if (f.prio.length) n++;
  if (f.tags.length) n++;
  if (f.status !== 'todo') n++;
  if (f.from) n++;
  if (f.to) n++;
  if (f.kw) n++;
  return n;
}
function countBy(fn) { return S.tasks.filter(fn).length; }
function nextReminder(t) {
  if (!t.remindCfg || !t.remindCfg.anchor || t.done) return null;
  var anchor = parseAnchor(t.remindCfg.anchor);
  if (!anchor) return null;
  var offs = t.remindCfg.offsets || EB_OFFSETS;
  var read = t.remindCfg.read || [];
  var now = Date.now();
  var best = null, bestIdx = -1;
  for (var i = 0; i < offs.length; i++) {
    if (read.indexOf(i) > -1) continue;
    var at = anchor.getTime() + offs[i] * 60000;
    if (at <= now) { if (best === null || at > best) { best = at; bestIdx = i; } }
  }
  if (best !== null) return { at: best, idx: bestIdx, overdue: true, offset: offs[bestIdx] };
  for (var j = 0; j < offs.length; j++) {
    if (read.indexOf(j) > -1) continue;
    var at2 = anchor.getTime() + offs[j] * 60000;
    if (at2 > now) return { at: at2, idx: j, overdue: false, offset: offs[j] };
  }
  return null;
}
function parseAnchor(s) {
  if (!s) return null;
  var m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return null;
  return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10),
    m[4] ? parseInt(m[4], 10) : 9, m[5] ? parseInt(m[5], 10) : 0);
}
// 改日期 / 时间之后，把提醒的基准时间一起挪过去。
// 只改 t.date 不动 remindCfg.anchor 的话：提醒还在旧的那天响，
// 而且一直算「逾期」，日程会被顶在「今天要处理」里下不来。
function syncRemindAnchor(t, oldDate, oldTime) {
  if (!t || !t.remindCfg) return false;
  var cfg = t.remindCfg;
  // 变成「未安排」就没有基准了，先把提醒挂起（配置留着，排上日期再自动接回来）
  if (!t.date) {
    if (!cfg.anchor) return false;
    t.remindCfg = { anchor: '', offsets: (cfg.offsets || EB_OFFSETS).slice(), read: [] };
    return true;
  }
  var a = parseAnchor(cfg.anchor);
  var hhmm;
  if (!a) {
    // 之前被「未安排」挂起过，现在又排上日子了，按新的日期和时间接回来
    if (!cfg.offsets || !cfg.offsets.length) return false;
    hhmm = t.time || '09:00';
  } else {
    var ah = pad2(a.getHours()) + ':' + pad2(a.getMinutes());
    // 锚点时间还是默认值（等于原来的开始时间）就继续跟着新的时间走；
    // 用户手动改过「基准时间」的，只换日期，不动几点
    hhmm = (ah === (oldTime || '09:00')) ? (t.time || '09:00') : ah;
  }
  var next = t.date + ' ' + hhmm;
  var cur = String(cfg.anchor || '').replace('T', ' ').slice(0, 16);
  if (cur === next) return false;
  // 日子变了，原来的「已提醒」标记作废，否则新日期上的提醒会被当成已读吞掉
  t.remindCfg = { anchor: next, offsets: (cfg.offsets || EB_OFFSETS).slice(), read: [] };
  return true;
}
function pendingReminders() {
  var out = [];
  S.tasks.forEach(function (t) {
    var r = nextReminder(t);
    if (r && r.overdue) out.push({ task: t, r: r });
  });
  return out.sort(function (a, b) { return a.r.at - b.r.at; });
}
function calcStreak(h) {
  var set = {};
  (h.log || []).forEach(function (d) { set[d] = 1; });
  var cur = today0(), n = 0;
  if (!set[ymd(cur)]) cur = addDays(cur, -1);
  while (set[ymd(cur)]) { n++; cur = addDays(cur, -1); }
  return n;
}

