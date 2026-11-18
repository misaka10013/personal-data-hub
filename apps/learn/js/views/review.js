/* ============================================================
   视图 · 每周复盘
   ------------------------------------------------------------
   四格模型学 workspace-ref：保持 / 问题 / 尝试 / 下周预案
   按「周一日期」作为主键（一周一条），历史可回看。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router, Store = root.Store;

  var FIELDS = [
    { key: 'keep', label: '✅ 保持', ph: '这周什么做法有效，下周继续' },
    { key: 'problem', label: '⚠️ 问题', ph: '这周卡在哪、什么没做到' },
    { key: 'try', label: '🧪 尝试', ph: '试了什么新办法，效果如何' },
    { key: 'next', label: '🎯 下周预案', ph: '下周具体打算怎么做' }
  ];

  var S = { week: null };   /* null = 当前周 */

  /* ============================================================
     按需补明细（2026-10-27 第五批）
     ------------------------------------------------------------
     /learn/boot 现在只带「今天」的复习明细，而本页的「本周薄弱标签」
     要逐条看每题的 tags 与结果 —— 所以要看的那一周得有明细在手。
     按「所选周离今天多远」补：看本周只补 7 天，回看三个月前才补 90+ 天，
     不为此一次拉全 400 天。

     ⚠️ 失败必须置标记，否则 Router.load() 会再次进这个函数 → 死循环刷新。
     ⚠️ 失败后数字仍然是对的（n/正确率/时长/活跃天数都走日汇总），
        只是「薄弱标签」空着 —— 这比反复弹一个加载失败要安静得多。
     ============================================================ */
  var DETAIL_LOADING = false;
  var DETAIL_FAILED = false;

  function gateDetail(box) {
    var need = Math.min(400, U.diffDays(S.week || U.mondayOf(DB.TODAY), DB.TODAY) + 7);
    if (Store.reviewDays() >= need || DETAIL_FAILED) return true;
    box.appendChild(U.el('h1', 'page-title', '📝 每周复盘'));
    box.appendChild(U.el('div', 'hint', '正在读取这一周的复习明细…'));
    if (DETAIL_LOADING) return false;
    DETAIL_LOADING = true;
    Store.ensureReviews(need).then(function () {
      DETAIL_LOADING = false; Router.load();
    }).catch(function () {
      DETAIL_LOADING = false; DETAIL_FAILED = true; Router.load();
    });
    return false;
  }

  function render(box) {
    if (!gateDetail(box)) return;
    var thisMon = U.mondayOf(DB.TODAY);
    if (!S.week) S.week = thisMon;

    /* 可选的周列表：当前周 + 已有记录的周 */
    var weeks = [thisMon];
    Object.keys(DB.WEEKLY).forEach(function (w) { if (weeks.indexOf(w) < 0) weeks.push(w); });
    weeks.sort(function (a, b) { return a < b ? 1 : -1; });   /* 近的在前 */

    if (weeks.indexOf(S.week) < 0) S.week = thisMon;

    box.appendChild(U.el('h1', 'page-title', '📝 每周复盘'));
    box.appendChild(U.el('p', 'page-subtitle',
      '四格法：保持 / 问题 / 尝试 / 下周预案　·　一周一条，按周一日期归档'));

    /* 周选择器 */
    var chips = U.el('div', 'chip-row');
    chips.style.marginBottom = 'var(--space-5)';
    weeks.forEach(function (w, i) {
      var label = (i === 0 && w === thisMon) ? '本周（' + U.fmtDate(w) + ' 起）' : U.fmtDate(w) + ' 起';
      var ch = U.el('span', 'chip' + (w === S.week ? ' on' : ''), label);
      ch.onclick = function () { S.week = w; Router.load(); };
      chips.appendChild(ch);
    });
    box.appendChild(chips);

    var rec = DB.WEEKLY[S.week] || { weekStart: S.week, keep: '', problem: '', try: '', next: '' };
    var isThisWeek = (S.week === thisMon);

    /* 本周数据回顾（自动算的，帮你知道该复盘什么） */
    var stats = weekRangeStats(S.week);
    var c0 = U.el('section', 'card');
    c0.innerHTML = '<h2>本周数据</h2><p class="meta">自动算好的数字 —— 写复盘前先看一眼，比凭感觉准</p>';
    var strip = U.el('div', 'stat-strip');
    strip.style.marginBottom = '0';
    strip.innerHTML =
      '<div class="cell"><span>练习题数</span><b>' + stats.n + '</b></div>' +
      '<div class="cell"><span>正确率</span><b>' + U.pct(stats.acc) + '%</b></div>' +
      '<div class="cell"><span>投入时长</span><b>' + stats.minutes + ' 分</b></div>' +
      '<div class="cell"><span>有学习的天数</span><b>' + stats.activeDays + ' / ' + stats.days + '</b></div>';
    c0.appendChild(strip);
    /* 最薄弱的知识点（本周） */
    if (stats.weakTags.length) {
      c0.appendChild(U.el('div', 'hint', '本周错误率最高的知识点：' +
        stats.weakTags.slice(0, 4).map(function (t) {
          return '<b>' + U.esc(t.tag) + '</b>（' + U.pct(t.rate) + '%，' + t.wrong + '/' + t.n + '）';
        }).join('、') + ' —— 下周预案可以针对它。'));
    }
    if (!isThisWeek) {
      c0.appendChild(U.el('div', 'hint-inline', '（这是历史周，显示的是当周的数据）'));
    }
    box.appendChild(c0);

    /* 四格表单 */
    var c = U.el('section', 'card');
    c.innerHTML = '<h2>' + (isThisWeek ? '本周复盘（' + S.week + ' 起）' : '复盘 · ' + S.week + ' 起') + '</h2>';
    var f = U.el('div');
    FIELDS.forEach(function (fd) {
      f.innerHTML += '<div class="field"><label>' + fd.label + '</label>' +
        '<textarea class="textarea" id="w_' + fd.key + '" rows="2" placeholder="' + U.attr(fd.ph) + '">' +
        U.esc(rec[fd.key] || '') + '</textarea></div>';
    });
    c.appendChild(f);

    var acts = U.el('div', 'btn-row');
    var save = U.el('button', 'btn btn-primary', '保存复盘');
    save.onclick = function () {
      var o = { weekStart: S.week };
      FIELDS.forEach(function (fd) { o[fd.key] = U.$('w_' + fd.key).value.trim(); });
      var empty = FIELDS.every(function (fd) { return !o[fd.key]; });
      if (empty) { U.toast('四格都空着，没什么可存的'); return; }
      /* 真实页面：走 Store 落库（先改内存再写，失败回滚 + 报错提示由 afterWrite 统一给） */
      Store.saveWeekly(S.week, o);
      Router.load();
    };
    acts.appendChild(save);

    var copy = U.el('button', 'btn btn-ghost', '生成文本');
    copy.onclick = function () { showText(rec); };
    acts.appendChild(copy);

    if (DB.WEEKLY[S.week]) {
      var del = U.el('button', 'btn btn-danger', '删除这条');
      del.onclick = function () {
        if (!confirm('清空 ' + S.week + ' 起的复盘记录？\n\n（后端没有「删」。一周一条、覆盖写；\n要清空就把四个格子留白再保存一次。）')) return;
        /* ⚠️ 这里不假装落库成功：后端确实没有删除接口（一周一条、幂等覆盖）。
           所以只是把表单清空，用户点「保存」才会真的把空内容写上去。 */
        Store.delWeekly(S.week);
        Router.load();
      };
      acts.appendChild(del);
    }
    c.appendChild(acts);
    box.appendChild(c);

    /* 历史复盘 */
    var hist = Object.keys(DB.WEEKLY).sort(function (a, b) { return a < b ? 1 : -1; });
    if (hist.length) {
      var ch2 = U.el('section', 'card');
      ch2.innerHTML = '<h2>历史复盘</h2>';
      hist.forEach(function (w) {
        var r = DB.WEEKLY[w];
        var d = U.el('div');
        d.style.cssText = 'padding:12px 0;border-bottom:1px dashed var(--border-soft)';
        d.innerHTML = '<b style="font-size:var(--fs-small)">' + U.fmtDate(w) + ' 起</b>' +
          FIELDS.map(function (fd) {
            return r[fd.key] ? '<div class="hint-inline" style="margin-top:5px"><b>' + fd.label + '：</b>' + U.esc(r[fd.key]) + '</div>' : '';
          }).join('');
        ch2.appendChild(d);
      });
      box.appendChild(ch2);
    }
  }

  /* 某一周的统计（支持指定的周一） */
  function weekRangeStats(mon) {
    var end = U.addDays(mon, 6);
    var today = DB.TODAY;
    var realEnd = end > today ? today : end;
    var days = U.diffDays(mon, realEnd) + 1;
    /* 按天的数字走 DB.rangeAgg（日汇总 + 今天明细）。
       ⚠️ 不能再用 REVIEWS.filter 数本周 —— 明细默认只装今天，
          那样「本周做了几题」会直接变成 0，而界面看起来像「这周没学」。 */
    var agg = DB.rangeAgg(mon, realEnd);

    /* 薄弱标签**必须逐条**（要看每题 tags 与结果），只有明细覆盖本周时才有值。
       本页进入时会先 ensureReviews，正常情况下是满的；拉失败就留空，
       不拿空数组假装「本周没有薄弱点」。 */
    var rs = DB.REVIEWS.filter(function (r) {
      var d = r.timestamp.slice(0, 10);
      return d >= mon && d <= realEnd;
    });
    var byTag = {};
    rs.forEach(function (r) {
      var hit = DB.findItem(r.itemId);
      if (!hit) return;
      (hit.item.tags || []).forEach(function (t) {
        byTag[t] = byTag[t] || { tag: t, n: 0, wrong: 0 };
        byTag[t].n++;
        if (r.result === 'wrong' || r.result === 'forgot' || r.result === 'skipped') byTag[t].wrong++;
      });
    });
    var weak = Object.keys(byTag).map(function (k) {
      var v = byTag[k]; v.rate = v.n ? v.wrong / v.n : 0; return v;
    }).filter(function (v) { return v.n >= 2; }).sort(function (a, b) { return b.rate - a.rate; });

    return {
      n: agg.n, acc: agg.n ? agg.right / agg.n : 0,
      minutes: Math.round(agg.ms / 60000), days: days,
      activeDays: agg.activeDays, weakTags: weak
    };
  }

  /* 生成可复制的文本（学 workspace-ref 的 buildReportText） */
  function showText(rec) {
    var s = weekRangeStats(S.week);
    var lines = ['# 学习周报 · ' + S.week + ' 起', ''];
    lines.push('## 数据');
    lines.push('- 练习题数：' + s.n);
    lines.push('- 正确率：' + U.pct(s.acc) + '%');
    lines.push('- 投入时长：' + s.minutes + ' 分钟');
    lines.push('- 有学习的天数：' + s.activeDays + ' / ' + s.days);
    if (s.weakTags.length) {
      lines.push('- 最薄弱知识点：' + s.weakTags.slice(0, 3).map(function (t) { return t.tag + '(' + U.pct(t.rate) + '%)'; }).join('、'));
    }
    lines.push('');
    lines.push('## 复盘');
    FIELDS.forEach(function (fd) { lines.push('- ' + fd.label + '：' + (rec[fd.key] || '—')); });
    var text = lines.join('\n');

    var m = U.modal({ title: '周报文本' });
    var ta = U.el('textarea', 'textarea mono');
    ta.rows = 14;
    ta.value = text;
    m.body.appendChild(ta);
    m.foot.innerHTML = '<span class="sp"></span>';
    var cp = U.el('button', 'btn btn-primary', '复制');
    cp.onclick = function () {
      ta.select();
      try {
        document.execCommand('copy');
        U.toast('已复制到剪贴板');
      } catch (e) {
        U.toast('复制失败，请手动选中复制');
      }
    };
    m.foot.appendChild(cp);
  }

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.review = { title: '每周复盘', render: render };
})(window);
