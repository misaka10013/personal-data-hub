/* ============================================================
   视图 · 学习项目  （项目列表 / 题库 / 编辑题库）
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, DB = root.DB, Router = root.Router, Store = root.Store;

  var BANKS = [
    { type: 'memory', name: '记忆题', ico: '🃏' },
    { type: 'choice', name: '选择题', ico: '☑️' },
    { type: 'fill',   name: '填空题', ico: '✏️' }
  ];
  function bankOf(t) { for (var i = 0; i < BANKS.length; i++) if (BANKS[i].type === t) return BANKS[i]; return null; }

  /* 编辑态
     ⚠️ mode 是**视图自己的状态**，不能每次都从 query 推 —— 否则点「‹ 返回题库」后
        hash 里的 edit=1 还在，会立刻又被推回编辑器，形成死循环。
        所以只在 query **发生变化**时才按 query 重置状态。 */
  /* bulkPage/bulkSel 是批量管理模式的状态：选择集以 id 为键，**翻页与改筛选都不清空**
     （用户经常跨页挑：第 1 页选几道、翻到第 3 页再选几道）。 */
  var ED = { mode: 'list', project: null, bank: null, idx: 0, q: '', tag: '', _lastQ: null,
    bulkPage: 0, bulkSel: {}, bPage: 0 };
  /* 「已归档」区块是否展开（默认收起：归档的意义就是别占视野） */
  var ARCH_OPEN = false;

  function applyQuery(q) {
    var key = q ? JSON.stringify(q) : '';
    if (key === ED._lastQ) return;
    ED._lastQ = key;

    if (q && q.project) {
      var hit = DB.PROJECTS.filter(function (p) { return p.id === q.project; })[0];
      ED.project = hit || null;
      ED.bank = q.bank || null;
      /* browse=1 走只读浏览态（可分享/收藏：`#projects?project=x&bank=memory&browse=1`） */
      ED.mode = q.edit ? 'editor' : (q.browse ? 'browse' : 'banks');
    } else {
      ED.project = null; ED.bank = null; ED.mode = 'list';
    }
    ED.idx = 0; ED.q = ''; ED.tag = ''; ED.bPage = 0;
  }

  /* 进入某个项目的题库列表。
     ⚠️ 必须把 hash 一起改成 `#projects?project=<id>`，**不能只 Router.load()**。
        2026-10-16 实测出来的一个真 bug：原来这里不动 hash，于是钻进项目后
        hash 仍是 `#projects`，而侧栏「学习项目」的 href 也是 `#projects` ——
        点它时浏览器认为 hash 没变、**不发 hashchange**，页面就卡在项目里出不来。
        把状态写进 hash 之后：① 侧栏链接天然生效；② 浏览器「后退」能回列表；
        ③ F5 刷新留在项目里。代价只是多一条历史记录（列表 → 项目）。 */
  function openProject(p) {
    /* ---------- 归档项目：题目还没进内存，进题库前先拉回来 ----------
       归档的意义是「不占启动预算」，不是「不能用」。用户点进来的这一刻就是他要用，
       所以在这里按需加载 —— 而且失败就停在列表，不要进一个空题库（看起来像全丢了）。 */
    if (p && !p.loaded) {
      U.toast('正在载入「' + p.name + '」的题目…');
      Store.loadItems(p.id).then(function () {
        /* 载入后 p.loaded 已为 true，递归回来就走正常路径 —— 不用重复写进项目的逻辑 */
        openProject(p);
      }).catch(function (e) {
        U.toast('⚠️ 载入失败：' + ((e && e.message) || e));
      });
      return;
    }
    ED.mode = 'banks'; ED.project = p; ED.bank = null;
    ED.idx = 0; ED.q = ''; ED.tag = ''; ED.bPage = 0;
    var want = '#projects?project=' + p.id;
    if (location.hash === want) Router.load();   /* 已经在这条 hash 上：hashchange 不会来，手动渲染 */
    else Router.go('projects', 'project=' + p.id);
  }

  function render(box, q) {
    applyQuery(q);
    if (ED.mode === 'bulk' && ED.project && ED.bank) return renderBulk(box);
    if (ED.mode === 'browse' && ED.project && ED.bank) return renderBrowse(box);
    if (ED.mode === 'editor' && ED.project && ED.bank) return renderEditor(box);
    if (ED.mode !== 'list' && ED.project) return renderBanks(box);
    ED.mode = 'list'; ED.project = null; ED.bank = null;
    renderProjects(box);
  }

  /* ============================================================
     一、项目列表
     ⚠️ 这里显示的是**熟练度状态提醒**，不是下派的任务（用户 2026-10-16 定的模型）：
        项目可能几十个，若到期题都变任务就会冒出一大堆没语境的任务。
        所以这里只「提醒 + 引导建目标」，执行清单在今日台由目标下派。
     ============================================================ */
  function renderProjects(box) {
    box.appendChild(U.el('h1', 'page-title', '📚 学习项目'));
    box.appendChild(U.el('p', 'page-subtitle',
      '这里是知识仓库与熟练度状态　·　项目多起来也不会变成一堆任务 —— 任务由「目标」下派'));

    var row = U.el('div', 'btn-row');
    row.style.marginTop = '0'; row.style.marginBottom = 'var(--space-5)';
    var add = U.el('button', 'btn btn-primary', '＋ 新建项目');
    add.onclick = function () { openProjectEditor(null); };
    row.appendChild(add);

    /* 导入是「一等公民」，所以入口不止在数据页 —— 这里也放一个，
       而且是**带着目标项目**进去的（从数据页进来还得再选一次项目） */
    var imp = U.el('button', 'btn btn-ghost', '📥 导入题目');
    imp.onclick = function () { root.Import.open(null); };
    row.appendChild(imp);
    box.appendChild(row);

    /* 空态：新库第一天看到的就是这里。
       ⚠️ 空态不能只写「还没有数据」—— 那等于把用户丢在原地。
          必须写清「下一步点哪个、为什么」。 */
    if (!DB.PROJECTS.length) {
      var em = U.el('section', 'card');
      em.innerHTML =
        '<h2>还没有学习项目</h2>' +
        '<div class="hint" style="margin-bottom:var(--space-4)">' +
          '项目是题目的容器（比如「软考 · 系统集成项目管理工程师」「英语单词」「句子库」）。' +
          '建好项目之后，才能把题目导进去。<br><br>' +
          '<b>典型顺序：</b>① 新建项目 → ② 拿本地 AI 把资料整理成 JSON → ③ 导入题目 → ④ 回今日台开始练' +
        '</div>';
      var eRow = U.el('div', 'btn-row');
      var eAdd = U.el('button', 'btn btn-primary', '＋ 新建第一个项目');
      eAdd.onclick = function () { openProjectEditor(null); };
      eRow.appendChild(eAdd);
      var eImp = U.el('button', 'btn btn-ghost', '📥 先看看导入要什么格式');
      eImp.onclick = function () { openProjectEditor(null, true); };
      eRow.appendChild(eImp);
      em.appendChild(eRow);
      box.appendChild(em);
      return;
    }

    /* 在学 / 已归档分两段渲染（2026-10-27 加）——
       归档项目的题目**没有加载进内存**（见 store.js 的 boot），
       所以绝不能用 projectStats / projectSignals 去算它：那会返回 0，
       而界面会把「没加载」显示成「没数据」，看起来像题全丢了。 */
    var actives = DB.PROJECTS.filter(function (p) { return p.status !== 'archived'; });
    var archs = DB.PROJECTS.filter(function (p) { return p.status === 'archived'; });

    /* 顶部汇总：多少项目还没目标 */
    var noGoal = actives.filter(function (p) { return !DB.projectSignals(p).hasGoal; });
    if (noGoal.length) {
      var tip = U.el('div', 'stat-line');
      tip.style.cssText = 'background:var(--bg-warn);border-radius:var(--radius-md);padding:10px 14px;margin-bottom:var(--space-5)';
      tip.innerHTML = '<span>💡</span><span>有 <b>' + noGoal.length + '</b> 个项目还没有关联目标：' +
        noGoal.map(function (p) { return U.esc(p.name); }).join('、') +
        '　—— 这些项目不会出现在今日任务里（只有目标才下派任务）。想让它进入每日节奏，就为它建个目标。</span>';
      box.appendChild(tip);
    }

    if (!actives.length) {
      box.appendChild(U.el('div', 'empty',
        '所有项目都已归档。想继续用哪个，就在下方「已归档」里取消归档。'));
    }

    actives.forEach(function (p) {
      var st = DB.projectStats(p);
      var sig = DB.projectSignals(p);
      var c = U.el('section', 'card');
      c.style.cursor = 'pointer';

      /* 熟练度状态提醒（按风险等级上色） */
      var sigHtml = [];
      if (sig.due) {
        sigHtml.push('<span class="pill ' + (sig.level === 'danger' ? 'danger' : 'warn') + '">' +
          sig.due + ' 题需要回顾</span>');
      }
      if (sig.risky) sigHtml.push('<span class="pill warn">' + sig.risky + ' 题有遗忘风险</span>');
      if (sig.never) sigHtml.push('<span class="pill blue">' + sig.never + ' 题还没练过</span>');
      if (!sig.due && !sig.risky && !sig.never) sigHtml.push('<span class="pill green">暂无待回顾</span>');

      /* 引导：这个项目有风险但没有关联目标 → 建议建目标（但不派任务） */
      var guide = '';
      if (!sig.hasGoal && (sig.due || sig.risky)) {
        guide = '<div class="hint" style="margin-top:8px;color:var(--warn)">' +
          '⚠️ 还没为它制定目标 —— 这些题不会进入今日任务。' +
          '<b>想让它进入每日节奏，就为它建个目标</b>（否则只当仓库用）。</div>';
      } else if (sig.hasGoal) {
        guide = '<div class="hint" style="margin-top:8px">已关联目标：' +
          sig.linkedGoals.map(function (g) {
            return '<b>' + U.esc(g.name) + '</b>（' + U.pct(DB.goalProgress(g)) + '%）';
          }).join('、') +
          (sig.doneGoals.length ? '　·　已完成 ' + sig.doneGoals.length + ' 个（归档）' : '') + '</div>';
      }

      c.innerHTML =
        '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:6px">' +
          '<b style="font-size:var(--fs-h3)">' + U.esc(p.name) + '</b>' +
          '<span class="pill grey">' + U.esc(p.kind) + '</span>' +
          (st.notes ? '<span class="pill warn">📝 ' + st.notes + ' 条笔记</span>' : '') +
        '</div>' +
        '<div class="hint" style="margin-bottom:10px">' + U.esc(p.desc) + '</div>' +
        '<div class="chip-row" style="margin-bottom:10px">' + sigHtml.join('') + '</div>' +
        '<div class="bar"><i style="width:' + U.pct(st.avgR) + '%"></i></div>' +
        '<div class="stat-strip" style="margin-top:var(--space-4);margin-bottom:0">' +
          '<div class="cell"><span>总题数</span><b>' + st.total + '</b></div>' +
          '<div class="cell"><span>已掌握</span><b>' + sig.mastered + '</b></div>' +
          '<div class="cell"><span>平均掌握</span><b>' + U.pct(st.avgR) + '%</b></div>' +
          '<div class="cell"><span>累计练习</span><b>' + st.reviews + '</b></div>' +
        '</div>' + guide;
      c.onclick = function () { openProject(p); };

      /* 项目本身的编辑/导入入口（放在卡片底部，不在热区里抢点击） */
      var erow = U.el('div', 'btn-row');
      erow.style.marginTop = 'var(--space-3)';
      var eImp = U.el('button', 'btn btn-ghost btn-sm', '📥 导入到本项目');
      eImp.onclick = function (ev) { ev.stopPropagation(); root.Import.open(p); };
      erow.appendChild(eImp);
      var eEdit = U.el('button', 'btn btn-ghost btn-sm', '✎ 编辑项目');
      eEdit.onclick = function (ev) { ev.stopPropagation(); openProjectEditor(p); };
      erow.appendChild(eEdit);

      /* 归档入口（2026-10-27 加）——
         没有它，归档功能就只能从代码里调，等于没做。
         ⚠️ 必须写清「数据一条不删」：否则没人敢点一个长得像删除的按钮。 */
      var eArch = U.el('button', 'btn btn-ghost btn-sm', '📦 归档');
      eArch.onclick = function (ev) {
        ev.stopPropagation();
        var okGo = confirm('归档「' + p.name + '」？\n\n' +
          '· 下次打开页面起不再加载它的题目（启动更快）\n' +
          '· 不进抽题池、不计入统计\n' +
          '· 数据一条都不删，随时可以取消归档');
        if (!okGo) return;
        Store.archiveProject(p.id, true).then(function (okFlag) {
          /* 归档后立刻刷新：让它从「在学」挪到「已归档」，
             否则点完按钮界面没动静，人会以为没生效再点一次。 */
          if (okFlag) Router.load();
        });
      };
      erow.appendChild(eArch);
      c.appendChild(erow);

      /* 光提醒不给出口等于废话 —— 有风险又没目标时，直接给一个建目标的入口。
         ⚠️ 必须 stopPropagation：整张卡是「点进题库」的热区。 */
      if (!sig.hasGoal && (sig.due || sig.risky)) {
        var brow = U.el('div', 'btn-row');
        brow.style.marginTop = 'var(--space-3)';
        var bg = U.el('button', 'btn btn-primary btn-sm', '＋ 为它建个目标');
        bg.onclick = function (ev) {
          ev.stopPropagation();
          Router.go('goals', 'new=' + p.id);
        };
        brow.appendChild(bg);
        var bp = U.el('button', 'btn btn-ghost btn-sm', '先去挑几题练');
        bp.onclick = function (ev) {
          ev.stopPropagation();
          openProject(p);
        };
        brow.appendChild(bp);
        c.appendChild(brow);
      }

      box.appendChild(c);
    });

    /* ============================================================
       已归档项目（2026-10-27 加）
       ------------------------------------------------------------
       ⚠️ 这里**只能**用后端给的 p.total（真实题数），不能算统计：
          归档项目的题目明细没进内存，任何前端聚合都会得 0，
          而 0 和「没加载」在界面上长得一模一样 —— 分不清就等于误报数据丢失。
       ⚠️ 默认收起。归档的意义就是「别占视野」，展开是显式动作。
       ============================================================ */
    if (archs.length) {
      var ac = U.el('section', 'card');
      ac.style.marginTop = 'var(--space-6)';

      var head = U.el('div');
      head.style.cssText = 'display:flex;align-items:center;gap:10px;flex-wrap:wrap';
      head.innerHTML = '<h2 style="margin:0">📦 已归档 ' +
        '<span class="pill grey">' + archs.length + ' 个项目</span></h2>';
      var toggle = U.el('button', 'btn btn-ghost btn-sm', ARCH_OPEN ? '收起' : '展开');
      toggle.onclick = function () { ARCH_OPEN = !ARCH_OPEN; Router.load(); };
      head.appendChild(toggle);
      ac.appendChild(head);

      ac.appendChild(U.el('p', 'meta',
        '归档的项目不参与启动加载、不进抽题池、不计入统计 —— 数据一条没删。' +
        '需要时点「载入题目」临时查看，或者直接取消归档。'));

      if (ARCH_OPEN) {
        archs.forEach(function (p) {
          var d = U.el('div', 'note');
          d.innerHTML =
            '<div class="nh">' + U.esc(p.name) +
              '<span class="pill grey">' + (p.total || 0) + ' 题</span>' +
              (p.archivedAt
                ? '<span class="hint-inline">归档于 ' + U.esc(String(p.archivedAt).slice(0, 10)) + '</span>'
                : '') +
            '</div>' +
            (p.desc ? '<div class="hint">' + U.esc(p.desc) + '</div>' : '');

          var row2 = U.el('div', 'btn-row');
          row2.style.marginTop = '8px';

          var ld = U.el('button', 'btn btn-ghost btn-sm', p.loaded ? '✓ 题目已载入' : '⬇ 载入题目');
          ld.onclick = function (ev) {
            ev.stopPropagation();
            if (p.loaded) { openProject(p); return; }
            ld.disabled = true; ld.textContent = '载入中…';
            Store.loadItems(p.id).then(function () {
              U.toast('已载入 ' + p.items.length + ' 题');
              Router.load();
            }).catch(function (e) {
              ld.disabled = false; ld.textContent = '⬇ 载入题目';
              U.toast('⚠️ 载入失败：' + ((e && e.message) || e));
            });
          };
          row2.appendChild(ld);

          if (p.loaded) {
            var go = U.el('button', 'btn btn-primary btn-sm', '进入题库');
            go.onclick = function (ev) { ev.stopPropagation(); openProject(p); };
            row2.appendChild(go);
          }

          var un = U.el('button', 'btn btn-ghost btn-sm', '↩ 取消归档');
          un.onclick = function (ev) {
            ev.stopPropagation();
            Store.archiveProject(p.id, false).then(function (okFlag) {
              if (!okFlag) return;
              /* 取消归档 → 它又要进启动加载了。人既然在这儿，顺手拉回来，
                 免得下次开页还要为它多等一轮。 */
              return Store.loadItems(p.id).then(function () { Router.load(); });
            });
          };
          row2.appendChild(un);

          d.appendChild(row2);
          ac.appendChild(d);
        });
      }
      box.appendChild(ac);
    }
  }

  /* ============================================================
     三、项目编辑器（新建 / 编辑 / 删除）
     ------------------------------------------------------------
     `thenImport`：从空态点「先看看导入要什么格式」进来的 —— 建完项目直接开导入弹窗，
     省掉一次「建完再去找导入入口」的往返。
     ============================================================ */
  var KINDS = ['exam', '语言', '技术', '句子', '自定义'];

  function openProjectEditor(p, thenImport) {
    var isNew = !p;
    var cur = p || { name: '', kind: isNew ? 'exam' : '自定义', desc: '' };

    var m = U.modal({ title: isNew ? '新建学习项目' : '编辑项目' });
    var f = U.el('div');
    f.innerHTML =
      '<div class="field"><label>项目名称</label>' +
        '<input class="input" id="pName" value="' + U.attr(cur.name) + '" placeholder="如：软考 · 系统集成项目管理工程师"></div>' +
      '<div class="field"><label>类型</label><select class="select" id="pKind">' +
        KINDS.map(function (k) {
          return '<option value="' + k + '"' + (k === cur.kind ? ' selected' : '') + '>' + k + '</option>';
        }).join('') +
      '</select></div>' +
      '<div class="field"><label>描述（可选）</label>' +
        '<textarea class="input" id="pDesc" rows="2" placeholder="目标、范围、备注…">' + U.esc(cur.desc) + '</textarea></div>' +
      '<div class="hint" id="pHint"></div>';
    m.body.appendChild(f);

    /* 有题的项目：把「还有多少题」提前说清楚 —— 删项目时后端会拦一道，
       这里先给个预警，比点下去才被拒要友好 */
    if (!isNew) {
      var n = (p.items || []).length;
      var hint = f.querySelector('#pHint');
      hint.innerHTML = n
        ? '这个项目下有 <b>' + n + '</b> 道题。删除时不会连坐删题（题还在，只是不再归属任何项目）。'
        : '这个项目下还没有题。';
    }

    var cancel = U.el('button', 'btn btn-ghost', '取消');
    cancel.onclick = m.close;
    m.foot.appendChild(cancel);

    if (!isNew) {
      var del = U.el('button', 'btn btn-danger btn-sm', '删除项目');
      del.onclick = function () {
        var n = (p.items || []).length;
        if (!confirm('删除项目「' + p.name + '」？' + (n ? '\n\n⚠️ 它下面还有 ' + n + ' 道题，题不会跟着删，但会失去归属。' : ''))) return;
        m.close();
        Store.delProject(p.id).then(function (res) {
          if (res && !res.ok && res.status === 409) {
            /* 后端拦下了 —— 把「还有多少题」如实说清，让用户自己决定是否强删 */
            if (confirm('该项目下还有 ' + (res.itemCount || n) + ' 道题。\n\n' +
              '确定要强制删除项目吗？（题目会被保留，但不再属于任何项目）')) {
              Store.delProject(p.id, true).then(function () { Router.load(); });
            }
            return;
          }
          Router.load();
        });
      };
      m.foot.insertBefore(del, m.foot.firstChild);
    }

    var save = U.el('button', 'btn btn-primary', isNew ? '创建项目' : '保存');
    save.onclick = function () {
      var name = f.querySelector('#pName').value.trim();
      if (!name) { U.toast('项目名称不能为空'); return; }
      var doc = {
        name: name,
        kind: f.querySelector('#pKind').value,
        desc: f.querySelector('#pDesc').value.trim()
      };
      m.close();
      if (isNew) {
        Store.addProject(doc).then(function (np) {
          Router.load();
          if (np && thenImport) root.Import.open(np);
        });
      } else {
        Store.updateProject(p.id, doc).then(function () { Router.load(); });
      }
    };
    m.foot.appendChild(save);

    setTimeout(function () { var el = f.querySelector('#pName'); if (el) el.focus(); }, 30);
  }

  /* ============================================================
     二、题库列表（池子构成）
     ============================================================ */
  function renderBanks(box) {
    var p = ED.project;
    var back = U.el('button', 'btn btn-ghost btn-sm', '‹ 所有项目');
    back.onclick = function () { ED.mode = 'list'; ED.project = null; ED.bank = null; ED._lastQ = null; Router.go('projects'); Router.load(); };
    box.appendChild(back);

    box.appendChild(U.el('h1', 'page-title', U.esc(p.name)));
    box.appendChild(U.el('p', 'page-subtitle', U.esc(p.desc)));

    BANKS.forEach(function (b) {
      var items = p.items.filter(function (i) { return i.type === b.type; });
      var cls = DB.classify(items);
      var core = DB.drawCore(items).length;
      var avg = items.length ? items.reduce(function (s, i) { return s + i.r; }, 0) / items.length : 0;
      var notes = items.filter(function (i) { return i.note && i.note.trim(); }).length;

      var c = U.el('section', 'card');
      if (!items.length) {
        c.innerHTML = '<h2>' + b.ico + ' ' + b.name + '</h2>' +
          '<div class="empty">这个题库还没有题 —— 用「导入题目」把本地 AI 出的题灌进来。</div>';
        box.appendChild(c);
        return;
      }
      c.innerHTML =
        '<div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px">' +
          '<b style="font-size:var(--fs-h3)">' + b.ico + ' ' + b.name + '</b>' +
          '<span class="pill grey">' + items.length + ' 道</span>' +
          (notes ? '<span class="pill warn">📝 ' + notes + '</span>' : '') +
          '<span style="flex:1"></span>' +
          '<span class="hint-inline">平均掌握 ' + U.pct(avg) + '%　·　该练 ' + core + ' 道</span>' +
        '</div>' +
        '<div class="bar"><i style="width:' + U.pct(avg) + '%"></i></div>' +
        '<div class="stat-strip" style="margin-top:var(--space-4);margin-bottom:0">' +
          '<div class="cell"><span>已到期</span><b>' + cls.due.length + '</b></div>' +
          '<div class="cell"><span>新题</span><b>' + cls.neu.length + '</b></div>' +
          '<div class="cell"><span>偏弱</span><b>' + cls.weak.length + '</b></div>' +
          '<div class="cell"><span>已掌握</span><b>' + cls.solid.length + '</b></div>' +
        '</div>';

      var acts = U.el('div', 'btn-row');
      var go = U.el('button', 'btn btn-primary btn-sm', '开始练习');
      go.onclick = function () { Router.go('practice', 'project=' + p.id + '&bank=' + b.type); };
      acts.appendChild(go);
      var ed = U.el('button', 'btn btn-ghost btn-sm', '编辑题库');
      ed.onclick = function () { ED.mode = 'editor'; ED.bank = b.type; ED.idx = 0; ED.q = ''; ED.tag = ''; Router.load(); };
      acts.appendChild(ed);

      /* 浏览（只读）—— 与「编辑题库」并排，但默认是次要按钮：
         想翻一遍的时候不该先踏进「可改」的语境（点一次键盘就可能改坏东西）。 */
      var br = U.el('button', 'btn btn-ghost btn-sm', '📖 浏览');
      br.title = '只读：搜索吸顶 + 分类筛选 + 点开看答案，不会改任何数据';
      br.onclick = function () { ED.mode = 'browse'; ED.bank = b.type; ED.q = ''; ED.tag = ''; ED.bPage = 0; Router.load(); };
      acts.appendChild(br);

      /* 连读本库（借自印尼语页的「连读本页」）：
         语言类项目最实用的复习动作 —— 不答题，光跟着读一遍，先把音记住。
         纯中文题库不出现这个按钮（Speech.worth 会把它筛掉）。 */
      if (root.Speech) {
        var speakList = items.map(function (i) { return { text: i.front, projectName: p.name }; })
          .filter(function (x) { return root.Speech.worth(x.text); });
        if (speakList.length) {
          var rd = U.el('button', 'btn btn-ghost btn-sm', '▶ 连读本库（' + speakList.length + '）');
          rd.title = '把本库的题干按顺序读一遍，再点一次停止';
          rd.onclick = function () {
            if (rd.dataset.on === '1') {
              root.Speech.stop();
              rd.dataset.on = '0';
              rd.textContent = '▶ 连读本库（' + speakList.length + '）';
              return;
            }
            rd.dataset.on = '1';
            rd.textContent = '⏹ 连读中…';
            root.Speech.readAll(speakList, {
              onStep: function (i, n) { rd.textContent = '⏹ 连读中 ' + (i + 1) + '/' + n; },
              onDone: function () {
                rd.dataset.on = '0';
                rd.textContent = '▶ 连读本库（' + speakList.length + '）';
              }
            });
          };
          acts.appendChild(rd);
        }
      }
      var imp = U.el('button', 'btn btn-ghost btn-sm', '导入题目');
      /* 原来这里是个「导入界面属后续阶段」的 toast —— 那句早就过期了：
         导入器（js/import.js）已经在数据页用着，这里直接把目标项目预设进去，
         省掉「进弹窗再选一次项目」这一步。 */
      imp.onclick = function () { root.Import.open(p); };
      acts.appendChild(imp);
      c.appendChild(acts);

      box.appendChild(c);
    });
  }

  /* ============================================================
     三、编辑题库
     ============================================================ */
  function bankItems() { return ED.project.items.filter(function (i) { return i.type === ED.bank; }); }

  function filtered() {
    var items = bankItems();
    if (ED.tag) items = items.filter(function (i) { return (i.tags || []).indexOf(ED.tag) >= 0; });
    var q = ED.q.trim().toLowerCase();
    if (q) {
      items = items.filter(function (i) {
        var hay = [i.front || '', i.back || '', (i.options || []).join(' '),
          (i.blanks || []).map(function (b) { return b.answers.join(' '); }).join(' '),
          (i.tags || []).join(' '), i.note || '', i.explanation || ''].join(' ').toLowerCase();
        return hay.indexOf(q) >= 0;
      });
    }
    return items;
  }

  /* ============================================================
     分页器（编辑页与批量管理页共用）
     ------------------------------------------------------------
     ⚠️ 原来是「每 20 题一个 chip」：句子库 747 道 = **38 个按钮**，
        把筛选区和题卡挤下去大半屏（用户 2026-10-16 反馈的第二个问题）。
     保留「跳页输入」是因为题库只会越来越长：翻到第 30 页要点 30 次太傻。
     opts: { total, per, page, onGo(page) }
     ============================================================ */
  /* ============================================================
     搜索 + 标签筛选（编辑页与批量管理页共用）
     ------------------------------------------------------------
     onChanged：调用方决定「改了筛选之后要把什么归零」（编辑页要重置题号，
     批量页要重置页码）。共用一份，避免两处的筛选行为悄悄漂移。
     ============================================================ */
  function renderFilterBar(box, all, onChanged) {
    var bar = U.el('div');
    bar.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;margin-bottom:var(--space-3)';
    var si = U.el('input', 'input');
    si.type = 'text'; si.placeholder = '搜索题干 / 答案 / 标签 / 笔记…';
    si.value = ED.q;
    si.style.flex = '1'; si.style.minWidth = '160px';
    si.oninput = function () { ED.q = si.value; onChanged(); };
    bar.appendChild(si);

    var sel = U.el('select', 'select');
    sel.id = 'tagFilter';
    sel.style.maxWidth = '200px';
    var tags = [];
    all.forEach(function (i) { (i.tags || []).forEach(function (t) { if (tags.indexOf(t) < 0) tags.push(t); }); });
    /* 把「⚑」开头的标记提到最前 —— 它是要**经常用**的（筛出有误的题来改）。
       只提前缀项、其余保持原来的出现顺序：整排会把已经熟悉的标签顺序打乱，
       那种「东西自己动了」的感觉很烦。 */
    tags = tags.filter(function (t) { return t.indexOf('⚑') === 0; })
      .concat(tags.filter(function (t) { return t.indexOf('⚑') !== 0; }));
    sel.innerHTML = '<option value="">全部标签</option>' +
      tags.map(function (t) { return '<option' + (t === ED.tag ? ' selected' : '') + '>' + U.esc(t) + '</option>'; }).join('');
    sel.onchange = function () { ED.tag = sel.value; onChanged(); };
    bar.appendChild(sel);
    box.appendChild(bar);
  }

  function renderPager(box, opts) {
    var total = opts.total, per = opts.per, page = opts.page;
    var pages = Math.max(1, Math.ceil(total / per));
    if (pages <= 1) return;
    var pgBox = U.el('div', 'pager');
    var go = function (n) { opts.onGo(Math.max(0, Math.min(pages - 1, n))); };

    var prev = U.el('button', 'btn btn-ghost btn-sm', '‹ 上一页');
    prev.disabled = (page === 0);
    prev.onclick = function () { go(page - 1); };
    var next = U.el('button', 'btn btn-ghost btn-sm', '下一页 ›');
    next.disabled = (page === pages - 1);
    next.onclick = function () { go(page + 1); };

    var now = U.el('span', 'pager-now');
    now.innerHTML = '第 <input class="pager-jump" id="pgJump" value="' + (page + 1) +
      '" inputmode="numeric" aria-label="页码"> / ' + pages + ' 页';

    pgBox.appendChild(prev);
    pgBox.appendChild(now);
    pgBox.appendChild(next);
    pgBox.appendChild(U.el('span', 'hint-inline',
      (page * per + 1) + '–' + Math.min(total, (page + 1) * per) + '　共 ' + total + ' 道'));

    var jump = pgBox.querySelector('#pgJump');
    var doJump = function () {
      var n = parseInt(String(jump.value).replace(/[^0-9]/g, ''), 10);
      if (!n) { jump.value = String(page + 1); return; }
      go(n - 1);
    };
    jump.onchange = doJump;
    jump.onkeydown = function (ev) { if (ev.key === 'Enter') jump.blur(); };
    box.appendChild(pgBox);
  }

  /* ============================================================
     三·B、批量管理（阶段 L）
     ------------------------------------------------------------
     为什么单独一个模式、而不是在编辑页加勾选框：
     编辑页是「一道题一屏」（上一题/下一题）的形态，塞进勾选会把它变成怪物。
     这里换成列表 + 勾选，专门干批量的事。
     ⚠️ 选择集在 `ED.bulkSel`（以 id 为键），**翻页与改筛选都不清空** ——
        用户经常要跨页挑（第 1 页选几道、翻到第 3 页再选几道）。
     ============================================================ */
  function renderBulk(box) {
    var p = ED.project, all = bankItems(), items = filtered();
    var per = 20;
    var pages = Math.max(1, Math.ceil(items.length / per));
    if (ED.bulkPage >= pages) ED.bulkPage = pages - 1;
    if (ED.bulkPage < 0) ED.bulkPage = 0;
    var pageItems = items.slice(ED.bulkPage * per, (ED.bulkPage + 1) * per);
    var sel = ED.bulkSel;

    /* 改动之后要重载数据 —— ⚠️ 必须重新取 ED.project：
       `Store.boot` 会整体替换 PROJECTS 里的元素，旧引用就指向废弃对象了
       （页面会一直显示改之前的样子）。
       ⚠️⚠️ 但**只在人还停在这个项目里的时候**才更新 + 重渲染。
       `Store.boot(true)` 是「逐个项目拉题目明细」的全量刷新，1493 道题要好几秒；
       等它回来时用户完全可能已经翻到别的项目去了。旧实现无条件执行
       `ED.project = Store.project(p.id)` 再 `Router.load()`，于是**页面被硬拽回旧项目**，
       而 hash 已经指向新项目 —— 两边对不上，接着的操作全打在错的项目上
       （2026-10-16 自检「跨项目」那条偶发红，根因就是这个）。 */
    var reload = function () {
      Store.boot(true).then(function () {
        if (!ED.project || ED.project.id !== p.id) return;   /* 人已经走开了，别再动 */
        ED.project = Store.project(p.id) || ED.project;
        Router.load();
      });
    };

    var back = U.el('button', 'btn btn-ghost btn-sm', '‹ 返回题库');
    back.onclick = function () {
      ED.mode = 'banks'; ED.bulkSel = {}; ED.bulkPage = 0;
      Router.go('projects', 'project=' + p.id); Router.load();
    };
    box.appendChild(back);
    box.appendChild(U.el('h1', 'page-title', '批量管理 · ' + bankOf(ED.bank).name));

    renderFilterBar(box, all, function () { ED.bulkPage = 0; Router.load(); });

    if (!items.length) {
      box.appendChild(U.el('div', 'empty', '没有匹配的题目。'));
      return;
    }

    var idsOf = function () { return Object.keys(sel); };
    var guard = function () {
      var ids = idsOf();
      if (!ids.length) { U.toast('先勾选题目'); return null; }
      if (ids.length > 200) { U.toast('一次最多处理 200 道（现选 ' + ids.length + '），请分两次'); return null; }
      return ids;
    };

    /* ---- 选择栏 ---- */
    var cnt = U.el('b', null, '0');
    var head = U.el('div', 'bulk-head');
    var headL = U.el('div', 'bulk-head-l');
    headL.appendChild(U.el('span', 'hint-inline', '已选 '));
    headL.appendChild(cnt);
    headL.appendChild(U.el('span', 'hint-inline', ' 道'));
    head.appendChild(headL);

    var headR = U.el('div', 'bulk-head-r');
    var pickPage = U.el('button', 'btn btn-ghost btn-sm', '全选本页');
    pickPage.onclick = function () { pageItems.forEach(function (it) { sel[it.id] = 1; }); Router.load(); };
    var pickAll = U.el('button', 'btn btn-ghost btn-sm', '全选筛选结果（' + items.length + '）');
    pickAll.onclick = function () {
      if (items.length > 200) { U.toast('筛选结果有 ' + items.length + ' 道，超过单次上限 200 —— 先缩小范围（比如按标签筛）'); return; }
      items.forEach(function (it) { sel[it.id] = 1; });
      Router.load();
    };
    var clear = U.el('button', 'btn btn-ghost btn-sm', '清空选择');
    clear.onclick = function () { ED.bulkSel = {}; Router.load(); };
    headR.appendChild(pickPage); headR.appendChild(pickAll); headR.appendChild(clear);
    head.appendChild(headR);
    box.appendChild(head);

    /* ---- 操作栏 ---- */
    var ops = U.el('div', 'btn-row');
    ops.style.marginBottom = 'var(--space-4)';
    var addB = U.el('button', 'btn btn-ghost btn-sm', '＋ 加标签');
    addB.onclick = function () { askBulkTag('addTag'); };
    var delB = U.el('button', 'btn btn-ghost btn-sm', '－ 删标签');
    delB.onclick = function () { askBulkTag('delTag'); };
    var cpB = U.el('button', 'btn btn-ghost btn-sm', '📋 复制到其他项目');
    cpB.onclick = function () { askBulkCopy(); };
    var rmB = U.el('button', 'btn btn-danger btn-sm', '🗑 删除选中');
    rmB.onclick = function () {
      var ids = guard(); if (!ids) return;
      if (!confirm('删除选中的 ' + ids.length + ' 道题？\n\n它们的练习记录入口会一起没了（进度不可恢复）。')) return;
      API.items.bulk('delete', ids).then(function (r) {
        if (!r.ok) { U.toast(r.msg || '删除失败'); return; }
        U.toast('已删除 ' + ((r.data && r.data.removed) || 0) + ' 道');
        ED.bulkSel = {};
        reload();
      });
    };
    [addB, delB, cpB, rmB].forEach(function (b) { ops.appendChild(b); });
    box.appendChild(ops);

    var update = function () {
      var n = idsOf().length;
      cnt.textContent = String(n);
      [addB, delB, cpB, rmB].forEach(function (b) { b.disabled = (n === 0); });
    };

    /* ---- 列表 ---- */
    var list = U.el('div', 'bulk-list');
    pageItems.forEach(function (it, i) {
      var row = U.el('label', 'bulk-row' + (sel[it.id] ? ' on' : ''));
      var cb = U.el('input');
      cb.type = 'checkbox';
      cb.className = 'bulk-cb';
      cb.checked = !!sel[it.id];
      cb.onchange = function () {
        if (cb.checked) sel[it.id] = 1; else delete sel[it.id];
        row.className = 'bulk-row' + (cb.checked ? ' on' : '');
        update();
      };
      row.appendChild(cb);
      row.appendChild(U.el('span', 'bulk-no', String(ED.bulkPage * per + i + 1)));
      var body = U.el('div', 'bulk-body');
      var tagsHtml = (it.tags && it.tags.length)
        ? it.tags.map(function (t) { return '<span class="tag">' + U.esc(t) + '</span>'; }).join('')
        : '<span class="hint-inline">无标签</span>';
      body.innerHTML = '<div class="bulk-front">' +
        U.esc(String(it.front || '').replace(/\s+/g, ' ').slice(0, 90)) + '</div>' +
        '<div class="bulk-tags">' + tagsHtml + '</div>';
      row.appendChild(body);
      list.appendChild(row);
    });
    box.appendChild(list);

    renderPager(box, {
      total: items.length, per: per, page: ED.bulkPage,
      onGo: function (n) { ED.bulkPage = n; Router.load(); }
    });

    update();

    /* ---- 加 / 删标签 ---- */
    function askBulkTag(op) {
      var ids = guard(); if (!ids) return;
      var m = U.modal({ title: (op === 'addTag' ? '加标签' : '删标签') + ' · 选中 ' + ids.length + ' 道' });
      var wrap = U.el('div', 'field');
      wrap.innerHTML = '<label>标签</label>' +
        '<input class="input" id="bulkTag" placeholder="如：第3章、要背、⚑有误">' +
        '<div class="hint">' + (op === 'addTag'
          ? '这些题会<b>多出</b>这个标签；已经有的不会重复加。'
          : '从这个标签<b>移除</b>这些题（题本身不会删）。') + '</div>';
      m.body.appendChild(wrap);
      var go = U.el('button', 'btn btn-primary', op === 'addTag' ? '加到选中题' : '从选中题移除');
      go.onclick = function () {
        var t = m.body.querySelector('#bulkTag').value.trim();
        if (!t) { U.toast('标签不能为空'); return; }
        m.close();
        API.items.bulk(op, ids, { tag: t }).then(function (r) {
          if (!r.ok) { U.toast(r.msg || '操作失败'); return; }
          var n = (r.data && r.data.changed) || 0;
          U.toast(n
            ? (op === 'addTag' ? '已给 ' + n + ' 道题加上「' + t + '」' : '已从 ' + n + ' 道题移除「' + t + '」')
            : '这些题本来就是这个状态，没有需要改的');
          ED.bulkSel = {};
          reload();
        });
      };
      m.foot.appendChild(go);
    }

    /* ---- 复制到其他项目 ---- */
    function askBulkCopy() {
      var ids = guard(); if (!ids) return;
      var others = DB.PROJECTS.filter(function (x) { return x.id !== p.id; });
      if (!others.length) { U.toast('还没有别的项目 —— 先去「学习项目」建一个'); return; }
      var m = U.modal({ title: '复制 ' + ids.length + ' 道题到…' });
      var wrap = U.el('div', 'field');
      /* ⚠️ 这里要写 `<b>`，不能写 markdown 的 `**粗体**` ——
         这段是直接塞进 innerHTML 的，星号会**原样显示**出来
         （截图里就是这么露出来的，2026-10-16 看截图才发现）。
         本文件别处也都用 `<b>`，保持一致。 */
      wrap.innerHTML = '<label>目标项目</label>' +
        '<select class="select" id="bulkTarget">' +
        others.map(function (x) {
          return '<option value="' + U.attr(x.id) + '">' + U.esc(x.name) + '</option>';
        }).join('') + '</select>' +
        '<div class="hint">复制过去的是<b>新题</b>：标签与笔记带过去，' +
        '但<b>练习进度不跟过去</b>（两个项目各自算掌握度）。原题不受影响。</div>';
      m.body.appendChild(wrap);
      var go = U.el('button', 'btn btn-primary', '复制');
      go.onclick = function () {
        var t = m.body.querySelector('#bulkTarget').value;
        m.close();
        API.items.bulk('copy', ids, { targetProject: t }).then(function (r) {
          if (!r.ok) { U.toast(r.msg || '复制失败'); return; }
          var d = r.data || {};
          U.toast('已复制 ' + (d.copied || 0) + ' 道到「' + (d.targetName || '') + '」' +
            (d.failed ? '（失败 ' + d.failed + ' 道）' : ''));
          if (d.failed) console.log('复制失败的：' + JSON.stringify(d.errors));
          ED.bulkSel = {};
          reload();
        });
      };
      m.foot.appendChild(go);
    }
  }

  /* ============================================================
     编辑器的四个体验件（2026-10-21 用户反馈「题干/解析/笔记框太小、难编辑」）
     ------------------------------------------------------------
     ① 自适应高度：题干/答案/解析/笔记都随内容长高（`U.autoGrow`）——
        原来写死 `rows=3/4/2`，带 markdown 表格的题干只露 3 行，得在里面滚；
        而 `resize: vertical` 那个手柄**在 iPad 上根本不存在**。
     ② 实时预览：四个 markdown 字段都能边写边看。**原来只有笔记有**，
        而题干才是塞表格的那个 —— 等于最需要预览的字段偏偏没有。
     ③ 草稿保护：切走/刷新/误点返回都不再丢（localStorage，按题目 id 存）。
        在线编辑最容易踩的坑就是这个，而这个库目前**没有任何自动保存**。
     ④ 快捷键：Ctrl/Cmd+Enter 保存；Esc 返回题库（**有未保存改动时只提示、不导航**）。
     ============================================================ */
  var DRAFT_PREFIX = 'learn.draft.';
  var DRAFT_TIMER = null;    /* 防抖定时器（模块级：保存时要能取消掉，见 cancelDraftTimer） */
  var CUR_DIRTY = null;      /* 当前编辑器的「有没有未保存改动」探针，给 document 级 Esc 用 */
  function cancelDraftTimer() { clearTimeout(DRAFT_TIMER); DRAFT_TIMER = null; }

  function prevBox(fieldId) {
    return '<div class="note field-prev" data-prev="' + fieldId + '">' +
      '<div class="nh">预览<span class="sp"></span><span class="hint-inline" data-pv-state></span></div>' +
      '<div class="md"></div></div>';
  }

  function draftKey(it) { return DRAFT_PREFIX + it.id; }
  function readDraft(it) {
    try { var raw = localStorage.getItem(draftKey(it)); return raw ? JSON.parse(raw) : null; }
    catch (e) { return null; }
  }
  function clearDraft(it) { try { localStorage.removeItem(draftKey(it)); } catch (e) { /* 隐私模式等 */ } }

  /* 草稿要能整份还原，所以不只存题干 —— 选项、勾选、空格、遮盖预设都收 */
  function collectForm(f) {
    var o = { at: Date.now() };
    /* ⚠️ 必须 f.querySelector —— 不能用 U.$(id)（那是 document 级查找）。
       切题之后旧的防抖定时器还在跑，document 级查找会读到**新题的空字段**，
       把旧题的草稿覆盖成空白（2026-10-21 自检抓到：恢复草稿恢复出空字符串）。 */
    ['eFront', 'eBack', 'eExp', 'eNote', 'eTags'].forEach(function (id) {
      var e = f.querySelector('#' + id); if (e) o[id] = e.value;
    });
    o.opts = {};
    Array.prototype.forEach.call(f.querySelectorAll('.eopt'), function (e) { o.opts[e.getAttribute('data-i')] = e.value; });
    o.corr = [];
    Array.prototype.forEach.call(f.querySelectorAll('.ecorr'), function (e) { if (e.checked) o.corr.push(Number(e.getAttribute('data-c'))); });
    o.blanks = {};
    Array.prototype.forEach.call(f.querySelectorAll('.eblank'), function (e) { o.blanks[e.getAttribute('data-i')] = e.value; });
    var mc = f.querySelector('.chip.on[data-mask]');
    o.mask = mc ? mc.getAttribute('data-mask') : '';
    return o;
  }

  function applyDraft(f, d, sync) {
    ['eFront', 'eBack', 'eExp', 'eNote', 'eTags'].forEach(function (id) {
      var e = f.querySelector('#' + id); if (e && d[id] != null) e.value = d[id];
    });
    Array.prototype.forEach.call(f.querySelectorAll('.eopt'), function (e) {
      var k = e.getAttribute('data-i'); if (d.opts && d.opts[k] != null) e.value = d.opts[k];
    });
    Array.prototype.forEach.call(f.querySelectorAll('.ecorr'), function (e) {
      e.checked = (d.corr || []).indexOf(Number(e.getAttribute('data-c'))) >= 0;
    });
    Array.prototype.forEach.call(f.querySelectorAll('.eblank'), function (e) {
      var k = e.getAttribute('data-i'); if (d.blanks && d.blanks[k] != null) e.value = d.blanks[k];
    });
    if (d.mask) Array.prototype.forEach.call(f.querySelectorAll('.chip[data-mask]'), function (c) {
      c.classList.toggle('on', c.getAttribute('data-mask') === d.mask);
    });
    if (sync) sync();
  }

  function wireEditor(f, it) {


    /* 自适应高度 + 四处预览，一次遍历搞定（内容变短时也要收回去，所以挂在 input 上） */
    function sync() {
      Array.prototype.forEach.call(f.querySelectorAll('textarea'), function (ta) { U.autoGrow(ta); });
      Array.prototype.forEach.call(f.querySelectorAll('[data-prev]'), function (box) {
        var ta = U.$(box.getAttribute('data-prev'));
        var md = box.querySelector('.md');
        var st = box.querySelector('[data-pv-state]');
        if (!ta || !md) return;
        md.innerHTML = U.md(ta.value);
        if (st) st.textContent = ta.value.trim() ? '实时渲染' : '（还空着）';
      });
    }
    function saveDraft() {
      cancelDraftTimer();
      DRAFT_TIMER = setTimeout(function () {
        if (!document.body.contains(f)) return;   /* 已经切走了：这次不写，别把旧题草稿覆盖成新题的空值 */
        try { localStorage.setItem(draftKey(it), JSON.stringify(collectForm(f))); } catch (e) { /* 配额满/隐私模式：忽略，不能因此打断编辑 */ }
      }, 600);
    }
    /* 脏判定只看正文类字段（标签拼接格式差异会导致误判，不算它） */
    function isDirty() {
      var d = collectForm(f);
      if (String(d.eFront || '').trim() !== String(it.front || '').trim()) return true;
      if (String(d.eNote || '') !== String(it.note || '')) return true;
      if (d.eBack != null && String(d.eBack) !== String(it.back || '')) return true;
      if (d.eExp != null && String(d.eExp) !== String(it.explanation || '')) return true;
      return false;
    }

    CUR_DIRTY = isDirty;   /* document 级 Esc 要用 */
    f.addEventListener('input', function () { sync(); saveDraft(); });
    /* 失焦/勾选这类 change 立即落盘：用户常常改完就点「下一题」，
       等 600ms 防抖的话，那一下改动会随着视图重渲染丢掉 */
    f.addEventListener('change', function () {
      cancelDraftTimer();
      if (!document.body.contains(f)) return;
      try { localStorage.setItem(draftKey(it), JSON.stringify(collectForm(f))); } catch (e) {}
    });   /* 勾选框、遮盖预设 */
    sync();

    /* ③ 有草稿就先问一句 —— **不自动套用**，避免把刚改的东西又被旧草稿盖掉 */
    var d = readDraft(it);
    if (d && d.at) {
      var ago = Math.max(1, Math.round((Date.now() - d.at) / 60000));
      var bar = U.el('div', 'hint');
      bar.id = 'draftBar';
      bar.style.cssText = 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;' +
        'background:var(--bg-warn);border-radius:var(--radius-md);padding:9px 12px;margin:0 0 12px';
      bar.innerHTML = '<b>⚠️ 有未保存的草稿</b><span>' + ago + ' 分钟前的改动</span>';
      var rb = U.el('button', 'btn btn-ghost btn-sm', '恢复草稿');
      rb.onclick = function () { applyDraft(f, d, sync); bar.remove(); U.toast('已恢复草稿，记得点保存'); };
      var db = U.el('button', 'btn btn-ghost btn-sm', '丢弃');
      db.onclick = function () { clearDraft(it); bar.remove(); };
      bar.appendChild(rb); bar.appendChild(db);
      f.parentNode.insertBefore(bar, f);
    }

    /* ④ 快捷键不挂在这里 —— 见文件末尾的 document 级处理（重渲染会丢焦点） */
  }

  /* ============================================================
     三·C、浏览题库（只读）
     ------------------------------------------------------------
     为什么单独做一个只读态：编辑页是「一道题一屏 + 处处可改」，用来翻书很别扭 ——
     想整体过一眼的时候，人一直待在「要不要改」的语境里；而 1731 道题只靠搜索找，
     等于没有「从头扫一遍」的入口。
     这里只做三件事：搜索吸顶、分类 chip、点开看答案。**不写任何数据。**
     ⚠️ 搜索走**本地重绘**而不是 Router.load()：整页重渲染会丢输入焦点，
        每敲一个字光标就断一次，那种搜索框是没法用的（编辑页就是这个毛病，
        但那边一次只改一道题、影响小；这里是主要交互，必须修）。
     ============================================================ */
  function renderBrowse(box) {
    var p = ED.project, all = bankItems();
    var PER = 30;

    var back = U.el('button', 'btn btn-ghost btn-sm', '‹ 返回题库');
    back.onclick = function () {
      ED.mode = 'banks'; ED.bank = null; ED._lastQ = null;
      ED.q = ''; ED.tag = ''; ED.bPage = 0;
      Router.go('projects', 'project=' + ED.project.id); Router.load();
    };
    box.appendChild(back);

    box.appendChild(U.el('h1', 'page-title', '浏览题库 · ' + bankOf(ED.bank).name));
    box.appendChild(U.el('p', 'page-subtitle',
      '只读视图：点一行展开答案。要改内容请回上一层的「编辑题库」。'));

    /* ---------- 吸顶筛选条 ---------- */
    var bar = U.el('div', 'browse-bar');
    var si = U.el('input', 'input');
    si.type = 'search';
    si.id = 'browseQ';
    si.placeholder = '搜索题干 / 答案 / 笔记 / 标签…';
    si.setAttribute('aria-label', '搜索题目');
    si.value = ED.q;
    bar.appendChild(si);

    var chipsBox = U.el('div', 'browse-chips');
    bar.appendChild(chipsBox);
    box.appendChild(bar);

    var countTx = U.el('p', 'hint');
    var listBox = U.el('div', 'browse-list');
    var moreBox = U.el('div', 'browse-more');

    var items = [];
    var visible = 0;

    /* ---------- 一行 ---------- */
    function rowOf(it, i) {
      var d = document.createElement('details');
      d.className = 'brow';
      d.setAttribute('data-id', it.id);

      var sm = document.createElement('summary');
      sm.innerHTML =
        '<span class="brow-ix">' + (i + 1) + '</span>' +
        '<span class="brow-front">' + U.esc(U.plain(it.front, 100)) + '</span>' +
        '<span class="brow-meta">' +
          ((it.tags && it.tags.length) ? U.esc(it.tags[0]) : '') +
          ((it.note && it.note.trim()) ? '　📝' : '') +
        '</span>';
      d.appendChild(sm);

      /* 朗读按钮挂在 summary 上（Speech.button 内部已 stopPropagation，
         不会顺手把这一行展开）。中文题会被 worth() 挡掉，不铺满小喇叭。 */
      if (root.Speech && root.Speech.worth(it.front)) {
        sm.appendChild(root.Speech.button(it.front, { projectName: p.name }));
      }

      var body = U.el('div', 'brow-body');
      var html = '';
      if (it.type === 'memory') {
        html += '<div class="brow-ans">' + U.md(it.back || '（没有答案）') + '</div>';
      } else if (it.type === 'choice') {
        html += '<ol class="brow-opts">';
        (it.options || []).forEach(function (o, k) {
          var ok = (it.answer || []).indexOf(k) >= 0;
          html += '<li class="' + (ok ? 'ok' : '') + '">' + U.md(o) + (ok ? '　✓' : '') + '</li>';
        });
        html += '</ol>';
        if (it.explanation && it.explanation.trim()) {
          html += '<div class="brow-exp">' + U.md(it.explanation) + '</div>';
        }
      } else {
        html += '<div class="brow-ans">' + (it.blanks || []).map(function (b, k) {
          return '第 ' + (k + 1) + ' 空：<b>' + U.esc(((b && b.answers) || []).join(' / ')) + '</b>';
        }).join('　') + '</div>';
      }
      if (it.note && it.note.trim()) {
        html += '<div class="brow-note">' + U.md(it.note) + '</div>';
      }
      body.innerHTML = html;

      var foot = U.el('div', 'brow-foot');
      (it.tags || []).forEach(function (t) { foot.appendChild(U.el('span', 'pill grey', U.esc(t))); });
      var sp = U.el('span'); sp.style.flex = '1'; foot.appendChild(sp);
      foot.appendChild(U.el('span', 'sdr',
        '<b>R</b>' + U.pct(it.r) + '%　<b>S</b>' + it.s + '天　<b>D</b>' + it.d));

      /* 从浏览直接跳去改这一道：带上同一套筛选，所以 filtered() 里能定位到它 */
      var ed = U.el('button', 'btn btn-ghost btn-sm', '编辑这条');
      ed.onclick = function () {
        var list = filtered();
        var at = list.indexOf(it);
        ED.idx = at < 0 ? 0 : at;
        ED.mode = 'editor';
        Router.load();
      };
      foot.appendChild(ed);
      body.appendChild(foot);

      d.appendChild(body);
      return d;
    }

    function append(list, start) {
      list.forEach(function (it, k) { listBox.appendChild(rowOf(it, start + k)); });
    }

    function renderMore() {
      moreBox.innerHTML = '';
      if (!items.length) return;
      if (visible >= items.length) {
        moreBox.appendChild(U.el('p', 'hint-inline', '已经到底了 —— 共 ' + items.length + ' 道'));
        return;
      }
      var more = U.el('button', 'btn btn-ghost btn-sm',
        '加载更多（还有 ' + (items.length - visible) + ' 道）');
      more.onclick = function () {
        var from = visible;
        visible = Math.min(items.length, visible + PER);
        append(items.slice(from, visible), from);
        renderMore();
      };
      moreBox.appendChild(more);
    }

    function paint() {
      items = filtered();
      visible = Math.min(items.length, PER * (ED.bPage + 1));
      listBox.innerHTML = '';
      if (!items.length) listBox.appendChild(U.el('div', 'empty', '没有匹配的题目。'));
      else append(items.slice(0, visible), 0);
      countTx.textContent = '共 ' + items.length + ' 道' +
        (items.length !== all.length ? '（已筛选，原 ' + all.length + ' 道）' : '');
      renderMore();
    }

    /* 分类 chip：横向单行（可横滑），不换行 ——
       32 个分类铺成两行会把列表挤下去，而这里 chip 是**顺手切换**用的，不是主界面。 */
    function renderChips() {
      chipsBox.innerHTML = '';
      var counts = {}, order = [];
      all.forEach(function (it) {
        (it.tags || []).forEach(function (t) {
          if (!counts[t]) { counts[t] = 0; order.push(t); }
          counts[t]++;
        });
      });
      if (order.length < 2) { chipsBox.style.display = 'none'; return; }
      chipsBox.style.display = '';
      var list = [{ tag: '', n: all.length }]
        .concat(order.map(function (t) { return { tag: t, n: counts[t] }; })
          .sort(function (a, b) { return b.n - a.n; }));
      list.forEach(function (t) {
        var ch = U.el('span', 'chip' + (ED.tag === t.tag ? ' on' : ''),
          (t.tag ? U.esc(t.tag) : '全部') + ' ' + t.n);
        ch.onclick = function () {
          ED.tag = t.tag; ED.bPage = 0;
          renderChips(); paint();
        };
        chipsBox.appendChild(ch);
      });
    }

    /* 120ms 防抖：1731 道题的过滤 + 重建 30 行 DOM 在慢机器上会有可感的顿挫 */
    var tmr = null;
    si.oninput = function () {
      ED.q = si.value;
      ED.bPage = 0;
      if (tmr) clearTimeout(tmr);
      tmr = setTimeout(function () {
        tmr = null;
        /* 已经离开这个视图（切到别的页）就别再动那块已经不存在的 DOM */
        if (!si.isConnected) return;
        paint();
      }, 120);
    };

    renderChips();
    box.appendChild(countTx);
    box.appendChild(listBox);
    box.appendChild(moreBox);
    paint();
  }

  function renderEditor(box) {
    var p = ED.project, all = bankItems(), items = filtered();
    if (ED.idx >= items.length) ED.idx = Math.max(0, items.length - 1);
    if (ED.idx < 0) ED.idx = 0;

    var back = U.el('button', 'btn btn-ghost btn-sm', '‹ 返回题库');
    /* 这个 id 给 Esc 用（编辑器里按 Esc = 返回题库，有未保存改动时只提示不导航）。
       ⚠️ 另一个视图（banks）里也有「返回题库」，那边不要再挂同名 id —— 一个 id 只指一处。 */
    back.id = 'backToBanks';
    back.onclick = function () { ED.mode = 'banks'; ED.bank = null; ED._lastQ = null; Router.go('projects', 'project=' + ED.project.id); ED.idx = 0; ED.q = ''; ED.tag = ''; Router.load(); };
    box.appendChild(back);

    /* 批量管理的入口放在编辑页里 —— 它管的就是「这个题库」这一批题 */
    var bulkBtn = U.el('button', 'btn btn-ghost btn-sm', '☑ 批量管理');
    bulkBtn.style.marginLeft = '8px';
    bulkBtn.title = '勾选多道题，一次性加/删标签、复制到其他项目、删除';
    bulkBtn.onclick = function () { ED.mode = 'bulk'; ED.bulkPage = 0; ED.bulkSel = {}; Router.load(); };
    box.appendChild(bulkBtn);

    box.appendChild(U.el('h1', 'page-title', '编辑题库 · ' + bankOf(ED.bank).name));

    renderFilterBar(box, all, function () { ED.idx = 0; Router.load(); });

    box.appendChild(U.el('p', 'hint',
      '共 ' + items.length + ' 道' + (items.length !== all.length ? '（已筛选，原 ' + all.length + ' 道）' : '')));

    if (!items.length) {
      box.appendChild(U.el('div', 'empty', '没有匹配的题目。'));
      return;
    }

    /* 分页器已抽到 renderPager() —— 批量管理页要用同一个，不各写一份（那样迟早漂移） */
    var per = 20;
    renderPager(box, {
      total: items.length, per: per, page: Math.floor(ED.idx / per),
      onGo: function (n) { ED.idx = n * per; Router.load(); }
    });

    var it = items[ED.idx];

    /* 当前题卡 */
    var c = U.el('section', 'card');
    c.appendChild(U.el('p', 'hint-inline', '第 ' + (ED.idx + 1) + ' / ' + items.length + ' 题　·　id: ' + U.esc(it.id)));

    var f = U.el('div');
    f.innerHTML =
      '<div class="field"><label>题干' + (it.type === 'fill' ? '（用 『____』 表示空格）' : '') + '</label>' +
        '<textarea class="textarea auto" id="eFront" rows="3">' + U.esc(it.front) + '</textarea>' +
        prevBox('eFront') + '</div>' +
      fieldsFor(it) +
      '<div class="field"><label>标签（逗号分隔 —— 将来 AI 靠它判断知识点归属）</label>' +
        '<input class="input" id="eTags" value="' + U.attr((it.tags || []).join(', ')) + '"></div>' +
      '<div class="field"><label>笔记（Markdown）</label>' +
        '<textarea class="textarea auto" id="eNote" rows="4">' + U.esc(it.note || '') + '</textarea>' +
        prevBox('eNote') + '</div>';
    c.appendChild(f);

    /* 预览 / 自适应高度 / 草稿 / 快捷键 统一在 wireEditor 里挂 */
    wireEditor(f, it);

    var acts = U.el('div', 'btn-row');
    var save = U.el('button', 'btn btn-primary', '保存修改');
    save.id = 'saveEditedBtn';
    save.onclick = function () { saveEdited(it); };
    acts.appendChild(save);

    /* ⚑ 标记「内容有误」—— 语义上等于「保存修改 + 切换一个标签」。
       ⚠️ 不能只改内存/tags 而不保存：这个页面的 tags 是从 `#eTags` 输入框读的，
          如果按钮只改 `it.tags`，用户接着点「保存修改」会用输入框里的旧值**把标记覆盖掉**。
          所以这里先同步输入框，再走同一个 saveEdited —— 顺带也不会丢用户改到一半的题干。 */
    var flagged = (it.tags || []).indexOf(Store.FLAG_TAG) >= 0;
    var flagBtn = U.el('button', 'btn btn-ghost', flagged ? '⚑ 取消有误标记' : '⚑ 标为有误');
    flagBtn.id = 'flagBtn';
    flagBtn.title = '内容有错/过时？标记后可以用上面的「标签」下拉把它们筛出来';
    flagBtn.onclick = function () {
      var tags = U.$('eTags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
      var k = tags.indexOf(Store.FLAG_TAG);
      if (k >= 0) tags.splice(k, 1); else tags.push(Store.FLAG_TAG);
      U.$('eTags').value = tags.join(', ');
      saveEdited(it);
    };
    acts.appendChild(flagBtn);

    var prevB = U.el('button', 'btn btn-ghost', '‹ 上一题');
    prevB.onclick = function () { if (ED.idx > 0) { ED.idx--; Router.load(); } };
    acts.insertBefore(prevB, save);

    var nextB = U.el('button', 'btn btn-ghost', '下一题 ›');
    nextB.onclick = function () { if (ED.idx < items.length - 1) { ED.idx++; Router.load(); } };
    acts.insertBefore(nextB, save);

    var del = U.el('button', 'btn btn-danger', '删除此题');
    del.onclick = function () {
      if (!confirm('删除这道题？\n\n' + U.plain(it.front, 50) + '\n\n（它的复习记录会保留在事件流里 —— 事件只追加、不删）')) return;
      Store.delItem(it);
      Router.load();
    };
    acts.appendChild(del);
    c.appendChild(acts);

    box.appendChild(c);

    /* 记忆题：遮罩预设的选择（点一下切换选中态） */
    Array.prototype.forEach.call(f.querySelectorAll('.chip[data-mask]'), function (ch) {
      ch.onclick = function () {
        Array.prototype.forEach.call(f.querySelectorAll('.chip[data-mask]'), function (x) { x.classList.remove('on'); });
        ch.classList.add('on');
      };
    });

    /* 填空题：加空 / 删空 */
    var ab = f.querySelector('#eAddBlank');
    if (ab) ab.onclick = function () { it.blanks.push({ answers: [''] }); Router.load(); };
    Array.prototype.forEach.call(f.querySelectorAll('.edelblank'), function (b) {
      b.onclick = function () { it.blanks.splice(Number(this.getAttribute('data-i')), 1); Router.load(); };
    });
  }

  /* 按题型给专属字段 */
  function fieldsFor(it) {
    if (it.type === 'memory') {
      var half = it.maskType === 'half';
      return '<div class="field"><label>答案（知识内容）</label>' +
          '<textarea class="textarea auto" id="eBack" rows="4">' + U.esc(it.back || '') + '</textarea>' +
          prevBox('eBack') + '</div>' +
        '<div class="field"><label>遮盖哪些内容</label><div class="chip-row">' +
          '<span class="chip' + (half ? '' : ' on') + '" data-mask="full">整段盖住（背全部）</span>' +
          '<span class="chip' + (half ? ' on' : '') + '" data-mask="half">只盖后半段（给前半提示）</span>' +
        '</div><div class="hint" style="margin-top:6px">' +
          '现在是两种预设；将来支持「手动指定遮哪几句」（对应数据里的 <code>maskRange</code> 字段，纯新增不用迁移）。</div></div>';
    }
    if (it.type === 'choice') {
      var rows = it.options.map(function (o, i) {
        var on = it.answer.indexOf(i) >= 0;
        return '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">' +
          '<span class="hint-inline" style="width:20px">' + String.fromCharCode(65 + i) + '</span>' +
          '<input class="input eopt" data-i="' + i + '" value="' + U.attr(o) + '">' +
          '<label class="hint-inline" style="flex:none;display:flex;align-items:center;gap:5px">' +
            '<input type="checkbox" class="ecorr" data-c="' + i + '"' + (on ? ' checked' : '') + '> 正确</label>' +
        '</div>';
      }).join('');
      return '<div class="field"><label>选项与正确答案（勾选正确的；多选就勾多个）</label>' + rows + '</div>' +
        '<div class="field"><label>解析（可选）</label><textarea class="textarea auto" id="eExp" rows="2">' + U.esc(it.explanation || '') + '</textarea>' + prevBox('eExp') + '</div>';
    }
    /* fill */
    var brows = it.blanks.map(function (b, i) {
      return '<div style="display:flex;gap:8px;align-items:center;margin-bottom:8px">' +
        '<span class="hint-inline" style="width:20px">' + (i + 1) + '</span>' +
        '<input class="input eblank" data-i="' + i + '" value="' + U.attr(b.answers.join(' / ')) + '">' +
        (it.blanks.length > 1 ? '<button class="btn btn-ghost btn-sm edelblank" data-i="' + i + '">删空</button>' : '') +
      '</div>';
    }).join('');
    return '<div class="field"><label>各空的标准答案（一空多个可接受答案用 / 分隔）</label>' + brows +
        '<button class="btn btn-ghost btn-sm" id="eAddBlank">＋ 加一个空</button></div>' +
      '<div class="field"><label>解析（可选）</label><textarea class="textarea auto" id="eExp" rows="2">' + U.esc(it.explanation || '') + '</textarea>' + prevBox('eExp') + '</div>';
  }

  function saveEdited(it) {
    var f = U.$('eFront');
    var front = f.value.trim();
    if (!front) { U.toast('题干不能为空'); return; }

    if (it.type === 'memory') {
      var back = U.$('eBack').value.trim();
      if (!back) { U.toast('答案不能为空'); return; }
      it.back = back;
      var mc = document.querySelector('.chip.on[data-mask]');
      it.maskType = mc ? mc.getAttribute('data-mask') : 'full';
    }
    if (it.type === 'choice') {
      /* ⚠️ 选项可能被清空 → 先收非空项，再把勾选映射回新下标 */
      var map = [], opts = [];
      Array.prototype.forEach.call(document.querySelectorAll('.eopt'), function (inp, k) {
        var v = inp.value.trim();
        if (v) { map.push(k); opts.push(v); }
      });
      var corr = [];
      Array.prototype.forEach.call(document.querySelectorAll('.ecorr'), function (c) {
        if (c.checked) {
          var ni = map.indexOf(Number(c.getAttribute('data-c')));
          if (ni >= 0) corr.push(ni);
        }
      });
      if (opts.length < 2) { U.toast('至少要有 2 个选项（空的会被丢掉）'); return; }
      if (!corr.length) { U.toast('至少要勾一个正确答案'); return; }
      it.options = opts; it.answer = corr; it.multi = corr.length > 1;
      var ex = U.$('eExp'); if (ex) it.explanation = ex.value.trim();
    }
    if (it.type === 'fill') {
      var blanks = [];
      Array.prototype.forEach.call(document.querySelectorAll('.eblank'), function (inp) {
        var list = inp.value.split('/').map(function (s) { return s.trim(); }).filter(Boolean);
        blanks.push({ answers: list.length ? list : [''] });
      });
      if (!blanks.length) { U.toast('至少要有一个空'); return; }
      it.blanks = blanks;
      var ex2 = U.$('eExp'); if (ex2) it.explanation = ex2.value.trim();
    }

    it.front = front;
    it.tags = U.$('eTags').value.split(/[,，]/).map(function (s) { return s.trim(); }).filter(Boolean);
    it.note = U.$('eNote').value;
    /* 真实页面：落库（失败会回滚内存并提示），所以不再有「原型里只改内存」那句话 */
    /* ⚠️ 先把防抖取消掉：否则「改完立刻 Ctrl+Enter」时，残留的 600ms 定时器会在
       clearDraft 之后又把草稿写回去 —— 下次进来就冒出一条假的「未保存草稿」。 */
    cancelDraftTimer();
    /* 保存成功才清草稿：失败时（网络/401）草稿要留着，用户还能恢复回来 */
    Store.updateItem(it).then(function (ok) {
      if (ok) clearDraft(it);
      Router.load();
    });
  }

  /* Esc = 返回题库；Ctrl/Cmd+Enter = 保存。
     ⚠️ 挂在 **document** 上而不是编辑器表单上：保存后视图重渲染会把焦点丢掉，
        挂在表单上就会出现「刚保存完按 Esc 没反应」。
     三道守卫：必须在编辑模式 / 没有弹窗 / （Esc 还要）没有未保存改动。 */
  document.addEventListener('keydown', function (e) {
    if (ED.mode !== 'editor') return;
    if (document.querySelector('.modal')) return;
    if (!document.getElementById('eFront')) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      var sb = U.$('saveEditedBtn');
      if (sb) { e.preventDefault(); sb.click(); }
      return;
    }
    if (e.key === 'Escape') {
      if (CUR_DIRTY && CUR_DIRTY()) { U.toast('有未保存的改动 —— 先「保存修改」（或点草稿条的丢弃）'); return; }
      var bk = U.$('backToBanks');
      if (bk) { e.preventDefault(); bk.click(); }
    }
  });

  root.VIEWS = root.VIEWS || {};
  root.VIEWS.projects = { title: '学习项目', render: render };
})(window);
