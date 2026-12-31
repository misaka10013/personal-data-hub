/* =========================================================
 * 个人学习库 · 后端（2026-10-16 加，阶段 C）
 * ---------------------------------------------------------
 * 挂在 api 云函数上，由 index.js 用 **惰性 require** 加载：
 *     function learnLib() { return require('./learn.js')(ctx); }
 *
 * ★ 为什么独立成文件 + 惰性加载（这是本文件最重要的一个设计）
 *   部署是**整包替换**，如果一个模块在**加载期**抛错（少个括号、require 不到依赖），
 *   整个云函数就起不来 —— 36 条既有路由会跟着一起挂（博客的句子库/媒体/地图/时间日志）。
 *   惰性 require 把加载动作推到「第一次访问 /learn/* 时」：
 *     · 加载失败只让那一条 /learn/* 请求 500
 *     · routeMain 的 try/catch 会接住，其余 36 条路由完全不受影响
 *   代价是多一次 require 调用（有模块缓存，实际上只在第一次查表）。
 *
 * ★ 职责边界：**网页前端走的那条路**上，服务端只做「存 + 校验 + 计数」，不算 FSRS
 *   S / D / R 由前端用 ts-fsrs 算好提交（本文件只做范围校验后落库）。
 *   为什么：算两遍必然漂移 —— 前端算的与后端算的只要差一点，
 *   「练习中显示的 S/D/R」和「库里存的」就永远对不上，而这种错极难发现。
 *   安全性上不吃亏：learn_reviews 是**只追加的事件流**，
 *   将来任何一天都能拿它把全部状态重算一遍（这也正是「事件流是唯一事实源」的价值）。
 *
 *   ⚠️ **唯一的例外是 MCP 回写**（2026-11-27 加的 aiWrite）：AI 手里没有 ts-fsrs，
 *      它只给得出「记住了 / 没记住」。若也要求它传 fsrs 状态，结果只会是
 *      stateSanitize 返回空对象 → **事件记了但 due 不推进** → 那个词永远留在队列里。
 *      所以这条路在服务端算，用 learn-fsrs.js（与前端同一个 ts-fsrs 文件、同一组参数），
 *      并由 _tools/learn-fsrs-parity.cjs 对拍保证两边不漂。这是「故意算两遍」，
 *      与上面「不要算两遍」并不矛盾：那里是同一件事算两次，这里是**只有一边算得出来**。
 *
 * ★ 鉴权：学习库**全私有** —— 包括读接口。所有路由都要求 token。
 *   因此 learn_items **没有** isPublic 字段（比设计文档更简单也更安全）。
 *
 * ★ 幂等：每个条目/事件都带 rid。导入 1000 题重复点两次不能重复插。
 * ========================================================= */
'use strict';

/* 服务端 FSRS —— **只给 aiWrite（MCP 回写）用**，网页那条路仍由前端算。
   与前端 source/learn/js/fsrs.js 是同一套算法的两份实现，由 _tools/learn-fsrs-parity.cjs 对拍。
   ⚠️ 它 require 的 ./ts-fsrs.umd.js 与前端 source/learn/vendor/ 下那份是**同一个文件**，
      这是刻意的：只要文件相同，两边就不可能因为版本差异算出差值。 */
const learnFsrs = require('./learn-fsrs.js');

const COLL_PROJECTS = 'learn_projects';
const COLL_ITEMS = 'learn_items';
const COLL_REVIEWS = 'learn_reviews';
const COLL_GOALS = 'learn_goals';
const COLL_WEEKLY = 'learn_weekly_reviews';
/* 单例配置文档集合：只放 `schema` 一条，用来标记**这批数据的结构版本**（抄 Anki 的 col.ver） */
const COLL_META = 'learn_meta';
/* 日汇总集合：每 (天, 项目) 一行。**明细之外的第二层，专为长期统计而存在**。
   理由：learn_reviews 只增不减（FSRS 训练和单题历史都要它），但统计**不该逐条拉** ——
   一年后就 5 万条，前端每次开页要发 100 个请求，必然拖垮。汇总行一年最多 365×项目数，
   几十 KB，可以整段读。这就是数仓的「明细表 + 汇总表」。
   ⚠️ 汇总**只是缓存**，任何时候都能用 /learn/daily/rebuild 从明细重算，所以算错了不会丢数据。 */
const COLL_DAILY = 'learn_daily';

/* ⚠️ CloudBase 服务端单次查询 limit 上限就是 1000，超过必须分页。
   这不是「建议值」，是硬边界：写 2000 会直接被服务端拒掉或静默截断。 */
const PAGE_MAX = 1000;
/* 单次接口最多吐多少条明细（防前端一次拉爆 / 防上下文与流量失控） */
const BULK_MAX = 200;          /* 单次批量操作上限（一次太多会顶到函数 30s 超时） */
const LIST_DEFAULT = 200;
const LIST_MAX = 500;
/* 单次批量导入上限：一次 cloud 调用写太多会顶到 30s 超时（函数配置 Timeout=30） */
const IMPORT_MAX = 300;

const SH_TZ_MIN = 8 * 60;
const TYPES = ['memory', 'choice', 'fill'];
const MASK_TYPES = ['full', 'half'];
const GOAL_TOPICS = ['总量', '投入时长', '连续性', '掌握度'];
const RESULT_SET = ['correct', 'wrong', 'remembered', 'forgot', 'skipped'];

/* =========================================================
 * 数据结构版本（schema version）—— 抄 Anki 的 `col.ver`
 * ---------------------------------------------------------
 * ⚠️ 为什么必须有：结构一旦要变（比如以后把 item 拆成 note+card、或者给事件再加字段），
 *    必须能回答「这条数据是哪一代格式」。没有版本号时唯一的办法是写一堆
 *    `if (x.y !== undefined)` 的猜测分支 —— 分支只会越堆越多，而且永远删不掉。
 *    Anki 用 col.ver + SCHEMA_MIN/MAX + 逐级 if(ver < N) 迁移链解决了这件事，
 *    代价是它现在要维护 11→18 共 8 级迁移和一条反向降级链。
 * ⚠️ 规矩：**只升不降**。每次改结构：SCHEMA_VERSION + 1，并在下面 SCHEMA_LOG 记一行。
 *    读取方遇到 version < expected 要能兼容旧数据，遇到 > expected 要提醒「后端没更新」。
 * ========================================================= */
const SCHEMA_VERSION = 3;   /* v1=初始；v2=事件自包含快照；v3=日汇总层 */
const SCHEMA_LOG = {
  1: '初始结构：items 存内容+FSRS 状态，reviews 存 result / responseTimeMs / fsrsRating',
  2: '事件自包含快照：elapsed / ivl / lastIvl / s / d / state / reps（FSRS 训练的原料）',
  3: '新增 learn_daily 日汇总（每 天×项目 一行，统计读它，明细仍为唯一事实源）'
};

/* =========================================================
 * 小工具（与 index.js 保持同一套口径，但本文件自包含 —— 
 *   这样即使 index.js 以后改了工具函数，也不会悄悄改变学习库的行为）
 * ========================================================= */
function shNow() { return new Date(Date.now() + SH_TZ_MIN * 60000); }
function shDay() { return shNow().toISOString().slice(0, 10); }
/** ISO 8601 带 +08:00 —— 便于人看，也便于以后换时区分析 */
function shStamp() {
  const t = shNow();
  return t.toISOString().slice(0, 19) + '+08:00';
}
function isDayStr(s) {
  const t = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
  const d = new Date(t + 'T00:00:00Z');
  /* 只查形状会放过 2026-02-30 这种「格式对、日期不存在」的值 */
  return isFinite(d.getTime()) && d.toISOString().slice(0, 10) === t;
}
/** 日期加减（天）。用 UTC 算，避免本地时区在跨月/跨年边界上偏移一天。
 *  ⚠️ 不要用 `new Date(day).getTime() - n*86400000` 手搓：夏令时会让加减不等于整天，
 *     而这里的结果会直接当数据库区间边界用，差一天就等于少算一整天的复习。 */
function shiftDay(day, delta) {
  const d = new Date(String(day) + 'T00:00:00Z');
  if (!isFinite(d.getTime())) return '';
  d.setUTCDate(d.getUTCDate() + Number(delta || 0));
  return d.toISOString().slice(0, 10);
}
function clampInt(v, lo, hi, def) {
  const n = Number(v);
  if (!isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, Math.floor(n)));
}
function clampNum(v, lo, hi, def) {
  const n = Number(v);
  if (!isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}
/** 字符串截断（含长度上限校验，超长直接报错而不是静默截断 —— 
 *  静默截断会让用户以为存进去了，其实内容已经丢了半截） */
function str(v, max, def) {
  const s = String(v == null ? '' : v).trim();
  if (!s) return def == null ? '' : def;
  return s.length > max ? s.slice(0, max) : s;
}
function strStrict(v, max) {
  const s = String(v == null ? '' : v).trim();
  if (s.length > max) return { error: '内容过长（上限 ' + max + ' 字，实际 ' + s.length + ' 字）' };
  return { value: s };
}
function rid(prefix) {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function uniq(arr) {
  const seen = Object.create(null), out = [];
  arr.forEach(function (x) { if (!seen[x]) { seen[x] = 1; out.push(x); } });
  return out;
}

module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;

  /* =========================================================
   * 鉴权：统一在这儿做，**所有**接口（含读）都要过
   * ========================================================= */
  async function needAuth(headers) {
    const a = await authOf(headers);
    return a ? null : fail(401, '登录态无效或已过期，请重新登录');
  }

  function qs(event) {
    return (event && event.queryStringParameters) ? event.queryStringParameters : {};
  }
  function bodyOf(event) {
    try { return ctx.parseBody(event); }
    catch (e) { throw new Error('请求体解析失败：' + e.message); }
  }

  /* 分页取全部（按需，最多 maxPages 页）
     ⚠️ 不提供「无上限全量拉取」的口子：一旦某天数据涨到几万条，
        一个不带限制的接口会把函数内存和超时同时打爆。 */
  async function fetchAll(coll, build, maxItems, offset, fields) {
    const out = [];
    let skip = Math.max(0, Number(offset) || 0);
    /* 加 offset 是为了让**事件流可以真正翻页**：以前只能取「前 N 条」，
       而事件流一直在长，超过 N 就只能拿到最早的或最近的，中间永远取不到。 */
    while (out.length < maxItems) {
      let q = db.collection(coll);
      if (build) q = build(q);
      /* fields 只在体检这类「只要几个字段」的场景用：5 万条明细不投影会白搬几 MB。
         ⚠️ 用 typeof 判一下，不同 SDK 版本不一定都有 field() —— 没有就退回全字段，
            宁可慢一点也不能因为投影不可用而让整个接口失败。 */
      if (fields && typeof q.field === 'function') q = q.field(fields);
      const take = Math.min(PAGE_MAX, maxItems - out.length);
      const r = await q.skip(skip).limit(take).get();
      const list = (r && r.data) ? r.data : [];
      out.push.apply(out, list);
      if (list.length < take) break;
      skip += list.length;
    }
    return out;
  }

  /* =========================================================
   * 一、项目
   * ========================================================= */
  function projectSanitize(input) {
    const o = input && typeof input === 'object' ? input : {};
    const name = str(o.name, 80);
    if (!name) return { error: '项目名称不能为空' };
    return {
      value: {
        name: name,
        kind: str(o.kind, 40, '自定义'),
        desc: str(o.desc, 400),
        order: clampInt(o.order, 0, 9999, 0)
      }
    };
  }

  /** 项目列表的核心数据（不带 HTTP 包装）—— projectsList 与 boot 共用，
      避免「同一个口径写两遍，两遍慢慢不一致」。 */
  async function projectsData() {
    const docs = await db.collection(COLL_PROJECTS).orderBy('order', 'asc').limit(PAGE_MAX).get();
    const projects = (docs && docs.data) ? docs.data : [];

    /* 每个项目两个计数：题数 / 新题数。
       ⚠️ 这里**并行**查（原来是一个个项目串行 await）：
          项目数 ×2 次 count，串行时 12 次往返 ≈ 600ms，并行后只付一次延迟。
          2026-10-27 实测：这是 boot 接口在「缓存命中」路径上的主要耗时来源。
       为什么不用「把题目拉回来在内存里数」：题目几千条，那更贵。 */
    const stats = await Promise.all(projects.map(async function (p) {
      const col = db.collection(COLL_ITEMS);
      const [total, fresh] = await Promise.all([
        col.where({ projectId: p._id }).count().catch(function () { return { total: 0 }; }),
        col.where({ projectId: p._id, reps: 0 }).count().catch(function () { return { total: 0 }; })
      ]);
      return { p: p, total: total, fresh: fresh };
    }));

    const out = stats.map(function (x) {
      const p = x.p, total = x.total, fresh = x.fresh;
      return {
        _id: p._id, name: p.name, kind: p.kind || '', desc: p.desc || '',
        order: Number(p.order) || 0,
        /* status：'active' | 'archived'（2026-10-27 加）。
           ⚠️ 老数据没有这个字段，**必须在这里兜底成 active** ——
              如果让前端自己判空，任何一处漏判都会把正常项目当成归档项目、
              于是它不加载题目，表现是「题凭空消失」，而且不报错。
           ⚠️ 归档项目**照样查计数**：界面上要显示「已归档 · 10101 题」，
              没有这个数就只能显示 0，看起来像题被删了。 */
        status: (p.status === 'archived') ? 'archived' : 'active',
        archivedAt: p.archivedAt || '',
        /* itemsVersion：题目增删改时 +1（见 itemsOps 结尾的 bumpProjectVersion）。
           前端用它做「本地缓存还有效吗」的判断 —— 改题干但不改题数时，
           total 不会变，只有它会变。没有它就是「改了题但界面还是旧的」。 */
        itemsVersion: Number(p.itemsVersion) || 0,
        total: Number(total && total.total) || 0,
        fresh: Number(fresh && fresh.total) || 0
      };
    });
    /* 指纹里只需要 reviews 的总数：题目那部分前端自己用「每个项目的
       total + itemsVersion」拼签名，零额外查询（itemsVersion 就挂在项目上）。
       ⚠️ 为什么不用 items 的 max(updatedAt)：learn_items 上没有 updatedAt 索引，
          orderBy 会直接失败 —— 而这是「打开页面就会跑」的接口，不能赌。
          itemsVersion 是写题目时顺手 inc 的，反而更准（改内容也一定会变）。 */
    const revCnt = await db.collection(COLL_REVIEWS).count().catch(function () { return { total: -1 }; });

    return {
      items: out,
      total: out.length,
      /* _meta：给前端本地缓存用的「数据指纹」（2026-10-27 加）。
         ------------------------------------------------------------
         为什么需要：前端每次开页都要把全部题目拉一遍（4878 条约 16 个请求 / 6.3 秒）。
         有了指纹，前端可以先读本地缓存秒开，再拿这份指纹比对 ——
         一致就**一个题目请求都不发**，不一致才重拉。
         · 题目部分 → 用 items[].total + items[].itemsVersion（前端自己拼）
         · 练习记录 → reviewsTotal（只增不减，它变了统计就要重算） */
      _meta: { reviewsTotal: Number(revCnt && revCnt.total) }
    };
  }

  /** GET /learn/projects —— 项目列表 + 每项计数（计数用 count()，不拉全量明细） */
  async function projectsList(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    try {
      return ok(await projectsData());
    } catch (e) {
      return fail(500, '读取项目失败：' + e.message);
    }
  }

  /* =========================================================
   * 启动聚合 · GET /learn/boot（2026-10-27 加）
   * ---------------------------------------------------------
   * 为什么要有这个接口：
   *   前端原来启动是「16 个**串行**请求 / 3.2MB / 6.3 秒」。实测过，
   *   瓶颈不是数据量，是**往返次数** —— 每个请求 400~600ms，而其中大头是
   *   一次网络往返，不是传输那么点字节（8.4MB 那版也才 13.5 秒）。
   *   合成一个请求后，浏览器只付一次往返，库内多次查询走同地域内网（5~20ms/次）。
   *
   * 为什么带 since 参数：
   *   题目明细占了 3.2MB 里的 2.75MB。前端把上次的指纹存下来，这次带上；
   *   一致就**不返回 items**，前端用本地缓存 —— 二次打开从 6.3 秒降到 1 秒内。
   *   指纹由「每个项目的 total + itemsVersion + status」拼成，改题、增删题、
   *   归档/取消归档都会让它变，所以不存在「改了题但界面还是旧的」。
   *
   * ⚠️ 响应体上限：SCF 同步调用约 6MB。当前 4878 题 ≈ 3.2MB，还安全；
   *    真涨到 1 万题以上时要靠 since 命中（不传 items）来保住体积。
   * ========================================================= */
  function itemsStampOf(list) {
    /* 指纹必须包含**每一个**项目（含归档）：
       归档/取消归档会改变「哪一批题要加载」，漏掉它就会出现
       「刚取消归档，界面里还是没有题」。 */
    return list.map(function (p) {
      return p._id + ':' + (p.total || 0) + ':' + (p.itemsVersion || 0) + ':' + (p.status || 'active');
    }).join('|');
  }

  /** 拉一个项目的全部题目（口径与 itemsList 一致：createdAt 倒序） */
  async function fetchProjectItems(projectId) {
    const out = [];
    /* ⚠️ 顺序必须和 itemsList 用同一个（createdAt desc + 有 projectId 索引）。
       两处口径不一致会出现「列表里看到的题」和「练习抽到的题」不是同一批。 */
    for (let page = 1; page <= 40; page++) {
      const r = await db.collection(COLL_ITEMS).where({ projectId: projectId })
        .orderBy('createdAt', 'desc').skip((page - 1) * PAGE_MAX).limit(PAGE_MAX).get();
      const batch = (r && r.data) || [];
      for (const it of batch) out.push(it);
      if (batch.length < PAGE_MAX) break;
    }
    return out;
  }

  async function boot(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const since = str(q.since, 500);
    try {
      const pd = await projectsData();
      const stamp = itemsStampOf(pd.items);
      const itemsChanged = !since || since !== stamp;
      const projects = pd.items;

      if (itemsChanged) {
        for (const p of projects) {
          /* 归档项目不拉明细 —— 这就是「归档」存在的意义。 */
          if (p.status === 'archived') { p.items = []; continue; }
          p.items = await fetchProjectItems(p._id);
        }
      }

      const today = shDay();
      const from = shiftDay(today, -400);

      /* =========================================================
         复习明细：**默认只给「今天」**（2026-10-27 第五批）
         ---------------------------------------------------------
         为什么改：原来每次开页都把 400 天全部明细塞给前端（1541 条 / 630KB），
         而其中 80% 是**已经结束、早就不会再变**的历史。实测缓存命中的 1.3 秒里
         几乎全是这段传输。更要紧的是它随时间线性增长 ——
         一年后光开页就是 26MB。

         现在分两层：
           · reviews 明细 → 只给最近 `days` 天（默认 0 = 仅今天），
             用于「今天做了什么」这类需要逐条回看的场景；
           · daily 汇总   → 长期统计的唯一来源（每天每项目一行，一年也就几百行）。
         需要完整明细的只有统计页，它自己按需调 /learn/reviews（见前端 ensureReviews）。

         ⚠️ `days` 的上限放到 400（= 原来的窗口）只为**排查问题时临时放宽**，
            正常调用方一律用默认值。放宽时体积会立刻回到老样子。
         ========================================================= */
      const detailDays = clampInt(q.days, 0, 400, 0);
      const detailFrom = shiftDay(today, -detailDays);
      const reviews = await fetchAll(COLL_REVIEWS, function (qq) {
        return qq.where({ day: db.command.gte(detailFrom).and(db.command.lte(today)) })
          .orderBy('timestamp', 'asc');
      }, 20000);

      /* 日汇总：长期统计的唯一来源。
         ⚠️ 不加 where / orderBy：learn_daily 上**没有 day 索引**（实测只有 _id
            和 _openid），带 orderBy 会直接让这个「开页必跑」的接口失败。
            这个集合天生很小（天 × 项目），全量拉几百行是微秒级，不值得为它建索引。
         ⚠️ **走 shapeDaily 转换，不直接返回库里的扁平字段**：
            库里存的是 correct/wrong/... 一个个计数，而 /learn/daily 对外一直是
            n / answered / right / acc / byResult 这套形状。两条接口对同一份数据
            给出两种形状，前端必然要为它们各写一套解析 —— 那就是漂移的开始。
         ⚠️ 不做 field() 投影：投影在不同 SDK 版本上行为不完全一致，
            而这个接口是开页必经之路，宁可多传几个字节也不赌兼容性。 */
      const daily = (await fetchAll(COLL_DAILY, null, 5000)).map(shapeDaily);
      /* goals / weekly 数据量极小（个位数），不加 orderBy：
         这两个集合没有对应索引，orderBy 会直接报错 —— 而这是启动路径。 */
      const goals = await fetchAll(COLL_GOALS, null, PAGE_MAX);
      const weekly = await fetchAll(COLL_WEEKLY, null, PAGE_MAX);

      return ok({
        stamp: stamp,
        itemsChanged: itemsChanged,
        projects: projects,
        /* reviewDays：这批 reviews 覆盖的天数。前端据此判断「明细够不够算统计」，
           是 0 就代表只有今天 —— 统计页必须自己去拉全，不能拿这几十条硬算。 */
        reviews: reviews,
        reviewDays: detailDays,
        daily: daily,
        goals: goals,
        weekly: weekly,
        _meta: pd._meta,
        counts: {
          projects: projects.length, reviews: reviews.length,
          daily: daily.length, reviewDays: detailDays
        }
      });
    } catch (e) {
      return fail(500, '启动加载失败：' + e.message);
    }
  }

  /** POST /learn/projects —— add / update / delete */
  async function projectsOps(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    let body;
    try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }
    const action = String(body.action || '').trim();
    const now = shStamp();
    try {
      if (action === 'add') {
        const s = projectSanitize(body.item);
        if (s.error) return fail(400, s.error);
        const r = await db.collection(COLL_PROJECTS).add(Object.assign({}, s.value, {
          createdAt: now, updatedAt: now
        }));
        return ok({ action: 'add', id: (r && (r.id || r._id)) || null });
      }
      if (action === 'update') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        const s = projectSanitize(body.item);
        if (s.error) return fail(400, s.error);
        const r = await db.collection(COLL_PROJECTS).doc(id)
          .update(Object.assign({}, s.value, { updatedAt: now }));
        if (!Number(r && r.updated)) return fail(404, '未找到该项目或内容无变化');
        return ok({ action: 'update', updated: Number(r.updated) });
      }
      if (action === 'archive' || action === 'unarchive') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        /* 归档 = 标记这个项目「暂时不用」：
             · 前端启动时**不再拉它的题目明细**（这是它存在的意义 —— 降启动成本）
             · 不进抽题池、不进统计默认口径
             · 数据一条不删，随时 unarchive 恢复
           ⚠️ 为什么不直接删：2026-10-27 用户要把日语库下掉，但将来还要把
              高频错题收回来。删了项目 id 就断了，回流的历史对不上；归档保号。
           ⚠️ 用 update 而不是 set：只改 status/archivedAt 两三个字段，
              题目明细和计数一概不碰。 */
        const patch = action === 'archive'
          ? { status: 'archived', archivedAt: now, updatedAt: now }
          : { status: 'active', archivedAt: '', updatedAt: now };
        const r = await db.collection(COLL_PROJECTS).doc(id).update(patch);
        if (!Number(r && r.updated)) return fail(404, '未找到该项目');
        return ok({ action: action, id: id, status: patch.status });
      }
      if (action === 'delete') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        /* ⚠️ 删项目**不级联删题**：题目是费了工夫整理的，误删项目就把几百道题陪葬
           是不可接受的。先数一遍还有多少题，让调用方自己决定要不要继续。 */
        const left = await db.collection(COLL_ITEMS).where({ projectId: id }).count().catch(function () { return { total: 0 }; });
        const n = Number(left && left.total) || 0;
        if (n > 0 && body.force !== true) {
          return fail(409, '该项目下还有 ' + n + ' 道题，未删除', { itemCount: n });
        }
        const r = await db.collection(COLL_PROJECTS).doc(id).remove();
        return ok({ action: 'delete', removed: Number(r && r.deleted) || 0, orphanItems: n });
      }
      return fail(400, '未知操作：' + (action || '(空)'));
    } catch (e) {
      return fail(500, '写入项目失败：' + e.message);
    }
  }

  /* =========================================================
   * 二、题目
   * ========================================================= */
  /* defaultSource：走批量导入时默认标成 'import'。
     ⚠️ 为什么不让调用方自己写：source 的作用是支撑「导入题 vs 手写题的正确率对比」这个统计项，
        而导入的入口本来就在 `/learn/items action=import` 上 —— 让每一条数据自己声明来源，
        等于要求 AI 生成的那份 JSON 每条都记得带 source，迟早会漏。
        换句话说：「从哪个口子进来的」这件事，接口自己知道，就该接口来标。
        显式传了 source 的仍以显式值为准（未来句子库同步会传 'sentence'）。 */
  function itemSanitize(input, defaultSource) {
    const o = input && typeof input === 'object' ? input : {};
    const projectId = str(o.projectId, 64);
    if (!projectId) return { error: '缺少 projectId' };
    const type = str(o.type, 16);
    if (TYPES.indexOf(type) < 0) return { error: '未知题型：' + (type || '(空)') };

    const frontR = strStrict(o.front, 4000);
    if (frontR.error) return { error: '题干' + frontR.error };
    if (!frontR.value) return { error: '题干不能为空' };

    const out = {
      projectId: projectId,
      type: type,
      front: frontR.value,
      tags: [],
      note: str(o.note, 8000),
      /* 'ai' 是 2026-11-27 加的：AI 在对话里发现你不认识某个词，就地建题。
         单独成一类而不是塞进 manual，是因为它要回答的问题不同 ——
         「AI 随手建的题，后来真的练对了吗」，这个数只有分开统计才看得见。 */
      source: ['manual', 'import', 'sentence', 'ai'].indexOf(String(o.source)) >= 0
        ? String(o.source)
        : (defaultSource || 'manual')
    };

    /* srcId：句子库同步用（指回 sentences._id），回写时靠它定位 */
    if (o.srcId) out.srcId = str(o.srcId, 64);

    if (Array.isArray(o.tags)) {
      out.tags = uniq(o.tags.map(function (t) { return str(t, 40); }).filter(Boolean)).slice(0, 12);
    }

    /* —— 按题型各自的结构 —— */
    if (type === 'memory') {
      const backR = strStrict(o.back, 4000);
      if (backR.error) return { error: '答案' + backR.error };
      if (!backR.value) return { error: '记忆题必须有答案' };
      out.back = backR.value;
      out.maskType = MASK_TYPES.indexOf(String(o.maskType)) >= 0 ? String(o.maskType) : 'full';
      /* maskRange（手动指定遮盖范围）是纯新增字段，老数据没有也能跑 */
      if (Array.isArray(o.maskRange) && o.maskRange.length === 2) {
        out.maskRange = [clampInt(o.maskRange[0], 0, 4000, 0), clampInt(o.maskRange[1], 0, 4000, 0)];
      }
    } else if (type === 'choice') {
      if (!Array.isArray(o.options) || o.options.length < 2) return { error: '选择题至少要有 2 个选项' };
      if (o.options.length > 10) return { error: '选项最多 10 个' };
      out.options = o.options.map(function (t) { return str(t, 500); });
      if (out.options.some(function (t) { return !t; })) return { error: '选项内容不能为空' };
      if (!Array.isArray(o.answer) || !o.answer.length) return { error: '请指定正确答案' };
      const ans = uniq(o.answer.map(function (i) { return clampInt(i, 0, 9, -1); }))
        .filter(function (i) { return i >= 0 && i < out.options.length; }).sort(function (a, b) { return a - b; });
      if (!ans.length) return { error: '答案下标越界' };
      out.answer = ans;
      out.multi = ans.length > 1;
      out.explanation = str(o.explanation, 2000);
    } else {  /* fill */
      if (!Array.isArray(o.blanks) || !o.blanks.length) return { error: '填空题至少要有 1 个空' };
      if (o.blanks.length > 20) return { error: '空最多 20 个' };
      out.blanks = o.blanks.map(function (b) {
        const o2 = (b && typeof b === 'object') ? b : {};
        /* ⚠️ accept 可以是**字符串或字符串数组**：一个空常有多种合法写法
           （EV / 挣值 / 计划价值），这是真实需求，原型里就是这么建模的。
           统一**存成数组**（不用联合类型）—— 读的时候形状固定，
           前端不用写「是字符串就当数组」这种分支，那种分支最容易在某条路径上漏掉。 */
        let acc = o2.accept;
        if (typeof acc === 'string') acc = [acc];
        if (!Array.isArray(acc)) acc = [];
        acc = acc.map(function (x) { return str(x, 200); }).filter(Boolean).slice(0, 8);
        return { accept: acc, hint: str(o2.hint, 200) };
      });
      if (out.blanks.some(function (b) { return !b.accept.length; })) return { error: '每个空的答案不能为空' };
    }
    return { value: out };
  }

  /** GET /learn/items —— 列表（题库/搜索/标签/分页） */
  async function itemsList(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const projectId = str(q.project, 64);
    if (!projectId) return fail(400, '缺少 project 参数');
    const bank = str(q.bank, 16);
    const keyword = str(q.q, 60);
    const tag = str(q.tag, 40);
    const page = clampInt(q.page, 1, 10000, 1);
    const size = clampInt(q.size, 1, LIST_MAX, LIST_DEFAULT);

    try {
      let query = db.collection(COLL_ITEMS).where(
        bank && TYPES.indexOf(bank) >= 0 ? { projectId: projectId, type: bank } : { projectId: projectId }
      );
      /* ⚠️ 搜索/标签筛选在**内存里**做（先按项目取一批，再过滤再分页）。
         为什么不交给数据库：CloudBase 文档库的正则与数组查询能力有限，
         而且现在的数据量是「个人级」（几百到几千条），一次拉 500 条足够用。
         真涨到几万条时再换成服务端索引查询 —— 现在提前优化只是负担。 */
      const batch = await query.orderBy('createdAt', 'desc').skip((page - 1) * size).limit(size).get();
      let list = (batch && batch.data) ? batch.data : [];
      if (keyword) {
        const k = keyword.toLowerCase();
        list = list.filter(function (i) {
          return String(i.front || '').toLowerCase().indexOf(k) >= 0 ||
            String(i.back || ''.toLowerCase()).indexOf(k) >= 0 ||
            String(i.note || '').toLowerCase().indexOf(k) >= 0 ||
            (i.tags || []).some(function (t) { return String(t).toLowerCase().indexOf(k) >= 0; });
        });
      }
      if (tag) {
        list = list.filter(function (i) { return (i.tags || []).indexOf(tag) >= 0; });
      }
      /* ⚠️ count 必须是**总数**，不能是 list.length（那是本页条数）。
         2026-10-16 实测：项目里 1493 条，接口却返回 count=500 ——
         前端拿它显示「共 500 题」，和实际差 993 条，而且看起来完全正常。
         有搜索/标签筛选时筛在内存里，精确总数要再扫一遍全量，代价不值 ——
         那时退回本页条数并标明 exact:false，调用方自己知道要谨慎。 */
      let count = list.length;
      const exact = !keyword && !tag;
      if (exact) {
        try {
          const where = (bank && TYPES.indexOf(bank) >= 0)
            ? { projectId: projectId, type: bank } : { projectId: projectId };
          const cr = await db.collection(COLL_ITEMS).where(where).count();
          const t = cr && (cr.total != null ? cr.total : cr.count);
          if (t != null) count = Number(t);
        } catch (e) { /* 拿不到就退回本页条数，不影响列表本身 */ }
      }
      return ok({ items: list, page: page, size: size, count: count, exact: exact });
    } catch (e) {
      return fail(500, '读取题目失败：' + e.message);
    }
  }

  /** POST /learn/items —— add / update / delete / import（幂等） */
  /** 题目增删改后把项目的 itemsVersion +1 —— 前端本地缓存的失效依据。
   *  ⚠️ 用 inc 而不是读-改-写：并发两次写不会互相覆盖（读改写会丢掉一次 bump）。 */
  async function bumpProjectVersion(projectId) {
    if (!projectId) return;
    try {
      await db.collection(COLL_PROJECTS).doc(projectId)
        .update({ itemsVersion: db.command.inc(1), updatedAt: shStamp() });
    } catch (e) {
      /* bump 失败不让写入本身失败：最多让前端多拉一次全量，
         比「题写进去了但接口报错」轻得多。 */
    }
  }

  async function itemsOps(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    let body;
    try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }
    const action = String(body.action || '').trim();
    const now = shStamp();
    const coll = db.collection(COLL_ITEMS);

    /* ------------------------------------------------------------------
       本次写操作影响到的项目 → 全部成功后统一 bump itemsVersion。
       ----------------------------------------------------------------
       为什么要有这个：前端用 IndexedDB 缓存题目，靠「项目 itemsVersion 变了没」决定
       要不要重拉。不同步的话，改了题但界面还是旧的 —— 而且不报错，最难发现那类。
       ⚠️ 只在**真的写成功**之后打标：dryRun / 空操作 / 失败分支都不该 bump，
          否则每次打开导入预览都会让所有人的缓存失效。
       ------------------------------------------------------------------ */
    const touched = Object.create(null);
    async function done(payload) {
      const keys = Object.keys(touched);
      for (const pid of keys) await bumpProjectVersion(pid);
      return ok(payload);
    }

    try {
      if (action === 'add') {
        const s = itemSanitize(body.item);
        if (s.error) return fail(400, s.error);
        const r = await coll.add(Object.assign({}, s.value, freshState(), {
          rid: str(body.item && body.item.rid, 64) || rid('it'),
          createdAt: now, updatedAt: now
        }));
        touched[s.value.projectId] = 1;
        return done({ action: 'add', id: (r && (r.id || r._id)) || null });
      }

      if (action === 'update') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        const s = itemSanitize(body.item);
        if (s.error) return fail(400, s.error);
        /* ⚠️ 只更新内容字段，**不碰复习状态** ——
           否则「改个字」会把 S/D/R 一起清掉（历史白练）。 */
        const r = await coll.doc(id).update(Object.assign({}, s.value, { updatedAt: now }));
        if (!Number(r && r.updated)) return fail(404, '未找到该题或内容无变化');
        touched[s.value.projectId] = 1;
        return done({ action: 'update', updated: Number(r.updated) });
      }

      if (action === 'delete') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        /* 删之前先取 projectId：删完就查不到它属于哪个项目了，
           而 itemsVersion 是按项目 bump 的。多这一次读是值得的。 */
        let pid = '';
        try {
          const g = await coll.doc(id).get();
          pid = (g && g.data && g.data[0] && g.data[0].projectId) || '';
        } catch (e) { /* 取不到就跳过 bump，写入本身不受影响 */ }
        const r = await coll.doc(id).remove();
        if (pid) touched[pid] = 1;
        return done({ action: 'delete', removed: Number(r && r.deleted) || 0 });
      }

      /* —— 批量导入：一等的功能，不是附属 —— 
         三条纪律：
           ① 校验不通过**不中断整批**：逐条记错误，最后一起回报（坏数据不能搞崩导入）
           ② 幂等靠 rid：已存在的 rid 直接跳过，重复点两次不会插两份
           ③ 单批上限 IMPORT_MAX，超了让调用方自己分批（避免顶到 30s 超时） */
      if (action === 'import') {
        const arr = Array.isArray(body.items) ? body.items : [];
        if (!arr.length) return fail(400, 'items 为空');
        if (arr.length > IMPORT_MAX) {
          return fail(400, '单批最多 ' + IMPORT_MAX + ' 条（收到 ' + arr.length + ' 条），请分批提交');
        }
        const dryRun = body.dryRun === true;   /* 预检模式：只校验不写库 */

        const errors = [];
        const okItems = [];
        arr.forEach(function (raw, idx) {
          const s = itemSanitize(raw, 'import');   /* 走导入口子 → 默认 source='import' */
          if (s.error) { errors.push({ index: idx, rid: str(raw && raw.rid, 64), error: s.error }); return; }
          okItems.push(Object.assign({}, s.value, freshState(), {
            rid: str(raw && raw.rid, 64) || rid('it'),
            createdAt: now, updatedAt: now
          }));
        });

        /* 查已存在的 rid（一次查询，不逐条查库 —— 逐条查会把读请求数放大到 O(n)） */
        let skipped = 0;
        if (okItems.length) {
          const rids = okItems.map(function (x) { return x.rid; });
          const exist = await fetchAll(COLL_ITEMS, function (q2) { return q2.where({ rid: db.command.in(rids) }); }, PAGE_MAX);
          const have = Object.create(null);
          exist.forEach(function (d) { have[d.rid] = 1; });
          for (let i = okItems.length - 1; i >= 0; i--) {
            if (have[okItems[i].rid]) { okItems.splice(i, 1); skipped++; }
          }
        }

        if (dryRun) {
          return ok({ action: 'import', dryRun: true, total: arr.length, valid: okItems.length, duplicated: skipped, errors: errors });
        }
        let inserted = 0;
        for (const it of okItems) {
          try { await coll.add(it); inserted++; }
          catch (e) { errors.push({ index: -1, rid: it.rid, error: '写入失败：' + e.message }); }
        }
        /* 只有真写进去过才 bump（0 条插入 = 全是重复，缓存不用失效）。
           按 okItems 全标而不是逐条判成功：多标一个项目最多让它多拉一次，
           漏标则会让「导入了但界面看不到」。 */
        if (inserted > 0) okItems.forEach(function (it) { touched[it.projectId] = 1; });
        return done({ action: 'import', total: arr.length, inserted: inserted, duplicated: skipped, failed: errors.length, errors: errors });
      }

      /* —— 批量操作（阶段 L）——
         四种：加标签 / 删标签 / 批量删除 / 复制到其他项目。
         ⚠️ 加删标签用 where().update() **一次性写完**，不是逐条 update：
            500 条逐条写要 20 秒以上，直接顶到函数 30s 超时 ——
            而「批量」这个入口天生就是一次选很多的，必须一次写完。
         ⚠️ 复制必须**换新 rid**：rid 是**全局唯一**的（import 的查重不分项目），
            原样搬过去两份题会撞 rid —— 将来做「按 rid 更新」时就不知道更新到哪一份了。
         ⚠️ 复制出来的题**重置练习进度**（S/D/R 归零、due 清空）：
            「复制」的语义是副本，两个项目各自算自己的掌握度。 */
      if (action === 'bulk') {
        const op = str(body.op, 20);
        const ids = Array.isArray(body.ids)
          ? body.ids.map(function (x) { return str(x, 64); }).filter(Boolean)
          : [];
        if (!ids.length) return fail(400, '没有选中任何题目');
        if (ids.length > BULK_MAX) return fail(400, '单次最多处理 ' + BULK_MAX + ' 道（收到 ' + ids.length + ' 道），请分批');

        const $ = db.command;
        const sel = { _id: $.in(ids) };

        if (op === 'addTag' || op === 'delTag') {
          const tag = str(body.tag, 40);
          if (!tag) return fail(400, '缺少 tag');
          /* 先读一遍、只挑真正需要改的 —— 这样「重复加同一个标签」和
             「删一个本来就没有的标签」都是幂等的：不报错、也不会加出两份。 */
          const docs = await fetchAll(COLL_ITEMS, function (q2) { return q2.where(sel); }, BULK_MAX);
          const hit = docs.filter(function (d) {
            const has = (d.tags || []).indexOf(tag) >= 0;
            return op === 'addTag' ? !has : has;
          }).map(function (d) { return d._id; });
          if (!hit.length) {
            return ok({ action: 'bulk', op: op, tag: tag, changed: 0, scanned: docs.length,
              note: '这些题本来就是这个状态，没有需要改的' });
          }
          const wr = await db.collection(COLL_ITEMS).where({ _id: $.in(hit) }).update(
            op === 'addTag'
              ? { tags: $.push([tag]), updatedAt: now }
              /* ⚠️ `$.pull($.eq(tag))` 是**错的**，别改回去：它会生成
                 `{tags:{$pull:{$eq:"…"}}}`，而 CloudBase 的文档库直接拒
                 —— 报 `unknown top level operator: $eq`（2026-10-16 用
                 _tools/_probe-bulk-delTag.cjs 抓到）。$pull 要的是**值**本身。
                 这个错还很阴：整个 update 抛异常 → 前端只看到「操作失败」，
                 而「加标签」用的是 $.push 所以是好的，两件事看着不对称。 */
              : { tags: $.pull(tag), updatedAt: now }
          );
          docs.forEach(function (d) { if (d.projectId) touched[d.projectId] = 1; });
          return done({ action: 'bulk', op: op, tag: tag, scanned: docs.length,
            changed: Number(wr && wr.updated) || hit.length });
        }

        if (op === 'delete') {
          /* 先读一遍拿 projectId（删完就查不到了）。批量删除一次最多 BULK_MAX 条，
             这一次额外读换的是「删了但界面里还在」。 */
          const pre = await fetchAll(COLL_ITEMS, function (q2) { return q2.where(sel); }, BULK_MAX);
          const dr = await db.collection(COLL_ITEMS).where(sel).remove();
          pre.forEach(function (d) { if (d.projectId) touched[d.projectId] = 1; });
          return done({ action: 'bulk', op: 'delete', removed: Number(dr && dr.deleted) || 0 });
        }

        if (op === 'copy') {
          const target = str(body.targetProject, 64);
          if (!target) return fail(400, '缺少 targetProject');
          /* 目标项目必须真实存在 —— 否则会造出一批谁都看不见的「孤儿题」 */
          let tp = null;
          try { tp = await db.collection(COLL_PROJECTS).doc(target).get(); } catch (e) { tp = null; }
          const tpDoc = (tp && tp.data && tp.data.length) ? tp.data[0] : null;
          if (!tpDoc) return fail(400, '目标项目不存在（id: ' + target + '）');

          const docs = await fetchAll(COLL_ITEMS, function (q2) { return q2.where(sel); }, BULK_MAX);
          let copied = 0;
          const errs = [];
          for (const d of docs) {
            const cp = Object.assign({}, d);
            delete cp._id;
            cp.projectId = target;
            /* ★ 换新 rid：保留原 rid 做溯源 + 短随机后缀保证唯一（总长 ≤ 64） */
            cp.rid = String(d.rid || '').slice(0, 52) + '-cp' + Math.random().toString(36).slice(2, 6);
            Object.assign(cp, freshState());     /* 进度归零：副本就是新题 */
            cp.createdAt = now; cp.updatedAt = now;
            try { await coll.add(cp); copied++; }
            catch (e) { errs.push({ id: d._id, rid: d.rid, error: e.message }); }
          }
          if (copied > 0) touched[target] = 1;
          return done({ action: 'bulk', op: 'copy', targetProject: target, targetName: tpDoc.name || '',
            total: docs.length, copied: copied, failed: errs.length, errors: errs.slice(0, 20) });
        }

        return fail(400, '未知的批量操作：' + (op || '(空)') + '（可用：addTag / delTag / delete / copy）');
      }

      return fail(400, '未知操作：' + (action || '(空)'));
    } catch (e) {
      return fail(500, '写入题目失败：' + e.message);
    }
  }

  /** 新题的初始复习状态（FSRS 字段先置零，等第一次练习后由前端算好回填） */
  function freshState() {
    return {
      due: null, stability: 0, difficulty: 0, state: 0,
      reps: 0, lapses: 0, lastReview: null
    };
  }

  /* =========================================================
   * 三、取练习队列（纯优先级抽题）
   * ---------------------------------------------------------
   * 规则（用户 2026-10-15 已定，别自作主张改成加权）：
   *   ① 已到期（due <= 今天，due 升序）
   *   ② 新题（reps === 0）
   *   ③ 未到期但偏弱（R < 0.6）
   *   + **少给不补足**：绝不用「已掌握」的题凑数
   * ========================================================= */
  const LOW_R = 0.6;

  async function queue(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const projectId = str(q.project, 64);
    if (!projectId) return fail(400, '缺少 project 参数');
    const bank = str(q.bank, 16);
    const want = clampInt(q.n, 1, 200, 20);
    const today = shDay();

    try {
      const where = { projectId: projectId };
      if (bank && TYPES.indexOf(bank) >= 0) where.type = bank;
      /* ⚠️ 必须显式 orderBy：不加的话返回的是数据库自然序，
         而客户端那份实现（derive.js 的 drawCore）拿到的 items 是 createdAt 降序 ——
         同一条抽题规则在两端排出不同题序，配合「少给不补足」会导致
         同一批题每次抽到的子集都不同，严重时某几道题永远轮不到。
          由 `learn-page-check.cjs` 的「抽题规则跨端一致」那条断言抓到（2026-10-16）。 */
      const all = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(where).orderBy('createdAt', 'asc');
      }, PAGE_MAX);

      const dueArr = [], freshArr = [], weakArr = [];
      all.forEach(function (i) {
        /* 到期 或 从没练过 → 都是「该练」；R 只在练过的题上有意义 */
        if (i.reps > 0 && i.due && String(i.due).slice(0, 10) <= today) dueArr.push(i);
        else if (!i.reps) freshArr.push(i);
        else if (Number(i.stability) > 0 || Number(i.reps) > 0) {
          /* 未到期：只在「偏弱」时才补位。这里用 reps 少 + lapses 多当「偏弱」的代理 ——
             R 是前端算的、前端没回填时不能当依据（避免把没算过 R 的题误判成弱题）。 */
          if (Number(i.lapses) > 0 || Number(i.reps) < 2) weakArr.push(i);
        }
      });

      dueArr.sort(function (a, b) { return String(a.due).localeCompare(String(b.due)); });
      weakArr.sort(function (a, b) { return (Number(b.lapses) || 0) - (Number(a.lapses) || 0); });

      const picked = dueArr.concat(freshArr, weakArr).slice(0, want);
      return ok({
        items: picked, want: want, got: picked.length,
        /* 少给不补足：真实供需如实回报，让前端能说「今天只有 3 道该练的」而不是硬凑 */
        pool: { due: dueArr.length, fresh: freshArr.length, weak: weakArr.length, total: all.length },
        short: picked.length < want
      });
    } catch (e) {
      return fail(500, '取题失败：' + e.message);
    }
  }

  /* =========================================================
   * 四、提交复习
   * ---------------------------------------------------------
   * 一次调用做两件事（必须一起成功，否则事件流与状态会不一致）：
   *   ① 追加一条 learn_reviews（**只追加、永不修改**，唯一事实源）
   *   ② 更新 learn_items 的 FSRS 字段（前端算好传上来）
   * 支持单条（body.review）与批量（body.reviews，一次会话结束时提交）。
   * ========================================================= */
  function reviewSanitize(input) {
    const o = input && typeof input === 'object' ? input : {};
    const itemId = str(o.itemId, 64);
    if (!itemId) return { error: '缺少 itemId' };
    const result = str(o.result, 16);
    if (RESULT_SET.indexOf(result) < 0) return { error: '未知作答结果：' + (result || '(空)') };
    const out = {
      itemId: itemId,
      projectId: str(o.projectId, 64),
      type: TYPES.indexOf(String(o.type)) >= 0 ? String(o.type) : 'memory',
      result: result,
      /* responseTimeMs 是将来 AI 分析「是不是在硬想」的关键原料 —— 哪怕现在不用也要记 */
      responseTimeMs: clampInt(o.responseTimeMs, 0, 3600000, 0),
      /* ---------- 事件快照（2026-10-27 加，schema v2） ----------
         ⚠️ 为什么事件里要冗余一份 S/D/间隔：FSRS 训练个人参数需要**每张卡的历史序列**
            （elapsed / rating / 复习后 S、D），而题目上的 S/D 会被下一次复习覆盖。
            覆盖即永久丢失，且无法反推。Anki 的 revlog 自第一版就是自包含快照。
         ⚠️ 这些字段**不参与任何服务端判断**，只做范围钳制后原样存 —— 坏了也只是
            那一行训练样本失真，不会影响调度（调度状态始终以 learn_items 为准）。 */
      elapsed: clampInt(o.elapsed, 0, 36500, 0),
      ivl: clampInt(o.ivl, 0, 36500, 0),
      lastIvl: clampInt(o.lastIvl, 0, 36500, 0),
      s: clampNum(o.s, 0, 36500, 0),
      d: clampNum(o.d, 0, 10, 0),
      state: clampInt(o.state, 0, 3, 0),
      reps: clampInt(o.reps, 0, 1000000, 0),
      /* mode 是「这次复习从哪个入口来」的标签，只用于事后分析，不参与调度。
         ★ 2026-11-27 加 'chat'：MCP 回写的复习来自「AI 对话里被顺带测了一次」，
           与 due（按队列练）/free（随便练）/weak（专练弱项）/new（练新题）都不同。
           不加的话它们会被兜底成 'due'，于是「对话里测出的掌握度 vs 刷题测出的」
           这个最该看的对比，永远没有数据。 */
      mode: ['due', 'free', 'weak', 'new', 'chat'].indexOf(String(o.mode)) >= 0 ? String(o.mode) : 'due',
      goalId: str(o.goalId, 64),
      sessionId: str(o.sessionId, 64)
    };
    /* 选项展示顺序：选择题每次打乱，不记顺序就无法复盘「是不是被选项位置带偏了」 */
    if (Array.isArray(o.optionOrder)) {
      out.optionOrder = o.optionOrder.map(function (i) { return clampInt(i, 0, 9, 0); }).slice(0, 10);
    }
    if (o.fsrsRating != null) out.fsrsRating = clampInt(o.fsrsRating, 1, 4, 1);
    return { value: out };
  }

  /** 前端算好的 FSRS 状态（服务端只做范围校验后落库） */
  function stateSanitize(input) {
    const o = input && typeof input === 'object' ? input : {};
    const out = {};
    if (o.due !== undefined) {
      const d = String(o.due == null ? '' : o.due).slice(0, 10);
      out.due = isDayStr(d) ? d : null;
    }
    /* fsrsDueAt / lastReviewAt：**完整时间戳**（带 +08:00）。
       为什么要多存这两个：due 只到「天」，够队列判断用；但 ts-fsrs 的短周期步骤
       （10 分钟后）与 elapsed_days 都需要完整精度，压成天会让调度失真。
       ⚠️ 只做形状校验，不做回环校验 —— 这两个字段**不参与任何服务端判断**，
          只是原样存给前端下次读回，坏了也只是那一道题的 S/D/R 显示不准。 */
    const stamp = function (v) {
      const s = String(v == null ? '' : v).slice(0, 32);
      return /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(s) ? s : '';
    };
    if (o.fsrsDueAt !== undefined) out.fsrsDueAt = stamp(o.fsrsDueAt);
    if (o.lastReviewAt !== undefined) out.lastReviewAt = stamp(o.lastReviewAt);
    if (o.stability !== undefined) out.stability = clampNum(o.stability, 0, 36500, 0);
    if (o.difficulty !== undefined) out.difficulty = clampNum(o.difficulty, 0, 10, 0);
    if (o.reps !== undefined) out.reps = clampInt(o.reps, 0, 1000000, 0);
    /* lastIvl：本次复习排出的间隔。存它是为了让**下一次**复习能读到「上次隔了多久」，
       否则每次都得从 fsrsDueAt/lastReviewAt 反推，短周期（<1 天）会全被抹成 0。 */
    if (o.lastIvl !== undefined) out.lastIvl = clampInt(o.lastIvl, 0, 36500, 0);
    if (o.lapses !== undefined) out.lapses = clampInt(o.lapses, 0, 1000000, 0);
    if (o.state !== undefined) out.state = clampInt(o.state, 0, 3, 0);
    if (o.learningSteps !== undefined) out.learningSteps = clampInt(o.learningSteps, 0, 100, 0);
    if (o.lastReview !== undefined) {
      const d = String(o.lastReview == null ? '' : o.lastReview).slice(0, 10);
      if (isDayStr(d)) out.lastReview = d;
    }
    return out;
  }

  async function review(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    let body;
    try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }

    const list = Array.isArray(body.reviews) ? body.reviews : (body.review ? [body.review] : []);
    if (!list.length) return fail(400, '缺少 review 或 reviews');
    if (list.length > IMPORT_MAX) return fail(400, '单次最多提交 ' + IMPORT_MAX + ' 条');

    const now = shStamp(), day = shDay();
    try {
      const r = await commitReviews(list, now, day);
      /* ⚠️ 一条都没写成功时**必须报错，不能返回 200**。
         初版这里是直接 ok({written:0, failed:1}) —— 那等于「提交失败但接口说成功」，
         调用方只要漏看 failed 字段就会以为已经记上了（练习数据静默丢失，最难发现的那种）。
         由本地自检抓到（2026-10-16）。部分成功仍返回 200 + errors（批量场景需要它继续）。 */
      if (!r.written.length) {
        return fail(400, r.errors.length ? r.errors[0].error : '没有可写入的复习记录', { errors: r.errors });
      }
      return ok(sessionSummary(r.written, r.errors));
    } catch (e) {
      return fail(500, '提交复习失败：' + e.message);
    }
  }

  /* =========================================================
   * 四·一、落库内核 + 会话摘要（2026-11-27 抽出）
   * ---------------------------------------------------------
   * review()（网页前端提交）与 aiWrite()（MCP 回写）共用这两段。
   * ⚠️ 抽出来的动机只有一条：两条路必须写同一份事件、走同一套兜底规则。
   *    若各写一遍，「状态更新失败还算不算成功」「没给 lastReview 时兜底成哪天」
   *    这些细节迟早分叉 —— 而分叉的表现是统计数字慢慢对不上，且**不报错**。
   * ========================================================= */

  /** 会话级派生：答对率 / 耗时 —— 会话本身不落库（已定），这些数用的时候现算 */
  function sessionSummary(written, errors) {
    const right = written.filter(function (x) {
      return x.result === 'correct' || x.result === 'remembered';
    }).length;
    const answered = written.filter(function (x) { return x.result !== 'skipped'; }).length;
    const ms = written.reduce(function (a, x) { return a + (x.responseTimeMs || 0); }, 0);
    return {
      written: written.length,
      failed: errors.length,
      errors: errors,
      session: {
        sessionId: written.length && written[0].sessionId || '',
        answered: answered, right: right,
        acc: answered ? right / answered : 0,
        minutes: Math.round(ms / 60000)
      }
    };
  }

  /** 一批 review 落库：先追加事件、再推进题目状态。返回 { written, errors }。 */
  async function commitReviews(list, now, day) {
    const errors = [], written = [];
    for (let i = 0; i < list.length; i++) {
      const s = reviewSanitize(list[i]);
      if (s.error) { errors.push({ index: i, error: s.error }); continue; }
      const ev = Object.assign({}, s.value, {
        rid: str(list[i] && list[i].rid, 64) || rid('rv'),
        timestamp: now, day: day, createdAt: now
      });
      /* 事件先落库：宁可状态没推进，也不能丢事件（状态可由事件重算，反过来不行） */
      try { await db.collection(COLL_REVIEWS).add(ev); }
      catch (e) { errors.push({ index: i, error: '事件写入失败：' + e.message }); continue; }
      written.push(ev);

      const st = stateSanitize(list[i] && list[i].fsrs);
      if (Object.keys(st).length) {
        /* ⚠️ 只在调用方**没给** lastReview 时才用事件当天兜底 ——
           初版这里是无条件 `st.lastReview = day`，会把前端传来的精确复习日覆盖掉，
           于是「上次复习时间」永远等于今天，elapsed_days 恒为 0、S 涨不上去。
           这类错很隐蔽：数据看着都有值，只是每一道题的记忆强度都卡在原地。 */
        if (st.lastReview === undefined) st.lastReview = day;
        st.updatedAt = now;
        try { await db.collection(COLL_ITEMS).doc(ev.itemId).update(st); }
        catch (e) { errors.push({ index: i, error: '事件已记，但状态更新失败：' + e.message }); }
      }
    }

    /* 顺带把结构版本打进库（**整批只写一次**，不逐条写）。
       ⚠️ 用 set 覆盖而不是 update：这是单例配置文档，单账号无并发问题。
       ⚠️ 失败必须吞掉：版本只是元数据，绝不能因为写元数据失败而让复习落库报错。
          而且这个 catch 还有个副作用是好的 —— 集合不存在时 set 可能抛错，
          吞掉后接口照样成功，下次再试。 */
    if (written.length) {
      try {
        await db.collection(COLL_META).doc('schema').set({
          version: SCHEMA_VERSION, updatedAt: now, by: 'learn/review'
        });
      } catch (e) { /* 忽略：版本标记不是业务数据 */ }

      /* 维护日汇总（**同一批只算一次，不逐条写**）。
         ⚠️ 必须在 return 之前、且失败不能影响返回：汇总是统计用的缓存，
            明细已经落库了，缓存算漏了随时 rebuild 得回来。
         ⚠️ 为什么不放在「写事件」的循环里：那一层如果抛错，会让一条事件
            既没进明细也没进汇总，而事件的完整性比计数重要得多。 */
      try { await bumpDaily(written); } catch (e) { /* 忽略：缓存 */ }
    }
    return { written: written, errors: errors };
  }

  /* =========================================================
   * 四·二、MCP 回写（2026-11-27 加）
   * ---------------------------------------------------------
   * 场景：AI 在英语对话里顺带考了一个词，你没答上来 —— 这件事应该
   * 等价于「在学习库里做了一道记忆题」，而不是只在聊天记录里留个印象。
   *
   * 入口只有 mcp.js 的 write_review 工具，**刻意不挂 HTTP 路由**：
   *   鉴权在 mcp.js 的 learnWriteAuth 完成，这里不再验 HTTP token。
   * ⚠️ 所以这两个函数**绝不能**出现在 index.js 的路由表里 —— 那等于开了个无鉴权写口。
   *    统一 ai* 前缀命名也是为了以后 grep 得到「哪些是给 AI 的」。
   *
   * ★ 为什么服务端必须自己算 FSRS：见本文件头部「唯一的例外」那一段。
   * ★ 为什么 AI 只给 result 不给 rating：让 AI 判断「1~4 档里的哪一档」是不可靠的
   *   （它没有你的主观感受，只会一律给 3）。所以只收「记住 / 没记住」这种
   *   它能从行为上观察到的事实，rating 由 ratingOf 按既定口径派生。
   * ========================================================= */

  /** 项目定位：先当 id 试，再当名字试 —— AI 只记得住名字，记不住 _id */
  async function resolveProject(v) {
    const s = str(v, 64);
    if (!s) return null;
    try {
      const g = await db.collection(COLL_PROJECTS).doc(s).get();
      const d = g && g.data && g.data[0];
      if (d) return d;
    } catch (e) { /* 不是 id，往下当名字试 */ }
    const list = await fetchAll(COLL_PROJECTS, function (qq) { return qq.where({ name: s }); }, 5);
    return list[0] || null;
  }

  /* 项目清单（名字 + 条数）—— 只给「调用方必须收窄却不知道该收窄到哪」时用，
     所以走的是错误分支，不在正常路径上。7 个项目 = 7 次 count，
     换来 AI 一次就能选对，比它盲猜五六次便宜得多。 */
  async function projectMenu() {
    let ps = [];
    try { ps = await fetchAll(COLL_PROJECTS, function (qq) { return qq.orderBy('createdAt', 'asc'); }, 50); }
    catch (e) { return '（项目清单读取失败，请直接用 read_data(dataset=learn) 查看）'; }
    if (!ps.length) return '（库里还没有任何项目，先在网页上建一个）';
    const lines = [];
    for (let i = 0; i < ps.length; i++) {
      const c = await db.collection(COLL_ITEMS).where({ projectId: ps[i]._id }).count()
        .catch(function () { return { total: 0 }; });
      lines.push('- ' + (ps[i].name || '(未命名)') + '：' + (Number(c && c.total) || 0) + ' 条');
    }
    return '现有项目：\n' + lines.join('\n');
  }

  async function itemById(id) {
    if (!id) return null;
    try {
      const g = await db.collection(COLL_ITEMS).doc(id).get();
      const d = g && g.data && g.data[0];
      return d || null;
    } catch (e) { return null; }
  }

  /** 按 (项目, 题干) 找题 —— 建题前的查重键就是这两个。
      没有 lemma 那种形态归并，是**有意的取舍**：这个库是手动导入「我不熟的词」，
      导进来的就是原形；硬做屈折归并会把「一个词一条」变成「一个词一条 + 一堆别名」，
      在几百条的量级上，维护成本远大于收益。 */
  async function itemByFront(projectId, front) {
    const list = await fetchAll(COLL_ITEMS, function (qq) {
      return qq.where({ projectId: projectId, front: front });
    }, 12);
    if (!list.length) return null;
    /* 同题有多条时取**最早**的一条：其余是多手建出来的重复题，
       把复习摊到几条上，每条都永远到不了「已掌握」。 */
    list.sort(function (a, b) { return String(a.createdAt).localeCompare(String(b.createdAt)); });
    return list[0];
  }

  /** AI 建题（source='ai'）。back 必填 —— 空壳题进库，复习时无从判断对错。 */
  async function createItemForAi(projectId, front, back, tags, note) {
    if (!back) {
      return { error: '建新题必须给 back（释义）。空壳题进了库，复习时无从判断对错。' };
    }
    const s = itemSanitize({
      projectId: projectId, type: 'memory', front: front, back: back,
      tags: Array.isArray(tags) ? tags : [], note: note || '', source: 'ai'
    }, 'ai');
    if (s.error) return { error: s.error };
    const now = shStamp();
    const doc = Object.assign({}, s.value, freshState(), {
      rid: rid('it'), createdAt: now, updatedAt: now
    });
    const r = await db.collection(COLL_ITEMS).add(doc);
    doc._id = (r && (r.id || r._id)) || '';
    if (!doc._id) return { error: '建题成功但没拿到 id' };
    return { doc: doc };
  }

  /**
   * 跨项目取「今天该练的」（MCP read_review_queue）。
   * 与 queue() 的区别只有两条，但都很关键：
   *   ① **跨项目** —— 不指定 project 时扫全库，因为「对话里该塞哪个词」不该按项目切；
   *   ② **带 r（可提取性）** —— AI 要的不是「在不在库里」这个布尔值，而是
   *      「他现在大概忘到什么程度」。给布尔值，它会去回避你已经掌握的词。
   */
  async function aiQueue(opts) {
    const o = opts || {};
    const want = clampInt(o.limit, 1, 100, 20);
    const today = shDay();
    let projectId = '';
    let projectName = '';
    if (o.project) {
      const p = await resolveProject(o.project);
      if (!p) return { error: '找不到项目：' + o.project + '\n' + await projectMenu() };
      projectId = p._id;
      projectName = p.name || '';
    }
    /* 扫描上限：小库直接全拉（一次几百毫秒，代码最简单）。
       但「全拉再筛」在 1 万条的库上要翻上百页 —— 而到期 / 新题 / 偏弱这三类
       各自都有索引可用，所以超过上限就改成定向查询，而不是报错。
       ⚠️ 初版这里只做了「超过就报错，让人指定 project」。那段在真实数据上立刻现原形：
          日语库 10101 条，指定了项目照样超上限，于是 AI 拿到「请挑一个项目」，
          挑完再拿到同一句话，来回打转。上限必须能自己降级，不能只会拒绝。 */
    const SCAN_MAX = 4000;
    const _ = db.command;
    const where = projectId ? { projectId: projectId } : {};
    const now = new Date();

    const dueArr = [], freshArr = [], weakArr = [];
    let total = 0;

    const pushRec = function (i, arr) {
      arr.push({
        id: i._id,
        projectId: i.projectId,
        front: String(i.front || '').slice(0, 200),
        back: String(i.back || '').slice(0, 300),
        reps: Number(i.reps) || 0,
        lapses: Number(i.lapses) || 0,
        due: String(i.due || '').slice(0, 10),
        /* 两位小数够了：AI 要的是「大概忘了」这种量级判断，不是精确值 */
        r: Math.round(learnFsrs.retrievabilityOf(i, now) * 100) / 100
      });
    };

    /* count 不搬文档，几万条也是毫秒级 —— 先量一下再决定走哪条路 */
    try {
      const c = await db.collection(COLL_ITEMS).where(where).count();
      total = Number(c && c.total) || 0;
    } catch (e) { total = 0; }

    /* 不指定项目且全库过大 → 这时才必须让调用方收窄（跨项目定向查询要跑 7 次） */
    if (!projectId && total > SCAN_MAX) {
      return { error: '跨项目扫描太慢（全库 ' + total + ' 条，上限 ' + SCAN_MAX + '）。请挑一个项目带上：\n' + await projectMenu() };
    }

    const narrowed = total > SCAN_MAX;
    if (narrowed) {
      /* --- 大项目：定向查询（每类只取 want 条，够挑就行） --- */
      const q1 = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(Object.assign({}, where, { reps: _.gte(1), due: _.lte(today) })).orderBy('due', 'asc');
      }, want);
      q1.forEach(function (i) { pushRec(i, dueArr); });

      const q2 = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(Object.assign({}, where, { reps: 0 })).orderBy('createdAt', 'asc');
      }, want);
      q2.forEach(function (i) { pushRec(i, freshArr); });

      /* 偏弱 = lapses>0 或 reps<2，与上面全扫分支口径一致。
         拆成两问再合并：reps==1（不论有没有漏过）和 lapses>0（练过两次以上还在漏）。 */
      const q3 = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(Object.assign({}, where, { reps: 1 })).orderBy('lapses', 'desc');
      }, want);
      const q4 = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(Object.assign({}, where, { lapses: _.gte(1) })).orderBy('lapses', 'desc');
      }, want);
      const seen = Object.create(null);
      q3.concat(q4).forEach(function (i) {
        if (seen[i._id]) return;
        seen[i._id] = 1;
        pushRec(i, weakArr);
      });
    } else {
      const all = await fetchAll(COLL_ITEMS, function (qq) {
        return qq.where(where).orderBy('createdAt', 'asc');
      }, SCAN_MAX + 1);
      all.forEach(function (i) {
        if (i.reps > 0 && i.due && String(i.due).slice(0, 10) <= today) pushRec(i, dueArr);
        else if (!i.reps) pushRec(i, freshArr);
        /* 「偏弱」的判定与 queue() 逐字一致（lapses>0 或 reps<2）——
           两处用不同口径的话，对话里抽到的题和网页上抽到的题会不是同一批，
           而表现是「今天网页说练完了，对话里又给我一堆」。 */
        else if (Number(i.lapses) > 0 || Number(i.reps) < 2) pushRec(i, weakArr);
      });
    }

    dueArr.sort(function (a, b) { return String(a.due).localeCompare(String(b.due)); });
    weakArr.sort(function (a, b) { return (Number(b.lapses) || 0) - (Number(a.lapses) || 0); });

    const picked = dueArr.concat(freshArr, weakArr).slice(0, want);
    return {
      project: projectName || '(全部项目)',
      today: today,
      total: total,
      /* narrowed 时各池只取了 want 条，所以这几个数是下限而不是全量 —— 由 partial 标记 */
      partial: narrowed,
      pool: { due: dueArr.length, fresh: freshArr.length, weak: weakArr.length },
      items: picked,
      /* 少给不补足：绝不用已掌握的题凑数（与 queue() 同一条规矩） */
      short: picked.length < want
    };
  }

  /**
   * MCP 回写：把「对话里测出来的一次结果」写成一条 review，并推进 FSRS 状态。
   * payload = { project?, sessionId?, reviews: [{ itemId | front, result, ... }] }
   *   · 给了 itemId → 直接定位
   *   · 只给 front + project → 按题干查重；查不到且 create:true 就顺手建题
   */
  async function aiWrite(payload) {
    const p = payload || {};
    const list = Array.isArray(p.reviews) ? p.reviews : (p.review ? [p.review] : []);
    if (!list.length) return { error: '缺少 reviews（至少一条）' };
    if (list.length > 30) return { error: '单次最多 30 条 —— 对话里一次也测不了这么多，分批来' };

    const now = shStamp(), day = shDay();
    /* sessionId 让同一轮对话的多条复习能在库里归到一起（复盘「那次聊完记住了几个」）。
       不给就按分钟生成一个，保证同一次调用内一致。 */
    const sessionId = str(p.sessionId, 64) || ('chat-' + now.replace(/[^0-9]/g, '').slice(0, 14));
    let defaultProject = null;
    if (p.project) {
      defaultProject = await resolveProject(p.project);
      if (!defaultProject) return { error: '找不到项目：' + p.project + '（用 read_data(dataset=learn) 看有哪些项目）' };
    }

    const notes = [];
    const plan = [];

    for (let i = 0; i < list.length; i++) {
      const r = list[i] || {};
      const result = str(r.result, 16);
      if (RESULT_SET.indexOf(result) < 0) {
        notes.push({ index: i, skipped: '未知 result：' + (result || '(空)') +
          '（只能是 correct / wrong / remembered / forgot / skipped）' });
        continue;
      }
      let item = null;
      if (r.itemId) {
        item = await itemById(str(r.itemId, 64));
        if (!item) { notes.push({ index: i, skipped: '找不到题目 id：' + r.itemId }); continue; }
      } else {
        let proj = defaultProject;
        if (r.project) {
          proj = await resolveProject(r.project);
          if (!proj) { notes.push({ index: i, skipped: '找不到项目：' + r.project }); continue; }
        }
        if (!proj) { notes.push({ index: i, skipped: '没给 itemId，也没给 project —— 定位不到是哪道题' }); continue; }
        const front = str(r.front, 4000);
        if (!front) { notes.push({ index: i, skipped: '没给 itemId 也没给 front' }); continue; }
        item = await itemByFront(proj._id, front);
        if (!item) {
          if (r.create !== true) {
            notes.push({ index: i, skipped: '「' + front + '」不在「' + (proj.name || '') +
              '」里。要顺手建题请带 create:true 且给 back（释义）。' });
            continue;
          }
          const made = await createItemForAi(proj._id, front, r.back, r.tags, r.note);
          if (made.error) { notes.push({ index: i, skipped: made.error }); continue; }
          item = made.doc;
          notes.push({ index: i, created: front });
        }
      }
      plan.push({ item: item, r: r, result: result, index: i });
    }

    if (!plan.length) return { error: '没有一条能落地', notes: notes };

    /* 逐条算 FSRS —— 这里就是「服务端算」那句话的落点。
       ⚠️ now 传同一个时刻给所有条目：同一批里的时间必须一致，
          否则同一轮对话里的几条会按微秒差走出不同间隔，排查起来毫无头绪。 */
    const at = new Date(now);
    const rows = plan.map(function (x) {
      const rating = learnFsrs.ratingOf(x.result, { rating: x.r.rating, easy: x.r.easy === true });
      const g = learnFsrs.grade(x.item, rating, at);
      const prevLast = learnFsrs.anyDate(x.item.lastReviewAt) || learnFsrs.dateOfDay(x.item.lastReview);
      const elapsed = prevLast ? Math.round(Math.max(0, (at.getTime() - prevLast.getTime()) / 86400000) * 10) / 10 : 0;
      return {
        plan: x,
        payload: {
          /* ★ rid 用**确定性**拼法（session + 题目），而不是随机串。
             这是为了下面那道幂等 —— 随机 rid 的话每次重发都是新事件。 */
          rid: 'ai-' + String(sessionId).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 20) + '-' + x.item._id,
          itemId: x.item._id,
          projectId: x.item.projectId,
          type: x.item.type,
          result: x.result,
          fsrsRating: rating,
          responseTimeMs: clampInt(x.r.responseTimeMs, 0, 3600000, 0),
          mode: 'chat',
          sessionId: sessionId,
          /* 事件自包含快照（schema v2）：FSRS 训练需要每张卡的历史序列，
             而 items 上的 S/D 会被下一次复习覆盖，覆盖即永久丢失。 */
          elapsed: elapsed,
          ivl: g.intervalDays,
          lastIvl: Number(x.item.lastIvl) || 0,
          s: g.state.stability,
          d: g.state.difficulty,
          state: g.state.state,
          reps: g.state.reps,
          fsrs: g.state
        }
      };
    });

    /* —— 幂等：同一 (sessionId, 题目) 只记一次 ——
       ★ 为什么必须有：AI 侧超时重发是常态（客户端重试、网关卡顿、模型自己重试一次）。
         而答错记两次 = Again 连打两次 = S 掉两档，他看到的会是
         「我明明答对了，怎么反而退步了」。这类错不会报错，只会让人怀疑算法。
       ⚠️ 查重失败**不阻断**写入：宁可极偶发地多记一次，也不能因为查重这张表挂了
          就让整批复习写不进去（丢事件比重复记严重得多）。 */
    let dupNotes = [];
    let keep = rows;
    try {
      const rids = rows.map(function (r) { return r.payload.rid; });
      const had = await fetchAll(COLL_REVIEWS, function (qq) {
        return qq.where({ rid: db.command.in(rids) });
      }, 200);
      if (had.length) {
        const seen = Object.create(null);
        had.forEach(function (e) { seen[e.rid] = 1; });
        keep = [];
        rows.forEach(function (r) {
          if (seen[r.payload.rid]) {
            dupNotes.push({ index: r.plan.index, skipped: '本次会话里已经记过这一条了（同一 sessionId + 同一题），不重复写' });
          } else keep.push(r);
        });
      }
    } catch (e) { /* 查重不可用就照常写 */ }

    if (!keep.length) {
      return { error: '这几条在本次会话里都已经记过了，没有重复写入', notes: notes.concat(dupNotes) };
    }

    const res = await commitReviews(keep.map(function (r) { return r.payload; }), now, day);

    /* 建过题的项目要 bump itemsVersion，否则前端 IndexedDB 缓存不知道有新题 ——
       表现是「AI 说建好了，网页上刷新也看不见」。失败不影响数据，只影响缓存时机。 */
    const touched = Object.create(null);
    keep.forEach(function (r) { if (r.plan.item.projectId) touched[r.plan.item.projectId] = 1; });
    for (const pid of Object.keys(touched)) {
      try { await bumpProjectVersion(pid); } catch (e) { /* 缓存标记失败不算业务失败 */ }
    }

    return {
      written: res.written.length,
      failed: res.errors.length,
      errors: res.errors,
      notes: notes.concat(dupNotes),
      sessionId: sessionId,
      /* 回执逐条给「下次什么时候再见」—— AI 拿它决定下轮要不要换个说法再试一次 */
      reviews: keep.map(function (r) {
        const x = r.plan, pl = r.payload;
        return {
          front: String(x.item.front || '').slice(0, 40),
          result: x.result,
          rating: learnFsrs.RATING_NAME[pl.fsrsRating] || '',
          nextDue: (pl.fsrs && pl.fsrs.due) || '',
          r: Math.round(learnFsrs.retrievabilityOf(
            Object.assign({}, x.item, pl.fsrs || {}), at) * 100) / 100
        };
      })
    };
  }

  /* =========================================================
   * 四·五、日汇总层（learn_daily）
   * ---------------------------------------------------------
   * 为什么要有这一层（实测数据说明）：
   *   用户活跃日约 250 条复习事件。前端 boot 原本一次拉「最近 400 天、上限 2000 条」，
   *   2000 条在 2026-10-27 已用掉 1511 条 —— **再练两天就撞顶**，撞顶后统计会
   *   静默算小（不报错，只是数字变小）。而事件总数只会一直涨，永远不可能「拉全」。
   * 做法（与 Anki / 数仓同构）：
   *   明细：learn_reviews 只增不减 —— FSRS 训练、单题历史、导出都要它，永不删。
   *   汇总：learn_daily 每 (天, 项目) 一行，写入时增量维护；统计读这一层。
   * ⚠️ 汇总只是**可以从明细重算的缓存**，所以「算错」不构成数据风险：
   *    调用 /learn/daily/rebuild 覆盖重建即可。
   * ========================================================= */
  const DAILY_KEYS = ['correct', 'wrong', 'remembered', 'forgot', 'skipped', 'ms', 'fast', 'slow'];

  /* 汇总行的文档 id。用 `_` 连接而不是 `|`：
     CloudBase 各语言 SDK 的 docId 校验规则不完全一致（部分版本对特殊字符更严格），
     而 projectId 是十六进制、day 是 YYYY-MM-DD，都是安全字符 —— 用 `_` 谁都不会挑刺。
     ⚠️ 改这里等于改文档 id 规则，必须同时保证 rebuild 与 bumpDaily 都走同一个函数，
        否则会出现「实时累加写 A 文档、重建写 B 文档」的幽灵重复行。 */
  function dailyId(day, projectId) { return String(day) + '_' + String(projectId || ''); }

  function emptyDaily(day, projectId) {
    const d = { day: String(day), projectId: String(projectId || '') };
    DAILY_KEYS.forEach(function (k) { d[k] = 0; });
    return d;
  }

  /** 把一批事件压成 { _id: 汇总行 }。fast/slow 的阈值与前端 derive.js 保持一致（4s / 60s） */
  function dailyRollup(evs) {
    const map = {};
    for (let i = 0; i < evs.length; i++) {
      const ev = evs[i] || {};
      if (!isDayStr(ev.day)) continue;
      const id = dailyId(ev.day, ev.projectId);
      const d = map[id] || (map[id] = emptyDaily(ev.day, ev.projectId));
      if (DAILY_KEYS.indexOf(ev.result) >= 0) d[ev.result] += 1;
      const rt = clampInt(ev.responseTimeMs, 0, 3600000, 0);
      d.ms += rt;
      if (rt > 0 && rt < 4000) d.fast += 1;
      if (rt > 60000) d.slow += 1;
    }
    return map;
  }

  /**
   * 增量维护日汇总。**失败必须吞掉**：汇总是缓存，绝不能因为写缓存失败而让复习落库报错。
   * ⚠️ 为什么用 inc：inc 是原子操作，同一批里多条事件、甚至两个请求并发，都不会互相覆盖。
   * ⚠️ 为什么**不**靠 update 的返回值判断「文档是否存在」：
   *    CloudBase / Mongo 的 update 在不同版本里返回 `{updated:1}` 或 `{stats:{updated:1}}`，
   *    甚至可能返回空对象。一旦把「存在但返回结构不同」误判成「不存在」，
   *    就会走 set 分支 → **把当天已经累加好的计数整个覆盖掉**。
   *    这种错不会报错，只会让统计越来越小，属于最难查的一类。
   *    所以：**先 get 明确判存在**，再决定 update 还是 set。多一次读，换掉一个静默损坏的风险，值得。
   */
  async function bumpDaily(evs) {
    if (!evs || !evs.length) return 0;
    const _ = db.command;
    const map = dailyRollup(evs);
    const ids = Object.keys(map);
    let touched = 0;

    /* 取单文档（CloudBase 在不存在时可能返回 {data: []}，也可能抛错，两种都兜住） */
    async function readRow(id) {
      try {
        const r = await db.collection(COLL_DAILY).doc(id).get();
        const d = r && r.data;
        const doc = Array.isArray(d) ? (d[0] || null) : (d || null);
        return doc && doc._id ? doc : null;
      } catch (e) { return null; }
    }

    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      const d = map[id];
      const inc = { updatedAt: shStamp() };
      DAILY_KEYS.forEach(function (k) { inc[k] = _.inc(d[k]); });

      const exist = await readRow(id);
      try {
        if (exist) {
          await db.collection(COLL_DAILY).doc(id).update(inc);
        } else {
          /* 建初值。**所有计数键都要显式写 0**，否则以后 inc 作用在 undefined 上会得到 NaN，
             而 NaN 在界面上显示为「-」或空白，属于最难发现的一类坏数据。
             ⚠️ **不要把 `_id` 塞进 set 的 data**：文档 id 已经由 doc(id) 指定，
                再带一个 `_id` 会被服务端拒绝（严格模式报 _id 不允许修改/冲突）。
                2026-10-27 就在这栽过：set 全失败 → 被 catch 吞掉 → 汇总永远是 0 行，
                而接口照样返回 ok:true。凡是 catch，至少要留下一行日志。 */
          const init = Object.assign({ createdAt: shStamp() }, d, { updatedAt: shStamp() });
          try {
            await db.collection(COLL_DAILY).doc(id).set(init);
          } catch (e1) {
            /* set 失败多半是并发下别人刚建好 → 补一次增量，别把这一批丢掉 */
            try {
              await db.collection(COLL_DAILY).doc(id).update(inc);
            } catch (e2) {
              console.error('[bumpDaily] 写汇总失败', id, e2 && e2.message);
              throw e2;
            }
          }
        }
        touched++;
      } catch (e) {
        /* 单行失败不影响其它行，也不影响复习落库 —— 但必须留日志，否则坏了没人知道 */
        console.error('[bumpDaily] 单行失败', id, e && e.message);
      }
    }
    return touched;
  }

  /** 汇总行 → 对外形状（前端只认 n / answered / right / ms，不关心 5 种 result 的细分） */
  function shapeDaily(d) {
    const byResult = {};
    let n = 0;
    RESULT_SET.forEach(function (k) {
      const v = Number(d[k]) || 0;
      byResult[k] = v;
      n += v;
    });
    const skipped = byResult.skipped;
    return {
      day: d.day || '', projectId: d.projectId || '',
      n: n, answered: n - skipped, skipped: skipped,
      right: byResult.correct + byResult.remembered,
      acc: (n - skipped) ? (byResult.correct + byResult.remembered) / (n - skipped) : 0,
      ms: Number(d.ms) || 0, fast: Number(d.fast) || 0, slow: Number(d.slow) || 0,
      byResult: byResult
    };
  }

  function sumDaily(rows, keyOf) {
    const map = {};
    rows.forEach(function (r) {
      const k = keyOf(r);
      const acc = map[k] || (map[k] = { key: String(k), day: r.day, projectId: r.projectId,
        n: 0, answered: 0, skipped: 0, right: 0, ms: 0, fast: 0, slow: 0,
        byResult: { correct: 0, wrong: 0, remembered: 0, forgot: 0, skipped: 0 } });
      acc.n += r.n; acc.answered += r.answered; acc.skipped += r.skipped;
      acc.right += r.right; acc.ms += r.ms; acc.fast += r.fast; acc.slow += r.slow;
      RESULT_SET.forEach(function (x) { acc.byResult[x] += r.byResult[x]; });
    });
    return Object.keys(map).sort().map(function (k) {
      const a = map[k];
      a.acc = a.answered ? a.right / a.answered : 0;
      return a;
    });
  }

  /**
   * GET /learn/daily?from&to&group=day|project
   * ---------------------------------------------------------
   * 长周期统计的唯一入口。返回量级：一年 × 5 项目 ≈ 1825 行（约 300KB），
   * group=day 时压到 365 行（约 60KB）。前端一次就能拿全，不需要窗口上限。
   */
  async function dailyGet(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const to = isDayStr(q.to) ? String(q.to) : shDay();
    const from = isDayStr(q.from) ? String(q.from) : '2000-01-01';
    const group = ['day', 'project'].indexOf(String(q.group)) >= 0 ? String(q.group) : '';
    try {
      const where = (function () {
        const cmd = db.command;
        return from === '2000-01-01' ? { day: cmd.lte(to) } : { day: cmd.gte(from).and(cmd.lte(to)) };
      })();
      const raw = await fetchAll(COLL_DAILY,
        function (qq) { return qq.where(where).orderBy('day', 'asc'); }, 20000);
      const rows = raw.map(shapeDaily);
      const out = group === 'day' ? sumDaily(rows, function (r) { return r.day; })
        : group === 'project' ? sumDaily(rows, function (r) { return r.projectId; })
          : rows;
      return ok({
        items: out, count: out.length, group: group || 'none',
        from: from, to: to, rows: rows.length,
        /* 给前端一个「汇总是否完整」的自检口：daily 行数为 0 但有明细，说明还没 rebuild */
        covered: rows.length > 0
      });
    } catch (e) {
      return fail(500, '读取日汇总失败：' + e.message);
    }
  }

  /**
   * POST /learn/daily/rebuild —— 从明细覆盖重建日汇总（幂等，可重复跑）
   * ---------------------------------------------------------
   * 用途：① 上线初回填历史；② 任何时候怀疑汇总与明细不一致时的修复手段。
   * 先删区间内旧行再写，所以**重复执行结果相同**，不会叠加。
   * ⚠️ 单次重建区间别太大：函数超时 30s，扫描 1000 条/页约 0.3s，
   *    区间上限 400 天足够，一年以上分几次跑。
   */
  async function dailyRebuild(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    let body;
    try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }
    const to = isDayStr(body.to) ? String(body.to) : shDay();
    const from = isDayStr(body.from) ? String(body.from) : shiftDay(to, -400);
    if (!isDayStr(from)) return fail(400, 'from 日期格式应为 YYYY-MM-DD');
    try {
      const cmd = db.command;
      const where = { day: cmd.gte(from).and(cmd.lte(to)) };
      /* ① 清空区间内旧汇总（分页删，单次最多 1000 条） */
      let removed = 0;
      for (let guard = 0; guard < 20; guard++) {
        const r = await db.collection(COLL_DAILY).where(where).limit(PAGE_MAX).get();
        const list = (r && r.data) ? r.data : [];
        if (!list.length) break;
        for (let i = 0; i < list.length; i++) {
          try { await db.collection(COLL_DAILY).doc(list[i]._id).remove(); removed++; } catch (e) { /* 已不存在 */ }
        }
        if (list.length < PAGE_MAX) break;
      }
      /* ② 扫明细并重算 */
      const evs = await fetchAll(COLL_REVIEWS,
        function (qq) { return qq.where(where); }, 60000);
      const map = dailyRollup(evs);
      const ids = Object.keys(map);
      let written = 0, failed = 0, firstError = '';
      /* 批量并行写（每批 8 行）。串行写时，从「删光旧行」到「写完全部新行」之间
         汇总处于**半截状态**，窗口长度 = 行数 × 单次往返。2026-10-27 就撞过：
         首次回填 15 行串行写，用户正好在这期间打开统计页，读到前 7 行
         → 界面显示「7 行 · 覆盖 4 天」，而库里最终是 15 行 · 9 天。
         批内并行把这段窗口压到最短，前端另有「重建完成后自动刷新」兜底。 */
      const CONC = 8;
      for (let i = 0; i < ids.length; i += CONC) {
        const part = ids.slice(i, i + CONC);
        await Promise.all(part.map(async function (id) {
          /* ⚠️ 不带 `_id`：id 由 doc() 指定，data 里再出现会被拒（详见 bumpDaily 的注释）。
             catch 必须留痕：这个 bug 上次就是这样无声无息地过了「成功」响应，
             返回 rows:0 而界面只说「0 行」。 */
          const row = Object.assign({}, map[id], { createdAt: shStamp(), updatedAt: shStamp() });
          try {
            await db.collection(COLL_DAILY).doc(id).set(row);
            written++;
          } catch (e) {
            failed++;
            if (!firstError) firstError = (e && e.message) || String(e);
            console.error('[dailyRebuild] 写汇总失败', id, e && e.message);
          }
        }));
      }
      /* ⚠️ 「算出了行、却一行都没写进去」必须当失败返回。
         2026-10-27 就栽在这：接口 ok:true + rows:0，前端只能说「0 行」，
         看起来像数据库里没有数据，实际是写入被拒。宁可报错，也不许假装成功。 */
      if (ids.length && !written) {
        return fail(500, '汇总行一行都没写进去：' + (firstError || '原因未知'));
      }
      return ok({ from: from, to: to, reviews: evs.length, rows: written, removed: removed,
        failed: failed, firstError: firstError });
    } catch (e) {
      return fail(500, '重建日汇总失败：' + e.message);
    }
  }

  /* =========================================================
   * 五、统计（**只给计数，不给聚合**）
   * ---------------------------------------------------------
   * ⚠️ 这里刻意不做「算好 16 个统计板块」这件事。
   *   原因：那些统计函数在原型里已经用纯 JS 写好了（prototype-v3/js/data.js），
   *   如果服务端再写一遍就是**同一套逻辑两处实现** —— 必然漂移，
   *   而且以后改口径要改两遍、还得分清哪边是权威。
   *   所以：服务端只负责「按需给数」，统计在前端算（原型的 derive.js 原样复用）。
   *   本接口只返回几个计数，用途是自检 / 概览 / 让前端知道要不要分页拉。
   * ========================================================= */
  async function stats(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    try {
      const c = (coll, where) => {
        const q = db.collection(coll);
        return (where ? q.where(where) : q).count().then(function (r) { return Number(r && r.total) || 0; })
          .catch(function () { return 0; });
      };
      const [projects, items, reviews, goals] = await Promise.all([
        c(COLL_PROJECTS), c(COLL_ITEMS), c(COLL_REVIEWS), c(COLL_GOALS)
      ]);
      /* 今天练了几题 —— 今日台要用，单独给一个（避免前端为了一个数拉全量事件） */
      const today = await c(COLL_REVIEWS, { day: shDay() });
      return ok({
        counts: { projects: projects, items: items, reviews: reviews, goals: goals, todayReviews: today },
        today: shDay()
      });
    } catch (e) {
      return fail(500, '统计失败：' + e.message);
    }
  }

  /* =========================================================
   * GET /learn/meta —— 报告数据结构版本
   * ---------------------------------------------------------
   * ⚠️ 这个接口**只读**，且不参与任何业务判断。它的用途是：
   *    ① 让 AI 或人一眼看出库里是哪一代结构，不用读代码猜；
   *    ② 将来写迁移脚本时，先查它决定「要不要迁、从哪一级开始迁」；
   *    ③ 前后端版本不一致时能立刻发现（state='ahead' 说明后端函数没重新部署）。
   * 版本写入点只有一处：/learn/review 每批成功后覆盖写一次（见 review()）。
   *    「跟着业务写」而不是「部署时初始化」—— 因为部署脚本可能根本没跑，
   *    而只要还有人复习，版本就一定是真实的。
   * ========================================================= */
  async function metaGet(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    let doc = null, exist = false;
    try {
      const r = await db.collection(COLL_META).doc('schema').get();
      const d = r && r.data;
      doc = Array.isArray(d) ? (d[0] || null) : (d || null);
      exist = !!(doc && typeof doc.version === 'number');
    } catch (e) {
      /* 集合或文档不存在 = 从未写过版本（新环境 / 老数据）→ 按 v1 报 */
      exist = false;
    }
    const ver = exist ? doc.version : 1;
    return ok({
      version: ver,
      expected: SCHEMA_VERSION,
      /* uninitialized / outdated / ok / ahead 四态，够判断该怎么处理了 */
      state: !exist ? 'uninitialized'
        : (ver < SCHEMA_VERSION ? 'outdated' : (ver > SCHEMA_VERSION ? 'ahead' : 'ok')),
      log: SCHEMA_LOG,
      updatedAt: exist ? (doc.updatedAt || '') : '',
      /* 给读数据的人一句人话，省得他再去翻代码 */
      note: !exist
        ? '库里还没有版本标记（视作 v1）。任意一次复习落库后会自动写上当前版本。'
        : (ver < SCHEMA_VERSION
          ? '库里存在旧格式数据：读取时请兼容 v' + ver + ' 的字段缺省（事件里可能没有 elapsed/ivl/s/d/state）。'
          : (ver > SCHEMA_VERSION
            ? '库里的版本比当前云函数还新 —— 大概率是云函数没重新部署，请先部署 codefunctions/api。'
            : '结构与当前云函数一致。'))
    });
  }

  /** GET /learn/reviews —— 按区间取事件流（前端据此算全部统计） */
  async function reviewsList(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const from = isDayStr(q.from) ? String(q.from) : '';
    const to = isDayStr(q.to) ? String(q.to) : '';
    const max = clampInt(q.max, 1, PAGE_MAX * 4, PAGE_MAX * 2);
    /* offset：真正的事件流翻页（2026-10-27 加）。
       以前只有 max，等于「只能取排序后的前 N 条」—— 事件涨过 N 之后，
       前端要么只拿到最早的、要么只拿到最近的，中间那段**永远取不到**，
       而界面没有任何迹象。加 offset 才能把长区间完整取回。 */
    const offset = clampInt(q.offset, 0, 10000000, 0);
    /* ⚠️ order='desc' 是给**统计**用的（2026-10-16 加）。
       原因：fetchAll 取的是「排序后的前 max 条」，而事件流会一直长 ——
       用 asc 时，一旦总数超过 max，拿到的就是**最早的**那批，
       于是「最近的统计」反而全丢了（而界面看起来像坏了）。
       统计要的永远是**最近**的，所以让它 desc 取、前端再反转成 asc。
       默认 asc 是为了不改变既有调用方（AI 只读接口、导出）的语义。 */
    const desc = String(q.order || 'asc') === 'desc';
    try {
      const where = {};
      if (from || to) {
        const cmd = db.command;
        where.day = from && to ? cmd.gte(from).and(cmd.lte(to)) : (from ? cmd.gte(from) : cmd.lte(to));
      }
      const list = await fetchAll(COLL_REVIEWS,
        function (qq) {
          const w = Object.keys(where).length ? qq.where(where) : qq;
          return w.orderBy('timestamp', desc ? 'desc' : 'asc');
        }, max, offset);
      return ok({ items: list, count: list.length, from: from, to: to, offset: offset,
        order: desc ? 'desc' : 'asc', truncated: list.length >= max });
    } catch (e) {
      return fail(500, '读取复习记录失败：' + e.message);
    }
  }

  /* =========================================================
   * 六、学习目标
   * ---------------------------------------------------------
   * ⚠️ 进度**不落库**，全部从事件流派生（已定：不建打卡表）。
   *   本接口只做 CRUD，进度由前端用 derive.js 算。
   * ========================================================= */
  function goalSanitize(input) {
    const o = input && typeof input === 'object' ? input : {};
    const name = str(o.name, 80);
    if (!name) return { error: '目标名称不能为空' };
    const topic = GOAL_TOPICS.indexOf(String(o.topic)) >= 0 ? String(o.topic) : '总量';
    const deadline = str(o.deadline, 10);
    return {
      value: {
        name: name, topic: topic,
        unit: str(o.unit, 10, topic === '连续性' ? '天' : '题'),
        total: clampInt(o.total, 1, 1000000, 1),
        deadline: isDayStr(deadline) ? deadline : '',
        color: str(o.color, 20, '#7FB069'),
        obstacle: str(o.obstacle, 300),
        plan: str(o.plan, 300),
        linkedProject: str(o.linkedProject, 64)
      }
    };
  }

  async function goalsOps(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();
    const now = shStamp();
    try {
      if (method === 'GET') {
        const docs = await db.collection(COLL_GOALS).orderBy('createdAt', 'asc').limit(PAGE_MAX).get();
        return ok({ items: (docs && docs.data) ? docs.data : [] });
      }
      let body;
      try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }
      const action = String(body.action || '').trim();
      if (action === 'add') {
        const s = goalSanitize(body.item);
        if (s.error) return fail(400, s.error);
        const r = await db.collection(COLL_GOALS).add(Object.assign({}, s.value, {
          archived: false, createdAt: now, updatedAt: now
        }));
        return ok({ action: 'add', id: (r && (r.id || r._id)) || null });
      }
      if (action === 'update') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        const s = goalSanitize(body.item);
        if (s.error) return fail(400, s.error);
        const r = await db.collection(COLL_GOALS).doc(id).update(Object.assign({}, s.value, { updatedAt: now }));
        if (!Number(r && r.updated)) return fail(404, '未找到该目标或内容无变化');
        return ok({ action: 'update', updated: Number(r.updated) });
      }
      if (action === 'delete') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        const r = await db.collection(COLL_GOALS).doc(id).remove();
        return ok({ action: 'delete', removed: Number(r && r.deleted) || 0 });
      }
      /* 归档 ≠ 删除：已完成的目标留在库里当历史（用户说的「归档数据」）
         ⚠️ 加了 unarchive 这条回头路（2026-10-28）：之前只有 archive，
            误归档之后前端只剩「删掉重建」一条路 —— 两边必须对称。
         ⚠️ archived 不放进 goalSanitize：那样「编辑保存」会把归档状态一起覆盖掉。
            这里只 patch 两个字段，其余一律不动。 */
      if (action === 'archive' || action === 'unarchive') {
        const id = str(body.id, 64);
        if (!id) return fail(400, '缺少 id');
        const arc = action === 'archive';
        const r = await db.collection(COLL_GOALS).doc(id).update({ archived: arc, updatedAt: now });
        if (!Number(r && r.updated)) return fail(404, '未找到该目标');
        return ok({ action: action, archived: arc });
      }
      return fail(400, '未知操作：' + (action || '(空)'));
    } catch (e) {
      return fail(500, '目标操作失败：' + e.message);
    }
  }

  /* =========================================================
   * 七、每周复盘（_id = weekStart，天然幂等：同一周写两次是覆盖，不是新增）
   * ========================================================= */
  async function weeklyOps(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();
    const now = shStamp();
    try {
      if (method === 'GET') {
        const docs = await db.collection(COLL_WEEKLY).orderBy('weekStart', 'desc').limit(104).get();
        return ok({ items: (docs && docs.data) ? docs.data : [] });
      }
      let body;
      try { body = bodyOf(event); } catch (e) { return fail(400, e.message); }
      const weekStart = String(body.weekStart || '').slice(0, 10);
      if (!isDayStr(weekStart)) return fail(400, 'weekStart 必须是 YYYY-MM-DD');
      const doc = {
        weekStart: weekStart,
        keep: str(body.keep, 2000),
        problem: str(body.problem, 2000),
        tryNext: str(body.tryNext, 2000),
        next: str(body.next, 2000),
        updatedAt: now
      };
      try {
        const r = await db.collection(COLL_WEEKLY).doc(weekStart).update(doc);
        if (!Number(r && r.updated)) throw new Error('no-doc');
      } catch (e) {
        await db.collection(COLL_WEEKLY).add(Object.assign({ _id: weekStart }, doc, { createdAt: now }));
      }
      return ok({ weekStart: weekStart });
    } catch (e) {
      return fail(500, '复盘保存失败：' + e.message);
    }
  }

  /* =========================================================
   * 八、全量导出（**界面不做，只留保险**）
   * ---------------------------------------------------------
   * 为什么留：现在数据只在云数据库**一份**，没有本地副本。
   *   留个出口不是现在要用，而是万一要迁移/备份时不用改架构。
   * ========================================================= */
  /* ⚠️ 导出必须**可切片 + 说真话**（2026-10-16 改）：
     ① 事件流会一直长，而 HTTP 云函数的响应有大小上限 —— 一次导「全部」
        在数据多起来之后不是"少几条"，而是**整个请求失败**。所以支持按日期切片。
     ② 原来上限写死 `PAGE_MAX*50=25000` 且**不回传截断标记** ——
        导出来的文件静默少数据，而"看起来像是备份成功"，这比没有备份更危险。
        现在每个集合都回 `truncated`，调用方（_tools/learn-backup.cjs）据此继续翻页。
     ③ reviews 支持 from/to（按 day 切）；默认给一个安全上限，避免撞网关限制。 */
  const EXPORT_MAX_REVIEWS = 5000;   /* ≈1.2MB，留足余量给网关与内存 */
  /* 浏览器端分页拉的页大小：1500 条 ≈ 350KB。比 5000 保守 ——
     浏览器要在同一个页面里把几十页拼成一个文件，任何一页失败都要能整体重来。 */
  const EXPORT_PAGE_REVIEWS = 1500;

  async function exportAll(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const from = isDayStr(q.from) ? String(q.from) : '';
    const to = isDayStr(q.to) ? String(q.to) : '';
    /* only=reviews：翻页时只取事件流，不再重复搬 4878 道题（每页白搬 2MB 没有意义） */
    const only = String(q.only || '') === 'reviews';
    const maxRev = clampInt(q.maxReviews, 100, EXPORT_MAX_REVIEWS, EXPORT_MAX_REVIEWS);
    const offset = clampInt(q.offset, 0, 1000000, 0);
    try {
      const cmd = db.command;
      const revWhere = (from || to)
        ? { day: from && to ? cmd.gte(from).and(cmd.lte(to)) : (from ? cmd.gte(from) : cmd.lte(to)) }
        : null;
      /* ⚠️ 一定要回一个**事件总数**：分页导出如果没有总数，调用方只能"看着差不多"，
         而备份最危险的失败恰恰是「看起来成功、其实少了一截」。有它才能逐页核对。 */
      const totalReviews = await db.collection(COLL_REVIEWS)
        .where(revWhere || {}).count()
        .then(function (r) { return Number(r && r.total) || 0; })
        .catch(function () { return -1; });
      const reviews = await fetchAll(COLL_REVIEWS, function (qq) {
        const w = revWhere ? qq.where(revWhere) : qq;
        return w.orderBy('timestamp', 'asc');   /* 升序：切片拼回来时顺序连续 */
      }, maxRev, offset);
      let projects = [], items = [], goals = [], weekly = [];
      if (!only) {
        const arr = await Promise.all([
          fetchAll(COLL_PROJECTS, null, PAGE_MAX * 5),
          fetchAll(COLL_ITEMS, null, PAGE_MAX * 20),
          fetchAll(COLL_GOALS, null, PAGE_MAX * 5),
          fetchAll(COLL_WEEKLY, null, PAGE_MAX)
        ]);
        projects = arr[0]; items = arr[1]; goals = arr[2]; weekly = arr[3];
      }
      const tr = {
        projects: projects.length >= PAGE_MAX * 5,
        items: items.length >= PAGE_MAX * 20,
        /* 语义变了：以前「满了」= 截断；分页之后它只表示「这一页满了」，
           到底还有没有，由 nextOffset / more 决定 */
        reviews: reviews.length >= maxRev,
        goals: goals.length >= PAGE_MAX * 5,
        weekly: weekly.length >= PAGE_MAX
      };
      const nextOffset = offset + reviews.length;
      return ok({
        exportedAt: shStamp(),
        range: { from: from, to: to },
        offset: offset,
        nextOffset: nextOffset,
        /* 有没有下一页：有总数就按总数算；count 失败（-1）时退回「这页满了就算还有」的保守判断 */
        more: totalReviews >= 0 ? (nextOffset < totalReviews) : (reviews.length >= maxRev),
        totalReviews: totalReviews,
        counts: {
          projects: projects.length, items: items.length, reviews: reviews.length,
          goals: goals.length, weekly: weekly.length
        },
        /* ⚠️ truncated=true 表示"这次没导全，请缩小范围或继续翻页"——
           备份脚本必须检查它，否则会得到一个静默少数据的"备份"。 */
        truncated: tr,
        anyTruncated: !!(tr.projects || tr.items || tr.goals || tr.weekly),
        data: { projects: projects, items: items, reviews: reviews, goals: goals, weekly: weekly }
      });
    } catch (e) {
      return fail(500, '导出失败：' + e.message);
    }
  }

  /**
   * GET /learn/health —— 一次性体检（只读，不动任何数据）
   * ---------------------------------------------------------
   * 为什么需要：备份/软删/日汇总都存在「悄悄不一致」的可能，而界面上看到的数字
   *   全是内存里算的，看不出库里真实的结构问题。
   * 检查项（都是能用数字说清的，不给"健康分"这种糊弄人的东西）：
   *   ① 各集合条数
   *   ② items.rid 重复 / 缺失 —— rid 是导入幂等键，重复意味着同一道题存了两份
   *   ③ 孤儿复习：reviews.itemId 找不到对应 items.rid（硬删过题就会产生）
   *   ④ 日汇总量之和 vs 明细条数（差 0 才算一致；不为 0 就该点 rebuild）
   * ⚠️ 全量扫明细很重（5 万条要 50 页），所以只投影 itemId/day 两个字段，
   *    而且这是**手动按钮**，不在 boot 里跑。
   */
  async function healthGet(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    try {
      const cnt = function (coll, where) {
        return db.collection(coll).where(where || {}).count()
          .then(function (r) { return Number(r && r.total) || 0; })
          .catch(function () { return -1; });
      };
      const c = await Promise.all([
        cnt(COLL_PROJECTS), cnt(COLL_ITEMS), cnt(COLL_REVIEWS),
        cnt(COLL_DAILY), cnt(COLL_GOALS), cnt(COLL_WEEKLY)
      ]);
      const rows = await Promise.all([
        fetchAll(COLL_ITEMS, null, 200000, 0, { _id: 1, rid: 1, projectId: 1 }),
        fetchAll(COLL_REVIEWS, null, 200000, 0, { itemId: 1, day: 1 }),
        fetchAll(COLL_DAILY, null, 200000, 0,
          { day: 1, correct: 1, wrong: 1, remembered: 1, forgot: 1, skipped: 1 })
      ]);
      const items = rows[0], revs = rows[1], daily = rows[2];

      /* ② rid 重复 / 缺失；同时建 _id 与 rid 两个索引，供 ③ 判孤儿用 */
      const seen = Object.create(null);
      const idSet = Object.create(null), ridSet = Object.create(null);
      let noRid = 0, dupCount = 0;
      const dupSample = [];
      items.forEach(function (it) {
        if (it._id) idSet[String(it._id)] = 1;
        const rid = String(it.rid || '');
        if (!rid) { noRid++; return; }
        ridSet[rid] = 1;
        if (seen[rid]) {
          dupCount++;
          if (dupSample.length < 5) dupSample.push(rid);
        } else seen[rid] = 1;
      });

      /* ③ 孤儿复习 + 事件日期跨度
         ⚠️ reviews.itemId 存的是**题目文档的 _id**，不是 rid。
            2026-10-27 线上实测踩过：只按 rid 比对时 1521 条全被判成孤儿（误报 100%）。
            两个集合都认，将来若有人把 itemId 改成存 rid 也不会再误报。 */
      let orphan = 0;
      const orphanSample = [];
      const days = Object.create(null);
      let minDay = '', maxDay = '';
      revs.forEach(function (r) {
        const id = String(r.itemId || '');
        if (!id || !(idSet[id] || ridSet[id])) {
          orphan++;
          if (orphanSample.length < 5) orphanSample.push(id || '(空 itemId)');
        }
        const d = String(r.day || '');
        if (d) {
          days[d] = 1;
          if (!minDay || d < minDay) minDay = d;
          if (!maxDay || d > maxDay) maxDay = d;
        }
      });

      /* ④ 汇总 vs 明细（口径与 dailyRollup 一致：n = 五种结果之和） */
      let dailyN = 0;
      daily.forEach(function (d) {
        dailyN += (Number(d.correct) || 0) + (Number(d.wrong) || 0) +
          (Number(d.remembered) || 0) + (Number(d.forgot) || 0) + (Number(d.skipped) || 0);
      });

      return ok({
        at: shStamp(),
        counts: { projects: c[0], items: c[1], reviews: c[2], daily: c[3], goals: c[4], weekly: c[5] },
        items: { total: items.length, noRid: noRid, dupRid: dupCount, dupSample: dupSample },
        reviews: {
          total: revs.length, orphan: orphan, orphanSample: orphanSample,
          days: Object.keys(days).length, minDay: minDay, maxDay: maxDay
        },
        daily: { rows: daily.length, n: dailyN, detail: revs.length, diff: revs.length - dailyN }
      });
    } catch (e) {
      return fail(500, '体检失败：' + e.message);
    }
  }

  /* =========================================================
   * 错题清单（2026-10-27 加）
   * ---------------------------------------------------------
   * 为什么单独一个接口：错题本要「每道题错了多少次」，这必须逐条看事件流；
   * 而事件流已经不再全量下到前端了。三条路：
   *   ① 前端拉全量明细自己算 → 又回到一年 26MB 的老问题
   *   ② 改用题目的 lapses 字段 → 实测 14050 道题里只有 33 道 lapses>0
   *      （lapses 只统计「复习阶段遗忘」，学习阶段答错不算），错题本会从几百条缩到 33 条
   *   ③ **在服务端聚合，只把结果传回去** ← 选这个，也就是 Anki 的做法
   * 实测：1541 条明细聚合出几十到几百道题，返回体几十 KB，且与「用了几年」无关。
   * ---------------------------------------------------------
   * ⚠️ 投影只取 4 个字段：全字段时一条 418B，4 个字段约 120B，
   *    服务端内部读取量直接降到 1/3。
   * ⚠️ 口径与改造前的前端完全一致（wrong / forgot / skipped 都算「错」），
   *    不在这里顺手"改进"—— 口径改动一次就要重新解释所有历史数字。
   */
  async function mistakesGet(event, headers) {
    const e401 = await needAuth(headers); if (e401) return e401;
    const q = qs(event);
    const days = clampInt(q.days, 1, 4000, 400);
    const to = shDay();
    const from = shiftDay(to, -days);
    try {
      const revs = await fetchAll(COLL_REVIEWS,
        function (qq) { return qq.where({ day: db.command.gte(from).and(db.command.lte(to)) }); },
        200000, 0, { itemId: 1, result: 1, timestamp: 1, projectId: 1 });
      const byItem = Object.create(null);
      let events = 0;
      for (let i = 0; i < revs.length; i++) {
        const r = revs[i];
        if (r.result !== 'wrong' && r.result !== 'forgot' && r.result !== 'skipped') continue;
        const id = String(r.itemId || '');
        if (!id) continue;
        events++;
        const o = byItem[id] || (byItem[id] = { itemId: id, times: 0, last: '', projectId: r.projectId || '' });
        o.times++;
        const ts = String(r.timestamp || '');
        if (ts > o.last) o.last = ts;
      }
      const items = Object.keys(byItem).map(function (k) { return byItem[k]; })
        .sort(function (a, b) { return b.times - a.times; });
      return ok({ items: items, total: items.length, events: events, days: days, from: from, to: to });
    } catch (e) {
      return fail(500, '读取错题清单失败：' + e.message);
    }
  }

  /* =========================================================
   * 九、多方法路由的「内部分发」
   * ---------------------------------------------------------
   * ⚠️ 为什么需要这一层：ROUTE_TABLE 的索引是 **path → 表项（1:1）**，
   *   建索引时遇到重复路径会**直接 throw**（那是有意的保护：重复＝静默丢路由）。
   *   所以「同一个路径既支持 GET 又支持 POST」不允许在表里写两条 ——
   *   只能在一条 null 表项里按 httpMethod 自己分。
   *   （2026-10-16 本地自检当场抓到：/learn/projects 与 /learn/items 各写了两条，
   *     若没抓到，模块加载即抛错 → 整包 36 条路由全部起不来。）
   * ========================================================= */
  /* =========================================================
   * AI 只读接口（阶段 K）
   * ---------------------------------------------------------
   * 三条纪律 —— 全部沿用 index.js 里既有的 AI 协议，**不自造一套**：
   *   ① 鉴权走**独立的只读 token**（`tl_readtoken/ai`），绝不复用登录 token：
   *      这个地址会被贴进 AI 提示词，等于半公开。
   *   ② 可由 `tl_meta/meta` 的 `aiDisabled` 在**服务端**关掉，不靠 AI 自觉。
   *   ③ **不做业务聚合**：只给「数据库能直接数出来」的条数 + 原始明细。
   *      掌握度分布 / 薄弱标签 / 恢复率这类派生指标交给 AI 自己算 ——
   *      前端 `derive.js` 里已经有那套算法，服务端再实现一遍必然漂移
   *      （同构逻辑两处实现＝迟早不一致，这是本项目反复踩过的坑）。
   * ========================================================= */
  var AI_FLAG = '⚑有误';            /* 与前端 Store.FLAG_TAG 保持一致 */
  var AI_LIMIT_DEFAULT = 100;
  /* ⚠️ 别再放大：网关对请求体有 100 KB 的硬上限，响应体同样不该赌；
     而且一次给 AI 几百条它就看不完了 —— 要分批读。 */
  var AI_LIMIT_MAX = 500;

  async function countOf(coll, where) {
    const cr = await db.collection(coll).where(where || {}).count();
    const t = cr && (cr.total != null ? cr.total : cr.count);
    return Number(t) || 0;
  }
  function aiInt(v, def, min, max) {
    const n = parseInt(v, 10);
    const x = Number.isFinite(n) ? n : def;
    return Math.min(Math.max(x, min), max);
  }
  function aiDay(v) { return isDayStr(String(v || '').slice(0, 10)) ? String(v).slice(0, 10) : ''; }
  function aiRound(v) { return (typeof v === 'number' && isFinite(v)) ? Math.round(v * 1000) / 1000 : v; }

  async function aiLearn(q, f) {
    const part = str(q.part, 20) || 'overview';

    /* ---------- 概览：条数与分类频次（都是「数出来」的） ---------- */
    if (part === 'overview') {
      const projects = await fetchAll(COLL_PROJECTS, function (qq) { return qq.orderBy('order', 'asc'); }, PAGE_MAX);
      const list = [];
      for (const p of projects) {
        /* ⚠️ 题数与题库构成必须用**精确计数**，不能用「拉一批再数长度」——
           `fetchAll` 有 PAGE_MAX(=1000) 上限，题数一超过就被**静默截断**。
           2026-10-16 实测踩到：概览显示「句子库：1000 题」而实际 1493 题，
           而 AI 拿到的正是这个错数字（明细接口的 total 反倒是对的，两边打架）。 */
        const totalN = await countOf(COLL_ITEMS, { projectId: p._id });
        const byType = {};
        for (const ty of TYPES) {
          const n = await countOf(COLL_ITEMS, { projectId: p._id, type: ty });
          if (n) byType[ty] = n;
        }
        /* 标签频次优先走数据库聚合（准确、不吃内存）；
           万一聚合不可用就退回「拉一批再数」，并在返回里标明可能不完整。 */
        let byTag = {}, tagExact = true;
        try {
          const $ = db.command.aggregate;
          const ag = await db.collection(COLL_ITEMS).aggregate()
            .match({ projectId: p._id })
            .unwind('$tags')
            .group({ _id: '$tags', n: $.sum(1) })
            .sort({ n: -1 })
            .limit(80)
            .end();
          /* ⚠️ 必须同时认 .list 与 .data：这个云开发环境的 aggregate().end() 放的是 .data，
             只认 .list 会让 byTag 恒为空（而 catch 不触发 → byTagExact 还会谎报 true）。
             2026-10-17 实测：概览 byTag={} 但明细里每张卡都有 tags。 */
          const rows = (ag && (ag.list || ag.data)) || [];
          rows.forEach(function (r) { if (r && r._id) byTag[r._id] = Number(r.n) || 0; });
        } catch (e) {
          tagExact = false;
          const its = await fetchAll(COLL_ITEMS, function (qq) { return qq.where({ projectId: p._id }); }, PAGE_MAX);
          its.forEach(function (it) {
            (it.tags || []).forEach(function (t) { byTag[t] = (byTag[t] || 0) + 1; });
          });
        }
        list.push({
          id: p._id, name: p.name, kind: p.kind || '', desc: p.desc || '',
          items: totalN, flawed: (byTag[AI_FLAG] || 0),
          byType: byType, byTag: byTag, byTagExact: tagExact
        });
      }
      let rev = { count: 0, from: null, to: null };
      try {
        const a = await db.collection(COLL_REVIEWS).orderBy('day', 'asc').limit(1).get();
        rev.from = (a.data && a.data[0] && a.data[0].day) || null;
        const b = await db.collection(COLL_REVIEWS).orderBy('day', 'desc').limit(1).get();
        rev.to = (b.data && b.data[0] && b.data[0].day) || null;
      } catch (e) { /* 空集合时忽略 */ }
      rev.count = await countOf(COLL_REVIEWS, {});
      const goalsN = await countOf(COLL_GOALS, {});

      const notes = [
        '这个接口只给条数与分类频次。**派生指标请你（AI）自己算** ——' +
          '掌握度分布、薄弱标签、恢复率、遗忘曲线，原料都在 part=items 的 S/D/R 与 part=reviews 的答题结果里。',
        'S/D/R 含义：S=稳定度（天）、D=难度（0~10）、R=当前可回忆概率（0~1，不存库需按 due/lastReview 现算）；' +
          'reps=练过次数、lapses=忘记次数、state=0新/1学习中/2复习中/3重学、due=下次到期日（没练过为 null）。',
        'tags 里含「' + AI_FLAG + '」的是用户自己标了「内容有误」的题 —— 值得优先看。',
        '复习事件（part=reviews）里的 result 是自评/判定结果，responseTimeMs 是这道题花了多少毫秒。'
      ];
      const md = [
        '# 学习库 · 概览', '',
        f.mdTable(['项目', '题数', '标了有误', '题库构成'],
          list.map(function (p) {
            const types = Object.keys(p.byType).map(function (k) { return k + ' ' + p.byType[k]; }).join('、');
            return [p.name, String(p.items), String(p.flawed), types || '—'];
          })),
        '',
        '复习记录 **' + rev.count + '** 条' +
          (rev.from ? '（' + rev.from + ' ~ ' + rev.to + '）' : '') + '　目标 **' + goalsN + '** 个',
        '',
        '## 下一步可以读',
        '- `?part=items&project=<id>&limit=100` —— 题目明细（含 S/D/R 与标签）',
        '- `?part=items&onlyFlawed=1` —— 只看标了「' + AI_FLAG + '」的题',
        '- `?part=reviews&from=YYYY-MM-DD&to=YYYY-MM-DD` —— 复习事件明细',
        '- `?part=goals` —— 学习目标与进度',
        '',
        '## 口径说明'
      ].concat(notes.map(function (n) { return '- ' + n; }));
      return f.mdOrJson(q, md.join('\n'), {
        learn: { part: 'overview', owner: '用户', projects: list, reviews: rev, goals: goalsN, notes: notes }
      });
    }

    /* ---------- 题目明细 ---------- */
    if (part === 'items') {
      const pid = str(q.project, 64);
      const where = pid ? { projectId: pid } : {};
      const onlyFlawed = String(q.onlyFlawed || '') === '1';
      if (onlyFlawed) where.tags = AI_FLAG;
      const lim = aiInt(q.limit, AI_LIMIT_DEFAULT, 1, AI_LIMIT_MAX);
      const off = aiInt(q.offset, 0, 0, 1e9);
      const total = await countOf(COLL_ITEMS, where);
      const r = await db.collection(COLL_ITEMS).where(where)
        .orderBy('createdAt', 'asc').skip(off).limit(lim).get();
      const rows = (r && r.data) ? r.data : [];
      const items = rows.map(function (it) {
        return {
          id: it._id, projectId: it.projectId, type: it.type, front: it.front,
          back: it.back, options: it.options, answer: it.answer, multi: it.multi,
          blanks: it.blanks, explanation: it.explanation, maskType: it.maskType,
          tags: it.tags || [], note: it.note || '',
          stability: aiRound(it.stability), difficulty: aiRound(it.difficulty),
          state: it.state, reps: it.reps, lapses: it.lapses,
          due: it.due || null, lastReview: it.lastReview || null,
          rid: it.rid, source: it.source, createdAt: it.createdAt
        };
      });
      const md = [
        '# 学习库 · 题目明细',
        '',
        '共 ' + total + ' 道，本次返回第 ' + (off + 1) + '–' + (off + items.length) + ' 道' +
          (pid ? '（项目 ' + pid + '）' : '（全部项目）') + (onlyFlawed ? '，只含标记「' + AI_FLAG + '」的' : ''),
        '',
        f.mdTable(['类型', '题干', '标签', 'S', 'D', '练过', '忘记', '到期'],
          items.map(function (it) {
            return [it.type || '', String(it.front || '').replace(/\s+/g, ' ').slice(0, 40),
              (it.tags || []).join(' '), String(it.stability || 0), String(it.difficulty || 0),
              String(it.reps || 0), String(it.lapses || 0), it.due || '—'];
          }))
      ];
      return f.mdOrJson(q, md.join('\n'), {
        items: {
          part: 'items', projectId: pid || null, onlyFlawed: onlyFlawed,
          total: total, offset: off, limit: lim, returned: items.length,
          hasMore: (off + items.length) < total, items: items
        }
      });
    }

    /* ---------- 复习事件明细 ---------- */
    if (part === 'reviews') {
      const from = aiDay(q.from), to = aiDay(q.to);
      const cond = {};
      if (from && to) cond.day = db.command.gte(from).and(db.command.lte(to));
      else if (from) cond.day = db.command.gte(from);
      else if (to) cond.day = db.command.lte(to);
      const lim = aiInt(q.limit, AI_LIMIT_DEFAULT, 1, AI_LIMIT_MAX);
      const off = aiInt(q.offset, 0, 0, 1e9);
      const total = await countOf(COLL_REVIEWS, cond);
      const r = await db.collection(COLL_REVIEWS).where(cond)
        .orderBy('day', 'desc').skip(off).limit(lim).get();
      const rows = (r && r.data) ? r.data : [];
      const list = rows.map(function (e) {
        return {
          id: e._id, itemId: e.itemId, projectId: e.projectId, type: e.type,
          result: e.result, fsrsRating: e.fsrsRating, responseTimeMs: e.responseTimeMs,
          mode: e.mode, goalId: e.goalId || '', day: e.day, timestamp: e.timestamp
        };
      });
      const md = [
        '# 学习库 · 复习事件',
        '',
        '共 ' + total + ' 条' + (from || to ? '（' + (from || '最早') + ' ~ ' + (to || '最新') + '）' : '') +
          '，本次返回 ' + list.length + ' 条（按日期倒序）',
        '',
        f.mdTable(['日期', '题型', '结果', '自评', '耗时(s)', '模式'],
          list.map(function (e) {
            return [e.day || '', e.type || '', e.result || '',
              e.fsrsRating == null ? '—' : String(e.fsrsRating),
              e.responseTimeMs ? (e.responseTimeMs / 1000).toFixed(1) : '—', e.mode || ''];
          })),
        '',
        '> result 的取值：correct 答对 / wrong 答错 / remembered 自评记住了 / forgotten 自评没记住 / skipped 跳过。',
        '> fsrsRating：1=没记住 2=有点印象 3=记住了 4=太简单。'
      ];
      return f.mdOrJson(q, md.join('\n'), {
        reviews: {
          part: 'reviews', from: from || null, to: to || null,
          total: total, offset: off, limit: lim, returned: list.length,
          hasMore: (off + list.length) < total, items: list
        }
      });
    }

    /* ---------- 学习目标 ---------- */
    if (part === 'goals') {
      const gs = await fetchAll(COLL_GOALS, function (qq) { return qq.orderBy('createdAt', 'asc'); }, LIST_MAX);
      const list = gs.map(function (g) {
        return {
          id: g._id, name: g.name, topic: g.topic, unit: g.unit,
          total: g.total, deadline: g.deadline, linkedProject: g.linkedProject || '',
          obstacle: g.obstacle || '', plan: g.plan || '', archived: !!g.archived, createdAt: g.createdAt
        };
      });
      const md = [
        '# 学习库 · 学习目标', '',
        f.mdTable(['目标', '指标', '总量', '截止', '障碍', '对策'],
          list.map(function (g) {
            return [g.name, g.topic || '', String(g.total || ''), g.deadline || '',
              String(g.obstacle).slice(0, 24), String(g.plan).slice(0, 24)];
          })),
        '',
        '> 注意：**已完成量不在这里** —— 它是由复习事件实时派生的（今日台自己算）。',
        '> 想知道某个目标的进度，请结合 `part=reviews` 里对应 goalId 的事件自己算。'
      ];
      return f.mdOrJson(q, md.join('\n'), {
        goals: { part: 'goals', total: list.length, items: list }
      });
    }

    return f.fail(400, '未知的 part：' + (part || '(空)') + '（可用：overview / items / reviews / goals）');
  }

  function methodOf(event) {
    return String((event && event.httpMethod) || 'GET').toUpperCase();
  }
  function projects(e, h) { return methodOf(e) === 'GET' ? projectsList(e, h) : projectsOps(e, h); }
  function items(e, h) { return methodOf(e) === 'GET' ? itemsList(e, h) : itemsOps(e, h); }

  return {
    projects: projects, items: items,
    boot: boot,
    projectsList: projectsList, projectsOps: projectsOps,
    itemsList: itemsList, itemsOps: itemsOps,
    queue: queue, review: review, stats: stats, reviewsList: reviewsList,
    metaGet: metaGet,
    dailyGet: dailyGet, dailyRebuild: dailyRebuild,
    goalsOps: goalsOps, weeklyOps: weeklyOps, exportAll: exportAll,
    healthGet: healthGet, mistakesGet: mistakesGet,
    aiLearn: aiLearn,
    /* ⚠️ 这两个**只给 mcp.js** 用，鉴权由 mcp.js 的 learnWriteAuth 完成，
       它们自己**不验 HTTP token**。绝不要挂到 index.js 的路由表上 ——
       那等于开了一个任何人可写的口子。 */
    aiQueue: aiQueue, aiWrite: aiWrite
  };
};
