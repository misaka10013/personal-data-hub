/* ============================================================
   视图 · 学习统计
   ------------------------------------------------------------
   全部是**确定性聚合**（从 reviews 事件流算），不引入任何 AI。
   可借鉴点（学 workspace-ref）：手写 SVG 柱状图、同口径环比、热力图。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router;

  var TYPE_NAME = { memory: '记忆题', choice: '选择题', fill: '填空题' };
  var RANGE = { days: 30 };   /* 投入时间统计的观察窗口 */

  /* 笔记汇总的展开量（2026-10-27 加）——
     全库 1135 条笔记如果一次全渲染，每条还要过一遍 U.md，DOM 直接几万个节点，
     页面长到滑不到底。默认只放最近 20 条，点一次多放 60 条。 */
  var NOTE_SHOWN = 20;
  var NOTE_STEP = 60;

  /* ============================================================
     统计原料的"体检"
     ------------------------------------------------------------
     为什么要有这块：用户问「用半年一年后这些统计还在吗」——
     查清后的事实是**数据不会丢，但前端会先算不动**。
     2026-10-27 的处置（分两层，不是简单调大上限）：
       · 明细 learn_reviews 只增不减 → 逐条翻页拉全（不再是「一次拉 2000 条」，
         那是会**静默算小**的，实测两天就撞顶）
       · 新增 learn_daily 日汇总（每天每项目一行）→ 统计的长期归宿，
         一年也就几百行，不受事件总量影响
     ⚠️ 下面的阈值只是「逐条这条路开始吃力」的提示，不触发就一个字都不显示，
        平时不打扰：
       · truncated   ：窗口内超过硬上限，逐条统计会偏小（此时以日汇总为准）
       · count ≥ 6000：逐条拉取开始变重（请求次数与耗时都会涨）
       · ms ≥ 1500   ：光是读事件流就超过 1.5 秒，体感明显变慢
     ============================================================ */
  var B_TRIGGER = { count: 6000, ms: 1500 };

  function revHealth() {
    var m = (root.Store && root.Store.revMeta) ? root.Store.revMeta() : null;
    if (!m || !m.count) return { level: 0, text: '' };
    if (m.truncated) {
      /* ⚠️ 这里用 <b> 不用 markdown 的 `**` —— 这段是直接塞 innerHTML 的，
         写星号会原样显示出来（今天已经栽过一次，见 LEARN.md「界面文案别写星号」） */
      return { level: 2, text: '⚠️ 窗口内答题记录超过 <b>' + m.max + ' 条</b>，本次只读到最近那部分，' +
        '更早的没进逐条统计（数字会偏小）。日汇总层仍完整 —— 以带「日汇总」标记的数字为准。' };
    }
    if (m.count >= B_TRIGGER.count) {
      return { level: 1, text: '逐条统计的原料已经有 ' + m.count + ' 条（' + m.pages +
        ' 次请求 / ' + m.ms + 'ms）。日常这些数字只是看着多，真正该看的是日汇总那一层；' +
        '等明细涨到 ' + m.max + ' 条时逐条统计会开始偏小。' };
    }
    if (m.ms >= B_TRIGGER.ms) {
      return { level: 1, text: '这次读答题记录花了 ' + m.ms + 'ms（' + m.count + ' 条 / ' + m.pages +
        ' 次请求）—— 体感开始变慢，日汇总层就是为这件事准备的。' };
    }
    return { level: 0, text: '' };
  }

  /* ============================================================
     明细闸门（2026-10-27 第五批）
     ------------------------------------------------------------
     /learn/boot 现在只带「今天」的复习明细（省掉 630KB / 1.3 秒，
     也不再随年份增长），而这一页有十几个统计是**逐条**算的
     （保持曲线、遗忘恢复率、首次正确率、会话分析…），日汇总顶不了。
     所以进这一页时先把明细拉全。

     ⚠️ 这是有意的取舍：统计页是「偶尔看」的页面，让它承担这次等待，
        换首页与练习页永远不用等。
     ⚠️ 拉失败**不能白屏**：如实说「本次统计只含今天」，让人知道数字为什么
        不完整 —— 给一堆 0 比报错更难查。
     ⚠️ 同一会话只拉一次：ensureReviews 内部幂等，这里只防重渲染时重复发起。
     ============================================================ */
  var DETAIL_LOADING = false;
  var DETAIL_ERROR = '';

  function gateDetail(box) {
    var days = (root.Store && root.Store.reviewDays) ? root.Store.reviewDays() : 0;
    if (days >= 400 || DETAIL_ERROR) return true;
    box.appendChild(U.el('h1', 'page-title', '📈 学习统计'));
    if (DETAIL_LOADING) {
      box.appendChild(U.el('div', 'hint', '正在读取完整复习明细…'));
      return false;
    }
    DETAIL_LOADING = true;
    var c = U.el('section', 'card');
    c.innerHTML = '<h2>⏳ 正在读取完整复习明细…</h2>' +
      '<p class="meta">明细只在看统计时才加载 —— 平时开页面不等它。' +
      '第一次约 1~3 秒，同一会话内只拉一次。</p>';
    box.appendChild(c);
    root.Store.ensureReviews(400).then(function () {
      DETAIL_LOADING = false;
      root.Router.load();
    }).catch(function (e) {
      DETAIL_LOADING = false;
      DETAIL_ERROR = (e && e.message) || '读取失败';
      root.Router.load();
    });
    return false;
  }

  function render(box) {
    if (!gateDetail(box)) return;
    box.appendChild(U.el('h1', 'page-title', '📈 学习统计'));
    box.appendChild(U.el('p', 'page-subtitle', '全部从复习事件流聚合得出 —— 没有 AI，只是算数'));
    if (DETAIL_ERROR) {
      var errBar = U.el('div', 'hint');
      errBar.style.cssText = 'background:var(--bg-warn);border-radius:var(--radius-md);padding:10px 14px;margin-bottom:var(--space-5)';
      errBar.innerHTML = '<b>⚠️ 完整复习明细没读到</b>（' + U.esc(DETAIL_ERROR) + '）—— ' +
        '下面用到逐条明细的图（保持曲线、恢复率、首次正确率、会话）会偏小或为 0，' +
        '按天的数字不受影响（读的是日汇总）。刷新本页可重试。';
      box.appendChild(errBar);
    }
    /* 平时不显示；只有上面三个阈值触发时才出现 */
    var h = revHealth();
    if (h.level) {
      var bar = U.el('div', h.level === 2 ? 'stat-line' : 'hint');
      bar.id = 'revHealth';
      if (h.level === 2) {
        bar.style.cssText = 'background:var(--bg-warn);border-radius:var(--radius-md);padding:10px 14px;margin-bottom:var(--space-5)';
      }
      bar.innerHTML = '<span>' + h.text + '</span>';
      box.appendChild(bar);
    }

    /* ============================================================
       一、投入时间（用户 2026-10-16 要求）
       ============================================================ */
    var t = DB.timeStats(RANGE.days);
    var c1 = U.el('section', 'card');
    c1.innerHTML = '<h2>⏱ 学习投入时间</h2>' +
      '<p class="meta">近 ' + RANGE.days + ' 天 · 时长来自每题的作答耗时累加（不含读笔记、思考的时间）</p>';

    var cards = U.el('div', 'stat-cards');
    /* ⚠️ 一律用 U.dur：不足一分钟显示「45 秒」，整数分钟不会显示成「5.0 分钟」。
       原来直接拼 `${minutes} 分钟` → 40 秒的投入显示成「0 分钟」或「1 分钟」，
       用户 2026-10-17 看到「每次练习平均 0 分钟」当场就怀疑整个统计页。 */
    cards.appendChild(statCard('⏱', '总投入', U.dur(t.ms), 'var(--bg-warn)'));
    cards.appendChild(statCard('📅', '有学习的天数', t.activeDays + ' / ' + t.days, 'var(--bg-success)'));
    cards.appendChild(statCard('⚡', '活跃日均', U.dur(t.avgMsPerActiveDay), 'var(--bg-accent)'));
    cards.appendChild(statCard('🎯', '每题平均', U.dur(t.avgSecPerItem * 1000), '#EFE7F8'));
    c1.appendChild(cards);

    var two = U.el('div', 'grid c2');
    /* ⚠️ 行里第 3 个元素是**占比条的数值**，必须和第 3 个参数（max）同单位 ——
        都传 ms。混了单位条形图会全错（我第一版就把行改成 ms、max 还是分钟）。 */
    two.appendChild(miniTable('按项目', t.byProject.map(function (x) {
      return [x.name, x.n + ' 题 · ' + U.dur(x.ms), x.ms];
    }), t.ms));
    two.appendChild(miniTable('按题型', t.byType.map(function (x) {
      return [TYPE_NAME[x.type] || x.type,
        x.n + ' 题 · 平均 ' + U.dur(x.avgMs) + ' · 正确率 ' + U.pct(x.acc) + '%', x.ms];
    }), t.ms));
    c1.appendChild(two);

    c1.appendChild(U.el('h2', null, '🕐 我一般什么时间学'));
    c1.appendChild(U.el('p', 'meta', '按作答时间的小时分布 —— 能看出你效率最高的时段'));
    c1.appendChild(hourBars(t.byHour));
    box.appendChild(c1);

    /* ============================================================
       一·2、每次练习的会话时长
       ------------------------------------------------------------
       为什么要看这个：总投入时长会被「练了很多次短的」稀释掉。
       真正反映习惯的是「坐下来一次能练多久」——太短说明没进入状态，
       太长说明分神或题太难。目标是 10~25 分钟一段。
       ============================================================ */
    var ss = DB.sessionStats();
    var cSess = U.el('section', 'card');
    cSess.innerHTML = '<h2>⌛ 每次坐下来能练多久</h2>' +
      '<p class="meta">按会话（sessionId）聚合 —— 只有一次练习 ≥2 题的才算一次会话</p>';
    var ssc = U.el('div', 'stat-cards');
    ssc.appendChild(statCard('🗂', '会话次数', ss.count + ' 次', 'var(--bg-accent)'));
    /* ⚠️ 用 U.dur 而不是 `avgMinutes + ' 分钟'`：一局 40 秒的练习显示「0 分钟」
       会让人以为统计坏了（用户 2026-10-17 就是被这个 + 另一个 bug 一起坑到的） */
    ssc.appendChild(statCard('⏳', '平均单次',
      U.dur(ss.avgMs != null ? ss.avgMs : ss.avgMinutes * 60000), 'var(--bg-success)'));
    ssc.appendChild(statCard('📈', '最长一次',
      U.dur(ss.maxMs != null ? ss.maxMs : ss.maxMinutes * 60000), 'var(--bg-warn)'));
    ssc.appendChild(statCard('🔢', '平均题数', ss.avgItems + ' 题', 'var(--bg-card-soft)'));
    cSess.appendChild(ssc);
    if (!ss.count) {
      cSess.appendChild(U.el('div', 'empty', '还没有成型的练习会话。去「开始练习」练一组就会有了。'));
    } else {
      cSess.appendChild(U.el('p', 'hint',
        ss.avgMinutes < 5
          ? '平均 ' + ss.avgMinutes + ' 分钟偏短 —— 碎片时间刷两题也算数，但记忆题效果依赖连续上下文，建议偶尔来一段 15 分钟以上的。'
          : (ss.avgMinutes > 40
            ? '平均 ' + ss.avgMinutes + ' 分钟偏长 —— 后半段效率通常会掉，可以拆成两段。'
            : '平均 ' + ss.avgMinutes + ' 分钟，处在比较舒服的区间（10~25 分钟一段效率最好）。')));
    }
    box.appendChild(cSess);

    /* ============================================================
       一·2b、在库停留（本机计时）
       ------------------------------------------------------------
       为什么单独一张卡：上面「投入时间」只算**作答耗时**，会严重低估实际情况 ——
       读笔记、想事情、挑下一组题都不计入。这里给的是**挂钟时间**，
       两者一对比就能回答「坐着的时间有多少真的变成了答题」。
       ⚠️ 只有本机数据（localStorage）：换设备 / 清缓存会归零，所以标题写明「本机」。
       ============================================================ */
    if (root.Dwell) {
      var todaySec = root.Dwell.today();
      var dw7 = root.Dwell.lastNDaysSec(7);
      /* 都用 DB.dayMs：今天走明细、历史走日汇总 —— 直接 filter REVIEWS 算 7 天，
         前 6 天会全是 0（明细只装了今天），而界面上看起来像「那几天没学」。 */
      var todayAnsMs = DB.dayMs(U.todayStr());
      var ratio = todaySec >= 60 ? Math.round(todayAnsMs / 1000 / todaySec * 100) : null;

      var cDwell = U.el('section', 'card');
      cDwell.innerHTML = '<h2>🖥 在库停留（本机计时）</h2>' +
        '<p class="meta">页面可见、且在动才算 —— 切到后台或停手 3 分钟自动停表。' +
        '只记这台设备，换设备 / 清缓存会归零（不写云库：事件流只放答题记录）。</p>';

      var dc = U.el('div', 'stat-cards');
      dc.appendChild(statCard('📅', '今天在库', U.dur(todaySec * 1000), 'var(--bg-warn)'));
      dc.appendChild(statCard('🗓', '近 7 天', U.dur(dw7 * 1000), 'var(--bg-success)'));
      dc.appendChild(statCard('🎯', '今天真正答题', U.dur(todayAnsMs), 'var(--bg-accent)'));
      dc.appendChild(statCard('📊', '答题占在库', ratio == null ? '—' : ratio + '%', 'var(--bg-card-soft)'));
      cDwell.appendChild(dc);

      /* 逐日明细：停留 vs 答题 并排，差额就是「翻了多久没做」
         ⚠️ 两个单位都换成 ms 再进 miniTable（它的第三列要同单位才能画占比条） */
      var rows = root.Dwell.series(7).map(function (x) {
        var am = DB.dayMs(x.day);
        return [x.day.slice(5), U.dur(x.sec * 1000) + ' / 答 ' + U.dur(am), x.sec * 1000];
      });
      var maxMs = rows.reduce(function (m, r) { return Math.max(m, r[2]); }, 0);
      if (maxMs > 0) cDwell.appendChild(miniTable('近 7 天：在库 / 其中答题', rows, maxMs));

      var judge;
      if (!todaySec) {
        judge = '今天还没攒到停留数据 —— 打开着这个页面就会开始计时。';
      } else if (todaySec < 300) {
        judge = '今天在库时间还短，比例先不当真，攒够几分钟再看。';
      } else if (ratio >= 60) {
        judge = '在库时间大部分都在答题，节奏很紧 —— 注意别把读笔记、想事情的时间省掉了（那部分才是长期收益）。';
      } else if (ratio >= 25) {
        judge = '四分之一以上在答题，其余花在翻题、读笔记上，属于正常范围。';
      } else {
        judge = '答题只占在库时间的一小部分，时间主要花在翻/挑/读上。如果这不是你想要的，从「今日台」直接开练能省掉挑题的时间。';
      }
      cDwell.appendChild(U.el('p', 'hint', judge));
      box.appendChild(cDwell);
    }

    /* ============================================================
       一·2c、数据层（2026-10-27 加）
       ------------------------------------------------------------
       明细（learn_reviews）和日汇总（learn_daily）是**两层**，分工不同：
         · 明细：每条答题一行，只增不减 —— FSRS 训练个人参数、看单题历史、导出都靠它。
         · 汇总：每 (天 × 项目) 一行 —— 统计读这一层，一年也就几百行。
       为什么必须分：实测活跃日约 250 条明细，一年就是几万条，前端不可能每次开页拉全。
       而汇总**只是缓存**，随时能从明细重算 —— 所以这里给一个「重建」按钮：
       发现数字对不上时点一下，不会丢任何数据（重建是覆盖写，幂等）。
       ============================================================ */
    (function () {
      var m = (root.Store && root.Store.revMeta) ? root.Store.revMeta() : null;
      var c = U.el('section', 'card');
      c.innerHTML = '<h2>🧱 数据层</h2>' +
        '<p class="meta">明细恒久保留（训练记忆模型要用它）；统计读日汇总，' +
        '汇总可以随时从明细重建 —— 重建不会丢任何数据。</p>';
      var box2 = U.el('div');
      box2.appendChild(U.el('div', 'hint-inline', '正在读取汇总状态…'));
      c.appendChild(box2);

      var btnWrap = U.el('div');
      btnWrap.style.marginTop = '10px';
      var btn = U.el('button', 'btn btn-ghost', '🔄 重建日汇总（近 400 天）');
      btn.type = 'button';
      var tip = U.el('span', 'hint-inline', '');
      tip.style.marginLeft = '10px';
      btnWrap.appendChild(btn);
      btnWrap.appendChild(tip);
      c.appendChild(btnWrap);

      /* 🩺 一致性自检：只读接口，必须人工触发 ——
         它要全量扫一遍明细（5 万条 = 50 页），塞进 boot 会把打开页面拖死。 */
      var hWrap = U.el('div');
      hWrap.style.marginTop = '10px';
      var hBtn = U.el('button', 'btn btn-ghost', '🩺 一致性自检');
      hBtn.type = 'button';
      var hTip = U.el('span', 'hint-inline', '');
      hTip.style.marginLeft = '10px';
      hWrap.appendChild(hBtn);
      hWrap.appendChild(hTip);
      c.appendChild(hWrap);
      var hBox = U.el('div');
      c.appendChild(hBox);

      hBtn.onclick = function () {
        hBtn.disabled = true;
        hTip.textContent = '正在核对（要扫一遍明细，等几秒）…';
        hBox.innerHTML = '';
        root.API.health().then(function (r) {
          hBtn.disabled = false;
          if (!r.ok) { hTip.textContent = '失败：' + (r.msg || '未知原因'); return; }
          hTip.textContent = '';
          var d = r.data || {};
          var cn = d.counts || {}, it = d.items || {}, rv = d.reviews || {}, dl = d.daily || {};
          var bad = [];
          if (it.dupRid) bad.push('题目 rid 重复 <b>' + it.dupRid + '</b> 条（' + (it.dupSample || []).join('、') + '）');
          if (it.noRid) bad.push('<b>' + it.noRid + '</b> 道题没有 rid —— 导入幂等会失效');
          if (rv.orphan) bad.push('孤儿事件 <b>' + rv.orphan + '</b> 条（题已被删、事件还在）');
          if (dl.diff) bad.push('汇总比明细少 <b>' + dl.diff + '</b> 条 —— 点上面的「重建日汇总」就能修');

          var lines = [
            ['项目 / 题目', cn.projects + ' / ' + cn.items],
            ['明细 / 汇总', cn.reviews + ' 条 / ' + cn.daily + ' 行'],
            ['汇总题量', dl.n + '（明细 ' + dl.detail + '，差 ' + dl.diff + '）'],
            ['事件日期', rv.minDay ? (rv.minDay + ' → ' + rv.maxDay + '（' + rv.days + ' 天有记录）') : '—'],
            ['重复 rid / 孤儿事件', it.dupRid + ' / ' + rv.orphan]
          ];
          var tbl = U.el('div');
          tbl.style.marginTop = '8px';
          lines.forEach(function (x) {
            var line = U.el('div');
            line.style.cssText = 'display:flex;justify-content:space-between;gap:12px;padding:6px 0;' +
              'border-bottom:1px dashed var(--border-soft);font-size:var(--fs-small)';
            line.innerHTML = '<span class="hint-inline">' + x[0] + '</span>' +
              '<span style="flex:none;font-weight:600">' + U.esc(String(x[1])) + '</span>';
            tbl.appendChild(line);
          });
          hBox.appendChild(tbl);
          hBox.appendChild(U.el('p', bad.length ? 'hint' : 'hint-inline',
            bad.length ? ('⚠️ ' + bad.join('<br>⚠️ ')) : '✅ 结构与计数都自洽：没有重复 rid、没有孤儿事件、汇总与明细一致。'));
        }).catch(function () {
          hBtn.disabled = false;
          hTip.textContent = '网络不可达，稍后再试';
        });
      };
      box.appendChild(c);

      function paint(info) {
        box2.innerHTML = '';
        var rows = [
          ['答题明细（逐条，只增不减）', m ? (m.count + ' 条') : '—'],
          ['本次读取', m ? (m.pages + ' 次请求 · ' + m.ms + 'ms') + (m.complete ? '' : ' · 已被截断') : '—'],
          ['日汇总（天 × 项目）', info ? (info.rows + ' 行 · 覆盖 ' + (info.days || 0) + ' 天') : '未知'],
          ['汇总时间范围', info && info.first ? (info.first + ' ~ ' + info.last) : '（还没有汇总数据）']
        ];
        var tbl = U.el('div');
        rows.forEach(function (r) {
          var line = U.el('div');
          line.style.cssText = 'display:flex;justify-content:space-between;gap:12px;padding:6px 0;' +
            'border-bottom:1px dashed var(--border-soft);font-size:var(--fs-small)';
          line.innerHTML = '<span class="hint-inline">' + U.esc(r[0]) + '</span>' +
            '<span style="flex:none;font-weight:600">' + U.esc(String(r[1])) + '</span>';
          tbl.appendChild(line);
        });
        box2.appendChild(tbl);
        if (info && !info.rows) {
          box2.appendChild(U.el('p', 'hint',
            '还没有日汇总 —— 点下面的按钮从明细算一次。之后每次复习都会自动累加，不用再点。'));
        }
      }
      paint(null);

      root.API.daily.list('', '', '').then(function (r) {
        if (!r.ok) { paint({ rows: 0 }); return; }
        var items = (r.data && r.data.items) || [];
        paint({
          rows: items.length,
          days: (function () {
            var s = {}; items.forEach(function (x) { s[x.day] = 1; }); return Object.keys(s).length;
          })(),
          first: items.length ? items[0].day : '',
          last: items.length ? items[items.length - 1].day : ''
        });
      }).catch(function () { paint({ rows: 0 }); });

      btn.onclick = function () {
        btn.disabled = true;
        tip.textContent = '正在从明细重算…';
        root.API.daily.rebuild('', '').then(function (r) {
          btn.disabled = false;
          if (!r.ok) { tip.textContent = '失败：' + (r.msg || '未知原因'); return; }
          var d = r.data || {};
          /* ⚠️ 「成功但一行都没写进去」必须说出来。2026-10-27 就是这种：
             接口 ok:true、rows:0，界面只显示「0 行」，看着像没数据，其实是写入全被拒。 */
          if (d.failed) {
            tip.textContent = '失败：' + d.failed + ' 行没写进去（' + (d.firstError || '原因未知') + '）';
            return;
          }
          if (!d.rows) {
            tip.textContent = '扫了 ' + d.reviews + ' 条明细，但没有可汇总的记录';
            return;
          }
          tip.textContent = '完成：扫 ' + d.reviews + ' 条明细 → ' + d.rows + ' 行汇总';
          setTimeout(function () { root.Router.load(); }, 900);
        }).catch(function () {
          btn.disabled = false;
          tip.textContent = '网络不可达，稍后再试';
        });
      };
    })();

    /* ============================================================
       一·3、越练越快了吗（同一道题第 1 次 vs 第 N 次的耗时）
       ============================================================ */
    var sp = DB.speedTrend(6);
    var spValid = sp.filter(function (x) { return x.n > 0; });
    var cSpeed = U.el('section', 'card');
    cSpeed.innerHTML = '<h2>⚡ 越练越快了吗</h2>' +
      '<p class="meta">同一道题<b>第几次</b>作答时的平均耗时 —— 变快＝真熟练了；一直不快＝还在硬想</p>';
    if (spValid.length < 2) {
      cSpeed.appendChild(U.el('div', 'empty', '同一道题至少要练过两次才能比较，再攒攒。'));
    } else {
      cSpeed.appendChild(secBars(spValid, null));
      var first = spValid[0], last = spValid[spValid.length - 1];
      var d = first.avgSec ? Math.round((1 - last.avgSec / first.avgSec) * 100) : 0;
      cSpeed.appendChild(U.el('p', 'hint',
        '第 1 次平均 <b>' + first.avgSec + ' 秒</b>，到 ' + last.label + ' 平均 <b>' + last.avgSec + ' 秒</b>。' +
        (d > 10
          ? '快了 <b>' + d + '%</b> —— 说明这些题在从「回忆」变成「认出」，是熟练化的正常曲线。'
          : (d < -10
            ? '反而慢了 ' + (-d) + '% —— 要么是后面的题更难，要么是做题时越来越谨慎（也说明前面的「快」可能不牢）。'
            : '基本持平 —— 题还不算熟，或者你的作答节奏本身就很稳。'))));
    }
    box.appendChild(cSpeed);

    /* ============================================================
       二、复习负载预报
       ============================================================ */
    var fc = DB.dueForecast(14);
    var c2 = U.el('section', 'card');
    c2.innerHTML = '<h2>📅 未来 14 天复习负载</h2>' +
      '<p class="meta">按各题到期日推算 —— 提前知道哪天会堆积，好安排时间</p>';
    c2.appendChild(forecastBars(fc));
    var totalDue = fc.reduce(function (s, x) { return s + x.n; }, 0);
    if (totalDue > 0) {
      var peak = fc.slice().sort(function (a, b) { return b.n - a.n; })[0];
      c2.appendChild(U.el('p', 'hint',
        '未来 14 天共 <b>' + totalDue + '</b> 题到期；最忙的是 <b>' + peak.date + '</b>（' + peak.n +
        ' 题，约 ' + Math.round(peak.n * Math.max(10, t.avgSecPerItem) / 60) + ' 分钟）。'));
    }
    box.appendChild(c2);

    /* ============================================================
       三、掌握度分布
       ============================================================ */
    var dist = DB.rDistribution();
    var c3 = U.el('section', 'card');
    c3.innerHTML = '<h2>📊 掌握度分布</h2>' +
      '<p class="meta">全部 ' + dist.total + ' 道题按当前 R（还记得的概率）分段 —— 一眼看清整体在什么水平</p>';
    c3.appendChild(distBars(dist.buckets, dist.total));
    box.appendChild(c3);

    /* ============================================================
       三·2、S（稳定度）分布：多少题真进了长期记忆
       ------------------------------------------------------------
       R 是「现在还记得的概率」，S 是「记忆能撑多久」。
       两者区别很重要：R 高可能只是刚看完，S 才说明扛得住时间。
       ============================================================ */
    var sd = DB.sDistribution();
    var cS = U.el('section', 'card');
    cS.innerHTML = '<h2>🔒 有多少题进了长期记忆（S 分布）</h2>' +
      '<p class="meta">S＝稳定度，FSRS 估计的「间隔多久后还记得的概率降到 90%」。' +
      'R 高只说明<b>此刻</b>记得，S 才说明<b>扛得住时间</b></p>';
    var sc = U.el('div', 'stat-cards');
    sc.appendChild(statCard('🔒', '长期记忆', sd.longTerm + ' 题', 'var(--bg-success)'));
    sc.appendChild(statCard('📊', '占比', U.pct(sd.longTermRate) + '%', 'var(--bg-accent)'));
    sc.appendChild(statCard('🌱', '还没练过', sd.unpracticed + ' 题', 'var(--bg-card-soft)'));
    sc.appendChild(statCard('🔥', '已练过', sd.practiced + ' 题', 'var(--bg-warn)'));
    cS.appendChild(sc);
    cS.appendChild(distBars(sd.buckets, sd.practiced,
      'S &gt; 30 天（右侧两根）才算真正沉下来，共 <b>' + sd.longTerm + '</b> 题。' +
      '左侧两根是「现在记得、过几天就忘」的状态 —— 这几根越长，说明你的复习还停在下限附近。'));
    box.appendChild(cS);

    /* ============================================================
       四、首次正确率 vs 总正确率
       ============================================================ */
    var ft = DB.firstTryStats();
    var c4 = U.el('section', 'card');
    c4.innerHTML = '<h2>🎯 首次正确率</h2>' +
      '<p class="meta">同一道题<b>第一次</b>遇到时的正确率 —— 比总正确率更诚实（总正确率会被反复练的熟题拉高）</p>';
    var cmp = U.el('div', 'stat-cards');
    cmp.appendChild(statCard('🥇', '首次正确率', U.pct(ft.firstAcc) + '%', 'var(--bg-success)'));
    cmp.appendChild(statCard('📉', '总体正确率', U.pct(ft.allAcc) + '%', 'var(--bg-accent)'));
    c4.appendChild(cmp);
    var gap = ft.allAcc - ft.firstAcc;
    c4.appendChild(U.el('p', 'hint',
      '首次 ' + U.pct(ft.firstAcc) + '%（' + ft.firstRight + '/' + ft.firstTotal + ' 题）' +
      ' vs 总体 ' + U.pct(ft.allAcc) + '%（共 ' + ft.allTotal + ' 次作答）。' +
      (gap > 0.05
        ? '差 <b>' + U.pct(gap) + '</b> 个百分点 —— 说明表观正确率有相当部分来自反复练过的熟题，新题的真实水平比数字低。'
        : '两者接近，说明你不是靠刷熟题撑正确率。')));
    box.appendChild(c4);

    /* ============================================================
       五、笔记有没有用（对照）
       ============================================================ */
    var ne = DB.noteEffect();
    var c5 = U.el('section', 'card');
    c5.innerHTML = '<h2>📝 笔记有没有用？</h2>' +
      '<p class="meta">按「这道题有没有写过笔记」分组对比正确率（按题去重）—— 用你自己的数据回答这个问题</p>';
    var nc = U.el('div', 'stat-cards');
    nc.appendChild(statCard('📝', '有笔记的题', U.pct(ne.withNote.acc) + '%', 'var(--bg-warn)'));
    nc.appendChild(statCard('⬜', '没笔记的题', U.pct(ne.withoutNote.acc) + '%', 'var(--bg-card-soft)'));
    var allItems = ne.withNote.items + ne.withoutNote.items;
    nc.appendChild(statCard('#️⃣', '笔记覆盖', allItems ? U.pct(ne.withNote.items / allItems) + '%' : '—', 'var(--bg-success)'));
    c5.appendChild(nc);
    var nd = ne.withNote.acc - ne.withoutNote.acc;
    c5.appendChild(U.el('p', 'hint',
      '有笔记 ' + ne.withNote.items + ' 题（练过 ' + ne.withNote.practiced + '），' +
      '没笔记 ' + ne.withoutNote.items + ' 题（练过 ' + ne.withoutNote.practiced + '）。　' +
      (ne.withNote.practiced < 3 || ne.withoutNote.practiced < 3
        ? '样本还太少，多练一段再看结论。'
        : (nd > 0.03
          ? '有笔记的题正确率<b>高 ' + U.pct(nd) + '</b> 个百分点 —— 记笔记对你有用。'
          : (nd < -0.03
            ? '有笔记的题正确率反而<b>低 ' + U.pct(-nd) + '</b> 个百分点 —— ' +
              '很可能是因为你把笔记留给了更难的题（相关不等于因果）。'
            : '两者差不多，暂时看不出差异。')))));
    box.appendChild(c5);

    /* ============================================================
       六、学习诚实度
       ============================================================ */
    var h = DB.honestyStats();
    var sg = DB.selfReportGap();
    var c6 = U.el('section', 'card');
    c6.innerHTML = '<h2>🪞 学习诚实度</h2>' +
      '<p class="meta">用来发现「看起来在学、其实没记住」—— 对自己诚实比数字好看重要</p>';
    var hc = U.el('div', 'stat-cards');
    hc.appendChild(statCard('⏭', '跳过率', U.pct(h.skipRate) + '%', 'var(--bg-card-soft)'));
    hc.appendChild(statCard('⚡', '速答率', U.pct(h.fastRate) + '%', 'var(--bg-warn)'));
    hc.appendChild(statCard('🤔', '自评偏差', U.pct(sg.rate) + '%', 'var(--bg-danger)'));
    c6.appendChild(hc);
    c6.appendChild(U.el('p', 'hint',
      '<b>跳过率</b> ' + U.pct(h.skipRate) + '%（' + h.skip + '/' + h.total + '）＝ 直接点跳过、没作答的比例。<br>' +
      '<b>速答率</b> ' + U.pct(h.fastRate) + '%（' + h.fast + '/' + h.total + '）＝ 耗时不足 4 秒的作答；太快通常意味着没认真想。<br>' +
      '<b>自评偏差</b> ' + U.pct(sg.rate) + '%（' + sg.thenForgot + '/' + sg.saidOk + '）＝ ' +
      '记忆题自评「记住了」但下次又「没记住」的比例。' +
      '<b>这个最该盯</b>：说明自评偏乐观，FSRS 会把间隔拉太长，反而害了自己。'));
    box.appendChild(c6);

    /* ============================================================
       七、遗忘曲线实况
       ============================================================ */
    var curve = DB.retentionCurve();
    var c7 = U.el('section', 'card');
    c7.innerHTML = '<h2>📉 遗忘曲线实况</h2>' +
      '<p class="meta">「距上次复习多少天后再次作答」的实际正确率 —— 用你自己的数据检验遗忘规律</p>';
    c7.appendChild(curveBars(curve));
    var valid = curve.filter(function (b) { return b.n >= 3; });
    if (valid.length >= 2) {
      var f0 = valid[0], f1 = valid[valid.length - 1];
      c7.appendChild(U.el('p', 'hint',
        '间隔 ' + f0.label + ' 时正确率 <b>' + U.pct(f0.acc) + '%</b>，到 ' + f1.label +
        ' 降到 <b>' + U.pct(f1.acc) + '%</b>。' +
        (f1.acc < f0.acc ? '　衰减符合遗忘规律 —— 现在的复习节奏有效。' : '　没有明显衰减，可能间隔还没拉开。')));
    }
    box.appendChild(c7);

    /* ============================================================
       七·2、答错之后有没有救回来
       ------------------------------------------------------------
       错题不可怕，错了之后一直错才可怕。
       这个指标专门看「一道题错了，下一次遇到能不能答对」。
       ============================================================ */
    var rc = DB.recoveryRate();
    var cRec = U.el('section', 'card');
    cRec.innerHTML = '<h2>🔁 答错之后救回来了吗</h2>' +
      '<p class="meta">一道题答错后，<b>下一次</b>遇到时答对的比例 —— 衡量「纠错」而不是「出错」</p>';
    var rcards = U.el('div', 'stat-cards');
    rcards.appendChild(statCard('✅', '恢复率', U.pct(rc.rate) + '%', 'var(--bg-success)'));
    rcards.appendChild(statCard('❌', '答错次数', rc.wrong + ' 次', 'var(--bg-danger)'));
    rcards.appendChild(statCard('🔧', '救回次数', rc.recovered + ' 次', 'var(--bg-accent)'));
    cRec.appendChild(rcards);
    cRec.appendChild(U.el('p', 'hint',
      rc.wrong < 5
        ? '错误次数还少，样本不够下结论。'
        : (rc.rate >= 0.7
          ? '恢复率 <b>' + U.pct(rc.rate) + '%</b> —— 错题基本都能在下一次收回来，纠错机制是有效的。'
          : (rc.rate >= 0.4
            ? '恢复率 <b>' + U.pct(rc.rate) + '%</b> —— 大约每 3 道错题能救回 2 道。' +
              '剩下救不回的，建议直接去「错题本」写一条笔记：光靠多练一遍通常救不回来。'
            : '恢复率只有 <b>' + U.pct(rc.rate) + '%</b> —— 错过的题下次还是错，说明问题不在「没记住」而在「没理解」。' +
              '这类题值得换一种记法（拆小、联想、或者干脆改题面）。'))));
    box.appendChild(cRec);

    /* ============================================================
       七·3、最难的 Top 10（D 最高 / 且 R 最低）
       ------------------------------------------------------------
       D 是 FSRS 的难度分（越高越难）。名单的作用不是「多练」，
       而是「这 10 道该换记法了」—— 反复硬背对高 D 的题收益极低。
       ============================================================ */
    var hard = DB.hardestItems(10);
    var cHard = U.el('section', 'card');
    cHard.innerHTML = '<h2>🧱 最难的 10 道题</h2>' +
      '<p class="meta">按 FSRS 的难度分 D 排序（同分看 R 低的靠前）—— 这张表不是让你多刷，' +
      '而是提醒：<b>这几道该换记法了</b></p>';
    if (!hard.length) {
      cHard.appendChild(U.el('div', 'empty', '还没有练过的题。'));
    } else {
      var ht = U.el('table', 'tbl');
      ht.innerHTML = '<tr><th style="width:44%">题目</th><th>项目</th>' +
        '<th class="num">难度 D</th><th class="num">当前 R</th><th class="num">练过</th>' +
        '<th class="num">错</th></tr>' +
        hard.map(function (x) {
          var i = x.item;
          return '<tr><td>' + U.esc(U.plain(i.front, 30)) + '</td>' +
            '<td class="hint-inline">' + U.esc(x.project.name) + '</td>' +
            '<td class="num" style="color:' + (i.d > 7 ? 'var(--danger)' : i.d > 5 ? 'var(--warn)' : 'inherit') + '">' +
              U.trimNum(i.d) + '</td>' +
            '<td class="num">' + U.pct(i.r) + '%</td>' +
            '<td class="num">' + i.reps + '</td><td class="num">' + i.lapses + '</td></tr>';
        }).join('');
      cHard.appendChild(ht);
      cHard.appendChild(U.el('p', 'hint',
        '判断标准：<b>D &gt; 7 且练过 ≥ 3 次仍不稳</b> 的题，继续刷基本是浪费时间。' +
        (hard.filter(function (x) { return x.item.d > 7 && x.item.reps >= 3; }).length
          ? '　你目前有 <b>' + hard.filter(function (x) { return x.item.d > 7 && x.item.reps >= 3; }).length +
            '</b> 道属于这类。'
          : '　暂时还没有这种「练了也不动」的题。')));
    }
    box.appendChild(cHard);

    /* ============================================================
       八、本周 vs 上周（同口径）
       ============================================================ */
    var ws = DB.weekStats();
    var c8 = U.el('section', 'card');
    c8.innerHTML = '<h2>📆 本周 vs 上周</h2>' +
      '<p class="meta">同口径对比：本周一至今（' + ws.days + ' 天） vs 上周同一段天数</p>';
    var strip = U.el('div', 'stat-strip');
    strip.style.marginBottom = '0';
    strip.innerHTML =
      cell('练习题数', ws.thisWeek.n, delta(ws.deltaN, '题')) +
      cell('正确率', U.pct(ws.thisWeek.acc) + '%', deltaPct(ws.deltaAcc)) +
      cell('投入时长', ws.thisWeek.minutes + ' 分', delta(ws.deltaMin, '分')) +
      cell('日均题数', U.trimNum(ws.thisWeek.n / ws.days), '上周 ' + U.trimNum(ws.lastWeek.n / ws.days));
    c8.appendChild(strip);
    box.appendChild(c8);

    /* ============================================================
       九、近 21 天节奏 + 热力图
       ============================================================ */
    var c9 = U.el('section', 'card');
    c9.innerHTML = '<h2>近 21 天节奏</h2><p class="meta">绿柱＝答对/记住，朱柱＝答错/没记住/跳过</p>';
    c9.appendChild(barChart(DB.dailySeries(21), 21));
    box.appendChild(c9);

    var c10 = U.el('section', 'card');
    c10.innerHTML = '<h2>近 12 周热力图</h2>';
    c10.appendChild(root.VIEWS.dashboard.heatGrid(12));
    box.appendChild(c10);

    /* ============================================================
       九·2、近 8 周趋势（比「本周 vs 上周」更长的视距）
       ------------------------------------------------------------
       为什么还要这个：「本周 vs 上周」只有两个点，噪声极大 ——
       你这周感冒了、出差了，就掉一半，看不出趋势。
       ============================================================ */
    var wt = DB.trendByWeeks(8);
    var cWk = U.el('section', 'card');
    cWk.innerHTML = '<h2>📈 近 8 周趋势</h2>' +
      '<p class="meta">绿柱＝当周练习题数，蓝色虚线＝当周正确率（顶＝100%，底＝0%）</p>';
    cWk.appendChild(weekTrendBars(wt));
    var activeWk = wt.filter(function (x) { return x.n > 0; });
    if (activeWk.length >= 2) {
      var half = Math.floor(activeWk.length / 2);
      var prevAvg = activeWk.slice(0, half).reduce(function (s, x) { return s + x.n; }, 0) / half;
      var lastAvg = activeWk.slice(half).reduce(function (s, x) { return s + x.n; }, 0) / (activeWk.length - half);
      cWk.appendChild(U.el('p', 'hint',
        '前 ' + half + ' 个有练习的周平均 <b>' + Math.round(prevAvg) + ' 题</b>，' +
        '后 ' + (activeWk.length - half) + ' 个周平均 <b>' + Math.round(lastAvg) + ' 题</b>。' +
        (lastAvg > prevAvg * 1.2
          ? '　量在涨，注意别让正确率跟着掉（对照蓝线）。'
          : (lastAvg < prevAvg * 0.8
            ? '　量在掉 —— 如果不是有意减负，检查一下是不是目标定太满了。'
            : '　量比较稳定，这是个好信号。'))));
    } else {
      cWk.appendChild(U.el('div', 'empty', '有练习记录的周还不够多。'));
    }
    box.appendChild(cWk);

    /* ============================================================
       十、薄弱排名 / 项目概览 / 笔记汇总
       ============================================================ */
    var tags = DB.tagStats();
    var c11 = U.el('section', 'card');
    c11.innerHTML = '<h2>按知识点的薄弱排名</h2>' +
      '<p class="meta">标签是你为「AI 判断知识点归属」埋的字段 —— 这里先用确定性聚合把它用起来</p>';
    if (!tags.length) {
      c11.appendChild(U.el('div', 'empty', '还没有足够的练习记录。'));
    } else {
      var tb = U.el('table', 'tbl');
      tb.innerHTML = '<tr><th>知识点 / 章节</th><th class="num">练习</th><th class="num">错误</th>' +
        '<th class="num">错误率</th><th style="width:24%">分布</th></tr>' +
        tags.slice(0, 14).map(function (x) {
          var lv = x.rate > .5 ? 'danger' : x.rate > .3 ? 'warn' : '';
          return '<tr><td>' + U.esc(x.tag) + '</td><td class="num">' + x.n + '</td>' +
            '<td class="num">' + x.wrong + '</td><td class="num">' + U.pct(x.rate) + '%</td>' +
            '<td><div class="bar thin"><i class="' + lv + '" style="width:' + U.pct(x.rate) + '%"></i></div></td></tr>';
        }).join('');
      c11.appendChild(tb);
    }
    box.appendChild(c11);

    /* ============================================================
       十·2、标签覆盖率
       ------------------------------------------------------------
       为什么统计「覆盖率」这种不性感的东西：
       标签是将来让 AI 定位「你哪个知识点弱」的唯一入口。
       覆盖率低 → AI 再聪明也只能说「你整体正确率 72%」，说不出所以然。
       ============================================================ */
    var tc = DB.tagCoverage();
    var cTag = U.el('section', 'card');
    cTag.innerHTML = '<h2>🏷 标签覆盖率</h2>' +
      '<p class="meta">标签是给未来 AI 用的索引 —— 覆盖率不到 100%，AI 就只能给笼统结论</p>';
    var tgc = U.el('div', 'stat-cards');
    tgc.appendChild(statCard('🏷', '覆盖', U.pct(tc.rate) + '%', 'var(--bg-success)'));
    tgc.appendChild(statCard('✅', '已打标签', tc.tagged + ' 题', 'var(--bg-accent)'));
    tgc.appendChild(statCard('⬜', '还没标签', tc.untagged + ' 题', 'var(--bg-card-soft)'));
    tgc.appendChild(statCard('#️⃣', '标签种类', tc.tagKinds + ' 个', 'var(--bg-warn)'));
    cTag.appendChild(tgc);
    cTag.appendChild(U.el('p', 'hint',
      tc.rate >= 1
        ? '全部 ' + tc.total + ' 道题都有标签。'
        : '还差 <b>' + tc.untagged + '</b> 道题没标签（覆盖 ' + U.pct(tc.rate) + '%）。' +
          '注意：<b>这道题没标签 ≠ 它不重要</b>，只是 AI 将来分析时会把它漏掉。' +
          '（原型阶段先看覆盖率这个数，批量打标签的工具以后再做。）'));
    if (tc.tags.length) {
      cTag.appendChild(miniTable('已有的标签（按题数）',
        tc.tags.slice(0, 12).map(function (x) { return [x.tag, x.n + ' 题', x.n]; }),
        tc.tags[0].n));
    }
    box.appendChild(cTag);

    var c12 = U.el('section', 'card');
    c12.innerHTML = '<h2>各项目概览</h2>';
    var t2 = U.el('table', 'tbl');
    t2.innerHTML = '<tr><th>项目</th><th class="num">题数</th><th class="num">笔记</th>' +
      '<th class="num">练习</th><th class="num">正确率</th><th class="num">平均掌握</th></tr>' +
      DB.PROJECTS.map(function (p) {
        /* ⚠️ 归档项目的题目没加载进内存（见 store.js 的 boot），
           任何 projectStats 都会算出 0 —— 而一行全是 0 会被读成「这个项目空了」。
           所以归档项目单独一行，只给后端的真实题数，并明确写「不参与统计」。 */
        if (p.status === 'archived') {
          return '<tr style="opacity:.55"><td>' + U.esc(p.name) +
            ' <span class="pill grey">已归档</span></td>' +
            '<td class="num">' + (p.total || 0) + '</td>' +
            '<td class="num" colspan="4">不参与统计</td></tr>';
        }
        var st = DB.projectStats(p);
        return '<tr><td>' + U.esc(p.name) + '</td><td class="num">' + st.total + '</td>' +
          '<td class="num">' + st.notes + '</td><td class="num">' + st.reviews + '</td>' +
          '<td class="num">' + U.pct(st.acc) + '%</td><td class="num">' + U.pct(st.avgR) + '%</td></tr>';
      }).join('');
    c12.appendChild(t2);
    box.appendChild(c12);

    /* ============================================================
       十·3、导入题 vs 手写题
       ------------------------------------------------------------
       用户的题一部分是自己整理的，一部分是 AI 生成后导入的。
       这两类到底有没有差别 —— 值得用数据说话（如果 AI 出的题你也答不对，
       那大概率是题本身有问题，不是你不行）。
       ============================================================ */
    var se = DB.sourceEffect();
    var SRC = [
      { key: 'manual', name: '手写整理', ico: '✍️', bg: 'var(--bg-accent)' },
      { key: 'import', name: 'AI 导入', ico: '🤖', bg: 'var(--bg-warn)' },
      { key: 'sentence', name: '句子库同步', ico: '☆', bg: 'var(--bg-success)' }
    ];
    var cSrc = U.el('section', 'card');
    cSrc.innerHTML = '<h2>📥 导入题 vs 手写题</h2>' +
      '<p class="meta">按题目来源分组算正确率（按题先去重再平均，避免练得多的题刷高权重）</p>';
    var srcCards = U.el('div', 'stat-cards');
    var srcRows = SRC.map(function (s) {
      var v = se[s.key] || { items: 0, practiced: 0, acc: 0 };
      srcCards.appendChild(statCard(s.ico, s.name,
        v.practiced ? U.pct(v.acc) + '%' : '—', s.bg));
      return { name: s.name, v: v };
    });
    cSrc.appendChild(srcCards);
    var srcMax = Math.max(1, Math.max.apply(null, srcRows.map(function (r) { return r.v.items; })));
    cSrc.appendChild(miniTable('各来源的题量与练习覆盖', srcRows.map(function (r) {
      return [r.name,
        r.v.items + ' 题 · 练过 ' + r.v.practiced + ' 题' +
          (r.v.items ? '（' + U.pct(r.v.practiced / r.v.items) + '%）' : ''), r.v.items];
    }), srcMax));
    var m = se.manual, imp = se.import;
    if (m.practiced >= 3 && imp.practiced >= 3) {
      var diff = m.acc - imp.acc;
      cSrc.appendChild(U.el('p', 'hint',
        '手写题 ' + U.pct(m.acc) + '% vs 导入题 ' + U.pct(imp.acc) + '%。' +
        (diff > 0.05
          ? '手写题明显更高 —— 说明<b>自己整理一遍</b>这件事本身就在帮你记（生成效应）。'
          : (diff < -0.05
            ? '导入题反而更高 —— 有意思，可能因为 AI 导入的题口径更清楚、或者你手写的题故意挑的是难点。'
            : '两者基本持平 —— 说明对你来说「谁出的题」不影响掌握，题目质量都还行。'))));
    } else {
      cSrc.appendChild(U.el('p', 'hint', '其中一类练得太少，暂时比不出来。'));
    }
    box.appendChild(cSrc);

    var notes = [];
    DB.PROJECTS.forEach(function (p) {
      p.items.forEach(function (i) { if (i.note && i.note.trim()) notes.push({ item: i, project: p }); });
    });
    /* 最近的在前：笔记是拿来回顾的。1135 条按项目顺序排，等于最近写的永远沉在底部。 */
    notes.sort(function (a, b) {
      return String(b.item.lastReviewAt || '').localeCompare(String(a.item.lastReviewAt || ''));
    });

    var c13 = U.el('section', 'card');
    var shown = Math.min(NOTE_SHOWN, notes.length);
    c13.innerHTML = '<h2>📝 笔记汇总 <span class="pill grey">' + notes.length + ' 条</span></h2>' +
      '<p class="meta">按最近复习排序，先显示 ' + shown + ' 条 —— ' +
      '一次全渲染会让页面长到没法滑（每条都要过 Markdown）。' +
      '要改某条笔记，去「项目 → 题库 → 编辑题库」改。</p>';

    if (!notes.length) {
      c13.appendChild(U.el('div', 'empty', '还没有笔记。练习时点「＋ 记录笔记」写第一条。'));
    } else {
      notes.slice(0, shown).forEach(function (x) {
        var d = U.el('div', 'note');
        d.innerHTML = '<div class="nh">' + U.esc(x.project.name) + '<span class="sp"></span>' +
          /* ⚠️ 题材预览用 U.plain：**先去掉 markdown 标记再截断**。
             直接 slice 会把配对的 ** 切成一半、星号露在界面上（starScan 抓到的就是这种） */
          '<span class="hint-inline">' + U.esc(U.plain(x.item.front, 26)) + '</span></div>' +
          '<div class="md">' + U.md(x.item.note) + '</div>';
        c13.appendChild(d);
      });

      /* 展开 / 收起：只改一次计数再重渲染，别在 DOM 里做增量插入 ——
         统计页整页是「算一遍再画」，增量插入会和后面的重算打架。 */
      if (notes.length > NOTE_SHOWN) {
        var nb = U.el('div', 'btn-row');
        nb.style.marginTop = 'var(--space-4)';
        if (shown < notes.length) {
          var more = U.el('button', 'btn btn-ghost',
            '再显示 ' + Math.min(NOTE_STEP, notes.length - shown) + ' 条（还有 ' + (notes.length - shown) + ' 条）');
          more.onclick = function () { NOTE_SHOWN = shown + NOTE_STEP; Router.load(); };
          nb.appendChild(more);
        }
        if (shown > 20) {
          var less = U.el('button', 'btn btn-ghost btn-sm', '收起');
          less.onclick = function () { NOTE_SHOWN = 20; Router.load(); };
          nb.appendChild(less);
        }
        c13.appendChild(nb);
      }
    }
    box.appendChild(c13);

    /* ============================================================
       小工具
       ============================================================ */
    function statCard(ico, label, value, icoBg) {
      var c = U.el('div', 'stat-card');
      c.innerHTML = '<div class="stat-ico" style="background:' + icoBg + '">' + ico + '</div>' +
        '<div class="stat-text"><div class="stat-num">' + value + '</div>' +
        '<div class="stat-lbl">' + U.esc(label) + '</div></div>';
      return c;
    }
    function cell(label, val, sub) {
      return '<div class="cell" style="flex-direction:column;align-items:flex-start;gap:2px">' +
        '<span>' + label + '</span><b style="font-size:20px">' + val + '</b>' +
        '<span style="font-size:var(--fs-mini);color:var(--text-muted)">' + sub + '</span></div>';
    }
    function delta(n, unit) {
      if (n === 0) return '与上周持平';
      return (n > 0 ? '↑ +' : '↓ ') + n + ' ' + unit;
    }
    function deltaPct(d) {
      var p = Math.round(Math.abs(d) * 100);
      if (!p) return '与上周持平';
      return (d > 0 ? '↑ +' : '↓ -') + p + ' 个百分点';
    }
  }

  /* ============================================================
     图表（全部手写 SVG / div，零依赖）
     ============================================================ */
  function miniTable(title, rows, maxVal) {
    var w = U.el('div');
    w.innerHTML = '<div class="hint-inline" style="margin-bottom:8px;font-weight:600">' + U.esc(title) + '</div>';
    if (!rows.length) {
      w.appendChild(U.el('div', 'hint-inline', '（无数据）'));
      return w;
    }
    rows.forEach(function (r) {
      var pctVal = maxVal ? Math.round(r[2] / maxVal * 100) : 0;
      var d = U.el('div');
      d.style.marginBottom = '8px';
      d.innerHTML = '<div style="display:flex;justify-content:space-between;gap:8px;font-size:var(--fs-small)">' +
        '<span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + U.esc(r[0]) + '</span>' +
        '<span class="hint-inline" style="flex:none">' + U.esc(r[1]) + '</span></div>' +
        '<div class="bar thin" style="margin-top:4px"><i style="width:' + pctVal + '%"></i></div>';
      w.appendChild(d);
    });
    return w;
  }

  function hourBars(byHour) {
    var wrap = U.el('div', 'chart-wrap');
    var W = 640, H = 130, padB = 22, padT = 10;
    var max = Math.max(1, Math.max.apply(null, byHour));
    var bw = Math.floor((W - 16) / 24) - 3;
    var peakH = byHour.indexOf(Math.max.apply(null, byHour));
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">';
    for (var k = 0; k <= 2; k++) {
      var y = padT + (H - padB - padT) * (1 - k / 2);
      svg += '<line x1="8" y1="' + y + '" x2="' + (W - 8) + '" y2="' + y + '" stroke="#E7E2D2"/>';
    }
    byHour.forEach(function (n, i) {
      var x = 10 + i * ((W - 16) / 24);
      var h = (H - padB - padT) * (n / max);
      var col = (i === peakH && n > 0) ? '#7FB069' : 'rgba(127,176,105,.55)';
      if (n === 0) col = '#EEF0F6';
      svg += '<rect x="' + x + '" y="' + (H - padB - h) + '" width="' + bw + '" height="' + Math.max(2, h) +
        '" rx="3" fill="' + col + '"><title>' + i + ' 点：' + n + ' 题</title></rect>';
      if (i % 3 === 0) {
        svg += '<text x="' + (x + bw / 2) + '" y="' + (H - 7) + '" font-size="9" fill="#A5AFA3" ' +
          'text-anchor="middle">' + i + '点</text>';
      }
    });
    svg += '</svg>';
    wrap.innerHTML = svg;
    var lg = U.el('div', 'heat-legend');
    lg.innerHTML = '<span style="margin-right:auto;font-size:var(--fs-mini)">' +
      (byHour[peakH] > 0 ? '练得最多的是 <b>' + peakH + ' 点</b>（' + byHour[peakH] + ' 题）' : '') + '</span>';
    wrap.appendChild(lg);
    return wrap;
  }

  function forecastBars(fc) {
    var wrap = U.el('div', 'chart-wrap');
    var W = 640, H = 140, padB = 26, padT = 12;
    var max = Math.max(1, Math.max.apply(null, fc.map(function (x) { return x.n; })));
    var bw = Math.floor((W - 16) / fc.length) - 4;
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">';
    for (var k = 0; k <= 2; k++) {
      var y = padT + (H - padB - padT) * (1 - k / 2);
      svg += '<line x1="8" y1="' + y + '" x2="' + (W - 8) + '" y2="' + y + '" stroke="#E7E2D2"/>';
      svg += '<text x="10" y="' + (y - 3) + '" font-size="9" fill="#A5AFA3">' + Math.round(max * k / 2) + '</text>';
    }
    fc.forEach(function (x, i) {
      var px = 10 + i * ((W - 16) / fc.length);
      var h = (H - padB - padT) * (x.n / max);
      var col = i === 0 ? '#2F5C2F' : (x.n === 0 ? '#EEF0F6' : 'rgba(127,176,105,.6)');
      svg += '<rect x="' + px + '" y="' + (H - padB - h) + '" width="' + bw + '" height="' + Math.max(2, h) +
        '" rx="3" fill="' + col + '"><title>' + x.date + '：' + x.n + ' 题</title></rect>';
      svg += '<text x="' + (px + bw / 2) + '" y="' + (H - padB + 12) + '" font-size="8.5" fill="#A5AFA3" ' +
        'text-anchor="middle">' + U.fmtDate(x.date) + '</text>';
      if (x.n > 0) {
        svg += '<text x="' + (px + bw / 2) + '" y="' + (H - padB - h - 3) + '" font-size="9" fill="#6F7A6E" ' +
          'text-anchor="middle">' + x.n + '</text>';
      }
    });
    svg += '</svg>';
    wrap.innerHTML = svg;
    return wrap;
  }

  function distBars(buckets, total, hintText) {
    var wrap = U.el('div');
    var max = Math.max(1, Math.max.apply(null, buckets.map(function (b) { return b.n; })));
    var COLORS = ['#D67D7D', '#E8A87C', '#A8C8E1', '#9CC48B', '#7FB069'];
    var grid = U.el('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(' + buckets.length +
      ',1fr);gap:10px;align-items:end;height:150px';
    buckets.forEach(function (b, i) {
      var col = U.el('div');
      col.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%';
      var h = Math.round(b.n / max * 100);
      col.innerHTML =
        '<div class="num" style="font-size:var(--fs-small);font-weight:700;margin-bottom:3px">' + b.n + '</div>' +
        '<div style="width:100%;max-width:54px;height:' + Math.max(3, h) + '%;background:' + COLORS[i] +
          ';border-radius:6px 6px 0 0" title="' + b.label + '：' + b.n + ' 题"></div>' +
        '<div class="hint-inline" style="margin-top:5px;text-align:center;line-height:1.3">' + b.label + '</div>';
      grid.appendChild(col);
    });
    wrap.appendChild(grid);
    wrap.appendChild(U.el('div', 'hint', hintText ||
      ('共 ' + total + ' 道题。落在右侧（掌握度高）的比例越大越好；左侧（0–40%）是需要重点攻的部分。')));
    return wrap;
  }

  /* 每题耗时趋势 + 会话时长：都是「平均秒数随次数/会话变化」，共用这套柱 */
  function secBars(rows, maxHint) {
    var wrap = U.el('div');
    var max = Math.max(1, Math.max.apply(null, rows.map(function (r) { return r.avgSec; })));
    var grid = U.el('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(' + rows.length +
      ',1fr);gap:10px;align-items:end;height:150px';
    rows.forEach(function (r) {
      var col = U.el('div');
      col.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%';
      var h = Math.round(r.avgSec / max * 100);
      /* 越靠后的次数越快 → 绿；比第一次还慢 → 红 */
      var first = rows[0].avgSec || 1;
      var c = r.avgSec <= first ? '#7FB069' : (r.avgSec > first * 1.3 ? '#D67D7D' : '#E8A87C');
      col.innerHTML =
        '<div class="num" style="font-size:var(--fs-small);font-weight:700;margin-bottom:3px">' +
          (r.avgSec ? r.avgSec + 's' : '—') + '</div>' +
        '<div style="width:100%;max-width:54px;height:' + Math.max(3, h) + '%;background:' + c +
          ';border-radius:6px 6px 0 0" title="' + r.label + '：平均 ' + r.avgSec + ' 秒 / 正确率 ' +
          U.pct(r.acc) + '%（n=' + r.n + '）"></div>' +
        '<div class="hint-inline" style="margin-top:5px;text-align:center;line-height:1.3">' + r.label +
          (r.acc !== undefined ? '<br>对 ' + U.pct(r.acc) + '%' : '') + '</div>';
      grid.appendChild(col);
    });
    wrap.appendChild(grid);
    if (maxHint) wrap.appendChild(U.el('div', 'hint', maxHint));
    return wrap;
  }

  /* 近 N 周趋势（题数柱 + 正确率折线 + 时长）
     为什么不用 barChart：那个是按天、柱内还要分对错，周粒度用不上。 */
  function weekTrendBars(rows) {
    var wrap = U.el('div', 'chart-wrap');
    var W = 640, H = 170, padB = 30, padT = 16;
    var max = Math.max(1, Math.max.apply(null, rows.map(function (r) { return r.n; })));
    var bw = Math.floor((W - 20) / rows.length) - 10;
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">';
    for (var k = 0; k <= 2; k++) {
      var y = padT + (H - padB - padT) * (1 - k / 2);
      svg += '<line x1="10" y1="' + y + '" x2="' + (W - 10) + '" y2="' + y + '" stroke="#E7E2D2"/>';
      svg += '<text x="12" y="' + (y - 3) + '" font-size="9" fill="#A5AFA3">' + Math.round(max * k / 2) + '</text>';
    }
    var pts = [];
    rows.forEach(function (r, i) {
      var x = 16 + i * ((W - 20) / rows.length);
      var h = (H - padB - padT) * (r.n / max);
      var col = i === rows.length - 1 ? '#2F5C2F' : (r.n === 0 ? '#EEF0F6' : 'rgba(127,176,105,.6)');
      svg += '<rect x="' + x + '" y="' + (H - padB - h) + '" width="' + bw + '" height="' + Math.max(2, h) +
        '" rx="3" fill="' + col + '"><title>' + r.weekStart + ' 那周：' + r.n + ' 题 · ' +
        U.pct(r.acc) + '% · ' + r.minutes + ' 分钟</title></rect>';
      if (r.n > 0) {
        svg += '<text x="' + (x + bw / 2) + '" y="' + (H - padB - h - 3) + '" font-size="9" fill="#6F7A6E" ' +
          'text-anchor="middle">' + r.n + '</text>';
      }
      svg += '<text x="' + (x + bw / 2) + '" y="' + (H - padB + 13) + '" font-size="8.5" fill="#A5AFA3" ' +
        'text-anchor="middle">' + r.label + '</text>';
      /* 正确率折线的点（只有练过的周才连） */
      if (r.n > 0) pts.push([x + bw / 2, padT + (H - padB - padT) * (1 - r.acc)]);
    });
    if (pts.length > 1) {
      svg += '<polyline fill="none" stroke="#3E6187" stroke-width="1.6" stroke-dasharray="4 3" points="' +
        pts.map(function (p) { return p[0] + ',' + p[1]; }).join(' ') + '"/>';
      pts.forEach(function (p) {
        svg += '<circle cx="' + p[0] + '" cy="' + p[1] + '" r="2.6" fill="#3E6187"/>';
      });
    }
    svg += '</svg>';
    var legend = U.el('div', 'heat-legend');
    legend.innerHTML =
      '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#7FB069"></span><span>练习题数（左轴）</span>' +
      '<span style="display:inline-block;width:14px;height:0;border-top:2px dashed #3E6187;margin-left:12px"></span><span>正确率（顶＝100% / 底＝0%）</span>';
    wrap.innerHTML = svg;
    wrap.appendChild(legend);
    return wrap;
  }

  function curveBars(curve) {
    var wrap = U.el('div');
    var grid = U.el('div');
    grid.style.cssText = 'display:grid;grid-template-columns:repeat(' + curve.length +
      ',1fr);gap:10px;align-items:end;height:150px';
    curve.forEach(function (b) {
      var col = U.el('div');
      col.style.cssText = 'display:flex;flex-direction:column;align-items:center;justify-content:flex-end;height:100%';
      var h = Math.round(b.acc * 100);
      var c1 = b.acc > .8 ? '#7FB069' : b.acc > .6 ? '#E8A87C' : '#D67D7D';
      col.innerHTML =
        '<div class="num" style="font-size:var(--fs-small);font-weight:700;margin-bottom:3px">' +
          (b.n ? U.pct(b.acc) + '%' : '—') + '</div>' +
        '<div style="width:100%;max-width:54px;height:' + Math.max(3, h) + '%;background:' + c1 +
          ';border-radius:6px 6px 0 0" title="' + b.label + '：' + b.right + '/' + b.n + '"></div>' +
        '<div class="hint-inline" style="margin-top:5px;text-align:center;line-height:1.3">' + b.label +
          '<br>n=' + b.n + '</div>';
      grid.appendChild(col);
    });
    wrap.appendChild(grid);
    return wrap;
  }

  function barChart(series, days) {
    var wrap = U.el('div', 'chart-wrap');
    var W = Math.max(560, days * 26), H = 170, padB = 26, padT = 12;
    var max = Math.max(1, Math.max.apply(null, series.map(function (d) { return d.total; })));
    var bw = Math.floor((W - 20) / days) - 4;
    var svg = '<svg viewBox="0 0 ' + W + ' ' + H + '" width="100%" height="' + H + '">';
    for (var k = 0; k <= 3; k++) {
      var y = padT + (H - padB - padT) * (1 - k / 3);
      svg += '<line x1="10" y1="' + y + '" x2="' + (W - 10) + '" y2="' + y + '" stroke="#E7E2D2"/>';
      svg += '<text x="12" y="' + (y - 3) + '" font-size="9" fill="#A5AFA3">' + Math.round(max * k / 3) + '</text>';
    }
    series.forEach(function (d, i) {
      var x = 14 + i * ((W - 20) / days);
      var h = (H - padB - padT) * (d.total / max);
      var okH = d.total ? (H - padB - padT) * (d.right / max) : 0;
      var badH = h - okH;
      if (h > 0) {
        svg += '<rect x="' + x + '" y="' + (H - padB - okH) + '" width="' + bw + '" height="' + okH + '" rx="2" fill="#7FB069"/>';
        if (badH > 0) {
          svg += '<rect x="' + x + '" y="' + (H - padB - h) + '" width="' + bw + '" height="' + badH + '" rx="2" fill="#D67D7D"/>';
        }
      }
      svg += '<rect x="' + x + '" y="' + (H - padB - Math.max(0, h)) + '" width="' + bw + '" height="' + Math.max(0, h) +
        '" fill="transparent"><title>' + d.date + '：' + d.total + ' 题（对 ' + d.right + '）· ' + d.minutes + ' 分钟</title></rect>';
      if (i % 3 === 0) {
        svg += '<text x="' + (x + bw / 2) + '" y="' + (H - 8) + '" font-size="9" fill="#A5AFA3" ' +
          'text-anchor="middle">' + U.fmtDate(d.date) + '</text>';
      }
    });
    svg += '</svg>';
    var legend = U.el('div', 'heat-legend');
    legend.innerHTML = '<span style="margin-right:auto;font-size:var(--fs-mini)">共 ' +
      series.reduce(function (s, d) { return s + d.total; }, 0) + ' 题　·　' +
      series.reduce(function (s, d) { return s + d.minutes; }, 0) + ' 分钟</span>' +
      '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#7FB069"></span><span>对</span>' +
      '<span style="display:inline-block;width:10px;height:10px;border-radius:2px;background:#D67D7D;margin-left:8px"></span><span>错/跳过</span>';
    wrap.innerHTML = svg;
    wrap.appendChild(legend);
    return wrap;
  }

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.stats = { title: '学习统计', render: render };
})(window);
