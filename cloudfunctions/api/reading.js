/* =========================================================
 * 阅读数据只读接口（/ai/reading）
 * ---------------------------------------------------------
 * 数据来源：App「页边」每次云同步结束时写入的摘要文档
 *   /readany/sync/profile/reading-summary.json（经 rsync_blob 分片存取）
 * 鉴权：复用站点 AI 只读 token（aiAuthToken），与其它 /ai/* 一致；只读，不接受任何写入。
 *
 *  GET /ai/reading                          → 概况（对比 / 设备 / 时段 / 笔记与讨论书籍）
 *  GET /ai/reading?part=compare             → 今日/本周/本月/今年 与上期同期对比
 *  GET /ai/reading?part=devices             → 各设备阅读分布
 *  GET /ai/reading?part=hours               → 24 小时阅读时段分布
 *  GET /ai/reading?part=books&filter=notes|discussion|all&q=关键词
 *  GET /ai/reading?part=daily&from=YYYY-MM-DD&to=YYYY-MM-DD[&device=<设备名或ID>]
 *  公共参数：format=md（默认 JSON）、limit（books 用，默认 20）
 * ========================================================= */
'use strict';

const SUMMARY_PATH = '/readany/sync/profile/reading-summary.json';
const DAY_MS = 24 * 60 * 60 * 1000;
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

module.exports = function (ctx) {
  const readJson = ctx.readJson;
  const aiAuthToken = ctx.aiAuthToken;
  const ai401 = ctx.ai401;
  const aiEnabledOf = ctx.aiEnabledOf;
  const readAiMeta = ctx.readAiMeta;
  const aiQ = ctx.aiQ;
  const mdOrJson = ctx.mdOrJson;
  const fail = ctx.fail;

  function pad2(n) { return String(n).padStart(2, '0'); }
  function utcOf(dateStr) {
    const p = String(dateStr || '').split('-').map(Number);
    return Date.UTC(p[0] || 1970, (p[1] || 1) - 1, p[2] || 1);
  }
  function dateOfUtc(ms) { return new Date(ms).toISOString().slice(0, 10); }
  function isDateStr(s) { return /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')); }
  function addDays(dateStr, n) { return dateOfUtc(utcOf(dateStr) + n * DAY_MS); }
  function todayCst() { return new Date(Date.now() + CST_OFFSET_MS).toISOString().slice(0, 10); }
  function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
  function fmtTime(ms) { return new Date((Number(ms) || 0) + CST_OFFSET_MS).toISOString().slice(0, 16).replace('T', ' '); }
  function fmtDur(ms) {
    const mins = Math.round((Number(ms) || 0) / 60000);
    if (mins <= 0) return '0 分钟';
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    if (h <= 0) return m + ' 分钟';
    return m > 0 ? (h + ' 小时 ' + m + ' 分钟') : (h + ' 小时');
  }
  function pctText(r) { return Math.round((Number(r) || 0) * 100) + '%'; }
  function mdTable(headers, rows) {
    const out = [];
    out.push('| ' + headers.join(' | ') + ' |');
    out.push('| ' + headers.map(function () { return '---'; }).join(' | ') + ' |');
    rows.forEach(function (r) { out.push('| ' + r.join(' | ') + ' |'); });
    return out.join('\n');
  }

  /* ---------- 日粒度聚合（从 snapshot.daily 算区间） ---------- */

  function dailyMapOf(snap) {
    const map = {};
    (snap.daily || []).forEach(function (d) { if (d && d.date) map[d.date] = d; });
    return map;
  }

  function deviceIdMatch(devices, filter) {
    const f = String(filter || '').trim();
    if (!f) return null;
    const lf = f.toLowerCase();
    for (const d of devices || []) {
      if (!d) continue;
      if (String(d.id) === f) return d.id;
      if (String(d.name || '').toLowerCase() === lf) return d.id;
    }
    for (const d of devices || []) {
      if (d && String(d.name || '').toLowerCase().indexOf(lf) >= 0) return d.id;
    }
    return '__nomatch__';
  }

  function dayEntryValue(entry, deviceId, field) {
    if (!entry) return 0;
    if (!deviceId) {
      if (field === 'ms') return Number(entry.ms) || 0;
      if (field === 'pages') return Number(entry.pages) || 0;
      if (field === 'sessions') return Number(entry.sessions) || 0;
      return Number(entry.chars) || 0;
    }
    const dv = entry.devices && entry.devices[deviceId];
    if (!dv) return 0;
    if (field === 'ms') return Number(dv.ms) || 0;
    if (field === 'pages') return Number(dv.pages) || 0;
    if (field === 'sessions') return Number(dv.sessions) || 0;
    return 0;
  }

  function rangeTotals(map, from, to, deviceId) {
    const out = { activeTimeMs: 0, pagesRead: 0, charactersRead: 0, sessions: 0, activeDays: 0 };
    if (!from || !to || from > to) return out;
    let cur = from;
    let guard = 0;
    while (cur <= to && guard < 500) {
      guard++;
      const e = map[cur];
      if (e) {
        const ms = dayEntryValue(e, deviceId, 'ms');
        out.activeTimeMs += ms;
        out.pagesRead += dayEntryValue(e, deviceId, 'pages');
        out.charactersRead += dayEntryValue(e, deviceId, 'chars');
        out.sessions += dayEntryValue(e, deviceId, 'sessions');
        if (ms > 0) out.activeDays += 1;
      }
      cur = addDays(cur, 1);
    }
    return out;
  }

  function compareRow(key, cur, prev, curFrom, curTo, prevFrom, prevTo) {
    const deltaMs = cur.activeTimeMs - prev.activeTimeMs;
    return {
      key: key,
      currentRange: { from: curFrom, to: curTo },
      previousRange: { from: prevFrom, to: prevTo },
      current: cur,
      previous: prev,
      deltaMs: deltaMs,
      deltaRatio: prev.activeTimeMs > 0 ? deltaMs / prev.activeTimeMs : null
    };
  }

  function buildComparisons(map, today) {
    const [y, m, d] = today.split('-').map(Number);
    const dow = new Date(utcOf(today)).getUTCDay(); // 0=Sun
    const sinceMonday = (dow + 6) % 7;

    // today vs yesterday
    const yest = addDays(today, -1);
    const todayCmp = compareRow('today',
      rangeTotals(map, today, today, null), rangeTotals(map, yest, yest, null),
      today, today, yest, yest);

    // week-to-date vs previous week same elapsed days
    const weekStart = addDays(today, -sinceMonday);
    const prevWeekStart = addDays(weekStart, -7);
    const prevWeekEnd = addDays(prevWeekStart, sinceMonday);
    const weekCmp = compareRow('week',
      rangeTotals(map, weekStart, today, null), rangeTotals(map, prevWeekStart, prevWeekEnd, null),
      weekStart, today, prevWeekStart, prevWeekEnd);

    // month-to-date vs previous month same elapsed days (clamped)
    const monthStart = today.slice(0, 8) + '01';
    const prevMonthYear = m === 1 ? y - 1 : y;
    const prevMonth = m === 1 ? 12 : m - 1;
    const elapsedDays = d;
    const prevMonthStart = prevMonthYear + '-' + pad2(prevMonth) + '-01';
    const prevMonthDays = daysInMonth(prevMonthYear, prevMonth);
    const prevMonthEnd = prevMonthYear + '-' + pad2(prevMonth) + '-' + pad2(Math.min(elapsedDays, prevMonthDays));
    const monthCmp = compareRow('month',
      rangeTotals(map, monthStart, today, null), rangeTotals(map, prevMonthStart, prevMonthEnd, null),
      monthStart, today, prevMonthStart, prevMonthEnd);

    // year-to-date vs previous year same elapsed days (clamped for leap years)
    const yearStart = y + '-01-01';
    const prevYearStart = (y - 1) + '-01-01';
    const dayOfYear = Math.round((utcOf(today) - utcOf(yearStart)) / DAY_MS) + 1;
    const prevYearDays = Math.round((utcOf(y + '-01-01') - utcOf(prevYearStart)) / DAY_MS);
    const prevYearEnd = addDays(prevYearStart, Math.min(dayOfYear, prevYearDays) - 1);
    const yearCmp = compareRow('year',
      rangeTotals(map, yearStart, today, null), rangeTotals(map, prevYearStart, prevYearEnd, null),
      yearStart, today, prevYearStart, prevYearEnd);

    return [todayCmp, weekCmp, monthCmp, yearCmp];
  }

  function peakWindowOf(hourlyMs) {
    const arr = Array.isArray(hourlyMs) ? hourlyMs : [];
    let bestSum = 0, bestStart = 0, total = 0;
    for (let i = 0; i < 24; i++) total += Number(arr[i]) || 0;
    for (let s = 0; s < 24; s++) {
      const sum = (Number(arr[s]) || 0) + (Number(arr[(s + 1) % 24]) || 0) + (Number(arr[(s + 2) % 24]) || 0);
      if (sum > bestSum) { bestSum = sum; bestStart = s; }
    }
    if (bestSum <= 0) return null;
    return {
      startHour: bestStart,
      endHour: (bestStart + 3) % 24,
      activeTimeMs: Math.round(bestSum),
      share: total > 0 ? bestSum / total : 0
    };
  }

  function hh(hour) { return pad2(hour) + ':00'; }

  /* ---------- 各部件 ---------- */

  function summaryDevice(dev) {
    return {
      id: dev.id, name: dev.name, platform: dev.platform || '',
      activeTimeMs: dev.activeTimeMs, pagesRead: dev.pagesRead, charactersRead: dev.charactersRead,
      sessions: dev.sessions, activeDays: dev.activeDays, booksTouched: dev.booksTouched,
      lastReadAt: dev.lastReadAt || null, lastSyncAt: dev.lastSyncAt || null
    };
  }

  function bookBrief(b) {
    return {
      id: b.bookId, title: b.title, author: b.author || '', progress: b.progress,
      activeTimeMs: b.activeTimeMs, pagesRead: b.pagesRead, sessions: b.sessions,
      lastReadAt: b.lastReadAt || null,
      notes: b.noteCount, highlights: b.highlightCount, bookmarks: b.bookmarkCount,
      threads: b.threadCount, messages: b.messageCount
    };
  }

  function buildDevices(snap, q) {
    const all = Array.isArray(snap.devices) ? snap.devices : [];
    const filter = String(q.device || '').trim();
    let list = all;
    if (filter) {
      const id = deviceIdMatch(all, filter);
      if (id === '__nomatch__') return { matched: false, devices: [], summary: null };
      list = all.filter(function (d) { return d.id === id; });
    }
    const total = list.reduce(function (s, d) { return s + (Number(d.activeTimeMs) || 0); }, 0);
    const devices = list.map(function (d) {
      const o = summaryDevice(d);
      o.timeShare = total > 0 ? d.activeTimeMs / total : 0;
      return o;
    }).sort(function (a, b) { return b.activeTimeMs - a.activeTimeMs; });
    let summary = null;
    const withData = devices.filter(function (d) { return d.activeTimeMs > 0; });
    if (withData.length > 0) {
      const top = withData[0];
      const rest = devices.slice().filter(function (d) { return d.id !== top.id; }).sort(function (a, b) { return a.activeTimeMs - b.activeTimeMs; });
      const least = rest.length ? rest[0] : null;
      summary = {
        topDevice: { id: top.id, name: top.name, share: top.timeShare, activeTimeMs: top.activeTimeMs },
        leastDevice: least ? { id: least.id, name: least.name, share: least.timeShare, activeTimeMs: least.activeTimeMs } : null
      };
    }
    return { matched: true, devices: devices, summary: summary, totalActiveTimeMs: total };
  }

  function buildBooks(snap, q) {
    const filter = String(q.filter || 'all').toLowerCase();
    const kw = String(q.q || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(100, Number(q.limit) || 20));
    let list = (Array.isArray(snap.books) ? snap.books : []).slice();
    if (filter === 'notes') list = list.filter(function (b) { return (b.noteCount + b.highlightCount + b.bookmarkCount) > 0; });
    else if (filter === 'discussion' || filter === 'chat') list = list.filter(function (b) { return (b.threadCount > 0 || b.messageCount > 0); });
    if (kw) list = list.filter(function (b) { return String(b.title || '').toLowerCase().indexOf(kw) >= 0 || String(b.author || '').toLowerCase().indexOf(kw) >= 0; });
    if (filter === 'notes') {
      list.sort(function (a, b) {
        return (b.noteCount * 4 + b.highlightCount * 2 + b.bookmarkCount) - (a.noteCount * 4 + a.highlightCount * 2 + a.bookmarkCount);
      });
    } else if (filter === 'discussion' || filter === 'chat') {
      list.sort(function (a, b) { return (b.messageCount - a.messageCount) || (b.threadCount - a.threadCount); });
    } else {
      list.sort(function (a, b) { return (b.activeTimeMs - a.activeTimeMs) || (b.sessions - a.sessions); });
    }
    const total = list.length;
    return { total: total, items: list.slice(0, limit).map(bookBrief) };
  }

  function buildHours(snap) {
    const hourlyMs = (Array.isArray(snap.hourlyMs) ? snap.hourlyMs : new Array(24).fill(0)).map(function (v) { return Math.round(Number(v) || 0); });
    return { hourlyMs: hourlyMs, peakWindow: peakWindowOf(hourlyMs) };
  }

  function buildDaily(snap, q) {
    const map = dailyMapOf(snap);
    const today = todayCst();
    let to = isDateStr(q.to) ? String(q.to) : today;
    let from = isDateStr(q.from) ? String(q.from) : addDays(to, -29);
    if (from > to) { const tmp = from; from = to; to = tmp; }
    const span = Math.round((utcOf(to) - utcOf(from)) / DAY_MS) + 1;
    if (span > 366) from = addDays(to, -365);
    const deviceId = q.device ? deviceIdMatch(snap.devices || [], q.device) : null;
    if (deviceId === '__nomatch__') return { matched: false };
    const rows = [];
    let cur = from, guard = 0;
    while (cur <= to && guard < 400) {
      guard++;
      const e = map[cur];
      const ms = dayEntryValue(e, deviceId, 'ms');
      const pages = dayEntryValue(e, deviceId, 'pages');
      const sessions = dayEntryValue(e, deviceId, 'sessions');
      rows.push({ date: cur, activeTimeMs: ms, pagesRead: pages, sessions: sessions });
      cur = addDays(cur, 1);
    }
    return {
      matched: true, from: from, to: to, deviceId: deviceId || null,
      totals: rangeTotals(map, from, to, deviceId),
      days: rows
    };
  }

  function deviceNameOf(snap, deviceId) {
    const hit = (snap.devices || []).find(function (d) { return d && d.id === deviceId; });
    return hit ? hit.name : '未知设备';
  }

  function overviewData(snap, q) {
    const map = dailyMapOf(snap);
    const today = todayCst();
    const comparisons = buildComparisons(map, today);
    const devices = buildDevices(snap, {});
    const hours = buildHours(snap);
    const notes = buildBooks(snap, { filter: 'notes', limit: 8 });
    const discussion = buildBooks(snap, { filter: 'discussion', limit: 8 });
    const topBooks = buildBooks(snap, { filter: 'all', limit: 5 });
    return {
      generatedAt: snap.generatedAt,
      generatedBy: snap.generatedBy || null,
      range: snap.range || { from: null, to: null },
      totals: snap.totals || null,
      comparisons: comparisons,
      devices: devices.devices.slice(0, 10).map(function (d) {
        return {
          name: d.name, isCurrent: false, activeTimeMs: d.activeTimeMs, pagesRead: d.pagesRead,
          sessions: d.sessions, activeDays: d.activeDays, booksTouched: d.booksTouched,
          lastReadAt: d.lastReadAt, timeShare: d.timeShare
        };
      }),
      deviceSummary: devices.summary,
      hours: hours.peakWindow,
      booksWithNotes: notes.items,
      booksWithDiscussion: discussion.items,
      topBooks: topBooks.items
    };
  }

  /* ---------- Markdown ---------- */

  function mdCompare(rows) {
    const names = { today: '今日 vs 昨日', week: '本周 vs 上周同期', month: '本月 vs 上月同期', year: '今年 vs 去年同期' };
    return mdTable(['周期', '本期', '上期同期', '变化'], rows.map(function (r) {
      let delta = '上期无记录';
      if (r.previous.activeTimeMs > 0) {
        const p = Math.round(r.deltaRatio * 100);
        delta = (p > 0 ? '+' : '') + p + '%（' + (r.deltaMs >= 0 ? '多 ' : '少 ') + fmtDur(Math.abs(r.deltaMs)) + '）';
      } else if (r.current.activeTimeMs <= 0) delta = '都无记录';
      return [
        names[r.key] || r.key,
        fmtDur(r.current.activeTimeMs) + ' / ' + r.current.pagesRead + ' 页 / ' + r.current.activeDays + ' 天',
        fmtDur(r.previous.activeTimeMs) + ' / ' + r.previous.pagesRead + ' 页 / ' + r.previous.activeDays + ' 天',
        delta
      ];
    }));
  }

  function mdDevices(res) {
    if (!res.matched) return '没有匹配到该设备。';
    if (!res.devices.length) return '还没有设备记录。';
    const lines = [mdTable(['设备', '时长', '占比', '天数', '书本', '最近阅读'], res.devices.map(function (d) {
      return [
        d.name + (d.id === (res.currentDeviceId || '') ? '（当前）' : ''),
        fmtDur(d.activeTimeMs), pctText(d.timeShare), String(d.activeDays), String(d.booksTouched),
        d.lastReadAt ? fmtTime(d.lastReadAt) : '—'
      ];
    }))];
    if (res.summary && res.summary.topDevice) {
      const t = res.summary.topDevice, l = res.summary.leastDevice;
      lines.push('', '主力设备：' + t.name + '（' + pctText(t.share) + '）' +
        (l ? '；最少：' + l.name + '（' + (l.activeTimeMs > 0 ? pctText(l.share) : '尚未阅读') + '）' : ''));
    }
    return lines.join('\n');
  }

  function mdHours(res) {
    if (!res.peakWindow) return '还没有阅读记录。';
    const byHour = res.hourlyMs.map(function (ms, h) { return { h: h, ms: ms }; });
    byHour.sort(function (a, b) { return b.ms - a.ms; });
    const top = byHour.filter(function (x) { return x.ms > 0; }).slice(0, 8);
    const total = res.hourlyMs.reduce(function (s, v) { return s + v; }, 0);
    return [
      '- 阅读高峰：**' + hh(res.peakWindow.startHour) + '–' + hh(res.peakWindow.endHour) + '**（占全部阅读时间的 ' + pctText(res.peakWindow.share) + '）',
      '- 最常读的 8 个小时：' + top.map(function (x) { return x.h + '点 ' + fmtDur(x.ms) + '（' + pctText(total > 0 ? x.ms / total : 0) + '）'; }).join('、')
    ].join('\n');
  }

  function mdBooks(items) {
    if (!items.length) return '（暂无）';
    return items.map(function (b) {
      const bits = [];
      if (b.notes) bits.push('笔记 ' + b.notes);
      if (b.highlights) bits.push('高亮 ' + b.highlights);
      if (b.bookmarks) bits.push('书签 ' + b.bookmarks);
      if (b.threads) bits.push('对话 ' + b.threads + ' 个');
      if (b.messages) bits.push('消息 ' + b.messages + ' 条');
      bits.push('读 ' + fmtDur(b.activeTimeMs));
      bits.push('进度 ' + Math.round((Number(b.progress) || 0) * 100) + '%');
      return '- 《' + b.title + '》' + (b.author ? '· ' + b.author + ' ' : ' ') + '：' + bits.join(' · ');
    }).join('\n');
  }

  function overviewMd(snap, data) {
    const totals = snap.totals || {};
    const lines = [
      '# 阅读概况（页边 App 云同步摘要）',
      '- 摘要生成时间：' + fmtTime(snap.generatedAt) + '' +
        (snap.generatedBy && snap.generatedBy.deviceName ? '，来源设备：' + snap.generatedBy.deviceName : ''),
      '- 记录范围：' + ((snap.range && snap.range.from) || '—') + ' ~ ' + ((snap.range && snap.range.to) || '—') +
        '；累计 ' + fmtDur(totals.activeTimeMs) + ' / ' + (totals.activeDays || 0) + ' 天 / ' + (totals.booksTouched || 0) + ' 本书',
      '- 互动：笔记 ' + (totals.noteCount || 0) + ' · 高亮 ' + (totals.highlightCount || 0) +
        ' · 书签 ' + (totals.bookmarkCount || 0) + ' · AI 对话 ' + (totals.threadCount || 0) +
        ' 个 / 消息 ' + (totals.messageCount || 0) + ' 条',
      '',
      '## 阅读量对比',
      mdCompare(data.comparisons),
      '',
      '## 设备分布',
      mdDevices({ matched: true, devices: (snap.devices || []).map(function (d) {
        const total = (snap.devices || []).reduce(function (s, x) { return s + (x.activeTimeMs || 0); }, 0);
        return Object.assign(summaryDevice(d), { timeShare: total > 0 ? d.activeTimeMs / total : 0 });
      }), summary: data.deviceSummary }),
      '',
      '## 阅读时段',
      data.hours ? mdHours(buildHours(snap)) : '还没有阅读记录。',
      '',
      '## 读得最多的书（前 5）',
      mdBooks(data.topBooks),
      '',
      '## 有笔记的书',
      mdBooks(data.booksWithNotes),
      '',
      '## 有 AI 讨论的书',
      mdBooks(data.booksWithDiscussion),
      '',
      '## 继续查',
      '- 周期对比：`?part=compare&format=md`',
      '- 设备明细：`?part=devices&format=md`',
      '- 时段分布：`?part=hours&format=md`',
      '- 书籍（笔记/讨论/关键词）：`?part=books&filter=notes&q=书名&format=md`',
      '- 某段日期每天读了多少：`?part=daily&from=YYYY-MM-DD&to=YYYY-MM-DD&format=md`（可加 `&device=设备名`）',
      '- 数据说明：阅读时长按会话记录归属到设备（最后一次写入该会话的设备）；小时分布按会话实际时间跨小时折算；每日明细覆盖最近 400 天，累计数据为全量。'
    ];
    return lines.join('\n');
  }

  async function run(event, headers) {
    const token = await aiAuthToken(event, headers);
    if (!token) return ai401();
    const q = aiQ(event);
    const meta = await readAiMeta();
    if (!aiEnabledOf(meta, 'reading')) return fail(403, '这个数据集已被关闭（tl_meta/aiDisabled 里列着它）');

    const snap = await readJson(SUMMARY_PATH);
    if (!snap || Number(snap.schemaVersion) !== 1) {
      return fail(404, '还没有阅读摘要：先在「页边」App 里登录云同步并同步一次，摘要才会写到云端');
    }

    const part = String(q.part || 'overview').toLowerCase();

    if (part === 'overview') {
      const data = overviewData(snap, q);
      return mdOrJson(q, overviewMd(snap, data), data);
    }

    if (part === 'compare') {
      const map = dailyMapOf(snap);
      const all = buildComparisons(map, todayCst());
      const period = String(q.period || 'all').toLowerCase();
      const rows = period === 'all' ? all : all.filter(function (r) { return r.key === period; });
      if (!rows.length) return fail(400, 'period 只能是 today / week / month / year / all');
      const data = { generatedAt: snap.generatedAt, comparisons: rows };
      const md = ['# 阅读量对比（截至 ' + todayCst() + '）', mdCompare(rows)].join('\n');
      return mdOrJson(q, md, data);
    }

    if (part === 'devices') {
      const res = buildDevices(snap, q);
      const data = { generatedAt: snap.generatedAt, matched: res.matched, totalActiveTimeMs: res.totalActiveTimeMs || 0, devices: res.devices, summary: res.summary || null };
      const md = ['# 设备阅读分布', mdDevices(res)].join('\n');
      return mdOrJson(q, md, data);
    }

    if (part === 'hours') {
      const res = buildHours(snap);
      return mdOrJson(q, ['# 阅读时段分布（全量）', mdHours(res)].join('\n'), { generatedAt: snap.generatedAt, hourlyMs: res.hourlyMs, peakWindow: res.peakWindow });
    }

    if (part === 'books') {
      const res = buildBooks(snap, q);
      const data = { generatedAt: snap.generatedAt, filter: String(q.filter || 'all'), total: res.total, items: res.items };
      const title = String(q.filter || 'all') === 'notes' ? '有笔记的书' : ((String(q.filter || '') === 'discussion' || String(q.filter || '') === 'chat') ? '有 AI 讨论的书' : '书籍互动列表');
      const md = ['# ' + title + '（共 ' + res.total + ' 本，显示前 ' + res.items.length + ' 本）', mdBooks(res.items)].join('\n');
      return mdOrJson(q, md, data);
    }

    if (part === 'daily') {
      const res = buildDaily(snap, q);
      if (!res.matched) return fail(404, '没有匹配到该设备（可用 ?part=devices 查看设备名）');
      const data = { generatedAt: snap.generatedAt, from: res.from, to: res.to, deviceId: res.deviceId, totals: res.totals, days: res.days.filter(function (d) { return d.activeTimeMs > 0 || d.pagesRead > 0 || d.sessions > 0; }) };
      const rows = res.days.filter(function (d) { return d.activeTimeMs > 0 || d.pagesRead > 0; }).map(function (d) {
        return [d.date, fmtDur(d.activeTimeMs), String(d.pagesRead), String(d.sessions)];
      });
      const md = [
        '# 每日阅读明细 ' + res.from + ' ~ ' + res.to + (res.deviceId ? '（设备：' + deviceNameOf(snap, res.deviceId) + '）' : ''),
        '合计：' + fmtDur(res.totals.activeTimeMs) + ' / ' + res.totals.pagesRead + ' 页 / 阅读 ' + res.totals.activeDays + ' 天',
        '',
        rows.length ? mdTable(['日期', '时长', '页数', '会话'], rows) : '该区间没有阅读记录。'
      ].join('\n');
      return mdOrJson(q, md, data);
    }

    return fail(400, 'part 只能是 overview / compare / devices / hours / books / daily');
  }

  return { run: run };
};
