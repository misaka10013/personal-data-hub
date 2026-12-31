/* ============================================================
   思想集 · 右侧详情面板
   ------------------------------------------------------------
   节点上只放标题和摘要，正文在这里写。三件事要分清楚：
     title / summary  改一下立刻反映到画布（节点上就这两个字段）
     content          Markdown 原文，只在预览 tab 里渲染
     status           两态，待解在画布上是虚边框

   写入策略（很重要，不然撤销栈会被每个按键塞满）：
     · 输入过程中只改内存值（updateThoughtLive），画布实时跟着变
     · 停手 1.2 秒 / 关闭面板 / 切换节点时才 commit：
       拿「打开面板时的原始值」跟当前值对比，有变化才记一条修改记录 + 一个撤销点
     · commit 之后把 origin 更新成当前值，避免重复记账
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;

  let el = {};
  let currentId = null;
  let origin = null;
  let commitTimer = null;
  let contentTab = 'edit';
  let isOpen = false;
  let onRequestLink = null;

  function $(id) { return document.getElementById(id); }

  function init(opts) {
    el = {
      panel: $('panel'),
      grip: $('panelGrip'),
      statusDot: $('pStatusDot'),
      title: $('pTitle'),
      summary: $('pSummary'),
      statusSeg: $('pStatusSeg'),
      origin: $('pOrigin'),
      meta: $('pMeta'),
      tabs: $('pContentTabs'),
      contentEdit: $('pContentEdit'),
      content: $('pContent'),
      contentPreview: $('pContentPreview'),
      relList: $('pRelList'),
      relCount: $('pRelCount'),
      revList: $('pRevList'),
      relField: $('pRelField'),
      revField: $('pRevField'),
      btnClose: $('pClose'),
      btnLink: $('pLink'),
      btnDelete: $('pDelete'),
      btnRestore: $('pRestore'),
      btnCopyOne: $('pCopyOne')
    };

    onRequestLink = (opts && opts.onRequestLink) || null;

    /* 输入 -> 实时更新画布 */
    el.title.addEventListener('input', function () {
      if (!currentId) return;
      TS.Store.updateThoughtLive(currentId, { title: el.title.value });
      scheduleCommit();
    });
    el.summary.addEventListener('input', function () {
      if (!currentId) return;
      TS.Store.updateThoughtLive(currentId, { summary: el.summary.value });
      scheduleCommit();
    });
    el.content.addEventListener('input', function () {
      if (!currentId) return;
      TS.Store.updateThoughtLive(currentId, { content: el.content.value });
      scheduleCommit();
    });

    /* 失去焦点立刻提交，别等防抖 */
    [el.title, el.summary, el.content].forEach(function (node) {
      node.addEventListener('blur', function () { flush(); });
    });

    /* 标题里按回车 -> 跳到摘要 */
    el.title.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        e.preventDefault();
        el.summary.focus();
      }
    });

    /* 状态切换 */
    el.statusSeg.addEventListener('click', function (e) {
      const b = e.target.closest('button[data-status]');
      if (!b || !currentId) return;
      TS.Store.setStatus(currentId, b.dataset.status);
      renderStatus();
      flush();
    });

    /* 内容 tab */
    el.tabs.addEventListener('click', function (e) {
      const b = e.target.closest('button[data-tab]');
      if (!b) return;
      setContentTab(b.dataset.tab);
    });

    /* 关闭 */
    el.btnClose.addEventListener('click', function () { close(); });

    /* 连线到…：默认走「搜一条直接连」，比回画布上拖圆点快得多 */
    el.btnLink.addEventListener('click', function () {
      if (!currentId) return;
      flush();
      addRel(null, null);
    });

    /* 删除 / 恢复 */
    el.btnDelete.addEventListener('click', function () {
      if (!currentId) return;
      flush();
      /* 统一走 App.deleteNote：它会按「这条有多重」决定要不要先拦一下，
         删完自己负责关面板和给撤销入口 */
      if (TS.App && TS.App.deleteNote) TS.App.deleteNote(currentId);
    });

    el.btnRestore.addEventListener('click', function () {
      if (!currentId) return;
      TS.Store.restoreThought(currentId);
      TS.Toast.show('已恢复');
      renderAll();
    });

    el.btnCopyOne.addEventListener('click', function () {
      if (!currentId) return;
      flush();
      TS.IO.exportOne(currentId);
    });

    /* 关系列表：点击跳转 / 删除 / 加一条 */
    el.relList.addEventListener('click', function (e) {
      const add = e.target.closest('.reladd');
      if (add) {
        e.stopPropagation();
        addRel(add.dataset.type, add.dataset.dir || null);
        return;
      }
      const del = e.target.closest('.rdel');
      if (del) {
        e.stopPropagation();
        const rid = del.dataset.rid;
        TS.Store.removeRelation(rid);
        TS.Toast.show('已删除关联（记得提交）');
        renderRelations();
        return;
      }
      const row = e.target.closest('.relrow');
      if (!row) return;
      const tid = row.dataset.tid;
      if (tid) open(tid, { focus: false });
    });

    /* 快捷键：Esc 关闭 */
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && isOpen) {
        const tag = (document.activeElement && document.activeElement.tagName) || '';
        if (tag === 'INPUT' || tag === 'TEXTAREA') {
          document.activeElement.blur();
        } else {
          close();
        }
      }
    });

    setupResize();
  }

  /* ---------- 面板拖宽 ---------- */
  function setupResize() {
    let dragging = false;
    let startX = 0;
    let startW = 0;

    el.grip.addEventListener('pointerdown', function (e) {
      dragging = true;
      startX = e.clientX;
      startW = el.panel.getBoundingClientRect().width;
      el.panel.classList.add('resizing');
      el.grip.setPointerCapture(e.pointerId);
      e.preventDefault();
    });

    el.grip.addEventListener('pointermove', function (e) {
      if (!dragging) return;
      const w = Math.max(320, Math.min(window.innerWidth * 0.9, startW + (startX - e.clientX)));
      document.documentElement.style.setProperty('--panel-w', w + 'px');
    });

    function end(e) {
      if (!dragging) return;
      dragging = false;
      el.panel.classList.remove('resizing');
      try { el.grip.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
      TS.Render.requestDraw();
    }
    el.grip.addEventListener('pointerup', end);
    el.grip.addEventListener('pointercancel', end);
  }

  /* ---------- 打开 / 关闭 ---------- */
  function open(id, opts) {
    if (id === currentId && isOpen) {
      if (opts && opts.focus) focusTitle();
      return;
    }
    if (isOpen && currentId && currentId !== id) flush();

    const t = TS.Store.get(id);
    if (!t) return;

    currentId = id;
    origin = snapshotOrigin(t);
    isOpen = true;

    el.panel.classList.add('on');
    renderAll();

    if (!opts || opts.focus !== false) {
      if (!t.title) setTimeout(focusTitle, 260);
    }
    TS.Render.requestDraw();
  }

  function close() {
    flush();
    isOpen = false;
    currentId = null;
    origin = null;
    el.panel.classList.remove('on');
    TS.Render.requestDraw();
  }

  function isPanelOpen() { return isOpen; }
  function getCurrentId() { return currentId; }

  function focusTitle() {
    el.title.focus();
    el.title.select();
  }

  function snapshotOrigin(t) {
    return {
      title: t.title,
      summary: t.summary,
      content: t.content,
      status: t.status
    };
  }

  /* ---------- 提交 ---------- */
  function scheduleCommit() {
    if (commitTimer) clearTimeout(commitTimer);
    commitTimer = setTimeout(flush, 1200);
  }

  function flush() {
    if (commitTimer) { clearTimeout(commitTimer); commitTimer = null; }
    if (!currentId || !origin) return;
    const t = TS.Store.get(currentId);
    if (!t) return;

    const changed = [];
    ['title', 'summary', 'content', 'status'].forEach(function (k) {
      if (String(t[k]) !== String(origin[k])) changed.push(k);
    });
    if (!changed.length) return;

    TS.Store.commitThought(currentId, origin, changed);
    origin = snapshotOrigin(t);
    renderMeta();
    renderRevisions();
    TS.Render.requestDraw();
  }

  /* ---------- 渲染 ---------- */
  function renderAll() {
    const t = TS.Store.get(currentId);
    if (!t) return;

    el.title.value = t.title;
    el.summary.value = t.summary;
    el.content.value = t.content;

    setContentTab(contentTab === 'preview' ? 'preview' : 'edit');
    renderStatus();
    renderMeta();
    renderRelations();
    renderRevisions();

    el.btnRestore.style.display = t.revoked ? '' : 'none';
    el.btnDelete.style.display = t.revoked ? 'none' : '';
  }

  function renderStatus() {
    const t = TS.Store.get(currentId);
    if (!t) return;
    const col = S.STATUS[t.status] ? S.STATUS[t.status].color : '#b6b3ac';
    el.statusDot.style.background = t.revoked ? '#b6b3ac' : col;

    el.statusSeg.innerHTML = '';
    S.STATUS_PICK.forEach(function (k) {
      const b = document.createElement('button');
      b.dataset.status = k;
      b.textContent = S.STATUS[k].label;
      b.title = S.STATUS[k].desc;
      if (t.status === k) b.classList.add('on');
      el.statusSeg.appendChild(b);
    });
  }

  function renderMeta() {
    const t = TS.Store.get(currentId);
    if (!t) return;
    const deg = TS.Store.degree(t.id);
    const parts = [
      '创建 <b>' + S.fmtTime(t.created_at) + '</b>',
      '更新 <b>' + S.relTime(t.updated_at) + '</b>',
      '关联 <b>' + deg + '</b> 条'
    ];
    /* 类型和领域都只在「不是默认值」时显示，免得每条都写「观点」变成噪音。
       观点是最大的一类，所以它算默认；领域没归类时才提示一下。 */
    if (t.scene && S.SCENE[t.scene]) {
      parts.unshift('<b>' + S.SCENE[t.scene].label + '</b>');
    }
    if (t.kind && t.kind !== 'view' && S.KIND[t.kind]) {
      parts.unshift('<b>' + S.KIND[t.kind].label + '</b>');
    }
    if (t.revoked) parts.push('<b style="color:var(--danger)">已在回收站</b>');
    el.meta.innerHTML = parts.join('　·　');

    /* 溯源：这条从哪个文件的哪一节点来。增量同步和 AI 回写都靠它 */
    if (el.origin && el.origin.parentNode) {
      const o = t.origin || {};
      if (o.file) {
        el.origin.textContent = '来源 ' + o.file + (o.section ? ' · ' + o.section : '');
        el.origin.style.display = '';
      } else {
        el.origin.style.display = 'none';
      }
    }
  }

  function setContentTab(tab) {
    contentTab = tab;
    Array.prototype.forEach.call(el.tabs.querySelectorAll('button'), function (b) {
      b.classList.toggle('on', b.dataset.tab === tab);
    });
    if (tab === 'preview') {
      const t = TS.Store.get(currentId);
      const src = el.content.value;
      el.contentPreview.innerHTML = src.trim()
        ? TS.Markdown.render(src)
        : '<div class="empty-hint">还没有正文。切回「内容」写点什么。</div>';
      el.contentEdit.style.display = 'none';
      el.contentPreview.style.display = '';
    } else {
      el.contentEdit.style.display = '';
      el.contentPreview.style.display = 'none';
    }
  }

  function renderRelations() {
    const t = TS.Store.get(currentId);
    if (!t) return;
    const rels = TS.Store.relsOf(t.id);

    el.relCount.textContent = rels.length ? '共 ' + rels.length + ' 条' : '';
    el.relList.innerHTML = '';

    function of(types) {
      return rels.filter(function (r) { return types.indexOf(r.type) >= 0; });
    }

    /* 分区而不是平铺：一张清单里「支撑」和「归属」混在一起，
       你会以为这堆东西有依据，其实全是分组。依据单独一块、空着也留位，
       空的那一块就是提醒。 */
    section('依据', '它能拿什么来支撑自己', of(['supports']), 'supports', 'in');
    section('冲突', '跟哪条打架', of(['contradicts']), 'contradicts', null);
    section('前提', '要先成立什么', of(['requires']), 'requires', 'in');
    section('其他', '归属 / 衍生 / 相关', of(['derives', 'abstracts', 'relates']), 'relates', null);

    function section(label, sub, list, type, dir) {
      const head = document.createElement('div');
      head.className = 'relsec';
      const nm = document.createElement('span');
      nm.className = 'rsl';
      nm.textContent = label;
      const n = document.createElement('em');
      n.className = 'rsc' + (list.length ? '' : ' zero');
      n.textContent = String(list.length);
      const add = document.createElement('button');
      add.className = 'reladd';
      add.dataset.type = type;
      if (dir) add.dataset.dir = dir;
      add.title = '搜一条想法直接连上，不用回画布找';
      add.textContent = '+';

      head.appendChild(nm);
      head.appendChild(n);
      head.appendChild(add);
      if (sub) {
        const s = document.createElement('span');
        s.className = 'rssub';
        s.textContent = sub;
        head.appendChild(s);
      }
      el.relList.appendChild(head);

      if (!list.length) {
        const e = document.createElement('div');
        e.className = 'relnone';
        e.textContent = label === '依据' ? '空。没有依据的想法也能留着，但核对不了。' : '空';
        el.relList.appendChild(e);
        return;
      }

      list.forEach(function (r) {
        const row = buildRow(r, t.id);
        if (row) el.relList.appendChild(row);
      });
    }

    function buildRow(r, selfId) {
      const def = S.REL[r.type] || S.REL.relates;
      const out = r.from === selfId;
      const otherId = out ? r.to : r.from;
      const other = TS.Store.get(otherId);
      if (!other) return null;

      const d = document.createElement('div');
      d.className = 'relrow';
      d.dataset.tid = otherId;

      /* 方向：→ 指「这条 → 对方」，← 指「对方 → 这条」。
         支撑和前提是方向敏感的，读错方向等于读反了论证。 */
      const dirEl = document.createElement('span');
      dirEl.className = 'rdir';
      dirEl.textContent = out ? '→' : '←';
      dirEl.title = out ? '这条 ' + def.label + ' 对方' : '对方 ' + def.label + ' 这条';

      const type = document.createElement('span');
      type.className = 'rtype';
      type.textContent = def.label;
      type.style.color = def.color;

      const title = document.createElement('span');
      title.className = 'rtitle';
      title.textContent = other.title || '未命名';

      const del = document.createElement('button');
      del.className = 'rdel';
      del.dataset.rid = r.id;
      del.title = '删除这条关联';
      del.textContent = '×';

      d.appendChild(dirEl);
      d.appendChild(type);
      d.appendChild(title);
      d.appendChild(del);
      return d;
    }
  }

  function renderRevisions() {
    const t = TS.Store.get(currentId);
    if (!t) return;
    el.revList.innerHTML = '';

    if (!t.revisions || !t.revisions.length) {
      el.revList.innerHTML = '<div class="empty-hint">还没有修改记录。</div>';
      return;
    }

    const names = { title: '标题', summary: '摘要', content: '内容', status: '状态' };
    t.revisions.slice(-5).reverse().forEach(function (rev) {
      const d = document.createElement('div');
      d.className = 'revrow';
      const time = document.createElement('span');
      time.className = 'rtime';
      time.textContent = S.relTime(rev.at);
      const what = document.createElement('span');
      what.className = 'rwhat';
      const fields = (rev.changed || []).map(function (k) { return names[k] || k; }).join('、');
      what.textContent = '改了 ' + (fields || '内容');
      d.appendChild(time);
      d.appendChild(what);
      el.revList.appendChild(d);
    });
  }

  /* 从面板里加一条关联：优先走「搜标题直接连」，
     那条路只要两次点击（输标题 → 选中），比拖圆点少一半动作。
     搜索面板不在时退回「点画布上的目标」。 */
  function addRel(type, dir) {
    if (!currentId) return;
    flush();
    if (TS.App && TS.App.openQuickLink) {
      TS.App.openQuickLink(currentId, type, dir);
      return;
    }
    if (onRequestLink) onRequestLink(currentId);
  }

  /* 外部改了数据（比如从搜索里点了另一条）之后刷新当前面板 */
  function refresh() {
    if (!isOpen || !currentId) return;
    const t = TS.Store.get(currentId);
    if (!t) { close(); return; }
    /* 不要把用户正在输入的内容覆盖掉 */
    const ae = document.activeElement;
    if (ae === el.title || ae === el.summary || ae === el.content) {
      renderRelations();
      renderMeta();
      return;
    }
    renderAll();
  }

  TS.Sidebar = {
    init: init, open: open, close: close, refresh: refresh, flush: flush,
    isPanelOpen: isPanelOpen, getCurrentId: getCurrentId,
    renderRelations: renderRelations, focusTitle: focusTitle
  };
})();
