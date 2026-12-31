/* ============================================================
   思想集 · 状态仓
   ------------------------------------------------------------
   真相只有一份：state.data（结构见 schema.js）
   其余都是从这里派生的索引，改数据必须走本模块的方法，不要直接改 state.data

   三条约定：
     1. 任何会改动数据的操作，先 snap() 拍快照再改 —— 撤销靠它
     2. 改完调 touch()，它负责 bump 版本号 + 防抖落盘 + 通知订阅者
     3. 落盘用 localStorage，键带 misaka 前缀，跟博客其他应用隔开
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;

  const KEY = 'misaka.thoughts.v1';
  const KEY_VIEW = 'misaka.thoughts.view.v1';
  /* 脏集：本地改了、还没推回云端的东西（2026-12-04 加）
     单独一个 key —— 主数据被导入替换时，脏集要跟着清空，两件事不能互相干扰。 */
  const KEY_DIRTY = 'misaka.thoughts.dirty.v1';
  const MAX_HISTORY = 60;
  const SAVE_DELAY = 400;

  const state = {
    data: S.emptyData(),
    rev: 0,
    byId: Object.create(null),
    relOf: Object.create(null),   /* nodeId -> [relation] */
    dirty: false
  };

  const subs = [];

  /* ---------- 脏集 ---------- */
  let dirty = { thoughts: {}, rels: {}, deadRels: {}, purged: {} };

  function loadDirty() {
    try {
      const raw = localStorage.getItem(KEY_DIRTY);
      const j = raw ? JSON.parse(raw) : null;
      dirty = {
        thoughts: (j && j.thoughts) || {},
        rels: (j && j.rels) || {},
        deadRels: (j && j.deadRels) || {},
        purged: (j && j.purged) || {}
      };
    } catch (e) { dirty = { thoughts: {}, rels: {}, deadRels: {}, purged: {} }; }
    return dirty;
  }
  function saveDirty() {
    try { localStorage.setItem(KEY_DIRTY, JSON.stringify(dirty)); } catch (e) { /* 写不了就算了 */ }
  }
  function markDirty(kind, id) {
    if (!id) return;
    if (!dirty[kind]) dirty[kind] = {};
    dirty[kind][id] = 1;
    saveDirty();
  }
  function markDeadRel(from, to, type) {
    if (!from || !to || !type) return;
    dirty.deadRels[from + '>' + to + '>' + type] = 1;
    saveDirty();
  }
  function clearDirty() {
    dirty = { thoughts: {}, rels: {}, deadRels: {}, purged: {} };
    saveDirty();
  }
  /* 把指定条目从脏集里拿掉 —— 推送被云端拒绝的（云端版本更新）用：
     那些改动的最终裁决权在云端，本地已经换成云端版本了，
     留着它们下次还会再推一遍、再被拒一遍。 */
  function dropDirty(ids) {
    (ids || []).forEach(function (id) {
      if (dirty.thoughts[id]) delete dirty.thoughts[id];
      if (dirty.rels[id]) delete dirty.rels[id];
      if (dirty.purged[id]) delete dirty.purged[id];
    });
    saveDirty();
  }
  const undoStack = [];
  const redoStack = [];

  let saveTimer = null;
  let saveError = null;

  /* ---------- 索引重建 ---------- */
  function reindex() {
    const byId = Object.create(null);
    const relOf = Object.create(null);
    state.data.thoughts.forEach((t) => {
      byId[t.id] = t;
      relOf[t.id] = [];
    });
    state.data.relations.forEach((r) => {
      if (relOf[r.from]) relOf[r.from].push(r);
      if (relOf[r.to] && r.from !== r.to) relOf[r.to].push(r);
    });
    state.byId = byId;
    state.relOf = relOf;
  }

  /* ---------- 通知 ---------- */
  function touch(hint) {
    state.rev++;
    state.dirty = true;
    reindex();
    scheduleSave();
    notify(hint);
  }

  /* 拖动这类高频动作只通知重绘，不重建索引也不排落盘 —— 等松手再 touch */
  function touchLight() {
    state.rev++;
    notify('live');
  }

  function notify(hint) {
    subs.forEach((fn) => {
      try { fn(hint || 'change'); } catch (e) { console.error('[store] subscriber failed', e); }
    });
  }

  function subscribe(fn) {
    subs.push(fn);
    return function () {
      const i = subs.indexOf(fn);
      if (i >= 0) subs.splice(i, 1);
    };
  }

  /* ---------- 落盘 ---------- */
  function scheduleSave() {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, SAVE_DELAY);
  }

  function saveNow() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    try {
      localStorage.setItem(KEY, JSON.stringify(state.data));
      state.dirty = false;
      saveError = null;
    } catch (e) {
      saveError = e;
      console.error('[store] 保存失败', e);
      subs.forEach((fn) => {
        try { fn('save-error'); } catch (_) { /* ignore */ }
      });
    }
  }

  function load() {
    let raw = null;
    let warnings = [];
    try {
      raw = localStorage.getItem(KEY);
    } catch (e) {
      console.warn('[store] 读不到 localStorage', e);
    }
    if (!raw) {
      state.data = S.emptyData();
      reindex();
      return { ok: true, empty: true, warnings: [] };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return { ok: false, error: '本地数据不是合法 JSON，已保留原样未覆盖', warnings: [] };
    }
    const out = S.normalize(parsed);
    /* ★ 只留设置，数据不取 —— 云端是唯一真相（用户 2026-12-04 定）。
       本地存的那些条目是旧副本，留着它们只会在页面上闪一下旧内容，
       然后被云端数据整体覆盖 —— 闪的那一下比空白更误导人。

       ★ 例外（2026-12-05 改手动提交后加）：脏集非空说明「本地有改动还没上云」，
       这时本地数据必须留着。以前无条件清空，等于关页面就把改动丢了 ——
       脏集还记着 id，可 id 对应的内容已经没了，pushDirty 找不到就永远推不上去。 */
    state.data = out.data;
    loadDirty();
    const dirtyN = Object.keys(dirty.thoughts || {}).length +
                   Object.keys(dirty.rels || {}).length +
                   Object.keys(dirty.deadRels || {}).length +
                   Object.keys(dirty.purged || {}).length;
    if (!dirtyN) {
      state.data.thoughts = [];
      state.data.relations = [];
    }
    warnings = out.warnings;
    reindex();
    return { ok: true, empty: true, warnings: warnings };
  }

  /* 视图状态单独存：它不属于思想数据，清掉也不该丢内容 */
  function loadView() {
    try {
      const raw = localStorage.getItem(KEY_VIEW);
      return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
  }
  function saveView(v) {
    try { localStorage.setItem(KEY_VIEW, JSON.stringify(v)); } catch (e) { /* 静默 */ }
  }

  /* ---------- 撤销 ---------- */
  function snap(label) {
    undoStack.push({ data: JSON.stringify(state.data), label: label || '' });
    if (undoStack.length > MAX_HISTORY) undoStack.shift();
    redoStack.length = 0;
  }

  function applySnapshot(json) {
    try {
      const out = S.normalize(JSON.parse(json));
      state.data = out.data;
      state.dirty = true;
      touch('undo-redo');
    } catch (e) {
      console.error('[store] 快照恢复失败', e);
    }
  }

  function undo() {
    if (!undoStack.length) return false;
    const cur = JSON.stringify(state.data);
    const item = undoStack.pop();
    redoStack.push({ data: cur, label: item.label });
    applySnapshot(item.data);
    return true;
  }

  function redo() {
    if (!redoStack.length) return false;
    const cur = JSON.stringify(state.data);
    const item = redoStack.pop();
    undoStack.push({ data: cur, label: item.label });
    applySnapshot(item.data);
    return true;
  }

  function canUndo() { return undoStack.length > 0; }
  function canRedo() { return redoStack.length > 0; }

  function clearHistory() {
    undoStack.length = 0;
    redoStack.length = 0;
  }

  /* ---------- 查询 ---------- */
  function get(id) { return state.byId[id] || null; }

  function relsOf(id) { return state.relOf[id] || []; }

  function degree(id) { return (state.relOf[id] || []).length; }

  function alive() {
    return state.data.thoughts.filter((t) => !t.revoked);
  }

  function findTitle(title) {
    const q = String(title || '').trim();
    if (!q) return null;
    return state.data.thoughts.find((t) => t.title === q) || null;
  }

  /* 找 a→b 之间是否已存在同类型关系（方向不敏感：衍生和反向衍生算同一条） */
  function relationExists(from, to, type) {
    return state.data.relations.some((r) =>
      r.type === type && ((r.from === from && r.to === to) || (r.from === to && r.to === from))
    );
  }

  /* ---------- 增删改 ---------- */

  /* 新建一条思想。pos 是 world 坐标 */
  function addThought(fields, pos) {
    snap('新建');
    const idx = state.data.thoughts.length;
    const t = S.normThought({
      title: fields && fields.title,
      summary: fields && fields.summary,
      content: fields && fields.content,
      status: fields && fields.status,
      kind: fields && fields.kind,
      scene: fields && fields.scene,
      tags: fields && fields.tags,
      layout: {
        x: pos ? pos.x : (Math.random() - 0.5) * 520,
        y: pos ? pos.y : (Math.random() - 0.5) * 400,
        color: fields && fields.color
      }
    }, idx);
    t.created_at = S.nowISO();
    t.updated_at = t.created_at;
    state.data.thoughts.push(t);
    markDirty('thoughts', t.id);
    touch('add-thought');
    return t;
  }

  /* ---------- 编辑用的两种写入 ----------
     Live：输入过程中用，只改值 + 重绘，不进撤销栈也不记修改记录。
     Commit：停手 / 关面板时用，拿 origin（打开时的原始值）对比当前值，
             有变化才记一条修改记录和一个撤销点。
     这样一次连续编辑只产生一个撤销点，Ctrl+Z 不会撤销掉半个小时的打字。 */
  function updateThoughtLive(id, patch) {
    const t = get(id);
    if (!t) return null;
    if (patch.title !== undefined) t.title = String(patch.title);
    if (patch.summary !== undefined) t.summary = String(patch.summary);
    if (patch.content !== undefined) t.content = String(patch.content);
    touch('live');
    return t;
  }

  function commitThought(id, originObj, changed) {
    const t = get(id);
    if (!t || !originObj) return;
    const keys = changed && changed.length ? changed : ['title', 'summary', 'content', 'status', 'kind', 'scene'];
    const before = {};
    const real = [];
    keys.forEach((k) => {
      if (originObj[k] === undefined) return;
      if (String(originObj[k]) !== String(t[k])) {
        before[k] = originObj[k];
        real.push(k);
      }
    });
    if (!real.length) return;

    snap('编辑');
    const at = S.nowISO();
    t.updated_at = at;
    t.revisions.push({ at: at, changed: real, before: before });
    if (t.revisions.length > 20) t.revisions = t.revisions.slice(-20);
    touch('commit');
  }

  /* 更新字段。会记录修改痕迹（只记标题/摘要/内容/状态的变化） */
  function updateThought(id, patch, opts) {
    const t = get(id);
    if (!t) return null;
    const silent = opts && opts.silent;
    if (!silent) snap('编辑');

    const tracked = ['title', 'summary', 'content', 'status'];
    const changed = [];
    const before = {};

    tracked.forEach((k) => {
      if (patch[k] !== undefined && String(patch[k]) !== String(t[k])) {
        changed.push(k);
        before[k] = t[k];
        t[k] = patch[k];
      }
    });

    /* 非痕迹字段 */
    if (patch.tags !== undefined) t.tags = patch.tags;
    if (patch.revoked !== undefined) t.revoked = patch.revoked;

    /* 类型与领域：都记进修订，因为改错会让人找错地方。
       领域一变，卡片底色跟着变 —— 颜色是领域的视觉，不是独立的手选项。 */
    if (patch.kind !== undefined && S.KIND[patch.kind] && patch.kind !== t.kind) {
      changed.push('kind'); before.kind = t.kind; t.kind = patch.kind;
    }
    if (patch.scene !== undefined && patch.scene !== t.scene &&
        (patch.scene === '' || S.SCENE[patch.scene])) {
      changed.push('scene'); before.scene = t.scene; t.scene = patch.scene;
      if (patch.scene) t.layout.color = S.SCENE[patch.scene].color;
    }

    if (changed.length) {
      const at = S.nowISO();
      t.updated_at = at;
      t.revisions.push({ at: at, changed: changed, before: before });
      if (t.revisions.length > 20) t.revisions = t.revisions.slice(-20);
      markDirty('thoughts', id);
    }

    touch(opts && opts.hint || 'update-thought');
    return t;
  }

  /* 移动节点：高频操作，不进撤销栈（否则拖一下一堆历史） */
  function moveThought(id, x, y) {
    const t = get(id);
    if (!t) return;
    t.layout.x = x;
    t.layout.y = y;
    /* 位置也要标脏。以前只有 touch('move')，脏集里没有它 ——
       网页上挪过的坐标永远推不回云端，刷新一次就被云端的旧位置盖回去。
       高频写盘由 scheduleSave 的 400ms 防抖兜住，不会卡。 */
    t.updated_at = S.nowISO();
    markDirty('thoughts', id);
    touch('move');
  }

  /* 移动前的快照，由交互层在开始拖动时调一次 */
  function snapMove() { snap('移动'); }

  /* 领域（scene）是单值属性，卡片底色跟着它走 —— 底色从此不是独立的手选项。
     留空 = 还没归类，界面显示成灰底，不强行塞进「底层」。 */
  function setScene(id, scene) {
    const t = get(id);
    if (!t) return;
    if (scene !== '' && !S.SCENE[scene]) return;
    snap('改领域');
    t.scene = scene;
    if (scene) t.layout.color = S.SCENE[scene].color;
    t.updated_at = S.nowISO();
    markDirty('thoughts', id);
    touch('scene');
  }

  function setStatus(id, status) {
    if (!S.STATUS[status]) return;
    updateThought(id, { status: status }, { hint: 'status' });
  }

  /* 删除 = 打标记，不是真删。AI 将来误操作也不可逆，所以必须留后路 */
  function revokeThought(id) {
    const t = get(id);
    if (!t) return;
    snap('删除');
    t.revoked = true;
    t.updated_at = S.nowISO();
    markDirty('thoughts', id);
    touch('revoke');
  }

  function restoreThought(id) {
    const t = get(id);
    if (!t) return;
    snap('恢复');
    t.revoked = false;
    t.updated_at = S.nowISO();
    markDirty('thoughts', id);
    touch('restore');
  }

  /* 真删只能从回收站里做，且要用户二次确认 */
  function purgeThought(id) {
    snap('彻底删除');
    state.data.thoughts = state.data.thoughts.filter((t) => t.id !== id);
    state.data.relations = state.data.relations.filter((r) => r.from !== id && r.to !== id);
    /* ★ 本地是真删了，云端那条还在 —— 不记一笔就会被「只增不改」的合并复活。
       所以单独记「purged」推上去，云端收到后**真删**（连同它的关系边）。
       语义分工（2026-12-05 用户定）：
         · 画布上删除 = 软删除（revoked=true），进回收站，云端留档、可恢复
         · 回收站里删除 = 物理删除，云端也不留
       两者都是「我不想在画布上看到它」，但只有后者是「我彻底不要它了」。 */
    markDirty('purged', id);
    touch('purge');
  }

  /* ============================================================
     批量操作
     ------------------------------------------------------------
     铁律：一次批量 = 一个撤销点 + 一次重绘。
     逐条调 setColor/setStatus 会塞 N 个撤销点，Ctrl+Z 要连按 N 次
     才能退回去，等于没有撤销。
     ============================================================ */
  function pickAlive(ids) {
    const out = [];
    (ids || []).forEach((id) => {
      const t = state.byId[id];
      if (t && !t.revoked) out.push(t);
    });
    return out;
  }

  function setSceneMany(ids, scene) {
    if (scene !== '' && !S.SCENE[scene]) return 0;
    const list = pickAlive(ids);
    if (!list.length) return 0;
    snap('批量改领域');
    const at = S.nowISO();
    const color = scene ? S.SCENE[scene].color : null;
    list.forEach((t) => {
      t.scene = scene;
      if (color) t.layout.color = color;
      t.updated_at = at;
      markDirty('thoughts', t.id);
    });
    touch('bulk');
    return list.length;
  }

  function setStatusMany(ids, status) {
    if (!S.STATUS[status]) return 0;
    const list = pickAlive(ids);
    if (!list.length) return 0;
    snap('批量改状态');
    const at = S.nowISO();
    list.forEach((t) => {
      if (t.status === status) return;
      t.revisions.push({ at: at, changed: ['status'], before: { status: t.status } });
      if (t.revisions.length > 20) t.revisions = t.revisions.slice(-20);
      t.status = status;
      t.updated_at = at;
      markDirty('thoughts', t.id);
    });
    touch('bulk');
    return list.length;
  }

  /* 批量删除同样是软删，返回真正被标记的 id，调用方拿去做「撤销」 */
  function revokeMany(ids) {
    const list = pickAlive(ids);
    if (!list.length) return [];
    snap('批量删除');
    const at = S.nowISO();
    list.forEach((t) => { t.revoked = true; t.updated_at = at; });
    touch('revoke');
    return list.map((t) => t.id);
  }

  function restoreMany(ids) {
    const out = [];
    (ids || []).forEach((id) => {
      const t = state.byId[id];
      if (t && t.revoked) out.push(t);
    });
    if (!out.length) return 0;
    snap('批量恢复');
    const at = S.nowISO();
    out.forEach((t) => {
      t.revoked = false;
      t.updated_at = at;
      markDirty('thoughts', t.id);
    });
    touch('restore');
    return out.length;
  }

  /* 多选后一起拖：开始前记下每条的原坐标，拖动过程中只算增量。
     用增量而不是「累加位移」，是为了避免浮点误差越拖越飘。 */
  function beginMoveMany(ids) {
    const items = pickAlive(ids).map((t) => ({ t: t, x: t.layout.x, y: t.layout.y }));
    if (items.length) snap('移动');
    return items;
  }

  function moveManyTo(items, dx, dy) {
    if (!items || !items.length) return;
    items.forEach((it) => {
      it.t.layout.x = it.x + dx;
      it.t.layout.y = it.y + dy;
    });
    touchLight();
  }

  function endMoveMany() {
    state.dirty = true;
    touch('move');
  }

  /* 批量归主题：一条只属于一个主题，所以先把旧的「归属」出边删掉再挂新的 */
  function assignTopicMany(ids, topicId) {
    if (!topicId || !state.byId[topicId]) return 0;
    const list = pickAlive(ids).filter((t) => t.id !== topicId);
    if (!list.length) return 0;
    snap('批量归主题');

    const mark = Object.create(null);
    list.forEach((t) => { mark[t.id] = true; });
    state.data.relations = state.data.relations.filter((r) => {
      if (r.type !== 'abstracts') return true;
      return !(mark[r.from] && r.to !== topicId);
    });

    let n = 0;
    const at = S.nowISO();
    list.forEach((t) => {
      if (!relationExists(t.id, topicId, 'abstracts')) {
        state.data.relations.push(S.normRelation({
          from: t.id, to: topicId, type: 'abstracts', id: S.uid('r_'), created_at: at
        }));
      }
      t.updated_at = at;
      n++;
    });
    touch('bulk');
    return n;
  }

  /* 整理所选：按当前「先上后下、先左后右」的顺序排成 cols 列网格。
     导入来的坐标是 Obsidian 那边的固定坐标，攒一段时间就会错位，
     框一批按一下这个就拉正了。 */
  function arrangeGrid(ids, cols) {
    const list = pickAlive(ids);
    if (list.length < 2) return 0;
    snap('整理');
    const n = Math.max(2, cols || 4);
    const w = S.NODE_SIZE.full.w + 26;
    const h = S.NODE_SIZE.full.h + 22;

    const sorted = list.slice().sort((a, b) => {
      const ra = Math.round(a.layout.y / 40);
      const rb = Math.round(b.layout.y / 40);
      return (ra - rb) || (a.layout.x - b.layout.x);
    });
    let minX = Infinity, minY = Infinity;
    sorted.forEach((t) => {
      if (t.layout.x < minX) minX = t.layout.x;
      if (t.layout.y < minY) minY = t.layout.y;
    });
    sorted.forEach((t, i) => {
      t.layout.x = minX + (i % n) * w;
      t.layout.y = minY + Math.floor(i / n) * h;
    });
    touch('arrange');
    return sorted.length;
  }

  /* 按「领域 → 类型」重排整张画布。
     八个领域沿 y 轴从上到下一条横带，带内按 材料→观点→方法→边界 从左到右。

     行数怎么定：解一道方程，让总宽 ≈ 总高。
     总宽 = (总数/行数)×列宽，总高 = 行数×行高 + 带间距，
     两式相等解出「行数」，整体才接近正方 —— 否则 270 张卡按 sqrt 排出来
     是一根 2800×8700 的竖条，全览时只剩一条虚线，看不出结构。

     某一带某一段没有条目，那一段宽度归零，不让只有观点的领域右边空出三分之二。 */
  function arrangeByScene() {
    const list = alive().filter((t) => t.kind !== 'topic');
    if (list.length < 2) return 0;
    snap('按领域重排');

    const W = S.NODE_SIZE.full.w + 26;
    const H = S.NODE_SIZE.full.h + 22;
    const GAP_KIND = 76;
    const GAP_BAND = 200;

    const bands = S.SCENE_ORDER.map((sc) => ({
      sc: sc, items: list.filter((t) => t.scene === sc)
    })).filter((b) => b.items.length);

    const loose = list.filter((t) => !S.SCENE[t.scene]);
    if (loose.length) bands.push({ sc: '', items: loose });

    /* H·r² + gapSum·r - W·total = 0 */
    const gapSum = Math.max(0, bands.length - 1) * GAP_BAND;
    const rowsTotal = Math.max(2, Math.round(
      (-gapSum + Math.sqrt(gapSum * gapSum + 4 * H * W * list.length)) / (2 * H)
    ));
    const targetW = list.length / rowsTotal * W;

    /* 某一带排 rows 行时有多宽：每段列数 = ceil(段条数/行数) */
    function bandWidth(items, rows) {
      let x = 0;
      let segs = 0;
      S.KIND_ORDER.forEach((k) => {
        const g = items.filter((t) => t.kind === k);
        if (!g.length) return;
        if (segs) x += GAP_KIND;
        x += Math.ceil(g.length / rows) * W;
        segs++;
      });
      return x;
    }

    let y = 0;
    bands.forEach((band) => {
      /* 行数不是按条数比例分，而是搜一个「排出来宽度最接近目标宽」的行数。
         按比例分会出事：learn 37 条摊在 2 行里，四段各占一列，宽度反而
         超过 93 条的 base —— 分段越多，越要多给几行。 */
      let rows = 2;
      let bestDiff = Infinity;
      for (let r = 2; r <= 16; r++) {
        const d = Math.abs(bandWidth(band.items, r) - targetW);
        if (d < bestDiff) { bestDiff = d; rows = r; }
      }
      let x = 0;

      S.KIND_ORDER.filter((k) => k !== 'topic').forEach((k) => {
        const group = band.items.filter((t) => t.kind === k);
        if (!group.length) return;

        /* 组内保持原来的上下左右次序，人不会因为重排就找不到东西 */
        group.sort((a, b) => {
          const ra = Math.round(a.layout.y / 40);
          const rb = Math.round(b.layout.y / 40);
          return (ra - rb) || (a.layout.x - b.layout.x);
        });

        const cols = Math.max(1, Math.ceil(group.length / rows));
        group.forEach((t, i) => {
          t.layout.x = x + (i % cols) * W;
          t.layout.y = y + Math.floor(i / cols) * H;
          t.updated_at = S.nowISO();
          markDirty('thoughts', t.id);
        });

        x += cols * W + GAP_KIND;
      });

      y += rows * H + GAP_BAND;
    });

    touch('arrange');
    return list.length;
  }

  /* 删一条之前先看它有多重：关联多、正文长的，误删代价大，要拦一下 */
  function weightOf(id) {
    const t = state.byId[id];
    if (!t) return { rels: 0, chars: 0, heavy: false };
    const rels = (state.relOf[id] || []).filter((r) => r.type !== 'abstracts').length;
    const chars = (t.content || '').length;
    return {
      rels: rels,
      chars: chars,
      heavy: rels >= S.DELETE_GUARD.rels || chars > S.DELETE_GUARD.chars
    };
  }

  function addRelation(from, to, type, note) {
    if (!from || !to || from === to) return null;
    if (!S.REL[type]) return null;
    if (!get(from) || !get(to)) return null;
    if (relationExists(from, to, type)) return null;
    snap('连线');
    const r = S.normRelation({ from: from, to: to, type: type, note: note, id: S.uid('r_') });
    state.data.relations.push(r);
    markDirty('rels', r.id);
    touch('add-relation');
    return r;
  }

  function updateRelation(id, patch) {
    const r = state.data.relations.find((x) => x.id === id);
    if (!r) return null;
    snap('改关系');
    if (patch.type && S.REL[patch.type]) r.type = patch.type;
    if (patch.note !== undefined) r.note = patch.note;
    markDirty('rels', id);
    touch('update-relation');
    return r;
  }

  function removeRelation(id) {
    const i = state.data.relations.findIndex((x) => x.id === id);
    if (i < 0) return;
    snap('删关系');
    const dead = state.data.relations[i];
    state.data.relations.splice(i, 1);
    /* 墓碑：关系没有 updated_at，光从本地删掉的话，
       下次同步云端那条会被「只增不改」的合并复活 —— 删了等于没删。 */
    markDeadRel(dead.from, dead.to, dead.type);
    touch('remove-relation');
  }

  function setSetting(k, v) {
    if (state.data.settings[k] === v) return;
    snap('设置');
    state.data.settings[k] = v;
    touch('setting');
  }

  /* ---------- 整份替换（导入用） ---------- */
  function replaceAll(input) {
    const out = S.normalize(input);
    snap('导入');
    state.data = out.data;
    touch('import');
    return out.warnings;
  }

  /* 合并导入：同 id 跳过，新 id 追加。
     Obsidian 那边又写了几条，重跑一次导入不该把你在这儿改过的冲掉。
     这也是将来换成 MCP 增量同步时的行为基线。 */
  /* overwriteIds：这些 id 用云端版本**强制覆盖**本地。
     为什么需要：冲突策略是「后写胜出」（用户 2026-12-04 拍板）。
     推本地改动时，如果云端那条更新（云端 updated_at 更大），推送会被跳过 ——
     那本地那份就是旧版了，得用云端版本盖回来，否则「后写胜出」只赢了一半。
     ★ 覆盖前把本地旧版存进 revisions，网页端也能查到你改过什么。 */
  function mergeAll(input, overwriteIds, dirty) {
    const out = S.normalize(input);
    const wasEmpty = state.data.thoughts.length === 0;
    const have = Object.create(null);
    state.data.thoughts.forEach((t) => { have[t.id] = true; });
    const haveRel = Object.create(null);
    state.data.relations.forEach((r) => { haveRel[r.from + '>' + r.to + '>' + r.type] = true; });
    const force = Object.create(null);
    (overwriteIds || []).forEach((id) => { force[id] = true; });

    let snapped = false;
    const ensureSnap = () => { if (!snapped) { snap('合并导入'); snapped = true; } };

    let added = 0, addedRel = 0, overwritten = 0, relReplaced = 0;
    out.data.thoughts.forEach((t) => {
      if (force[t.id]) {
        const i = state.data.thoughts.findIndex((x) => x.id === t.id);
        if (i >= 0) {
          const old = state.data.thoughts[i];
          const before = {
            title: old.title, summary: old.summary, content: old.content, status: old.status
          };
          const changed = [];
          ['title', 'summary', 'content', 'status'].forEach((k) => {
            if (String(old[k]) !== String(t[k])) changed.push(k);
          });
          if (changed.length) {
            const at = S.nowISO();
            old.revisions = old.revisions || [];
            old.revisions.push({ at: at, changed: changed, before: before });
            if (old.revisions.length > 20) old.revisions = old.revisions.slice(-20);
          }
          ensureSnap();
          state.data.thoughts[i] = t;
          have[t.id] = true;
          overwritten++;
          return;
        }
      }
      if (have[t.id]) {
        /* ★ 云端版本更新 → 覆盖本地（之前是直接跳过，导致网页端永远看不到云端的修改）
           · 本地在脏集里（改了还没推）→ 不动，等推送那一轮按「后写胜出」解决
           · 覆盖时**保留本地的 settled**：人的裁决不因内容更新而撤销
           · 本地旧版进 revisions，查得到 */
        const di = state.data.thoughts.findIndex((x) => x.id === t.id);
        const old = di >= 0 ? state.data.thoughts[di] : null;
        if (!old) return;
        if (dirty && dirty.thoughts && dirty.thoughts[t.id]) return;
        const at = S.nowISO();
        const oldTs = Date.parse(old.updated_at || '') || 0;
        const newTs = Date.parse(t.updated_at || '') || 0;
        if (newTs <= oldTs) return;
        const before = {
          title: old.title, summary: old.summary, content: old.content, status: old.status
        };
        const changed = [];
        ['title', 'summary', 'content'].forEach((k) => {
          if (String(old[k]) !== String(t[k])) changed.push(k);
        });
        if (changed.length) {
          old.revisions = old.revisions || [];
          old.revisions.push({ at: at, changed: changed, before: before });
          if (old.revisions.length > 20) old.revisions = old.revisions.slice(-20);
        }
        ensureSnap();
        const merged = Object.assign({}, t);
        if (old.status === 'settled') merged.status = 'settled';
        /* ★ revisions 要带上本地的（刚才 push 进去的「旧版」记录就在里面）——
           不带的话 merged 是云端版本的拷贝，本地 revisions 会被清零，
           「旧版查得到」就成了空话。 */
        merged.revisions = (old.revisions || []).slice(-20);
        state.data.thoughts[di] = merged;
        have[t.id] = true;
        overwritten++;
        return;
      }
      ensureSnap();
      state.data.thoughts.push(t);
      have[t.id] = true;
      added++;
    });
    /* ★ 关系：按**端点对**匹配，不按 from>to>type
       原来 key 含类型 —— 云端把「支撑」改成「前提」时 key 变了，
       旧的那条不会被替换，而是两条并存（既是支撑又是前提，读起来自相矛盾）。
       现在：云端有这端点对 → 以云端那条为准（类型听云端的）；
       本地这条在脏集里（改了还没推）→ 保留本地。 */
    const relByEnds = Object.create(null);
    state.data.relations.forEach((r) => { relByEnds[r.from + '>' + r.to] = r; });
    out.data.relations.forEach((r) => {
      const key = r.from + '>' + r.to + '>' + r.type;
      const ends = r.from + '>' + r.to;
      const local = relByEnds[ends];
      if (local) {
        if (dirty && dirty.rels && dirty.rels[local.id]) return;
        if (local.type !== r.type) {
          ensureSnap();
          const li = state.data.relations.indexOf(local);
          if (li >= 0) state.data.relations.splice(li, 1);
          state.data.relations.push(r);
          haveRel[key] = true;
          relReplaced++;
        }
        return;
      }
      if (haveRel[key]) return;
      if (!have[r.from] || !have[r.to]) return;
      ensureSnap();
      state.data.relations.push(r);
      haveRel[key] = true;
      addedRel++;
    });
    if (snapped) touch('import');
    /* 空库时把显示偏好也接过来（seed 里带 density:title 就用 title）。
       已经有数据就尊重用户自己选的，导入不该改他的显示设置 */
    if (wasEmpty) state.data.settings = out.data.settings;
    out.warnings.push('合并：新增 ' + added + ' 条、' + addedRel + ' 条关联' +
      (overwritten ? '，更新 ' + overwritten + ' 条（云端版本更新，本地是旧版）' : '') +
      (relReplaced ? '，替换 ' + relReplaced + ' 条关系（云端改了类型）' : ''));
    return out.warnings;
  }

  /* ============================================================
     体检
     ------------------------------------------------------------
     回答一个问题：**哪些想法现在不能拿来用**。
     全部是派生查询 —— 只读，不改数据、不落盘、不进撤销栈。

     为什么要有这个：310 条里「支撑 / 反驳 / 前提」是 0 条，
     也就是说这堆东西目前没有任何一条写了依据。一份没有依据的思想集，
     读起来是笔记清单，用起来是赌运气。体检就是把这件事实量化出来。
     ============================================================ */
  function uniqIds(arr) {
    const seen = Object.create(null);
    const out = [];
    (arr || []).forEach(function (id) {
      if (!id || seen[id]) return;
      seen[id] = true;
      out.push(id);
    });
    return out;
  }

  const MONTH_MS = 30 * 24 * 3600 * 1000;

  function audit() {
    const all = alive();
    const items = all.filter(function (t) { return t.kind !== 'topic'; });
    const rels = state.data.relations;

    function pick(type) {
      return rels.filter(function (r) { return r.type === type; });
    }
    const supports = pick('supports');
    const contradicts = pick('contradicts');

    const hasGround = Object.create(null);
    const deadGround = [];
    supports.forEach(function (r) {
      const a = state.byId[r.from];
      const b = state.byId[r.to];
      if (!a || !b || a.revoked || b.revoked) return;
      hasGround[r.from] = true;
      hasGround[r.to] = true;
      /* 支撑链一端已弃 = 结论悬空。这是逻辑上真正会出问题的一种 */
      if (a.status === 'dropped' || b.status === 'dropped') {
        deadGround.push(r.from, r.to);
      }
    });

    const clash = [];
    contradicts.forEach(function (r) {
      const a = state.byId[r.from];
      const b = state.byId[r.to];
      if (!a || !b || a.revoked || b.revoked) return;
      /* 两条都还认，却互相冲突 —— 至少一条该降级 */
      if (a.status === 'settled' && b.status === 'settled') clash.push(r.from, r.to);
    });

    const now = Date.now();
    const stale = items.filter(function (t) {
      if (t.status !== 'doubting') return false;
      const at = S.parseTime(t.updated_at);
      return !at || (now - at) > MONTH_MS;
    });

    const noGround = items.filter(function (t) {
      return t.status === 'settled' && !hasGround[t.id];
    });

    const lone = items.filter(function (t) {
      return (state.relOf[t.id] || []).length === 0;
    });

    /* 主题不该被算成「空壳」：它本来就只有名字，正文在条目里 */
    const shell = items.filter(function (t) {
      return !String(t.summary || '').trim() && !String(t.content || '').trim();
    });

    const out = [
      { key: 'dead-ground', level: 'danger', label: '用已弃的想法当依据',
        desc: '「支撑」链上有一端已经标为已弃，这条结论现在是悬空的。',
        ids: uniqIds(deadGround) },
      { key: 'clash', level: 'danger', label: '两条都认可却互相冲突',
        desc: '已定 ↔ 已定 的反驳关系。至少有一条该改成存疑。',
        ids: uniqIds(clash) },
      { key: 'no-ground', level: 'warn', label: '已定却没有依据',
        desc: '标为认可，但没有一条「支撑」关系。要么补依据，要么先把状态降下来。',
        ids: noGround.map(function (t) { return t.id; }) },
      { key: 'stale', level: 'info', label: '存疑超过 30 天没动',
        desc: '放着不动等于已弃。要么给个结论，要么明确标成已弃。',
        ids: stale.map(function (t) { return t.id; }) },
      { key: 'lone', level: 'info', label: '一条关联都没有',
        desc: '不属于任何主题，也没连到别的想法。多半是随手记的。',
        ids: lone.map(function (t) { return t.id; }) },
      { key: 'shell', level: 'info', label: '只有标题，没有摘要和正文',
        desc: '画布上只剩一行字，核对的时候看不出它在说什么。要么补一句，要么清掉。',
        ids: shell.map(function (t) { return t.id; }) }
    ];

    const rank = { danger: 0, warn: 1, info: 2 };
    out.forEach(function (c) { c.count = c.ids.length; });
    out.sort(function (a, b) { return (rank[a.level] - rank[b.level]) || (b.count - a.count); });
    return out;
  }

  /* ---------- 统计 ---------- */
  function stats() {
    const list = alive();
    const rels = state.data.relations;
    let isolated = 0;
    list.forEach((t) => { if (degree(t.id) === 0) isolated++; });
    return {
      thoughts: list.length,
      relations: rels.length,
      revoked: state.data.thoughts.length - list.length,
      isolated: isolated,
      settled: list.filter((t) => t.status === 'settled').length,
      doubting: list.filter((t) => t.status === 'doubting').length,
      dropped: list.filter((t) => t.status === 'dropped').length,
      /* 2026-12-04 加：AI 写的待审条目。数字为 0 时不显示，不为 0 要显眼 —— */
      pending: list.filter((t) => t.status === 'pending').length,
      /* 「依据」是这个应用的立身之本，单独数一下。0 就是 0，不粉饰 */
      grounds: rels.filter((r) => r.type === 'supports').length,
      clashes: rels.filter((r) => r.type === 'contradicts').length
    };
  }

  function exportData() {
    return JSON.parse(JSON.stringify(state.data));
  }

  /* ---------- 启动时兜底 ---------- */
  window.addEventListener('beforeunload', function () {
    if (state.dirty) saveNow();
  });

  TS.Store = {
    state: state,
    load: load, saveNow: saveNow,
    loadDirty: loadDirty, saveDirty: saveDirty, clearDirty: clearDirty, dropDirty: dropDirty,
    get dirty() { return dirty; },
    loadView: loadView, saveView: saveView,
    get saveError() { return saveError; },
    subscribe: subscribe,
    snap: snap, undo: undo, redo: redo, canUndo: canUndo, canRedo: canRedo, clearHistory: clearHistory,
    get: get, relsOf: relsOf, degree: degree, alive: alive, findTitle: findTitle,
    relationExists: relationExists,
    addThought: addThought, updateThought: updateThought,
    updateThoughtLive: updateThoughtLive, commitThought: commitThought,
    moveThought: moveThought, snapMove: snapMove,
    setScene: setScene, setStatus: setStatus,
    revokeThought: revokeThought, restoreThought: restoreThought, purgeThought: purgeThought,
    setSceneMany: setSceneMany, setStatusMany: setStatusMany,
    revokeMany: revokeMany, restoreMany: restoreMany,
    beginMoveMany: beginMoveMany, moveManyTo: moveManyTo, endMoveMany: endMoveMany,
    assignTopicMany: assignTopicMany, arrangeGrid: arrangeGrid, arrangeByScene: arrangeByScene, weightOf: weightOf,
    addRelation: addRelation, updateRelation: updateRelation, removeRelation: removeRelation,
    setSetting: setSetting, replaceAll: replaceAll, mergeAll: mergeAll,
    audit: audit,
    stats: stats, exportData: exportData
  };
})();
