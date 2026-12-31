/* =========================================================
 * 云中转 · 后端（2026-12-01 加）
 * ---------------------------------------------------------
 * 挂在 api 云函数上，由 index.js 用**惰性 require** 加载：
 *     function relayLib() { return require('./relay.js')(ctx); }
 * 与 learnLib / todoLib / atlasLib 完全同款（惰性 + 缓存 + 注入 ctx）。
 *
 * ★ 职责边界（这段是理解整个模块的关键）
 *   服务端**只做两件事**：存文字、转发 WebRTC 信令。
 *   文件本体一个字节都不经过这里 —— 两台设备用 WebRTC DataChannel 直连。
 *   所以：
 *     · 文件再大也不消耗云函数内存、出口流量、对象存储
 *     · 代价是「两端必须同时在线」，一端关页面传输就断（这是刻意接受的取舍）
 *
 * ★ 鉴权：复用博客登录态（ctx.authOf），**不另建密码体系**。
 *   主密码一改，全站 token 自动失效，云中转跟着失效 —— 不养第二套密码。
 *   注意这意味着「有博客登录态 = 能进云中转」，没有第二道锁（单人使用，刻意如此）。
 *
 * ★ 信令为什么用「非 trickle」（一次性把 ICE 候选塞进 SDP）
 *   trickle ICE 要持续交换 candidate，每条一个请求 —— 走云函数轮询的话，
 *   一次建连能打出几十次调用。非 trickle 等 gathering 完成再一次性写入，
 *   整个握手只需要 **2 条记录**（offer + answer），轮询 4~8 次就结束。
 *   代价是建连多等 1~3 秒，相比省下的调用量完全值得。
 *
 * ★ 时区：自然日的「零点」跟随**发送方设备时区**。
 *   前端传 tz（新 Date().getTimezoneOffset() 的相反数，分钟），
 *   服务端用它算 day 字符串。不硬编码东八区 —— 人在印尼，设备时区会变。
 * ========================================================= */
'use strict';

const COLL_TEXT = 'relay_text';
const COLL_OFFER = 'relay_offer';
const COLL_FLOG = 'relay_filelog';
const COLL_PRESENCE = 'relay_presence';

const TEXT_MAX_CHARS = 200000;      // 单条文字上限
const TEXT_PAGE = 200;              // 单次拉取条数
const TEXT_ALL_MAX = 3000;          // 全量拉取上限（搜索用）
const TEXT_MAX_DAYS = 3650;         // 最多回溯 10 年

const OFFER_TTL = 5 * 60 * 1000;    // 信令 5 分钟过期（建连绰绰有余）
const OFFER_MAX_FILES = 20;         // 单次最多 20 个文件
const SDP_MAX_BYTES = 64 * 1024;    // SDP 上限，正常 2~5KB，64KB 是保险
const POLL_OFFERS_MAX = 20;

const SWEEP_INTERVAL = 60 * 1000;   // 过期信令清理间隔

/* ---------------------------------------------------------
 * 应急中转（云端缓存）—— 2026-12-01 加
 * ---------------------------------------------------------
 * 定位：P2P 打不通时的**唯一退路**，不是主路径。
 * 代价是文件真的落在你的对象存储里，所以要卡死三件事：
 *   单个大小、单次总量、每天总量。三个都不卡，某天就是一张账单。
 * TTL 2 小时：够「发完过一会儿再取」，又不会长期占着空间。
 * 存储走的是博客同一个桶（cloud://<env>.<bucket>/relay/…），不另开桶。
 * --------------------------------------------------------- */
const CLOUD_PREFIX = 'relay/';                // 必须在此前缀下才允许签发下载链接
const CLOUD_MAX_FILE = 30 * 1024 * 1024;      // 单文件 30MB（截图/文档绰绰有余）
const CLOUD_MAX_FILES = 10;                   // 一次最多 10 个
const CLOUD_MAX_TOTAL = 100 * 1024 * 1024;    // 单次总量 100MB
const CLOUD_DAILY_MAX = 300 * 1024 * 1024;    // 每天总量 300MB（约 150 元/G 的下行流量兜底）
const CLOUD_TTL = 2 * 60 * 60 * 1000;         // 2 小时后连同文件一起清掉
const CLOUD_URL_TTL = 2 * 60 * 60;            // 下载链接有效期（秒），与 TTL 对齐

/* 在线设备：poll 带 hb=1 时写心跳，90 秒内算在线 */
const PRESENCE_TTL = 90 * 1000;

module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;

  const _ = db.command;

  /* 云存储通道：由 index.js 注入（app 即 @cloudbase/node-sdk 实例）。
     只有「应急中转」用得到；P2P 路径一个字节都不碰存储。 */
  const storage = ctx.storage || {};
  const app = storage.app || null;

  function fileIdOf(path) {
    return storage.fileId ? storage.fileId(path) : '';
  }
  function mb(n) { return (Number(n) / 1048576).toFixed(1) + ' MB'; }

  function randHex(n) {
    return require('crypto').randomBytes(Math.ceil(n / 2)).toString('hex').slice(0, n);
  }

  /** 文件名规整：去掉会破坏云存储路径的字符，保留中文 */
  function safeName(v) {
    const s = str(v, 120)
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
      .replace(/^\.+/, '')
      .trim();
    return s || 'file';
  }

  /** 云中转路径必须是本模块前缀，防止客户端拿任意路径来签下载链接 */
  function cloudPathOk(p) {
    const s = String(p || '');
    return s.indexOf(CLOUD_PREFIX) === 0 && s.length < 240 && !/\.\./.test(s);
  }

  /* =========================================================
   * 通用
   * ========================================================= */

  async function needAuth(headers) {
    const a = await authOf(headers);
    /* 带上 code 是为了让前端能认出来 —— MisakaAuth.request 只回传 JSON body，
       丢弃了 HTTP status，所以 401 必须写进 body 里，否则前端分不清
       「登录态过期」和「业务报错」。 */
    return a ? null : fail(401, '登录态无效或已过期，请重新登录', { code: 401 });
  }

  function qs(event) {
    return (event && event.queryStringParameters) ? event.queryStringParameters : {};
  }

  function bodyOf(event) {
    try { return ctx.parseBody(event); }
    catch (e) { throw new Error('请求体解析失败：' + e.message); }
  }

  function str(v, max) {
    const s = (v == null ? '' : String(v)).trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  function intOr(v, dflt, lo, hi) {
    const n = Number(v);
    if (!isFinite(n)) return dflt;
    return Math.min(hi, Math.max(lo, Math.trunc(n)));
  }

  /**
   * 取 SDP 字符串。
   * ⚠️ 不能直接 String(body.sdp)：RTCSessionDescription 是对象，
   * String({}) === "[object Object]" —— 不报错、长度也合法，
   * 于是脏值一路存进库，直到对端 setRemoteDescription 才炸，而且报的是
   * 「Invalid SDP」这种完全指不到源头的错。实测 2026-12-01 踩过一次。
   * 这里两种形态都收：裸字符串（前端现在这么传）+ {type,sdp} 对象。
   */
  function sdpOf(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (typeof v === 'object' && typeof v.sdp === 'string') return v.sdp;
    return '';
  }

  /** 按设备时区算自然日：2026-12-01 */
  function dayKey(ts, tzMin) {
    const off = isFinite(tzMin) ? Number(tzMin) : 480;
    return new Date(Number(ts) + off * 60000).toISOString().slice(0, 10);
  }

  function tzOf(q, body) {
    const raw = (body && body.tz != null) ? body.tz : (q && q.tz);
    const n = Number(raw);
    /* 合法范围 UTC-12 ~ UTC+14，超出就当东八区 */
    return (isFinite(n) && n >= -720 && n <= 840) ? n : 480;
  }

  function nowMs() { return Date.now(); }

  /* 前端给的 deviceId 是 localStorage 里的随机串，只做展示和抢占判定，
     不承担任何安全职责（安全靠 authOf）。这里只做格式收敛。 */
  function devId(v) {
    return str(v, 40).replace(/[^\w\-]/g, '') || 'unknown';
  }

  function fileEntry(f) {
    const name = str(f && f.name, 180).replace(/[\u0000-\u001f]/g, '') || '未命名文件';
    return {
      name: name,
      size: intOr(f && f.size, 0, 0, Number.MAX_SAFE_INTEGER),
      mime: str(f && f.mime, 120) || 'application/octet-stream'
    };
  }

  /** 云端中转的文件条目：比 P2P 多一个存储路径 */
  function cloudFileEntry(f) {
    const e = fileEntry(f);
    e.path = str(f && f.path, 240);
    return e;
  }

  /* =========================================================
   * 过期信令清理
   * 概率式触发：不每次请求都扫，避免把 poll 拖慢。
   * ========================================================= */
  let lastSweep = 0;
  async function sweepOffers(force) {
    const t = nowMs();
    if (!force && t - lastSweep < SWEEP_INTERVAL) return;
    lastSweep = t;
    try {
      /* ⚠️ 必须排除 mode=cloud：这里的 TTL 是 5 分钟（信令够用），
         而云端中转要活 2 小时。不排除的话，cloud 记录 5 分钟后被删、
         文件却还留在存储里 —— 用户点下载得到「记录不存在」，
         同时对象存储里堆一堆没人认领的孤儿文件。 */
      await db.collection(COLL_OFFER)
        .where({ createdAt: _.lt(t - OFFER_TTL), mode: _.neq('cloud') })
        .remove();
    } catch (e) { /* 清理失败不该影响正常请求 */ }
  }

  /* =========================================================
   * 一、文字
   * ========================================================= */

  /**
   * 发一条文字。
   * day 存成「发送方时区的自然日」，归档与否由它和服务端算出的今天比较得出，
   * 不在写入时打 archived 标记 —— 那样每天零点还得跑定时任务去翻牌。
   */
  async function textSend(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);
    const content = (body && body.content != null) ? String(body.content) : '';
    if (!content.trim()) return fail(400, '内容不能为空');
    if (content.length > TEXT_MAX_CHARS) {
      return fail(413, '文字太长（上限 ' + TEXT_MAX_CHARS + ' 字符）');
    }

    const tz = tzOf(null, body);
    const ts = nowMs();
    const doc = {
      content: content,
      device: str(body.device, 40) || '未知设备',
      day: dayKey(ts, tz),
      createdAt: ts
    };

    const r = await db.collection(COLL_TEXT).add(doc);
    const id = (r && (r.id || r._id)) || '';
    return ok({ item: Object.assign({ _id: id }, doc) });
  }

  /**
   * 归档 / 搜索用的列表。
   *   ?days=N     只看最近 N 天（默认 1 = 今天）
   *   ?all=1      拉全量（搜索用，上限 TEXT_ALL_MAX）
   *   ?q=xxx      服务端粗筛（可选；精确过滤交给前端，省调用次数）
   *   ?tz=480     设备时区
   */
  async function textList(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const q = qs(event);
    const tz = tzOf(q, null);
    const today = dayKey(nowMs(), tz);
    const all = String(q.all || '') === '1';
    const limit = all
      ? TEXT_ALL_MAX
      : intOr(q.limit, TEXT_PAGE, 1, TEXT_ALL_MAX);

    let query = db.collection(COLL_TEXT);

    if (!all) {
      const days = intOr(q.days, 1, 1, TEXT_MAX_DAYS);
      /* 用 day 字符串做范围比较：day 是 YYYY-MM-DD，字典序即时间序 */
      const from = dayKey(nowMs() - (days - 1) * 86400000, tz);
      query = query.where({ day: _.gte(from).and(_.lte(today)) });
    }

    const r = await query.orderBy('createdAt', 'desc').limit(limit).get();
    const items = (r && r.data) ? r.data : [];

    /* 每条带上 archived 标记，前端不用自己算「今天」再比 */
    items.forEach(function (it) { it.archived = it.day !== today; });

    return ok({
      items: items,
      today: today,
      total: items.length,
      capped: all && items.length >= TEXT_ALL_MAX
    });
  }

  async function textDel(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);
    const id = str(body && body.id, 80);
    if (!id) return fail(400, '缺少 id');
    try {
      await db.collection(COLL_TEXT).doc(id).remove();
    } catch (e) {
      return fail(404, '条目不存在或已删除');
    }
    return ok({ deleted: id });
  }

  /* =========================================================
   * 二、文件信令
   * ---------------------------------------------------------
   * 握手时序（非 trickle）：
   *   ① 发送方 createOffer → 等 ICE gathering 完成 → POST /relay/offer（SDP 一并写入）
   *   ② 接收方 poll 看到 offer → 用户点「接收」→ POST /relay/answer（CAS 抢占 + SDP）
   *   ③ 发送方 poll 取到 answer → setRemoteDescription → 通道建立
   *   ④ 之后文件走 DataChannel，服务端再不过问
   * ========================================================= */

  /** ① 发起一次传输（P2P，或云端应急中转 mode=cloud） */
  async function offerCreate(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);

    const mode = (body && body.mode === 'cloud') ? 'cloud' : 'p2p';
    const maxFiles = mode === 'cloud' ? CLOUD_MAX_FILES : OFFER_MAX_FILES;
    const files = Array.isArray(body && body.files) ? body.files.slice(0, maxFiles) : [];
    if (!files.length) return fail(400, '至少选择一个文件');

    let sdp = '';

    if (mode === 'p2p') {
      sdp = sdpOf(body && body.sdp);
      if (!sdp) return fail(400, '缺少 SDP');
      if (Buffer.byteLength(sdp, 'utf8') > SDP_MAX_BYTES) return fail(413, 'SDP 过大');
    } else {
      /* 云端：文件已经在对象存储里，这里只登记。仍然复核一遍路径与大小，
         因为客户端可以先改小 size 骗过 prepare 的额度检查。 */
      if (!app) return fail(500, '存储通道未注入，无法使用云端中转');
      let totalCheck = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i] || {};
        if (!cloudPathOk(f.path)) return fail(400, '云端文件路径非法（必须以 ' + CLOUD_PREFIX + ' 开头）');
        const size = intOr(f.size, 0, 0, Number.MAX_SAFE_INTEGER);
        if (!size) return fail(400, '文件大小缺失：' + (f.name || i));
        if (size > CLOUD_MAX_FILE) return fail(413, '「' + safeName(f.name) + '」超过单文件上限 ' + mb(CLOUD_MAX_FILE));
        totalCheck += size;
      }
      if (totalCheck > CLOUD_MAX_TOTAL) return fail(413, '本次合计超过单次上限 ' + mb(CLOUD_MAX_TOTAL));
    }

    const ts = nowMs();
    const doc = {
      from: devId(body.device),
      fromName: str(body.deviceName, 40) || '未知设备',
      files: files.map(mode === 'cloud' ? cloudFileEntry : fileEntry),
      totalSize: files.reduce(function (s, f) { return s + (Number(f && f.size) || 0); }, 0),
      mode: mode,
      sdp: sdp,
      answerSdp: '',
      claimer: '',          // 空 = 还没人接；非空 = 被谁接走（CAS 用）
      claimerName: '',
      status: 'waiting',    // waiting | answering | done | cancel
      createdAt: ts,
      updatedAt: ts
    };

    if (mode === 'cloud') {
      /* 云端记录活得比信令久：2 小时，且按自然日归属，日额度才查得准 */
      doc.expireAt = ts + CLOUD_TTL;
      doc.day = dayKey(ts, tzOf(null, body));
    }

    const r = await db.collection(COLL_OFFER).add(doc);
    const id = (r && (r.id || r._id)) || '';

    /* 顺手清一次过期信令（60 秒节流） */
    sweepOffers(false);

    return ok({ id: id, mode: mode, createdAt: ts, expireAt: doc.expireAt || 0 });
  }

  /** ② 接收方抢单 + 写 answer */
  async function offerAnswer(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);

    const id = str(body && body.offerId, 80);
    const sdp = sdpOf(body && body.sdp);
    if (!id) return fail(400, '缺少 offerId');
    if (!sdp) return fail(400, '缺少 SDP');
    if (Buffer.byteLength(sdp, 'utf8') > SDP_MAX_BYTES) return fail(413, 'SDP 过大');

    const me = devId(body.device);
    const ts = nowMs();

    /* CAS 抢占：只有 claimer 为空的那一次更新会命中。
       多台设备同时点「接收」时，先到的写成功（updated===1），
       后到的 updated===0 → 回 409，前端把卡片切成「已被接走」。
       这一条是并发正确性的全部依靠，不能改成「先读再写」。 */
    let updated = 0;
    try {
      const r = await db.collection(COLL_OFFER)
        .where({ _id: id, claimer: '' })
        .update({
          claimer: me,
          claimerName: str(body.deviceName, 40) || '未知设备',
          answerSdp: sdp,
          status: 'answering',
          updatedAt: ts
        });
      updated = (r && Number(r.updated)) || 0;
    } catch (e) {
      return fail(500, '写入 answer 失败：' + e.message);
    }

    if (!updated) {
      /* 没抢到，或者已经过期被清 */
      let exist = null;
      try {
        const g = await db.collection(COLL_OFFER).doc(id).get();
        const list = (g && g.data) ? (Array.isArray(g.data) ? g.data : [g.data]) : [];
        exist = list[0] || null;
      } catch (e) { exist = null; }

      if (!exist) return fail(404, '该传输已过期或被取消');
      return fail(409, '已被 ' + (exist.claimerName || '另一台设备') + ' 接走');
    }

    return ok({ claimed: true, id: id });
  }

  /* =========================================================
   * 三、应急中转（云端缓存）
   * ---------------------------------------------------------
   * 为什么需要它：P2P 依赖 NAT 打洞，而手机走 4G/5G 基本在运营商
   * CGNAT 后面、和家宽之间没有可直连的公网端口 —— STUN 救不了。
   * 这条路把文件先放对象存储，对方随时来取，不要求两端同时在线。
   * 代价是文件真的落盘，所以三个额度必须卡死（单文件/单次/每日）。
   * ========================================================= */

  /** 今天已用掉的额度（按发送方自然日算，和文字归档同一套 dayKey） */
  async function cloudUsedToday(day) {
    try {
      const r = await db.collection(COLL_OFFER)
        .where({ mode: 'cloud', day: day })
        .limit(100)
        .get();
      const list = (r && r.data) ? r.data : [];
      let sum = 0;
      list.forEach(function (d) { sum += Number(d.totalSize) || 0; });
      return sum;
    } catch (e) {
      /* 查不出来就按 0 算：宁可放宽一次，也不让人卡在「根本发不出去」 */
      return 0;
    }
  }

  /**
   * ① 申请直传凭证
   * 只发凭证，**不碰文件字节**：浏览器拿到 URL 后自己 PUT 到对象存储。
   * 云函数请求体上限约 100KB，因此文件绝不能走云函数中转。
   */
  async function cloudPrepare(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    if (!app) return fail(500, '存储通道未注入，无法使用云端中转');

    const body = bodyOf(event);
    const files = Array.isArray(body && body.files) ? body.files : [];
    if (!files.length) return fail(400, '至少选择一个文件');
    if (files.length > CLOUD_MAX_FILES) {
      return fail(413, '一次最多 ' + CLOUD_MAX_FILES + ' 个文件（当前 ' + files.length + ' 个）');
    }

    let total = 0;
    for (let i = 0; i < files.length; i++) {
      const f = files[i] || {};
      const size = intOr(f.size, 0, 0, Number.MAX_SAFE_INTEGER);
      if (!size) return fail(400, '文件大小缺失：' + (f.name || ('第 ' + (i + 1) + ' 个')));
      if (size > CLOUD_MAX_FILE) {
        return fail(413, '「' + safeName(f.name) + '」' + mb(size)
          + ' 超过单文件上限 ' + mb(CLOUD_MAX_FILE) + '；更大的文件请用 P2P 直传');
      }
      total += size;
    }
    if (total > CLOUD_MAX_TOTAL) {
      return fail(413, '本次合计 ' + mb(total) + '，超过单次上限 ' + mb(CLOUD_MAX_TOTAL));
    }

    const tz = tzOf(null, body);
    const day = dayKey(nowMs(), tz);
    const used = await cloudUsedToday(day);
    if (used + total > CLOUD_DAILY_MAX) {
      return fail(429, '今天云端中转已用 ' + mb(used) + '，本次 ' + mb(total)
        + ' 会超过每日上限 ' + mb(CLOUD_DAILY_MAX) + '。明天再试，或改用 P2P 直传');
    }

    const items = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i] || {};
      const name = safeName(f.name);
      const size = intOr(f.size, 0, 0, Number.MAX_SAFE_INTEGER);
      const mime = str(f.mime, 120) || 'application/octet-stream';
      const cloudPath = CLOUD_PREFIX + day + '/' + randHex(10) + '-' + name;

      let m = null;
      try {
        m = await app.getUploadMetadata({ cloudPath: cloudPath });
      } catch (e) {
        return fail(502, '获取上传凭证失败：' + ((e && e.message) || e));
      }
      const d = (m && m.data) ? m.data : null;
      if (!d || !d.url || !d.authorization) {
        return fail(502, '获取上传凭证失败：' + ((m && m.message) || 'unknown'));
      }

      items.push({
        name: name, size: size, mime: mime, path: cloudPath,
        uploadUrl: d.url,
        authorization: d.authorization,
        token: d.token || '',
        cosFileId: d.cosFileId || ''
      });
    }

    return ok({
      items: items,
      day: day,
      limits: {
        maxFile: CLOUD_MAX_FILE, maxFiles: CLOUD_MAX_FILES,
        maxTotal: CLOUD_MAX_TOTAL, dailyMax: CLOUD_DAILY_MAX,
        ttlMs: CLOUD_TTL
      }
    });
  }

  /**
   * ② 取下载链接
   * 刻意**不做 CAS 抢占**：截图这种「发给哪台都行」的东西，
   * 锁死反而难用（手机点一下、电脑就取不到了）。谁取都行，
   * 只记一笔「谁取过」，2 小时后一起清。
   */
  async function cloudClaim(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    if (!app) return fail(500, '存储通道未注入，无法下载云端文件');

    const body = bodyOf(event);
    const id = str(body && body.id, 80);
    if (!id) return fail(400, '缺少 id');

    let doc = null;
    try {
      const g = await db.collection(COLL_OFFER).doc(id).get();
      const list = (g && g.data) ? (Array.isArray(g.data) ? g.data : [g.data]) : [];
      doc = list[0] || null;
    } catch (e) { doc = null; }

    if (!doc) return fail(404, '这条中转已过期或已被删除');
    if ((doc.mode || 'p2p') !== 'cloud') {
      return fail(400, '这是一次 P2P 传输，请用「接收」按钮');
    }
    if (doc.expireAt && Number(doc.expireAt) < nowMs()) {
      return fail(410, '已过有效期（云端只保留 2 小时）');
    }

    const files = Array.isArray(doc.files) ? doc.files : [];
    const fileList = [];
    files.forEach(function (f) {
      if (f && cloudPathOk(f.path)) {
        fileList.push({ fileID: fileIdOf(f.path), maxAge: CLOUD_URL_TTL });
      }
    });
    if (!fileList.length) return fail(500, '记录里没有可下载的文件');

    let r = null;
    try {
      r = await app.getTempFileURL({ fileList: fileList });
    } catch (e) {
      return fail(502, '获取下载链接失败：' + ((e && e.message) || e));
    }

    const urls = (r && r.fileList) || [];
    const items = files.map(function (f, i) {
      const u = urls[i] || {};
      return {
        name: f.name, size: f.size, mime: f.mime,
        url: u.tempFileURL || '',
        code: u.code || ''
      };
    });

    try {
      await db.collection(COLL_OFFER).doc(id).update({
        lastClaimer: devId(body.device),
        lastClaimerName: str(body.deviceName, 40) || '未知设备',
        lastClaimAt: nowMs(),
        claimCount: _.inc(1)
      });
    } catch (e) { /* 记不上不影响下载 */ }

    return ok({ items: items, expireAt: Number(doc.expireAt) || 0 });
  }

  /** 过期清理：先删文件再删记录（顺序反了会留下孤儿文件，永远没人清） */
  let lastCloudSweep = 0;
  async function sweepCloud(force) {
    const t = nowMs();
    if (!force && t - lastCloudSweep < SWEEP_INTERVAL) return;
    lastCloudSweep = t;
    try {
      /* 每次最多 5 条：清理是搭车做的，不能让它把一次 poll 拖成几秒 */
      const r = await db.collection(COLL_OFFER)
        .where({ mode: 'cloud', expireAt: _.lt(t) })
        .limit(5)
        .get();
      const docs = (r && r.data) ? r.data : [];
      if (!docs.length) return;

      const ids = [];
      docs.forEach(function (d) {
        (d.files || []).forEach(function (f) {
          const fid = (f && f.path && cloudPathOk(f.path)) ? fileIdOf(f.path) : '';
          if (fid) ids.push(fid);
        });
      });

      if (app && ids.length) {
        for (let i = 0; i < ids.length; i += 50) {
          try { await app.deleteFile({ fileList: ids.slice(i, i + 50) }); }
          catch (e) { /* 删不掉不阻塞，下一轮再来 */ }
        }
      }

      await db.collection(COLL_OFFER)
        .where({ mode: 'cloud', expireAt: _.lt(t) })
        .remove();
    } catch (e) { /* 清理失败不该影响正常请求 */ }
  }

  /* =========================================================
   * 四、在线设备（心跳）
   * ---------------------------------------------------------
   * 不做 WebSocket（云函数一次性执行，没有常驻连接），
   * 靠 poll 顺便写一笔 lastSeen。客户端 25 秒才带一次 hb=1，
   * 不是每次轮询都写库 —— 否则写次数会跟着轮询次数一起涨。
   * ========================================================= */
  async function touchPresence(id, name) {
    const doc = { name: str(name, 40) || '未知设备', lastSeen: nowMs() };
    try {
      const r = await db.collection(COLL_PRESENCE).doc(id).update(doc);
      if (!r || !Number(r.updated)) throw new Error('no-doc');
    } catch (e) {
      try {
        await db.collection(COLL_PRESENCE).add(Object.assign({ _id: id }, doc));
      } catch (e2) { /* 并发插入撞 _id 时忽略 */ }
    }
  }

  async function listPresence() {
    try {
      const r = await db.collection(COLL_PRESENCE)
        .where({ lastSeen: _.gt(nowMs() - PRESENCE_TTL) })
        .orderBy('lastSeen', 'desc')
        .limit(20)
        .get();
      return (r && r.data) ? r.data : [];
    } catch (e) { return []; }
  }

  /* =========================================================
   * 五、轮询（一个接口返回全部增量，省调用次数）
   * ---------------------------------------------------------
   * 参数：
   *   since       上次拿到的最大 createdAt（文字增量）
   *   offerSince  上次拿到的最大 offer createdAt（新 offer）
   *   answerFor   我在等这个 offer 的 answer
   *   device      我的 deviceId（过滤掉自己发的 offer）
   *   tz          设备时区
   *   hb          传 1 时写一次在线心跳，并返回在线设备列表
   *   name        设备名（写进心跳）
   * ========================================================= */
  async function poll(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const q = qs(event);

    const since = intOr(q.since, 0, 0, Number.MAX_SAFE_INTEGER);
    const offerSince = intOr(q.offerSince, 0, 0, Number.MAX_SAFE_INTEGER);
    const answerFor = str(q.answerFor, 80);
    const me = devId(q.device);
    const tz = tzOf(q, null);
    const today = dayKey(nowMs(), tz);
    const now = nowMs();

    const tasks = [];

    /* 文字增量：只在第一次（since=0）多给一点，之后只给真正新增的 */
    tasks.push(
      db.collection(COLL_TEXT)
        .where({ createdAt: _.gt(since) })
        .orderBy('createdAt', 'desc')
        .limit(50)
        .get()
        .then(function (r) { return (r && r.data) ? r.data : []; })
        .catch(function () { return []; })
    );

    /* 活跃 offer：★ 这里刻意**不再按 createdAt > offerSince 过滤**。
       原来那版是「只发增量」，而前端收到后是整体替换 S.offers ——
       于是下一轮 poll 增量为空，前端把卡片全清了：用户看到待接收提示
       闪几秒就消失，刷新又出现（offerSince 重置为 0）再消失。
       现在改成「每次给我此刻所有还活着的」，完整对象（带 SDP）仍然
       只发新增的，其余只发一个轻量摘要 live[]，前端按 id 合并。
       这样跨设备取走 / 发送方取消，卡片才会真的消失。 */
    tasks.push(
      db.collection(COLL_OFFER)
        .where({ status: _.in(['waiting', 'answering']) })
        .orderBy('createdAt', 'desc')
        .limit(POLL_OFFERS_MAX)
        .get()
        .then(function (r) { return (r && r.data) ? r.data : []; })
        .catch(function () { return []; })
    );

    const res = await Promise.all(tasks);
    const texts = res[0];
    /* 自己发的不回给自己；已被取走（claimer 非空）的也不该再显示成「待接收」 */
    const offers = res[1].filter(function (o) { return o.from !== me && !o.claimer; });

    texts.forEach(function (it) { it.archived = it.day !== today; });

    /* 在线设备：只有带 hb=1 的那次轮询才写心跳 + 查列表。
       每次都查的话，读次数直接翻倍，而设备列表一分钟更新一次就够用了。 */
    let devices = null;
    if (String(q.hb || '') === '1') {
      await touchPresence(me, q.name);
      devices = (await listPresence()).map(function (d) {
        return { id: d._id, name: d.name, lastSeen: d.lastSeen, self: d._id === me };
      });
    }

    /* 我等的 answer */
    let answer = null;
    if (answerFor) {
      try {
        const g = await db.collection(COLL_OFFER).doc(answerFor).get();
        const list = (g && g.data) ? (Array.isArray(g.data) ? g.data : [g.data]) : [];
        const o = list[0] || null;
        if (o && o.answerSdp) {
          answer = { offerId: answerFor, sdp: o.answerSdp, from: o.claimer, fromName: o.claimerName };
        } else if (o && o.status === 'answering' && !o.answerSdp) {
          answer = { offerId: answerFor, pending: true };
        }
      } catch (e) { /* 记录可能已被清理，当作没有 */ }
    }

    sweepOffers(false);
    sweepCloud(false);

    /* 完整对象（含 SDP）只发给「这一轮新出现的」：SDP 2~5KB，每秒全量重发
       等于白烧手机流量。老 offer 只给 live 摘要，约 60 字节/条。 */
    const fresh = [];
    const live = [];
    offers.forEach(function (o) {
      live.push({
        id: o._id,
        c: Number(o.claimCount) || 0,
        n: o.lastClaimerName || '',
        e: Number(o.expireAt) || 0
      });
      if (!offerSince || Number(o.createdAt) > offerSince) fresh.push(o);
    });

    return ok({
      now: now,
      texts: texts,
      offers: fresh.map(function (o) {
        /* 不要把别人的 SDP 发给无关设备 —— 只发元信息，收到 answer 时才需要 SDP。
           但接收方需要 offer 的 SDP 才能建连，所以「被允许接的人」必须拿到。
           这里简化处理：所有人可见 SDP（都过了 authOf，是同一个人的设备）。 */
        return {
          id: o._id,
          mode: o.mode || 'p2p',
          from: o.from,
          fromName: o.fromName,
          /* cloud 的文件里带 path（存储路径），但接收端只用 claim 换链接，
             这里把 path 抹掉，避免前端误用 */
          files: (o.files || []).map(function (f) {
            return { name: f.name, size: f.size, mime: f.mime };
          }),
          totalSize: o.totalSize,
          sdp: o.sdp,
          status: o.status,
          claimer: o.claimer,
          claimerName: o.claimerName,
          lastClaimerName: o.lastClaimerName || '',
          claimCount: Number(o.claimCount) || 0,
          expireAt: Number(o.expireAt) || 0,
          createdAt: o.createdAt
        };
      }),
      /* 此刻所有还活着的（含状态摘要）—— 前端拿它当权威列表，
         这样「别人取走了 / 发送方取消了」才能真的从卡片上消失。 */
      live: live,
      devices: devices,
      answer: answer
    });
  }

  /** 发送方主动取消 / 传完标记 */
  async function offerClose(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);
    const id = str(body && body.id, 80);
    if (!id) return fail(400, '缺少 id');

    /* 主动关闭云端中转 = 立刻删文件，不等 2 小时。
       用户点「删掉」的语义应该是「现在就没了」，而不是「两小时后没了」。 */
    try {
      const g = await db.collection(COLL_OFFER).doc(id).get();
      const list = (g && g.data) ? (Array.isArray(g.data) ? g.data : [g.data]) : [];
      const doc = list[0] || null;
      if (doc && doc.mode === 'cloud' && app) {
        const ids = (doc.files || [])
          .map(function (f) { return (f && cloudPathOk(f.path)) ? fileIdOf(f.path) : ''; })
          .filter(Boolean);
        for (let i = 0; i < ids.length; i += 50) {
          try { await app.deleteFile({ fileList: ids.slice(i, i + 50) }); }
          catch (e) { /* 删不掉交给过期清理 */ }
        }
        await db.collection(COLL_OFFER).doc(id).remove();
        return ok({ closed: id, deleted: true });
      }
    } catch (e) { /* 读不到就退化成只改状态 */ }

    try {
      await db.collection(COLL_OFFER).doc(id).update({
        status: str(body.status, 20) || 'done',
        updatedAt: nowMs()
      });
    } catch (e) { /* 已被清理也算成功 */ }
    return ok({ closed: id });
  }

  /* =========================================================
   * 四、文件传输历史
   * ---------------------------------------------------------
   * 只有元数据，没有文件。传完之后这里留一条痕，供日后回溯和小搜索。
   * ========================================================= */
  async function logWrite(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const body = bodyOf(event);

    const id = str(body && body.id, 80);
    if (!id) return fail(400, '缺少 id');

    const tz = tzOf(null, body);
    const ts = nowMs();
    const doc = {
      name: str(body.name, 180) || '未命名文件',
      size: intOr(body.size, 0, 0, Number.MAX_SAFE_INTEGER),
      count: intOr(body.count, 1, 1, OFFER_MAX_FILES),
      fileNames: Array.isArray(body.fileNames) ? body.fileNames.slice(0, OFFER_MAX_FILES).map(function (n) { return str(n, 180); }) : [],
      from: str(body.from, 40) || '未知设备',
      to: str(body.to, 40) || '未知设备',
      ok: body.ok === false ? false : true,
      day: dayKey(ts, tz),
      createdAt: ts
    };

    try {
      await db.collection(COLL_FLOG).add(Object.assign({ _id: id }, doc));
    } catch (e) {
      /* _id 重复 = 已经记过了，幂等返回，不报错 */
      return ok({ logged: id, dup: true });
    }
    return ok({ logged: id });
  }

  async function logList(event, headers) {
    const no = await needAuth(headers); if (no) return no;
    const q = qs(event);
    const tz = tzOf(q, null);
    const today = dayKey(nowMs(), tz);
    const days = intOr(q.days, 30, 1, TEXT_MAX_DAYS);
    const limit = intOr(q.limit, 200, 1, 500);
    const from = dayKey(nowMs() - (days - 1) * 86400000, tz);

    const r = await db.collection(COLL_FLOG)
      .where({ day: _.gte(from).and(_.lte(today)) })
      .orderBy('createdAt', 'desc')
      .limit(limit)
      .get();

    return ok({ items: (r && r.data) ? r.data : [] });
  }

  /* =========================================================
   * 导出
   * ========================================================= */
  return {
    poll: poll,
    textSend: textSend,
    textList: textList,
    textDel: textDel,
    offerCreate: offerCreate,
    offerAnswer: offerAnswer,
    offerClose: offerClose,
    cloudPrepare: cloudPrepare,
    cloudClaim: cloudClaim,
    logWrite: logWrite,
    logList: logList,
    _internal: {
      dayKey: dayKey, sweepOffers: sweepOffers, sweepCloud: sweepCloud,
      cloudPathOk: cloudPathOk, safeName: safeName
    }
  };
};
