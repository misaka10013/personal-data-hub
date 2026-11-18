/* ==========================================================================
 * editors.js — 提醒中心 / 习惯编辑器 / 纪念日编辑器
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 提醒中心 ---------- */
function openReminderCenter() {
  var pend = pendingReminders();
  var upcoming = [];
  S.tasks.forEach(function (t) {
    var r = nextReminder(t);
    if (r && !r.overdue && r.at - Date.now() < 86400000) upcoming.push({ task: t, r: r });
  });
  upcoming.sort(function (a, b) { return a.r.at - b.r.at; });
  var bodyHtml = '';
  if (!pend.length && !upcoming.length) {
    bodyHtml = '<div style="text-align:center;padding:22px 0;color:var(--text-3);font-size:12.5px">暂时没有待复习的提醒</div>';
  } else {
    if (pend.length) {
      bodyHtml += '<div class="sec-head" style="margin-top:0"><h3 style="color:var(--red)">待复习 / 已到期</h3><span class="meta">' + pend.length + ' 条</span><span class="line"></span></div>';
      bodyHtml += pend.map(function (it) {
        var stage = ebStageName(it.r.offset);
        return '<div style="display:flex;align-items:center;gap:9px;padding:9px 10px;border-radius:9px;background:var(--red-soft);margin-bottom:5px">' +
          '<span style="font-size:10.5px;font-weight:700;color:var(--red);white-space:nowrap">' + esc(stage) + '</span>' +
          '<span style="flex:1;font-size:13px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.task.title) + '</span>' +
          '<button class="btn btn-sm btn-sec" data-rack="' + esc(it.task.id) + '|' + it.r.idx + '">知道了</button>' +
          '<button class="btn btn-sm btn-pri" data-rdone="' + esc(it.task.id) + '">完成</button></div>';
      }).join('');
    }
    if (upcoming.length) {
      bodyHtml += '<div class="sec-head"><h3>24 小时内</h3><span class="meta">' + upcoming.length + ' 条</span><span class="line"></span></div>';
      bodyHtml += upcoming.slice(0, 12).map(function (it) {
        var d = new Date(it.r.at);
        return '<div style="display:flex;align-items:center;gap:9px;padding:8px 10px;border-radius:9px;background:var(--purple-soft);margin-bottom:5px">' +
          '<span style="font-size:10.5px;font-weight:700;color:var(--purple);white-space:nowrap">' + esc(ebStageName(it.r.offset)) + '</span>' +
          '<span style="flex:1;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(it.task.title) + '</span>' +
          '<span style="font-size:11px;color:var(--text-3);white-space:nowrap">' + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + '</span></div>';
      }).join('');
    }
  }
  openModal('<div class="modal">' +
    '<div class="m-head"><h3>提醒中心</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' + bodyHtml + '</div>' +
    '<div class="m-foot"><div style="font-size:11px;color:var(--text-3)">艾宾浩斯提醒会按 5 分钟 → 30 分钟 → 12 小时 → 1/2/4/7/15 天递增推送</div></div></div>', {
    onMount: function (root) {
      root.addEventListener('click', function (e) {
        var ack = e.target.closest('[data-rack]');
        if (ack) {
          var parts = ack.getAttribute('data-rack').split('|');
          var t = findTask(parts[0]);
          if (t && t.remindCfg) {
            t.remindCfg.read = t.remindCfg.read || [];
            t.remindCfg.read.push(parseInt(parts[1], 10));
            cacheLocal(); apiUpdateTask(t, ['提醒设置']); closeModal(); refreshAll();
            toast('已标记为已读');
          }
          return;
        }
        var dn = e.target.closest('[data-rdone]');
        if (dn) { var id = dn.getAttribute('data-rdone'); closeModal(); toggleDone(id); }
      });
    }
  });
}
function ebStageName(off) {
  if (off === 0) return '准时';
  if (off < 60) return off + ' 分钟';
  if (off < 1440) return Math.round(off / 60) + ' 小时';
  return Math.round(off / 1440) + ' 天';
}
/* ---------- 习惯编辑器 ---------- */
var HABIT_ICONS = ['sun', 'book', 'fire', 'heart', 'coffee', 'target', 'moon', 'star'];
function openHabitEditor(id) {
  var h = id ? findHabit(id) : null;
  var isNew = !h;
  if (isNew) h = { id: '', name: '', icon: 'target', color: '#177CB0', target: 7, streak: 0, total: 0, log: [], createdAt: ymd(today0()) };
  var sel = { icon: h.icon, color: h.color };
  function iconHtml() {
    return HABIT_ICONS.map(function (k) {
      return '<button class="chip-p' + (sel.icon === k ? ' on' : '') + '" data-hi="' + k + '" style="width:42px;height:38px;padding:0;display:flex;align-items:center;justify-content:center">' + svgIcon(k) + '</button>';
    }).join('');
  }
  openModal('<div class="modal">' +
    '<div class="m-head"><h3>' + (isNew ? '新建习惯' : '编辑习惯') + '</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><label>习惯名称</label><input class="inp" id="hbName" autofocus value="' + esc(h.name) + '" placeholder="例：早起 6:30 / 阅读 30 分钟"></div>' +
    '<div class="field"><label>图标</label><div class="chip-pick" id="hbIcons">' + iconHtml() + '</div></div>' +
    '<div class="field"><label>颜色</label><div style="display:flex;gap:9px;flex-wrap:wrap" id="hbColors">' + colorSwatches(sel.color, 'data-hc') + '</div></div>' +
    '<div class="field"><label>每周目标<span class="hint">天 / 周</span></label>' +
    '<div class="chip-pick" id="hbTarget">' + [1, 2, 3, 4, 5, 6, 7].map(function (n) {
      return '<button class="chip-p' + (h.target === n ? ' on' : '') + '" data-ht="' + n + '">' + n + ' 天</button>';
    }).join('') + '</div></div>' +
    '</div>' +
    '<div class="m-foot">' + (isNew ? '' : '<button class="btn btn-danger btn-sm" id="hbDel">删除</button>') +
    '<div class="spacer"></div><button class="btn btn-sec" id="hbCancel">取消</button>' +
    '<button class="btn btn-pri" id="hbSave">' + (isNew ? '创建习惯' : '保存') + '</button></div></div>', {
    onMount: function (root) {
      var target = h.target;
      Array.prototype.forEach.call(root.querySelectorAll('[data-hi]'), function (b) {
        b.addEventListener('click', function () {
          sel.icon = b.getAttribute('data-hi');
          root.querySelector('#hbIcons').innerHTML = iconHtml();
          bindIcons();
        });
      });
      function bindIcons() {
        Array.prototype.forEach.call(root.querySelectorAll('[data-hi]'), function (b) {
          b.addEventListener('click', function () {
            sel.icon = b.getAttribute('data-hi');
            root.querySelector('#hbIcons').innerHTML = iconHtml();
            bindIcons();
          });
        });
      }
      bindIcons();
      Array.prototype.forEach.call(root.querySelectorAll('[data-hc]'), function (b) {
        b.addEventListener('click', function () {
          sel.color = b.getAttribute('data-hc');
          root.querySelector('#hbColors').innerHTML = colorSwatches(sel.color, 'data-hc');
          bindColors();
        });
      });
      function bindColors() {
        Array.prototype.forEach.call(root.querySelectorAll('[data-hc]'), function (b) {
          b.addEventListener('click', function () {
            sel.color = b.getAttribute('data-hc');
            root.querySelector('#hbColors').innerHTML = colorSwatches(sel.color, 'data-hc');
            bindColors();
          });
        });
      }
      bindColors();
      Array.prototype.forEach.call(root.querySelectorAll('[data-ht]'), function (b) {
        b.addEventListener('click', function () {
          target = parseInt(b.getAttribute('data-ht'), 10);
          Array.prototype.forEach.call(root.querySelectorAll('[data-ht]'), function (x) { x.className = 'chip-p'; });
          b.className = 'chip-p on';
        });
      });
      root.querySelector('#hbCancel').addEventListener('click', closeModal);
      var del = root.querySelector('#hbDel');
      if (del) del.addEventListener('click', function () {
        confirmModal('删除习惯', '删除后所有打卡记录都会消失，确定吗？', '删除', function () {
          S.habits = S.habits.filter(function (x) { return x.id !== h.id; });
          cacheLocal(); refreshAll(); apiDeleteHabit(h.id); toast('已删除');
        }, true);
      });
      root.querySelector('#hbSave').addEventListener('click', function () {
        var nm = (root.querySelector('#hbName').value || '').trim();
        if (!nm) { toast('给习惯起个名字'); return; }
        h.name = nm; h.icon = sel.icon; h.color = sel.color; h.target = target;
        if (isNew) {
          h.id = uid();
          h.createdAt = ymd(today0());
          S.habits.push(h);
          closeModal(); cacheLocal(); refreshAll();
          apiSaveHabit(h).then(function () { cacheLocal(); refreshAll(); toast('习惯已创建'); });
        } else {
          closeModal(); cacheLocal(); refreshAll();
          apiSaveHabit(h).then(function () { toast('已保存'); });
        }
      });
    }
  });
}

/* ---------- 纪念日编辑器 ---------- */
function openCountdownEditor(id) {
  var c = null;
  if (id) {
    c = S.countdowns.filter(function (x) { return x.id === id; })[0];
    if (!c && String(id).indexOf('sys:') === 0) {
      var sy = String(id).slice(4);
      c = S.countdowns.filter(function (x) { return x.sys === sy; })[0];
    }
  }
  var isNew = !c;
  if (isNew) c = { id: '', name: '', type: '倒数日', date: ymd(addDays(today0(), 30)), note: '', color: '#177CB0', createdAt: ymd(today0()) };
  var sel = { type: c.type, color: c.color };
  openModal('<div class="modal">' +
    '<div class="m-head"><h3>' + (isNew ? '添加纪念日' : '编辑纪念日') + '</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    (c.sys ? '<div class="banner" style="background:var(--red-soft);border-color:#F0CFCB;color:#A61F23;margin:0">' +
      svgIcon('alert') + '<span>系统项：日期由假期接口每天自动更新，不能删除，也不能改日期。</span></div>' : '') +
    '<div class="field"><label>名称</label><input class="inp" id="cdName" autofocus value="' + esc(c.name) + '" placeholder="例：项目上线日 / 结婚纪念日"' + (c.sys ? ' disabled' : '') + '></div>' +
    '<div class="field"><label>类型</label><div class="seg" id="cdType">' +
    ['倒数日', '纪念日', '生日'].map(function (t) {
      return '<button data-cdt="' + t + '" class="' + (c.type === t ? 'on' : '') + '">' + t + '</button>';
    }).join('') + '</div>' +
    '<div class="hint">倒数日只算一次；纪念日 / 生日每年自动循环</div></div>' +
    '<div class="field"><label>日期</label><input class="inp" type="date" id="cdDate" value="' + esc(c.date) + '"' + (c.sys ? ' disabled' : '') + '></div>' +
    '<div class="field"><label>分组<span class="hint">同类日子放一起，标题可拖动排序</span></label>' +
    '<input class="inp" id="cdGroup" value="' + esc(c.group || '') + '" placeholder="假期 / 生日 / 纪念日 / 旅行">' +
    '<div class="chip-pick" id="cdGroupPick">' + ['假期', '生日', '纪念日', '旅行', '目标', '其他'].map(function (g) {
      return '<button class="chip-p' + (cdGroupOf(c) === g ? ' on' : '') + '" data-cdg="' + g + '">' + g + '</button>';
    }).join('') + '</div></div>' +
    '<div class="field"><label>备注</label><input class="inp" id="cdNote" value="' + esc(c.note) + '" placeholder="可选"></div>' +
    '<div class="field"><label>颜色</label><div style="display:flex;gap:9px;flex-wrap:wrap" id="cdColors">' + colorSwatches(sel.color, 'data-cdc') + '</div></div>' +
    '</div><div class="m-foot">' + (isNew || c.sys ? '' : '<button class="btn btn-danger btn-sm" id="cdDel">删除</button>') +
    '<div class="spacer"></div><button class="btn btn-sec" id="cdCancel">取消</button>' +
    '<button class="btn btn-pri" id="cdSave">' + (isNew ? '添加' : '保存') + '</button></div></div>', {
    onMount: function (root) {
      Array.prototype.forEach.call(root.querySelectorAll('[data-cdt]'), function (b) {
        b.addEventListener('click', function () {
          sel.type = b.getAttribute('data-cdt');
          Array.prototype.forEach.call(root.querySelectorAll('[data-cdt]'), function (x) { x.className = ''; });
          b.className = 'on';
        });
      });
      function bindColors() {
        Array.prototype.forEach.call(root.querySelectorAll('[data-cdc]'), function (b) {
          b.addEventListener('click', function () {
            sel.color = b.getAttribute('data-cdc');
            root.querySelector('#cdColors').innerHTML = colorSwatches(sel.color, 'data-cdc');
            bindColors();
          });
        });
      }
      bindColors();
      var gInp = root.querySelector('#cdGroup');
      Array.prototype.forEach.call(root.querySelectorAll('[data-cdg]'), function (b) {
        b.addEventListener('click', function () {
          gInp.value = b.getAttribute('data-cdg');
          Array.prototype.forEach.call(root.querySelectorAll('[data-cdg]'), function (x) { x.className = 'chip-p'; });
          b.className = 'chip-p on';
        });
      });
      root.querySelector('#cdCancel').addEventListener('click', closeModal);
      var del = root.querySelector('#cdDel');
      if (del) del.addEventListener('click', function () {
        confirmModal('删除纪念日', '确定删除「' + esc(c.name) + '」？', '删除', function () {
          S.countdowns = S.countdowns.filter(function (x) { return x.id !== c.id; });
          cacheLocal(); refreshAll(); apiDeleteCountdown(c.id); toast('已删除');
        }, true);
      });
      root.querySelector('#cdSave').addEventListener('click', function () {
        var nm = (root.querySelector('#cdName').value || '').trim();
        var dv = root.querySelector('#cdDate').value;
        if (!nm) { toast('写个名字'); return; }
        if (!dv) { toast('选一个日期'); return; }
        if (!c.sys) { c.name = nm; c.type = sel.type; c.date = dv; }
        c.color = sel.color;
        c.group = (root.querySelector('#cdGroup').value || '').trim();
        c.note = (root.querySelector('#cdNote').value || '').trim();
        if (isNew) {
          c.id = uid(); c.createdAt = ymd(today0());
          S.countdowns.push(c);
          closeModal(); cacheLocal(); refreshAll();
          apiSaveCountdown(c).then(function () { cacheLocal(); refreshAll(); toast('已添加'); });
        } else {
          closeModal(); cacheLocal(); refreshAll();
          apiSaveCountdown(c).then(function () { toast('已保存'); });
        }
      });
    }
  });
}

