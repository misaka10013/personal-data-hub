/* ==========================================================================
 * filters.js — 过滤器 / 搜索面板
 * --------------------------------------------------------------------------
 * 由原 index.html 内联脚本拆出（2026-11-01）。内容原样搬运，未改一行代码。
 * ========================================================================== */
/* ---------- 过滤器 ---------- */
function openSearch() {
  openModal('<div class="modal wide">' +
    '<div class="m-head"><h3>搜索</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<input class="inp" id="scInput" placeholder="搜日程、备注、标签、子项…" value="' + esc(S.filters.kw || '') + '" style="height:44px;font-size:16px">' +
    '<div class="sc-res" id="scRes"></div>' +
    '</div>' +
    '<div class="m-foot"><div style="font-size:11px;color:var(--text-3)" id="scCount"></div></div>' +
    '</div>', {
    onMount: function (root) {
      var inp = root.querySelector('#scInput');
      var box = root.querySelector('#scRes');
      var cnt = root.querySelector('#scCount');
      function run() {
        var kw = String(inp.value || '').trim().toLowerCase();
        if (!kw) { box.innerHTML = '<div class="sc-empty">输入关键词开始搜索，标题、备注、标签、子项都能搜</div>'; cnt.textContent = ''; return; }
        var hit = S.tasks.filter(function (t) {
          var subTxt = (t.subs || []).map(function (x) { return x.title; }).join(' ');
          var hay = (t.title + ' ' + t.note + ' ' + (t.tags || []).join(' ') + ' ' + (t.list || '') + ' ' + subTxt).toLowerCase();
          return hay.indexOf(kw) > -1;
        }).slice(0, 40);
        cnt.textContent = hit.length ? '找到 ' + hit.length + ' 条' : '';
        if (!hit.length) { box.innerHTML = '<div class="sc-empty">没有匹配的日程</div>'; return; }
        box.innerHTML = hit.map(function (t) {
          return '<div class="sc-item" data-scid="' + esc(t.id) + '">' + flagHtml(t) +
            '<span class="sc-t">' + esc(t.title) + '</span>' +
            '<span class="sc-m">' + (t.date ? shortDate(parseYmd(t.date)) : '未安排') + (t.time ? ' ' + t.time : '') + '</span></div>';
        }).join('');
      }
      inp.addEventListener('input', run);
      box.addEventListener('click', function (e) {
        var it = e.target.closest('[data-scid]');
        if (!it) return;
        var id = it.getAttribute('data-scid');
        closeModal();
        setTimeout(function () { openTaskDetail(id); }, 180);
      });
      setTimeout(function () { try { inp.focus(); inp.select(); } catch (e) { } }, 80);
      run();
    }
  });
}
function openFilter() {
  var f = { prio: S.filters.prio.slice(), tags: S.filters.tags.slice(), status: S.filters.status, from: S.filters.from, to: S.filters.to, kw: S.filters.kw };
  var tags = allTags();
  var html = '<div class="modal">' +
    '<div class="m-head"><h3>筛选任务</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="field"><label>完成状态</label><div class="seg" id="ftStatus">' +
    [{ v: 'todo', t: '未完成' }, { v: 'done', t: '已完成' }, { v: 'all', t: '全部' }].map(function (o) {
      return '<button data-st="' + o.v + '" class="' + (f.status === o.v ? 'on' : '') + '">' + o.t + '</button>';
    }).join('') + '</div></div>' +
    '<div class="field"><label>优先级</label><div class="chip-pick" id="ftPrio">' +
    ['P0', 'P1', 'P2', 'P3'].map(function (p) {
      return '<button class="chip-p' + (f.prio.indexOf(p) > -1 ? ' on' : '') + '" data-fp="' + p + '">' + p + ' · ' + PRIO_LABEL[p] + '</button>';
    }).join('') + '</div></div>' +
    '<div class="field"><label>标签<span class="hint">可多选，满足任一即可</span></label><div class="chip-pick" id="ftTags">' +
    (tags.length ? tags.map(function (g) {
      return '<button class="chip-p' + (f.tags.indexOf(g) > -1 ? ' on' : '') + '" data-ft="' + esc(g) + '">#' + esc(g) + '</button>';
    }).join('') : '<span class="hint">暂无标签</span>') + '</div></div>' +
    '<div class="row2"><div class="field"><label>起始日期</label><input class="inp" type="date" id="ftFrom" value="' + esc(f.from) + '"></div>' +
    '<div class="field"><label>截止日期</label><input class="inp" type="date" id="ftTo" value="' + esc(f.to) + '"></div></div>' +
    '<div class="field"><label>关键词</label><input class="inp" id="ftKw" value="' + esc(f.kw) + '" placeholder="搜索标题 / 备注 / 标签"></div>' +
    '</div>' +
    '<div class="m-foot"><button class="btn btn-sec btn-sm" id="ftReset">重置</button><div class="spacer"></div>' +
    '<button class="btn btn-sec" id="ftCancel">取消</button>' +
    '<button class="btn btn-pri" id="ftApply">应用筛选</button></div></div>';
  openModal(html, {
    onMount: function (root) {
      Array.prototype.forEach.call(root.querySelectorAll('[data-st]'), function (b) {
        b.addEventListener('click', function () {
          f.status = b.getAttribute('data-st');
          Array.prototype.forEach.call(root.querySelectorAll('[data-st]'), function (x) { x.className = ''; });
          b.className = 'on';
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-fp]'), function (b) {
        b.addEventListener('click', function () {
          var v = b.getAttribute('data-fp'), i = f.prio.indexOf(v);
          if (i > -1) f.prio.splice(i, 1); else f.prio.push(v);
          b.className = 'chip-p' + (i > -1 ? '' : ' on');
        });
      });
      Array.prototype.forEach.call(root.querySelectorAll('[data-ft]'), function (b) {
        b.addEventListener('click', function () {
          var v = b.getAttribute('data-ft'), i = f.tags.indexOf(v);
          if (i > -1) f.tags.splice(i, 1); else f.tags.push(v);
          b.className = 'chip-p' + (i > -1 ? '' : ' on');
        });
      });
      root.querySelector('#ftReset').addEventListener('click', function () {
        f = { prio: [], tags: [], status: 'todo', from: '', to: '', kw: '' };
        S.filters = f; closeModal(); refreshAll(); toast('筛选已重置');
      });
      root.querySelector('#ftCancel').addEventListener('click', closeModal);
      root.querySelector('#ftApply').addEventListener('click', function () {
        f.from = root.querySelector('#ftFrom').value;
        f.to = root.querySelector('#ftTo').value;
        f.kw = root.querySelector('#ftKw').value.trim();
        S.filters = f;
        closeModal();
        refreshAll();
        var n = activeFilterCount();
        toast(n ? '已应用 ' + n + ' 个筛选条件' : '筛选已清空');
      });
    }
  });
}

