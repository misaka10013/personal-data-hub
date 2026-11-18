/* ==========================================================================
 * quickadd.js — 快速添加：一句话里智能识别日期、时间、清单
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 快速添加（智能识别日期时间） ---------- */
function parseQuick(raw) {
  var text = String(raw || '').trim();
  var out = { title: '', date: '', time: '', tags: [], prio: '' };
  if (!text) return out;
  var t0 = today0();
  var rest = text;

  // 优先级 !p0 / !0
  var pm = rest.match(/!\s*(p?[0-3])/i);
  if (pm) {
    out.prio = 'P' + pm[1].replace(/[pP]/, '');
    rest = rest.replace(pm[0], ' ');
  }
  // 标签 #xxx
  rest = rest.replace(/#([^\s#，,。]+)/g, function (m, g) { out.tags.push(g); return ' '; });

  // 日期
  var dateFound = '';
  var dm = rest.match(/(\d{4})[-\/年](\d{1,2})[-\/月](\d{1,2})[日号]?/);
  if (dm) {
    dateFound = dm[1] + '-' + pad2(parseInt(dm[2], 10)) + '-' + pad2(parseInt(dm[3], 10));
    rest = rest.replace(dm[0], ' ');
  }
  if (!dateFound) {
    dm = rest.match(/(\d{1,2})月(\d{1,2})[日号]/);
    if (dm) {
      var y = t0.getFullYear();
      var cand = new Date(y, parseInt(dm[1], 10) - 1, parseInt(dm[2], 10));
      if (dayDiff(t0, cand) < -180) cand = new Date(y + 1, parseInt(dm[1], 10) - 1, parseInt(dm[2], 10));
      dateFound = ymd(cand);
      rest = rest.replace(dm[0], ' ');
    }
  }
  if (!dateFound) {
    dm = rest.match(/(\d{1,2})[\/\-](\d{1,2})(?!\d)/);
    if (dm) {
      var hit = rest.indexOf(dm[0]);
      var prevCh = hit > 0 ? rest.charAt(hit - 1) : '';
      var mm = parseInt(dm[1], 10), dd = parseInt(dm[2], 10);
      if (!/\d/.test(prevCh) && mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
        var cand2 = new Date(t0.getFullYear(), mm - 1, dd);
        if (dayDiff(t0, cand2) < -180) cand2 = new Date(t0.getFullYear() + 1, mm - 1, dd);
        dateFound = ymd(cand2);
        rest = rest.replace(dm[0], ' ');
      }
    }
  }
  if (!dateFound) {
    dm = rest.match(/(\d{1,2})\s*天[后後]/);
    if (dm) { dateFound = ymd(addDays(t0, parseInt(dm[1], 10))); rest = rest.replace(dm[0], ' '); }
  }
  if (!dateFound) {
    dm = rest.match(/(\d{1,2})\s*(?:周|个?星期)[后後]/);
    if (dm) { dateFound = ymd(addDays(t0, parseInt(dm[1], 10) * 7)); rest = rest.replace(dm[0], ' '); }
  }
  if (!dateFound) {
    var rel = [['大后天', 3], ['后天', 2], ['明天', 1], ['明日', 1], ['今天', 0], ['今日', 0], ['昨天', -1]];
    for (var ri = 0; ri < rel.length; ri++) {
      if (rest.indexOf(rel[ri][0]) > -1) {
        dateFound = ymd(addDays(t0, rel[ri][1]));
        rest = rest.replace(rel[ri][0], ' ');
        break;
      }
    }
  }
  if (!dateFound) {
    var wm = rest.match(/(下下|下|这|本)?\s*(?:周|星期)([一二三四五六日天])/);
    if (wm) {
      var wmap = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 0, '天': 0 };
      var targetDow = wmap[wm[2]];
      var dowOffset = targetDow === 0 ? 6 : targetDow - 1;
      var monday = startOfWeek(t0);
      var base = monday;
      if (wm[1] === '下') base = addDays(monday, 7);
      else if (wm[1] === '下下') base = addDays(monday, 14);
      var candW = addDays(base, dowOffset);
      if (!wm[1] && dayDiff(t0, candW) < 0) candW = addDays(candW, 7);
      dateFound = ymd(candW);
      rest = rest.replace(wm[0], ' ');
    }
  }
  out.date = dateFound || ymd(t0);

  // 时间
  var timeFound = '';
  var tm = rest.match(/(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d{1,2})\s*[:：]\s*(\d{2})/);
  if (tm) {
    var hh = parseInt(tm[2], 10);
    var mi = parseInt(tm[3], 10);
    if (tm[1]) hh = applyAmPm(hh, tm[1]);
    if (hh >= 0 && hh < 24 && mi < 60) timeFound = pad2(hh) + ':' + pad2(mi);
    rest = rest.replace(tm[0], ' ');
  }
  if (!timeFound) {
    tm = rest.match(/(凌晨|早上|上午|中午|下午|傍晚|晚上|夜里)?\s*(\d{1,2})\s*[点時时](半|\d{1,2})?/);
    if (tm) {
      var hh2 = parseInt(tm[2], 10);
      var mi2 = 0;
      if (tm[3] === '半') mi2 = 30;
      else if (tm[3]) mi2 = parseInt(tm[3], 10);
      if (tm[1]) hh2 = applyAmPm(hh2, tm[1]);
      if (hh2 >= 0 && hh2 < 24 && mi2 < 60) timeFound = pad2(hh2) + ':' + pad2(mi2);
      rest = rest.replace(tm[0], ' ');
    }
  }
  out.time = timeFound;

  out.title = rest.replace(/\s+/g, ' ').replace(/^[\s,，。、]+|[\s,，。、]+$/g, '').trim();
  if (!out.title) out.title = '新任务';
  return out;
}
function applyAmPm(h, kw) {
  if (kw === '下午' || kw === '傍晚' || kw === '晚上') return h < 12 ? h + 12 : h;
  if (kw === '中午') return h < 11 ? h + 12 : h;
  if (kw === '凌晨') return h === 12 ? 0 : h;
  return h;
}
function openQuickAdd(initial) {
  var html = '<div class="modal">' +
    '<div class="m-head"><h3>添加日程</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><input class="inp" id="qaInput" autofocus placeholder="例：明天下午 3 点开会 #工作 !p1" value="' + esc(initial || readDraft()) + '" style="height:46px;font-size:16px"></div>' +
    '<div id="qaPreview" style="min-height:52px;background:var(--panel-2);border:1px solid var(--line);border-radius:10px;padding:10px 12px"></div>' +
    '<div style="font-size:11.5px;color:var(--text-3);line-height:1.8">' +
    '支持识别：今天 / 明天 / 后天 / 周五 / 下周一 / 10月26日 / 10/26 / 3天后 · 下午 3 点 / 15:30 / 晚上 8 点<br>' +
    '用 <b>#标签</b> 打标签，<b>!p0</b> ~ <b>!p3</b> 设优先级</div>' +
    '</div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    '<button class="btn btn-sec" id="qaMore">更多选项</button>' +
    '<button class="btn btn-pri" id="qaSave">添加</button></div></div>';
  openModal(html, {
    onMount: function (root) {
      var input = root.querySelector('#qaInput');
      var prev = root.querySelector('#qaPreview');
      function updatePreview() {
        saveDraft(input.value);
        var r = parseQuick(input.value);
        if (!input.value.trim()) { prev.innerHTML = '<span style="font-size:12px;color:var(--text-3)">输入任务内容，这里会实时显示识别结果</span>'; return; }
        prev.innerHTML = '<div style="font-size:13px;font-weight:600;color:var(--text)">' + esc(r.title) + '</div>' +
          '<div style="display:flex;gap:10px;flex-wrap:wrap;margin-top:5px;font-size:11.5px;color:var(--text-2)">' +
          '<span>' + svgIcon('calendar') + ' ' + esc(dateLabel(parseYmd(r.date))) + ' ' + r.date + '</span>' +
          (r.time ? '<span>' + svgIcon('clock') + ' ' + r.time + '</span>' : '<span style="color:var(--text-3)">未设时间</span>') +
          (r.prio ? '<span>' + svgIcon('flag') + ' ' + r.prio + '</span>' : '') +
          (r.tags.length ? '<span>' + r.tags.map(function (g) { return '#' + esc(g); }).join(' ') + '</span>' : '') +
          '</div>';
      }
      input.addEventListener('input', updatePreview);
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); root.querySelector('#qaSave').click(); }
      });
      updatePreview();
      root.querySelector('#qaMore').addEventListener('click', function () {
        var raw = String(input.value || '').trim();
        var r = parseQuick(raw);
        closeModal();
        setTimeout(function () {
          openTaskEditor(null);
          setTimeout(function () {
            var w2 = document.getElementById('modalRoot');
            if (!w2) return;
            var ti = w2.querySelector('#edTitle');
            if (ti) {
              if (raw) ti.value = r.title;
              ti.focus();
            }
            if (!raw) return;
            var dd = w2.querySelector('#edDate'); if (dd) dd.value = r.date;
            var tt = w2.querySelector('#edTime'); if (tt) tt.value = r.time;
            var ll = w2.querySelector('#edList'); if (ll) ll.value = '收集箱';
            var est = w2.querySelector('#edEst'); if (est) est.value = '';
            if (r.tags.length) {
              var tagInp = w2.querySelector('#edTagInput');
              if (tagInp) {
                r.tags.forEach(function (g) {
                  tagInp.value = g;
                  var ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true });
                  tagInp.dispatchEvent(ev);
                });
                tagInp.value = '';
              }
            }
          }, 120);
        }, 200);
      });
      root.querySelector('#qaSave').addEventListener('click', function () {
        var r = parseQuick(input.value);
        if (!input.value.trim()) { toast('先写点内容'); return; }
        var t = {
          id: uid(), title: r.title, note: '', list: (S.selectedList || '收集箱'), tags: r.tags, prio: r.prio,
          important: r.prio === 'P0', urgent: r.prio === 'P0' || r.prio === 'P1',
          done: false, remindMode: '不提醒', remindCfg: null,
          date: r.date, time: r.time, estimate: 0, doneAt: '', sort: Math.floor(Date.now() / 1000) % 1000000, createdAt: ymd(today0())
        };
        if (S.selectedTag && t.tags.indexOf(S.selectedTag) === -1) t.tags.push(S.selectedTag);
        S.tasks.push(t);
        cacheLocal();
        clearDraft();
        closeModal();
        refreshAll();
        apiAddTask(t).then(function () { cacheLocal(); refreshAll(); });
        toast('已添加：' + r.title + (r.time ? ' · ' + r.time : ''));
      });
    }
  });
}

