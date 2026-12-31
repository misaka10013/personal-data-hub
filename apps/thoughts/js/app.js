/* ============================================================
   思想集 · 启动与交互
   ------------------------------------------------------------
   交互状态机只有一个变量 drag.mode：
     pan   拖空白平移       note  拖节点移动      link 从手柄拉线
   双击是独立的：节点 -> 原地改标题，空白 -> 新建并进入改标题。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;
  const Cam = TS.Camera;
  const R = TS.Render;
  const Store = TS.Store;

  let cv = null;
  let drag = null;
  let pressInfo = null;
  let lastTap = { id: null, t: 0 };
  let editingId = null;
  let spaceDown = false;
  let pointers = new Map();
  let pinch = null;
  let marquee = null;   /* { x0, y0, x1, y1, base } 屏幕坐标框选 */

  /* ---------- 启动 ---------- */
  /* ---------- 进门（2026-12-04） ----------
     云端是唯一真相：数据没到手之前，什么都不画。 */
  function gateShow(title, msg, acts) {
    const g = document.getElementById('gate');
    if (!g) return;
    g.classList.remove('off');
    const t = document.getElementById('gateTitle');
    const m = document.getElementById('gateMsg');
    const a = document.getElementById('gateActs');
    if (t) t.textContent = title || '思想集';
    if (m) m.textContent = msg || '';
    if (a) {
      a.innerHTML = '';
      (acts || []).forEach(function (act) {
        const btn = document.createElement('button');
        btn.className = 'gate-btn' + (act.ghost ? ' ghost' : '');
        btn.textContent = act.label;
        btn.addEventListener('click', act.on);
        a.appendChild(btn);
      });
    }
  }

  function gateHide() {
    const g = document.getElementById('gate');
    if (g) g.classList.add('off');
  }

  /* 进门：登录 → 拉云端 → 画。失败就停在遮罩上。 */
  async function enter() {
    gateShow('思想集', '正在从云端取数据…', []);
    let r = null;
    try {
      r = await TS.Cloud.sync({ silent: true });
    } catch (e) {
      r = null;
    }
    if (!r) {
      /* sync 失败 —— 分两种：没登录 / 连不上 */
      const logged = TS.Cloud.status && TS.Cloud.status().loggedIn;
      if (!logged) {
        gateShow('思想集', '这是你的思想集，需要博客主密码才能进去。', [{
          label: '输入密码', on: function () { enter(); }
        }]);
      } else {
        gateShow('思想集', '连不上云端。检查一下网络，然后重试。', [{
          label: '重试', on: function () { enter(); }
        }]);
      }
      return false;
    }
    gateHide();
    /* 有 AI 提的更正申请 → 说一声，不然他不知道菜单里多了个东西 */
    TS.Cloud.listAmends().then(function (pending) {
      if (pending && pending.length) {
        TS.Toast.show('AI 提了 ' + pending.length + ' 条更正申请，等你裁决（⋯ → 更正申请）', 5000);
      }
    }).catch(function () { /* 读不到就算了 */ });
    return true;
  }

  function boot() {
    cv = document.getElementById('canvas');

    /* ★ 本地不再存数据（云端是唯一真相），这里只读设置和视图位置。
       数据要从云端来 —— 下面的 enter() 拿到之后再画。 */
    const res = Store.load();
    if (!res.ok) {
      TS.Toast.show(res.error || '读取本地设置失败', 4000);
    }

    readTheme();

    /* 画布先初始化（要拿到 canvas 尺寸），但**先不画**——
       数据到位后由 enter() 触发首次绘制。 */
    R.init(cv);
    TS.Minimap.init(document.getElementById('minimap'));

    TS.Sidebar.init({ onRequestLink: startLinkFromPanel });
    TS.Search.init();
    bindCanvas();
    bindChrome();
    bindKeys();
    bindFloatbar();
    bindMultibar();
    bindFilter();
    bindQuickLink();
    bindRelpick();
    bindInlineEdit();
    bindHelp();

    /* 恢复视图位置（先读，数据到了才知道有没有内容可居中） */
    const v = Store.loadView();
    if (v && isFinite(v.x) && isFinite(v.y) && isFinite(v.k)) {
      Cam.cam.x = v.x; Cam.cam.y = v.y;
      Cam.cam.k = Cam.clamp(v.k, Cam.MIN_K, Cam.MAX_K);
      Cam.cam.panned = true;
    }

    Store.subscribe(onStoreChange);

    /* ★ 改完自动推回云端（防抖 1.5 秒，2026-12-04）
       以前网页端的写只落本地，不回云端 —— 「在网页上审核修改」就没意义：
       审完了云端不知道，别的 AI 读到的还是旧的。
       现在云端是唯一真相，改完就该上去 —— 1.5 秒防抖：
       连续打字只推一次，停下来就上去了。 */
    /* ★ 手动提交（2026-12-05 用户拍板，撤掉自动同步）。
       为什么撤：sync() 内部的 replaceAll() 结尾会 touch('import')，
       订阅收到后（hint 不是 'live'）又起一个 1.5s 定时器再 sync —— 自激循环。
       结果是页面什么都不做也在每 1.5 秒同步一次，状态条永远在跳。
       现在：改动只留本地，状态条常亮「N 处未提交 · 点此提交」，
       什么时候上云端由人决定。 */
    let warnedPending = false;
    Store.subscribe(function (hint) {
      if (hint === 'live') return;
      updateSyncState();
      if (hint === 'import') return;   /* 同步自己替换数据引起的，不算用户改动 */
      if (warnedPending || !TS.Cloud || !TS.Cloud.status) return;
      if (TS.Cloud.status().pending > 0) {
        warnedPending = true;   /* 每次打开页面只提醒一次，之后靠状态条 */
        TS.Toast.show('改动已存在本地，点底部「未提交」按钮上传云端', 4500);
      }
    });

    /* 手动提交的兜底闸：还有没上云端的改动就关页面，浏览器要拦一下。
       没有这道闸，改完直接关标签 = 改动只在内存里，
       下次打开 enter() 从云端拉全量、replaceAll 一盖，就真没了。 */
    window.addEventListener('beforeunload', function (e) {
      if (!TS.Cloud || !TS.Cloud.status) return;
      if (TS.Cloud.status().pending > 0) {
        e.preventDefault();
        e.returnValue = '';
        return '';
      }
    });

    /* 提交入口：面板底部的按钮 + 顶栏那个，点哪个都一样 */
    ['pSyncBtn', 'btnSync'].forEach(function (id) {
      const node = document.getElementById(id);
      if (!node) return;
      node.addEventListener('click', function () {
        if (TS.Cloud) TS.Cloud.sync();
      });
    });
    if (TS.Cloud && TS.Cloud.onState) TS.Cloud.onState(updateSyncState);
    updateSyncState();

    /* 视图位置定期记住，别每次刷新都从头找 */
    let viewTimer = null;
    setInterval(function () {
      Store.saveView({ x: Cam.cam.x, y: Cam.cam.y, k: Cam.cam.k });
    }, 3000);

    /* ★ 进门：登录 → 从云端取数据 → 才画。
       云端是唯一真相 —— 数据没到手之前，画布上什么都不该有。 */
    enter().then(function (ok) {
      if (!ok) return;
      if (!Store.state.data.thoughts.length) {
        /* 第一次用、库里还是空的：给个初始视图，别对着空白画布发呆 */
        R.recenterPositions();
      }
      focusContent();
      refreshChrome();
      R.requestDraw();
      TS.Minimap.requestDraw();
    });


  }

  function readTheme() { R.readTheme(); }

  function onStoreChange(hint) {
    R.requestDraw();
    TS.Minimap.requestDraw();
    refreshChrome();
    /* 筛选中时数据一变，命中的那一撮也会变（比如刚把几条改成「已弃」）。
       拖动过程中（live/move）不重算，等松手再说，否则每帧都在跑一遍全量 */
    if (hasFilter() && hint !== 'live' && hint !== 'move') applyFilter();
    if (hint === 'undo-redo' || hint === 'import' || hint === 'purge') {
      TS.Sidebar.refresh();
    }
    if (hint === 'save-error') {
      TS.Toast.show('本地保存失败：可能空间已满，请先导出备份', 5000);
    }
  }

  /* ---------- 顶栏与计数 ---------- */
  function refreshChrome() {
    const st = Store.stats();
    const c = document.getElementById('counter');
    if (c) {
      /* 「依据 0」不是装饰，是这个应用当前最该被看见的一个数字。
         等它不再是 0，说明这批想法开始有据可查了。 */
      const bits = ['<b>' + st.thoughts + '</b> 条思想',
                    '<b>' + st.relations + '</b> 条关联',
                    '<b class="' + (st.grounds ? '' : 'zero') + '">' + st.grounds + '</b> 条依据'];
      if (st.isolated) bits.push('<b>' + st.isolated + '</b> 条孤立');
      c.innerHTML = bits.join('　·　');
    }
    document.getElementById('btnUndo').disabled = !Store.canUndo();
    document.getElementById('btnRedo').disabled = !Store.canRedo();

    const empty = document.getElementById('emptyState');
    if (empty) empty.style.display = st.thoughts ? 'none' : 'flex';

    const z = document.getElementById('zval');
    if (z) z.textContent = Math.round(Cam.cam.k * 100) + '%';

    updateFloatbar();
    updateMultibar();
  }

  function bindChrome() {
    document.getElementById('btnAdd').addEventListener('click', function () {
      addAtCenter();
    });

    document.getElementById('btnUndo').addEventListener('click', function () {
      if (Store.undo()) { TS.Toast.show('已撤销'); }
    });
    document.getElementById('btnRedo').addEventListener('click', function () {
      if (Store.redo()) { TS.Toast.show('已重做'); }
    });

    document.getElementById('zfit').addEventListener('click', fitAll);
    document.getElementById('zin').addEventListener('click', function () {
      Cam.zoomCenter(1.25); afterZoom();
    });
    document.getElementById('zout').addEventListener('click', function () {
      Cam.zoomCenter(0.8); afterZoom();
    });
    document.getElementById('zval').addEventListener('click', function () {
      Cam.zoomCenter(1 / Cam.cam.k);
      afterZoom();
    });

    document.getElementById('btnMore').addEventListener('click', function (e) {
      const r = e.currentTarget.getBoundingClientRect();
      openMoreMenu(r.left - 40, r.bottom + 6);
    });

    document.getElementById('btnTopics').addEventListener('click', function (e) {
      e.stopPropagation();
      toggleTopics();
    });

    /* 点浮层外面就收起来 */
    document.addEventListener('pointerdown', function (e) {
      const p = document.getElementById('topicPanel');
      if (!p || p.style.display === 'none') return;
      if (p.contains(e.target)) return;
      if (e.target.closest && e.target.closest('#btnTopics')) return;
      hideTopics();
    });

    document.getElementById('emptyAdd').addEventListener('click', function () { addAtCenter(); });
    document.getElementById('emptyDemo').addEventListener('click', loadDemo);
    document.getElementById('emptyImport').addEventListener('click', function () { TS.IO.pickFile(); });
    /* ★ 原来是「载入我的思想」→ 读随站点发布的 data/seed.json。
       那是 12:19 的旧快照 —— 云端是唯一真相之后，它只会有把旧数据混进来的坏处。
       改成从文件导入：用户主动给自己的导出文件，导入后照样推云端。 */
    document.getElementById('emptySeed').addEventListener('click', function () {
      TS.IO.pickFile();
    });
  }

  function afterZoom() {
    R.requestDraw();
    TS.Minimap.requestDraw();
    const z = document.getElementById('zval');
    if (z) z.textContent = Math.round(Cam.cam.k * 100) + '%';
  }

  function fitAll() {
    const b = R.bounds(false);
    if (!b) { Cam.cam.x = Cam.cam.w / 2; Cam.cam.y = Cam.cam.h / 2; Cam.cam.k = 1; }
    else Cam.fit(b, 90);
    afterZoom();
  }

  /* 首次进入用这个，而不是直接 fit：
     窄屏上把五张卡片硬塞进 390px 会把缩放压到 0.34，标题只剩 4px 高，等于不可读。
     所以「装得下就适配，装不下就按可读缩放居中」——想看全貌按 0 或那个适配按钮。 */
  function focusContent() {
    const b = R.bounds(false);
    if (!b) return;
    const pad = 100;
    const bw = (b.maxX - b.minX) + pad;
    const bh = (b.maxY - b.minY) + pad;
    const kFit = Math.min((Cam.cam.w - pad) / bw, (Cam.cam.h - pad) / bh);
    if (kFit >= 0.6) {
      Cam.fit(b, 90);
    } else {
      /* 数据多到一屏装不下时，别甩一屏点阵给人看。
         落到条数最多的那个主题簇，进来就是一组能读的卡片，
         往下 120px 是为了让主题条和下面几行同时露出来 */
      const topics = (TS.Store.state.data.thoughts || []).filter(function (t) {
        return t.kind === 'topic' && !t.revoked;
      });
      let best = null, bestN = -1;
      topics.forEach(function (t) {
        const n = TS.Store.degree(t.id);
        if (n > bestN) { bestN = n; best = t; }
      });
      if (best) {
        Cam.centerOn(best.layout.x, best.layout.y + 130, 0.8);
      } else {
        Cam.centerOn((b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2, 0.85);
      }
    }
    afterZoom();
  }

  /* ---------- 主题跳转 ----------
     315 条铺开是 4300×3700，缩到能看全貌时字只有 3px。
     所以「怎么进到某一组」不能靠眼睛找，得有个目录。 */
  function renderTopics() {
    const box = document.getElementById('topicList');
    const topics = (Store.state.data.thoughts || []).filter(function (t) {
      return t.kind === 'topic' && !t.revoked;
    });
    box.innerHTML = '';
    if (!topics.length) {
      const d = document.createElement('div');
      d.style.cssText = 'padding:16px 14px;font-size:13px;color:var(--ink-3);line-height:1.6';
      d.textContent = '还没有主题节点。新建一条后把它的类型改成「主题」，它就会成为一组思想的分组头。';
      box.appendChild(d);
      return;
    }
    /* 只数「归属」进来的条目，别把主题之间那几条 relates 也算成条数 */
    const rows = topics.map(function (t) {
      let n = 0;
      Store.relsOf(t.id).forEach(function (r) {
        if (r.type === 'abstracts' && r.to === t.id) n++;
      });
      return { t: t, n: n };
    });
    rows.sort(function (a, b) { return b.n - a.n; });
    rows.forEach(function (item) {
      const t = item.t;
      const col = S.COLORS[t.layout.color] || S.COLORS.amber;
      const n = item.n;
      const row = document.createElement('div');
      row.className = 'tp-item';
      const sw = document.createElement('span');
      sw.className = 'sw';
      sw.style.background = col.line;
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = t.title || '未命名';
      const ct = document.createElement('span');
      ct.className = 'ct';
      ct.textContent = n + ' 条';
      row.appendChild(sw); row.appendChild(nm); row.appendChild(ct);
      row.addEventListener('click', function () {
        hideTopics();
        /* 主题现在是薄胶囊，偏移量不用再让出一整张卡片的高度 */
        Cam.centerOn(t.layout.x, t.layout.y + 60, 0.82);
        afterZoom();
        selectNote(t.id);
        R.flash([t.id], 2000);
        R.requestDraw();
      });
      box.appendChild(row);
    });
  }

  function showTopics() {
    renderTopics();
    const p = document.getElementById('topicPanel');
    p.style.display = '';
    document.getElementById('btnTopics').classList.add('on');
  }
  function hideTopics() {
    document.getElementById('topicPanel').style.display = 'none';
    document.getElementById('btnTopics').classList.remove('on');
  }
  function toggleTopics() {
    const p = document.getElementById('topicPanel');
    if (p.style.display === 'none') showTopics();
    else hideTopics();
  }

  function addAtCenter() {
    const c = Cam.center();
    const t = Store.addThought({ title: '' }, c);
    selectNote(t.id);
    if (window.innerWidth > 720) TS.Sidebar.open(t.id, { focus: true });
    else startInlineEdit(t.id);
  }

  function openMoreMenu(x, y) {
    const density = Store.state.data.settings.density;
    const st = Store.stats();
    TS.Menu.show([
      /* 手机上顶栏不放撤销/重做（挤掉搜索框），所以这里必须有，
         否则误删一条就只能去回收站捞 */
      { label: '撤销', hint: 'Ctrl+Z', on: function () {
        if (Store.undo()) { TS.Toast.show('已撤销'); refreshChrome(); }
        else TS.Toast.show('没有可撤销的操作');
      } },
      { label: '重做', hint: 'Ctrl+Shift+Z', on: function () {
        if (Store.redo()) { TS.Toast.show('已重做'); refreshChrome(); }
        else TS.Toast.show('没有可重做的操作');
      } },
      { sep: true },
      { label: '显示密度：' + S.DENSITY[density].label, hint: '切换', on: function () {
        Store.setSetting('density', density === 'full' ? 'title' : 'full');
        TS.Toast.show('节点显示已改为：' + S.DENSITY[Store.state.data.settings.density].label);
        setTimeout(fitAll, 60);
      } },
      { label: '筛选', hint: 'F', on: function () { toggleFilterbar(true); } },
      /* 手机上顶栏的主题按钮被收掉了（位置让给提交），功能挪到这里 */
      { label: '按主题跳转', hint: '跳到某一片', on: function () { showTopics(); } },
      { label: '体检清单', hint: '缺依据 / 悬空 / 冲突', on: openAudit },
      { label: '更正申请', hint: 'AI 提的，改了要你点头', on: function () { openAmends(); } },
      { sep: true },
      { label: '导出概览', hint: '几百 token，先读这个', on: function () { TS.IO.exportOverview('download'); } },
      { label: '导出目录', hint: '每条一行', on: function () { TS.IO.exportCatalog('download'); } },
      { label: '导出大纲', hint: '含摘要与关系', on: function () { TS.IO.exportOutline('download'); } },
      { label: '导出完整 JSON', hint: '备份/迁移', on: function () { TS.IO.exportJSON('download'); } },
      { label: '复制完整 JSON', on: function () { TS.IO.exportJSON('copy'); } },
      { sep: true },
      { label: '导入文件…', on: function () { TS.IO.pickFile(); } },
      { label: '从剪贴板导入', on: function () { TS.IO.importFromClipboard(); } },
      { label: '提交并同步', hint: '本地改动上云，AI 写的进来', on: function () {
        TS.Cloud.sync().then(function (r) {
          if (r && r.added > 0) { setTimeout(fitAll, 120); }
        });
      } },
      { sep: true },
      { label: '回收站（' + st.revoked + '）', on: openTrash },
      { label: '快捷键', kbd: '?', on: showHelp },
      { label: '清空全部数据', danger: true, on: clearAll }
    ], x, y);
  }

  /* 回收站里单条彻底删除：真删，云端也删，不可撤销。
     和画布上的删除（软删、进回收站、可恢复）是两件不同的事。 */
  function purgeOne(t) {
    const name = t.title || '未命名';
    TS.Confirm({
      title: '彻底删除这一条？',
      text: '「' + name + '」会从云端一起删掉，和它相连的关系也会一起断开。' +
            '这一步没有撤销，回收站里也找不回来。',
      okText: '彻底删除',
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      Store.purgeThought(t.id);
      TS.Toast.show('已彻底删除：' + name + '（记得提交）');
      R.requestDraw();
      TS.Minimap.requestDraw();
    });
  }

  function openTrash() {
    const revoked = Store.state.data.thoughts.filter(function (t) { return t.revoked; });
    if (!revoked.length) { TS.Toast.show('回收站是空的'); return; }
    const brief = function (t) {
      const s = t.title || '未命名';
      return s.length > 14 ? s.slice(0, 14) + '…' : s;
    };
    /* 分成三组：先恢复（主操作），再单条彻底删除，最后清空 ——
       别让「恢复」和「彻底删除」交替出现，那太容易点错。 */
    const items = revoked.map(function (t) {
      return {
        label: '恢复：' + brief(t),
        hint: '点恢复',
        on: function () {
          Store.restoreThought(t.id);
          TS.Toast.show('已恢复：' + (t.title || '未命名') + '（记得提交）');
          R.requestDraw();
        }
      };
    });
    items.push({ sep: true });
    revoked.forEach(function (t) {
      items.push({
        label: '彻底删除：' + brief(t),
        danger: true,
        on: function () { purgeOne(t); }
      });
    });
    items.push({ sep: true });
    items.push({
      label: '清空回收站（' + revoked.length + ' 条）',
      danger: true,
      on: function () {
        TS.Confirm({
          title: '彻底删除这 ' + revoked.length + ' 条？',
          text: '它们会被永久移除，和其他内容之间的关联也一起删掉，无法撤销。',
          okText: '彻底删除',
          danger: true
        }).then(function (ok) {
          if (!ok) return;
          revoked.forEach(function (t) { Store.purgeThought(t.id); });
          TS.Toast.show('回收站已清空（记得提交）');
          R.requestDraw();
        });
      }
    });
    const r = document.getElementById('btnMore').getBoundingClientRect();
    TS.Menu.show(items, r.left - 200, r.bottom + 6);
  }

  function clearAll() {
    TS.Confirm({
      title: '清空全部数据？',
      text: '所有思想和关联都会被删除，只留一个空画布。建议先导出 JSON 备份。',
      okText: '我确定清空',
      danger: true
    }).then(function (ok) {
      if (!ok) return;
      Store.replaceAll({ thoughts: [], relations: [] });
      Store.clearHistory();
      Cam.cam.x = Cam.cam.w / 2;
      Cam.cam.y = Cam.cam.h / 2;
      Cam.cam.k = 1;
      R.requestDraw();
      TS.Toast.show('已清空');
    });
  }

  /* ---------- 画布交互 ---------- */
  function bindCanvas() {
    cv.addEventListener('pointerdown', function (e) {
      /* 点画布就把焦点从搜索框/面板输入框里收回来。
         否则用户搜完点一下画布，按 N 新建会打进输入框里，看着像快捷键失灵 */
      const ae = document.activeElement;
      if (ae && ae !== document.body && ae.tagName !== 'CANVAS') ae.blur();
      onDown(e);
    });
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointercancel', onUp);
    cv.addEventListener('dblclick', onDblClick);
    cv.addEventListener('contextmenu', onContextMenu);
    cv.addEventListener('wheel', onWheel, { passive: false });

    /* 鼠标离开时清掉 hover，否则圆点标签会一直挂在那 */
    cv.addEventListener('pointerleave', function () {
      if (!drag) R.setHover(null);
    });
  }

  function localPoint(e) {
    const r = cv.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }

  /* ---------- 同步状态条 ----------
     编辑完到底存没存、传没传，页面上必须有字。空着就是让人猜，
     猜错一次（以为传上去了其实没有）他就不敢再信这个库。 */
  function fmtClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    const p = function (n) { return n < 10 ? '0' + n : '' + n; };
    return p(d.getHours()) + ':' + p(d.getMinutes());
  }

  function updateSyncState() {
    if (!TS.Cloud || !TS.Cloud.status) return;
    const s = TS.Cloud.status();

    /* 顶栏提交按钮：面板关着的时候，这是唯一能看到「还有东西没上云」的地方。
       有改动 → 变黄 + 右上角挂数字；没改动 → 恢复常态（点了就是重新拉取）。 */
    const btn = document.getElementById('btnSync');
    const badge = document.getElementById('syncBadge');
    if (btn) {
      const n = s.pending || 0;
      btn.classList.toggle('pending', n > 0);
      btn.title = n > 0
        ? n + ' 处改动还没提交到云端，点这里提交'
        : '与云端一致，点这里重新拉取';
      if (badge) badge.textContent = n > 0 ? String(n) : '';
    }

    const el = document.getElementById('pSyncState');
    if (el) {
      let txt, cls;
      if (s.syncing) {
        txt = '提交中…'; cls = 'busy';
      } else if (s.pending > 0) {
        if (!s.loggedIn) { txt = '未登录 · ' + s.pending + ' 处'; cls = 'err'; }
        else if (s.result === 'fail') { txt = '提交失败'; cls = 'err'; }
        else { txt = s.pending + ' 处未提交'; cls = 'warn'; }
      } else if (s.result === 'fail') {
        txt = '提交失败'; cls = 'err';
      } else if (s.lastAt) {
        txt = '已提交 ' + fmtClock(s.lastAt); cls = 'ok';
      } else {
        txt = '与云端一致'; cls = 'ok';
      }
      el.textContent = txt;
      el.className = 'sync-state ' + cls;
    }

    /* 底部「提交」按钮：有改动时高亮，没改动时也能点（就是重新拉一次） */
    const mainBtn = document.getElementById('pSyncBtn');
    if (mainBtn) {
      const n = s.pending || 0;
      mainBtn.classList.toggle('dirty', n > 0);
      mainBtn.title = n > 0
        ? '有 ' + n + ' 处改动还没上传，点这里提交'
        : '没有待提交的改动，点这里是重新从云端拉取';
    }
  }

  function onDown(e) {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    /* 双指：进入缩放模式 */
    if (pointers.size === 2) {
      const pts = Array.from(pointers.values());
      pinch = {
        dist: Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y),
        k: Cam.cam.k,
        cx: (pts[0].x + pts[1].x) / 2,
        cy: (pts[0].y + pts[1].y) / 2,
        x: Cam.cam.x,
        y: Cam.cam.y
      };
      if (drag) endDrag();
      return;
    }

    if (e.button === 2) return;  /* 右键交给 contextmenu */

    const p = localPoint(e);
    pressInfo = { x: e.clientX, y: e.clientY, t: Date.now(), moved: false, touch: e.pointerType === 'touch' };

    /* Shift：框选 / 加选。
       为什么不是直接拖空白——空白直拖已经是平移，抢了就没人能平移了。 */
    if (e.shiftKey && e.button === 0) {
      const h = R.hitTest(p.x, p.y);
      if (h) {
        toggleMulti(h.id);
      } else {
        drag = null;
        marquee = { x0: p.x, y0: p.y, x1: p.x, y1: p.y, base: R.view.multi.slice() };
        R.setMarquee(marquee);
        cv.setPointerCapture(e.pointerId);
        e.preventDefault();
      }
      return;
    }

    /* 1. 手柄：从选中节点拉线 */
    const handle = R.hitHandle(p.x, p.y);
    if (handle) {
      drag = { mode: 'link', from: R.view.selected, sx: p.x, sy: p.y };
      R.setLinking({ from: R.view.selected, x: p.x, y: p.y, sx: p.x, sy: p.y });
      cv.classList.add('linking');
      cv.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }

    /* 2. 节点：选中 + 准备拖动 */
    const hit = R.hitTest(p.x, p.y);
    if (hit) {
      TS.Sidebar.flush();
      const now = Date.now();
      const isDbl = lastTap.id === hit.id && (now - lastTap.t) < 320;
      lastTap = { id: hit.id, t: now };

      /* 拖着多选里的某一个 = 整组一起动，相对位置不变。
         单选才重建选中，否则一碰就把框好的 20 条散掉。 */
      if (R.view.multi.length > 1 && R.view.multi.indexOf(hit.id) >= 0) {
        drag = {
          mode: 'multi',
          ids: R.view.multi.slice(),
          startW: Cam.screenToWorld(p.x, p.y),
          items: null
        };
        cv.setPointerCapture(e.pointerId);
        e.preventDefault();
        return;
      }

      selectNote(hit.id);
      TS.Minimap.requestDraw();

      /* 双击由 dblclick 处理，这里只管拖动 */
      drag = {
        mode: 'note',
        id: hit.id,
        offX: hit.layout.x - Cam.screenToWorld(p.x, p.y).x,
        offY: hit.layout.y - Cam.screenToWorld(p.x, p.y).y,
        started: false,
        snapped: false
      };
      cv.setPointerCapture(e.pointerId);
      e.preventDefault();
      return;
    }

    /* 3. 空白：平移 */
    if (!spaceDown) {
      selectNote(null);
      TS.Sidebar.close();
    }
    drag = {
      mode: 'pan',
      x0: Cam.cam.x, y0: Cam.cam.y,
      sx: e.clientX, sy: e.clientY
    };
    cv.classList.add('panning');
    cv.setPointerCapture(e.pointerId);
    e.preventDefault();
  }

  function onMove(e) {
    if (pointers.has(e.pointerId)) {
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }

    /* 双指缩放 */
    if (pinch && pointers.size >= 2) {
      const pts = Array.from(pointers.values());
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (pinch.dist > 0) {
        const k = Cam.clamp(pinch.k * (d / pinch.dist), Cam.MIN_K, Cam.MAX_K);
        const r = cv.getBoundingClientRect();
        R.setInteracting(true);
        Cam.zoomAt(pinch.cx - r.left, pinch.cy - r.top, k);
        R.requestDraw();
        TS.Minimap.requestDraw();
        afterZoom();
      }
      return;
    }

    const p = localPoint(e);

    if (marquee) {
      marquee.x1 = p.x;
      marquee.y1 = p.y;
      R.setMarquee(marquee);
      const inside = R.idsInRect(marquee.x0, marquee.y0, marquee.x1, marquee.y1);
      const all = marquee.base.slice();
      inside.forEach(function (id) { if (all.indexOf(id) < 0) all.push(id); });
      R.setSelection(all, null);
      updateMultibar();
      return;
    }

    if (!drag) {
      /* hover 检测 */
      const hit = R.hitTest(p.x, p.y);
      const handle = R.hitHandle(p.x, p.y);
      R.setHover(hit ? hit.id : null);
      cv.classList.toggle('over-note', !!hit);
      cv.classList.toggle('panready', !hit && !handle);
      return;
    }

    if (pressInfo && !pressInfo.moved) {
      /* 阈值按输入方式分开：鼠标 4px 就够，手指按下去的天然抖动有 5~15px，
         还用 4px 的话「点一下看看」会被判成「挪了位置」。
         触摸端 12px 起步，配合下面 note 分支的 180ms 长按，双保险。 */
      const th = pressInfo.touch ? 12 : 4;
      if (Math.hypot(e.clientX - pressInfo.x, e.clientY - pressInfo.y) > th) {
        pressInfo.moved = true;
      }
    }

    if (drag.mode === 'pan') {
      R.setInteracting(true);
      Cam.cam.x = drag.x0 + (e.clientX - drag.sx);
      Cam.cam.y = drag.y0 + (e.clientY - drag.sy);
      Cam.cam.panned = true;
      R.requestDraw();
      TS.Minimap.requestDraw();
      return;
    }

    if (drag.mode === 'note') {
      /* 触摸端还要求按住 180ms：手指一划而过不该把节点带走。
         不满足就一直等着，等够了再开始 —— 位置按「当前指针 + 按下偏移」算，
         所以补上的这段位移不会让节点跳变，只是延迟跟手。 */
      if (!drag.started && pressInfo && pressInfo.moved &&
          (!pressInfo.touch || Date.now() - pressInfo.t >= 180)) {
        drag.started = true;
        if (!Store.state.data.thoughts.find(function (t) { return t.id === drag.id && false; })) { /* noop */ }
        Store.snapMove();
        drag.snapped = true;
      }
      if (!drag.started) return;
      R.setInteracting(true);
      const w = Cam.screenToWorld(p.x, p.y);
      Store.moveThought(drag.id, w.x + drag.offX, w.y + drag.offY);
      updateFloatbar();
      return;
    }

    if (drag.mode === 'multi') {
      if (!drag.items) {
        if (!(pressInfo && pressInfo.moved)) return;
        drag.items = Store.beginMoveMany(drag.ids);
      }
      const w = Cam.screenToWorld(p.x, p.y);
      R.setInteracting(true);
      Store.moveManyTo(drag.items, w.x - drag.startW.x, w.y - drag.startW.y);
      updateMultibar();
      return;
    }

    if (drag.mode === 'link') {
      drag.sx = p.x; drag.sy = p.y;
      R.setLinking({ from: drag.from, x: p.x, y: p.y, sx: p.x, sy: p.y });
    }
  }

  function onUp(e) {
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinch = null;
    /* 手指全抬起才算手势结束：还有一根在屏幕上就继续降级，
       否则两指缩放时先抬起的那一下会立刻弹回全质量帧 */
    if (pointers.size === 0) R.setInteracting(false);

    if (marquee) {
      marquee = null;
      R.setMarquee(null);
      updateMultibar();
      pressInfo = null;
      return;
    }

    if (!drag) { pressInfo = null; return; }

    const wasMode = drag.mode;
    const d = drag;

    if (wasMode === 'link') {
      const p = localPoint(e);
      const target = R.hitTest(p.x, p.y);
      R.setLinking(null);
      cv.classList.remove('linking');
      if (target && target.id !== d.from) {
        showRelpick(d.from, target.id, e.clientX, e.clientY);
      }
      endDrag();
      return;
    }

    if (wasMode === 'note' && d.started) {
      /* 拖动结束：记住位置 */
      TS.Minimap.requestDraw();
      /* 触摸端给一条退路。手机上撤销藏在 ⋯ 里（要点两下还找不到），
         误触挪了位置基本等于「莫名其妙东西跑了」。 */
      if (pressInfo && pressInfo.touch) {
        TS.Toast.show('已移动', 5200, {
          label: '撤销',
          on: function () {
            if (Store.undo()) { R.requestDraw(); TS.Minimap.requestDraw(); }
          }
        });
      }
    }

    if (wasMode === 'multi') {
      if (d.items) Store.endMoveMany();
      TS.Minimap.requestDraw();
      updateMultibar();
    }

    if (wasMode === 'pan') {
      /* 如果几乎没动，当成点击空白：取消选中 */
      if (pressInfo && !pressInfo.moved) {
        selectNote(null);
      }
    }

    endDrag();
  }

  function endDrag() {
    drag = null;
    pressInfo = null;
    cv.classList.remove('panning');
    cv.classList.remove('linking');
    try { cv.releasePointerCapture(1); } catch (_) { /* ignore */ }
  }

  function onWheel(e) {
    e.preventDefault();
    const p = localPoint(e);
    /* 触控板的横向滚动当平移 */
    if (e.ctrlKey || Math.abs(e.deltaY) > 0) {
      const factor = Math.exp(-e.deltaY * 0.0016);
      /* 滚轮是一串连续事件，每次 setInteracting(true) 都会重置收尾定时器，
         手一停 140ms 后自动补全质量帧 */
      R.setInteracting(true);
      R.setInteracting(false);
      Cam.zoomAt(p.x, p.y, Cam.cam.k * factor);
      R.requestDraw();
      TS.Minimap.requestDraw();
      afterZoom();
    }
  }

  function onDblClick(e) {
    if (pressInfo && pressInfo.moved) return;
    const p = localPoint(e);
    const hit = R.hitTest(p.x, p.y);
    if (hit) {
      startInlineEdit(hit.id);
      return;
    }
    /* 空白双击：新建。先关掉详情面板，否则会变成「画布在编新节点、面板还显示旧节点」 */
    TS.Sidebar.close();
    const w = Cam.screenToWorld(p.x, p.y);
    const t = Store.addThought({ title: '' }, w);
    selectNote(t.id);
    startInlineEdit(t.id);
  }

  function onContextMenu(e) {
    e.preventDefault();
    const p = localPoint(e);
    const hit = R.hitTest(p.x, p.y);
    if (!hit) {
      TS.Menu.show([
        { label: '在这里新建', kbd: 'N', on: function () {
          const w = Cam.screenToWorld(p.x, p.y);
          const t = Store.addThought({ title: '' }, w);
          selectNote(t.id);
          startInlineEdit(t.id);
        } },
        { label: '适应视图', kbd: '0', on: fitAll },
        { sep: true },
        { label: '导出目录', on: function () { TS.IO.exportCatalog('download'); } },
        { label: '导出完整 JSON', on: function () { TS.IO.exportJSON('download'); } }
      ], e.clientX, e.clientY);
      return;
    }

    selectNote(hit.id);
    TS.Menu.show([
      { label: '编辑标题', kbd: 'Enter', on: function () { startInlineEdit(hit.id); } },
      { label: '打开详情', on: function () { TS.Sidebar.open(hit.id, { focus: false }); } },
      { label: '连线到…', on: function () { startLinkFromPanel(hit.id); } },
      { sep: true }
    ].concat(S.STATUS_PICK.map(function (k) {
      return {
        label: (hit.status === k ? '✓ ' : '　') + S.STATUS[k].label + ' · ' + S.STATUS[k].desc,
        on: function () {
          Store.setStatus(hit.id, k);
          updateFloatbar();
          R.requestDraw();
        }
      };
    })).concat([
      { label: '复制标题', on: function () {
        TS.IO.copyText(hit.title || '').then(function () { TS.Toast.show('标题已复制'); });
      } },
      { label: '导出这一条', on: function () { TS.IO.exportOne(hit.id); } },
      { sep: true },
      { label: '删除', danger: true, kbd: 'Del', on: function () { deleteNotes([hit.id]); } }
    ]), e.clientX, e.clientY);
  }

  /* ---------- 原地编辑标题 ---------- */
  function bindInlineEdit() {
    const ta = document.getElementById('inlineEdit');
    let editing = false;

    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        finish();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        cancel();
      }
      e.stopPropagation();
    });

    ta.addEventListener('blur', function () {
      if (editing) finish();
    });

    function place() {
      const t = Store.get(editingId);
      if (!t) return;
      const r = R.nodeRect(t, 'full');
      const a = Cam.worldToScreen(r.x, r.y);
      const k = Cam.cam.k;
      ta.style.left = (a.x - 2) + 'px';
      ta.style.top = (a.y - 2) + 'px';
      ta.style.width = Math.max(120, r.w * k + 4) + 'px';
      ta.style.height = Math.max(30, r.h * k + 4) + 'px';
      ta.style.fontSize = Math.max(12, 13.5 * k) + 'px';
      ta.style.borderRadius = (5 * k) + 'px';
      ta.style.padding = (10 * k) + 'px ' + (11 * k) + 'px';
    }

    function finish() {
      if (!editing) return;
      editing = false;
      const v = ta.value.trim();
      const t = Store.get(editingId);
      ta.classList.remove('on');
      if (t && v !== t.title) {
        Store.snap('改标题');
        Store.updateThoughtLive(editingId, { title: v });
        Store.commitThought(editingId, { title: t.title }, ['title']);
        selectNote(editingId);
      }
      editingId = null;
      R.requestDraw();
      TS.Minimap.requestDraw();
      refreshChrome();
    }

    function cancel() {
      editing = false;
      ta.classList.remove('on');
      const t = Store.get(editingId);
      if (t && !t.title && !t.summary && !t.content) {
        Store.purgeThought(t.id);
        TS.Toast.show('空白节点已丢弃');
      }
      editingId = null;
      R.requestDraw();
    }

    ta.addEventListener('input', function () {
      place();
    });

    window.__startInlineEdit = function (id) {
      const t = Store.get(id);
      if (!t) return;
      editingId = id;
      editing = true;
      ta.value = t.title;
      ta.classList.add('on');
      place();
      setTimeout(function () {
        ta.focus();
        ta.select();
      }, 20);
      R.requestDraw();
    };

    window.__repaintInline = function () { if (editing) place(); };
  }

  function startInlineEdit(id) {
    if (window.__startInlineEdit) window.__startInlineEdit(id);
  }

  /* ---------- 浮动工具条 ---------- */
  let fbBuilt = false;

  function bindFloatbar() {
    const fb = document.getElementById('floatbar');
    fb.addEventListener('pointerdown', function (e) {
      e.stopPropagation();
    });
    fb.addEventListener('click', function (e) {
      const sw = e.target.closest('.sw');
      if (sw) {
        const id = R.view.selected;
        if (!id) return;
        const t = Store.get(id);
        /* 再点一次同一个领域 = 取消归类（不强行留在某个格子里） */
        const next = (t && t.scene === sw.dataset.scene) ? '' : sw.dataset.scene;
        Store.setScene(id, next);
        updateFloatbar();
        R.requestDraw();
        if (next) TS.Toast.show('归到「' + S.SCENE[next].label + '」');
        return;
      }
      const b = e.target.closest('.fb');
      if (!b) return;
      const act = b.dataset.act;
      const id = R.view.selected;
      if (!id) return;

      if (act === 'kind') {
        const t = Store.get(id);
        const items = S.KIND_ORDER.map(function (k) {
          const K = S.KIND[k];
          return {
            label: (t.kind === k ? '✓ ' : '　') + K.label + ' — ' + K.desc,
            on: function () {
              Store.updateThought(id, { kind: k }, { hint: 'kind' });
              updateFloatbar();
              R.requestDraw();
              TS.Toast.show('改成「' + K.label + '」');
            }
          };
        });
        openMenuAt(items, b);
        return;
      }

      if (act === 'link') {
        startLinkFromPanel(id);
      } else if (act === 'detail') {
        TS.Sidebar.open(id, { focus: false });
      } else if (act === 'status') {
        /* 四态循环：已定 → 待解 → 动摇 → 已弃 → 已定 */
        const t = Store.get(id);
        const i = S.STATUS_PICK.indexOf(t.status);
        const next = S.STATUS_PICK[(i + 1) % S.STATUS_PICK.length];
        Store.setStatus(id, next);
        updateFloatbar();
        R.requestDraw();
        TS.Toast.show('已标为「' + S.STATUS[next].label + '」');
      } else if (act === 'delete') {
        deleteNotes([id]);
      }
    });
  }

  function buildFloatbar() {
    if (fbBuilt) return;
    fbBuilt = true;
    const fb = document.getElementById('floatbar');
    /* 八个色块 = 八个领域。点一下改的是「这条属于哪个生活面」，
       不是「换个颜色看看」—— 底色由领域决定，不单独存在。 */
    let html = '<div class="swatches">';
    S.SCENE_ORDER.forEach(function (k) {
      const sc = S.SCENE[k];
      const co = S.COLORS[sc.color];
      html += '<button class="sw" data-scene="' + k + '" style="background:' + co.bg +
              ';border-color:' + co.line + '" title="' + sc.label + ' — ' + sc.desc + '"></button>';
    });
    html += '</div><div class="fsep"></div>';
    html += '<button class="fb" data-act="kind" title="这条是哪一层：材料 / 观点 / 方法 / 边界">' +
            '<span class="kmark">' + S.KIND.view.mark + '</span></button>';
    html += '<button class="fb" data-act="link" title="连线到（也可以从节点边上的圆点直接拖）">' + TS.ICON.link + '</button>';
    html += '<button class="fb" data-act="status" title="切换待审 / 已定 / 存疑 / 已弃">' +
            '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M20 6 9 17l-5-5"/></svg></button>';
    html += '<button class="fb" data-act="detail" title="打开详情">' + TS.ICON.expand + '</button>';
    html += '<button class="fb danger" data-act="delete" title="删除">' + TS.ICON.trash + '</button>';
    fb.innerHTML = html;
  }

  /* 选中收口：画布选中态 + 浮动条 + 小地图都靠它一处同步 */
  function selectNote(id) {
    R.setSelected(id);
    updateFloatbar();
    updateMultibar();
    TS.Minimap.requestDraw();
  }

  function updateFloatbar() {
    const fb = document.getElementById('floatbar');
    if (!fb) return;
    const id = R.view.selected;
    const t = id ? Store.get(id) : null;

    /* 多选时单条浮条让位给顶部批量条，两个同时出现会互相挡 */
    if (R.view.multi.length > 1 || !t || t.revoked || (drag && drag.mode === 'pan')) {
      fb.classList.remove('on');
      return;
    }
    buildFloatbar();

    const lv = R.levelOf(Cam.cam.k);
    const r = R.nodeRect(t, lv);
    const a = Cam.worldToScreen(r.x + r.w / 2, r.y);

    const fbw = fb.offsetWidth || 240;
    let left = a.x;
    left = Math.max(fbw / 2 + 8, Math.min(window.innerWidth - fbw / 2 - 8, left));

    let top = a.y - 10;
    if (top < 64) top = a.y + (r.h * Cam.cam.k) + 46;

    fb.style.left = left + 'px';
    fb.style.top = top + 'px';
    fb.classList.add('on');

    /* 领域高亮 */
    Array.prototype.forEach.call(fb.querySelectorAll('.sw'), function (s) {
      s.classList.toggle('on', s.dataset.scene === t.scene);
    });
    /* 类型按钮显示当前层的符号，一眼知道这条是材料还是观点 */
    const km = fb.querySelector('.kmark');
    if (km) km.textContent = (S.KIND[t.kind] || S.KIND.view).mark;
  }

  /* ============================================================
     多选与批量操作
     ------------------------------------------------------------
     两条路进多选：
       Shift + 拖空白 = 框选；Shift + 点节点 = 加/减选
     选中 ≥2 条时，单条浮条收起，顶部浮出批量条。
     ============================================================ */
  let multibarN = -1;

  function toggleMulti(id) {
    const cur = R.view.multi.slice();
    const i = cur.indexOf(id);
    if (i >= 0) cur.splice(i, 1);
    else cur.push(id);

    const primary = cur.length === 1 ? cur[0] : null;
    R.setSelection(cur, primary);
    if (primary) TS.Sidebar.open(primary, { focus: false });
    else TS.Sidebar.close();
    TS.Minimap.requestDraw();
    updateFloatbar();
    updateMultibar();
  }

  function updateMultibar() {
    const mb = document.getElementById('multibar');
    if (!mb) return;
    const ids = R.view.multi;
    if (ids.length < 2) {
      mb.classList.remove('on');
      multibarN = -1;
      return;
    }
    if (multibarN !== ids.length) {
      multibarN = ids.length;
      buildMultibar(ids.length);
    }
    mb.classList.add('on');
  }

  function buildMultibar(n) {
    const mb = document.getElementById('multibar');
    if (!mb) return;
    let html = '<span class="mcount">已选 <b>' + n + '</b> 条</span>';

    html += '<div class="mset">';
    S.SCENE_ORDER.forEach(function (k) {
      const sc = S.SCENE[k];
      const co = S.COLORS[sc.color];
      html += '<button class="sw" data-scene="' + k + '" style="background:' + co.bg +
              ';border-color:' + co.line + '" title="' + sc.label + '"></button>';
    });
    html += '</div><div class="fsep"></div>';

    html += '<button class="mtxt" data-act="kind">类型</button>';
    html += '<button class="mtxt" data-act="status">状态</button>';
    html += '<button class="mtxt" data-act="arrange">整理成网格</button>';
    html += '<button class="mtxt" data-act="arrangeScene">按领域重排</button>';
    html += '<button class="mtxt" data-act="export">导出</button>';
    html += '<button class="mb danger" data-act="delete" title="删除所选">' + TS.ICON.trash + '</button>';
    html += '<button class="mb" data-act="clear" title="取消选择（Esc）">' + TS.ICON.close + '</button>';
    mb.innerHTML = html;
  }

  function bindMultibar() {
    const mb = document.getElementById('multibar');
    if (!mb) return;
    mb.addEventListener('pointerdown', function (e) { e.stopPropagation(); });

    mb.addEventListener('click', function (e) {
      const ids = R.view.multi.slice();
      if (!ids.length) return;

      const sw = e.target.closest('.sw');
      if (sw) {
        const k = sw.dataset.scene;
        const n = Store.setSceneMany(ids, k);
        R.requestDraw();
        TS.Minimap.requestDraw();
        TS.Toast.show('已把 ' + n + ' 条归到「' + S.SCENE[k].label + '」');
        return;
      }

      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      const r = b.getBoundingClientRect();

      if (act === 'clear') {
        R.setSelection([], null);
        TS.Sidebar.close();
        updateFloatbar();
        updateMultibar();
        R.requestDraw();
        return;
      }

      if (act === 'status') {
        TS.Menu.show(S.STATUS_PICK.map(function (k) {
          return {
            label: S.STATUS[k].label + ' · ' + S.STATUS[k].desc,
            on: function () {
              const n = Store.setStatusMany(ids, k);
              R.requestDraw();
              TS.Toast.show('已把 ' + n + ' 条标为「' + S.STATUS[k].label + '」');
            }
          };
        }).concat([
          { sep: true },
          { label: '取消选择', on: function () {
            R.setSelection([], null); updateFloatbar(); updateMultibar(); R.requestDraw();
          } }
        ]), r.left, r.bottom + 6);
        return;
      }

      if (act === 'kind') {
        TS.Menu.show(S.KIND_ORDER.map(function (k) {
          const K = S.KIND[k];
          return {
            label: K.label + ' — ' + K.desc,
            on: function () {
              let n = 0;
              ids.forEach(function (id) {
                const t = Store.get(id);
                if (t && t.kind !== k) { Store.updateThought(id, { kind: k }, { hint: 'kind' }); n++; }
              });
              R.requestDraw();
              TS.Toast.show('已把 ' + n + ' 条改成「' + K.label + '」');
            }
          };
        }), r.left, r.bottom + 6);
        return;
      }

      if (act === 'arrange') {
        const n = Store.arrangeGrid(ids, 4);
        R.requestDraw();
        TS.Minimap.requestDraw();
        TS.Toast.show('已把 ' + n + ' 条排成 4 列');
        return;
      }

      if (act === 'arrangeScene') {
        const n = Store.arrangeByScene();
        R.requestDraw();
        TS.Minimap.requestDraw();
        fitAll();
        TS.Toast.show('已按领域重排 ' + n + ' 条：纵向分领域，横向分材料/观点/方法/边界');
        return;
      }

      if (act === 'export') {
        const text = ids.map(function (id) { return TS.IO.buildOne(id); }).join('\n\n---\n\n');
        TS.IO.download('思想集-选中' + ids.length + '条-' + new Date().getTime() + '.md', text, 'text/markdown');
        TS.Toast.show('已导出 ' + ids.length + ' 条');
        return;
      }

      if (act === 'delete') {
        deleteNotes(ids);
      }
    });
  }

  /* ============================================================
     删除分三级：越重越难删
       轻的（没关联、正文短）→ 直接进回收站，给 5 秒撤销
       重的（有关联或正文长）→ 先问一句，并说明会牵动多少条关联
       多条               → 一律先问
     彻底删只在回收站里做，且有第二道确认。
     ============================================================ */
  function deleteNotes(ids) {
    const list = (ids || []).filter(function (id) {
      const t = Store.get(id);
      return t && !t.revoked;
    });
    if (!list.length) return;

    const relCount = list.reduce(function (s, id) { return s + Store.weightOf(id).rels; }, 0);

    if (list.length > 1) {
      TS.Confirm({
        title: '删除这 ' + list.length + ' 条？',
        text: '它们会移入回收站并从画布上隐藏' +
              (relCount ? '，与其它思想的 ' + relCount + ' 条关联也一起隐藏' : '') +
              '。回收站里可以恢复。',
        okText: '移入回收站',
        danger: true
      }).then(function (ok) { if (ok) doRevoke(list); });
      return;
    }

    const w = Store.weightOf(list[0]);
    if (w.heavy) {
      const t = Store.get(list[0]);
      const bits = [];
      if (w.rels) bits.push('连着 ' + w.rels + ' 条关联');
      if (w.chars > S.DELETE_GUARD.chars) bits.push('正文 ' + w.chars + ' 字');
      TS.Confirm({
        title: '删除「' + (t.title || '未命名') + '」？',
        text: bits.join('，') + '。会移入回收站，可以恢复。',
        okText: '移入回收站',
        danger: true
      }).then(function (ok) { if (ok) doRevoke(list); });
      return;
    }

    doRevoke(list);
  }

  function doRevoke(ids) {
    const done = Store.revokeMany(ids);
    if (!done.length) return;
    const cur = TS.Sidebar.getCurrentId();
    if (cur && done.indexOf(cur) >= 0) TS.Sidebar.close();

    R.setSelection([], null);
    updateFloatbar();
    updateMultibar();
    refreshChrome();

    TS.Toast.show(
      done.length === 1 ? '已移入回收站' : '已移入回收站 ' + done.length + ' 条',
      5200,
      {
        label: '撤销',
        on: function () {
          const n = Store.restoreMany(done);
          refreshChrome();
          R.requestDraw();
          TS.Minimap.requestDraw();
          TS.Toast.show('已恢复 ' + n + ' 条');
        }
      }
    );
  }

  /* ============================================================
     筛选层
     ------------------------------------------------------------
     310 条铺开之后，眼睛找一条等于大海捞针。筛选解决三件事：
       1. 把要看的那一撮捞出来 —— 其余压暗但不隐藏，位置关系还读得出来
       2. 「选中这 N 条」是批量操作真正的入口：先筛后批量，比框选靠谱
       3. 体检清单落地也走这里：点一条体检项 = 套一个筛选
     筛选状态只活在内存里，不进数据、不落盘 —— 它是「你看它的方式」。
     ============================================================ */
  const F = { status: null, kind: null, scene: null, audit: null };
  let filterIds = null;

  function hasFilter() {
    return !!(F.status || F.kind || F.scene || F.audit);
  }

  function computeFilterIds() {
    if (!hasFilter()) return null;
    const out = [];
    Store.alive().forEach(function (t) {
      if (F.status && t.status !== F.status) return;
      if (F.kind && t.kind !== F.kind) return;
      /* '__none' 是「还没归类」，跟「筛某个领域」不是一回事，单独走一支 */
      if (F.scene === '__none') { if (t.scene) return; }
      else if (F.scene && t.scene !== F.scene) return;
      if (F.audit && F.audit.ids.indexOf(t.id) < 0) return;
      out.push(t.id);
    });
    return out;
  }

  function applyFilter() {
    filterIds = computeFilterIds();
    R.setFilter(filterIds);
    paintFilterCount();
  }

  function paintFilterCount() {
    const total = Store.alive().length;
    const n = filterIds ? filterIds.length : total;

    const el = document.getElementById('filterCount');
    if (el) el.textContent = filterIds ? '亮 ' + n + ' / ' + total : '共 ' + total + ' 条';

    const pick = document.getElementById('filterPick');
    if (pick) {
      pick.textContent = '选中这 ' + n + ' 条';
      /* 没筛的时候也能全选 —— 标签写的就是这个意思，别让按钮和文字打架 */
      pick.disabled = !n;
    }

    const btn = document.getElementById('btnFilter');
    if (btn) btn.classList.toggle('on', hasFilter());

    /* 没筛的时候「清除」是废按钮，占着位置还不如把宽度让给 chip */
    const clr = document.getElementById('filterClear');
    if (clr) clr.style.display = hasFilter() ? '' : 'none';
  }

  function renderFilterbar() {
    const row = document.getElementById('filterRow');
    if (!row) return;
    row.innerHTML = '';

    addChip('状态', F.status ? S.STATUS[F.status].label : '', function (b) {
      const items = [{ label: '全部状态', on: function () { setFilterKey('status', null); } }];
      S.STATUS_ORDER.forEach(function (k) {
        items.push({
          label: S.STATUS[k].label + ' · ' + S.STATUS[k].desc,
          on: function () { setFilterKey('status', k); }
        });
      });
      openMenuAt(items, b);
    }, function () { setFilterKey('status', null); });

    addChip('类型', F.kind ? S.KIND[F.kind].label : '', function (b) {
      const items = [{ label: '全部类型', on: function () { setFilterKey('kind', null); } }];
      S.KIND_ORDER.forEach(function (k) {
        items.push({
          label: S.KIND[k].label + ' · ' + S.KIND[k].desc,
          on: function () { setFilterKey('kind', k); }
        });
      });
      openMenuAt(items, b);
    }, function () { setFilterKey('kind', null); });

    addChip('领域', F.scene ? S.SCENE[F.scene].label : '', function (b) {
      const items = [{ label: '全部领域', on: function () { setFilterKey('scene', null); } }];
      const cnt = {};
      Store.alive().forEach(function (t) { if (t.scene) cnt[t.scene] = (cnt[t.scene] || 0) + 1; });
      S.SCENE_ORDER.forEach(function (k) {
        items.push({
          label: S.SCENE[k].label + ' · ' + (cnt[k] || 0) + ' 条',
          on: function () { setFilterKey('scene', k); }
        });
      });
      const loose = Store.alive().filter(function (t) { return !t.scene && t.kind !== 'topic'; }).length;
      if (loose) items.push({ label: '（未归类） · ' + loose + ' 条', on: function () { setFilterKey('scene', '__none'); } });
      openMenuAt(items, b);
    }, function () { setFilterKey('scene', null); });

    if (F.audit) {
      const chip = document.createElement('button');
      chip.className = 'fchip audit on';
      const l = document.createElement('span');
      l.className = 'fl';
      l.textContent = '体检';
      const v = document.createElement('b');
      v.textContent = F.audit.label;
      const x = document.createElement('i');
      x.textContent = '×';
      chip.appendChild(l);
      chip.appendChild(v);
      chip.appendChild(x);
      chip.addEventListener('click', function () { setFilterKey('audit', null); });
      row.appendChild(chip);
    }

    const hint = document.createElement('span');
    hint.className = 'fhint';
    hint.textContent = hasFilter() ? '其余压低显示，不是删掉了' : '筛出来之后可以「选中这 N 条」批量处理';
    row.appendChild(hint);

    function addChip(label, valueLabel, onOpen, onClear) {
      const b = document.createElement('button');
      b.className = 'fchip' + (valueLabel ? ' on' : '');

      const l = document.createElement('span');
      l.className = 'fl';
      l.textContent = label;
      b.appendChild(l);

      if (valueLabel) {
        const v = document.createElement('b');
        v.textContent = valueLabel;
        b.appendChild(v);
        const x = document.createElement('i');
        x.textContent = '×';
        b.appendChild(x);
      } else {
        const p = document.createElement('span');
        p.className = 'fp';
        p.textContent = '全部';
        b.appendChild(p);
      }

      b.addEventListener('click', function (e) {
        if (valueLabel && e.target.tagName === 'I') { onClear(); return; }
        onOpen(b);
      });
      row.appendChild(b);
    }
  }

  function openMenuAt(items, anchor) {
    const r = anchor.getBoundingClientRect();
    TS.Menu.show(items, r.left, r.bottom + 6);
  }

  function topicRows() {
    const topics = Store.state.data.thoughts.filter(function (t) {
      return t.kind === 'topic' && !t.revoked;
    });
    const rows = topics.map(function (t) {
      let n = 0;
      Store.relsOf(t.id).forEach(function (r) {
        if (r.type === 'abstracts' && r.to === t.id) n++;
      });
      return { t: t, n: n };
    });
    rows.sort(function (a, b) { return b.n - a.n; });
    return rows;
  }

  /* ★ 把视野移到指定的一组条目上。
     为什么要它：画布上 300+ 条散布在很大范围里，而「筛选出来的 5 条」
     很可能全在你视野之外 —— 那就等于「筛了等于没筛」。
     实测（2026-12-04）：AI 写入的 5 条待审坐标 y=-1295 ~ 2153，
     而当时视野在 y=-100~500。他点了同步、提示「5 条待审」，
     再用筛选找待审 —— 一条都看不见，以为同步没成功。 */
  function fitToIds(ids) {
    if (!ids || !ids.length) return;
    const b = R.bounds(false, ids);
    if (!b) return;
    Cam.fit(b, 90);
    afterZoom();
  }

  /* 筛选后只在「匹配项完全不在视野里」时才移动视野 ——
     已经在视野内就不动，免得每改一个筛选条件画面就跳一次。 */
  function ensureFilterVisible() {
    if (!hasFilter()) return;
    const ids = computeFilterIds();
    if (!ids || !ids.length) return;
    const b = R.bounds(false, ids);
    if (!b) return;
    const v = Cam.viewRect();
    const inside = b.minX >= v.minX && b.minY >= v.minY &&
      b.maxX <= v.maxX && b.maxY <= v.maxY;
    if (inside) return;
    fitToIds(ids);
  }

  function setFilterKey(k, v) {
    F[k] = v || null;
    /* 手动换条件时把体检那一条摘掉，否则两个筛选叠加，
       你会以为「筛出来只剩 3 条」是数据出了问题 */
    if (k !== 'audit') F.audit = null;
    renderFilterbar();
    applyFilter();
    ensureFilterVisible();
    R.requestDraw();
    TS.Minimap.requestDraw();
  }

  function clearFilter() {
    F.status = F.kind = F.scene = F.audit = null;
    filterIds = null;
    R.setFilter(null);
    renderFilterbar();
    paintFilterCount();
    R.requestDraw();
    TS.Minimap.requestDraw();
  }

  function toggleFilterbar(force) {
    const bar = document.getElementById('filterbar');
    if (!bar) return;
    const open = force === undefined ? bar.style.display === 'none' : !!force;
    bar.style.display = open ? '' : 'none';
    if (open) { renderFilterbar(); applyFilter(); }
    /* 画布容器高度变了，而 resize 只监听 window —— 得手动重算，
       否则 canvas 会留一条空白或者被拉伸 */
    R.resize();
    TS.Minimap.resize();
    R.requestDraw();
  }

  function selectFiltered() {
    const ids = filterIds ? filterIds.slice()
      : Store.alive().map(function (t) { return t.id; });
    if (!ids.length) return;
    R.setSelection(ids, null);
    updateFloatbar();
    updateMultibar();
    R.requestDraw();
    TS.Toast.show('已选中 ' + ids.length + ' 条，可以批量改状态 / 归主题 / 导出');
  }

  /* 把一批 id 框进视野。太多时不硬框 —— 框进去只会得到一屏圆点 */
  function frameIds(ids) {
    if (!ids || !ids.length) return;
    if (ids.length > 60) {
      TS.Toast.show('共 ' + ids.length + ' 条，已选中；按 0 看全貌', 3000);
      return;
    }
    if (ids.length === 1) {
      const t = Store.get(ids[0]);
      if (t) { Cam.centerOn(t.layout.x, t.layout.y, Math.max(Cam.cam.k, 0.85)); afterZoom(); }
      return;
    }
    const lv = R.levelOf(0.6);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    ids.forEach(function (id) {
      const t = Store.get(id);
      if (!t) return;
      const r = R.nodeRect(t, lv);
      minX = Math.min(minX, r.x); minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w); maxY = Math.max(maxY, r.y + r.h);
    });
    if (minX === Infinity) return;
    Cam.fit({ minX: minX, minY: minY, maxX: maxX, maxY: maxY }, 130);
    afterZoom();
  }

  /* ============================================================
     体检清单
     ------------------------------------------------------------
     六项检查全部是只读派生查询（Store.audit）。点一条 = 筛出来 + 选中，
     接着就能批量改状态或补依据。体检不负责「修」，只负责让你看见。
     ============================================================ */
  /* ---------- 更正申请（2026-12-04 加） ----------
     AI 发现关系挂错了不能自己改（权限收窄了），只能提一条申请：
     「这条要改成什么样、为什么」。这里拉下来，人点「采纳」= 云端真的改。
     ★ 点「采纳」是网页端第一次把动作写回云端 —— 回写通道的骨架就是它。 */
  const REL_LABEL = {
    derives: '衍生', supports: '支撑', contradicts: '反驳',
    abstracts: '归属', requires: '前提', relates: '相关'
  };

  function amendWhatText(a) {
    const p = a.proposal || {};
    if (a.kind === 'thought') {
      return '把「' + (a.target_title || a.target || '') + '」的正文<b>重写</b>';
    }
    const from = a.from_title || a.from || '';
    const to = a.to_title || a.to || '';
    const oldT = REL_LABEL[a.type] || a.type || '';
    if (a.action === 'delete') {
      return '把「' + from + '」→「' + to + '」的 <b>' + oldT + '</b> 关系<b>删掉</b>';
    }
    if (a.action === 'retype') {
      return '把「' + from + '」→「' + to + '」的关系从 <b>' + oldT + '</b> 改成 <b>' +
        (REL_LABEL[p.type] || p.type || '?') + '</b>';
    }
    if (a.action === 'reverse') {
      return '把「' + from + '」→「' + to + '」的关系<b>反向</b>';
    }
    return '改这条关系';
  }

  function amendRow(a) {
    const row = document.createElement('div');
    row.className = 'amend-row';

    const head = document.createElement('div');
    head.className = 'amend-head';
    const kind = document.createElement('span');
    kind.className = 'amend-kind';
    kind.textContent = a.kind === 'thought' ? '条目' : '关系';
    const what = document.createElement('span');
    what.className = 'amend-what';
    what.innerHTML = amendWhatText(a);
    head.appendChild(kind);
    head.appendChild(what);

    const why = document.createElement('div');
    why.className = 'amend-why';
    why.textContent = '理由：' + (a.reason || '（没写）');

    const acts = document.createElement('div');
    acts.className = 'amend-acts';
    const ok = document.createElement('button');
    ok.className = 'amend-btn primary';
    ok.textContent = '采纳';
    const no = document.createElement('button');
    no.className = 'amend-btn';
    no.textContent = '忽略';

    function finish(btn) {
      btn.disabled = true;
      TS.Cloud.decideAmend(a.id, ok === btn ? 'apply' : 'reject').then(function (r) {
        if (!r) { btn.disabled = false; return; }
        /* 裁决完重新同步：云端可能变了（改了关系、删了条目） */
        return TS.Cloud.sync({ silent: true }).then(function () { openAmends(); });
      });
    }
    ok.addEventListener('click', function () { finish(ok); });
    no.addEventListener('click', function () { finish(no); });

    acts.appendChild(ok);
    acts.appendChild(no);
    row.appendChild(head);
    row.appendChild(why);
    row.appendChild(acts);
    return row;
  }

  async function openAmends() {
    const sheet = document.getElementById('amendSheet');
    if (!sheet) return;
    const list = document.getElementById('amendList');
    const sub = document.getElementById('amendSub');
    sheet.classList.add('on');
    list.innerHTML = '<div class="amend-empty">正在读…</div>';
    sub.textContent = '';
    const pending = await TS.Cloud.listAmends();
    if (!pending) {
      list.innerHTML = '<div class="amend-empty">读不到（可能还没登录，或连不上服务器）</div>';
      return;
    }
    sub.textContent = pending.length ? pending.length + ' 条待裁决' : '没有待裁决的申请';
    list.innerHTML = '';
    if (!pending.length) {
      list.innerHTML = '<div class="amend-empty">没有待裁决的申请。<br>' +
        'AI 发现关系挂错了会提申请，在这里处置 —— 采纳才生效。</div>';
      return;
    }
    pending.forEach(function (a) { list.appendChild(amendRow(a)); });
  }

  function openAudit() {
    const checks = Store.audit();
    const bad = checks.filter(function (c) { return c.count > 0; });
    const list = document.getElementById('auditList');
    const sub = document.getElementById('auditSub');

    sub.textContent = bad.length
      ? bad.length + ' 项有东西，合计 ' + checks.reduce(function (s, c) { return s + c.count; }, 0) + ' 条（有重叠）'
      : '全部通过';

    list.innerHTML = '';
    checks.forEach(function (c) {
      const row = document.createElement('button');
      row.className = 'arow lv-' + c.level + (c.count ? '' : ' ok');
      row.disabled = !c.count;

      const dot = document.createElement('span');
      dot.className = 'adot';
      const main = document.createElement('span');
      main.className = 'amain';

      const t1 = document.createElement('b');
      t1.textContent = c.label;
      const t2 = document.createElement('i');
      t2.textContent = c.count ? c.desc : '没有问题';
      main.appendChild(t1);
      main.appendChild(t2);

      const n = document.createElement('span');
      n.className = 'acount';
      n.textContent = c.count ? String(c.count) : '✓';

      const go = document.createElement('span');
      go.className = 'ago';
      go.textContent = c.count ? '查看' : '';

      row.appendChild(dot);
      row.appendChild(main);
      row.appendChild(n);
      row.appendChild(go);

      row.addEventListener('click', function () {
        if (!c.count) return;
        document.getElementById('auditSheet').classList.remove('on');
        F.audit = { key: c.key, label: c.label, ids: c.ids.slice() };
        toggleFilterbar(true);
        renderFilterbar();
        applyFilter();
        if (filterIds) {
          R.setSelection(filterIds.slice(), null);
          updateFloatbar();
          updateMultibar();
          R.flash(filterIds.slice(), 2000);
          frameIds(filterIds);
        }
        R.requestDraw();
      });

      list.appendChild(row);
    });

    document.getElementById('auditSheet').classList.add('on');
  }

  function bindFilter() {
    const btn = document.getElementById('btnFilter');
    if (btn) btn.addEventListener('click', function () { toggleFilterbar(); });

    const pick = document.getElementById('filterPick');
    if (pick) pick.addEventListener('click', selectFiltered);

    const clear = document.getElementById('filterClear');
    if (clear) clear.addEventListener('click', function () {
      clearFilter();
      TS.Toast.show('筛选已清除');
    });

    const audit = document.getElementById('filterAudit');
    if (audit) audit.addEventListener('click', openAudit);

    ['auditSheet', 'amendSheet'].forEach(function (id) {
      const sheet = document.getElementById(id);
      if (!sheet) return;
      sheet.addEventListener('click', function (e) {
        if (e.target === sheet || e.target.closest('[data-close]')) sheet.classList.remove('on');
      });
    });
  }

  /* ============================================================
     连线（低摩擦版）
     ------------------------------------------------------------
     原来的路只有一条：选中 → 拖节点边上的圆点 → 松手选关系类型。
     310 条只拉出 23 条「相关」，说明这条路没人愿意走 —— 目标在屏幕外时
     你根本拖不过去。补一条：**搜标题直接连**。
     面板里的「依据 +」也走这条路，所以补依据是两次点击。
     ============================================================ */
  const QL = { fromId: null, type: 'supports', dir: 'in', cursor: 0, results: [] };

  const QDIR_TEXT = {
    supports: ['对方 支撑 这条', '这条 支撑 对方'],
    requires: ['对方 是前提', '这条 是前提'],
    derives: ['对方 推出 这条', '这条 推出 对方'],
    abstracts: ['这条 归属 对方', '对方 归属 这条'],
    contradicts: ['两条冲突 · 无方向', '两条冲突 · 无方向'],
    relates: ['只是相关 · 无方向', '只是相关 · 无方向']
  };

  function openQuickLink(fromId, type, dir) {
    const t = Store.get(fromId);
    if (!t) return;
    QL.fromId = fromId;
    QL.type = (type && S.REL[type]) ? type : 'supports';
    QL.dir = dir || ((QL.type === 'supports' || QL.type === 'requires') ? 'in' : 'out');
    QL.cursor = 0;

    const nm = t.title || '未命名';
    document.getElementById('qTitle').textContent =
      '连到「' + (nm.length > 18 ? nm.slice(0, 18) + '…' : nm) + '」';
    const input = document.getElementById('qInput');
    input.value = '';

    buildQTypes();
    buildQDir();
    runQuickLink('');

    document.getElementById('qlink').classList.add('on');
    setTimeout(function () { input.focus(); }, 30);
  }

  function closeQuickLink() {
    document.getElementById('qlink').classList.remove('on');
    QL.fromId = null;
  }

  function buildQTypes() {
    const box = document.getElementById('qTypes');
    box.innerHTML = '';
    S.REL_ORDER.forEach(function (key) {
      const d = S.REL[key];
      const b = document.createElement('button');
      b.className = 'qtype' + (QL.type === key ? ' on' : '');
      b.dataset.type = key;
      b.style.color = QL.type === key ? '' : d.color;
      b.textContent = d.label;
      b.title = d.desc;
      b.addEventListener('click', function () {
        QL.type = key;
        QL.dir = (key === 'supports' || key === 'requires') ? 'in' : 'out';
        buildQTypes();
        buildQDir();
        runQuickLink(document.getElementById('qInput').value);
      });
      box.appendChild(b);
    });
  }

  function buildQDir() {
    const b = document.getElementById('qDir');
    const pair = QDIR_TEXT[QL.type] || QDIR_TEXT.relates;
    const undirected = (QL.type === 'contradicts' || QL.type === 'relates');
    b.textContent = pair[QL.dir === 'in' ? 0 : 1] + (undirected ? '' : ' ⇄');
    b.disabled = undirected;
    b.title = undirected ? '这种关系没有方向' : '点一下换方向';
  }

  function runQuickLink(q) {
    const box = document.getElementById('qList');
    const query = String(q || '').trim().toLowerCase();
    const self = QL.fromId;

    const scored = [];
    Store.alive().forEach(function (t) {
      if (t.id === self) return;
      /* 主题只在「归属」里当目标。拿一个标签当「支撑某条结论的依据」没有意义，
         放在结果里还会把真正的条目挤下去 */
      if (t.kind === 'topic' && QL.type !== 'abstracts') return;
      if (Store.relationExists(self, t.id, QL.type)) return;  /* 已经连过就不再出现 */
      const title = (t.title || '').toLowerCase();
      const summary = (t.summary || '').toLowerCase();
      let score = 0;
      if (query) {
        if (title.indexOf(query) >= 0) score += 10;
        else if (summary.indexOf(query) >= 0) score += 4;
        else return;
        if (title.indexOf(query) === 0) score += 8;
      }
      score -= (t.title || '').length * 0.05;
      scored.push({ t: t, score: score });
    });

    scored.sort(function (a, b) { return b.score - a.score; });
    /* 只留节点本身，不要带分数的包装对象 —— 否则回车那条路拿到的
       是没有 id 的壳子，addRelation 会静默失败，看着像「连不上」 */
    QL.results = scored.slice(0, 12).map(function (s) { return s.t; });
    QL.cursor = 0;

    box.innerHTML = '';
    if (!QL.results.length) {
      const e = document.createElement('div');
      e.className = 'qnone';
      e.textContent = query ? '没找到，或者已经连过了' : '没有可连的了';
      box.appendChild(e);
      return;
    }

    QL.results.forEach(function (t, i) {
      const row = document.createElement('button');
      row.className = 'qrow' + (i === QL.cursor ? ' sel' : '');
      row.dataset.i = String(i);

      const st = S.STATUS[t.status] || S.STATUS.settled;
      const dot = document.createElement('span');
      dot.className = 'qdot';
      dot.style.background = st.color;

      const txt = document.createElement('span');
      txt.className = 'qname';
      txt.textContent = t.title || '未命名';

      const sub = document.createElement('span');
      sub.className = 'qsub';
      sub.textContent = t.summary ? t.summary.slice(0, 28) : '';

      row.appendChild(dot);
      row.appendChild(txt);
      row.appendChild(sub);
      row.addEventListener('click', function () { commitQuickLink(t); });
      box.appendChild(row);
    });
  }

  function paintQCursor() {
    Array.prototype.forEach.call(document.querySelectorAll('#qList .qrow'), function (b, i) {
      b.classList.toggle('sel', i === QL.cursor);
    });
  }

  function commitQuickLink(target) {
    if (!target) return;
    const fromId = QL.dir === 'in' ? target.id : QL.fromId;
    const toId = QL.dir === 'in' ? QL.fromId : target.id;
    const type = QL.type;

    const r = Store.addRelation(fromId, toId, type);
    if (!r) { TS.Toast.show('这条关系已经有了'); return; }

    const a = Store.get(fromId);
    const b = Store.get(toId);
    closeQuickLink();
    TS.Sidebar.renderRelations();
    R.flash([fromId, toId], 2000);
    R.requestDraw();

    TS.Toast.show(
      '已连上：' + (a ? a.title : '') + ' ' + S.REL[type].label + ' ' + (b ? b.title : ''),
      4200,
      { label: '撤销', on: function () { if (Store.undo()) { TS.Sidebar.renderRelations(); R.requestDraw(); } } }
    );
  }

  function bindQuickLink() {
    const box = document.getElementById('qlink');
    const input = document.getElementById('qInput');

    input.addEventListener('input', function () { runQuickLink(input.value); });

    input.addEventListener('keydown', function (e) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        QL.cursor = Math.min(QL.cursor + 1, QL.results.length - 1);
        paintQCursor();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        QL.cursor = Math.max(QL.cursor - 1, 0);
        paintQCursor();
      } else if (e.key === 'Enter') {
        e.preventDefault();
        commitQuickLink(QL.results[QL.cursor]);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        closeQuickLink();
      }
    });

    document.getElementById('qClose').addEventListener('click', closeQuickLink);

    document.getElementById('qDir').addEventListener('click', function () {
      if (this.disabled) return;
      QL.dir = QL.dir === 'in' ? 'out' : 'in';
      buildQDir();
    });

    document.getElementById('qCanvas').addEventListener('click', function () {
      const from = QL.fromId;
      closeQuickLink();
      if (from) startLinkFromPanel(from);
    });

    document.addEventListener('pointerdown', function (e) {
      if (!box.classList.contains('on')) return;
      if (box.contains(e.target)) return;
      /* 从面板里点「+」打开时，那一下不该立刻把它关掉 */
      if (e.target.closest && e.target.closest('.reladd')) return;
      closeQuickLink();
    }, true);
  }

  /* ---------- 关系选择器 ---------- */
  let pendingLink = null;

  function bindRelpick() {
    const rp = document.getElementById('relpick');

    rp.addEventListener('click', function (e) {
      const b = e.target.closest('.rpo');
      if (!b) return;
      if (b.dataset.type === '__cancel') { hideRelpick(); return; }
      if (!pendingLink) { hideRelpick(); return; }
      const type = b.dataset.type;
      const r = Store.addRelation(pendingLink.from, pendingLink.to, type);
      if (r) {
        TS.Toast.show('已建立：' + S.REL[type].label);
        TS.Sidebar.renderRelations();
        selectNote(pendingLink.from);
        R.flash([pendingLink.from, pendingLink.to], 1600);
      } else {
        TS.Toast.show('这个关系已经有了');
      }
      hideRelpick();
    });

    document.addEventListener('pointerdown', function (e) {
      if (!rp.classList.contains('on')) return;
      if (!rp.contains(e.target)) hideRelpick();
    }, true);
  }

  function showRelpick(from, to, cx, cy) {
    const rp = document.getElementById('relpick');
    pendingLink = { from: from, to: to };

    const a = Store.get(from);
    const b = Store.get(to);
    let html = '<div class="rph">' + (a.title || '未命名') + ' → ' + (b.title || '未命名') + '</div>';

    S.REL_ORDER.forEach(function (key) {
      const d = S.REL[key];
      const dashStyle = d.dash.length
        ? 'border-top-style:dashed'
        : 'border-top-style:solid';
      html += '<button class="rpo" data-type="' + key + '">' +
                '<span class="ln" style="border-top-color:' + d.color + ';' + dashStyle + '"></span>' +
                '<span class="nm">' + d.label + '</span>' +
                '<span class="ds">' + d.desc + '</span>' +
              '</button>';
    });

    html += '<div class="rpsep"></div>';
    html += '<button class="rpo cancel" data-type="__cancel">取消</button>';
    rp.innerHTML = html;

    rp.style.left = '0px';
    rp.style.top = '0px';
    rp.classList.add('on');
    const rect = rp.getBoundingClientRect();
    let left = cx;
    let top = cy;
    if (left + rect.width / 2 > window.innerWidth - 10) left = window.innerWidth - rect.width / 2 - 10;
    if (left - rect.width / 2 < 10) left = rect.width / 2 + 10;
    if (top - rect.height / 2 < 60) top = rect.height / 2 + 60;
    if (top + rect.height / 2 > window.innerHeight - 10) top = window.innerHeight - rect.height / 2 - 10;
    rp.style.left = left + 'px';
    rp.style.top = top + 'px';
  }

  function hideRelpick() {
    document.getElementById('relpick').classList.remove('on');
    pendingLink = null;
  }

  /* 从面板/浮条发起连线：进入「点目标」模式 */
  function startLinkFromPanel(fromId) {
    const t = Store.get(fromId);
    if (!t) return;

    TS.Toast.show('点另一个节点完成连线，按 Esc 取消', 3200);
    selectNote(fromId);

    const handler = function (e) {
      const p = localPoint(e);
      const hit = R.hitTest(p.x, p.y);
      if (!hit) return;
      if (hit.id === fromId) { cleanup(); return; }
      cleanup();
      showRelpick(fromId, hit.id, e.clientX, e.clientY);
    };

    const escHandler = function (e) {
      if (e.key === 'Escape') { cleanup(); TS.Toast.show('已取消'); }
    };

    function cleanup() {
      cv.removeEventListener('click', handler, true);
      document.removeEventListener('keydown', escHandler, true);
      cv.classList.remove('linking');
    }

    cv.classList.add('linking');
    setTimeout(function () {
      cv.addEventListener('click', handler, true);
      document.addEventListener('keydown', escHandler, true);
    }, 60);
  }

  /* ---------- 快捷键 ---------- */
  function bindKeys() {
    document.addEventListener('keydown', function (e) {
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || (e.target && e.target.isContentEditable);

      if (e.key === ' ' && !typing) {
        spaceDown = true;
        cv.classList.add('panready');
      }

      if (typing) return;

      /* Esc 优先处理浮层 */
      if (e.key === 'Escape') {
        hideRelpick();
        TS.Menu.hide();
        TS.Search.hide();
        const sheet = document.getElementById('auditSheet');
        if (sheet && sheet.classList.contains('on')) { sheet.classList.remove('on'); return; }
        const ql = document.getElementById('qlink');
        if (ql && ql.classList.contains('on')) { closeQuickLink(); return; }
        selectNote(null);
        refreshChrome();
        return;
      }

      if (e.ctrlKey || e.metaKey) {
        const k = e.key.toLowerCase();
        if (k === 'z' && !e.shiftKey) {
          e.preventDefault();
          if (Store.undo()) TS.Toast.show('已撤销');
        } else if ((k === 'z' && e.shiftKey) || k === 'y') {
          e.preventDefault();
          if (Store.redo()) TS.Toast.show('已重做');
        } else if (k === 'f') {
          e.preventDefault();
          document.getElementById('search').focus();
        } else if (k === 's') {
          e.preventDefault();
          TS.IO.exportJSON('download');
        } else if (k === 'a') {
          /* 全选，接批量操作。310 条时「先全选再改状态」比框选可行 */
          e.preventDefault();
          const all = Store.alive().map(function (t) { return t.id; });
          if (!all.length) return;
          R.setSelection(all, null);
          updateFloatbar();
          updateMultibar();
          R.requestDraw();
          TS.Toast.show('已选 ' + all.length + ' 条');
        }
        return;
      }

      if (e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        addAtCenter();
      } else if (e.key === 'Delete' || e.key === 'Backspace') {
        const ids = R.view.multi.length
          ? R.view.multi.slice()
          : (R.view.selected ? [R.view.selected] : []);
        if (ids.length) {
          e.preventDefault();
          deleteNotes(ids);
        }
      } else if (e.key === 'Enter') {
        const id = R.view.selected;
        if (id) { e.preventDefault(); startInlineEdit(id); }
      } else if (e.key === '0') {
        e.preventDefault();
        fitAll();
      } else if (e.key === '=' || e.key === '+') {
        e.preventDefault();
        Cam.zoomCenter(1.25); afterZoom();
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        Cam.zoomCenter(0.8); afterZoom();
      } else if (e.key === '?') {
        e.preventDefault();
        showHelp();
      } else if (e.key === 'd' || e.key === 'D') {
        const id = R.view.selected;
        if (id) TS.Sidebar.open(id, { focus: false });
      } else if (e.key === 'f' || e.key === 'F') {
        e.preventDefault();
        toggleFilterbar();
      } else if (e.key === 'l' || e.key === 'L') {
        /* L = 给选中的这条找依据。这是整个应用最该被按下的一个键 */
        const id = R.view.selected;
        if (id) { e.preventDefault(); openQuickLink(id, 'supports', 'in'); }
      }
    }, true);

    document.addEventListener('keyup', function (e) {
      if (e.key === ' ') {
        spaceDown = false;
        cv.classList.remove('panready');
      }
    });
  }

  /* ---------- 帮助 ---------- */
  function bindHelp() {
    const h = document.getElementById('helpcard');
    h.addEventListener('click', function (e) {
      if (e.target === h || e.target.closest('[data-close]')) h.classList.remove('on');
    });
  }

  function showHelp() {
    document.getElementById('helpcard').classList.add('on');
  }

  /* ---------- 示例数据 ---------- */
  function loadDemo() {
    const demo = buildDemo();
    Store.replaceAll(demo);
    R.recenterPositions();
    focusContent();
    R.requestDraw();
    TS.Minimap.requestDraw();
    TS.Toast.show('示例已载入。这些是我上一轮跟你聊出来的几条，可以直接改成你自己的');
  }

  function buildDemo() {
    const now = S.nowISO();
    function T(title, summary, content, status, color, x, y) {
      return {
        id: S.uid('t_'), title: title, summary: summary, content: content,
        status: status, tags: [], revoked: false,
        layout: { x: x, y: y, color: color },
        created_at: now, updated_at: now, revisions: []
      };
    }
    const a = T('信息系统的本质是维护数据', '系统只是容器，数据才是资产',
      '## 展开\n\n客户说"信息量大所以要上系统"的时候，这句话是**手段**，不是理由。\n\n真正该问的是：这些数据将来要回答什么问题？',
      'settled', 'amber', -260, -150);
    const b = T('换工具换不出内容', 'AFFiNE、Syncthing 都不解决"该填什么"',
      '容器替换是**零收益**的动作。装一个新软件，笔记条数不会增加一条。\n\n缺的是字段该填什么，以及一份能照抄的样例。',
      'settled', 'mint', 60, -170);
    const c = T('该不该上系统', '判据是"数据要不要被反复查询"',
      '一次性看完就归档的东西，用文件夹就够。\n\n要被反复按不同角度查询、要交叉比对的，才值得上系统。',
      'doubting', 'sky', -280, 120);
    const d = T('知识该怎么存才想得起来', '靠触发场景，不靠分类树',
      '分类树解决"放在哪"，触发场景解决"什么时候会想起来"。\n\n后者才是召回的关键。',
      'doubting', 'rose', 60, 100);
    const e = T('AI 该干什么', '做检索和串联，不做替你判断',
      '让 AI 挑工具是它最擅长也最没用的事。\n\n它该做的是：你说一个场景，它把你以前想过的东西捞出来。',
      'doubting', 'lilac', 320, 40);

    return {
      schema: S.SCHEMA_ID,
      thoughts: [a, b, c, d, e],
      relations: [
        { id: S.uid('r_'), from: c.id, to: a.id, type: 'requires', note: '', created_at: now },
        { id: S.uid('r_'), from: a.id, to: b.id, type: 'supports', note: '', created_at: now },
        { id: S.uid('r_'), from: d.id, to: c.id, type: 'derives', note: '', created_at: now },
        { id: S.uid('r_'), from: e.id, to: d.id, type: 'supports', note: '', created_at: now },
        { id: S.uid('r_'), from: b.id, to: e.id, type: 'contradicts', note: '如果 AI 只推荐工具，那就跟换容器一样是零收益', created_at: now }
      ],
      settings: { density: 'full', minimap: true }
    };
  }

  /* ---------- 对外 ---------- */
  /* 合并导入后调用：视图不动，只把各处计数和画布刷一遍 */
  function redrawAll() {
    R.requestDraw();
    TS.Minimap.requestDraw();
    refreshChrome();
    const p = document.getElementById('topicPanel');
    if (p && p.style.display !== 'none') renderTopics();
  }

  TS.App = {
    selectNote: selectNote,
    deleteNote: function (id) { deleteNotes([id]); },
    deleteNotes: deleteNotes,
    focusContent: focusContent,
    refreshChrome: refreshChrome,
    redrawAll: redrawAll,
    fitAll: fitAll,
    addAtCenter: addAtCenter,
    showHelp: showHelp,
    loadDemo: loadDemo,
    loadSeed: function (mode) { return TS.IO.loadSeed({ mode: mode }); },
    /* 筛选与体检 */
    toggleFilterbar: toggleFilterbar,
    setFilterKey: setFilterKey,
    clearFilter: clearFilter,
    selectFiltered: selectFiltered,
    openAudit: openAudit,
    openAmends: openAmends,
    filterState: F,
    getFilterIds: function () { return filterIds ? filterIds.slice() : null; },
    /* 连线 */
    openQuickLink: openQuickLink,
    closeQuickLink: closeQuickLink
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }
})();
