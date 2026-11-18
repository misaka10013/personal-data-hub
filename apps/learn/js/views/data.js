/* ============================================================
   视图 · 数据（导入 / 导出 / 同步）
   ------------------------------------------------------------
   对应「数据归自己」这个核心诉求。当前是原型，按钮为占位。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router;

  function render(box) {
    box.appendChild(U.el('h1', 'page-title', '⚙️ 数据'));
    box.appendChild(U.el('p', 'page-subtitle', '数据归自己　·　全部私有，只有登录后能看'));

    /* ---------- 装到手机桌面（PWA，2026-10-28 加） ----------
       为什么要专门给一张卡，而不是「浏览器自带入口就够了」：
         · Android 的安装藏在菜单里（⋮ → 安装应用），不知道去哪找就永远装不上；
         · iOS **没有** beforeinstallprompt 事件，只能手动「分享 → 添加到主屏幕」，
           而 Safari 底部那个方框箭头图标，大部分人不知道是干什么用的。
       已经装过的（standalone 打开）整张卡不显示 —— 装完还看到"去安装"只会让人困惑。 */
    (function () {
      var standalone = false;
      try {
        standalone = !!(window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) ||
                     window.navigator.standalone === true;
      } catch (e) { standalone = false; }
      if (standalone) return;

      var ua = navigator.userAgent || '';
      /* iPadOS 13+ 的 UA 是 Macintosh，只能靠触点数区分 */
      var isIOS = /iPad|iPhone|iPod/.test(ua) ||
                  (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);

      var ci = U.el('section', 'card');
      ci.innerHTML = '<h2>📲 装到手机桌面</h2>' +
        '<p class="meta">装成应用后是全屏、没有地址栏，图标直接放在手机桌面上，点开即用。' +
        '标准 PWA，不是套壳 —— 和网页版共用同一份数据，装完这边继续能用。</p>';

      var row = U.el('div', 'btn-row');
      if (window.__installPrompt) {
        /* 浏览器已经说「可以装了」——直接给按钮，比教人翻菜单省事 */
        var btn = U.el('button', 'btn btn-primary', '立即安装');
        btn.onclick = function () {
          var p = window.__installPrompt;
          if (!p) { U.toast('浏览器这一会儿又收回了安装入口，用下面的手动方式吧'); return; }
          try { p.prompt(); } catch (e) { U.toast('安装弹窗打不开，用手动方式吧'); return; }
          p.userChoice.then(function () {
            window.__installPrompt = null;
            Router.load();          /* 装完卡片自己消失 */
          }).catch(function () { window.__installPrompt = null; });
        };
        row.appendChild(btn);
      } else {
        row.appendChild(U.el('div', 'meta', isIOS
          ? 'iPhone / iPad：用 <b>Safari</b> 打开本页 → 底部「分享」图标（方框加箭头）→ 往下找「添加到主屏幕」'
          : 'Android / 电脑：用 Chrome 或 Edge 打开本页 → 右上角菜单（⋮）→「安装应用」或「添加到主屏幕」' +
            '<br><span class="hint-inline">（刚打开页面时安装入口有时要等几秒才出现，刷新一下就能看到）</span>'));
      }
      ci.appendChild(row);
      box.appendChild(ci);
    })();

    /* ---------- 本地概览 ---------- */
    var totalItems = 0, totalNotes = 0, unloaded = 0;
    DB.PROJECTS.forEach(function (p) {
      /* ⚠️ 归档项目的题目**没有加载进内存**（items 为空），直接数会少一截。
         题数用后端 count() 给的 total 兜底；笔记只能数已加载的部分，
         所以单独记 unloaded 个项目，界面上要说清楚，别让「笔记 300 条」看起来像全量。 */
      totalItems += p.loaded ? p.items.length : (p.total || 0);
      if (!p.loaded) unloaded++;
      p.items.forEach(function (i) { if (i.note && i.note.trim()) totalNotes++; });
    });

    var c1 = U.el('section', 'card');
    c1.innerHTML = '<h2>数据概览</h2>';
    var strip = U.el('div', 'stat-strip');
    strip.style.marginBottom = '0';
    strip.innerHTML =
      cell('项目', DB.PROJECTS.length) +
      cell('题目', totalItems) +
      cell('复习事件', DB.totalReviews()) +
      cell('目标', DB.GOALS.length) +
      cell('笔记', totalNotes) +
      cell('周复盘', Object.keys(DB.WEEKLY).length);
    c1.appendChild(strip);
    function cell(l, v) {
      return '<div class="cell"><span>' + l + '</span><b>' + v + '</b></div>';
    }
    box.appendChild(c1);

    /* ---------- 本地缓存（2026-10-27 加） ----------
       为什么要给用户一个开关：
         缓存能让开页从 4 秒降到 1.7 秒，但它也是一层「看不见的状态」——
         万一哪天界面和数据对不上，第一个该怀疑的就是它。
         与其让人去浏览器设置里翻 IndexedDB，不如给一个明确的「清除」。 */
    var cc = U.el('section', 'card');
    cc.innerHTML = '<h2>⚡ 本地缓存</h2>' +
      '<p class="meta">题目明细会存在浏览器本地（IndexedDB），这样第二次开页不用重新下载 3MB。' +
      '缓存只用来加速，不是数据源 —— 清掉它只会让下次加载慢一点，不会丢任何数据。</p>';
    var cRow = U.el('div', 'btn-row');
    var cInfo = U.el('span', 'pill grey', '检测中…');
    cRow.appendChild(cInfo);
    var cClear = U.el('button', 'btn btn-ghost btn-sm', '清除本地缓存');
    cClear.onclick = function () {
      root.LearnCache.clear().then(function () {
        cInfo.textContent = '暂无缓存';
        U.toast('已清除本地缓存，下次打开会重新下载题目');
      }).catch(function (e) {
        U.toast('⚠️ 清除失败：' + ((e && e.message) || e));
      });
    };
    cRow.appendChild(cClear);
    cc.appendChild(cRow);
    box.appendChild(cc);

    root.LearnCache.get('snapshot').then(function (snap) {
      if (!snap) { cInfo.textContent = '暂无缓存'; return; }
      var kb = Math.round(JSON.stringify(snap).length / 1024);
      var at = snap.at ? new Date(snap.at).toLocaleString() : '—';
      cInfo.textContent = '已缓存 · 约 ' + kb + ' KB · ' + at;
    }).catch(function () { cInfo.textContent = 'IndexedDB 不可用（每次都会全量加载）'; });

    /* ---------- 导入 ---------- */
    var c2 = U.el('section', 'card');
    c2.innerHTML = '<h2>📥 导入题目</h2>' +
      '<p class="meta">拿本地 AI 把资料整理成题目，导出 JSON 后在这里灌进来 —— 这是本项目「导入是一等公民」的落点</p>' +
      '<div class="hint">支持<b>粘贴 JSON</b> / <b>上传 .json 文件</b> / <b>直接拖文件进输入框</b>。' +
      '导入前会先<b>预检</b>：格式问题定位到第几条错在哪，已存在的题（rid 相同）自动跳过 —— ' +
      '所以同一份 JSON 导两次不会插两份，坏数据也不会把整批搞崩。</div>';
    var r2 = U.el('div', 'btn-row');
    var b21 = U.el('button', 'btn btn-primary', '粘贴 JSON 导入');
    b21.onclick = function () { root.Import.open(null); };
    r2.appendChild(b21);
    var b22 = U.el('button', 'btn btn-ghost', '上传文件');
    b22.onclick = function () { root.Import.open(null); };
    r2.appendChild(b22);
    var b23 = U.el('button', 'btn btn-ghost', '下载 JSON 契约示例');
    b23.onclick = function () {
      var a = document.createElement('a');
      var blob = new Blob([root.Import.SAMPLE], { type: 'application/json' });
      a.href = URL.createObjectURL(blob);
      a.download = 'learn-items-sample.json';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      U.toast('契约示例已下载（里面有 4 种题型的正确写法）');
    };
    r2.appendChild(b23);
    var b24 = U.el('button', 'btn btn-ghost', '下载出题 prompt');
    b24.onclick = function () {
      var a = document.createElement('a');
      var blob = new Blob([root.Import.PROMPT], { type: 'text/plain;charset=utf-8' });
      a.href = URL.createObjectURL(blob);
      a.download = 'learn-prompt.txt';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      U.toast('prompt 模板已下载 —— 贴给本地 AI 就能按契约出题');
    };
    r2.appendChild(b24);
    c2.appendChild(r2);
    box.appendChild(c2);

    /* ---------- 已删除的两块（2026-10-23）----------
       ① 句子库同步：后端 `/sentences/*` 在 AI 接口 v36 里整体退场（线上实测 404），
          博客 `/sentences/` 页面 2026-10-17 也下架了 —— 「单向回写」没有目标可写。
          句子库数据没丢：它作为**普通项目**留在学习库里（1493 道题），
          原始数据在 `_archive/sentences-2026-10-17/`。
       ② 内置种子（印尼语）：做过一版「点按钮自动建项目 + 灌 1731 题」，已撤。
          理由：那是一份**静态数据**，不该长成一个 UI 入口。正确形态是标准的
          导入 JSON（走「导入题目」那套预检 + rid 幂等），文件在
          `_archive/indonesia-2026-10-23/indonesia-items.json`。
       ③ 顺带修掉一个真 bug：上面这段注释原来**没有闭合**，导致下面「导出」卡
          的整段代码（94–109 行）一直被吞在注释里 —— 那张卡从来没渲染过。
          导出卡本身是三个占位按钮（点了只弹 toast），已随本轮一起删掉，
          等「整库快照备份」真做的时候再按实际需求重建，不做占位。 */

    /* ---------- 完整备份 ---------- */
    var c3 = U.el('section', 'card');
    c3.innerHTML = '<h2>💾 完整备份</h2>' +
      '<p class="meta">项目 / 题目 / 复习事件 / 目标 / 周复盘 —— 一次导出成一个 JSON，存到本机</p>' +
      '<div class="hint">' +
      '<b>为什么必须能备份</b>：数据只在云数据库<b>一份</b>，个人版套餐没有数据回档，误删无法回滚。' +
      '复习事件是唯一不可再生的资产 —— 题库随时能再抓，你自己的答对答错记录抓不回来。<br>' +
      '<b>为什么要分页</b>：事件流会一直变长，一次导「全部」会撞云函数响应上限 —— ' +
      '那不是一个请求失败，而是整个备份都拿不到。这里按 1500 条一页拉，拉完拼成一个文件。' +
      '</div>';
    var r3 = U.el('div', 'btn-row');
    var b31 = U.el('button', 'btn btn-primary', '💾 下载完整备份');
    var st3 = U.el('p', 'hint', '');
    r3.appendChild(b31);
    b31.onclick = function () { runBackup(b31, st3); };
    c3.appendChild(r3);
    c3.appendChild(st3);
    box.appendChild(c3);

    /* ---------- 校验备份文件 ---------- */
    var c4 = U.el('section', 'card');
    c4.innerHTML = '<h2>🔍 校验备份文件</h2>' +
      '<p class="meta">读一份备份 JSON，检查它<b>完整不完整、能不能用来恢复</b> —— 只检查，不写库</p>' +
      '<div class="hint">没验过的备份不叫备份，只叫「一个文件」。' +
      '这一步只在本机算：counts 与数组实际长度是否一致、事件 id 有没有重复、' +
      '事件指向的题在不在备份里、日期范围是否连续，最后和当前云端条数对比一眼。</div>';
    var inp = document.createElement('input');
    inp.type = 'file'; inp.accept = '.json,application/json';
    inp.style.display = 'none';
    var r4 = U.el('div', 'btn-row');
    var b41 = U.el('button', 'btn btn-ghost', '选择备份文件校验');
    b41.onclick = function () { inp.click(); };
    r4.appendChild(b41);
    var st4 = U.el('div', 'hint', '');
    c4.appendChild(r4); c4.appendChild(inp); c4.appendChild(st4);
    box.appendChild(c4);
    inp.onchange = function () {
      var f = inp.files && inp.files[0];
      if (!f) return;
      var fr = new FileReader();
      fr.onload = function () { verifyBackup(String(fr.result || ''), st4); };
      fr.onerror = function () { st4.innerHTML = '❌ 读文件失败'; };
      fr.readAsText(f);
      inp.value = '';
    };


    /* ---------- 数据契约（提醒不可逆的事） ---------- */
    var c5 = U.el('section', 'card');
    c5.innerHTML = '<h2>⚠️ 数据契约（唯一不可逆的部分）</h2>' +
      '<p class="meta">复习事件是将来 AI 分析唯一的原料 —— 少记一个字段就永远补不回来（历史无法追溯）</p>';
    var tb = U.el('table', 'tbl');
    tb.innerHTML = '<tr><th>字段</th><th>位置</th><th>为什么现在就要有</th></tr>' +
      row('rid', 'items / reviews', '导入幂等键 —— 导 1000 题时重复点击不能重复插入') +
      row('sessionId', 'reviews', '会话不落库，但事件要带 id；没它就永远做不了会话级分析') +
      row('goalId', 'reviews（可空）', '将来按目标统计进度') +
      row('mode', 'reviews', '区分「到期复习」与「顺手练」—— 事后无法区分') +
      row('source', 'items', 'manual / import / sentence，用于「重新同步」判断哪些该覆盖');
    function row(a, b, c) {
      return '<tr><td><code>' + a + '</code></td><td>' + b + '</td><td>' + c + '</td></tr>';
    }
    c5.appendChild(tb);
    c5.appendChild(U.el('p', 'hint',
      '这五个字段现在加成本是 0；事后加，历史数据永久补不回来。所以即使后端整体推迟，也要先把这一条冻结。'));
    box.appendChild(c5);
  }


  /* ============================================================
     备份 / 校验
     ------------------------------------------------------------
     放在视图函数外面：这两块逻辑比布局长，塞进 render 会把界面代码淹掉。
     ============================================================ */
  function saveJson(name, text) {
    var a = document.createElement('a');
    var blob = new Blob([text], { type: 'application/json' });
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
  }

  /* 分页拉全 → 自校验 → 落盘
     ⚠️ 校验不过就**不生成文件**：宁可让人重来一次，也不给一个"看起来成功"的残缺备份。
        这是这一块唯一重要的设计决定 —— 备份的下限是「要么完整，要么明确失败」。 */
  function runBackup(btn, st) {
    var PAGE = 1500;
    var t0 = Date.now();
    var acc = { projects: [], items: [], goals: [], weekly: [], reviews: [] };
    var offset = 0, pages = 0, total = -1, first = null;

    btn.disabled = true;
    st.textContent = '正在准备…';

    function step() {
      return root.API.exportPage({
        offset: offset, limit: PAGE, only: pages ? 'reviews' : ''
      }).then(function (r) {
        if (!r.ok) throw new Error(r.msg || '导出失败');
        var d = r.data || {};
        var dd = d.data || {};
        if (!pages) {
          acc.projects = dd.projects || [];
          acc.items = dd.items || [];
          acc.goals = dd.goals || [];
          acc.weekly = dd.weekly || [];
          first = d;
          total = Number(d.totalReviews);
          if (!isFinite(total)) total = -1;
        }
        var page = dd.reviews || [];
        Array.prototype.push.apply(acc.reviews, page);
        pages++;
        offset = isFinite(Number(d.nextOffset)) ? Number(d.nextOffset) : (offset + page.length);
        st.textContent = '正在拉取… 事件 ' + acc.reviews.length +
          (total >= 0 ? ' / ' + total : '') + ' 条（第 ' + pages + ' 页）';
        if (d.more && page.length) return step();
        return first || d;
      });
    }

    step().then(function (d) {
      d = d || {};
      var bad = [];
      if (total >= 0 && acc.reviews.length !== total) {
        bad.push('事件只拉到 ' + acc.reviews.length + ' 条，云端共 ' + total + ' 条');
      }
      var tr = d.truncated || {};
      if (tr.items || tr.projects || tr.goals || tr.weekly) {
        bad.push('题目/项目/目标/周复盘有一项达到单次上限，没导全');
      }
      var seen = Object.create(null), dup = 0;
      acc.reviews.forEach(function (x) {
        var id = String((x && x._id) || '');
        if (!id) return;
        if (seen[id]) dup++; else seen[id] = 1;
      });
      if (dup) bad.push('事件里有 ' + dup + ' 条重复 id（多半是翻页时又练了几题，重来即可）');

      btn.disabled = false;
      if (bad.length) {
        st.innerHTML = '❌ <b>备份没通过校验，没有生成文件</b>：' + bad.join('；') + '。请再点一次。';
        return;
      }
      var out = {
        kind: 'learn-backup',
        version: 1,
        exportedAt: new Date().toISOString(),
        counts: {
          projects: acc.projects.length, items: acc.items.length,
          reviews: acc.reviews.length, goals: acc.goals.length, weekly: acc.weekly.length
        },
        data: acc
      };
      var stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 16);
      saveJson('learn-backup-' + stamp + '.json', JSON.stringify(out, null, 1));
      st.innerHTML = '✅ <b>完成</b>：题目 ' + out.counts.items + ' · 事件 ' + out.counts.reviews +
        ' · 项目 ' + out.counts.projects + ' · 目标 ' + out.counts.goals +
        ' · 周复盘 ' + out.counts.weekly + '　（' + pages + ' 页 / ' +
        ((Date.now() - t0) / 1000).toFixed(1) + ' 秒）文件已下载。';
    }).catch(function (e) {
      btn.disabled = false;
      st.innerHTML = '❌ 失败：' + ((e && e.message) || e) + '（已拉到的数据没有保存，重来即可）';
    });
  }

  /* 只读校验：结构自证 + 与当前云端对比。**不写任何东西** —— 恢复是另一件事，
     而且必须先有这个校验可信，才谈得上恢复。 */
  function verifyBackup(text, st) {
    var j;
    try { j = JSON.parse(text); } catch (e) { st.innerHTML = '❌ 不是合法 JSON：' + ((e && e.message) || ''); return; }
    if (!j || typeof j !== 'object') { st.innerHTML = '❌ 文件内容不是对象'; return; }
    var d = j.data || j;   /* 兼容旧格式：原始 /learn/export 响应顶层就有 data */
    var items = d.items || [], reviews = d.reviews || [];
    var projects = d.projects || [], goals = d.goals || [], weekly = d.weekly || [];
    var problems = [], notes = [];

    /* ① counts 与实际长度自证 */
    var c = j.counts;
    if (!c) notes.push('文件里没有 counts，条数只能算不能证（旧格式）');
    else {
      [['items', items], ['reviews', reviews], ['projects', projects],
        ['goals', goals], ['weekly', weekly]].forEach(function (p) {
        if (c[p[0]] != null && Number(c[p[0]]) !== p[1].length) {
          problems.push(p[0] + ' 记录 ' + c[p[0]] + ' 条，实际数组 ' + p[1].length + ' 条');
        }
      });
    }

    /* ② 题目 rid 唯一（恢复时 rid 是幂等键，重复会互相覆盖） */
    var ridSeen = Object.create(null), dupRid = 0;
    items.forEach(function (it) {
      var r = String((it && it.rid) || '');
      if (!r) return;
      if (ridSeen[r]) dupRid++; else ridSeen[r] = 1;
    });
    if (dupRid) problems.push('有 ' + dupRid + ' 道题 rid 重复');

    /* ③ 事件：id 唯一、带 itemId、日期范围 */
    var idSeen = Object.create(null), dupRev = 0, noId = 0, noItem = 0;
    var days = Object.create(null), minDay = '', maxDay = '';
    reviews.forEach(function (r) {
      var id = String((r && r._id) || '');
      if (!id) noId++; else if (idSeen[id]) dupRev++; else idSeen[id] = 1;
      if (!r || !r.itemId) noItem++;
      var day = String((r && r.day) || '');
      if (day) {
        days[day] = 1;
        if (!minDay || day < minDay) minDay = day;
        if (!maxDay || day > maxDay) maxDay = day;
      }
    });
    if (dupRev) problems.push('事件里有 ' + dupRev + ' 条重复 id');
    if (noId) notes.push(noId + ' 条事件没有 _id');
    if (noItem) problems.push(noItem + ' 条事件没有 itemId（无法与题对应）');

    /* ④ 孤儿：事件指向的题在不在备份里 */
    var orphan = 0;
    reviews.forEach(function (r) {
      if (r && r.itemId && !ridSeen[String(r.itemId)]) orphan++;
    });
    if (orphan) notes.push(orphan + ' 条事件指向的题不在备份里（删过题就会这样，属正常）');

    /* ⑤ 与当前云端对比（内存里的数：boot 已把全部事件拉全）
       ⚠️ 题数要用 total 两段算：归档项目的明细没加载（items 空），
          只数 items 会让「当前云端」比备份少一万条 —— 校验器会报一个
          根本不存在的差额，而备份其实是好的。这种误报比不校验更糟。 */
    var cloudItems = 0;
    if (root.DB && root.DB.PROJECTS) {
      root.DB.PROJECTS.forEach(function (p) {
        cloudItems += p.loaded ? (p.items || []).length : (p.total || 0);
      });
    }
    var cloud = {
      projects: (root.DB && root.DB.PROJECTS) ? root.DB.PROJECTS.length : -1,
      items: cloudItems,
      /* ⚠️ 用 totalReviews()（日汇总累加）而不是 REVIEWS.length：
         boot 现在只装今天的明细，直接数数组会让「云端事件数」少报几百上千条，
         于是备份校验会误判成「备份和云端对不上」。 */
      reviews: (root.DB && root.DB.totalReviews) ? root.DB.totalReviews() : -1,
      goals: (root.DB && root.DB.GOALS) ? root.DB.GOALS.length : -1,
      weekly: (root.DB && root.DB.WEEKLY) ? Object.keys(root.DB.WEEKLY).length : -1
    };

    var ok = problems.length === 0;
    var html = '<div style="margin:8px 0">' + (ok
      ? '✅ <b>结构校验通过</b> —— 这份备份内部自洽，条数、id、引用都对得上。'
      : '❌ <b>有问题，别拿它当备份</b>') + '</div>';

    html += '<table class="tbl"><tr><th>项</th><th>备份里</th><th>当前云端</th><th>差额</th></tr>' +
      vrow('项目', projects.length, cloud.projects) +
      vrow('题目', items.length, cloud.items) +
      vrow('复习事件', reviews.length, cloud.reviews) +
      vrow('目标', goals.length, cloud.goals) +
      vrow('周复盘', weekly.length, cloud.weekly) + '</table>';

    html += '<div style="margin-top:8px">事件日期：' +
      (minDay ? (minDay + ' → ' + maxDay + '，共 ' + Object.keys(days).length + ' 天有记录') : '（没有事件）') +
      '　·　导出时间：' + (j.exportedAt || '未知') + '</div>';

    function vrow(label, mine, theirs) {
      var diff = '';
      if (theirs >= 0) {
        var d2 = theirs - mine;
        diff = d2 === 0 ? '一致' : (d2 > 0 ? '云端多 ' + d2 : '⚠️ 备份多 ' + (-d2));
      }
      return '<tr><td>' + label + '</td><td>' + mine + '</td><td>' +
        (theirs >= 0 ? theirs : '—') + '</td><td>' + diff + '</td></tr>';
    }

    if (problems.length) {
      html += '<div style="margin-top:8px">❌ ' + problems.map(function (x) { return '· ' + x; }).join('<br>') + '</div>';
    }
    if (notes.length) {
      html += '<div style="margin-top:8px">ℹ️ ' + notes.map(function (x) { return '· ' + x; }).join('<br>') + '</div>';
    }
    html += '<div style="margin-top:8px;opacity:.75">差额为正 = 备份比云端旧（正常，备份是那一刻的快照）。' +
      '差额为负才是异常，说明文件里的东西比库里还多。</div>';
    st.innerHTML = html;
  }

  /* 调试口：让 Node 侧（自检脚本）能直接调用校验逻辑。浏览器里没有任何地方用它，
     留着是为了「校验器本身也能被验证」—— 一个从来只会说 OK 的校验器比没有更糟。 */
  root.__learnVerifyBackup = verifyBackup;

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.data = { title: '数据', render: render };
})(window);
