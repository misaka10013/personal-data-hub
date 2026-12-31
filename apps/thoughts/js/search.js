/* ============================================================
   思想集 · 搜索
   ------------------------------------------------------------
   搜的是三个字段：标题 / 摘要 / 内容，命中哪个就在结果里标出来。
   点了之后不只是「飞过去」，还要闪两下 —— 不然跳到一个满屏节点的位置，
   你根本不知道刚跳到了哪一条。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  let input = null;
  let box = null;
  let drop = null;
  let clearBtn = null;
  let results = [];
  let cursor = 0;

  function init() {
    input = document.getElementById('search');
    box = document.getElementById('searchBox');
    drop = document.getElementById('searchDrop');
    clearBtn = document.getElementById('searchClear');

    input.addEventListener('input', function () {
      box.classList.toggle('has-val', !!input.value);
      run(input.value);
    });

    input.addEventListener('focus', function () {
      if (input.value.trim()) run(input.value);
    });

    input.addEventListener('keydown', onKey);

    clearBtn.addEventListener('click', function () {
      input.value = '';
      box.classList.remove('has-val');
      hide();
      input.focus();
    });

    document.addEventListener('pointerdown', function (e) {
      if (!drop.classList.contains('on')) return;
      if (drop.contains(e.target) || input.contains(e.target) || e.target === input) return;
      hide();
    }, true);

    drop.addEventListener('click', function (e) {
      const b = e.target.closest('.sitem');
      if (!b) return;
      go(Number(b.dataset.i));
    });
  }

  function onKey(e) {
    if (!drop.classList.contains('on')) {
      if (e.key === 'ArrowDown' && input.value.trim()) { run(input.value); e.preventDefault(); }
      return;
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      cursor = Math.min(cursor + 1, results.length - 1);
      paintCursor();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      cursor = Math.max(cursor - 1, 0);
      paintCursor();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (results.length) go(cursor);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      hide();
      input.blur();
    }
  }

  function run(q) {
    const query = String(q || '').trim();
    if (!query) { hide(); return; }

    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const list = TS.Store.alive();

    const scored = [];
    list.forEach(function (t) {
      const title = (t.title || '').toLowerCase();
      const summary = (t.summary || '').toLowerCase();
      const content = (t.content || '').toLowerCase();

      let score = 0;
      let where = '';
      let allHit = true;

      terms.forEach(function (term) {
        let hit = false;
        if (title.indexOf(term) >= 0) { score += 10; hit = true; if (!where) where = '标题'; }
        if (summary.indexOf(term) >= 0) { score += 5; hit = true; if (!where) where = '摘要'; }
        if (content.indexOf(term) >= 0) { score += 2; hit = true; if (!where) where = '正文'; }
        if (!hit) allHit = false;
      });

      if (!allHit) return;

      /* 标题开头命中额外加权，短标题优先 */
      if (title.indexOf(terms[0]) === 0) score += 8;
      score += Math.max(0, 6 - (t.title || '').length * 0.08);

      scored.push({ t: t, score: score, where: where });
    });

    scored.sort(function (a, b) { return b.score - a.score; });
    results = scored.slice(0, 24);
    cursor = 0;
    paint(query);
  }

  function mark(text, query) {
    const src = String(text || '');
    const terms = String(query || '').trim().split(/\s+/).filter(Boolean);
    if (!terms.length) return TS.Markdown.esc(src);

    /* 找出所有命中区间，合并后一次性包 mark，避免嵌套 */
    const spans = [];
    const lower = src.toLowerCase();
    terms.forEach(function (term) {
      let from = 0;
      const lt = term.toLowerCase();
      while (from <= lower.length) {
        const i = lower.indexOf(lt, from);
        if (i < 0) break;
        spans.push([i, i + lt.length]);
        from = i + 1;
      }
    });
    if (!spans.length) return TS.Markdown.esc(src);

    spans.sort(function (a, b) { return a[0] - b[0]; });
    const merged = [];
    spans.forEach(function (s) {
      const last = merged[merged.length - 1];
      if (last && s[0] <= last[1]) last[1] = Math.max(last[1], s[1]);
      else merged.push([s[0], s[1]]);
    });

    let out = '';
    let pos = 0;
    merged.forEach(function (s) {
      out += TS.Markdown.esc(src.slice(pos, s[0]));
      out += '<mark>' + TS.Markdown.esc(src.slice(s[0], s[1])) + '</mark>';
      pos = s[1];
    });
    out += TS.Markdown.esc(src.slice(pos));
    return out;
  }

  function paint(query) {
    drop.innerHTML = '';

    if (!results.length) {
      drop.innerHTML = '<div class="sempty">没找到「' + TS.Markdown.esc(query) + '」</div>';
      place();
      drop.classList.add('on');
      return;
    }

    const head = document.createElement('div');
    head.className = 'shead';
    head.textContent = '找到 ' + results.length + ' 条　·　上下键选择，回车跳转';
    drop.appendChild(head);

    results.forEach(function (r, i) {
      const b = document.createElement('button');
      b.className = 'sitem' + (i === cursor ? ' sel' : '');
      b.dataset.i = String(i);

      const t = document.createElement('span');
      t.className = 'st';
      t.innerHTML = mark(r.t.title || '未命名', query);

      const s = document.createElement('span');
      s.className = 'ss';
      var _st = TS.Schema.STATUS[r.t.status];
      s.textContent = r.where + (_st && r.t.status !== 'settled' ? ' · ' + _st.label : '');

      b.appendChild(t);
      b.appendChild(s);
      drop.appendChild(b);
    });

    place();
    drop.classList.add('on');
  }

  function place() {
    const r = input.getBoundingClientRect();
    drop.style.left = r.left + 'px';
    drop.style.top = (r.bottom + 6) + 'px';
    drop.style.minWidth = Math.max(r.width, 280) + 'px';
    /* 别顶出右边界 */
    const dr = drop.getBoundingClientRect();
    if (dr.right > window.innerWidth - 10) {
      drop.style.left = Math.max(8, window.innerWidth - dr.width - 10) + 'px';
    }
  }

  function paintCursor() {
    Array.prototype.forEach.call(drop.querySelectorAll('.sitem'), function (b, i) {
      b.classList.toggle('sel', i === cursor);
    });
    const sel = drop.querySelector('.sitem.sel');
    if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
  }

  function go(i) {
    const r = results[i];
    if (!r) return;
    hide();
    const t = r.t;
    focusThought(t.id);
  }

  /* 飞到某条思想上：居中、放大到能看清、选中、闪烁 */
  function focusThought(id) {
    const t = TS.Store.get(id);
    if (!t) return;
    TS.Sidebar.flush();
    const k = Math.max(TS.Camera.cam.k, 0.85);
    TS.Camera.flyTo(t.layout.x, t.layout.y, k, function () {
      TS.App.selectNote(id);
      TS.Render.flash([id], 2400);
      TS.Minimap.requestDraw();
    });
    /* 同时打开详情，省一次点击 */
    if (window.innerWidth > 720) {
      TS.Sidebar.open(id, { focus: false });
    }
  }

  function hide() {
    drop.classList.remove('on');
  }

  TS.Search = { init: init, run: run, hide: hide, focusThought: focusThought };
})();
