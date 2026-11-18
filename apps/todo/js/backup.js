/* ==========================================================================
 * backup.js — 备份与导出（JSON / Markdown / 快照）
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 备份与导出 ---------- */
function downloadBlob(name, content, mime) {
  try {
    var blob = new Blob([content], { type: (mime || 'application/json') + ';charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url; a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { document.body.removeChild(a); URL.revokeObjectURL(url); }, 300);
    return true;
  } catch (e) { toast('导出失败，请换个浏览器试试'); return false; }
}
function exportJson() {
  var data = {
    app: 'schedule-desk', version: 1, exportedAt: new Date().toISOString(),
    tasks: S.tasks, habits: S.habits, countdowns: S.countdowns, pomodoros: S.pomodoros
  };
  if (downloadBlob('日程台备份-' + ymd(today0()) + '.json', JSON.stringify(data, null, 2))) {
    toast('已导出 ' + S.tasks.length + ' 个任务 · ' + S.habits.length + ' 个习惯');
  }
}
function exportCsv() {
  var head = ['标题', '清单', '标签', '优先级', '重要', '紧急', '已完成', '日期', '时间', '预计时长(分钟)', '完成时间', '重复', '备注'];
  var rows = S.tasks.map(function (t) {
    return [t.title, t.list, t.tags.join(' '), t.prio, t.important ? '是' : '否', t.urgent ? '是' : '否',
      t.done ? '是' : '否', t.date, t.time, t.estimate, t.doneAt, t.repeat || '', t.note].map(function (v) {
        var s = String(v === null || v === undefined ? '' : v).replace(/"/g, '""');
        return '"' + s + '"';
      }).join(',');
  });
  var csv = '\ufeff' + head.join(',') + '\n' + rows.join('\n');
  if (downloadBlob('日程台任务-' + ymd(today0()) + '.csv', csv, 'text/csv')) toast('已导出 CSV');
}
function parseBackupText(text) {
  var o = JSON.parse(String(text));
  if (!o || typeof o !== 'object') throw new Error('bad');
  return {
    tasks: o.tasks || [], habits: o.habits || [],
    countdowns: o.countdowns || [], pomodoros: o.pomodoros || []
  };
}
function importCount(d) {
  return d.tasks.length + d.habits.length + d.countdowns.length + d.pomodoros.length;
}
function normSubsInput(v) {
  if (!v) return [];
  if (Object.prototype.toString.call(v) === '[object Array]') {
    return v.map(function (x, i) {
      return {
        id: 's' + i,
        title: String(x.t || x.title || ''),
        min: Number(x.m || x.min) || 0,
        done: !!(x.d || x.done)
      };
    }).filter(function (x) { return !!x.title; });
  }
  return unpackSubs(v);
}
function applyBackup(data) {
  var queue = [];
  data.tasks.forEach(function (x) {
    var t = {
      id: '', title: x.title || '未命名', note: x.note || '', list: x.list || '收集箱',
      tags: x.tags || [], prio: x.prio || '', important: !!x.important, urgent: !!x.urgent,
      done: !!x.done, remindMode: x.remindMode || '不提醒', remindCfg: x.remindCfg || null,
      date: x.date || '', time: x.time || '', estimate: x.estimate || 0,
      subs: normSubsInput(x.subs || x['拆分']),
      repeat: x.repeat || x['重复'] || '',
      doneAt: x.doneAt || '', sort: x.sort || 0, createdAt: x.createdAt || ymd(today0())
    };
    (t.tags || []).forEach(function (g) { addCustomTag(g); });
    if (t.list && t.list !== '收集箱') addCustomList(t.list);
    queue.push(function () { S.tasks.push(t); return apiAddTask(t); });
  });
  data.habits.forEach(function (x) {
    var h = {
      id: '', name: x.name || '习惯', icon: x.icon || 'target', color: x.color || '#177CB0',
      target: x.target || 7, streak: x.streak || 0, total: x.total || 0,
      log: x.log || [], createdAt: x.createdAt || ymd(today0())
    };
    queue.push(function () { S.habits.push(h); return apiSaveHabit(h); });
  });
  data.countdowns.forEach(function (x) {
    var c = {
      id: '', name: x.name || '纪念日', type: x.type || '倒数日', date: x.date || '',
      note: x.note || '', color: x.color || '#177CB0', createdAt: x.createdAt || ymd(today0())
    };
    queue.push(function () { S.countdowns.push(c); return apiSaveCountdown(c); });
  });
  data.pomodoros.forEach(function (x) {
    var p = {
      id: '', task: x.task || '', type: x.type || '专注', duration: x.duration || 0,
      start: x.start || '', date: x.date || ''
    };
    queue.push(function () { S.pomodoros.push(p); return apiAddPomo(p); });
  });
  var i = 0, total = queue.length;
  if (!total) { toast('没有可导入的数据'); return; }
  toast('开始导入 ' + total + ' 条数据…');
  function step() {
    if (i >= total) {
      cacheLocal(); refreshAll();
      toast('导入完成：' + total + ' 条数据');
      return;
    }
    var fn = queue[i++];
    fn().then(function () {
      if (i % 10 === 0) toast('正在导入 ' + i + ' / ' + total);
      step();
    }).catch(function (e) { console.error('导入单条失败:', e); step(); });
  }
  step();
}
function openImport() {
  var pending = null;
  var html = '<div class="modal">' +
    '<div class="m-head"><h3>导入数据</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="banner" style="background:var(--brand-softer);border-color:#dbe6ff;color:var(--brand-2);margin:0">' +
    svgIcon('bulb') + '<span>导入是「追加」模式，不会覆盖现有数据。支持本工作台导出的 JSON 备份。</span></div>' +
    '<label class="file-drop" id="impDrop" for="impFile">' + svgIcon('upload') +
    '<b>点击选择备份文件</b><span>或把 .json 文件拖到这里</span></label>' +
    '<input type="file" id="impFile" accept=".json,application/json" class="file-input">' +
    '<div class="field"><label>或者粘贴备份内容</label>' +
    '<textarea class="inp" id="impText" placeholder="把备份文件里的内容整段粘贴到这里也可以" style="min-height:86px;font-size:12px"></textarea></div>' +
    '<div class="imp-info" id="impInfo"></div>' +
    '</div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    '<button class="btn btn-sec" id="impCancel">取消</button>' +
    '<button class="btn btn-pri" id="impOk" disabled>确认导入</button>' +
    '</div></div>';
  openModal(html, {
    onMount: function (root) {
      var info = root.querySelector('#impInfo');
      var okBtn = root.querySelector('#impOk');
      var drop = root.querySelector('#impDrop');
      var fileIn = root.querySelector('#impFile');
      var textIn = root.querySelector('#impText');
      function reset(msg) {
        pending = null;
        okBtn.disabled = true;
        okBtn.style.opacity = '.5';
        info.innerHTML = msg ? '<span class="warn">' + msg + '</span>' : '';
      }
      function setPending(data, from) {
        var n = importCount(data);
        if (!n) { reset('这个文件里没有可导入的数据（任务 / 习惯 / 纪念日 / 专注记录都是空的）。'); return; }
        pending = data;
        okBtn.disabled = false;
        okBtn.style.opacity = 1;
        info.innerHTML = '已识别（' + esc(from) + '）：任务 <b>' + data.tasks.length + '</b> · 习惯 <b>' +
          data.habits.length + '</b> · 纪念日 <b>' + data.countdowns.length + '</b> · 专注记录 <b>' +
          data.pomodoros.length + '</b><br>确认后会追加到现有数据末尾，已有数据不受影响。';
      }
      function readFile(f) {
        if (!f) return;
        var rd = new FileReader();
        rd.onload = function () {
          try { setPending(parseBackupText(rd.result), f.name); }
          catch (e) { console.error('解析失败:', e); reset('这个文件不是有效的 JSON 备份，请选择本工作台导出的 .json 文件。'); }
        };
        rd.onerror = function () { reset('文件读取失败，换一个文件试试。'); };
        rd.readAsText(f);
      }
      fileIn.addEventListener('change', function (e) { readFile(e.target.files && e.target.files[0]); });
      ['dragenter', 'dragover'].forEach(function (ev) {
        drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.add('over'); });
      });
      ['dragleave', 'drop'].forEach(function (ev) {
        drop.addEventListener(ev, function (e) { e.preventDefault(); drop.classList.remove('over'); });
      });
      drop.addEventListener('drop', function (e) {
        var f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
        if (f) readFile(f);
      });
      textIn.addEventListener('input', function () {
        var v = textIn.value.trim();
        if (!v) { reset(''); return; }
        try { setPending(parseBackupText(v), '粘贴内容'); }
        catch (e) { reset('内容还不是完整的 JSON，可能没复制全。'); }
      });
      root.querySelector('#impCancel').addEventListener('click', closeModal);
      okBtn.addEventListener('click', function () {
        if (!pending) return;
        var data = pending;
        closeModal();
        applyBackup(data);
      });
    }
  });
}
function openBackup() {
  openModal('<div class="modal">' +
    '<div class="m-head"><h3>数据备份</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="banner" style="background:var(--green-soft);border-color:var(--green);color:var(--text);margin:0">' +
    svgIcon('check') + '<span>数据已存在资料库在线表格中，换设备登录同一账号即可看到。建议每月额外导出一份 JSON 本地留底。</span></div>' +
    '<div class="field"><label>当前数据</label><div style="font-size:12.5px;color:var(--text-2);line-height:1.9">' +
    '任务 <b>' + S.tasks.length + '</b> 条 · 习惯 <b>' + S.habits.length + '</b> 个 · 纪念日 <b>' + S.countdowns.length + '</b> 个 · 专注记录 <b>' + S.pomodoros.length + '</b> 条</div></div>' +
    '<div style="display:flex;flex-direction:column;gap:8px">' +
    '<button class="btn btn-pri" id="bkExportJson" style="justify-content:flex-start;height:44px">' + svgIcon('download') + ' 导出 JSON 完整备份</button>' +
    '<button class="btn btn-sec" id="bkExportCsv" style="justify-content:flex-start;height:44px">' + svgIcon('download') + ' 导出任务 CSV（Excel 可打开）</button>' +
    '<button class="btn btn-sec" id="bkImport" style="justify-content:flex-start;height:44px">' + svgIcon('upload') + ' 导入备份 / 从文件恢复</button>' +
    '<button class="btn btn-sec" id="bkRestore" style="justify-content:flex-start;height:44px">' + svgIcon('refresh') + ' 恢复上次快照</button>' +
    '<button class="btn btn-sec" id="bkReseed" style="justify-content:flex-start;height:44px">' + svgIcon('refresh') + ' 重新生成示例数据</button>' +
    '<button class="btn btn-danger" id="bkClear" style="justify-content:flex-start;height:44px">' + svgIcon('trash') + ' 清空全部任务</button>' +
    '</div>' +
    '</div><div class="m-foot"><div style="font-size:11px;color:var(--text-3)">导出为完整备份，导入时逐条追加，可与旧备份合并</div></div></div>', {
    onMount: function (root) {
      root.querySelector('#bkExportJson').addEventListener('click', exportJson);
      root.querySelector('#bkExportCsv').addEventListener('click', exportCsv);
      root.querySelector('#bkImport').addEventListener('click', function () {
        closeModal();
        setTimeout(openImport, 200);
      });
      var snapBtn = root.querySelector('#bkRestore');
      if (snapBtn) {
        var snap = readSnapshot();
        if (!snap) { snapBtn.disabled = true; snapBtn.style.opacity = .5; snapBtn.title = '还没有快照'; }
        else {
          var dt = new Date(snap.at);
          snapBtn.innerHTML = svgIcon('refresh') + ' 恢复上次快照（' + (dt.getMonth() + 1) + '/' + dt.getDate() +
            ' ' + pad2(dt.getHours()) + ':' + pad2(dt.getMinutes()) + '，' + (snap.tasks || []).length + ' 条任务）';
        }
        snapBtn.addEventListener('click', function () {
          var sn = readSnapshot();
          if (!sn) return;
          confirmModal('恢复快照', '会用快照里的 ' + (sn.tasks || []).length + ' 条任务覆盖当前任务（当前 ' + S.tasks.length + ' 条）。', '恢复', function () {
            S.tasks = sn.tasks || [];
            S.habits = sn.habits || S.habits;
            S.countdowns = sn.countdowns || S.countdowns;
            cacheLocal(); refreshAll();
            toast('已恢复快照');
          });
        });
      }
      root.querySelector('#bkReseed').addEventListener('click', function () {
        confirmModal('重新生成示例数据', '会再写入一批示例任务（不影响已有数据）。确定吗？', '生成', function () {
          closeModal();
          setTimeout(function () { seedDemo(); }, 200);
          toast('正在写入示例数据…');
        });
      });
      root.querySelector('#bkClear').addEventListener('click', function () {
        takeSnapshot('清空任务前');
        typedConfirm('清空全部任务', '这会删除 <b>' + S.tasks.length + '</b> 条任务，且无法撤销。<br>删除前已在本机留了一份快照，可在「数据备份」里恢复。', '清空', function () {
          Promise.all(S.tasks.map(function (t) { return apiDeleteTask(t.id); })).then(function () {
            S.tasks = []; markSeeded(); cacheLocal(); refreshAll(); toast('已清空');
          });
        }, true);
      });
    }
  });
}
function openSettings() {
  openModal('<div class="modal settings">' +
    '<div class="m-head"><h3>设置</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><label>数据存储</label><div style="font-size:13.5px;color:var(--text-2);line-height:1.85">' +
    '工作台数据保存在你的资料库在线表格（4 张表：日程任务 / 习惯打卡 / 倒数纪念日 / 专注记录）。<br>' +
    '本机同时保留一份缓存，断网时可继续查看和操作。' +
    '</div></div>' +
    '<div class="field"><label>同步状态</label><div style="font-size:13.5px;color:var(--text-2)" id="stSync">' +
    (S.online ? '已连接资料库，数据实时同步' : '当前为离线模式，改动会在恢复后需要手动刷新') + '</div></div>' +
    '<div class="field"><label>本地快照<span class="hint">每天首次打开自动存一份，保留 7 天</span></label>' +
    '<div id="stSnaps" style="display:flex;flex-direction:column;gap:7px">' + dailySnapHtml() + '</div></div>' +
    '<div class="field"><label>艾宾浩斯提醒</label><div style="font-size:13.5px;color:var(--text-2);line-height:1.85">' +
    '在任务里开启「艾宾浩斯」后，会按 5 分钟 → 30 分钟 → 12 小时 → 1 / 2 / 4 / 7 / 15 天递增安排复习提醒。' +
    '提醒出现在顶部铃铛和「今天要处理」区域，不依赖浏览器通知权限。' +
    '</div></div>' +
    '<div class="field"><label>外观<span class="hint">选一套配色，立即生效，重新打开也记得</span></label>' +
    '<div class="theme-chips" id="stTheme">' + THEMES.map(function (t) {
      return '<button class="theme-chip' + (currentTheme() === t.k ? ' on' : '') + '" data-ththeme="' + t.k + '">' +
        themeDots(t) + t.name + '</button>';
    }).join('') + '</div></div>' +
    '<div class="field"><label>引用与致谢<span class="hint">外部依赖逐项登记</span></label>' +
    '<div style="font-size:13.5px;color:var(--text-2);line-height:1.955">' +
    '· <b>图标</b>：全部内联 SVG 手写，未使用图标库<br>' +
    '· <b>图表</b>：手写 SVG / CSS 绘制，未使用图表库<br>' +
    '· <b>数据存储</b>：WorkBuddy 资料库在线数据表（4 张表）<br>' +
    '· <b>配色</b>：中国传统色 —— 靛青 #177CB0（主色）、朱砂 #C3272B、杏黄 #C8892B、竹青 #5E8C6A、绛紫 #7A4E63、石青 #1685A9、宣纸 #F7F3EA（底）、玄色 #2A2925（字）；色名与色值参照 sealuo.com/category/all 传统色卡整理<br>' +
    '· <b>字体</b>：霞鹜文楷 GB — LXGW WenKai GB，作者 LXGW，SIL Open Font License 1.1；经 jsDelivr CDN 分片加载（lxgw-wenkai-gb-web），加载失败自动回落到系统字体<br>' +
    '· <b>节假日数据</b>：holiday.ailcc.com 公开接口（GET /api/holiday/next/{date}），仅取「下一个法定节假日」，每日缓存 6 小时；接口不可用时用内置的固定日期表兜底，并标注「预估」' +
    '</div></div>' +
    '<div class="field"><label>单网页做不到的事</label><div style="font-size:13.5px;color:var(--text-2);line-height:1.95">' +
    '· 系统级推送通知：页面在 iframe 里无法注册 Service Worker，关掉页面就收不到提醒<br>' +
    '· 真正的离线可用：同理，没有 Service Worker 缓存<br>' +
    '· 桌面 / 锁屏小组件：系统能力，网页无入口<br>' +
    '· 多人实时协同：没有长连接，只能靠刷新；同一账号多端会互相覆盖<br>' +
    '· 假期数据准确性：第三方免费接口，限流 31 次/分钟，官方未公布次年安排时会用固定日期预估' +
    '</div></div>' +
    '<div class="field"><label>隐私</label><div style="font-size:13.5px;color:var(--text-2);line-height:1.85">' +
    '页面发布后链接可访问，但数据在你的资料库账号下，其他人打开看到的是空数据。' +
    '</div></div>' +
    '<div style="display:flex;flex-direction:column;gap:8px">' +
    '<button class="btn btn-sec" id="stReload" style="justify-content:flex-start;height:42px">' + svgIcon('refresh') + ' 重新从云端加载</button>' +
    '<button class="btn btn-danger" id="stClearAll" style="justify-content:flex-start;height:42px">' + svgIcon('trash') + ' 清空全部数据（含习惯 / 纪念日）</button>' +
    '</div></div>' +
    '<div class="m-foot"><div style="font-size:11px;color:var(--text-3)">日程台 ' + APP_VERSION + ' · 作者 workbuddy &amp; bjl1015 · 单文件工作台</div></div></div>', {
    onMount: function (root) {
      Array.prototype.forEach.call(root.querySelectorAll('[data-ththeme]'), function (b) {
        b.addEventListener('click', function () {
          setTheme(b.getAttribute('data-ththeme'));
          Array.prototype.forEach.call(root.querySelectorAll('[data-ththeme]'), function (x) {
            x.className = 'theme-chip' + (x.getAttribute('data-ththeme') === currentTheme() ? ' on' : '');
          });
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-snaprestore]'), function (b) {
        b.addEventListener('click', function () {
          var day = b.getAttribute('data-snaprestore');
          closeModal();
          setTimeout(function () { restoreDailySnap(day); }, 220);
        });
      });
      root.querySelector('#stReload').addEventListener('click', function () {
        closeModal(); loadAll(); toast('正在重新加载…');
      });
      root.querySelector('#stClearAll').addEventListener('click', function () {
        takeSnapshot('清空全部数据前');
        typedConfirm('清空全部数据', '会删除所有任务、习惯、纪念日（专注记录保留），且无法撤销。<br>删除前已在本机留了一份快照。', '全部清空', function () {
          var jobs = [];
          S.tasks.forEach(function (t) { jobs.push(apiDeleteTask(t.id)); });
          S.habits.forEach(function (h) { jobs.push(apiDeleteHabit(h.id)); });
          S.countdowns.forEach(function (c) { jobs.push(apiDeleteCountdown(c.id)); });
          Promise.all(jobs).then(function () {
            S.tasks = []; S.habits = []; S.countdowns = []; S.pomodoros = [];
            markSeeded(); cacheLocal(); refreshAll(); toast('已全部清空');
          });
        }, true);
      });
    }
  });
}

