/* ==========================================================================
 * views-repeat.js — 「重复规则」页
 * --------------------------------------------------------------------------
 * 为什么需要这一页（2026-11-01，用户报「每日刷题删了明天又回来」之后）：
 *
 *   系统里有两层东西：
 *     · 母版（repeat=daily 那条）—— 负责生成，自己**不进待办列表**
 *     · 实例（每天那一份）—— 在列表里、能打勾、能删
 *
 *   母版从来不下发到待办列表，而网页也没有任何地方渲染它。
 *   于是「今天不触发」的规则（起始日在未来 / 每周但今天不是那天 /
 *   工作日规则遇上周末）建完就**零痕迹**：看不到、也停不掉，
 *   只能等它哪天突然冒出来生成一条。这跟「删不掉」是同一个病的两面。
 *
 * 这一页只做两件事：把规则列出来、能停掉。
 * 不做改名/改频率 —— 那要新增后端接口，而现在「停掉旧的 + 让 AI 建新的」
 * 已经能覆盖，不值得为此加一条写路径。
 *
 * ⚠️ 「下次出现」不在前端算。后端 repeatHit() 要处理「起始日未到 / 月末 31 号 /
 *    工作日遇周末」这些边界，前端重写一遍必然和后端分叉，于是 AI 说 11-05、
 *    网页说 11-06。所以 todoFull 的 templates 直接带 nextDate 下发。
 * ========================================================================== */

/* 频率徽标的配色键：不同频率给不同底色，扫一眼能分出节奏 */
var RPT_KIND = {
  daily: 'day', workday: 'day',
  weekly: 'week',
  monthly: 'mon',
  yearly: 'year'
};

/** 'YYYY-MM-DD' → 「今天」「明天」「3 天后（11/4 周二）」 */
function rptWhenLabel(dateStr) {
  var d = parseYmd(dateStr);
  if (!d) return '—';
  var diff = dayDiff(today0(), d);
  if (diff === 0) return '今天';
  if (diff === 1) return '明天';
  if (diff > 1) {
    var tail = (d.getMonth() + 1) + '/' + d.getDate() + ' ' + weekdayName(d);
    return diff + ' 天后（' + tail + '）';
  }
  /* 负数只会在后端算错或时区错位时出现，写清楚而不是装没事 */
  return shortDate(d) + ' ' + weekdayName(d);
}

/** 'YYYY-MM-DD' → 「10-29 周四」；没设起始日就直说 */
function rptDateLabel(dateStr) {
  var d = parseYmd(dateStr);
  if (!d) return '未设起始日';
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + weekdayName(d);
}

/* 规则清单（S.repeatTpls）只在整页加载的第一页下发一次。
   于是「刚在本机建了一条每周重复 → 点开这一页 → 空的」——
   这比看不到更误导人，他会以为规则没建成。
   所以每次进这一页都轻量拉一次：pageSize=1 只为把 templates 带回来，
   真正的列表数据一条都不用。
   ⚠️ 1.5 秒内不重复拉：refreshAll 会在一串操作里被调很多次，
      不设窗口就会连环请求。 */
var RPT_SYNCED_AT = 0;
/* 本地改过几次规则（目前只有「停掉」）。用来丢掉「改之前发出、改之后才回来」的响应：
   没有它就会出现竞态 —— 进页面触发一次拉取，用户 1 秒内点停掉，
   停掉后本地已摘掉，可那个旧请求回来又把规则塞回去了，
   页面上一条刚停掉的规则原地复活。 */
var RPT_MUT = 0;
function syncRepeatTpls(cb) {
  var now = Date.now();
  if (now - RPT_SYNCED_AT < 1500) { cb(false); return; }
  var db = getDB();
  if (!db || !db.query) { cb(false); return; }   // 离线：用手上这份就行
  RPT_SYNCED_AT = now;
  var mut = RPT_MUT;
  db.query({ databaseId: 'RBTQ4jwngkyjWiZE7VqCJZ', pageSize: 1 })
    .then(function (r) {
      if (mut !== RPT_MUT) { cb(false); return; }   // 期间停掉过，这份已经是旧的
      if (r && r.templates) S.repeatTpls = r.templates;
      cb(true);
    })
    ['catch'](function () {
      /* 拉失败就退回本地这份，但要把窗口清掉 —— 否则一次失败
         会让接下来 1.5 秒内所有进入动作都跳过同步，看起来像"又坏了" */
      RPT_SYNCED_AT = 0;
      cb(false);
    });
}

function renderRepeatView() {
  /* 先用手上这份画出来（通常是准的），再在后台核一次：
     拿到新数据才重画 —— 不让页面为了「可能没变」空转一次。 */
  syncRepeatTpls(function (updated) {
    if (updated && S.view === 'repeat') refreshAll();
  });

  var t0 = ymd(today0());
  var tpls = (S.repeatTpls || []).slice();

  /* 今天到底生成没生成：直接从已加载的事项里认 fromRepeat，
     不为这一个判断多打一次接口。 */
  var madeToday = {};
  (S.tasks || []).forEach(function (t) {
    if (t.fromRepeat && t.date === t0) madeToday[t.fromRepeat] = 1;
  });

  /* 按「下次出现」排 —— 这一页的问题就是「接下来会冒出什么」，
     按标题排等于没排。算不出日期的沉底。 */
  tpls.sort(function (a, b) {
    var na = a.nextDate || '9999-12-31', nb = b.nextDate || '9999-12-31';
    if (na !== nb) return na < nb ? -1 : 1;
    return String(a.title) < String(b.title) ? -1 : 1;
  });

  var html = '<div class="view-bar">' +
    '<div class="view-note">这些都是<b>生成器</b>：按频率在当天生成一条待办。' +
    '它们自己不占待办列表、也不计入「今天」。停掉某条之后不再生成新的，' +
    '已经生成的那几条不会被动。</div></div>';

  if (!tpls.length) {
    var ce = swapContent(html +
      '<div class="empty"><div class="empty-ico">' + svgIcon('repeat') + '</div>' +
      '<h4>没有任何重复规则</h4>' +
      '<p>加任务时把「重复」设成每天 / 每周 / 每月 / 每年 / 工作日，' +
      '规则就会出现在这里。让 AI 建带重复的事项也一样。</p></div>');
    bindRepeatEvents(ce);
    return;
  }

  html += '<div class="rpt-list">';
  tpls.forEach(function (tp) {
    var freq = REPEAT_EN_CN[tp.repeat] || tp.repeat || '重复';
    var kind = RPT_KIND[tp.repeat] || 'day';
    var made = !!madeToday[tp.id];

    var meta = [];
    if (tp.list) meta.push(esc(tp.list));
    meta.push('起始 ' + rptDateLabel(tp.date));

    var state;
    if (made) {
      state = '<span class="rpt-on">今天这份已在列表</span>';
    } else {
      /* ★ 只用「在 / 不在列表」这个事实说话，不去猜原因。
         写成「今天不生成」是错的：每天规则今天是会生成的，只是那份被你删了。
         写成「下次 今天」又和「今天已生成」自相矛盾 —— 所以「下次」一律取
         nextAfter（严格晚于今天），不是 nextDate（含今天，AI 用的那个）。 */
      state = '<span class="rpt-off">今天这份不在列表</span>';
    }
    if (tp.nextAfter) {
      state += '<span class="rpt-sep">·</span>下次 <b>' + esc(rptWhenLabel(tp.nextAfter)) + '</b>';
    } else if (tp.nextDate) {
      /* 老数据/缓存里没有 nextAfter 时退回 nextDate，至少不说「算不出」 */
      state += '<span class="rpt-sep">·</span>最近 <b>' + esc(rptWhenLabel(tp.nextDate)) + '</b>';
    } else {
      state += '<span class="rpt-sep">·</span><span class="rpt-bad">算不出下次日期</span>';
    }

    html += '<div class="rpt-row">' +
      '<div class="rpt-hd">' +
      '<span class="rpt-freq rpt-f-' + kind + '">' + svgIcon('repeat') + esc(freq) + '</span>' +
      '<b class="rpt-title">' + esc(tp.title) + '</b>' +
      '<button type="button" class="rpt-stop" data-rptstop="' + esc(tp.id) + '" ' +
      'data-rptname="' + esc(tp.title) + '">停掉</button>' +
      '</div>' +
      '<div class="rpt-meta">' + meta.join('<span class="rpt-sep">·</span>') +
      '<span class="rpt-sep">·</span>' + state + '</div>' +
      '</div>';
  });
  html += '</div>';

  var el = swapContent(html);
  bindRepeatEvents(el);
}

function bindRepeatEvents(root) {
  if (!root) return;
  root.addEventListener('click', function (e) {
    var b = e.target.closest('[data-rptstop]');
    if (!b) return;
    var id = b.getAttribute('data-rptstop');
    var name = b.getAttribute('data-rptname') || '';

    confirmModal('停掉这条重复规则？',
      '「' + esc(name) + '」以后<b>不再自动生成</b>新的待办。<br><br>' +
      '已经生成的那几条<b>不会消失</b> —— 要做完还是删掉，随你。<br>' +
      '想恢复只能重新建一条：这里没有「取消停止」按钮。',
      '停掉', function () {
        var db = getDB();
        if (!db || !db.stopRepeat) { toast('当前是离线模式，改不了'); return; }
        /* ★ 传母版 id 是合法的：后端 stopRepeat 对「实例」会顺 instanceOf 找母版，
           对「母版」就直接用它自己。两处共用一条写路径，不新增接口。 */
        db.stopRepeat(id).then(function (j) {
          /* 就地摘掉，不依赖下次全量刷新 —— 否则点完「停掉」列表里还在，
             会让人以为没生效、接着再点一次。 */
          RPT_MUT++;
          S.repeatTpls = (S.repeatTpls || []).filter(function (x) { return x.id !== id; });
          refreshAll();
          toast(j && j.already ? '这条规则本来就已停掉' : '已停掉，以后不会再自动生成了');
        })['catch'](function (err) {
          toast('停掉失败：' + ((err && err.message) || '未知错误'));
        });
      }, false);
  });
}
