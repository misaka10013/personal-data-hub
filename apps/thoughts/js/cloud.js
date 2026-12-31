/* ============================================================
   思想集 · 云端通道（2026-12-04 加）
   ------------------------------------------------------------
   解决的是这样一个断点：
     以前 AI 写了东西，网页看不到 —— 因为网页的真相是 localStorage，
     那是每台浏览器各自私有的副本，云函数写得进去、网页读不出来。

   本轮的边界（刻意收窄）：
     · 只做**拉**：把库里的东西并进本地。不把本地改动推回库。
     · 合并是「同 id 跳过、新 id 追加」（复用 Store.mergeAll）——
       这条规则的关键在于**它永远不会删你本地的东西**。
       AI 新建的待审条目会冒出来，你在画布上改过的位置和状态原样保留。
     · 为什么不推：本地已有一批没进库的改动，一旦允许推，两边同时写
       就得处理冲突合并，那是下一轮的事。现在宁可只看到一半，
       也不要出现「同步一下，少了 20 条」。

   鉴权：博客主密码 → /auth/login 换 token（存 localStorage，可随时吊销）。
   密码本身不落地。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  const BASE = 'https://YOUR-ENV-ID.ap-shanghai.app.tcloudbase.com/api';
  const TK = 'misaka.thoughts.token.v1';
  const LAST = 'misaka.thoughts.sync.v1';

  let busy = false;
  let lastResult = '';   /* '' 没同步过 | 'ok' 成功 | 'fail' 失败 */

  /* ---------- 状态广播 ----------
     网页原来有个硬伤：改完自动推、推成功推失败，页面上一个字都没有。
     用户只能靠「刷新看看数据还在不在」来猜，猜错一次就不敢再信这个库。
     这里只做通知，不碰数据。 */
  const stateSubs = [];
  function onState(fn) { stateSubs.push(fn); }
  function emit() {
    stateSubs.forEach(function (fn) {
      try { fn(); } catch (e) { /* UI 出错不能影响同步本身 */ }
    });
  }
  function dirtyCount() {
    const d = TS.Store && TS.Store.dirty;
    if (!d) return 0;
    return Object.keys(d.thoughts || {}).length + Object.keys(d.rels || {}).length +
           Object.keys(d.deadRels || {}).length + Object.keys(d.purged || {}).length;
  }

  function token() {
    try { return localStorage.getItem(TK) || ''; } catch (e) { return ''; }
  }
  function setToken(t) {
    try {
      if (t) localStorage.setItem(TK, t);
      else localStorage.removeItem(TK);
    } catch (e) { /* 隐私模式下写不了，不致命 —— 只是下次要重新登录 */ }
  }
  function lastAt() {
    try { return localStorage.getItem(LAST) || ''; } catch (e) { return ''; }
  }
  function setLast(v) {
    try { localStorage.setItem(LAST, v); } catch (e) { /* 同上 */ }
  }

  async function req(path, opt) {
    const o = opt || {};
    const h = { 'Content-Type': 'application/json' };
    const t = token();
    if (t) h.Authorization = 'Bearer ' + t;
    let r;
    try {
      r = await fetch(BASE + path, { method: o.method || 'GET', headers: h, body: o.body });
    } catch (e) {
      return { status: 0, json: null, netError: String((e && e.message) || e) };
    }
    let j = null;
    try { j = await r.json(); } catch (e) { j = null; }
    return { status: r.status, json: j };
  }

  async function login() {
    const pwd = await TS.Prompt({
      title: '登录博客',
      text: '输入主密码才能读云端的思想集。密码不会保存，只保存登录凭证。',
      placeholder: '主密码',
      okText: '登录'
    });
    if (!pwd) return false;
    const r = await req('/auth/login', { method: 'POST', body: JSON.stringify({ password: pwd }) });
    if (r.netError) {
      TS.Toast.show('连不上服务器：' + r.netError, 4000);
      return false;
    }
    if (r.status !== 200 || !r.json || !r.json.token) {
      TS.Toast.show((r.json && r.json.msg) || '登录失败（' + r.status + '）', 3500);
      return false;
    }
    setToken(r.json.token);
    return true;
  }

  /* 401 时清掉过期 token 并重登一次 —— 只重试一次，
     否则密码错了会变成两次弹窗 + 两次失败提示。 */
  async function fetchTree() {
    if (!token() && !(await login())) return null;
    let r = await req('/thoughts/tree');
    if (r.status === 401) {
      setToken('');
      if (!(await login())) return null;
      r = await req('/thoughts/tree');
    }
    if (r.netError) { TS.Toast.show('连不上服务器：' + r.netError, 4000); return null; }
    if (r.status === 401) { TS.Toast.show('登录已失效，请重试', 3000); return null; }
    if (r.status !== 200 || !r.json || !r.json.ok) {
      TS.Toast.show('读云端失败：' + ((r.json && (r.json.msg || r.json.message)) || r.status), 4000);
      return null;
    }
    return r.json;
  }

  /**
   * 从云端拉一次，合并进本地。
   * @param {{quiet?:boolean, silent?:boolean}} opt
   */
  /* ---------- 推：把本地改过的推回云端（2026-12-04 加） ----------
     只推改过的，不推全量 —— 311 条全推一次 100KB+，每次同步都推一遍不可接受。
     ★ 推的内容四样：
       thoughts  改过的条目（带 updated_at —— 云端靠它判新旧）
       rels      新加/改过的关系
       deadRels  删掉的关系的墓碑（关系没有时间戳，不留记号会被同步复活）
       purged    彻底删除的条目（云端真删，连同关系边）
     ★ 推失败**不清脏集** —— 下次同步再推，别把改动弄丢了。 */
  async function pushDirty() {
    const d = TS.Store.dirty;
    if (!d) return null;
    const thoughts = [];
    Object.keys(d.thoughts || {}).forEach(function (id) {
      const t = TS.Store.get(id);
      if (!t) return;
      thoughts.push({
        id: t.id, title: t.title, summary: t.summary, content: t.content,
        status: t.status, kind: t.kind, scene: t.scene || '', tags: t.tags || [],
        revoked: t.revoked === true,
        layout: { x: t.layout.x, y: t.layout.y, color: t.layout.color },
        updated_at: t.updated_at
      });
    });
    const rels = [];
    Object.keys(d.rels || {}).forEach(function (rid) {
      const r = TS.Store.state.data.relations.filter(function (x) { return x.id === rid; })[0];
      if (!r) return;
      rels.push({ from: r.from, to: r.to, type: r.type, note: r.note });
    });
    const deadRels = Object.keys(d.deadRels || {}).map(function (k) {
      const p = k.split('>');
      return { from: p[0], to: p[1], type: p[2] };
    });
    const purged = Object.keys(d.purged || {});
    if (!thoughts.length && !rels.length && !deadRels.length && !purged.length) return null;

    const r = await req('/thoughts/push', {
      method: 'POST',
      body: JSON.stringify({ thoughts: thoughts, rels: rels, deadRels: deadRels, purged: purged })
    });
    if (r.netError) { TS.Toast.show('推回云端失败：' + r.netError, 4000); return { failed: true }; }
    if (r.status === 401) {
      setToken('');
      TS.Toast.show('登录已失效，云端改动没推上去（下次同步会再试）', 4000);
      return { failed: true };
    }
    if (r.status !== 200 || !r.json || !r.json.ok) {
      TS.Toast.show('推回云端失败：' + ((r.json && (r.json.msg || r.json.message)) || r.status), 4000);
      return { failed: true };
    }
    return r.json;
  }

  async function sync(opt) {
    if (busy) return null;
    const o = opt || {};
    if (!TS.Store || !TS.Store.replaceAll) { TS.Toast.show('store 还没准备好', 2500); return null; }

    busy = true;
    emit();
    let ok = false;
    try {
      /* ---- 1. 先推本地改动 ---- */
      const pushed = await pushDirty();

      /* ---- 2. 再拉云端 ---- */
      const tree = await fetchTree();
      if (!tree) return null;

      const payload = {
        schema: tree.schema || 'thoughts/1',
        thoughts: tree.thoughts || [],
        relations: tree.relations || [],
        settings: tree.settings || {}
      };

      /* ★ 云端是唯一真相：**全量替换**，不做合并。
         之前那一整套「后写胜出 + 覆盖哪些 id + 关系按端点对匹配 + 墓碑」
         是因为把本地也当成了真相。两边都是真相才需要那么麻烦地合 ——
         现在只有云端是真相，直接换掉就完了。 */
      const seenBefore = Object.create(null);
      TS.Store.state.data.thoughts.forEach(function (t) { seenBefore[t.id] = true; });
      const before = TS.Store.state.data.thoughts.length;
      const warnings = TS.Store.replaceAll(payload);
      const after = TS.Store.state.data.thoughts.length;
      const addedIds = TS.Store.state.data.thoughts
        .filter(function (t) { return !seenBefore[t.id]; })
        .map(function (t) { return t.id; });

      /* ---- 3. 清脏 ----
         推成功 → 全清；被云端拒的（云端版本更新）→ 从脏集里拿掉：
         那些改动的最终裁决权在云端，本地已经换成云端版了，
         留着下次还会再推一遍、再被拒一遍。 */
      if (pushed && !pushed.failed) {
        const rejected = (pushed.skipped || []).map(function (x) { return x.id; }).filter(Boolean);
        if (rejected.length) TS.Store.dropDirty(rejected);
        else TS.Store.clearDirty();
      }

      const pending = (payload.thoughts || []).filter(function (t) { return t.status === 'pending'; });
      setLast(new Date().toISOString());

      if (!o.silent) {
        const addedN = after - before;
        const pushedN = pushed && pushed.applied
          ? (pushed.applied.thoughts || 0) + (pushed.applied.rels || 0) +
            (pushed.applied.deadRels || 0) + (pushed.applied.purged || 0)
          : 0;
        const skippedN = pushed && pushed.skipped ? pushed.skipped.length : 0;
        let msg = '已与云端同步：' + (after || 0) + ' 条';
        if (pushedN) msg += '，推上去 ' + pushedN + ' 处改动';
        if (pending.length) msg += '，待审 ' + pending.length + ' 条';
        if (skippedN) msg += '；' + skippedN + ' 处云端已有更新版本，以云端为准';
        TS.Toast.show(msg, 4000);
      }
      /* warnings 里本来有一句「合并：新增 X 条」，太技术，这里不再单独弹 */
      /* 拉下来了但改动没推上去，对用户来说仍然是「没同步完」 */
      ok = !(pushed && pushed.failed);
      return {
        added: after - before,
        addedIds: addedIds,
        pending: pending.length,
        warnings: warnings,
        source: tree.source,
        pushed: pushed
      };
    } finally {
      busy = false;
      lastResult = ok ? 'ok' : 'fail';
      emit();
    }
  }

  /* ---------- 更正申请：AI 提的，人裁决（2026-12-04 加） ----------
     AI 发现关系挂错了不能自己改（权限收窄了），只能提一条申请：
     「这条要改成什么样、为什么」。这里拉下来给人看。 */
  async function listAmends() {
    if (!token() && !(await login())) return null;
    const r = await req('/thoughts/amends', { method: 'POST', body: JSON.stringify({ action: 'list' }) });
    if (r.netError) { TS.Toast.show('连不上服务器：' + r.netError, 3500); return null; }
    if (r.status === 401) { setToken(''); TS.Toast.show('登录已失效', 3000); return null; }
    if (r.status !== 200 || !r.json || !r.json.ok) {
      TS.Toast.show('读更正申请失败：' + ((r.json && (r.json.msg || r.json.message)) || r.status), 3500);
      return null;
    }
    return r.json.pending || [];
  }

  /* 裁决：apply = 真的执行（删/改类型/反向/改正文）；reject = 忽略 */
  async function decideAmend(id, decision, note) {
    if (!token() && !(await login())) return null;
    const r = await req('/thoughts/amends', {
      method: 'POST',
      body: JSON.stringify({ action: 'decide', id: id, decision: decision, note: note || '' })
    });
    if (r.netError) { TS.Toast.show('连不上服务器：' + r.netError, 3500); return null; }
    if (r.status !== 200 || !r.json || !r.json.ok) {
      TS.Toast.show('裁决失败：' + ((r.json && (r.json.msg || r.json.message)) || r.status), 3500);
      return null;
    }
    TS.Toast.show(r.json.msg || (decision === 'apply' ? '已采纳' : '已忽略'), 3000);
    return r.json;
  }

  function status() {
    return {
      loggedIn: !!token(),
      lastAt: lastAt(),
      pending: dirtyCount(),   /* 还有几处改动没上去 */
      syncing: busy,
      result: lastResult
    };
  }

  TS.Cloud = {
    sync: sync,
    pushDirty: pushDirty,
    listAmends: listAmends,
    decideAmend: decideAmend,
    login: login,
    logout: function () { setToken(''); lastResult = ''; emit(); TS.Toast.show('已退出云端账号', 2500); },
    status: status,
    onState: onState,
    emit: emit
  };
})();
