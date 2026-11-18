/* ==========================================================================
 * panels-timestats.js — 统计页的「时间账本」板块（2026-11-15 加）
 * --------------------------------------------------------------------------
 * 数据来自只读接口 /todo/timestats，源头是一天账本 App 写进 tl_days 的记录。
 * 本文件只做展示，不改任何数据。
 *
 * 次数口径（用户 2026-11-15 定）：一段算一次，跨天 00:00 被切开就算两次。
 * 所以这里不做任何「合并相邻段」的处理，后端给什么就是什么。
 *
 * ★ 渲染策略：后端首次唤醒要 2 秒左右（云函数冷启动），所以这块必须
 *   异步 —— 先把骨架铺出来，数据到了再填。绝不阻塞上面 4 张统计卡。
 * ★ 缓存：按区间 key 缓存，refreshAll 重绘时直接复用，不重复打接口。
 * ========================================================================== */

var TS = {
  key: '30',     // 当前区间：'30' | '90' | '365' | 'all'
  cache: {},     // key -> 接口返回体
  loading: '',   // 正在请求的 key（空串＝空闲）
  err: {},       // key -> 错误文案
  expand: false  // 排行表是否展开全部
};

/* 分类配色：沿用统计页已有的色板，再补三个给「未分类」这类额外桶用 */
var TS_COLORS = ['#177CB0', '#7A4E63', '#5E8C6A', '#C8892B', '#0ea5b7',
                 '#C3272B', '#6B5B95', '#8C8279', '#B07D3C'];
var TS_WK = ['日', '一', '二', '三', '四', '五', '六'];

/* ---------- 小工具 ---------- */
function tsH(min) { return (Math.max(0, Number(min) || 0) / 60).toFixed(1); }
/* 环形中心用：上千小时就不要小数了，否则 "16376.3" 会顶出圆环内圈 */
function tsHC(min) {
  var h = Math.max(0, Number(min) || 0) / 60;
  return h >= 1000 ? String(Math.round(h)) : h.toFixed(1);
}
function tsPct(part, all) { return all > 0 ? Math.round(part / all * 100) : 0; }

/* 与上一周期比：返回 {txt, dir} 或 null */
function tsCmp(cur, prev) {
  if (!prev || !prev.recordedMinutes) return null;
  var d = (cur - prev.recordedMinutes) / prev.recordedMinutes * 100;
  if (!isFinite(d)) return null;
  var r = Math.round(d * 10) / 10;
  return { txt: (r > 0 ? '+' : '') + r + '%', dir: r > 0 ? 'up' : (r < 0 ? 'down' : 'flat') };
}

/* ---------- 外壳：区间切换 + 数据容器 ---------- */
function tsBlockHtml() {
  var ranges = [['30', '30 天'], ['90', '90 天'], ['365', '1 年'], ['all', '全部']];
  var btns = ranges.map(function (r) {
    return '<button data-tskey="' + r[0] + '" class="' + (TS.key === r[0] ? 'on' : '') + '">' + r[1] + '</button>';
  }).join('');
  return '<div class="ts-block">' +
    '<div class="ts-head">' +
      '<div class="ts-title">' + svgIcon('clock') + '时间账本' +
        '<span>来自「一天账本」· 只读</span></div>' +
      '<div class="ts-ranges">' + btns + '</div>' +
    '</div>' +
    '<div id="tsRoot">' + tsInnerHtml() + '</div>' +
    '</div>';
}

/* ---------- 挂载：绑事件 + 需要时拉数据 ---------- */
function tsMount() {
  var block = document.querySelector('.ts-block');
  if (!block) return;
  /* 每次 refreshAll 都会重建这个节点，监听器随旧节点一起消失，不会重复绑 */
  block.addEventListener('click', function (e) {
    var rb = e.target.closest('[data-tskey]');
    if (rb) {
      var k = rb.getAttribute('data-tskey');
      if (k !== TS.key) { TS.key = k; TS.expand = false; tsPaint(); tsEnsure(); }
      return;
    }
    if (e.target.closest('[data-tsexpand]')) { TS.expand = !TS.expand; tsPaint(); return; }
    if (e.target.closest('[data-tsretry]')) { delete TS.err[TS.key]; tsEnsure(); return; }
  });
  tsEnsure();
}

function tsEnsure() {
  var k = TS.key;
  if (TS.cache[k] || TS.loading === k) return;
  tsFetch(k);
}

function tsFetch(k) {
  TS.loading = k;
  TS.err[k] = '';
  var AUTH = window.MisakaAuth;
  if (!AUTH) { TS.err[k] = '鉴权库未加载'; TS.loading = ''; tsPaint(); return; }
  /* 「全部」用 all=1 让后端按 App 上报的覆盖区间取，并把 compare 关掉 ——
     覆盖区间之前没有数据，硬比上一周期会算出 -100% 这种假结论。 */
  var q = (k === 'all') ? { all: 1, compare: 0 } : { days: Number(k) };
  AUTH.request('/todo/timestats', { method: 'GET', query: q, timeout: 30000 })
    .then(function (j) {
      if (!j || !j.ok) throw new Error((j && j.msg) || '服务返回异常');
      TS.cache[k] = j;
    })
    .catch(function (e) {
      TS.err[k] = (e && e.message) || '读取失败';
    })
    .then(function () {
      /* 只在没有更新的请求顶上来时才清空，否则会把后发请求的 loading 抹掉 */
      if (TS.loading === k) TS.loading = '';
      tsPaint();
    });
}

function tsPaint() {
  var root = document.getElementById('tsRoot');
  if (root) root.innerHTML = tsInnerHtml();
  /* 区间按钮的选中态不在 #tsRoot 里，单独同步 */
  var block = document.querySelector('.ts-block');
  if (block) {
    Array.prototype.forEach.call(block.querySelectorAll('[data-tskey]'), function (b) {
      b.className = (b.getAttribute('data-tskey') === TS.key) ? 'on' : '';
    });
  }
}

/* ---------- 三种状态 ---------- */
function tsInnerHtml() {
  var k = TS.key;
  if (TS.err[k]) {
    return '<div class="ts-state">' + svgIcon('clock') +
      '<div>读取时间账本失败：' + esc(TS.err[k]) + '</div>' +
      '<button class="ts-retry" data-tsretry>重试</button></div>';
  }
  var d = TS.cache[k];
  if (!d) {
    return '<div class="ts-state">' + svgIcon('clock') +
      '<div>正在读取时间账本…</div><span>首次唤醒云函数约 2 秒，之后很快</span></div>';
  }
  return tsCards(d) + '<div class="chart-grid">' + tsTableCard(d) + tsRingCard(d) + '</div>' +
    tsHourCard(d) + tsSplitCard(d) + tsGrainCard(d) + tsTagCard(d) +
    tsTrendCard(d) + tsNote(d);
}

/* ---------- 4 张卡 ---------- */
function tsCards(d) {
  var t = d.totals;
  var dwd = t.daysWithData || 0;
  var cRec = tsCmp(t.recordedMinutes, d.prev);
  var avgH = dwd ? t.recordedMinutes / 60 / dwd : 0;
  var avgSeg = dwd ? t.segments / dwd : 0;

  function cmpLine(c) {
    if (!c) return '';
    var arrow = c.dir === 'up' ? '↑' : (c.dir === 'down' ? '↓' : '·');
    return '<span class="ts-cmp ' + c.dir + '">' + arrow + ' ' + c.txt + '</span> 对比上一周期';
  }

  return '<div class="stat-cards">' +
    '<div class="scard"><div class="sl">' + svgIcon('clock') + '已记录时长</div>' +
      '<div class="sv"><b>' + tsH(t.recordedMinutes) + '</b><small>小时</small></div>' +
      '<div class="sd">' + (cmpLine(cRec) || '当前区间') + '</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('trend') + '日均记录</div>' +
      '<div class="sv"><b>' + avgH.toFixed(1) + '</b><small>小时</small></div>' +
      '<div class="sd">按 ' + dwd + ' 个有记录的天算</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('check') + '记录次数</div>' +
      '<div class="sv"><b>' + t.segments + '</b><small>次</small></div>' +
      '<div class="sd">日均 ' + Math.round(avgSeg) + ' 次' +
        (d.prev && d.prev.segments ? ' · <span class="ts-cmp ' +
          (t.segments >= d.prev.segments ? 'up' : 'down') + '">' +
          (t.segments >= d.prev.segments ? '↑' : '↓') + ' ' +
          Math.abs(Math.round((t.segments - d.prev.segments) / d.prev.segments * 100)) + '%</span>' : '') +
      '</div></div>' +
    '<div class="scard"><div class="sl">' + svgIcon('target') + '记录天数</div>' +
      '<div class="sv"><b>' + dwd + '</b><small>天</small></div>' +
      '<div class="sd">区间 ' + (t.daysWithData + t.daysWithoutData) + ' 天中 ' + dwd + ' 天有记录' +
        (t.daysWithoutData ? '，' + t.daysWithoutData + ' 天无数据' : '') + '</div></div>' +
    '</div>';
}

/* ---------- 分类占比环形 ---------- */
function tsRingCard(d) {
  var cats = d.byCat || [];
  var total = d.totals.recordedMinutes || 1;
  var ringC = 2 * Math.PI * 52;
  var offset = 0;
  var segs = cats.map(function (c, i) {
    var frac = c.minutes / total;
    var s = '<circle cx="66" cy="66" r="52" fill="none" stroke="' + TS_COLORS[i % TS_COLORS.length] +
      '" stroke-width="17" stroke-dasharray="' + (frac * ringC) + ' ' + ringC +
      '" stroke-dashoffset="' + (-offset * ringC) + '"/>';
    offset += frac;
    return s;
  }).join('');

  var legend = cats.map(function (c, i) {
    return '<div class="dl"><i style="background:' + TS_COLORS[i % TS_COLORS.length] + '"></i>' +
      '<span class="dn2">' + esc(c.name) + '</span>' +
      '<span class="dv2">' + tsH(c.minutes) + 'h · ' + tsPct(c.minutes, total) + '%</span></div>';
  }).join('');

  return '<div class="chart-card"><h4>分类占比</h4>' +
    '<div class="csub">按已记录时长 · 共 ' + cats.length + ' 类</div>' +
    '<div class="donut-wrap"><div class="donut">' +
    '<svg width="132" height="132" viewBox="0 0 132 132">' +
    '<circle cx="66" cy="66" r="52" fill="none" stroke="#eef2f8" stroke-width="17"/>' + segs + '</svg>' +
    '<div class="donut-center"><b>' + tsHC(total) + '</b><span>小时</span></div></div>' +
    '<div class="donut-legend">' + legend + '</div></div></div>';
}

/* ---------- 事项排行表 ---------- */
function tsTableCard(d) {
  var items = d.byItem || [];
  var LIMIT = 8;
  var shown = TS.expand ? items : items.slice(0, LIMIT);
  var rows = shown.map(function (it, i) {
    var tip = '均次 ' + it.avg + ' 分 · 最长单段 ' + it.maxSeg + ' 分' +
      (it.topWeekday >= 0 ? ' · 常出现在周' + TS_WK[it.topWeekday] : '') +
      (it.topHour >= 0 ? ' ' + it.topHour + ' 点' : '');
    return '<div class="ts-row" title="' + esc(tip) + '">' +
      '<span class="ts-rank">' + (i + 1) + '</span>' +
      '<span class="ts-name"><b>' + esc(it.name) + '</b>' +
        '<i class="ts-cat">' + esc(it.cat) + '</i></span>' +
      '<span class="ts-num">' + tsH(it.minutes) + '</span>' +
      '<span class="ts-num">' + it.count + '</span>' +
      '<span class="ts-num ts-avg">' + it.avg + '</span>' +
      '<span class="ts-num ts-max">' + it.maxSeg + '</span>' +
      '</div>';
  }).join('');

  var more = items.length > LIMIT
    ? '<button class="ts-more" data-tsexpand>' +
      (TS.expand ? '收起' : '展开全部 ' + items.length + ' 项') + '</button>'
    : '';

  return '<div class="chart-card"><h4>事项排行</h4>' +
    '<div class="csub">按时长排序 · 一段算一次，跨天切开算两次</div>' +
    '<div class="ts-table">' +
    '<div class="ts-row ts-hd"><span class="ts-rank">#</span>' +
      '<span class="ts-name">事项</span>' +
      '<span class="ts-num">小时</span><span class="ts-num">次数</span>' +
      '<span class="ts-num ts-avg">均次(分)</span><span class="ts-num ts-max">最长(分)</span></div>' +
    rows + '</div>' + more + '</div>';
}

/* ---------- 脚注：口径与数据缺口，明着说 ---------- */
function tsNote(d) {
  var t = d.totals;
  var bits = [];
  bits.push('区间 ' + d.range.from + ' ~ ' + d.range.to + '（' + d.range.spanDays + ' 天）');
  if (t.gapMinutes > 0) bits.push('标记为「未记录」的段共 ' + tsH(t.gapMinutes) + ' 小时，不计入次数');
  var un = (d.notes && d.notes.unclassified) || [];
  if (un.length) {
    bits.push('未在 App 里配分类的事项：' + un.map(function (x) { return esc(x); }).join('、') +
      '（网页按「未分类」原样显示，不做猜测）');
  }
  bits.push('「最长」指最长的一段，不是连续一次；跨天断开会拆成两段');
  /* 标签图不出现时，必须在这里说清原因 —— 否则会让人以为「最近不做高价值的事了」。
     措辞保持中性：不猜 App 侧为何没写标签（2026-09~11 那次断档已在 11-16 回填，
     现在全量覆盖率 95%），只说这个区间里取不到。 */
  var ti = d.tagInfo || {};
  if (ti.totalSegs && !ti.taggedSegs) {
    bits.push('本区间的记录没有价值标签，切到「1 年」或「全部」可以看到更长的标签数据');
  }
  return '<div class="ts-foot">' + bits.map(function (b) {
    return '<div class="ts-fl">· ' + b + '</div>';
  }).join('') + '</div>';
}

/* ==========================================================================
 * 每小时的时间构成
 * --------------------------------------------------------------------------
 * ★ 为什么画「构成」而不是「总量」：每小时的总分钟数恒等于 60（你全天都在
 *   记录，包括睡觉），实测每个小时都是 1800 分钟，画总量就是一条平线。
 *   只有「这一个小时里各分类占多少」在变，那才是生活节律。
 *   2026-11-15 实测：0-5 点睡觉 27%→100%，8-11/14-17 点工作 70%，
 *   12-13 点回落吃饭，18 点社交 30%，21-23 点娱乐+技能上升。
 * ========================================================================== */
function tsHourCard(d) {
  var list = d.byHourCat || [];
  if (!list.length) return '';

  /* 分类 → 颜色下标，按 byCat 的顺序取，保证与左边的环形图同一个色 */
  var ci = Object.create(null);
  (d.byCat || []).forEach(function (c, i) { ci[c.name] = i % TS_COLORS.length; });

  /* 每小时的总量。理论值 = 60 × 天数，缺记录的小时会小于它 */
  var tot = new Array(24).fill(0);
  list.forEach(function (c) {
    (c.hours || []).forEach(function (v, h) { tot[h] += (Number(v) || 0); });
  });

  var cols = '';
  for (var h = 0; h < 24; h++) {
    var inner = '';
    if (tot[h] > 0) {
      list.forEach(function (c) {
        var p = (c.hours[h] || 0) / tot[h] * 100;
        if (p < 0.8) return;              // 太细的块不画，否则满屏 1px 噪点
        inner += '<i style="height:' + p.toFixed(2) + '%;background:' +
          TS_COLORS[ci[c.name] === undefined ? 8 : ci[c.name]] + '"></i>';
      });
    }
    cols += '<div class="ts-col"' +
      ' title="' + h + ' 点 · ' + (tot[h] > 0 ? (tot[h] / 60).toFixed(0) + ' 小时有记录' : '无记录') + '">' +
      '<div class="ts-stack">' + inner + '</div>' +
      '<span>' + h + '</span></div>';
  }

  var legend = list.map(function (c) {
    return '<div class="dl"><i style="background:' +
      TS_COLORS[ci[c.name] === undefined ? 8 : ci[c.name]] + '"></i>' +
      '<span class="dn2">' + esc(c.name) + '</span>' +
      '<span class="dv2">' + tsH(c.minutes) + 'h</span></div>';
  }).join('');

  return '<div class="chart-card ts-wide">' +
    '<h4>每小时的时间构成</h4>' +
    '<div class="csub">每小时里各分类各占多少 · 一天的总量恒定，看的是构成怎么变</div>' +
    '<div class="ts-hours">' + cols + '</div>' +
    '<div class="donut-legend ts-hlegend">' + legend + '</div></div>';
}

/* ==========================================================================
 * 活动节律趋势
 * --------------------------------------------------------------------------
 * ★ 画「每天平均几段」，不画「时长」：实测近 365 天里已记录时长的中位数、
 *   p10、p90 全是 1440 分钟（每天记满），横轴上一片一样高，没有信息。
 *   段数才有区分度 —— 中位 13、p10 7、p90 18、最多 33。
 *   「段数变多」= 那天被切得很碎，与「次数↑15%、平均每次变短」是同一件事。
 * ★ 粒度自动切：≤62 天按天、≤400 天按周、更久按月。
 * ========================================================================== */
function tsTodayStr() {
  var d = new Date();
  var m = d.getMonth() + 1, dd = d.getDate();
  return d.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (dd < 10 ? '0' : '') + dd;
}

function tsTrendCard(d) {
  var daily = d.daily || [];
  /* ★ 今天必须排除：区间最后一根如果就是今天，它的数据必然是半截的
     （实测 11-15 到 10:52 只有 1 段，其余日子 7~33 段），画上去是一根
     贴底的柱子，看起来像断崖，会让人以为最近崩了。 */
  var cutToday = daily.length > 1 && daily[daily.length - 1].day === tsTodayStr();
  if (cutToday) daily = daily.slice(0, -1);
  if (daily.length < 3) return '';

  var n = daily.length;
  var mode = n <= 62 ? 'day' : (n <= 400 ? 'week' : 'month');
  var modeCn = mode === 'day' ? '每天' : (mode === 'week' ? '每周' : '每月');

  var idx = Object.create(null), order = [];
  daily.forEach(function (x, i) {
    var key, label;
    if (mode === 'day') {
      key = x.day; label = x.day.slice(5);
    } else if (mode === 'week') {
      var w = Math.floor(i / 7);
      key = 'w' + w;
      label = (daily[w * 7] || x).day.slice(5);
    } else {
      key = x.day.slice(0, 7);
      label = x.day.slice(2, 4) + '/' + x.day.slice(5, 7);
    }
    var b = idx[key];
    if (!b) {
      b = idx[key] = { label: label, segs: 0, days: 0, from: x.day, to: x.day };
      order.push(b);
    }
    b.segs += (x.segs || 0);
    if ((x.segs || 0) > 0) b.days++;
    b.to = x.day;
  });

  var bars = order.map(function (b) {
    var v = b.days ? b.segs / b.days : 0;
    return { label: b.label, v: v, from: b.from, to: b.to, days: b.days };
  });
  /* ★ 「全部」视图开头是一大片空桶（2023-04 ~ 2024-12 云端没有任何记录，
     只有 2023 年 136 个空占位文档），二十几根空柱会占掉一半宽度，
     把真正的趋势压成右边一小条。所以从「第一个有数据的桶」开始画；
     中间的空白保留不动 —— 那是真的断档，不能藏。 */
  var trimNote = '';
  var firstReal = 0;
  while (firstReal < bars.length && !bars[firstReal].days) firstReal++;
  if (firstReal > 0 && firstReal < bars.length) {
    trimNote = ' · 从 ' + bars[firstReal].from + ' 起画（之前云端没有记录）';
    bars = bars.slice(firstReal);
  }
  var peak = 0, sumV = 0, cntV = 0, emptyBars = 0;
  bars.forEach(function (b) {
    if (b.v > peak) peak = b.v;
    if (b.days) { sumV += b.v; cntV++; } else { emptyBars++; }
  });
  if (!(peak > 0)) return '';
  var avg = cntV ? sumV / cntV : 0;

  /* 标签密度要跟着屏幕宽度走：390px 下每根柱只有 8px，一屏放 10 个标签
     必然叠成一团。宽屏 10 个、窄屏 4 个。 */
  var lblsPerScreen = ((window.innerWidth || 1024) >= 620) ? 10 : 4;
  var stepLbl = Math.ceil(bars.length / lblsPerScreen);
  var html = bars.map(function (b, i) {
    var hPct = b.days ? Math.max(2, b.v / peak * 100) : 0;
    var tip = b.from === b.to ? b.from : (b.from + ' ~ ' + b.to);
    var showLbl = (i % stepLbl === 0);
    /* 无记录的那一段不写内联 height —— 让 .ts-bar-empty 的 4px 灰条生效，
       否则「全部」视图左半边十几根柱子会完全消失，看着像图崩了。 */
    var barEl = b.days
      ? '<i style="height:' + hPct.toFixed(1) + '%"></i>'
      : '<i class="ts-bar-empty"></i>';
    return '<div class="ts-bar" title="' + esc(tip) + ' · ' +
      (b.days ? '日均 ' + b.v.toFixed(1) + ' 段（' + b.days + ' 天）' : '无记录') + '">' +
      barEl +
      (showLbl ? '<span>' + esc(b.label) + '</span>' : '<span class="ts-bar-hidden"></span>') +
      '</div>';
  }).join('');

  /* 平均值横线的位置：柱子区高 132px，从底往上算 */
  var avgTop = 100 - (avg / peak * 100);
  var sub = (mode === 'day' ? '每天' : modeCn + '平均每天') + '记录几段 · 段数越多说明那段时间被切得越碎' +
    (cutToday ? ' · 今天未结束，未计入' : '') +
    (emptyBars ? ' · 灰色短线为无记录时段' : '') + trimNote;

  return '<div class="chart-card ts-wide">' +
    '<div class="ts-chd"><h4>活动节律</h4>' +
    '<span class="ts-avgkey"><i></i>均值 ' + avg.toFixed(1) + ' 段/天</span></div>' +
    '<div class="csub">' + sub + '</div>' +
    '<div class="ts-bars">' +
    '<div class="ts-avgline" style="top:' + avgTop.toFixed(1) + '%"></div>' + html + '</div></div>';
}

/* ==========================================================================
 * 工作日 vs 周末（V3·2026-11-15）
 * --------------------------------------------------------------------------
 * ★ 为什么不画两条 24 小时曲线：工作日和周末各自全天都记满 1440 分钟，
 *   总量曲线是两条完全重合的平线，等于没画。有区分度的是「分类怎么挪」——
 *   实测赚钱营生工作日日均 2.9h、周末 0.6h（×0.2）；
 *   放松娱乐周末 1.7h、工作日 1.0h（×1.7）。这才是「周末去哪了」的答案。
 * ★ 口径：日均 = 该分类在这类日子里的总分钟 / 这类日子的天数（有段的天）。
 *   分母不同（工作日 488 天、周末 196 天），所以必须先除再比，不能拿总量比。
 * ========================================================================== */
function tsSplitCard(d) {
  var wk = d.byHourWk || [], we = d.byHourWe || [];
  var dc = d.dayCount || {};
  if (!wk.length || !we.length || !dc.wk || !dc.we) return '';

  function tot(list, name) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].name !== name) continue;
      var s = 0, hrs = list[i].hours || [];
      for (var h = 0; h < hrs.length; h++) s += (Number(hrs[h]) || 0);
      return s;
    }
    return 0;
  }

  var rows = wk.map(function (c) {
    return { name: c.name, wk: tot(wk, c.name) / dc.wk, we: tot(we, c.name) / dc.we };
  }).filter(function (r) { return r.wk >= 1 || r.we >= 1; })
    .sort(function (a, b) { return (b.wk + b.we) - (a.wk + a.we); });
  if (!rows.length) return '';

  var peak = 1;
  rows.forEach(function (r) { if (r.wk > peak) peak = r.wk; if (r.we > peak) peak = r.we; });

  /* 找一个「最典型的差异」写在副标题里，让图能自己开口说话。
     ★ 周末直接归零的类必须单独挑：它的 we/wk = 0，log(0) 是 -Infinity，
       会永远霸占「倍数最大」的位置，把真正有倍数的类挤掉。
       而且「周末完全不做」本身就是最强的结论，值得单独说一句。 */
  var best = null;
  rows.forEach(function (r) {
    if (r.wk < 8 || r.we <= 0) return;
    var x = r.we / r.wk;
    if (!best || Math.abs(Math.log(x)) > Math.abs(Math.log(best.x))) best = { r: r, x: x };
  });
  var zero = null;
  rows.forEach(function (r) {
    if (r.wk >= 30 && r.we <= 0.5 && (!zero || r.wk > zero.wk)) zero = r;
  });

  var html = rows.map(function (r) {
    var x = r.wk >= 1 ? r.we / r.wk : null;
    var xt = x === null ? '—'
      : (x <= 0 ? '×0' : (x >= 10 ? '×' + Math.round(x) : '×' + x.toFixed(1)));
    return '<div class="ts-srow" title="' + esc(r.name) + ' · 工作日日均 ' +
      (r.wk / 60).toFixed(1) + ' 小时 · 周末日均 ' + (r.we / 60).toFixed(1) + ' 小时">' +
      '<span class="ts-sname">' + esc(r.name) + '</span>' +
      '<span class="ts-scell"><span class="ts-strack">' +
        '<i style="width:' + (r.wk / peak * 100).toFixed(1) + '%"></i></span>' +
        '<b>' + (r.wk / 60).toFixed(1) + '</b></span>' +
      '<span class="ts-scell we"><span class="ts-strack">' +
        '<i style="width:' + (r.we / peak * 100).toFixed(1) + '%"></i></span>' +
        '<b>' + (r.we / 60).toFixed(1) + '</b></span>' +
      '<span class="ts-sx">' + xt + '</span></div>';
  }).join('');

  var sub = '按有记录的天算日均（工作日 ' + dc.wk + ' 天 / 周末 ' + dc.we + ' 天）· 单位小时';
  if (zero) {
    sub += ' · ' + zero.name + ' 工作日日均 ' + (zero.wk / 60).toFixed(1) + ' 小时，周末几乎没有';
  } else if (best) {
    sub += ' · ' + best.r.name + ' 周末是工作日的 ' + (best.x >= 10
      ? Math.round(best.x) + ' 倍' : best.x.toFixed(1) + ' 倍');
  }

  return '<div class="chart-card ts-wide"><h4>工作日 vs 周末</h4>' +
    '<div class="csub">' + esc(sub) + '</div>' +
    '<div class="ts-shead"><span></span><span>工作日</span><span>周末</span><span>倍数</span></div>' +
    '<div class="ts-split">' + html + '</div></div>';
}

/* ==========================================================================
 * 时间颗粒度（V3）
 * --------------------------------------------------------------------------
 * ★ 这块回答两个问题：「我的时间被切得多碎」「哪类事必须留整块」。
 *   实测全量 7141 段：中位 65 分钟、p10 15、p90 387，
 *   7 个桶的分布是 10.5/15.8/21.9/17.6/12.6/17.0/4.6 —— 相当均匀，有信息量。
 * ★ 为什么不用平均段长：均值会被「睡觉 8 小时」和「1 分钟的记录」两头拽，
 *   所以主指标一律用中位数，桶分布用占比。
 * ========================================================================== */
function tsGrainCard(d) {
  var g = d.segGrain || [];
  var s = d.segStat || {};
  if (!g.length || !s.n) return '';

  var gmax = 1;
  g.forEach(function (b) { if (b.n > gmax) gmax = b.n; });

  var ghtml = g.map(function (b) {
    return '<div class="ts-grow" title="' + esc(b.label) + '：' + b.n + ' 段，占 ' + b.pct + '%">' +
      '<span class="ts-glabel">' + esc(b.label) + '</span>' +
      '<span class="ts-gtrack"><i style="width:' + (b.n / gmax * 100).toFixed(1) + '%"></i></span>' +
      '<span class="ts-gpct">' + b.pct + '%</span></div>';
  }).join('');

  /* 分类中位段长：只留有 5 段以上的类，否则中位数没有意义 */
  var cats = (d.byCat || []).filter(function (c) { return c.count >= 5 && c.medLen > 0; })
    .slice().sort(function (a, b) { return b.medLen - a.medLen; });
  var cmax = 1;
  cats.forEach(function (c) { if (c.medLen > cmax) cmax = c.medLen; });

  var ci = Object.create(null);
  (d.byCat || []).forEach(function (c, i) { ci[c.name] = i % TS_COLORS.length; });

  var chtml = cats.map(function (c) {
    return '<div class="ts-grow" title="' + esc(c.name) + ' · 共 ' + c.count + ' 段 · 中位 ' +
      c.medLen + ' 分钟 · p90 ' + c.p90Len + ' 分钟 · 其中 ' + c.longRatio + '% 是 2 小时以上的长段">' +
      '<span class="ts-glabel">' + esc(c.name) + '</span>' +
      '<span class="ts-gtrack cat"><i style="width:' + (c.medLen / cmax * 100).toFixed(1) +
        '%;background:' + TS_COLORS[ci[c.name] === undefined ? 8 : ci[c.name]] + '"></i></span>' +
      '<span class="ts-gpct">' + c.medLen + '分</span></div>';
  }).join('');

  return '<div class="chart-card ts-wide"><h4>时间颗粒度</h4>' +
    '<div class="csub">共 ' + s.n + ' 段 · 中位 ' + s.p50 + ' 分钟 · 平均 ' + s.avgLen +
      ' 分钟 · p10 ' + s.p10 + ' / p90 ' + s.p90 + ' 分钟</div>' +
    '<div class="ts-gsplit">' +
      '<div class="ts-gcol"><h5>每段时长分布</h5>' + ghtml + '</div>' +
      '<div class="ts-gcol"><h5>各类事的中位段长</h5>' +
        (chtml || '<div class="ts-gnone">这个区间没有足够的样本</div>') + '</div>' +
    '</div></div>';
}

/* ==========================================================================
 * 价值标签（V3）
 * --------------------------------------------------------------------------
 * ★ 标签是段上的 t 数组（能量增益 / 高价值投资 / 低价值消耗 …），
 *   一段可能挂 2 个标签，所以这里所有分钟数都是「标签口径」——
 *   可以看构成占比，绝不能和总时长相加。脚注里写明了这一点。
 * ★ 数据断档已修复（2026-11-16 实测）：2026-08 曾只到 35%、2026-09~11 是 0，
 *   11-16 复查时整段历史已被回填 —— 全量 6799/7159 段带标签（95.0%），
 *   逐月 2026-07 起 86~98%，8 种标签全在。覆盖率仍印在副标题上，
 *   无标签时整块不出现、由脚注解释，因为短区间（如某周完全没打标签）仍可能为空。
 * ========================================================================== */
function tsTagCard(d) {
  var tags = d.byTag || [];
  var ti = d.tagInfo || {};
  /* 没标签就整块不出现 —— 留一张只有一行字的空卡在那里，比不显示更碍眼。
     「为什么没有」由 tsNote 统一解释。 */
  if (!tags.length) return '';

  var total = 0;
  tags.forEach(function (t) { total += t.minutes; });
  if (!(total > 0)) return '';

  var tmax = tags[0].minutes || 1;

  /* 语义色：刻意不复用分类色板 —— 这两组含义是反的，同色会误导。
     ★ 「能量增益」不能用 var(--brand)：ink 主题下 --brand 是蓝色，
       会和高价值投资的 #2F6FA8 撞成一片，两个完全相反的概念看着一样。
       所以这里写死一个明暗都清楚的青绿。 */
  var FIX = {
    '能量增益': '#2F9E77', '高价值投资': '#2F6FA8', '健康维护': '#6E9E3E',
    '情感充电': '#B4557E', '社交经营': '#6B5B95', '日常必需': '#8C97A5',
    '能量消耗': '#C8892B', '低价值消耗': '#C3272B'
  };

  var html = tags.map(function (t) {
    var p = tsPct(t.minutes, total);
    return '<div class="ts-grow" title="' + esc(t.name) + '：' + tsH(t.minutes) + ' 小时（标签口径）· ' +
      t.count + ' 段">' +
      '<span class="ts-glabel">' + esc(t.name) + '</span>' +
      '<span class="ts-gtrack"><i style="width:' + (t.minutes / tmax * 100).toFixed(1) +
        '%;background:' + (FIX[t.name] || 'var(--brand)') + '"></i></span>' +
      '<span class="ts-gpct">' + p + '%</span></div>';
  }).join('');

  var sub = '';
  if (ti.taggedSegs && ti.totalSegs) {
    sub = '有标签的段 ' + ti.taggedSegs + ' / ' + ti.totalSegs +
      '（' + tsPct(ti.taggedSegs, ti.totalSegs) + '%）';
  }
  if (ti.from && ti.to) sub += (sub ? ' · 标签覆盖 ' : '标签覆盖 ') + ti.from + ' ~ ' + ti.to;

  return '<div class="chart-card ts-wide"><h4>价值标签</h4>' +
    '<div class="csub">' + esc(sub) + '</div>' +
    '<div class="ts-gsplit one">' +
      '<div class="ts-gcol"><h5>标签构成（标签口径，一段多标签会重复计）</h5>' + html + '</div>' +
    '</div></div>';
}
