/* ============================================================
   视图 · 错题本
   ------------------------------------------------------------
   从 reviews 事件流筛出「答错 / 没记住 / 跳过」的题，按次数排序。
   ⚠️ 用户说过「不需要标星收藏 —— 已经有错题算法帮我们盯着了」，
      所以这里不引入任何人工标记，**完全靠事件流自动生成**。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router;

  var S = { q: '', project: '', shown: 60 };

  /* ============================================================
     错题清单由服务端聚合（2026-10-27 第五批）
     ------------------------------------------------------------
     明细不再全量下发，而错题榜必须逐条看事件流 —— 所以改由后端算、
     前端只拿「哪道题错了几次」。每次进本页都重拉：一次请求、几十 KB，
     换「刚错的题立刻出现」。
     ⚠️ 失败不白屏：显示上一次的结果（如果有），并说明这次没刷新成功。
     ============================================================ */
  var LOADING = false;
  var FAILED = '';

  function gate(box) {
    if (root.Store.mistakesLoaded() || FAILED) return true;
    box.appendChild(U.el('h1', 'page-title', '📌 错题本'));
    if (LOADING) { box.appendChild(U.el('div', 'hint', '正在整理错题…')); return false; }
    LOADING = true;
    box.appendChild(U.el('div', 'hint', '正在整理错题…'));
    root.Store.loadMistakes().then(function () {
      LOADING = false; Router.load();
    }).catch(function (e) {
      LOADING = false; FAILED = (e && e.message) || '读取失败'; Router.load();
    });
    return false;
  }

  function render(box) {
    if (!gate(box)) return;
    box.appendChild(U.el('h1', 'page-title', '📌 错题本'));
    box.appendChild(U.el('p', 'page-subtitle',
      '自动从复习记录里筛出答错、没记住、跳过的题　·　不需要手动收藏，算法帮你盯着'));
    if (FAILED) {
      var eb = U.el('div', 'hint');
      eb.style.cssText = 'background:var(--bg-warn);border-radius:var(--radius-md);padding:10px 14px;margin-bottom:var(--space-4)';
      eb.textContent = '这次没能刷新错题清单（' + FAILED + '），下面是上一次的结果。刷新本页可重试。';
      box.appendChild(eb);
    }

    var all = DB.mistakeList();

    /* 筛选条 */
    var bar = U.el('div');
    bar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:var(--space-4)';
    var si = U.el('input', 'input');
    si.type = 'text'; si.placeholder = '搜索题干 / 标签…';
    si.value = S.q; si.style.flex = '1'; si.style.minWidth = '160px';
    si.oninput = function () { S.q = si.value; S.shown = 60; Router.load(); };
    bar.appendChild(si);

    var sel = U.el('select', 'select');
    sel.style.maxWidth = '220px';
    sel.innerHTML = '<option value="">全部项目</option>' +
      DB.PROJECTS.map(function (p) {
        return '<option value="' + p.id + '"' + (p.id === S.project ? ' selected' : '') + '>' + U.esc(p.name) + '</option>';
      }).join('');
    sel.onchange = function () { S.project = sel.value; S.shown = 60; Router.load(); };
    bar.appendChild(sel);
    box.appendChild(bar);

    var list = all.filter(function (m) {
      if (S.project && m.projectId !== S.project) return false;
      var q = S.q.trim().toLowerCase();
      if (!q) return true;
      return ([m.item.front || '', (m.item.tags || []).join(' ')].join(' ').toLowerCase().indexOf(q) >= 0);
    });

    if (!all.length) {
      box.appendChild(U.el('div', 'empty', '还没有错题记录（或者一件都答对/记住了）。'));
      return;
    }
    if (!list.length) {
      box.appendChild(U.el('div', 'empty', '没有匹配的错题。'));
      return;
    }

    /* 汇总条 */
    var strip = U.el('div', 'stat-strip');
    strip.innerHTML =
      '<div class="cell"><span>错题总数</span><b>' + all.length + '</b></div>' +
      '<div class="cell"><span>当前筛选</span><b>' + list.length + '</b></div>' +
      '<div class="cell"><span>错最多的一次数</span><b>' + (list[0] ? list[0].times : 0) + '</b></div>';
    box.appendChild(strip);

    var c = U.el('section', 'card');

    /* 标题行 + 连读（借自印尼语页）：错题本一屏词挨着读一遍，
       比一个个点喇叭快得多 —— 磨耳朵的实际用法。 */
    var head = U.el('div');
    head.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px';
    head.appendChild(U.el('h2', null, '按错误次数排序'));
    var hsp = U.el('span'); hsp.style.flex = '1'; head.appendChild(hsp);

    /* 🎯 就练这些：把**当前筛选结果**直接排成一轮练习。
       顺序按错误次数倒序（list 本身就是这个序）—— 错题本该有的用法：
       先把错 8 次 5 次的清掉，而不是回题库里随机抽到谁算谁。
       （2026-10-23 之前这里只有连读和提问，看到 102 道错题却点不进去练。） */
    if (root.Practice && list.length) {
      var prac = U.el('button', 'btn btn-primary btn-sm', '🎯 就练这些（' + list.length + ' 道）');
      prac.title = '按当前筛选结果排一轮练习，错得最多的先来';
      prac.onclick = function () {
        root.Practice.launch(list.map(function (m) { return m.item.id; }));
      };
      head.appendChild(prac);
    }

    var speakables = list.map(function (m) {
      return { text: m.item.front, projectName: m.project.name };
    }).filter(function (x) { return root.Speech && root.Speech.worth(x.text); });

    if (speakables.length > 1) {
      var allBtn = U.el('button', 'btn btn-ghost btn-sm', '▶ 连读本页（' + speakables.length + '）');
      allBtn.title = '按当前顺序把这一页的题干挨着读一遍，再点一次停止';
      allBtn.onclick = function () {
        if (allBtn.dataset.on === '1') {
          root.Speech.stop();
          allBtn.dataset.on = '0';
          allBtn.textContent = '▶ 连读本页（' + speakables.length + '）';
          return;
        }
        allBtn.dataset.on = '1';
        allBtn.textContent = '⏹ 连读中…';
        root.Speech.readAll(speakables, {
          onStep: function (i, n) { allBtn.textContent = '⏹ 连读中 ' + (i + 1) + '/' + n; },
          onDone: function () {
            allBtn.dataset.on = '0';
            allBtn.textContent = '▶ 连读本页（' + speakables.length + '）';
          }
        });
      };
      head.appendChild(allBtn);
    }
    c.appendChild(head);

    /* ⚠️ 以前列表**静默截断**在 60 行：用户有 102 道错题，其中 88 道只错 1 次的题
       一大半根本看不到，而页面还写着「错题总数 102」。
       现在是「加载更多」，把剩下的摊开 —— 不用靠搜索框猜关键词。 */
    var shown = list.slice(0, S.shown);
    if (list.length > shown.length) {
      c.appendChild(U.el('p', 'hint',
        '共 ' + list.length + ' 道，已显示前 ' + shown.length + ' 道。'));
    }

    shown.forEach(function (m) {
      var it = m.item;
      var row = U.el('div', 'todo');
      var lv = m.times >= 5 ? 'danger' : m.times >= 3 ? 'warn' : 'grey';
      row.innerHTML =
        '<div class="left">' +
          '<span class="pill ' + lv + '">错 ' + m.times + ' 次</span>' +
          '<div style="min-width:0">' +
            '<div class="name">' + U.esc(U.plain(it.front, 52)) +
              '<span class="msk-spk"></span></div>' +
            '<div class="hint-inline">' + U.esc(m.project.name) + '　·　' +
              (it.tags || []).map(function (t) { return U.esc(t); }).join(' / ') +
              '　·　最后错于 ' + m.last.slice(5, 10) + '</div>' +
          '</div>' +
        '</div>' +
        '<div class="right">' +
          '<span class="pill grey">掌握 ' + U.pct(it.r) + '%</span>' +
          '<span class="sdr"><b>S</b>' + it.s + '天　<b>D</b>' + it.d + '</span>' +
        '</div>';
      /* 朗读：只挂「真能读」的行（纯中文题干不挂，否则一屏全是喇叭） */
      var slot = row.querySelector('.msk-spk');
      if (slot && root.Speech && root.Speech.worth(it.front)) {
        var sb = root.Speech.button(it.front, { projectName: m.project.name });
        sb.style.width = '24px'; sb.style.height = '24px';
        sb.style.marginLeft = '6px'; sb.style.verticalAlign = 'middle';
        slot.appendChild(sb);
      }
      /* 📋 问 AI —— 错题本才是这个功能的主场：这里全是「我不懂的题」，
         一屏扫过去，哪道想不通就点哪道的按钮。 */
      var ask = U.el('button', 'btn btn-ghost btn-sm ask-inline', '📋');
      ask.title = '问 AI 讲这题（生成提问 → 复制给元宝 → 回答粘回来存成笔记）';
      ask.setAttribute('data-ask', it.id);
      ask.onclick = function (ev) {
        ev.stopPropagation();      /* ⚠️ 必须拦：整行是「跳到编辑题库」的热区 */
        root.AskAI.open(it, {
          meta: { projectName: m.project.name },
          /* ⚠️ 错题本的价值就在这里：它知道「这题我错过几次、最近一次什么时候」。
             而 review 事件里**没有存「我选了哪个」**（只存对错），
             所以从这条路径进来时【我选了】是空的 —— 用历史次数补位。 */
          history: { wrong: m.times, lastWrong: m.last },
          onSaved: function () { Router.load(); }
        });
      };
      row.querySelector('.right').appendChild(ask);
      row.style.cursor = 'pointer';
      row.onclick = function () {
        Router.go('projects', 'project=' + m.projectId + '&bank=' + it.type + '&edit=1');
      };
      c.appendChild(row);
    });

    if (list.length > shown.length) {
      var more = U.el('button', 'btn btn-ghost', '加载更多（还有 ' + (list.length - shown.length) + ' 道）');
      more.style.marginTop = 'var(--space-3)';
      more.onclick = function () {
        S.shown += 60;
        Router.load();
      };
      c.appendChild(more);
    }

    box.appendChild(c);
    box.appendChild(U.el('p', 'hint',
      '💡 点任一行可跳到「编辑题库」看这道题的完整内容与笔记。练习时这些题会按 FSRS 的到期时间重新出现。' +
      '　『🎯 就练这些』把当前筛选结果直接排成一轮练习（错得最多的先来）；' +
      '『连读本页』按当前顺序把题干挨着读一遍，语言类项目用来磨耳朵。'));
  }

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.mistakes = { title: '错题本', render: render };
})(window);
