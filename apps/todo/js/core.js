/* ==========================================================================
 * core.js — 数据库绑定 / 全局常量 / 全局状态 S / 日期与字符串工具 / 云端读写封装
 * --------------------------------------------------------------------------
 * 必须最先加载：后面每个文件都在用它的常量和工具
 *
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ============ 日程台 · 应用脚本 ============ */
/* ---------- 数据库绑定 ---------- */
var DB_IDS = {
  tasks: 'RBTQ4jwngkyjWiZE7VqCJZ',
  habits: 'xaX0HSTIH0O7cXXvPnbsR2',
  countdowns: 'gVxrS4S2Zb2xddhphNdjT',
  pomodoros: '6ny2WVjivlBujxY3ICpYGT'
};
var PRIOS = ['P0', 'P1', 'P2', 'P3'];
var PRIO_LABEL = { 'P0': '最高', 'P1': '高', 'P2': '中', 'P3': '低', '': '无' };
var EB_OFFSETS = [0, 5, 30, 720, 1440, 2880, 5760, 10080, 21600];
var EB_LABEL = ['准时', '5 分钟', '30 分钟', '12 小时', '1 天', '2 天', '4 天', '7 天', '15 天'];
var LIST_COLORS = ['#177CB0', '#7A4E63', '#5E8C6A', '#C8892B', '#1685A9', '#C3272B', '#B4557A', '#8C8279'];
// 旧版配色 → 传统色，读取时顺手迁移，避免老数据花掉
var LEGACY_COLORS = {
  '#2f6bff': '#177CB0', '#1f55e0': '#0E5F8A', '#8b5cf6': '#7A4E63', '#ec4899': '#B4557A',
  '#17a673': '#5E8C6A', '#0ea5b7': '#1685A9', '#f59f1b': '#C8892B', '#e5484d': '#C3272B',
  '#64748b': '#8C8279', '#cbd3df': '#8C8279', '#d5dbe4': '#8C8279'
};
function themedColor(c) {
  var k = String(c || '').toLowerCase();
  return LEGACY_COLORS[k] || c || '#177CB0';
}
var TAG_COLORS = ['c0', 'c1', 'c2', 'c3', 'c4'];

/* ---------- 全局状态 ---------- */
var APP_VERSION = 'v2.1.4';
var S = {
  view: 'today',
  vmode: 'list',
  kanbanGroup: 'priority',
  calMode: 'month',
  calDays: 3,
  calWeeks: 3,
  calReturn: null,
  cursor: new Date(),
  selectedList: null,
  selectedTag: null,
  focusRange: 'all',
  tasks: [], habits: [], countdowns: [], pomodoros: [],
  /* 重复规则（母版）清单（2026-11-01 加）：{id,title,repeat,date,list}。
     母版不进 tasks（它不是待办，进来就会和当天实例重复计数），
     单独放一份，供详情面板回答「这条是从哪条规则来的」。 */
  repeatTpls: [],
  /* 回收站（2026-11-01 加）：软删的事项精简清单 {id,title,list,date,deletedAt,isTpl}。
     只保留最近 100 条（后端截断）。它只在第一页下发，所以 loadAllRows 里
     只在 guard===0 时赋值 —— 否则翻页会把已经拿到的清空。 */
  trash: [],
  /* 回收站是否已经拉过一次（用来区分「还没同步」和「真的空」） */
  trashReady: false,
  /* 目标层（2026-10-31 加）：null = 还没拉过，[] = 拉过但一个都没有。
     用 null 区分「没加载」和「真的没有」，否则每次进目标页都会重拉一遍。 */
  goals: null, goalsLegacy: [], goalsHint: '',
  /* 正在调整哪个目标下的执行顺序（2026-11-01 加）。空串 = 不在排序模式。
     只存 id 不存数组：顺序本身在每条事项的 goalSort 里，存两份必然不一致。 */
  goalReorder: '',
  /* 已归档的目标默认不铺开（2026-11-01 加）：归档的意义就是「别再占我视线」，
     一进来还是一堆卡片等于没归档。 */
  showArchivedGoals: false,
  loaded: false,
  online: true,
  busy: 0,
  filters: { prio: [], tags: [], status: 'todo', from: '', to: '', kw: '' },
  timer: { mode: 'focus', total: 25 * 60, left: 25 * 60, running: false, taskId: '', taskTitle: '', subIndex: '', subTitle: '', pauseCount: 0, pauseSec: 0, pauseStart: 0, round: 1 },
  tick: null,
  sortMode: 'time',
  subFold: {},
  detailId: '',
  habitMode: 'cards',
  subOnly: {},
  habitCursor: null,
  schemaReady: false
};

/* ---------- 工具 ---------- */
function pad2(n) { return n < 10 ? '0' + n : '' + n; }
function esc(s) {
  if (s === null || s === undefined) return '';
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
function parseYmd(s) {
  if (!s) return null;
  var m = String(s).match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return null;
  return new Date(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
}
function isoToYmd(v) {
  if (!v) return '';
  var s = String(v);
  var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
}
function today0() { var d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d, n) { var x = new Date(d.getTime()); x.setDate(x.getDate() + n); return x; }
function dayDiff(a, b) {
  if (!a || !b) return 0;
  var x = new Date(a.getFullYear(), a.getMonth(), a.getDate()).getTime();
  var y = new Date(b.getFullYear(), b.getMonth(), b.getDate()).getTime();
  return Math.round((y - x) / 86400000);
}
function sameDay(a, b) {
  return !!a && !!b && a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}
function startOfWeek(d) {
  var x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  var w = x.getDay();
  return addDays(x, w === 0 ? -6 : 1 - w);
}
function parseJson(s) {
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { return null; }
}
function parseHM(s) {
  if (!s) return null;
  var m = String(s).match(/^(\d{1,2}):(\d{2})/);
  if (!m) return null;
  return parseInt(m[1], 10) * 60 + parseInt(m[2], 10);
}
function hmStr(min) {
  min = Math.max(0, Math.min(24 * 60, Math.round(min)));
  return pad2(Math.floor(min / 60)) + ':' + pad2(min % 60);
}
function durText(min) {
  min = Math.round(min || 0);
  if (min < 60) return min + ' 分钟';
  var h = Math.floor(min / 60), m = min % 60;
  return m ? h + ' 小时 ' + m + ' 分' : h + ' 小时';
}
function weekdayName(d) { return ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]; }
function dateLabel(d) {
  if (!d) return '';
  var t = today0(), diff = dayDiff(t, d);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === -1) return '昨天';
  if (diff > 1 && diff < 7) return weekdayName(d);
  if (d.getFullYear() !== t.getFullYear()) return d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}
function shortDate(d) {
  if (!d) return '';
  var t = today0(), diff = dayDiff(t, d);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff === -1) return '昨天';
  return (d.getMonth() + 1) + '/' + d.getDate();
}
function tagColor(name) {
  var n = 0, s = String(name);
  for (var i = 0; i < s.length; i++) n = (n * 31 + s.charCodeAt(i)) % 997;
  return TAG_COLORS[n % TAG_COLORS.length];
}
function uid() { return 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
function svgIcon(name, cls) {
  var p = ICONS[name] || '';
  return '<svg viewBox="0 0 24 24" width="1em" height="1em" class="' + (cls || '') + '">' + p + '</svg>';
}
/* 外部链接白名单（2026-11-01 加）。事项的 link 字段会被渲染成 <a href>，
   而它可能来自 AI 写入 —— 不做限制的话 `javascript:` 或 `data:text/html`
   就是一个能执行的入口。这里只放行 http/https，别的当没填。 */
function safeHref(u) {
  var s = String(u || '').trim();
  return /^https?:\/\/[^\s]+$/i.test(s) ? s : '';
}

var ICONS = {
  check: '<path d="M20 6L9 17l-5-5"/>',
  box: '<path d="M3 8h18v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8z"/><path d="M3 8l2-4h14l2 4"/><path d="M10 12h4"/>',
  split: '<circle cx="6" cy="5" r="2"/><circle cx="6" cy="19" r="2"/><circle cx="18" cy="12" r="2"/><path d="M6 7v10"/><path d="M18 10V7.5A2.5 2.5 0 0 0 15.5 5H8"/><path d="M18 14v.5a2.5 2.5 0 0 1-2.5 2.5H8"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  bell: '<path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><path d="M7 7h.01"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/><path d="M10 11v6M14 11v6"/>',
  edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4z"/>',
  close: '<path d="M18 6L6 18M6 6l12 12"/>',
  chevL: '<path d="M15 18l-6-6 6-6"/>',
  chevR: '<path d="M9 18l6-6-6-6"/>',
  chevD: '<path d="M6 9l6 6 6-6"/>',
  play: '<path d="M5 3l14 9-14 9V3z"/>',
  pause: '<path d="M6 4h4v16H6zM14 4h4v16h-4z"/>',
  reset: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/>',
  more: '<circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/><circle cx="5" cy="12" r="1.5"/>',
  drag: '<circle cx="9" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="15" cy="18" r="1"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5"/>',
  fire: '<path d="M12 2s5 5 5 9a5 5 0 0 1-10 0c0-2 1-3 1-3s.5 2 2 2c0-3 2-8 2-8z"/>',
  trend: '<path d="M3 3v18h18"/><path d="M7 15l3.5-4 3 2.5L20 7"/>',
  refresh: '<path d="M23 4v6h-6"/><path d="M1 20v-6h6"/><path d="M3.5 9a9 9 0 0 1 14.9-3.4L23 10M1 14l4.6 4.4A9 9 0 0 0 20.5 15"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M7 10l5 5 5-5M12 15V3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="M17 8l-5-5-5 5M12 3v12"/>',
  bulb: '<path d="M9 18h6M10 22h4"/><path d="M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>',
  inbox: '<path d="M22 12h-6l-2 3h-4l-2-3H2"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/>',
  grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  card: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18"/>',
  kanban: '<rect x="3" y="3" width="5" height="18" rx="1.5"/><rect x="10" y="3" width="5" height="12" rx="1.5"/><rect x="17" y="3" width="4" height="15" rx="1.5"/>',
  timeline: '<path d="M3 12h18"/><rect x="6" y="6" width="6" height="4" rx="1"/><rect x="13" y="15" width="6" height="4" rx="1"/>',
  repeat: '<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  filter: '<path d="M22 3H2l8 9.46V19l4 2v-8.54L22 3z"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/>',
  menu: '<path d="M3 12h18M3 6h18M3 18h18"/>',
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/>',
  rocket: '<path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2a3 3 0 0 0-3-3z"/><path d="M12 15l-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z"/><path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0"/><path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5"/>',
  star: '<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z"/>',
  book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>',
  heart: '<path d="M20.84 4.61a5.5 5.5 0 0 0-7.78 0L12 5.67l-1.06-1.06a5.5 5.5 0 0 0-7.78 7.78l1.06 1.06L12 21.23l7.78-7.78 1.06-1.06a5.5 5.5 0 0 0 0-7.78z"/>',
  coffee: '<path d="M18 8h1a4 4 0 0 1 0 8h-1"/><path d="M2 8h16v9a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4V8z"/><path d="M6 1v3M10 1v3M14 1v3"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  sun: '<circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',

  /* 2026-11-01 加：事项的外部链接（详情面板里那一行用） */
  link: '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>',
};

/* ---------- 数据层 ---------- */
function getDB() {
  return (window.__SMART_PAGE__ && window.__SMART_PAGE__.database) ? window.__SMART_PAGE__.database : null;
}
function setSync(state, text) {
  var pill = document.getElementById('syncPill');
  var t = document.getElementById('syncText');
  if (!pill || !t) return;
  pill.className = 'sync-pill' + (state === 'syncing' ? ' syncing' : state === 'offline' ? ' offline' : '');
  t.textContent = text;
  pill.title = text;
}
function loadAllRows(which, guard, cursor, acc) {
  guard = guard || 0; acc = acc || [];
  var db = getDB();
  if (!db) return Promise.resolve(acc);
  if (guard > 120) return Promise.resolve(acc);
  var q = null;
  if (which === 'tasks') q = db.query({ databaseId: 'RBTQ4jwngkyjWiZE7VqCJZ', pageSize: 200, startCursor: cursor });
  else if (which === 'habits') q = db.query({ databaseId: 'xaX0HSTIH0O7cXXvPnbsR2', pageSize: 200, startCursor: cursor });
  else if (which === 'countdowns') q = db.query({ databaseId: 'gVxrxS4S2Zb2xddhphNdjT', pageSize: 200, startCursor: cursor });
  else q = db.query({ databaseId: '6ny2WVjivlBujxY3ICpYGT', pageSize: 200, startCursor: cursor });
  return q.then(function (r) {
    /* 重复规则只在第一页带（后端 offset>0 时给空数组），所以只认第一页。
       用 guard 判断而不是「长度不为 0」：规则被停光时也要能把旧值清掉，
       否则停了重复、刷新后详情里还写着「由某规则生成」。 */
    if (guard === 0 && r.templates) S.repeatTpls = r.templates;
    /* 回收站同理，只认第一页。单独判空而不是「长度不为 0」：
       清空回收站之后也要能把旧值清掉。 */
    if (guard === 0 && r.trash) { S.trash = r.trash; S.trashReady = true; }
    acc = acc.concat(r.results || []);
    var next = r.nextCursor;
    if (r.hasMore && next && next !== cursor && (r.results || []).length) {
      return loadAllRows(which, guard + 1, next, acc);
    }
    return acc;
  });
}
/* done：可选完成回调（2026-11-01 加，回收站恢复后用）。
   它本来不返回 Promise，所以调用方拿不到「什么时候拉完」。
   加个回调而不是改成返回 Promise：现有十几个调用点全都不接返回值，
   改签名要挨个确认，而这个场景只需要「拉完了告诉我一声」。 */
function loadAll(done) {
  var fin = function () { if (typeof done === 'function') done(); };
  var db = getDB();
  if (!db) {
    S.online = false;
    setSync('offline', '离线模式');
    loadLocalCache();
    S.loaded = true;
    refreshAll();
    ensureHolidayCountdown();
    fin();
    return;
  }
  setSync('syncing', '同步中');
  S.busy++;
  Promise.all([
    loadAllRows('tasks'),
    loadAllRows('habits'),
    loadAllRows('countdowns'),
    loadAllRows('pomodoros')
  ]).then(function (res) {
    S.tasks = (res[0] || []).map(normTask);
    S.habits = (res[1] || []).map(normHabit);
    S.countdowns = (res[2] || []).map(normCountdown);
    S.pomodoros = (res[3] || []).map(normPomo);
    S.online = true;
    S.loaded = true;
    S.busy--;
    setSync('synced', '已同步');
    autoSnapshotDaily();
    if (!S.tasks.length && !S.habits.length && !seededFlag()) seedDemo();
    else { cacheLocal(); refreshAll(); }
    ensureHolidayCountdown();
    fin();
  }).catch(function (err) {
    console.error('[database] 数据加载失败:', err);
    S.online = false;
    S.busy--;
    setSync('offline', '离线模式');
    loadLocalCache();
    S.loaded = true;
    refreshAll();
    fin();
  });
}
