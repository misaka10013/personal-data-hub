/* ==========================================================================
 * detail.js — 任务详情（只读面板）/ 任务编辑器（新建与修改都用它）
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 任务详情（只读） ---------- */
function markActiveTask(id) {
  Array.prototype.forEach.call(
    document.querySelectorAll('.task.active, .tcard.active, .kcard.active'),
    function (n) { n.classList.remove('active'); }
  );
  if (!id) return;
  Array.prototype.forEach.call(
    document.querySelectorAll('[data-tid="' + id + '"]'),
    function (n) {
      if (n.classList && (n.classList.contains('task') || n.classList.contains('tcard') || n.classList.contains('kcard'))) {
        n.classList.add('active');
      }
    }
  );
}
// 点已经打开的那条日程 → 收起面板；点别的 → 换成那一条
function toggleDetailFromClick(id) {
  var wrap = document.querySelector('#modalRoot .modal-mask.panel');
  if (wrap && wrap.getAttribute('data-task') === id) {
    closeModal();
    return;
  }
  openTaskDetail(id);
}
function openTaskDetail(id) {
  var t = findTask(id);
  if (!t) { toast('这条任务已被删除'); return; }
  var t0 = today0();
  var d = t.date ? parseYmd(t.date) : null;
  var diff = d ? dayDiff(t0, d) : null;
  var rows = [];

  if (d) {
    var dTxt = (d.getMonth() + 1) + ' 月 ' + d.getDate() + ' 日 ' + weekdayName(d);
    var dCls = 'dt-v';
    if (!t.done && diff < 0) { dTxt += ' · 逾期 ' + Math.abs(diff) + ' 天'; dCls += ' warn'; }
    else if (diff === 0) { dTxt += ' · 今天'; dCls += ' brand'; }
    else if (diff === 1) { dTxt += ' · 明天'; }
    else if (diff > 1) { dTxt += ' · 还有 ' + diff + ' 天'; }
    rows.push(rowHtml('calendar', '日期', dTxt, dCls));
  } else {
    rows.push(rowHtml('inbox', '日期', '未安排时间', 'dt-v muted'));
  }

  if (t.time) {
    var endMin = (parseHM(t.time) || 0) + (t.estimate || 0);
    var range = t.time + (t.estimate ? ' — ' + hmStr(endMin) : '');
    rows.push(rowHtml('clock', '时间', range, 'dt-v'));
  }

  // 跨天日程：把「第几天 / 结束日 / 阶段数」讲清楚，不然详情里只看到一个开始日
  var sp = taskSpan(t);
  if (sp > 1 && d) {
    var endD = addDays(d, sp - 1);
    var segN = (t.subs || []).filter(function (x) { return Number(x.days) > 0; }).length;
    rows.push(rowHtml('repeat', '跨度',
      sp + ' 天 · ' + (d.getMonth() + 1) + '/' + d.getDate() + ' – ' + (endD.getMonth() + 1) + '/' + endD.getDate() +
      (segN ? ' · ' + segN + ' 个阶段' : ''), 'dt-v brand'));
  }
  if (t.estimate) rows.push(rowHtml('target', '预计', durText(t.estimate), 'dt-v'));
  /* 外部链接（2026-11-01 加）：以前这个字段只在库里躺着，网页一处都不显示，
     于是「AI 说链接加好了」在界面上完全看不到。这里渲染成可点的链接。
     ⚠️ 必须过 safeHref：link 可能来自 AI 写入，直接塞进 href 的话
        javascript: / data:text/html 就是一个能执行的口子。 */
  var lk = safeHref(t.link);
  if (lk) {
    var lkTxt = lk.replace(/^https?:\/\//i, '');
    rows.push('<div class="dt-row">' + svgIcon('link', 'dt-ico') + '<span class="dt-k">链接</span>' +
      '<span class="dt-v"><a class="dt-link" href="' + esc(lk) + '" target="_blank" rel="noopener noreferrer">' +
      esc(lkTxt) + '</a></span></div>');
  } else if (t.link) {
    /* 填了但不是 http/https：不当成链接渲染，但要让人看见「这里有个不能点的东西」，
       否则会以为链接压根没存上 */
    rows.push('<div class="dt-row">' + svgIcon('link', 'dt-ico') + '<span class="dt-k">链接</span>' +
      '<span class="dt-v muted">' + esc(t.link) + '（不是 http/https，点不了）</span></div>');
  }
  if (repeatLabel(t)) rows.push(rowHtml('repeat', '重复', repeatLabel(t) + ' · 完成后自动排下一次', 'dt-v brand'));
  if (t.list && t.list !== '收集箱') rows.push(rowHtml('inbox', '清单', esc(t.list), 'dt-v'));
  if (t.prio) {
    rows.push('<div class="dt-row"><span class="dt-k">优先级</span><span class="dt-v">' +
      '<span class="tag-chip ' + (t.prio === 'P0' ? 'c3' : t.prio === 'P1' ? 'c4' : 'c0') + '">' +
      String(t.prio).toUpperCase() + ' · ' + (PRIO_LABEL[String(t.prio).toUpperCase()] || '无') + '</span></span></div>');
  }
  if (t.tags.length) {
    rows.push('<div class="dt-row"><span class="dt-k">标签</span><span class="dt-v">' +
      t.tags.map(function (g) { return '<span class="tag-chip ' + tagColor(g) + '">#' + esc(g) + '</span>'; }).join('') +
      '</span></div>');
  }
  rows.push('<div class="dt-row"><span class="dt-k">四象限</span><span class="dt-v">' +
    '<span class="tag-chip ' + (t.important && t.urgent ? 'c3' : t.important ? 'c4' : t.urgent ? 'c0' : '') + '">' +
    quadText(t) + '</span></span></div>');
  if (t.done && t.doneAt) {
    rows.push(rowHtml('check', '完成于', t.doneAt, 'dt-v brand'));
  }

  var remindHtml = '';
  if (t.remindCfg && t.remindCfg.anchor && (t.remindCfg.offsets || []).length) {
    var anchor = parseAnchor(t.remindCfg.anchor);
    var offs = t.remindCfg.offsets;
    var read = t.remindCfg.read || [];
    var label = t.remindMode === '艾宾浩斯' ? '艾宾浩斯复习计划' : '单次提醒';
    var nodes = offs.map(function (off, i) {
      var at = anchor.getTime() + off * 60000;
      var isPast = at < Date.now();
      var isRead = read.indexOf(i) > -1;
      var cls = isRead ? 'past' : (isPast ? 'now' : 'future');
      var ad = new Date(at);
      var txt = (ad.getMonth() + 1) + '/' + ad.getDate() + ' ' + pad2(ad.getHours()) + ':' + pad2(ad.getMinutes());
      var st = isRead ? '已确认' : (isPast ? '待复习' : '待触发');
      return '<div class="eb-node ' + cls + '"><span class="eb-dot"></span>' +
        '<span class="eb-l">' + ebStageName(off) + '</span>' +
        '<span class="eb-t">' + txt + '</span>' +
        '<span class="eb-s">' + st + '</span></div>';
    }).join('');
    remindHtml = '<div class="dt-sec"><label>' + svgIcon('bell') + ' ' + label +
      '<span>' + offs.length + ' 个节点 · 起点 ' + toDtLocal(t.remindCfg.anchor).replace('T', ' ') + '</span></label>' +
      '<div class="eb-track">' + nodes + '</div></div>';
  } else {
    remindHtml = '<div class="dt-sec"><label>' + svgIcon('bell') + ' 提醒</label>' +
      '<div class="dt-note" style="color:var(--text-3)">未设置提醒。点「修改」可以加单次提醒或艾宾浩斯复习计划。</div></div>';
  }

  /* ★ 重复来源（2026-11-01 加）
     用户报：「每日刷题 60-90 分钟」删了明天又出现，而且点进来看**根本不是**
     每日重复事项。两句话都对，因为它们是两件事：
       · 他点开的是「今天这份」（实例，repeat 恒为 none，后端防套娃）
       · 真正每天生效的是母版，而母版不在任何列表里，界面上一处都看不到
     所以这里把「由哪条规则、什么频率生成、删了会怎样」明写出来，
     并给停止入口 —— 母版不下发到列表，这是全站唯一能停掉它的地方。 */
  var repeatSrcHtml = '';
  if (t.fromRepeat) {
    var tp = repeatTplOf(t.fromRepeat);
    var freq = tp ? (REPEAT_EN_CN[tp.repeat] || tp.repeat) : '';
    repeatSrcHtml = '<div class="dt-sec rp-src">' +
      '<label>' + svgIcon('repeat') + ' 重复</label>' +
      '<div class="dt-note">这条是「<b>' + esc(tp ? tp.title : t.title) + '</b>」' +
      (freq ? ' <b>' + esc(freq) + '</b>' : '') +
      '自动生成的当日一份。<br>直接删除只删今天这份 —— ' +
      '<b>下次打开页面它还会自己回来</b>，因为规则还在。</div>' +
      (tp ? '<button type="button" class="btn btn-sm btn-sec rp-stop" id="dtStopRepeat">' +
        '停止这个重复</button>' : '') +
      '</div>';
  }

  var html = '<div class="modal wide">' +
    '<div class="m-head"><h3>任务详情</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="dt-head"><button class="dt-chk' + (t.done ? ' on' : '') + '" id="dtChk" title="标记完成">' + svgIcon('check') + '</button>' +
    '<h2 class="dt-title' + (t.done ? ' done' : '') + '">' + esc(t.title) + '</h2></div>' +
    '<div class="dt-meta">' + rows.join('') + '</div>' +
    '<div id="dtSubs">' + subSectionHtml(t) + '</div>' +
    repeatSrcHtml +
    remindHtml +
    (t.note ? '<div class="dt-sec"><label>' + svgIcon('edit') + ' 备注' +
      '<button type="button" class="nh-btn" id="dtNoteHis">改动记录</button></label>' +
      '<div class="dt-note">' + esc(t.note) + '</div>' +
      '<div class="nh-box" id="dtNoteHisBox" hidden></div></div>' : '') +
    '</div>' +
    '<div class="m-foot">' +
    '<button class="btn btn-danger btn-sm" id="dtDel">' + svgIcon('trash') + '删除</button>' +
    '<div class="spacer"></div>' +
    '<button class="btn btn-sec" id="dtToggle">' + (t.done ? '标记未完成' : '标记完成') + '</button>' +
    '<button class="btn btn-pri" id="dtEdit">' + svgIcon('edit') + '修改</button>' +
    '</div></div>';

  openModal(html, {
    reuse: true,
    onMount: function (root) {
      function refreshSubs() {
        var box = root.querySelector('#dtSubs');
        if (box) box.innerHTML = subSectionHtml(t);
        var chk = root.querySelector('#dtChk');
        if (chk) chk.className = 'dt-chk' + (t.done ? ' on' : '');
        var ti = root.querySelector('.dt-title');
        if (ti) ti.className = 'dt-title' + (t.done ? ' done' : '');
        var tg = root.querySelector('#dtToggle');
        if (tg) tg.textContent = t.done ? '标记未完成' : '标记完成';
      }
      var subBox = root.querySelector('#dtSubs');
      if (subBox) subBox.addEventListener('click', function (e) {
        var b = e.target.closest('[data-subtoggle]');
        if (!b) return;
        var idx = parseInt(b.getAttribute('data-subtoggle'), 10);
        var flipped = toggleSub(t, idx);
        refreshSubs();
        if (flipped) toast(t.done ? '子项全部完成，日程已标记完成' : '还有子项没完成，日程已退回待办');
      });
      /* 备注改动记录：首屏不查（详情要快），点了才拉 */
      var nhBtn = root.querySelector('#dtNoteHis');
      if (nhBtn) nhBtn.addEventListener('click', function () {
        toggleNoteHistory('dtNoteHisBox', 'dtNoteHis', t.id);
      });
      root.querySelector('#dtChk').addEventListener('click', function () {
        toggleDone(t.id);
        openTaskDetail(t.id);
      });
      root.querySelector('#dtToggle').addEventListener('click', function () {
        toggleDone(t.id);
        openTaskDetail(t.id);
      });
      root.querySelector('#dtEdit').addEventListener('click', function () {
        // 直接换内容：面板模式下关闭再打开会让右侧一收一放
        openTaskEditor(t.id, { fromDetail: true });
      });
      /* 停止重复（2026-11-01 加）：带 stack —— 详情面板是一层，确认框再叠一层，
         不传 stack 会把下面那层（含刚展开的改动记录）清空。 */
      var dtStop = root.querySelector('#dtStopRepeat');
      if (dtStop) dtStop.addEventListener('click', function () {
        var tp = repeatTplOf(t.fromRepeat) || {};
        confirmModal('停止这个重复？',
          '「' + esc(tp.title || t.title) + '」以后不再自动生成新的。<br>' +
          '今天这条<b>不会被删</b> —— 想删再点左边的「删除」。',
          '停止重复', function () {
            var db = getDB();
            if (!db || !db.stopRepeat) { toast('当前是离线模式，改不了'); return; }
            db.stopRepeat(t.id).then(function (j) {
              /* 本地同步摘掉这条规则：不依赖下一次全量刷新。
                 否则用户点了「停止重复」，界面还写着「明天还会回来」。 */
              S.repeatTpls = (S.repeatTpls || []).filter(function (x) { return x.id !== t.fromRepeat; });
              var cur = S.tasks.filter(function (x) { return x.id === t.id; })[0];
              if (cur) cur.fromRepeat = '';
              /* 详情面板就地改文案，**不关面板**：
                 关掉会让人以为操作失败，重开一层又会和旧层叠在一起。
                 这里把整个区块换掉，按钮随之消失（已经没有可停的了）。 */
              var sec = root.querySelector('.rp-src');
              if (sec) {
                sec.innerHTML = '<label>' + svgIcon('repeat') + ' 重复</label>' +
                  '<div class="dt-note" style="background:var(--panel-2);border-left:3px solid var(--green,#2e9e6b)">' +
                  '已停止 —— 以后不会再自动生成新的了。<br>' +
                  '这条本身还是普通任务，做完打勾或者删掉都行。</div>';
              }
              refreshAll();
              toast(j && j.already ? '这个重复本来就已停掉' : '已停止，明天不会再来了');
            }).catch(function (err) {
              toast('停止失败：' + ((err && err.message) || '未知错误'));
            });
          }, false, true);
      });

      root.querySelector('#dtDel').addEventListener('click', function () {
        /* ★ 重复生成的这条必须改文案（2026-11-01 加）：
           用户反复删、反复出现，折腾了几天 —— 因为他删的只是「今天这份」，
           文案却写着「删除后无法恢复」，等于告诉他删彻底了。
           这里直接说清「明天还会来」，并指向唯一的正解。
           ⚠️ 必须同时要求 repeatTplOf() 找得到规则：规则已经停掉/删掉之后，
             fromRepeat 还在，但页面上没有「停止这个重复」按钮了 ——
             这时再说「请用上面的停止按钮」就是指向一个不存在的东西。 */
        var isInst = !!t.fromRepeat && !!repeatTplOf(t.fromRepeat);
        var desc = isInst
          ? '确定删掉<b>今天这份</b>「' + esc(t.title) + '」？<br><br>' +
            '产生它的重复规则<b>还在</b> —— 下次打开页面它会再生成一条。' +
            '要让它以后不再出现，请用上面的「停止这个重复」。'
          : '确定删除「' + esc(t.title) + '」？删除后无法恢复。';
        confirmModal(isInst ? '删除今天这份' : '删除任务', desc, '删除', function () {
          S.tasks = S.tasks.filter(function (x) { return x.id !== t.id; });
          cacheLocal();
          refreshAll();
          apiDeleteTask(t.id);
          toast(isInst ? '已删除今天这份，明天可能还会来' : '已删除');
        }, true, true);
      });
    }
  });
  var _wrap = document.querySelector('#modalRoot .modal-mask');
  if (_wrap) _wrap.setAttribute('data-task', id);
  S.detailId = id;
  markActiveTask(id);
  keepTimelineBlockVisible(id);
}
function rowHtml(icon, k, v, cls) {
  return '<div class="dt-row">' + svgIcon(icon, 'dt-ico') + '<span class="dt-k">' + esc(k) + '</span>' +
    '<span class="' + (cls || 'dt-v') + '">' + v + '</span></div>';
}
// 打开详情后把时间线上对应的那一行标出来，并滚到视口内
function keepTimelineBlockVisible(id) {
  var wrap = document.querySelector('.gantt');
  if (!wrap) return;
  setTimeout(function () {
    var row = wrap.querySelector('.g-row[data-gid="' + id + '"]');
    if (!row) return;
    if (row.scrollIntoView) { try { row.scrollIntoView({ block: 'nearest' }); } catch (e) { } }
  }, 320);
}
function quadText(t) {
  if (t.important && t.urgent) return '重要且紧急';
  if (t.important) return '重要不紧急';
  if (t.urgent) return '紧急不重要';
  return '不重要不紧急';
}

/* ---------- 任务编辑器 ---------- */
var SUB_TPLS = [
  { k: 'homework', t: '作业分科', items: [['语文作业', 30], ['数学作业', 40], ['英语作业', 30], ['其他科目', 20]] },
  { k: 'fitness', t: '健身分部', items: [['热身', 10], ['力量训练', 30], ['有氧', 20], ['拉伸放松', 10]] },
  { k: 'study', t: '学习分段', items: [['预习', 15], ['精读', 40], ['做题', 40], ['复盘整理', 15]] },
  { k: 'chores', t: '家务分工', items: [['整理房间', 20], ['洗衣', 15], ['做饭', 40], ['洗碗', 15]] }
];
function openTaskEditor(id, preset) {
  var t = id ? findTask(id) : null;
  var isNew = !t;
  var fromDetail = !!(preset && preset.fromDetail);
  if (isNew) {
    t = {
      id: '', title: '', note: '', list: '收集箱', tags: [], prio: '',
      important: false, urgent: false, done: false, remindMode: '不提醒', remindCfg: null,
      date: ymd(today0()), time: '', estimate: 0, doneAt: '', subs: [], sort: Math.floor(Date.now() / 1000) % 1000000, createdAt: ymd(today0())
    };
    if (S.selectedList) t.list = S.selectedList;
    if (preset && preset.presetGroup === 'list' && preset.value) t.list = preset.value;
    if (preset && preset.presetGroup === 'priority' && preset.value !== 'none') t.prio = preset.value;
    if (preset && preset.presetGroup === 'tags' && preset.value) t.tags = [preset.value];
    if (preset && preset.value === 'today') t.date = ymd(today0());
  }
  var tags = t.tags.slice();
  var allTagList = allTags();
  var listNames = allLists();
  var ebOffsets = (t.remindCfg && t.remindCfg.offsets) ? t.remindCfg.offsets.slice() : EB_OFFSETS.slice();
  var anchorVal = (t.remindCfg && t.remindCfg.anchor) ? toDtLocal(t.remindCfg.anchor) : (t.date ? t.date + 'T' + (t.time || '09:00') : '');

  function tagsHtml() {
    return tags.map(function (g, i) {
      return '<button class="chip-p on" data-tagrm="' + i + '">#' + esc(g) + ' ×</button>';
    }).join('');
  }
  var html = '<div class="modal wide">' +
    '<div class="m-head">' +
    (fromDetail ? '<button class="m-back" id="edBack" title="返回详情">' + svgIcon('chevL') + '</button>' : '') +
    '<h3>' + (isNew ? '新建日程' : (fromDetail ? '修改日程' : '编辑日程')) + '</h3>' +
    '<button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><input class="inp" id="edTitle" placeholder="要做什么？" value="' + esc(t.title) + '" ' + (isNew ? 'autofocus' : '') + ' style="font-size:16px;font-weight:600;height:44px"></div>' +
    '<div class="field"><textarea class="inp" id="edNote" placeholder="补充说明（可选）">' + esc(t.note) + '</textarea>' +
    /* 改备注前先能看见它原来是什么 —— 整段覆盖是唯一「写丢了找不回」的操作。
       新建时不显示（没有历史可看）。 */
    (isNew ? '' : '<div class="nh-wrap"><button type="button" class="nh-btn" id="edNoteHis">改动记录</button>' +
      '<div class="nh-box" id="edNoteHisBox" hidden></div></div>') +
    '</div>' +
    /* 目标（2026-10-31 加）：问的是「这条事为了什么」。
       放在标题/备注之后、日期之前 —— 先想清楚为了什么，再去排时间。 */
    '<div class="field"><label>属于哪个目标<span class="hint">可选</span></label>' +
    goalPickHtml(t.goalId || '') + '</div>' +
    /* 外部链接（2026-11-01 加）：AI 一直能写这个字段，但网页既不能填也不显示。
       现在两边都通了（只放行 http/https）。 */
    '<div class="field"><label>链接<span class="hint">可选，填了在详情里能点开</span></label>' +
    '<input class="inp" id="edLink" placeholder="https://…" value="' + esc(t.link || '') + '"></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="row3">' +
    '<div class="field"><label>开始日期</label><input class="inp" type="date" id="edDate" value="' + esc(t.date) + '"></div>' +
    '<div class="field"><label>时间<span class="hint">可留空</span></label><input class="inp" type="time" id="edTime" value="' + esc(t.time) + '"></div>' +
    '<div class="field"><label>持续<span class="hint">可选</span></label>' +
    // 默认不勾：普通日程只占当天；勾了「多天」才出现天数，子项那列「天」也跟着出现
    '<div class="span-toggle' + (t.span > 1 ? ' on' : '') + '" id="edSpanWrap" title="勾选后可以连续占多天">' +
    '<input type="checkbox" id="edSpanOn"' + (t.span > 1 ? ' checked' : '') + '>' +
    '<span class="span-txt">多天</span>' +
    '<input class="span-num" type="number" id="edSpan" min="2" max="365" step="1" value="' +
    (t.span > 1 ? t.span : '') + '" placeholder="2">' +
    '<span class="span-u">天</span>' +
    '</div></div>' +
    '</div>' +
    '<div class="span-hint" id="edSpanHint"></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>重复<span class="hint">勾完这条会自动排下一次</span></label><div class="chip-pick" id="edRepeat">' +
    REPEAT_OPTS.map(function (r) {
      return '<button class="chip-p' + ((t.repeat || '不重复') === r ? ' on' : '') + '" data-repeat="' + r + '">' + r + '</button>';
    }).join('') + '</div></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="row2">' +
    '<div class="field"><label>清单</label>' +
    '<input class="inp" id="edList" value="' + esc(t.list) + '" placeholder="收集箱">' +
    // 和下面「标签」一个格式：输入框 + 选已有下拉 + 一个新建入口
    '<div class="pick-row">' +
    '<button type="button" class="inp pick-multi" id="edListPick">' +
    '<span>选已有</span><i class="pm-c">' + svgIcon('chevD') + '</i></button>' +
    '<button class="chip-p" data-picklist="__new" style="border-style:dashed">＋ 新建清单</button>' +
    '</div></div>' +
    '<div class="field"><label>预计时长</label>' +
    '<div class="est-row">' +
    '<input class="inp" type="number" id="edEst" min="0" step="5" value="' + (t.estimate || '') + '" placeholder="45">' +
    '<div class="seg est-unit" id="edEstUnit">' +
    '<button data-estunit="min" class="on">分钟</button><button data-estunit="hour">小时</button>' +
    '</div></div>' +
    '<div class="est-hint" id="edEstHint"></div>' +
    '</div>' +
    '</div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>' + svgIcon('split') + '拆分<span class="hint" id="edSubHint">拆成几段分别勾选</span></label>' +
    '<div class="sub-edit" id="edSubs"></div>' +
    '<div class="sub-edit-foot">' +
    '<button class="chip-p" id="edSubAdd">＋ 添加子项</button>' +
    '<span class="hint" id="edSubSum"></span>' +
    '<button class="chip-p" id="edSubUseEst" style="display:none">用作预计时长</button>' +
    '</div>' +
    '<div class="chip-pick" style="margin-top:7px"><span class="hint" style="align-self:center;margin-right:2px">模板</span>' +
    SUB_TPLS.map(function (tp) {
      return '<button class="chip-p" data-subtpl="' + tp.k + '" style="border-style:dashed">' + tp.t + '</button>';
    }).join('') + '</div>' +
    '</div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>优先级</label><div class="chip-pick" id="edPrio">' +
    ['P0', 'P1', 'P2', 'P3'].map(function (p) {
      return '<button class="chip-p' + (p === 'P0' ? ' red' : '') + (t.prio === p ? ' on' : '') + '" data-prio="' + p + '">' + p + ' · ' + PRIO_LABEL[p] + '</button>';
    }).join('') + '<button class="chip-p' + (!t.prio ? ' on' : '') + '" data-prio="">无</button></div></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>四象限属性</label><div class="chip-pick">' +
    '<button class="chip-p' + (t.important ? ' on' : '') + '" data-imp="1">' + (t.important ? '✓ ' : '') + '重要</button>' +
    '<button class="chip-p' + (t.urgent ? ' on' : '') + '" data-urg="1">' + (t.urgent ? '✓ ' : '') + '紧急</button>' +
    '<span class="hint" style="align-self:center">' + quadName(t.important, t.urgent) + '</span></div></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>标签</label><div class="chip-pick" id="edTagsWrap">' + tagsHtml() + '</div>' +
    '<div class="pick-row"><input class="inp" id="edTagInput" placeholder="输入标签名后回车添加" style="height:34px;font-size:13px">' +
    // 标签可以一次选多个，所以不用 <select>，点开是一个带勾选的面板
    '<button type="button" class="inp pick-multi" id="edTagPick">' +
    '<span>选已有</span><i class="pm-c"><b class="pm-n" id="edTagN"></b>' + svgIcon('chevD') + '</i></button>' +
    '</div></div>' +
    '<div class="ed-sep"></div>' +
    '<div class="field"><label>提醒方式</label><div class="seg" id="edRemindMode">' +
    ['不提醒', '单次提醒', '艾宾浩斯'].map(function (m) {
      return '<button data-rmode="' + m + '" class="' + (t.remindMode === m ? 'on' : '') + '">' + m + '</button>';
    }).join('') + '</div></div>' +
    '<div id="edRemindBox"></div>' +
    '</div>' +
    '<div class="m-foot">' +
    (isNew ? '' : '<button class="btn btn-danger btn-sm" id="edDel">' + svgIcon('trash') + '删除</button>') +
    '<div class="spacer"></div>' +
    '<button class="btn btn-sec" id="edCancel">取消</button>' +
    '<button class="btn btn-pri" id="edSave">' + (isNew ? '添加任务' : '保存修改') + '</button>' +
    '</div></div>';

  var w = openModal(html, {
    onMount: function (root) {
      /* 备注改动记录（2026-10-31）：同类数据、另一个入口。改之前的原文在这儿看，
         不用为了「看一眼原来写了什么」先关掉编辑框。 */
      var nhB = root.querySelector('#edNoteHis');
      if (nhB) nhB.addEventListener('click', function () {
        toggleNoteHistory('edNoteHisBox', 'edNoteHis', t.id);
      });

      /* ---------- 目标下拉（2026-10-31 加） ---------- */
      function fillGoalPick(curId) {
        var sel = root.querySelector('#edGoal');
        if (!sel) return;                       // 弹窗已经关了
        var keep = curId !== undefined ? curId : sel.value;
        sel.innerHTML = '<option value="">（不挂目标）</option>' + (S.goals || []).map(function (g) {
          var suf = g.role === 'path' ? ' · 路径' : (g.role === 'enabler' ? ' · 解锁' : '');
          return '<option value="' + esc(g._id) + '">' + esc(g.name) + suf + '</option>';
        }).join('');
        sel.value = keep || '';
        /* 目标列表拉回来了但里面没有当前值（比如目标被别处删了）→ 回退到不挂，
           否则 select 会静默显示第一项，保存时把事项挂错目标 */
        if (sel.value !== (keep || '')) sel.value = '';
      }
      var gNew = root.querySelector('#edGoalNew');
      if (gNew) gNew.addEventListener('click', function (e) {
        e.preventDefault();
        openGoalEditor(null, {
          stack: true,     // 不叠的话，底下这屏刚填的任务内容会被清掉
          onCreated: function (g) {
            if (!g) return;
            (S.goals = S.goals || []).push(g);
            fillGoalPick(g._id);   // 建完直接选中，不用再去目标页绕一圈
          }
        });
      });
      /* 第一次进来时目标列表可能还没拉过（目标页没进过就没有）。
         异步补一次，**不阻塞弹窗打开** —— 网络慢的时候用户照样能先填标题。 */
      if (S.goals === null) {
        loadGoals(function () { fillGoalPick(t.goalId || ''); });
      }
      var subsDraft = (t.subs || []).map(function (x) {
        return { title: x.title, min: Number(x.min) || 0, days: Math.max(0, Number(x.days) || 0), done: !!x.done };
      });
      var subsBox = root.querySelector('#edSubs');
      var subsSum = root.querySelector('#edSubSum');
      var estInp = root.querySelector('#edEst');
      var spanWrap = root.querySelector('#edSpanWrap');
      var spanInp = root.querySelector('#edSpan');
      var spanChk = root.querySelector('#edSpanOn');
      // 「持续」是个开关：不勾就是当天的日程，勾了才管天数（子项的「天」列同理）
      var spanOn = !!(spanChk && spanChk.checked);
      // 预计时长内部一律按分钟存，输入框按当前单位显示（整小时才用小时）
      var estMin = Math.max(0, Number(t.estimate) || 0);
      var estUnit = (estMin > 0 && estMin % 60 === 0) ? 'hour' : 'min';
      function estNum(v) { return String(Math.round(v * 100) / 100); }
      function paintEst() {
        if (!estInp) return;
        estInp.value = estMin ? (estUnit === 'hour' ? estNum(estMin / 60) : String(estMin)) : '';
        estInp.step = estUnit === 'hour' ? '0.5' : '5';
        estInp.placeholder = estUnit === 'hour' ? '1.5' : '45';
        Array.prototype.forEach.call(root.querySelectorAll('[data-estunit]'), function (b) {
          b.className = b.getAttribute('data-estunit') === estUnit ? 'on' : '';
        });
      }
      function readEst() {
        var v = parseFloat(estInp ? estInp.value : '');
        estMin = (!v || v <= 0) ? 0 : Math.round(estUnit === 'hour' ? v * 60 : v);
        return estMin;
      }
      function setEstMin(v) {
        estMin = Math.max(0, Math.round(Number(v) || 0));
        // 程序填入的数值换成能整除的单位，免得出现 0.83 小时这种数
        if (estMin && estMin % 60 !== 0) estUnit = 'min';
        paintEst();
      }
      function syncSpanUI() {
        if (spanWrap) spanWrap.className = 'span-toggle' + (spanOn ? ' on' : '');
        if (spanInp) spanInp.disabled = !spanOn;
        if (subsBox) subsBox.className = 'sub-edit' + (spanOn ? ' has-span' : '');
        var sh = root.querySelector('#edSubHint');
        if (sh) sh.textContent = spanOn ? '拆成几段分别勾选；填「天」会自动按顺序排进日期' : '拆成几段分别勾选';
      }
      function subsTotal() {
        return subsDraft.reduce(function (a, x) { return a + (Number(x.min) || 0); }, 0);
      }
      function subsDays() {
        if (!spanOn) return 0;
        return subsDraft.reduce(function (a, x) { return a + (Number(x.days) || 0); }, 0);
      }
      // 跨度提示：把「开始日 + 持续 / 子项天数」算成一句人话
      function syncPlan() {
        var hint = root.querySelector('#edSpanHint');
        if (!hint) return;
        var dv = (root.querySelector('#edDate') || {}).value || '';
        var sv = spanOn ? Math.max(1, parseInt(spanInp ? spanInp.value : '', 10) || 1) : 1;
        var pd = subsDays();
        var span = Math.max(1, Math.max(sv, pd));
        if (!dv) {
          hint.className = 'span-hint' + (pd ? ' warn' : '');
          hint.innerHTML = pd ? svgIcon('alert') + '子项排了 ' + pd + ' 天，但还没选开始日期' : '';
          return;
        }
        var st = parseYmd(dv), en = addDays(st, span - 1);
        var segs = spanOn ? subsDraft.filter(function (x) { return (Number(x.days) || 0) > 0; }).length : 0;
        hint.className = 'span-hint' + (span > 1 ? ' on' : '');
        hint.innerHTML = '占 <b>' + span + '</b> 天：' + fmtRange(st, en) +
          (segs ? ' · ' + segs + ' 个阶段' : '') +
          (pd && pd > sv ? '（按子项合计）' : '');
      }
      function syncSubSum() {
        var n = subsDraft.filter(function (x) { return String(x.title || '').trim(); }).length;
        var sm = subsTotal();
        var pdSum = subsDays();
        if (subsSum) subsSum.innerHTML = n
          ? '共 <b>' + n + '</b> 项' + (sm ? ' · 合计 <b>' + durText(sm) + '</b>' : '') +
            (pdSum ? ' · 排期 <b>' + pdSum + ' 天</b>' : '')
          : '还没添加子项';
        var ub = root.querySelector('#edSubUseEst');
        var hint = root.querySelector('#edEstHint');
        var ev = readEst();
        var diff = sm > 0 && ev !== sm;
        if (ub) {
          ub.style.display = diff ? '' : 'none';
          ub.className = 'chip-p' + (diff ? ' on' : '');
          ub.textContent = '同步为 ' + durText(sm);
        }
        if (hint) {
          hint.className = 'est-hint' + (diff ? ' show' : '');
          hint.innerHTML = diff
            ? svgIcon('alert') + '子项合计 ' + durText(sm) + (ev ? '，与预计 ' + durText(ev) + '不一致' : '，还没填预计时长')
            : '';
        }
        syncPlan();
      }
      function renderSubs() {
        if (!subsBox) return;
        subsBox.innerHTML = subsDraft.map(function (x, i) {
          return '<div class="sub-edit-row">' +
            '<input class="inp sub-name" data-subt="' + i + '" value="' + esc(x.title) + '" placeholder="子项名称，如 调研">' +
            '<input class="inp sub-minin" type="number" min="0" step="5" data-subm="' + i + '" value="' + (x.min || '') + '" placeholder="分钟">' +
            '<input class="inp sub-dayin" type="number" min="0" max="365" step="1" data-subd="' + i + '" value="' + (x.days || '') + '" placeholder="天">' +
            '<button class="sub-del" data-subdel="' + i + '" title="删除这个子项">' + svgIcon('close') + '</button>' +
            '</div>';
        }).join('');
        Array.prototype.forEach.call(subsBox.querySelectorAll('[data-subt]'), function (inp) {
          inp.addEventListener('input', function () {
            var i = parseInt(inp.getAttribute('data-subt'), 10);
            if (subsDraft[i]) subsDraft[i].title = inp.value;
            syncSubSum();
          });
        });
        Array.prototype.forEach.call(subsBox.querySelectorAll('[data-subm]'), function (inp) {
          inp.addEventListener('input', function () {
            var i = parseInt(inp.getAttribute('data-subm'), 10);
            if (subsDraft[i]) subsDraft[i].min = Math.max(0, parseInt(inp.value, 10) || 0);
            syncSubSum();
          });
        });
        Array.prototype.forEach.call(subsBox.querySelectorAll('[data-subd]'), function (inp) {
          inp.addEventListener('input', function () {
            var i = parseInt(inp.getAttribute('data-subd'), 10);
            if (subsDraft[i]) subsDraft[i].days = Math.max(0, parseInt(inp.value, 10) || 0);
            syncSubSum();
          });
        });
        Array.prototype.forEach.call(subsBox.querySelectorAll('[data-subdel]'), function (b) {
          b.addEventListener('click', function () {
            var i = parseInt(b.getAttribute('data-subdel'), 10);
            subsDraft.splice(i, 1);
            renderSubs();
            syncSubSum();
          });
        });
        syncSubSum();
      }
      // 先把时长按单位画出来，再由 renderSubs 里的 syncSubSum 读回去，免得重复换算
      paintEst();
      syncSpanUI();
      renderSubs();
      if (spanChk) spanChk.addEventListener('change', function () {
        spanOn = !!spanChk.checked;
        if (spanOn) {
          if (spanInp && !(parseInt(spanInp.value, 10) > 1)) spanInp.value = '2';
        } else if (spanInp) {
          spanInp.value = '';
        }
        syncSpanUI();
        syncSubSum();
        if (spanOn && spanInp) { try { spanInp.focus(); } catch (e) { } }
      });
      // 整颗胶囊都可以点，点数字框本身不切换
      if (spanWrap) spanWrap.addEventListener('click', function (e) {
        if (e.target === spanChk || e.target === spanInp) return;
        spanChk.checked = !spanChk.checked;
        spanChk.dispatchEvent(new Event('change', { bubbles: true }));
      });
      if (spanInp) spanInp.addEventListener('input', syncPlan);
      var dateInp2 = root.querySelector('#edDate');
      if (dateInp2) dateInp2.addEventListener('change', syncPlan);
      syncPlan();
      var addSubBtn = root.querySelector('#edSubAdd');
      if (addSubBtn) addSubBtn.addEventListener('click', function () {
        subsDraft.push({ title: '', min: 0, days: 0, done: false });
        renderSubs();
        var inputs = subsBox.querySelectorAll('[data-subt]');
        var last = inputs[inputs.length - 1];
        if (last) last.focus();
      });
      var useEstBtn = root.querySelector('#edSubUseEst');
      if (useEstBtn) useEstBtn.addEventListener('click', function () {
        setEstMin(subsTotal());
        syncSubSum();
      });
      if (estInp) estInp.addEventListener('input', syncSubSum);
      // 分钟 / 小时单选：换单位时把已填的数换算过去，底层一直是分钟
      Array.prototype.forEach.call(root.querySelectorAll('[data-estunit]'), function (b) {
        b.addEventListener('click', function () {
          readEst();
          estUnit = b.getAttribute('data-estunit');
          paintEst();
          syncSubSum();
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-subtpl]'), function (b) {
        b.addEventListener('click', function () {
          var tp = SUB_TPLS.filter(function (x) { return x.k === b.getAttribute('data-subtpl'); })[0];
          if (!tp) return;
          var exists = {};
          subsDraft.forEach(function (x) { exists[String(x.title || '').trim()] = true; });
          var added = 0;
          tp.items.forEach(function (it) {
            if (exists[it[0]]) return;
            subsDraft.push({ title: it[0], min: it[1], days: 0, done: false });
            exists[it[0]] = true;
            added++;
          });
          // 去掉开头的空行
          subsDraft = subsDraft.filter(function (x, i) {
            return !(i === 0 && !String(x.title || '').trim() && subsDraft.length > 1);
          });
          renderSubs();
          if (added) toast('已加入 ' + added + ' 个子项');
        });
      });
      var state = {
        repeat: t.repeat || '不重复',
        prio: t.prio, important: t.important, urgent: t.urgent,
        remindMode: t.remindMode || '不提醒', offsets: ebOffsets,
        onceOffset: (t.remindCfg && t.remindCfg.offsets && t.remindCfg.offsets.length) ? t.remindCfg.offsets[0] : -10
      };
      function renderRemindBox() {
        var box = root.querySelector('#edRemindBox');
        if (!box) return;
        if (state.remindMode === '不提醒') { box.innerHTML = ''; return; }
        if (state.remindMode === '单次提醒') {
          var opts = [{ v: 0, t: '准时' }, { v: -5, t: '提前 5 分钟' }, { v: -10, t: '提前 10 分钟' }, { v: -15, t: '提前 15 分钟' },
          { v: -30, t: '提前 30 分钟' }, { v: -60, t: '提前 1 小时' }, { v: -1440, t: '提前 1 天' }];
          box.innerHTML = '<div class="field"><label>提醒时机</label><div class="chip-pick">' +
            opts.map(function (o) {
              return '<button class="chip-p' + (state.onceOffset === o.v ? ' on' : '') + '" data-once="' + o.v + '">' + o.t + '</button>';
            }).join('') + '</div></div>';
          Array.prototype.forEach.call(box.querySelectorAll('[data-once]'), function (b) {
            b.addEventListener('click', function () { state.onceOffset = parseInt(b.getAttribute('data-once'), 10); renderRemindBox(); });
          });
          return;
        }
        box.innerHTML = '<div class="field"><label>复习时间点<span class="hint">按艾宾浩斯遗忘曲线，点选要提醒的节点</span></label>' +
          '<div class="chip-pick">' +
          EB_OFFSETS.map(function (off, i) {
            return '<button class="chip-p' + (state.offsets.indexOf(off) > -1 ? ' on' : '') + '" data-eb="' + off + '">' + EB_LABEL[i] + '</button>';
          }).join('') + '</div></div>' +
          '<div class="field"><label>基准时间<span class="hint">第一个提醒从这个时间开始计算</span></label>' +
          '<input class="inp" type="datetime-local" id="edAnchor" value="' + esc(anchorVal) + '"></div>' +
          '<div style="font-size:11.5px;color:var(--text-3);line-height:1.6">已选 <b>' + state.offsets.length + '</b> 个提醒节点，' +
          '总共跨 ' + ebSpan(state.offsets) + '。提醒会出现在顶部铃铛和「今天要处理」区域。</div>';
        Array.prototype.forEach.call(box.querySelectorAll('[data-eb]'), function (b) {
          b.addEventListener('click', function () {
            var off = parseInt(b.getAttribute('data-eb'), 10);
            var i = state.offsets.indexOf(off);
            if (i > -1) state.offsets.splice(i, 1); else state.offsets.push(off);
            state.offsets.sort(function (x, y) { return x - y; });
            renderRemindBox();
          });
        });
      }
      renderRemindBox();

      Array.prototype.forEach.call(root.querySelectorAll('[data-repeat]'), function (b) {
        b.addEventListener('click', function () {
          state.repeat = b.getAttribute('data-repeat');
          Array.prototype.forEach.call(root.querySelectorAll('[data-repeat]'), function (x) { x.className = 'chip-p'; });
          b.className = 'chip-p on';
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-prio]'), function (b) {
        b.addEventListener('click', function () {
          state.prio = b.getAttribute('data-prio');
          Array.prototype.forEach.call(root.querySelectorAll('[data-prio]'), function (x) { x.className = 'chip-p' + (x.getAttribute('data-prio') === 'P0' ? ' red' : ''); });
          b.className = 'chip-p' + (state.prio === 'P0' ? ' red on' : ' on');
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-imp]'), function (b) {
        b.addEventListener('click', function () {
          state.important = !state.important;
          b.className = 'chip-p' + (state.important ? ' on' : '');
          b.textContent = (state.important ? '✓ ' : '') + '重要';
          var hint = root.querySelector('[data-imp]').parentNode.querySelector('.hint');
          if (hint) hint.textContent = quadName(state.important, state.urgent);
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-urg]'), function (b) {
        b.addEventListener('click', function () {
          state.urgent = !state.urgent;
          b.className = 'chip-p' + (state.urgent ? ' on' : '');
          b.textContent = (state.urgent ? '✓ ' : '') + '紧急';
          var hint = root.querySelector('[data-urg]').parentNode.querySelector('.hint');
          if (hint) hint.textContent = quadName(state.important, state.urgent);
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-rmode]'), function (b) {
        b.addEventListener('click', function () {
          state.remindMode = b.getAttribute('data-rmode');
          Array.prototype.forEach.call(root.querySelectorAll('[data-rmode]'), function (x) { x.className = ''; });
          b.className = 'on';
          renderRemindBox();
        });
      });
      function rebindTags() {
        var wrap = root.querySelector('#edTagsWrap');
        if (!wrap) return;
        wrap.innerHTML = tagsHtml();
        Array.prototype.forEach.call(wrap.querySelectorAll('[data-tagrm]'), function (b) {
          b.addEventListener('click', function () {
            tags.splice(parseInt(b.getAttribute('data-tagrm'), 10), 1);
            rebindTags();
          });
        });
        syncTagBadge();
        paintPickMenu();
      }
      var listNewBtn = root.querySelector('[data-picklist="__new"]');
      if (listNewBtn) listNewBtn.addEventListener('click', function () {
        var inp = root.querySelector('#edList');
        if (!inp) return;
        inp.value = '';
        inp.placeholder = '输入新清单名称';
        inp.focus();
      });
      rebindTags();
      var tagInput = root.querySelector('#edTagInput');
      if (tagInput) tagInput.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        var v = tagInput.value.trim().replace(/^#/, '');
        if (v && tags.indexOf(v) === -1) { tags.push(v); rebindTags(); }
        tagInput.value = '';
      });
      /* ---- 「选已有」浮层：清单单选、标签多选共用一套壳和样式 ---- */
      var listPickBtn = root.querySelector('#edListPick');
      var tagPickBtn = root.querySelector('#edTagPick');
      var pickEl = null;
      var pickBtn = null;
      var pickMode = 'single';
      var pickBody = root.querySelector('.m-body');
      // 标签候选 = 全站已有标签 + 本次已选（可能刚手输进来）
      function tagsPool() {
        var pool = allTags().slice();
        tags.forEach(function (g) { if (pool.indexOf(g) === -1) pool.push(g); });
        return pool;
      }
      function syncTagBadge() {
        var n = root.querySelector('#edTagN');
        if (n) n.textContent = tags.length ? String(tags.length) : '';
      }
      function pickItems() {
        if (pickMode === 'multi') {
          return tagsPool().map(function (g) {
            return { v: g, label: '#' + g, on: tags.indexOf(g) > -1 };
          });
        }
        var inp = root.querySelector('#edList');
        var cur = (inp && inp.value ? inp.value : '收集箱');
        var names = allLists().slice();
        if (cur && names.indexOf(cur) === -1) names.push(cur);
        return names.map(function (n) { return { v: n, label: n, on: n === cur }; });
      }
      function paintPickMenu() {
        if (!pickEl) return;
        var items = pickItems();
        if (!items.length) {
          pickEl.innerHTML = '<div class="pick-menu-empty">' + (pickMode === 'multi'
            ? '还没有已有标签。<br>在左边输入框写名字回车，就建一个新的。'
            : '还没有清单。点右边的「＋ 新建清单」建一个。') + '</div>';
          return;
        }
        pickEl.innerHTML = items.map(function (it) {
          return '<button type="button" class="pick-opt' + (it.on ? ' on' : '') +
            '" data-pickv="' + esc(it.v) + '">' +
            '<i class="pick-box">' + (it.on && pickMode === 'multi' ? '✓' : '') + '</i>' +
            '<span>' + esc(it.label) + '</span></button>';
        }).join('');
        Array.prototype.forEach.call(pickEl.querySelectorAll('[data-pickv]'), function (b) {
          b.addEventListener('click', function () {
            var v = b.getAttribute('data-pickv');
            if (pickMode === 'multi') {
              var i = tags.indexOf(v);
              if (i > -1) tags.splice(i, 1); else tags.push(v);
              rebindTags();
              paintPickMenu();
              return;
            }
            var inp = root.querySelector('#edList');
            if (inp) { inp.value = v; inp.placeholder = '收集箱'; }
            closePickMenu();
          });
        });
      }
      function closePickMenu() {
        if (pickEl && pickEl.parentNode) pickEl.parentNode.removeChild(pickEl);
        pickEl = null;
        if (pickBtn) pickBtn.className = 'inp pick-multi';
        pickBtn = null;
        document.removeEventListener('mousedown', onPickDocDown, true);
        if (pickBody) pickBody.removeEventListener('scroll', closePickMenu, true);
        window.removeEventListener('resize', closePickMenu);
      }
      function onPickDocDown(e) {
        if (!pickEl) return;
        if (pickEl.contains(e.target)) return;
        if (pickBtn && pickBtn.contains(e.target)) return;
        closePickMenu();
      }
      function openPickMenu(btn, mode) {
        if (!btn) return;
        var same = !!pickEl && pickBtn === btn;
        if (pickEl) closePickMenu();
        if (same) return;
        pickBtn = btn;
        pickMode = mode;
        var r = btn.getBoundingClientRect();
        pickEl = document.createElement('div');
        pickEl.className = 'pick-menu ' + mode;
        document.body.appendChild(pickEl);
        paintPickMenu();
        // 面板贴在按钮下面，底下放不下就翻到上面，左右别出屏
        var mw = Math.max(r.width || 0, 190);
        var mh = pickEl.offsetHeight || 0;
        var left = Math.max(8, Math.min(r.left || 8, window.innerWidth - mw - 8));
        var top = (r.bottom || 0) + 5;
        if (top + mh > window.innerHeight - 8) top = Math.max(8, (r.top || 0) - mh - 5);
        pickEl.style.width = mw + 'px';
        pickEl.style.left = left + 'px';
        pickEl.style.top = top + 'px';
        btn.className = 'inp pick-multi open';
        setTimeout(function () { document.addEventListener('mousedown', onPickDocDown, true); }, 0);
        if (pickBody) pickBody.addEventListener('scroll', closePickMenu, true);
        window.addEventListener('resize', closePickMenu);
      }
      if (listPickBtn) listPickBtn.addEventListener('click', function () {
        openPickMenu(listPickBtn, 'single');
      });
      if (tagPickBtn) tagPickBtn.addEventListener('click', function () {
        openPickMenu(tagPickBtn, 'multi');
      });
      root.querySelector('#edCancel').addEventListener('click', closeModal);
      var backBtn = root.querySelector('#edBack');
      if (backBtn) backBtn.addEventListener('click', function () {
        closeModal();
        setTimeout(function () { openTaskDetail(t.id); }, 200);
      });
      var delBtn = root.querySelector('#edDel');
      if (delBtn) delBtn.addEventListener('click', function () {
        confirmModal('删除任务', '确定删除这条任务？', '删除', function () {
          S.tasks = S.tasks.filter(function (x) { return x.id !== t.id; });
          cacheLocal(); refreshAll(); apiDeleteTask(t.id); toast('已删除');
        }, true);
      });
      root.querySelector('#edSave').addEventListener('click', function (e) {
        var btn = e.currentTarget;
        var title = (root.querySelector('#edTitle').value || '').trim();
        if (!title) { toast('先写一个任务标题'); return; }
        var dateV = root.querySelector('#edDate').value;
        var timeV = root.querySelector('#edTime').value;
        var estV = readEst();
        var anchorEl = root.querySelector('#edAnchor');
        var anchor = anchorEl ? anchorEl.value : '';
        var cfg = null;
        if (state.remindMode === '艾宾浩斯') {
          if (!state.offsets.length) { toast('至少选一个复习节点'); return; }
          cfg = { anchor: fromDtLocal(anchor || (dateV + 'T' + (timeV || '09:00'))), offsets: state.offsets.slice(), read: [] };
        } else if (state.remindMode === '单次提醒') {
          cfg = { anchor: fromDtLocal(dateV + 'T' + (timeV || '09:00')), offsets: [state.onceOffset], read: [] };
        }
        t.title = title;
        t.note = (root.querySelector('#edNote').value || '').trim();
        /* 目标（2026-10-31 加）：空串是有效值 = 从目标上摘下来，
           所以用 ?? 式判断而不是真值判断会把它当「没改」跳过。 */
        var goalEl = root.querySelector('#edGoal');
        if (goalEl) t.goalId = String(goalEl.value || '');
        /* 链接（2026-11-01 加）：只收 http/https。填了别的东西不静默丢掉 ——
           静默清空会让人以为存上了，下次打开发现没了。
           这里保留原文本存进去，详情面板会明确显示「不是 http/https，点不了」。 */
        var linkEl = root.querySelector('#edLink');
        if (linkEl) t.link = String(linkEl.value || '').trim().slice(0, 500);
        t.list = (root.querySelector('#edList').value || '').trim() || '收集箱';
        if (listNames.indexOf(t.list) === -1) addCustomList(t.list);
        t.prio = state.prio;
        t.important = state.important;
        t.urgent = state.urgent;
        t.tags = tags.slice();
        tags.forEach(function (g) { if (allTagList.indexOf(g) === -1) addCustomTag(g); });
        t.date = dateV;
        t.time = timeV;
        t.repeat = (state.repeat === '不重复') ? '' : state.repeat;
        var cleanSubs = subsDraft.map(function (x) {
          return {
            id: '', title: String(x.title || '').trim(), min: Number(x.min) || 0,
            days: spanOn ? Math.max(0, Number(x.days) || 0) : 0, done: !!x.done
          };
        }).filter(function (x) { return !!x.title; });
        t.subs = cleanSubs;
        // 总跨度：手填的「持续」和子项天数合计取大的那个，
        // 这样「安排 5 天但整件事占 7 天」也能表达；没勾「多天」就只占开始日一天
        var spanV = spanOn ? Math.max(1, parseInt(spanInp ? spanInp.value : '', 10) || 1) : 1;
        var planSum = cleanSubs.reduce(function (a, x) { return a + (x.days || 0); }, 0);
        t.span = Math.max(1, Math.min(365, Math.max(spanV, planSum)));
        if ((isNaN(estV) || estV <= 0) && cleanSubs.length) {
          var sumSub = cleanSubs.reduce(function (a, x) { return a + x.min; }, 0);
          if (sumSub > 0) estV = sumSub;
        }
        t.estimate = isNaN(estV) ? 0 : Math.max(0, estV);
        t.remindMode = state.remindMode;
        t.remindCfg = cfg;
        if (!t.createdAt) t.createdAt = ymd(today0());
        btn.disabled = true;
        if (!t.id) {
          /* 不排时间 = 直接进收集箱，而「今天」这张表里根本不会出现它。
             与其存完只说一句「已添加」让人以为没存上，不如存之前先问一句。
             确认框用 stack 叠在表单上：点「取消」要能回来接着填。 */
          if (!t.date) {
            confirmModal('还没选开始时间',
              '这条会存进「<b>收集箱</b>」的未排期里 —— <b>「今天」视图看不到它</b>。' +
              '<br><br>只是先记下来、什么时候做还没定的话，这样存没问题。确定这样存吗？',
              '就这样存', function () { commitNewTask(t); }, false, true);
            return;
          }
          commitNewTask(t);
        } else {
          var backId = t.id;
          cacheLocal();
          closeModal();
          refreshAll();
          if (fromDetail) setTimeout(function () { openTaskDetail(backId); }, 200);
          apiUpdateTask(t).then(function () {
            cacheLocal(); refreshAll();
            /* 把日期清空后，这条会从「今天」掉回收集箱 —— 得说清它去哪了，
               否则又是一次「我明明改了，怎么不见了」 */
            if (taskVisibleNow(t)) toast('已保存'); else notifyOffscreen(t);
          });
        }
      });
    }
  });
  return w;
}
function quadName(imp, urg) {
  if (imp && urg) return '· 重要且紧急';
  if (imp) return '· 重要不紧急';
  if (urg) return '· 紧急不重要';
  return '· 不重要不紧急';
}
function ebSpan(offsets) {
  if (!offsets.length) return '0 分钟';
  var max = Math.max.apply(null, offsets);
  if (max < 60) return max + ' 分钟';
  if (max < 1440) return Math.round(max / 60) + ' 小时';
  return Math.round(max / 1440) + ' 天';
}
function toDtLocal(s) {
  var m = String(s || '').match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/);
  if (!m) return '';
  return m[1] + '-' + pad2(parseInt(m[2], 10)) + '-' + pad2(parseInt(m[3], 10)) + 'T' + pad2(m[4] ? parseInt(m[4], 10) : 9) + ':' + (m[5] || '00');
}
function fromDtLocal(v) {
  if (!v) return '';
  return v.replace('T', ' ');
}

