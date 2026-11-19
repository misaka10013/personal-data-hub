/* =========================================================
 * 语音记录（voicelog）· 后端（2026-11-07 加）
 * ---------------------------------------------------------
 * 挂在 api 云函数上，由 index.js 用**惰性 require** 加载：
 *     function vlLib() { return require('./vl.js')(ctx); }
 *
 * ★ 为什么独立成文件 + 惰性加载（抄 learn.js / todo.js 的同一套理由）
 *   部署是**整包替换**。若本文件在加载期抛错（少括号、require 不到依赖），
 *   整个云函数起不来，博客的媒体/地图/时间记录/学习库会跟着一起挂。
 *   惰性 require 把加载推到「第一次访问 /vl/* 时」，加载失败只影响那一条请求。
 *
 * ★ 职责边界：只做「存文字 + 吐出文字 + 调模型给建议」，**不碰音频**
 *   音频永远留在手机上，云端只有文字。这是产品前提，不是实现选择。
 *
 * ★ 读通道与站点共用一份 token（2026-11-07 修正，之前是独立一份）
 *   vl_writetoken/app  → /vl/sync、/vl/delete、/vl/proofread（写 + 花钱）
 *   只读               → /ai/voicelog，**接受站点统一的 tl_readtoken/ai**，
 *                        同时兼容旧的 vl_readtoken/ai（不破坏已发出的地址）
 *
 *   为什么要合并：分开的实际代价是「外部 AI 从 /api/ai 目录拿到的地址必然 401，
 *   必须由人再手工补一份 token 才能读」。而收益只是「拿到站点读 token 的人
 *   读不到语音记录」—— 可这个 token 本来就只发给自己接入的 AI，
 *   且目录页一旦列出这个数据集，它的存在就已经公开了。所以隔离是假隔离，
 *   代价却是每次接入都要人多做一步。写 token 仍然独立：它能删能覆盖，必须分开。
 *
 * ★ 为什么「按会话一文档」而不是「按天一文档」
 *   时间记录是一天一文档（segs 密铺，天然整体）。语音记录不是：
 *   一个会话随时可能被编辑（改文字、改说话人），而一天可能有几十轮。
 *   按天一文档的话，改一句话要把整天的几千句重新写一遍，冲突面大、
 *   写放大严重，且一次失败整天作废。按会话切开后：改哪轮推哪轮。
 * ========================================================= */
'use strict';

const COLL_SESSIONS = 'vl_sessions';   // 一会话一文档，_id = 'vl_' + sid
const COLL_META = 'vl_meta';           // 单文档 meta：配置与提示词偏好
const COLL_WRITETOKEN = 'vl_writetoken'; // 单文档 app
const COLL_READTOKEN = 'vl_readtoken';   // 单文档 ai（旧凭据，兼容保留）
/* 站点统一只读 token。语音记录与时间记录共用这一份 —— 理由见文件头。
   轮换它会对所有只读数据集同时生效，不需要再来这里改一次。 */
const SITE_READ_COLL = 'tl_readtoken';
const SITE_READ_DOC = 'ai';
const META_ID = 'meta';

/* ⚠️ 单次同步的会话数上限。App 侧本来就按批推，这里再卡一道：
   一次塞几百个会话会让云函数在 DB 往返上超时（默认 20s），
   而超时后 App 不知道哪些写成功了 —— 那是最难收拾的状态。 */
const MAX_SESSIONS_PER_SYNC = 20;
/* 单个会话的句子数上限。一天有效语音按 2 小时、每句 5 秒算约 1440 句，
   2000 给了余量；再大的就不像「一次对话」了，多半是客户端算错了。 */
const MAX_ITEMS_PER_SESSION = 2000;
/* 单句文字上限。ASR 一句话不会超过这个长度；超了说明传错东西了。 */
const MAX_TEXT_LEN = 2000;
/* 单会话总字符上限（防 16MB 文档限制）。2000 句 × 平均 30 字 ≈ 60KB，
     给到 400KB 已经很宽松。
   ⚠️ 但这是**数据库侧**的保护，不是实际能到达的上限：腾讯云 HTTP 访问服务在网关层
   就把请求体卡在 102,400 字节（2026-11-08 实测：102,340 通过 / 102,940 返回 413
   `EXCEED_MAX_PAYLOAD_SIZE`）。也就是说 >100KB 的请求根本到不了这个函数，
   这里的校验形同虚设。客户端必须按字节分批（见 App 侧 SyncManager.MAX_BODY_BYTES）。 */
const MAX_CHARS_PER_SESSION = 400000;
/* 单次校对最多送多少句给模型。
   ⚠️ 2026-11-09 从 40 改成 2000（= MAX_ITEMS_PER_SESSION）。
   原因是架构变了：现在**整篇一次送**，不再由客户端切 8 句一批串行 28 批。
   旧的 40 句上限是「同步请求必须在 60s 内返回」的产物 —— 而现在的校对跑在
   后台异步任务里（见 proofread 的注释），不受单次 HTTP 时长约束，
   批大小不该再为了迁就超时而牺牲全局上下文。
   保留这个上限只是为了挡住「客户端算错了把几万句怼上来」的误用。 */
const MAX_PROOFREAD_ITEMS = 2000;
/* 单次校对的**总字符**上限。整篇 1 万字 ≈ 1.3 万 token，200k 字符留足余量；
   超了说明不是「一次对话」，而是有人把整个库推上来了。 */
const MAX_PROOFREAD_CHARS = 200000;
/* 异步校对任务集合。一会话一任务，任务文档里直接存 suggestions
   （221 句 × 30 条建议 ≈ 6KB，远小于 16MB 文档上限，不值得再拆表）。 */
const COLL_TASKS = 'vl_tasks';
/* 默认模型。个人版**不能自定义/新增模型**（UpdateAIModel 会被套餐挡掉，
   实测报「当前环境的套餐不支持，请升级到标准版及以上」），只能用环境里已启用的那几个。
   2026-11-07 实测这三个：
     hy3         → 3 句就 15.4s 撞网关超时，不可用
     hy-mt2-lite → 1.0s，但它是**翻译模型**，会把整段话重写，完全不能校对
     hy4         → 可用，8~14s
   所以默认 hy4。模型名存在 vl_meta.model，换模型不用改代码。 */
const DEFAULT_MODEL = 'hy4';
const DEFAULT_GROUP = 'cloudbase';

module.exports = function createVlLib(ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const parseBody = ctx.parseBody;
  const readDoc = ctx.readDoc;
  const upsertDoc = ctx.upsertDoc;
  const bearer = ctx.bearer;
  const safeEqual = ctx.safeEqual;
  const aiQ = ctx.aiQ;
  const shiftDate = ctx.shiftDate;
  const isDateStr = ctx.isDateStr;
  const shDateStr = ctx.shDateStr;
  const clientIp = ctx.clientIp;

  /* =========================================================
   * 鉴权
   * ---------------------------------------------------------
   * ⚠️ 刻意不区分「没 token」和「token 错」—— 不给探测者任何信息。
   * ⚠️ token 最短长度沿用主站约定：太短的 token 等于没有 token。
   * ========================================================= */
  const MIN_TOKEN_LEN = 16;

  /** 写通道 token 可来自 query / Authorization / body.token 三处（App 侧三处都方便） */
  function writeTokenFrom(event, headers) {
    const q = aiQ(event);
    const t = String((q && (q.token || q.t)) || '').trim();
    if (t) return t;
    const b = bearer(headers);
    if (b) return b;
    let body = {};
    try { body = parseBody(event) || {}; } catch (e) { body = {}; }
    return String(body.token || '').trim();
  }

  async function tokenMatches(coll, id, got) {
    if (!got || got.length < MIN_TOKEN_LEN) return false;
    let doc = null;
    try { doc = await readDoc(coll, id); } catch (e) { doc = null; }
    const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
    if (!want || want.length < MIN_TOKEN_LEN) return false;
    return safeEqual(got, want);
  }

  /** 写通道（同步 / 删除 / 校对） */
  async function requireWrite(event, headers) {
    return await tokenMatches(COLL_WRITETOKEN, 'app', writeTokenFrom(event, headers));
  }

  /** 只读通道（给 AI / 网页读）—— 只允许从 query 取，不给 Authorization 头，
      因为这条地址本来就要被贴进提示词，用 URL token 最顺手。
      站点统一 token 优先（这样 /api/ai 目录拼出来的地址能直接用），
      旧的 vl_readtoken 作为兼容通道保留。 */
  async function requireRead(event, headers) {
    const q = aiQ(event) || {};
    const t = String(q.token || q.t || '').trim();
    const got = t || bearer(headers);
    if (await tokenMatches(SITE_READ_COLL, SITE_READ_DOC, got)) return true;
    return await tokenMatches(COLL_READTOKEN, 'ai', got);
  }

  function unauthorized() {
    return fail(401, '未授权。请确认 token 正确（只读用站点统一的只读 token，写通道用 vl_writetoken/app）');
  }

  /* =========================================================
   * 工具
   * ========================================================= */
  function readBody(event) {
    try { return parseBody(event) || {}; } catch (e) { return {}; }
  }

  /** 绝对毫秒 → "HH:MM"（北京时间）。云函数跑在 UTC，必须显式 +8。 */
  function hhmm(ms) {
    const n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    const d = new Date(n + 8 * 3600 * 1000);
    return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0');
  }

  /** 绝对毫秒 → "YYYY-MM-DD"（北京时间） */
  function dateOf(ms) {
    const n = Number(ms);
    if (!isFinite(n) || n <= 0) return '';
    return new Date(n + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  /* 编辑距离（Levenshtein，两行滚动数组）。
     用途只有一个：判断模型改动幅度 —— 改得越多越可能是它在脑补，
     这类建议默认不该被批量应用。中文按字符算即可，不需要分词。 */
  function editRatio(a, b) {
    const s = String(a || '');
    const t = String(b || '');
    if (!s.length && !t.length) return 0;
    if (!s.length || !t.length) return 1;
    const m = s.length;
    const n = t.length;
    let prev = new Array(n + 1);
    let cur = new Array(n + 1);
    for (let j = 0; j <= n; j++) prev[j] = j;
    for (let i = 1; i <= m; i++) {
      cur[0] = i;
      for (let j = 1; j <= n; j++) {
        const cost = s.charCodeAt(i - 1) === t.charCodeAt(j - 1) ? 0 : 1;
        cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      }
      const tmp = prev; prev = cur; cur = tmp;
    }
    return prev[n] / Math.max(m, n);
  }

  /* =========================================================
   * 校验：会话载荷
   * ---------------------------------------------------------
   * ★ 云端是「唯一事实源」，所以校验必须严于客户端。
   *   客户端算错了顶多这一台手机显示乱，云端写坏了所有 AI 读到的都是错的，
   *   而且看起来「挺正常」—— 这种错最难发现。
   * ========================================================= */
  function checkSession(s) {
    if (!s || typeof s !== 'object') return '会话不是对象';
    const sid = String(s.sid || '').trim();
    if (!sid) return 'sid 不能为空';
    if (sid.length > 64) return 'sid 太长（>64）';
    const date = String(s.date || '').trim();
    if (!isDateStr(date)) return 'date 需要 YYYY-MM-DD';
    const startMs = Number(s.startMs);
    const endMs = Number(s.endMs);
    if (!isFinite(startMs) || startMs <= 0) return 'startMs 不合法';
    if (!isFinite(endMs) || endMs < startMs) return 'endMs 不合法';
    /* 未来日不许写：与时间记录同一条规矩（防时钟错乱把数据写到未来） */
    if (date > shiftDate(shDateStr(), 1)) return '不允许写入未来日期：' + date;
    const items = s.items;
    if (!Array.isArray(items)) return 'items 必须是数组';
    if (items.length > MAX_ITEMS_PER_SESSION) {
      return '句子数 ' + items.length + ' 超过上限 ' + MAX_ITEMS_PER_SESSION;
    }
    let chars = 0;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || typeof it !== 'object') return '第 ' + (i + 1) + ' 句不是对象';
      const t = typeof it.t === 'string' ? it.t : '';
      if (!t.trim()) return '第 ' + (i + 1) + ' 句文字为空';
      if (t.length > MAX_TEXT_LEN) return '第 ' + (i + 1) + ' 句超过 ' + MAX_TEXT_LEN + ' 字';
      chars += t.length;
    }
    if (chars > MAX_CHARS_PER_SESSION) {
      return '会话总字数 ' + chars + ' 超过上限 ' + MAX_CHARS_PER_SESSION;
    }
    return '';
  }

  /** 把客户端传来的句子压成云端存储形状（短字段名，省空间也省 AI 的 token） */
  function normItems(items) {
    const out = [];
    for (let i = 0; i < items.length; i++) {
      const it = items[i] || {};
      const t = String(it.t || '').trim();
      if (!t) continue;
      out.push({
        c: Number(it.c) || 0,                 // wallClock 毫秒
        t: t,                                 // 文字
        s: it.s == null ? '' : String(it.s),  // 说话人标签（'' = 未标）
        a: Number(it.a) || 0,                 // speakerAuto：0 未判 / 1 我 / 2 他人
        sc: Number(it.sc) || 0,               // 声纹相似度
        e: it.e ? 1 : 0,                      // 是否被人工编辑过
      });
    }
    return out;
  }

  /* =========================================================
   * 写：同步一个会话
   * ---------------------------------------------------------
   * ★ 冲突策略：updatedAt 大的赢（last-write-wins）。
   *   为什么够用：单用户、单手机。真正会冲突的是「手机 + 未来硬件同步到另一台手机」，
   *   那要上自增 rev 比对 + 人工选择，现在做是过度设计。
   *   但**必须留保护**：客户端时钟回拨、或旧数据被重放时，
   *   updatedAt 比较能挡住「旧覆盖新」——这是最容易发生、也最难察觉的坏账。
   * ========================================================= */
  async function syncOne(s, device) {
    const err = checkSession(s);
    if (err) return { sid: String((s && s.sid) || ''), result: 'invalid', reason: err };

    const sid = String(s.sid).trim();
    const id = 'vl_' + sid;
    let cur = null;
    try { cur = await readDoc(COLL_SESSIONS, id); } catch (e) { cur = null; }

    const incomingAt = Number(s.updatedAt) || 0;
    const curAt = cur ? (Number(cur.updatedAt) || 0) : 0;

    if (cur && incomingAt > 0 && incomingAt <= curAt) {
      return {
        sid: sid, result: 'skipped', reason: 'stale',
        serverUpdatedAt: curAt, rev: Number(cur.rev) || 0,
      };
    }

    /* ★ 删除标记不可被普通同步覆盖。
       否则用户在手机上删掉一段对话，下一次重试同步就把它复活了 ——
       表现为「删了又回来了」，而且看起来很随机，极难解释。
       只有显式 deletedAt:0（恢复）或 /vl/delete 的 restore 能清标记。 */
    if (cur && cur.deletedAt && Number(s.deletedAt) !== 0) {
      return {
        sid: sid, result: 'skipped', reason: 'deleted',
        serverUpdatedAt: curAt, rev: Number(cur.rev) || 0,
      };
    }

    const rev = (Number(cur && cur.rev) || 0) + 1;
    /* ⚠️ 这里**不能**带 _id：upsertDoc 的更新分支走 doc(id).update(data)，
       带 _id 会被服务端拒绝（"不可修改 _id"）。首次 add 时由 upsertDoc 自己补。 */
    const doc = {
      sid: sid,
      date: String(s.date),
      startMs: Number(s.startMs),
      endMs: Number(s.endMs),
      scene: String(s.scene || '').slice(0, 40),
      sceneNote: String(s.sceneNote || '').slice(0, 60),
      items: normItems(s.items),
      n: normItems(s.items).length,
      rev: rev,
      updatedAt: incomingAt || Date.now(),
      device: String(device || '').slice(0, 64),
      syncedAt: Date.now(),
      src: 'phone',
    };
    /* 恢复：客户端显式传 deletedAt:0 才清标记（普通同步不带这个字段，标记保持） */
    if (cur && cur.deletedAt && Number(s.deletedAt) === 0) doc.deletedAt = 0;
    await upsertDoc(COLL_SESSIONS, id, doc);
    return { sid: sid, result: cur ? 'updated' : 'created', rev: rev };
  }

  /* =========================================================
   * POST /vl/sync
   * ---------------------------------------------------------
   * body: { sessions: [ {...}, ... ], device?, token? }
   * 或者单个：{ sid, date, startMs, endMs, scene, sceneNote, items, updatedAt }
   *
   * 返回逐条结果 —— **不能只回一个 ok**：20 个会话里可能有 18 个成功、
   * 2 个因为校验失败被拒。App 要把成功的标成已同步、失败的留着重试，
   * 所以必须逐条给结论。
   * ========================================================= */
  async function sync(event, headers) {
    if (!(await requireWrite(event, headers))) return unauthorized();
    const body = readBody(event);

    /* 空 body = 自描述（配好地址和 token 后点「测试连接」用）。
       ⚠️ 只描述能力，不回任何数据 —— 写 token 泄露不该顺带泄露内容。 */
    const list = Array.isArray(body.sessions) ? body.sessions : (body.sid ? [body] : []);
    if (!list.length) {
      return ok({
        service: 'voicelog-sync',
        hint: 'POST { sessions: [...] } 同步会话。空 body 只做连通性自检。',
        limits: {
          sessionsPerSync: MAX_SESSIONS_PER_SYNC,
          itemsPerSession: MAX_ITEMS_PER_SESSION,
          charsPerSession: MAX_CHARS_PER_SESSION,
        },
      });
    }
    if (list.length > MAX_SESSIONS_PER_SYNC) {
      return fail(400, '单次最多 ' + MAX_SESSIONS_PER_SYNC + ' 个会话，本次 ' + list.length + ' 个。请分批。');
    }

    const device = String(body.device || '').slice(0, 64);
    const results = [];
    for (let i = 0; i < list.length; i++) {
      try {
        results.push(await syncOne(list[i], device));
      } catch (e) {
        results.push({
          sid: String((list[i] && list[i].sid) || ''),
          result: 'error',
          reason: String((e && e.message) || e).slice(0, 200),
        });
      }
    }
    const done = results.filter(function (r) { return r.result === 'created' || r.result === 'updated'; }).length;
    return ok({ results: results, done: done, total: results.length, at: Date.now() });
  }

  /* =========================================================
   * POST /vl/delete
   * ---------------------------------------------------------
   * body: { sids: [...], restore?: true }
   *
   * ★ 软删（只打标记），不做物理删除。理由（来自用户的实际期望）：
   *   「删除」= 我不想让它再出现在对话记录里，不是「我要求你从磁盘上抹掉」。
   *   打标记能撤销误删、能审计「我什么时候删过这条」，成本只是库里多留一行。
   *
   * ★ 但只打标记是**不够**的 —— 读接口必须默认过滤。
   *   否则外部 AI 总结日记时仍会把已删的测试对话算进去，等于没删。
   *   所以：读接口默认不见已删，`?deleted=1` 时才返回并标 `del:1`。
   *
   * ★ `restore:true` 把标记清掉（deletedAt=0），用于「7 天内后悔了」。
   * ========================================================= */
  async function remove(event, headers) {
    if (!(await requireWrite(event, headers))) return unauthorized();
    const body = readBody(event);
    const sids = Array.isArray(body.sids) ? body.sids : (body.sid ? [body.sid] : []);
    if (!sids.length) return fail(400, 'sids 不能为空');
    if (sids.length > 100) return fail(400, '单次最多删除 100 个会话');

    const restore = body.restore === true;
    const at = restore ? 0 : Date.now();
    const results = [];
    for (let i = 0; i < sids.length; i++) {
      const sid = String(sids[i] || '').trim();
      if (!sid) { results.push({ sid: '', result: 'invalid' }); continue; }
      try {
        const cur = await readDoc(COLL_SESSIONS, 'vl_' + sid);
        if (!cur) { results.push({ sid: sid, result: 'missing' }); continue; }
        await db.collection(COLL_SESSIONS).doc('vl_' + sid).update({
          deletedAt: at,
          deletedRev: (Number(cur.deletedRev) || 0) + 1,
          deletedAtWall: at || null,
        });
        results.push({ sid: sid, result: restore ? 'restored' : 'deleted' });
      } catch (e) {
        results.push({ sid: sid, result: 'error', reason: String((e && e.message) || e).slice(0, 120) });
      }
    }
    return ok({ results: results, soft: !restore });
  }

  /* =========================================================
   * GET /ai/voicelog
   * ---------------------------------------------------------
   * 这是**主链路**：用户的其它 AI（日记、周报、复盘助手…）直接读这里拿对话记录。
   *
   * ## 为什么分四层，而不是「给个日期就吐全文」
   * 按 AI 的真实工作流设计，不是按数据库结构设计：
   *   L0  不带参数            → 目录：哪些天有内容、各几轮几句几分钟
   *   L1  ?date=&mode=index   → 当天有哪几轮（不给正文，只给首句钩子）
   *   L2  ?date= / ?sid=      → 正文
   *   L3  ?q=关键词            → 跨天检索，只回命中句 + 前后各 N 句
   *
   * ★ L0 不是可有可无的。AI 想「总结最近一个月」时直接拉正文是 45~150 万汉字，
   *   塞不进任何上下文 —— 它必须先看目录，再自己决定挑哪几天精读。
   *   没有 L0 的话，AI 只能逐天试，试到超时为止。
   *
   * ★ nextUrl 也不是可有可无的。单次明细上限 200 轮，30 天必然超。
   *   只回 truncated:true 等于让 AI 在一半数据缺失的情况下写总结 ——
   *   这种错不会报错，只会让总结少写内容，是最难发现的一种坏账。
   *   所以超限时直接把「下一段该抓哪个 URL」算好给它，它照着抓即可。
   *
   * ★ 字段名保持短（t/sp/x），但完整字段字典在 L0 的 hint 里给出 ——
   *   省 token 和「能被看懂」这两件事可以同时做到。
   *
   * query:
   *   （带 token 即可：token=xxx 只读凭证，可放 URL 里）
   *   days=N                 L0 扫描天数（默认 90，上限 400）
   *   date=YYYY-MM-DD        某一天
   *   from=&to=              区间（默认最近 7 天，明细最多 30 天）
   *   mode=index             只要目录不要正文
   *   sid=xxx                单个会话
   *   q=关键词&ctx=1         检索（ctx = 前后各取几句，默认 1，上限 3）
   *   after=<毫秒>           游标续读（nextUrl 里会自动带上，不用手填）
   *   format=md              返回 Markdown（默认 json）
   * ========================================================= */
  const READ_MAX_DAYS = 30;
  const READ_MAX_SESSIONS = 200;
  /* L0 目录的上限。为什么不是「全库」：一年就是 7000+ 轮，逐页拉要几十次往返。
     90 天 × 每天约 20 轮 = 1800 轮，压到 1200 是**一次请求能承受的上限**；
     要更早的，用 from/to 指定一个区间，别拿目录接口去扫全库。 */
  const OVERVIEW_DEF_DAYS = 90;
  const OVERVIEW_MAX_DAYS = 400;
  const OVERVIEW_MAX_SESSIONS = 1200;
  /* 服务端单次 limit 上限是 1000，这里取 100 是为了单页响应小、失败重试代价低 */
  const OVERVIEW_PAGE = 100;
  const SEARCH_MAX_HITS = 200;

  /** 从请求头还原 api 根地址（用于算 nextUrl，让 AI 不用自己拼） */
  function apiRootOf(headers) {
    const proto = String((headers && headers['x-forwarded-proto']) || 'https').split(',')[0].trim() || 'https';
    const host = String((headers && (headers.host || headers['x-forwarded-host'])) || '').split(',')[0].trim();
    return host ? (proto + '://' + host + '/api') : '';
  }

  /** 取的只读 token（nextUrl 要把它带上，否则 AI 抓下一页会 401） */
  function readTokenOf(event) {
    const q = aiQ(event) || {};
    return String(q.token || q.t || '').trim();
  }

  /** 续读地址：只换 after，其余（from/to/token）原样延续 */
  function nextUrlOf(headers, token, from, to, afterMs) {
    const root = apiRootOf(headers);
    if (!root) return '';
    let u = root + '/ai/voicelog?from=' + from + '&to=' + to + '&after=' + afterMs;
    if (token) u += '&token=' + encodeURIComponent(token);
    return u;
  }

  /**
   * L0 目录：按天聚合「有内容的日子」。
   *
   * 只投影 5 个轻量字段，不拉 items —— 这是它能扫 1200 轮还不慢的原因。
   * 聚合放在 JS 里做而不是用数据库聚合：云开发不支持 group by，
   * 而一年也就几千条，内存聚合的耗时远小于多次往返。
   */
  async function overview(opt) {
    const today = shDateStr();
    const days = Math.min(Math.max(1, Number(opt.days) || OVERVIEW_DEF_DAYS), OVERVIEW_MAX_DAYS);
    const from = shiftDate(today, -(days - 1));
    const proj = { sid: true, date: true, startMs: true, endMs: true, n: true, scene: true, deletedAt: true };

    const seen = Object.create(null);
    const all = [];
    let skip = 0;
    let truncated = false;
    while (true) {
      let page = [];
      try {
        const r = await db.collection(COLL_SESSIONS)
          .where({ date: db.command.gte(from) })
          .field(proj)
          .orderBy('startMs', 'asc')
          .skip(skip).limit(OVERVIEW_PAGE).get();
        page = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
      } catch (e) {
        /* 索引缺失时 orderBy 会失败；目录只做聚合、最终按日期在 JS 里排序，
           所以降级成无排序分页完全不影响正确性（靠 sid 去重防重复）。 */
        const r2 = await db.collection(COLL_SESSIONS)
          .where({ date: db.command.gte(from) })
          .field(proj)
          .skip(skip).limit(OVERVIEW_PAGE).get();
        page = Array.isArray(r2.data) ? r2.data : (r2.data ? [r2.data] : []);
      }
      for (let i = 0; i < page.length; i++) {
        /* 已软删的不计入目录 —— 否则「哪天有数据」会把删掉的日子也算上，
           AI 照着目录去精读，读回来是空的（或按 ?deleted=1 才有内容），很费解。 */
        if (!opt.includeDeleted && page[i].deletedAt) continue;
        const sid = String(page[i].sid || '');
        if (sid && seen[sid]) continue;
        if (sid) seen[sid] = 1;
        all.push(page[i]);
      }
      if (page.length < OVERVIEW_PAGE) break;
      if (all.length >= OVERVIEW_MAX_SESSIONS) { truncated = true; break; }
      skip += OVERVIEW_PAGE;
    }

    const map = Object.create(null);
    for (let i = 0; i < all.length; i++) {
      const d = all[i];
      const k = String(d.date || '');
      if (!k) continue;
      let o = map[k];
      if (!o) { o = map[k] = { date: k, sessions: 0, items: 0, ms: 0, scenes: [] }; }
      o.sessions += 1;
      o.items += Number(d.n) || 0;
      o.ms += Math.max(0, (Number(d.endMs) || 0) - (Number(d.startMs) || 0));
      const sc = String(d.scene || '').trim();
      if (sc && o.scenes.indexOf(sc) < 0 && o.scenes.length < 5) o.scenes.push(sc);
    }

    const list = Object.keys(map).sort().reverse().map(function (k) {
      const o = map[k];
      return {
        date: o.date,
        sessions: o.sessions,
        items: o.items,
        minutes: Math.round(o.ms / 60000),
        scenes: o.scenes,
      };
    });
    const totalItems = list.reduce(function (a, d) { return a + d.items; }, 0);
    return {
      scannedDays: days,
      from: from,
      to: today,
      daysWithData: list.length,
      sessions: all.length,
      items: totalItems,
      truncated: truncated,
      days: list,
      fieldDict: {
        /* ⚠️ 会话层的 e 是「结束时刻」，句子层的 ed 是「是否改过」。
           这两个**必须用不同的名字**：v1 里都叫 e，一个是 HH:MM 一个是 0/1，
            AI 拿到会直接把「21:35」当成「改过」——这种歧义不报错，只会让总结串味。 */
        sid: '会话 id，配合 ?sid= 取单轮全文',
        s: '会话开始时刻 HH:MM',
        e: '会话结束时刻 HH:MM',
        n: '该轮句数',
        scene: '场景=当时在做的事（来自时间记录 App，可能为空）',
        t: '句子时刻 HH:MM',
        sp: '说话人；空串=未标注',
        x: '转写文字',
        ed: '1=这句被人工改过',
        del: '1=用户已删除这条会话。默认不出现；看到它就说明你带了 ?deleted=1，'
          + '这类内容**不要**写进总结或日记，除非用户明确要你复盘已删内容',
        minutes: '该天累计监听时长（含静音，不是有效人声时长）',
      },
      hint: '按天精读：?date=YYYY-MM-DD&format=md；只要目录：?date=&mode=index；' +
        '检索：?q=关键词&from=&to=；单轮：?sid=；已删内容：所有读法加 &deleted=1（默认不给）',
    };
  }

  async function querySessions(opt) {
    const coll = db.collection(COLL_SESSIONS);
    let q = coll;
    if (opt.sid) {
      q = q.where({ sid: opt.sid });
    } else if (opt.date) {
      /* ⚠️ date 分支也必须认 after。虽然 nextUrl 里给的是 from/to 形式，
         但 AI 完全可能自己手拼 ?date=X&after=Y；不认的话它会一直拿到同一页，
         表现为「一直读同一天，永远读不完」—— 是死循环而不是报错。 */
      const cond = { date: opt.date };
      if (opt.afterMs > 0) cond.startMs = db.command.gt(opt.afterMs);
      q = q.where(cond);
    } else {
      const cond = { date: db.command.gte(opt.from).and(db.command.lte(opt.to)) };
      /* after = 游标续读。用 startMs 而不是 skip：同步可能正在往同一天里追加
         新会话，skip 分页会错位（漏读或重读），而 startMs 单调递增，天然免疫。 */
      if (opt.afterMs > 0) cond.startMs = db.command.gt(opt.afterMs);
      q = q.where(cond);
    }
    const r = await q.orderBy('startMs', 'asc').limit(READ_MAX_SESSIONS).get();
    const rows = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
    /* ★ 已删除过滤放在内存里，不放 where 条件。
       原因：软删是后加的字段，此前写入的文档根本没有 deletedAt；
       where({deletedAt: 0}) 会把这些旧文档全部漏掉 —— 表现为「历史记录凭空消失」，
       而且不会报错。内存过滤每页最多 200 条，代价可忽略。
       副作用是单页返回条目可能不足 200（被删的占掉了名额），
       分页仍靠 startMs 游标推进，不会漏读。 */
    if (opt.includeDeleted) return rows;
    return rows.filter(function (d) { return !d.deletedAt; });
  }

  async function coverage() {
    let from = null;
    let to = null;
    try {
      const a = await db.collection(COLL_SESSIONS).orderBy('date', 'asc').limit(1).get();
      from = (a.data && a.data[0] && a.data[0].date) || null;
      const b = await db.collection(COLL_SESSIONS).orderBy('date', 'desc').limit(1).get();
      to = (b.data && b.data[0] && b.data[0].date) || null;
    } catch (e) { /* 空库 */ }
    return { from: from, to: to };
  }

  function itemView(it) {
    return {
      t: hhmm(it.c),            // 时刻 HH:MM
      sp: it.s || '',           // 说话人（'' = 未标）
      x: it.t,                  // 文字
      ed: it.e || 0,            // 是否人工改过（1=改过）
    };
  }

  /**
   * 会话视图。
   *
   * [withItems]=false 时只给「有哪几轮」+ 首句钩子，用于 L1 目录 ——
   * 让 AI 先看规模再决定精读哪一轮，而不是一上来就被整天的正文淹没。
   *
   * ⚠️ 会话层的 `e` 是**结束时刻**，句子层的 `ed` 是**是否改过**。
   *    这两个必须用不同的名字：都叫 e 的话，AI 会把「21:35」读成「改过」。
   */
  function sessionView(d, withItems) {
    const items = Array.isArray(d.items) ? d.items : [];
    const o = {
      sid: d.sid,
      s: hhmm(d.startMs),
      e: hhmm(d.endMs),
      scene: d.scene || '',     // 来自时间记录的事项名（可选，非每个用户都有）
      sceneNote: d.sceneNote || '',
      n: items.length,
    };
    /* 只有 ?deleted=1 时已删会话才会走到这里，所以这个字段自带开关语义：
       没看到 del 就是「正常」，看到 del:1 就是「用户已删除，别拿它当事实」。 */
    if (d.deletedAt) o.del = 1;
    if (withItems === false) {
      o.first = items.length ? String(items[0].t || '').slice(0, 40) : '';
    } else {
      o.items = items.map(itemView);
    }
    return o;
  }

  function toMarkdown(head, list) {
    const lines = [];
    lines.push('# ' + head.title);
    if (head.meta) lines.push('');
    if (head.meta) lines.push(head.meta);
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      lines.push('');
      const range = s.s && s.e ? s.s + '–' + s.e : '';
      const scene = s.scene ? ' ｜场景：' + s.scene + (s.sceneNote ? '（' + s.sceneNote + '）' : '') : '';
      lines.push('## ' + range + scene + (s.del ? ' ｜**已删除**' : ''));
      const its = Array.isArray(s.items) ? s.items : [];
      for (let j = 0; j < its.length; j++) {
        const it = its[j];
        lines.push('- **' + it.t + '** ' + (it.sp ? it.sp + '：' : '') + it.x);
      }
      /* L1 目录模式没有正文，但要给一个能判断「值不值得读」的钩子 */
      if (!its.length && s.first) {
        lines.push('- （' + s.n + ' 句）首句：' + s.first + '　→ 取全文 `?sid=' + s.sid + '&format=md`');
      }
    }
    return lines.join('\n');
  }

  /** L0 目录的 md：用表格，让 AI 一眼看出「哪天最值得读」 */
  function overviewToMarkdown(o) {
    const lines = [];
    lines.push('# 语音记录目录');
    lines.push('');
    lines.push('覆盖 ' + o.from + ' ~ ' + o.to + '（扫描 ' + o.scannedDays + ' 天）· 有内容 ' +
      o.daysWithData + ' 天 · 共 ' + o.sessions + ' 轮 / ' + o.items + ' 句');
    if (o.truncated) {
      lines.push('');
      lines.push('⚠️ 已达扫描上限 ' + OVERVIEW_MAX_SESSIONS + ' 轮，更早的内容请用 `?from=&to=` 指定区间。');
    }
    if (!o.days.length) {
      lines.push('');
      lines.push('（这段时间没有任何已同步的对话记录）');
      return lines.join('\n');
    }
    lines.push('');
    lines.push('| 日期 | 轮数 | 句数 | 监听时长 | 场景 |');
    lines.push('|---|---|---|---|---|');
    for (let i = 0; i < o.days.length; i++) {
      const d = o.days[i];
      lines.push('| ' + d.date + ' | ' + d.sessions + ' | ' + d.items + ' | ' +
        d.minutes + ' 分 | ' + (d.scenes.length ? d.scenes.join('、') : '—') + ' |');
    }
    lines.push('');
    lines.push('精读某天：`?date=YYYY-MM-DD&format=md`　只看目录：`?date=YYYY-MM-DD&mode=index`　' +
      '检索：`?q=关键词&from=&to=`');
    return lines.join('\n');
  }

  /**
   * L3 检索：在指定区间里找包含关键词的句子，只回命中句 + 前后各 ctx 句。
   *
   * ★ 为什么不用数据库正则：云开发的正则查询无索引，对 items 这种数组嵌套字段
   *   基本等于全表扫；而「按天取会话 + 内存过滤」一次请求最多 200 轮 / 几万句，
   *   耗时在百毫秒级。个人使用几年也就几十万句，用不着倒排索引。
   * ★ 为什么必须带上下文：只回命中那一句，AI 会把「瓷砖周五到」理解成结论，
   *   看不到上面那句「对方问的是地板」——上下文是避免误读的最小代价。
   */
  async function searchSessions(q, kw, wantMd, includeDeleted) {
    let from = String(q.from || '').trim();
    let to = String(q.to || '').trim();
    if (from && !isDateStr(from)) return fail(400, 'from 需要 YYYY-MM-DD');
    if (to && !isDateStr(to)) return fail(400, 'to 需要 YYYY-MM-DD');
    if (!to) to = shDateStr();
    if (!from) from = shiftDate(to, -6);
    if (to < from) { const t = from; from = to; to = t; }
    const days = Math.round((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000) + 1;
    if (days > READ_MAX_DAYS) {
      return fail(400, '检索区间 ' + days + ' 天超过上限 ' + READ_MAX_DAYS + ' 天，请缩小范围');
    }

    const ctx = Math.min(Math.max(0, Number(q.ctx == null ? 1 : q.ctx) || 0), 3);
    const needle = kw.toLowerCase();
    const rows = await querySessions({ date: '', from: from, to: to, includeDeleted: includeDeleted });

    const hits = [];
    for (let i = 0; i < rows.length; i++) {
      const d = rows[i];
      const items = Array.isArray(d.items) ? d.items : [];
      for (let j = 0; j < items.length; j++) {
        const txt = String(items[j].t || '');
        if (txt.toLowerCase().indexOf(needle) < 0) continue;
        const before = [];
        const after = [];
        for (let k = Math.max(0, j - ctx); k < j; k++) before.push(itemView(items[k]));
        for (let k = j + 1; k <= Math.min(items.length - 1, j + ctx); k++) after.push(itemView(items[k]));
        hits.push({
          date: d.date || '',
          sid: d.sid,
          s: hhmm(d.startMs),
          scene: d.scene || '',
          t: hhmm(items[j].c),
          sp: items[j].s || '',
          x: txt,
          before: before,
          after: after,
        });
        if (hits.length >= SEARCH_MAX_HITS) break;
      }
      if (hits.length >= SEARCH_MAX_HITS) break;
    }

    const scanned = '扫描 ' + rows.length + ' 轮（' + from + ' ~ ' + to + '）';
    if (wantMd) {
      const lines = ['# 「' + kw + '」检索结果', '', scanned + ' · 命中 ' + hits.length + ' 句' +
        (hits.length >= SEARCH_MAX_HITS ? '（已达上限，请缩小区间）' : '')];
      for (let i = 0; i < hits.length; i++) {
        const h = hits[i];
        lines.push('');
        lines.push('## ' + h.date + ' ' + h.s + ' ｜场景：' + (h.scene || '—'));
        for (let k = 0; k < h.before.length; k++) {
          const b = h.before[k];
          lines.push('- ' + b.t + ' ' + (b.sp ? b.sp + '：' : '') + b.x);
        }
        lines.push('- **[' + h.t + '] ' + (h.sp ? h.sp + '：' : '') + h.x + '**');
        for (let k = 0; k < h.after.length; k++) {
          const a = h.after[k];
          lines.push('- ' + a.t + ' ' + (a.sp ? a.sp + '：' : '') + a.x);
        }
      }
      if (!hits.length) {
        lines.push('');
        lines.push('（没有命中。可以缩小关键词、放宽 from/to，或换同义词再试）');
      }
      return {
        statusCode: 200,
        headers: { 'content-type': 'text/markdown; charset=utf-8' },
        body: lines.join('\n'),
      };
    }
    return ok({
      q: kw, from: from, to: to, tz: 'Asia/Shanghai',
      scannedSessions: rows.length,
      hits: hits,
      total: hits.length,
      truncated: hits.length >= SEARCH_MAX_HITS,
    });
  }

  async function read(event, headers) {
    if (!(await requireRead(event, headers))) return unauthorized();
    const q = aiQ(event) || {};
    const wantMd = String(q.format || '').toLowerCase() === 'md';
    const token = readTokenOf(event);
    const modeIndex = String(q.mode || '').toLowerCase() === 'index';
    /* deleted=1 → 连已删的一起给（并带 del:1）。默认不给。
       ⚠️ 默认必须过滤：用户删掉的对话如果还进 AI 的总结，那这个删除就是假的。 */
    const incDel = q.deleted === '1' || q.deleted === 'true' || q.deleted === 1;

    /* ---------- L3：关键词检索 ---------- */
    const kw = String(q.q || '').trim();
    if (kw) return await searchSessions(q, kw, wantMd, incDel);

    const sid = String(q.sid || '').trim();

    /* ---------- L2：单会话全文 ---------- */
    if (sid) {
      let doc = null;
      try { doc = await readDoc(COLL_SESSIONS, 'vl_' + sid); } catch (e) { doc = null; }
      if (!doc) return fail(404, '找不到这个会话：' + sid + '（可能还没同步，或 sid 抄错了）');
      if (doc.deletedAt && !incDel) {
        return fail(404, '这个会话已被删除：' + sid + '。要查看已删内容请加 ?deleted=1');
      }
      const v = sessionView(doc, !modeIndex);
      if (wantMd) {
        return { statusCode: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' },
          body: toMarkdown({ title: String(doc.date || '') + ' ' + v.s + '–' + v.e + ' 对话记录' }, [v]) };
      }
      return ok({ session: v, tz: 'Asia/Shanghai' });
    }

    const date = String(q.date || '').trim();
    let from = String(q.from || '').trim();
    let to = String(q.to || '').trim();
    if (date && !isDateStr(date)) return fail(400, 'date 需要 YYYY-MM-DD');
    if (from && !isDateStr(from)) return fail(400, 'from 需要 YYYY-MM-DD');
    if (to && !isDateStr(to)) return fail(400, 'to 需要 YYYY-MM-DD');

    /* ---------- L0：目录（什么都不带）----------
       给 AI 一个「我有哪些天、各多少」的入口，它才不会逐天瞎试。
       coverage 字段保留，是因为旧提示词里可能已经在读它。 */
    if (!date && !from && !to) {
      const o = await overview({ days: q.days, includeDeleted: incDel });
      const cov = await coverage();
      if (wantMd) {
        return { statusCode: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' },
          body: overviewToMarkdown(o) };
      }
      return ok(Object.assign({ tz: 'Asia/Shanghai', coverage: cov }, o));
    }

    /* ---------- L1 / L2：某天或某区间 ---------- */
    if (date) { from = date; to = date; }
    if (!to) to = shDateStr();
    if (!from) from = shiftDate(to, -6);
    if (to < from) { const t = from; from = to; to = t; }
    const days = Math.round((new Date(to + 'T00:00:00Z') - new Date(from + 'T00:00:00Z')) / 86400000) + 1;
    if (days > READ_MAX_DAYS) {
      return fail(400, '区间 ' + days + ' 天超过上限 ' + READ_MAX_DAYS + ' 天，请缩小范围');
    }

    const afterMs = Number(q.after) || 0;
    const rows = await querySessions({ date: date || '', from: from, to: to, afterMs: afterMs, includeDeleted: incDel });
    const full = rows.length >= READ_MAX_SESSIONS;
    const list = rows.map(function (d) { return sessionView(d, !modeIndex); });
    const totalItems = list.reduce(function (a, s) { return a + s.n; }, 0);
    const title = from === to ? from : (from + ' ~ ' + to);

    /* 超上限时把「下一段该抓哪」直接算好。只给 truncated 不给办法，
       等于让 AI 在一半数据缺失的情况下写总结 —— 那种错不会报错。 */
    const lastMs = rows.length ? (Number(rows[rows.length - 1].startMs) || 0) : 0;
    const nextUrl = (full && lastMs > 0) ? nextUrlOf(headers, token, from, to, lastMs) : '';

    const meta = '共 ' + list.length + ' 轮会话 · ' + totalItems + ' 句 · 时区 Asia/Shanghai' +
      (full ? '（本页 ' + rows.length + ' 轮，后面还有：抓 nextUrl 继续）' : '');

    if (wantMd) {
      let body = toMarkdown({ title: title + ' 语音记录', meta: meta }, list);
      if (nextUrl) body += '\n\n---\n\n后面还有未读部分，抓这个地址继续：\n`' + nextUrl + '`\n';
      return { statusCode: 200, headers: { 'content-type': 'text/markdown; charset=utf-8' }, body: body };
    }
    return ok({
      from: from, to: to, tz: 'Asia/Shanghai',
      sessions: list,
      total: totalItems,
      truncated: full,
      nextUrl: nextUrl,
    });
  }

  /* =========================================================
   * POST /vl/proofread —— AI 校对
   * ---------------------------------------------------------
   * 设计原则（这几条是本功能的全部价值，改代码前先读）：
   *
   * ★ 模型无权直接改，只能提建议。返回的是 suggestions，不是新文本。
   *   原因：模型看不到音频，它只能保证「读起来通顺」，不能保证「说得一样」。
   *   转写错成「我在吃面」，它会很自信地改成「我在吃米饭」——通顺，但错。
   *   所以由用户点「应用」，不是由模型直接写库。
   *
   * ★ 改动幅度要分级（用 editRatio 算）。改得越多越可能是脑补。
   *   客户端据此决定「能不能批量应用」。
   *
   * ★ 词表注入。SenseVoice 错得最多的是人名地名专有词，
   *   把用户的人名标签 + 常用词喂进去，不改模型也能大幅提升命中。
   *
   * ★ 场景作为上下文。「这段对话发生在吃饭时」能显著减少误判
   *   （比如吃饭时说到「点菜」，不会被改成「典菜」以外的奇怪东西）。
   *
   * ★ 模型可配。默认 hy3，存 vl_meta.model；日后要换 DeepSeek 只改配置。
   * ========================================================= */
  /** API key 的展示形式：只露末 4 位。没配返回空串。
      为什么要这个而不是直接返回空/全串：人需要能判断「配的是不是我以为那把」，
      但又不能把 key 明文回传给客户端（客户端会被备份、会进日志）。 */
  function maskKey(k) {
    const s = String(k || '').trim();
    if (!s) return '';
    if (s.length <= 8) return '••••';
    return '••••' + s.slice(-4);
  }

  async function readMetaDoc() {
    let doc = null;
    try { doc = await readDoc(COLL_META, META_ID); } catch (e) { doc = null; }
    return doc || {};
  }

  /**
   * 默认系统提示词。
   *
   * 抽成独立函数（而不是内联在 buildPrompt 里）是为了让 App 能读到
   * 「默认长什么样」：设置页允许用户改提示词，就必须给他一个「恢复默认」，
   * 否则改坏了只能由我改代码重新部署 —— 一个人肉救火口子。
   */
  function defaultSysPrompt() {
    return [
      '你是中文语音转写的校对助手。任务：修正语音识别产生的明显错误。',
      '',
      '输入是**一整段对话**的逐句转写（可能几十到上千句），不是孤立的句子。',
      '请先通读全文再动手：同一个人名、地名、专有词在全文里必须写法一致；',
      '前文已经确认过的词，后文即使写错也要按前文的写法统一。',
      '',
      '硬性规则（违反即失败）：',
      '1. 只在「有把握是识别错误」时修改。不确定就保留原文，绝不为通顺而改写。',
      '2. 不改语气、不删口头语、不去重复词。口语的啰嗦是原貌，不是错误。',
      '3. 不合并、不拆分、不增删句子。句子数量和顺序必须完全不变。',
      '4. 只修这四类：(a) 同音近音错字；(b) 人名地名专有词；(c) 明显不成立的词组；(d) 被错误合并的英文/数字。',
      '5. 数字、单位、标点保持原样（ASR 已做数字规整，不要重排）。',
      '6. 拿不准的句子宁可不返回，也不要猜一个「更合理」的版本。',
      '7. t 只写句子本身：不要带序号、不要带 [说话人] 前缀、不要带任何解释。',
      '8. 只输出真正改过的句子。绝大多数句子不需要改，宁可少改也不要多改。',
      '',
      '直接给出 JSON 结果，不要在 JSON 前后写分析、思考过程或说明文字。',
      '输出格式（严格 JSON，不要 markdown 代码块）：',
      '{"fix":[{"i":全文序号,"t":"改后的完整句子","why":"改动类型，10字内"}]}',
      '若一句都不用改，返回 {"fix":[]}。',
    ].join('\n');
  }

  /** 把词表按每行 30 个折行。
   *
   * 为什么要折：词表上限 2000 条，拼成单行就是一米长的字符墙，模型对长行中段的
   * 注意力会衰减；分行后每条都在视觉上等价。30 是试出来的手感，不是硬指标。 */
  function wrapWords(list, per) {
    const out = [];
    for (let i = 0; i < list.length; i += per) out.push(list.slice(i, i + per).join('、'));
    return out.join('\n');
  }

  /** 词表注入块。
   *
   * ⚠️ 词表是**强先验**：条数越多，模型越容易为了用上词表而把本来正确的词改错
   * （「里面」→「李雷」这类同音误伤）。所以三条约束必须和词表一起给，
   * 只给词表不给约束时，2000 条的表现会比 200 条更差。 */
  function wordsBlock(list) {
    if (!list.length) return '用户常用词表：（无）';
    return [
      '用户常用词表（共 ' + list.length + ' 条，仅作写法参考，不是必须用上的候选）：',
      '  · 只有在「原句读音与该词高度相近，且改后语义成立」时才写成词表里的形式。',
      '  · 原句本身读得通、与词表无关的，一律不要动。',
      '  · 禁止为了用上词表而改写句子。词表里没有的词，仍可按常识修同音错字。',
      wrapWords(list, 30),
    ].join('\n');
  }

  function buildPrompt(opt) {
    const names = opt.names.length ? opt.names.join('、') : '（无）';
    const scene = opt.scene ? (opt.scene + (opt.sceneNote ? '（' + opt.sceneNote + '）' : '')) : '（未记录）';

    /* 用户在设置页里改过的提示词优先；留空 = 用默认。
       不另设「启用自定义提示词」开关，是为了避开「开关开着但内容为空」
       这种自相矛盾的状态。 */
    const override = String(opt.sysOverride || '').trim();
    const sys = override || defaultSysPrompt();

    const lines = [];
    lines.push('场景：' + scene);
    lines.push('说话人：' + names);
    lines.push(wordsBlock(opt.words));
    if (opt.pref) lines.push('用户偏好：' + opt.pref);
    lines.push('');
    lines.push('待校对（共 ' + opt.items.length + ' 句）：');
    for (let i = 0; i < opt.items.length; i++) {
      const it = opt.items[i];
      const sp = it.sp ? '[' + it.sp + '] ' : '';
      lines.push((i + 1) + '. ' + sp + it.x);
    }
    return { sys: sys, user: lines.join('\n') };
  }

  /** 从模型返回里抠出 JSON。三层容错，因为模型不老实：
   *   ① 常带 ```json 围栏或前后废话 → 切出最外层大括号
   *   ② 流式可能被截断（没有收尾的 `]}`）→ 补括号重试
   *   ③ 还不行就逐个对象抢救 —— 宁可收几条真的，也不要因为最后一条残缺就全丢
   *      （`{[^{}]*}` 只匹配无嵌套的对象，正好是 {"i":..,"t":..,"why":..} 这个形状，
   *        不会误捞外层 {"fix":[...]}） */
  function extractJson(text) {
    const s = String(text || '');
    const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const body = fence ? fence[1] : s;
    const start = body.indexOf('{');
    if (start < 0) return null;
    const sliced = body.slice(start);

    const cut = sliced.lastIndexOf('}');
    if (cut > 0) {
      try { return JSON.parse(sliced.slice(0, cut + 1)); } catch (e) { /* 继续 */ }
    }
    for (const tail of [']}', '}]', ']}']) {
      try { return JSON.parse(sliced + tail); } catch (e) { /* 继续 */ }
    }
    const objs = sliced.match(/\{[^{}]*\}/g);
    if (objs && objs.length) {
      const fix = [];
      for (const o of objs) {
        try {
          const one = JSON.parse(o);
          if (one && typeof one.i !== 'undefined') fix.push(one);
        } catch (e) { /* 这一条坏了就跳过 */ }
      }
      if (fix.length) return { fix: fix };
    }
    return null;
  }

  /* ---------------- 模型通道 ----------------
   * 两套实现，按 vl_meta.provider 选：
   *   cloudbase（默认）→ 云开发内置 AI（@cloudbase/node-sdk），免 key。
   *                       ⚠️ 个人版套餐只能启用环境里已有的 hy3/hy4，不能新增模型
   *                       （UpdateAIModel 报「当前环境的套餐不支持」）。混元带思考链，
   *                       1 万字整篇要十几分钟，能用但慢。
   *   openai           → 任何 OpenAI 兼容端点（DeepSeek / 硅基流动 / 阿里百炼 / 自建）。
   *                       配置 apiBase + apiKey + model 即可，1 万字通常 30~60 秒。
   * 为什么不做「自动降级」：两条通道的模型能力、成本、输出风格都不同，
   * 自动切换会让「这次校对结果为什么不一样」变成无法解释的问题。由人显式选。
   */
  async function callCloudbase(o) {
    const cloud = require('@cloudbase/node-sdk');
    const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV, timeout: o.timeoutMs });
    const ai = app.ai();
    const model = ai.createModel(o.group);
    /* 仍用 streamText：首字节即建连，模型久不吐字也不吃单次请求的等待窗口 */
    const stream = await model.streamText({
      model: o.model,
      /* temperature 0：校对要的是「照抄原文、只改错的字」 */
      temperature: 0,
      messages: [
        { role: 'system', content: o.sys },
        { role: 'user', content: o.user },
      ],
    });
    let text = '';
    for await (const chunk of stream.textStream) text += chunk;
    let usage = {};
    try { usage = (await stream.usage) || {}; } catch (e) { usage = {}; }
    return { text: text, usage: usage };
  }

  async function callOpenAI(o) {
    const base = String(o.apiBase || '').replace(/\/+$/, '');
    if (!base) throw new Error('没填 apiBase（OpenAI 兼容地址，如 https://api.deepseek.com/v1）');
    if (!o.apiKey) throw new Error('没填 apiKey');
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + o.apiKey,
      },
      body: JSON.stringify({
        model: o.model,
        temperature: 0,
        stream: false,
        messages: [
          { role: 'system', content: o.sys },
          { role: 'user', content: o.user },
        ],
      }),
      signal: AbortSignal.timeout(o.timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + raw.slice(0, 300));
    let j = null;
    try { j = JSON.parse(raw); } catch (e) { throw new Error('返回不是 JSON：' + raw.slice(0, 200)); }
    const choice = j.choices && j.choices[0];
    const content = (choice && choice.message && choice.message.content) || '';
    return { text: content, usage: j.usage || {} };
  }

  /* ---------------- 后台任务 ----------------
   * ★ 这个函数**不被 await**。它就是「把活丢给模型、先把连接还回去」的实现：
   *   入口 return 之后，未完成的 promise 仍留在事件循环里，SCF 会继续执行到它结束
   *   或函数超时（Node.js 10.15+ 的「同步返回与异步处理分离」特性）。
   *   参考：腾讯云 SCF 代码开发文档「异步特性支持」。
   * ★ 任何异常都必须自己吃掉并**写进任务文档**，否则客户端永远等不到终态，
   *   只能一直轮询 running。
   */
  async function runProofreadTask(taskId, o) {
    const t0 = Date.now();
    try {
      const r = (o.provider === 'openai') ? await callOpenAI(o) : await callCloudbase(o);

      const parsed = extractJson(r.text);
      if (!parsed || !Array.isArray(parsed.fix)) {
        await upsertDoc(COLL_TASKS, taskId, {
          status: 'failed',
          error: '模型返回的不是可解析的 JSON（可能被截断，或没按格式输出）',
          sample: String(r.text || '').slice(0, 300),
          elapsed: Date.now() - t0,
          finishedAt: Date.now(),
        });
        return;
      }

      const out = [];
      for (let k = 0; k < parsed.fix.length; k++) {
        const f = parsed.fix[k];
        const idx = Number(f && f.i);
        if (!isFinite(idx) || idx < 1 || idx > o.items.length) continue;
        const src = o.items[idx - 1];
        /* 模型常把输入的 `[说话人] ` 前缀或序号抄进结果。不剥掉会导致：
           ① 显示多一截 ② 改动率被算大（本该 low 的变成 mid）。 */
        let dst = String((f && f.t) || '').trim();
        const stripped = dst
          .replace(/^\[[^\]\n]{0,20}\]\s*/, '')
          .replace(/^\d+\s*[.、:：]\s*/, '')
          .trim();
        if (stripped) dst = stripped;
        if (!dst || dst === src.x) continue;
        const ratio = editRatio(src.x, dst);
        out.push({
          i: idx,
          from: src.x,
          to: dst,
          why: String((f && f.why) || '').slice(0, 20),
          ratio: Math.round(ratio * 100) / 100,
          /* 分级口径：<15% 可批量应用；15%~35% 逐句确认；>35% 默认不应用（很可能是脑补） */
          risk: ratio < 0.15 ? 'low' : (ratio <= 0.35 ? 'mid' : 'high'),
        });
      }

      await upsertDoc(COLL_TASKS, taskId, {
        status: 'done',
        suggestions: out,
        suggested: out.length,
        fixes: parsed.fix.length,
        usage: {
          in: (r.usage && (r.usage.prompt_tokens || r.usage.input_tokens)) || 0,
          out: (r.usage && (r.usage.completion_tokens || r.usage.output_tokens)) || 0,
        },
        elapsed: Date.now() - t0,
        finishedAt: Date.now(),
      });
    } catch (e) {
      const msg = String((e && e.message) || e).slice(0, 400);
      console.error('[vl] proofread task failed', taskId, msg);
      try {
        await upsertDoc(COLL_TASKS, taskId, {
          status: 'failed',
          error: msg,
          elapsed: Date.now() - t0,
          finishedAt: Date.now(),
        });
      } catch (e2) {
        console.error('[vl] 写失败态也失败', taskId, String(e2 && e2.message));
      }
    }
  }

  function newTaskId() {
    return 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  /* =========================================================
   * POST /vl/proofread —— AI 校对（异步任务版，2026-11-09 重构）
   * ---------------------------------------------------------
   * 三个 action：
   *   （不带 / start）→ 建任务，**立刻返回 taskId**，整篇校对在后台跑
   *   status          → 查进度与结果（done 时带 suggestions）
   *   cancel          → 标记取消（只能标记：已经开始的那次模型调用打不断）
   *
   * ★ 为什么改成异步：整篇 1 万字一次送模型，混元要十几分钟，
   *   任何同步 HTTP 请求都会先撞上网关/云函数超时。而客户端切成 8 句一批串行
   *   会跑 28 批、30 分钟，且模型看不到上下文，人名前后都对不上。
   *   异步化之后：**一次请求、整篇上下文、进度可见、可退出页面**。
   *
   * ★ 老规矩一条不改：模型只能提建议，不能直接改库。它看不到音频，
   *   保证的是「读起来通顺」，不是「说得一样」。
   * ========================================================= */
  async function proofread(event, headers) {
    if (!(await requireWrite(event, headers))) return unauthorized();
    const body = readBody(event);
    const action = String(body.action || 'run');

    /* ---- 查进度 / 取结果 ---- */
    if (action === 'status') {
      const id = String(body.taskId || '').trim();
      if (!id) return fail(400, '缺 taskId');
      let doc = null;
      try { doc = await readDoc(COLL_TASKS, id); } catch (e) { doc = null; }
      if (!doc) return fail(404, '任务不存在或已过期');
      return ok({
        taskId: id,
        status: String(doc.status || ''),
        total: Number(doc.total) || 0,
        chars: Number(doc.chars) || 0,
        suggested: Number(doc.suggested) || 0,
        model: String(doc.model || ''),
        error: String(doc.error || ''),
        sample: String(doc.sample || ''),
        elapsed: Number(doc.elapsed) || 0,
        usage: doc.usage || {},
        suggestions: Array.isArray(doc.suggestions) ? doc.suggestions : [],
      });
    }

    /* ---- 取消 ---- */
    if (action === 'cancel') {
      const id = String(body.taskId || '').trim();
      if (!id) return fail(400, '缺 taskId');
      await upsertDoc(COLL_TASKS, id, { status: 'canceled', finishedAt: Date.now() });
      return ok({ taskId: id, canceled: true });
    }

    /* ---- 启动 ---- */
    /* 取待校对内容：优先用客户端传的（可能含尚未同步的编辑），
       没传就从库里按 sid 读。 */
    let items = Array.isArray(body.items) ? body.items : null;
    let scene = String(body.scene || '');
    let sceneNote = String(body.sceneNote || '');
    const sid = String(body.sid || '').trim();

    if (!items && sid) {
      let doc = null;
      try { doc = await readDoc(COLL_SESSIONS, 'vl_' + sid); } catch (e) { doc = null; }
      if (!doc) return fail(404, '找不到会话 ' + sid + '，请先同步或直接传 items');
      items = (doc.items || []).map(function (it) {
        return { t: hhmm(it.c), sp: it.s || '', x: it.t };
      });
      scene = scene || doc.scene || '';
      sceneNote = sceneNote || doc.sceneNote || '';
    }
    if (!items || !items.length) return fail(400, '没有待校对的内容（传 items 或已同步的 sid）');
    if (items.length > MAX_PROOFREAD_ITEMS) {
      return fail(400, '单次最多 ' + MAX_PROOFREAD_ITEMS + ' 句，本次 ' + items.length + ' 句');
    }

    const norm = items.map(function (it) {
      return { sp: String((it && it.sp) || it && it.s || ''), x: String((it && (it.x || it.t)) || '') };
    }).filter(function (it) { return it.x.trim(); });
    if (!norm.length) return fail(400, '内容全是空句子');

    let chars = 0;
    for (let i = 0; i < norm.length; i++) chars += norm[i].x.length;
    if (chars > MAX_PROOFREAD_CHARS) {
      return fail(400, '单次最多 ' + MAX_PROOFREAD_CHARS + ' 字，本次 ' + chars + ' 字');
    }

    const meta = await readMetaDoc();
    const names = Array.isArray(body.names) ? body.names.map(String) : (Array.isArray(meta.names) ? meta.names.map(String) : []);
    const words = Array.isArray(body.words) ? body.words.map(String) : (Array.isArray(meta.words) ? meta.words.map(String) : []);
    const pref = String(meta.promptPref || '');
    const provider = String(meta.provider || 'cloudbase');
    const modelId = String(meta.model || DEFAULT_MODEL);
    const groupId = String(meta.group || DEFAULT_GROUP);
    const apiBase = String(meta.apiBase || '');
    const apiKey = String(meta.apiKey || '');
    const label = provider + '/' + modelId;

    const prompt = buildPrompt({
      items: norm, names: names, words: words, scene: scene, sceneNote: sceneNote, pref: pref,
      sysOverride: String(meta.sysPrompt || ''),
    });

    const taskId = newTaskId();

    /* ★ 先落库、再起任务：客户端拿到 taskId 的那一刻必须能查到，
       否则会误判「任务丢了」并重复发起，等于重复花钱。 */
    await upsertDoc(COLL_TASKS, taskId, {
      status: 'running',
      sid: sid || '',
      total: norm.length,
      chars: chars,
      model: label,
      startedAt: Date.now(),
      createdAt: Date.now(),
    });

    /* ★ 不 await —— 见 runProofreadTask 的注释 */
    const p = runProofreadTask(taskId, {
      provider: provider,
      model: modelId,
      group: groupId,
      apiBase: apiBase,
      apiKey: apiKey,
      sys: prompt.sys,
      user: prompt.user,
      items: norm,
      /* 10 分钟。云函数超时要设到 900s，这里留出余量。 */
      timeoutMs: 600000,
    });
    if (p && typeof p.catch === 'function') {
      p.catch(function (e) { console.error('[vl] task promise', String(e && e.message)); });
    }

    return ok({
      taskId: taskId,
      async: true,
      total: norm.length,
      chars: chars,
      model: label,
      note: '已在后台整篇校对，用 {"action":"status","taskId":"..."} 轮询',
    });
  }
  /* =========================================================
   * 配置：给 App 读/写提示词与模型（写通道）
   * ---------------------------------------------------------
   * 放在 POST 是因为它会改库；读也走 POST 而不是 GET，
   * 是为了不把配置散在 URL 里（将来有 token 也在 body，不进日志）。
   * ========================================================= */
  async function config(event, headers) {
    if (!(await requireWrite(event, headers))) return unauthorized();
    const body = readBody(event);
    const meta = await readMetaDoc();
    if (!body || !Object.keys(body).length || body.op === 'get') {
      return ok({
        config: {
          provider: String(meta.provider || 'cloudbase'),
          model: String(meta.model || DEFAULT_MODEL),
          group: String(meta.group || DEFAULT_GROUP),
          apiBase: String(meta.apiBase || ''),
          /* ⚠️ key 绝不回明文。只回「有没有配 + 末 4 位」，够人判断是不是自己那把 */
          apiKeyMasked: maskKey(meta.apiKey),
          promptPref: String(meta.promptPref || ''),
          /* 用户自定义的系统提示词。留空表示用 defaults.sys */
          sysPrompt: String(meta.sysPrompt || ''),
          names: Array.isArray(meta.names) ? meta.names : [],
          words: Array.isArray(meta.words) ? meta.words : [],
        },
        defaults: {
          model: DEFAULT_MODEL,
          group: DEFAULT_GROUP,
          maxItems: MAX_PROOFREAD_ITEMS,
          /* 把默认提示词一起返回，App 才能做「恢复默认」——
             默认文案只存在服务端一处，不在客户端硬编码第二份（迟早不同步） */
          sys: defaultSysPrompt(),
        },
      });
    }
    const patch = {};
    if (typeof body.provider === 'string' && body.provider.trim()) {
      const p = body.provider.trim().toLowerCase();
      if (p !== 'cloudbase' && p !== 'openai') return fail(400, 'provider 只能是 cloudbase 或 openai');
      patch.provider = p;
    }
    if (typeof body.model === 'string' && body.model.trim()) patch.model = body.model.trim().slice(0, 60);
    if (typeof body.group === 'string' && body.group.trim()) patch.group = body.group.trim().slice(0, 60);
    if (typeof body.apiBase === 'string') patch.apiBase = body.apiBase.trim().slice(0, 200);
    /* key 只接受写入、永不回读（读取走 apiKeyMasked）。
       传空串表示「清掉」。 */
    if (typeof body.apiKey === 'string') patch.apiKey = body.apiKey.trim().slice(0, 200);
    if (typeof body.promptPref === 'string') patch.promptPref = body.promptPref.slice(0, 2000);
    /* 空串 = 恢复默认（不是「存一个空的提示词」，那样模型会收到空系统指令） */
    if (typeof body.sysPrompt === 'string') patch.sysPrompt = body.sysPrompt.slice(0, 8000);
    if (Array.isArray(body.names)) patch.names = body.names.map(String).slice(0, 50);
    /* 词表上限 2000（原 500）。
       为什么不是无限：2000 条 ≈ 8~9k 字符，随每次请求注入，再往上加会明显拖慢
       prefill，且同音误伤的概率随条数上升 —— 覆盖面收窄的收益已经趋零。
       为什么不是保持 500：从聊天记录批量抽取时 500 条连人名+地名+专有词都装不满，
       用户被迫二选一，反而丢掉真正高频的词。 */
    if (Array.isArray(body.words)) patch.words = body.words.map(String).slice(0, 2000);
    if (!Object.keys(patch).length) return fail(400, '没有可更新的字段');
    /* ⚠️ 先记下用户实际改的字段名，再补内部时间戳 ——
       否则 returned saved 里会混进 updatedAt，调用方会以为这是个可配置项。 */
    const savedKeys = Object.keys(patch);
    patch.updatedAt = Date.now();
    await upsertDoc(COLL_META, META_ID, patch);
    return ok({ saved: savedKeys });
  }

  /* =========================================================
   * ⚠️ 刻意**没有** bootstrap / 初始化路由
   * ---------------------------------------------------------
   * token 存在 vl_writetoken/app 与 vl_readtoken/ai 两个文档里。
   * 第一次创建用管理端写一次即可（`node _tools/vl-token.cjs init`），
   * 不在云函数上开一条「凭一个秘密串就能造 token」的入口 ——
   * 那条路要配环境变量、要防重放、要防被扫，收益却只有「省一次手动写库」。
   * 需要轮换时用 _tools/vl-token.cjs rotate（照 ai-token.cjs 的做法）。
   * ========================================================= */

  return {
    sync: sync,
    remove: remove,
    read: read,
    proofread: proofread,
    config: config,
    /* 供 index.js 的 /health 自检用 */
    _limits: {
      sessionsPerSync: MAX_SESSIONS_PER_SYNC,
      itemsPerSession: MAX_ITEMS_PER_SESSION,
      proofreadItems: MAX_PROOFREAD_ITEMS,
    },
  };
};
