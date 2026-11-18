/* ==========================================================================
 * item-model.js — 事项数据模型：子项拆分打包 / 跨天跨度排期 / 写失败文案翻译 / 备注改动记录
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 拆分 / 子项 ---------- */
function unpackSubs(raw) {
  var arr = parseJson(raw);
  if (!arr || Object.prototype.toString.call(arr) !== '[object Array]') return [];
  return arr.map(function (x, i) {
    return {
      id: 's' + i,
      title: String(x.t || x.title || ''),
      min: Number(x.m || x.min) || 0,
      // 有 days 的子项会按顺序排进日期，0 表示只当时长拆分，不占日子
      days: Math.max(0, Number(x.dy || x.days) || 0),
      done: !!(x.d || x.done)
    };
  }).filter(function (x) { return !!x.title; });
}
function packSubs(subs) {
  if (!subs || !subs.length) return '';
  return JSON.stringify(subs.map(function (x) {
    return {
      t: String(x.title || '').trim(), m: Number(x.min) || 0,
      dy: Math.max(0, Number(x.days) || 0), d: !!x.done
    };
  }).filter(function (x) { return !!x.t; }));
}
function subStats(t) {
  var subs = (t && t.subs) || [];
  var n = subs.length, done = 0, min = 0;
  subs.forEach(function (x) { if (x.done) done++; min += Number(x.min) || 0; });
  return { n: n, done: done, min: min, pct: n ? Math.round(done / n * 100) : 0, all: n > 0 && done === n };
}
/* ---------- 跨天 / 阶段排期 ----------
   一个任务从 date 开始，占 span 天。子项可以各自标注占几天，
   从开始日依次往后排。这样「7 天的项目拆成 2/3/1/1 天」就能直接表达。 */
function taskSpan(t) {
  return Math.max(1, Number(t && t.span) || 1);
}
function mdShort(d) {
  return d ? (d.getMonth() + 1) + '/' + d.getDate() : '';
}
// 阶段日期文案：一天就写 10/26，多天写 10/26–10/28
function segDateText(seg) {
  if (!seg || !seg.start) return '';
  var a = mdShort(seg.start), b = mdShort(seg.end);
  return a === b ? a : a + '–' + b;
}
function subPlan(t) {
  var start = t && t.date ? parseYmd(t.date) : null;
  var out = [];
  if (!start) return out;
  var cur = new Date(start);
  (t.subs || []).forEach(function (x, i) {
    var days = Math.max(0, Number(x.days) || 0);
    var seg = { i: i, title: x.title, days: days, done: !!x.done, start: null, end: null, dayFrom: 0 };
    if (days > 0) {
      seg.dayFrom = dayDiff(start, cur);
      seg.start = new Date(cur);
      seg.end = addDays(cur, days - 1);
      cur = addDays(cur, days);
    }
    out.push(seg);
  });
  return out;
}
// 子项天数合计，用来反推整条日程该占多少天
function planDays(t) {
  return (t.subs || []).reduce(function (a, x) { return a + Math.max(0, Number(x.days) || 0); }, 0);
}
// 把子项排期的最后一天跟 date + span 对齐，供「总跨度」显示
function plannedEnd(t) {
  var start = t && t.date ? parseYmd(t.date) : null;
  if (!start) return null;
  return addDays(start, taskSpan(t) - 1);
}
function quadKey(t) {
  if (t.important && t.urgent) return 'q1';
  if (t.important) return 'q2';
  if (t.urgent) return 'q3';
  return 'q4';
}
var QUAD_LABEL = { q1: '重要且紧急', q2: '重要不紧急', q3: '紧急不重要', q4: '不重要不紧急' };
function quadGlyph(q) {
  // 2x2 小格子，选中那格实心、其余淡淡铺底，13px 下也能一眼看出在哪一象限
  var cell = [['0.6', '0.6'], ['5.4', '0.6'], ['0.6', '5.4'], ['5.4', '5.4']];
  var on = q === 'q1' ? 0 : q === 'q2' ? 1 : q === 'q3' ? 2 : 3;
  var r = '';
  for (var i = 0; i < 4; i++) {
    r += '<rect x="' + cell[i][0] + '" y="' + cell[i][1] + '" width="4" height="4" rx="1.2" ' +
      (i === on ? 'fill="currentColor" opacity=".95"' : 'fill="currentColor" opacity=".16"') + '/>';
  }
  return '<svg viewBox="0 0 10 10" width="13" height="13" aria-hidden="true">' + r + '</svg>';
}
// 日历/列表里统一用这一个取 class，无优先级按 P3，配色才不会各处不一
function prioCls(t) {
  var p = t && t.prio ? String(t.prio).toLowerCase() : '';
  return /^p[0-3]$/.test(p) ? p : 'p3';
}
function flagHtml(t) {
  var p = t.prio ? '<span class="flag-p ' + String(t.prio).toLowerCase() + '">' + String(t.prio).toUpperCase() + '</span>' : '';
  var q = quadKey(t);
  var g = '<span class="flag-q ' + q + '" title="' + QUAD_LABEL[q] + '">' + quadGlyph(q) + '</span>';
  return '<span class="flags">' + p + g + '</span>';
}
function timeRangeText(t) {
  if (!t || !t.time) return '';
  var st = parseHM(t.time);
  if (st === null) return t.time;
  if (!t.estimate) return t.time;
  return t.time + '–' + hmStr(st + t.estimate);
}
function subInlineHtml(t) {
  var st = subStats(t);
  if (!st.n) return '';
  return '<div class="sub-inline"><span class="sub-bar' + (st.all ? ' full' : '') + '">' +
    '<i style="width:' + st.pct + '%"></i></span>' +
    '<span class="sub-txt">' + st.done + '/' + st.n + '</span></div>';
}
function subRowsHtml(t, limit) {
  var subs = (t && t.subs) || [];
  if (!subs.length) return '';
  var st = subStats(t);
  var plan = subPlan(t);
  var only = !!S.subOnly[t.id];
  var html = '';
  var shown = 0;
  // 先算一遍会显示哪些，才能知道哪条是「最后一条」（用 └ 收尾）
  var vis = [];
  for (var k = 0; k < subs.length; k++) { if (!(only && subs[k].done)) vis.push(k); }
  var lastVis = vis.length ? vis[vis.length - 1] : -1;
  for (var i = 0; i < subs.length; i++) {
    var x = subs[i];
    if (only && x.done) continue;
    shown++;
    var seg = plan[i] || {};
    html += '<div class="sub-row' + (x.done ? ' done' : '') + '" data-subrow="' + i + '" ' +
      'data-subrow-parent="' + esc(t.id) + '" title="点一下勾选 / 取消">' +
      '<span class="sub-branch">' + (i === lastVis ? '└' : '├') + '</span>' +
      '<span class="sub-box">' + svgIcon('check') + '</span>' +
      '<span class="sub-t">' + esc(x.title) + '</span>' +
      (seg.start ? '<span class="sub-day">' + segDateText(seg) + '</span>' : '') +
      (x.min ? '<span class="sub-min">' + durText(x.min) + '</span>' : '') +
      '</div>';
  }
  if (!shown) html = '<div class="sub-row-more">全部子项都完成了</div>';
  var tools = '';
  if (subs.length > 6) {
    tools = '<div class="sub-tools">' +
      '<button class="sub-only' + (only ? ' on' : '') + '" data-subonly="' + esc(t.id) + '">' +
      (only ? '显示全部' : '只看未完成') + '</button>' +
      '<span>' + st.done + ' / ' + st.n + ' 已完成</span></div>';
  }
  return '<div class="sub-rows' + (subs.length > 10 ? ' dense' : '') + '">' + tools + html + '</div>';
}
function subCountHtml(t) {
  var st = subStats(t);
  if (!st.n) return '';
  return '<span class="sub-count' + (st.all ? ' full' : '') + '">' + st.done + '/' + st.n + '</span>';
}
function subSectionHtml(t) {
  var st = subStats(t);
  if (!st.n) {
    return '<div class="dt-sec"><label>' + svgIcon('split') + ' 拆分<span>把一条日程拆成几段分别勾选</span></label>' +
      '<div class="sub-empty">还没有拆分子项。点「修改」可以拆成比如「语文 / 数学 / 英语」，或「热身 / 力量 / 有氧」。</div></div>';
  }
  var plan = subPlan(t);
  var items = t.subs.map(function (x, i) {
    var seg = plan[i] || {};
    // 子项前面挂一个分支符：中间 ├、最后一条 └，一眼看出从属于上面这条日程
    return '<button class="sub-item' + (x.done ? ' done' : '') + '" data-subtoggle="' + i + '">' +
      '<span class="sub-branch">' + (i === t.subs.length - 1 ? '└' : '├') + '</span>' +
      '<span class="sub-box">' + svgIcon('check') + '</span>' +
      '<span class="sub-t">' + esc(x.title) + '</span>' +
      (seg.start ? '<span class="sub-day">' + segDateText(seg) + '</span>' : '') +
      (x.min ? '<span class="sub-min">' + durText(x.min) + '</span>' : '') +
      '</button>';
  }).join('');
  return '<div class="dt-sec" id="dtSubsSec"><label>' + svgIcon('split') + ' 拆分' +
    '<span>' + st.n + ' 个子项' + (st.min ? ' · 合计 ' + durText(st.min) : '') + '</span></label>' +
    '<div class="sub-prog"><span class="sub-bar' + (st.all ? ' full' : '') + '"><i id="dtSubBar" style="width:' + st.pct + '%"></i></span>' +
    '<span class="sub-prog-num" id="dtSubNum">' + st.done + ' / ' + st.n + ' <em>' + st.pct + '%</em></span></div>' +
    '<div class="sub-list" id="dtSubList">' + items + '</div></div>';
}
// 子项勾选后同步父任务的完成状态：全部完成即视为完成，取消一个则退回未完成
function syncDoneFromSubs(t) {
  var st = subStats(t);
  if (!st.n) return false;
  if (st.all && !t.done) { t.done = true; t.doneAt = ymd(today0()); return true; }
  if (!st.all && t.done) { t.done = false; t.doneAt = ''; return true; }
  return false;
}
var REPEAT_OPTS = ['不重复', '每天', '每周', '每月', '每年', '工作日'];
/* 后端存的是英文频率（daily/workday…），列表下发时已转成中文，
   但「重复规则清单」（S.repeatTpls）是原始记录，得自己转一次。
   这张表必须和 bridge.js 的 REPEAT_TO_CN 一致，否则详情里会显示 nil。 */
var REPEAT_EN_CN = { daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年', workday: '工作日' };
/* 按母版 id 找重复规则。找不到返回 null —— 可能是规则已经被停掉/删掉了，
   这时界面要说「规则已不存在」，不能装作是普通任务。 */
function repeatTplOf(tplId) {
  if (!tplId) return null;
  var arr = S.repeatTpls || [];
  for (var i = 0; i < arr.length; i++) if (arr[i].id === tplId) return arr[i];
  return null;
}
function repeatLabel(t) { return t.repeat && t.repeat !== '不重复' ? t.repeat : ''; }
/* 列表行上的重复徽标（2026-11-01 加）：母版显示自己的频率；
   「某条规则今天生成的那份」显示它来自哪条规则的频率。
   ★ 不这么写的话，一条每天自动生成的事项在列表上长得和一次性任务
     一模一样（实例的 repeat 恒为「不重复」）—— 用户就是这么被误导的，
     他以为「又不是每日重复事项，那我删了就该没了吧」。 */
function repeatTagOf(t) {
  var rl = repeatLabel(t);
  if (rl) return rl;
  if (!t.fromRepeat) return '';
  var tp = repeatTplOf(t.fromRepeat);
  return tp ? (REPEAT_EN_CN[tp.repeat] || '重复') : '';
}
function nextRepeatDate(dateStr, rule) {
  var d = parseYmd(dateStr);
  if (!d) return '';
  if (rule === '每天') return ymd(addDays(d, 1));
  if (rule === '每周') return ymd(addDays(d, 7));
  if (rule === '每月') {
    var mm = d.getMonth(), yy = d.getFullYear();
    var nm = mm + 1, ny = yy;
    if (nm > 11) { nm = 0; ny++; }
    var lastDay = new Date(ny, nm + 1, 0).getDate();
    return ymd(new Date(ny, nm, Math.min(d.getDate(), lastDay)));
  }
  if (rule === '每年') {
    var ty = d.getFullYear() + 1;
    var m0 = d.getMonth();
    var lastD = new Date(ty, m0 + 1, 0).getDate();
    return ymd(new Date(ty, m0, Math.min(d.getDate(), lastD)));
  }
  if (rule === '工作日') {
    var nd = addDays(d, 1);
    while (nd.getDay() === 0 || nd.getDay() === 6) nd = addDays(nd, 1);
    return ymd(nd);
  }
  return '';
}
function cloneNextRepeat(t) {
  var nd = nextRepeatDate(t.date, t.repeat);
  if (!nd) return null;
  var nt = {
    id: '', title: t.title, note: t.note, list: t.list, tags: (t.tags || []).slice(),
    prio: t.prio, important: t.important, urgent: t.urgent, done: false,
    remindMode: t.remindMode, remindCfg: null, date: nd, time: t.time,
    estimate: t.estimate, subs: (t.subs || []).map(function (x) {
      return { id: '', title: x.title, min: x.min, done: false };
    }),
    repeat: t.repeat, doneAt: '', sort: t.sort, createdAt: ymd(today0())
  };
  if (t.remindCfg && t.remindCfg.offsets) {
    nt.remindCfg = {
      anchor: nd + ' ' + (t.time || '09:00'),
      offsets: t.remindCfg.offsets.slice(), read: []
    };
  }
  return nt;
}
function spawnNextRepeat(t) {
  if (!t || !t.repeat || t.repeat === '不重复' || !t.date) return null;
  var nt = cloneNextRepeat(t);
  if (!nt) return null;
  // 防止重复勾选造成同一日期出现多条
  var dup = S.tasks.some(function (x) {
    return x.id !== t.id && x.title === nt.title && x.date === nt.date && !x.done;
  });
  if (dup) return null;
  S.tasks.push(nt);
  apiAddTask(nt);
  cacheLocal();
  toast('已生成下一次：' + dateLabel(parseYmd(nt.date)));
  return nt;
}
function toggleSub(t, idx, quiet) {
  if (!t || !t.subs || !t.subs[idx]) return;
  t.subs[idx].done = !t.subs[idx].done;
  var flipped = syncDoneFromSubs(t);
  cacheLocal();
  var fields = ['拆分'];
  if (flipped) { fields.push('已完成'); fields.push('完成时间'); }
  apiUpdateTask(t, fields);
  if (flipped && t.done && t.repeat && t.repeat !== '不重复') spawnNextRepeat(t);
  if (!quiet || flipped) refreshAll();
  return flipped;
}

function normTask(r) {
  var cfg = parseJson(r['提醒设置']) || {};
  return {
    id: r._id || r.record_id || r.id,
    title: r['标题'] || '未命名任务',
    note: r['备注'] || '',
    list: r['清单'] || '收集箱',
    tags: String(r['标签'] || '').split(',').filter(function (x) { return !!x; }),
    prio: String(r['优先级'] || '').toUpperCase().slice(0, 2),
    important: !!r['重要'],
    urgent: !!r['紧急'],
    done: !!r['已完成'],
    remindMode: r['提醒模式'] || '不提醒',
    remindCfg: cfg,
    date: isoToYmd(r['日期']),
    time: r['时间'] || '',
    estimate: Number(r['预计时长']) || 0,
    doneAt: isoToYmd(r['完成时间']),
    sort: Number(r['排序']) || 0,
    subs: unpackSubs(r['拆分']),
    repeat: r['重复'] || '',
    /* 重复来源（2026-11-01 加）：非空 = 这条是「某条重复规则」今天自动生成的那份。
       实例自己的 repeat 恒为「不重复」（后端防套娃），所以认重复必须看这个字段。 */
    fromRepeat: r['重复来源'] || '',
    span: Math.max(1, Number(r['持续']) || 1),
    goalId: r['目标id'] || '',      /* 所属目标（2026-10-31 加），空串 = 没挂 */
    goalSort: Number(r['目标顺序']) || 0,   /* 目标内顺序（2026-11-01 加），0 = 没排过 */
    link: r['链接'] || '',          /* 外部链接（2026-11-01 加），渲染前过 safeHref */
    createdAt: isoToYmd(r['创建时间']),
    _new: false
  };
}
function normHabit(r) {
  var log = parseJson(r['打卡记录']);
  if (!log || !log.length) log = [];
  return {
    id: r._id || r.record_id || r.id, name: r['名称'] || '习惯', icon: r['图标'] || 'target',
    color: themedColor(r['颜色'] || '#177CB0'), target: Number(r['每周目标']) || 7,
    streak: Number(r['连续天数']) || 0, total: Number(r['总打卡']) || 0,
    log: log, createdAt: isoToYmd(r['创建时间'])
  };
}
function normCountdown(r) {
  return {
    id: r._id || r.record_id || r.id, name: r['名称'] || '纪念日', type: r['类型'] || '倒数日',
    date: isoToYmd(r['日期']), note: r['备注'] || '', color: themedColor(r['颜色'] || '#177CB0'),
    group: r['分组'] || '', sys: r['系统'] || '',
    createdAt: isoToYmd(r['创建时间'])
  };
}
function normPomo(r) {
  return {
    id: r._id || r.record_id || r.id, task: r['任务'] || '', type: r['类型'] || '专注',
    duration: Number(r['时长']) || 0, start: isoToYmd(r['开始时间']), date: isoToYmd(r['日期']),
    sub: r['子项'] || '', pauseCount: Number(r['暂停次数']) || 0, pauseSec: Number(r['暂停时长']) || 0
  };
}
function taskToProps(t, partial) {
  var p = {};
  function put(k, v) { if (!partial || partial.indexOf(k) > -1) p[k] = v; }
  put('标题', { text: t.title || '' });
  put('备注', { text: t.note || '' });
  put('清单', { text: t.list || '收集箱' });
  put('标签', { text: (t.tags || []).join(',') });
  put('优先级', { select: String(t.prio || '').toUpperCase() });
  put('重要', { checkbox: !!t.important });
  put('紧急', { checkbox: !!t.urgent });
  put('已完成', { checkbox: !!t.done });
  put('提醒模式', { select: t.remindMode || '不提醒' });
  put('提醒设置', { text: t.remindCfg ? JSON.stringify(t.remindCfg) : '' });
  put('日期', { date: t.date || '' });
  put('时间', { text: t.time || '' });
  put('预计时长', { number: Number(t.estimate) || 0 });
  put('完成时间', { date: t.doneAt || '' });
  put('拆分', { text: packSubs(t.subs) });
  put('重复', { text: t.repeat || '' });
  put('持续', { number: Math.max(1, Number(t.span) || 1) });
  put('排序', { number: Number(t.sort) || 0 });
  /* 外部链接（2026-11-01 加）：不加这一行，网页上填的链接存不进库，
     AI 读到的永远是空 —— 又是「看起来有这个字段、实际两条路不一样」 */
  put('链接', { text: t.link || '' });
  /* 目标id 用 text 而不是 select：select 的取值集合要预先枚举，
     而目标是用户随时能新建的，写死会变成「新建的目标存不进去」。 */
  put('目标id', { text: t.goalId || '' });
  put('创建时间', { date: t.createdAt || ymd(today0()) });
  return p;
}
/* ---------- 写失败：把服务端原话翻译成一句能读的提示 ----------
   以前所有写操作失败都只说「请检查网络」，真正原因（例如
   "Cannot create field 'anchor' in element {remind: null}"）被吞掉，
   排查时只能靠抓包。这里保留原因主干，只清掉对用户无意义的噪音。
   完整原文仍会 console.error，并留在 window.__lastSyncError 里方便复制。 */
function errBrief(e) {
  if (!e) return '未知错误';
  /* auth.js 的网络层错误：code=network，message 已是「请求超时」或「网络不可达（…）」 */
  if (e.code === 'network') return String(e.message || '网络不通');
  var raw = (e.server && e.server.msg) ? String(e.server.msg) : String(e.message || '');
  if (!raw) return '未知错误';
  raw = raw
    .replace(/[，,；;]?\s*更多错误信息[：:]?[\s\S]*$/, '')  /* CloudBase 尾部的文档链接 */
    .replace(/https?:\/\/\S+/g, '');
  /* 数据库层把真正原因埋进两层壳里：
       multiple write errors: [{write errors: [{Cannot create field 'anchor' in element {remind: null}}]}, {<nil>}]
     不剥壳的话提示只剩一句「multiple write errors」，等于没说。
     用逐段删除而不是整体正则匹配：原因里本身带花括号（{remind: null}），
     一次性匹配会把结尾的 } 一起吃掉。 */
  raw = raw
    .replace(/\[\{\s*write errors:\s*\[\{/gi, '')
    .replace(/\}\]\}/g, '')
    .replace(/,\s*\{<nil>\}\s*\]?/g, '')
    .replace(/multiple write errors:\s*/gi, '')
    .replace(/\[FailedOperation\]\s*/gi, '');
  raw = raw.replace(/\s+/g, ' ').trim();
  /* 服务端自己带的「更新失败：」前缀会和 toast 的标题重复，剥掉 */
  if (/^[^：:]{2,10}[：:]\s*\S/.test(raw)) raw = raw.replace(/^[^：:]{2,10}[：:]\s*/, '');
  raw = raw.replace(/^[\s:：,，;；]+/, '').replace(/[\s,，;；]+$/, '').trim();
  return raw ? (raw.length > 90 ? raw.slice(0, 90) + '…' : raw) : '未知错误';
}
function toastErr(title, e) {
  var brief = errBrief(e);
  try {
    window.__lastSyncError = {
      at: new Date().toISOString(),
      what: title,
      msg: (e && e.server && e.server.msg) || (e && e.message) || '',
      err: e
    };
  } catch (_) { }
  var text = title + '：' + brief;
  /* 按字数给停留时间：短句维持默认手感，长句最多 5 秒（再长就碍事了） */
  toast(text, Math.min(5000, Math.max(2600, text.length * 75)));
}
function apiAddTask(t) {
  var db = getDB(); if (!db) return Promise.resolve();
  setSync('syncing', '同步中');
  return db.addRecord({ databaseId: 'RBTQ4jwngkyjWiZE7VqCJZ', properties: taskToProps(t) }).then(function (r) {
    if (r && r.id) t.id = r.id;
    setSync('synced', '已同步');
  }).catch(function (e) { console.error('[database] 新增任务失败:', e); setSync('offline', '同步失败'); toastErr('新增未同步', e); });
}
function apiUpdateTask(t, partial) {
  var db = getDB(); if (!db || !t.id) return Promise.resolve();
  setSync('syncing', '同步中');
  return db.updateRecord({ databaseId: 'RBTQ4jwngkyjWiZE7VqCJZ', recordId: t.id, properties: taskToProps(t, partial) }).then(function () {
    setSync('synced', '已同步');
  }).catch(function (e) { console.error('[database] 更新任务失败:', e); setSync('offline', '同步失败'); toastErr('修改未同步', e); });
}
function apiDeleteTask(id) {
  var db = getDB(); if (!db || !id) return Promise.resolve();
  return db.deleteRecord({ databaseId: 'RBTQ4jwngkyjWiZE7VqCJZ', recordId: id }).catch(function (e) { console.error('[database] 删除失败:', e); toastErr('删除未同步', e); });
}
/* ---------- 备注改动记录（2026-10-31） ----------
   后端每次改备注都会留一条（谁 / 何时 / 改前改后变了哪一块），这里是它的展示层。
   交互是「点一下就地展开」，理由写在 CSS 那段注释里（弹层会顶掉编辑中的内容）。 */
function hisTime(v) {
  var d = new Date(String(v || ''));
  if (isNaN(d.getTime())) return String(v || '');
  var sameYear = d.getFullYear() === today0().getFullYear();
  return (sameYear ? '' : d.getFullYear() + '-') +
    pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}
function hisWho(x) {
  if (x && x.by === 'ai') {
    /* clientId 是 AI 自己报的会话标识，有就显示前 12 位 ——
       「哪一次 AI 会话改的」比笼统一个「AI」有用得多。 */
    var cid = String((x && x.byClient) || '');
    return '<span class="nh-who ai" title="' + esc(cid ? 'AI 会话：' + cid : 'AI 写入') + '">AI' +
      (cid ? '·' + esc(cid.slice(0, 12)) : '') + '</span>';
  }
  return '<span class="nh-who" title="网页端修改">网页</span>';
}
function hisDiff(mark, cls, text, fullLen) {
  var t = String(text == null ? '' : text);
  if (!t) return '<div class="nh-d ' + cls + '"><b>' + mark + '</b><em>（无）</em></div>';
  /* 72 字大约两行 —— 再多就把「一眼看清改了什么」变成「读一段话」。
     真要全看就点开备注原文，这儿不是 diff 查看器。 */
  var cut = t.length > 72;
  return '<div class="nh-d ' + cls + '"><b>' + mark + '</b>' + esc(cut ? t.slice(0, 72) : t) +
    (cut ? '<em>…（这一段共 ' + (Number(fullLen) || t.length) + ' 字）</em>' : '') + '</div>';
}
function noteHisHtml(rows) {
  if (!rows || !rows.length) {
    return '<div class="nh-empty">这条的备注还没有改动记录。' +
      '（记录从 2026-10-31 开始攒，之前的改动没有留档；每条最多留最近 20 次）</div>';
  }
  var head = '<div class="nh-head">共 ' + rows.length +
    ' 次改动 · 只存「变了的那一块」，不是全文</div>';
  return head + rows.map(function (x, i) {
    return '<div class="nh-row">' +
      '<div class="nh-top">' + hisWho(x) +
      '<span>第 ' + (rows.length - i) + ' 次 · ' + esc(hisTime(x.at)) + '</span>' +
      '<span class="nh-len">' + (Number(x.fromLen) || 0) + ' → ' + (Number(x.toLen) || 0) + ' 字</span></div>' +
      hisDiff('－', 'del', x.fromMid, x.fromMidLen) +
      hisDiff('＋', 'add', x.toMid, x.toMidLen) +
      '</div>';
  }).join('');
}
function toggleNoteHistory(boxId, btnId, taskId) {
  var box = document.getElementById(boxId);
  var btn = document.getElementById(btnId);
  if (!box) return;
  if (!box.hidden) {                       /* 已展开 → 收起，不用再请求 */
    box.hidden = true;
    box.innerHTML = '';
    if (btn) btn.textContent = '改动记录';
    return;
  }
  var db = getDB();
  if (!db || !db.noteHistory) { toast('当前离线，看不到改动记录'); return; }
  box.hidden = false;
  box.innerHTML = '<div class="nh-empty">读取中…</div>';
  if (btn) btn.textContent = '收起';
  db.noteHistory(taskId).then(function (r) {
    var rows = (r && r.rows) || [];
    box.innerHTML = noteHisHtml(rows);
    if (btn) btn.textContent = rows.length ? ('改动记录 · ' + rows.length) : '改动记录';
  })['catch'](function (e) {
    console.error('[noteHistory] 读取失败:', e);
    box.innerHTML = '<div class="nh-empty">读取失败：' + esc(errBrief(e)) + '</div>';
    if (btn) btn.textContent = '改动记录';
  });
}
function habitToProps(h) {
  return {
    '名称': { text: h.name }, '图标': { text: h.icon }, '颜色': { text: h.color },
    '每周目标': { number: Number(h.target) || 7 }, '连续天数': { number: Number(h.streak) || 0 },
    '总打卡': { number: Number(h.total) || 0 }, '打卡记录': { text: JSON.stringify(h.log || []) },
    '创建时间': { date: h.createdAt || ymd(today0()) }
  };
}
function apiSaveHabit(h) {
  var db = getDB(); if (!db) return Promise.resolve();
  if (!h.id) return db.addRecord({ databaseId: 'xaX0HSTIH0O7cXXvPnbsR2', properties: habitToProps(h) }).then(function (r) { if (r && r.id) h.id = r.id; })
    .catch(function (e) { console.error('[database] 习惯保存失败:', e); toastErr('习惯未同步', e); });
  return db.updateRecord({ databaseId: 'xaX0HSTIH0O7cXXvPnbsR2', recordId: h.id, properties: habitToProps(h) })
    .catch(function (e) { console.error('[database] 习惯更新失败:', e); toastErr('习惯未同步', e); });
}
function apiDeleteHabit(id) {
  var db = getDB(); if (!db || !id) return Promise.resolve();
  return db.deleteRecord({ databaseId: 'xaX0HSTIH0O7cXXvPnbsR2', recordId: id }).catch(function (e) { console.error(e); toastErr('习惯删除未同步', e); });
}
function cdToProps(c) {
  return {
    '名称': { text: c.name }, '类型': { select: c.type || '倒数日' },
    '日期': { date: c.date || '' }, '备注': { text: c.note || '' },
    '颜色': { text: c.color }, '分组': { text: c.group || '' }, '系统': { text: c.sys || '' },
    '创建时间': { date: c.createdAt || ymd(today0()) }
  };
}
function cdGroupOf(cd) {
  var g = String((cd && cd.group) || '').trim();
  if (g) return g;
  return (cd && cd.type) || '其他';
}
function apiSaveCountdown(c) {
  var db = getDB(); if (!db) return Promise.resolve();
  if (!c.id) return db.addRecord({ databaseId: 'gVxrxS4S2Zb2xddhphNdjT', properties: cdToProps(c) }).then(function (r) { if (r && r.id) c.id = r.id; })
    .catch(function (e) { console.error('[database] 纪念日保存失败:', e); toastErr('纪念日未同步', e); });
  return db.updateRecord({ databaseId: 'gVxrxS4S2Zb2xddhphNdjT', recordId: c.id, properties: cdToProps(c) })
    .catch(function (e) { console.error(e); toastErr('纪念日未同步', e); });
}
function apiDeleteCountdown(id) {
  var db = getDB(); if (!db || !id) return Promise.resolve();
  return db.deleteRecord({ databaseId: 'gVxrxS4S2Zb2xddhphNdjT', recordId: id }).catch(function (e) { console.error(e); toastErr('纪念日删除未同步', e); });
}
function apiAddPomo(p) {
  var db = getDB(); if (!db) return Promise.resolve();
  return db.addRecord({
    databaseId: '6ny2WVjivlBujxY3ICpYGT', properties: {
      '任务': { text: p.task || '未命名专注' }, '类型': { select: p.type || '专注' },
      '时长': { number: Number(p.duration) || 0 },
      '开始时间': { date: p.start || '' },
      '日期': { date: p.date || '' },
      '子项': { text: p.sub || '' },
      '暂停次数': { number: Number(p.pauseCount) || 0 },
      '暂停时长': { number: Number(p.pauseSec) || 0 }
    }
  }).then(function (r) { if (r && r.id) p.id = r.id; })
    .catch(function (e) { console.error('[database] 专注记录保存失败:', e); toastErr('专注记录未同步', e); });
}
// 本地缓存：数据一变就标脏，260ms 内合并成一次序列化，避免连续操作时反复 stringify
var _cacheTimer = null;
function cacheLocal() {
  S._rev = (S._rev || 0) + 1;
  if (_cacheTimer) return;
  _cacheTimer = setTimeout(function () {
    _cacheTimer = null;
    flushCache();
  }, 260);
}
function flushCache() {
  if (_cacheTimer) { clearTimeout(_cacheTimer); _cacheTimer = null; }
  try {
    localStorage.setItem('wb_schedule_cache', JSON.stringify({
      ts: Date.now(), tasks: S.tasks, habits: S.habits, countdowns: S.countdowns, pomodoros: S.pomodoros
    }));
  } catch (e) { }
}
function loadLocalCache() {
  try {
    var raw = localStorage.getItem('wb_schedule_cache');
    if (!raw) return;
    var o = JSON.parse(raw);
    if (!o) return;
    S.tasks = o.tasks || []; S.habits = o.habits || [];
    S.countdowns = o.countdowns || []; S.pomodoros = o.pomodoros || [];
  } catch (e) { }
}

