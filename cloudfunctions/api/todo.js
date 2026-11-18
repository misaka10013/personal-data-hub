/* ============================================================
 * 用户 Todo · 事项中台后端（todo.js）
 * ------------------------------------------------------------
 * 定位：**只管存和看**。不生成周报、不做汇报、不做智能决策 ——
 *   那些是 AI 读走数据之后在 AI 侧做的事（用户 2026-10-28 定的边界）。
 *   平台自身的职责只有三件：
 *     ① 事项的增删改查（含 markdown 备注、四象限、标签、子任务）
 *     ② 重复任务的「懒结算」实例化（工作日报这类每天要出现的）
 *     ③ 给 AI 一个只读出口，让外面能把数据读走
 *
 * 架构：照 learn.js 的同款模式 —— `module.exports = function (ctx)`，
 *   由 index.js 惰性 require 并注入 { db, ok, fail, authOf, parseBody }。
 *   ⚠️ 不 require index.js（那是循环依赖），依赖方向单向。
 *   ⚠️ 本模块加载期出错只影响 /todo/*，不会拖垮媒体/时间日志/学习库 ——
 *      这是刻意保留的隔离属性，别为了少写一行改成顶层 require。
 *
 * 鉴权：**全部接口（含读）都要登录态**，与学习库同源（MisakaAuth 全站登录）。
 *   本模块不自己实现密码/token，只用 index.js 的 authOf。
 *
 * 重复任务的设计（★ 关键，别改错）：
 *   重复任务分「模板」和「实例」两种文档：
 *     · 模板：repeat != none 且没有 instanceOf —— 只描述规则，不在列表里显示
 *     · 实例：instanceOf = 模板 _id —— 真正出现在今天/日历里的那一条
 *   实例化是**懒结算**（DayLedger 同款思路）：不依赖定时器/后台任务，
 *     谁读今天的数据，就顺手把今天该有的实例补齐。
 *   ⚠️ 实例 _id 用 `r_<模板id>_<日期>` 固定生成 —— 这是**幂等键**：
 *     同一模板同一天不管被补几次，都只会有一条，不会重复长。
 *   ⚠️ 只补今天和未来的今天这一格，不回头补历史（历史那天的实例该在当天就生成了；
 *     如果没生成过，说明那天没打开过，补出来也只是空壳，还会污染统计）。
 * ============================================================ */
'use strict';

module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;

  /* ---------- 常量 ---------- */
  const COLL_ITEMS = 'todo_items';
  const COLL_META = 'todo_meta';
  const META_ID = 'meta';

  /* 一页上限。比学习库的 1000 保守 —— 事项带 markdown 正文，单条体积大得多，
     1000 条一次性搬回来可能几 MB，前端也用不上。 */
  const PAGE_MAX = 300;

  /* 清单字典。⚠️ 这是「显示名字典」，不是事项的取值约束 ——
     事项的 list 字段是**自由中文文本**（前端种下：收集箱 / 工作 / 生活 / 学习），
     所以校验一律按「非空 + 不超长」，别再拿这个数组去比对事项（见 healthGet）。 */
  const LISTS = ['inbox', 'work', 'life', 'study'];
  const STATUSES = ['todo', 'done', 'dropped'];
  const REPEATS = ['none', 'daily', 'weekly', 'monthly', 'yearly', 'workday'];
  const MAX_TITLE = 200;
  const MAX_NOTE = 60000;      // markdown 大文本框，给足空间（约 6 万字符）
  const MAX_TAG = 20;
  const MAX_TAGS = 12;
  const MAX_SUBS = 50;
  const MAX_SUB_TITLE = 200;
  const MAX_ESTIMATE = 1440;   // 一天最多 1440 分钟，超过肯定是填错了

  /* =========================================================
   * 一、基础工具
   * ========================================================= */

  /** 统一鉴权：所有导出的接口都必须先过这一关 */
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
  function methodOf(event) {
    return String((event && event.httpMethod) || 'GET').toUpperCase();
  }

  /** 字符串裁剪：去掉首尾空白并截到上限（不做 XSS 过滤 —— 前端渲染 markdown 时要自己转义） */
  function str(v, max) {
    if (v == null) return '';
    const s = String(v).trim();
    return max && s.length > max ? s.slice(0, max) : s;
  }

  /** 整数夹取：非法输入一律退回默认值，不抛错（前端填错不该让整个请求失败） */
  function clampInt(v, min, max, def) {
    const n = parseInt(v, 10);
    if (!isFinite(n)) return def;
    return Math.min(max, Math.max(min, n));
  }

  function asBool(v) {
    if (v === true || v === 1 || v === '1' || v === 'true') return true;
    return false;
  }

  /** 日期字符串校验：只认 YYYY-MM-DD，别的一律当空 */
  function ymd(v) {
    const s = str(v, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
  }

  /** 时间字符串校验：HH:mm（允许空，代表「只有日期没有具体时刻」） */
  function hhmm(v) {
    const s = str(v, 5);
    return /^([01]\d|2[0-3]):[0-5]\d$/.test(s) ? s : '';
  }

  /* 云函数跑在 UTC，全部日期口径必须显式换算到东八区，
     否则每天 08:00 之前「今天」会算成昨天（时间日志踩过这个坑）。 */
  function shToday(offsetDays) {
    const now = new Date();
    const t = new Date(now.getTime() + 8 * 3600 * 1000 + (offsetDays || 0) * 86400 * 1000);
    return t.toISOString().slice(0, 10);
  }

  function nowIso() { return new Date().toISOString(); }

  /** 生成一个可读的 id。不用数据库自动 _id：
      ① 导入时要能指定稳定 id，重复导入才不会产生两份
      ② 实例化的幂等键需要可组合的 id */
  function newId(prefix) {
    const t = Date.now().toString(36);
    const r = Math.random().toString(36).slice(2, 8);
    return (prefix || 't') + '_' + t + r;
  }

  /* =========================================================
   * 二、输入清洗
   * ========================================================= */

  /** 子任务清洗：{title, min, done}，加总即预计耗时 */
  function subsSanitize(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (let i = 0; i < input.length && out.length < MAX_SUBS; i++) {
      const s = input[i] || {};
      const title = str(s.title, MAX_SUB_TITLE);
      if (!title) continue;                     // 空标题的拆分子项直接丢掉，不留脏数据
      out.push({
        title: title,
        min: clampInt(s.min, 0, MAX_ESTIMATE, 0),
        /* days（2026-10-28 加）：日程台的子项可以「占几天」，用于时间线把一件大事
           按子项摊到连续几天。不加这个字段的话，它的时间线视图里跨天排布会全部塌回第 1 天。 */
        days: clampInt(s.days, 0, 365, 0),
        done: asBool(s.done)
      });
    }
    return out;
  }

  function tagsSanitize(input) {
    if (!Array.isArray(input)) return [];
    const out = [];
    for (let i = 0; i < input.length && out.length < MAX_TAGS; i++) {
      const t = str(input[i], MAX_TAG);
      if (t && out.indexOf(t) < 0) out.push(t);
    }
    return out;
  }

  /** 提醒配置：沿用「锚点 + 偏移数组」模型（那是「日程台」验证过的设计，
      一个事项要多个提醒点时，用数组比用单个时间字段省事得多）。
      offsets 单位是分钟，负数=提前。 */
  function remindSanitize(input) {
    if (!input || typeof input !== 'object') return null;
    const arr = Array.isArray(input.offsets) ? input.offsets : [];
    const offsets = [];
    for (let i = 0; i < arr.length && offsets.length < 8; i++) {
      const n = parseInt(arr[i], 10);
      /* 允许 ±30 天以内，超出多半是手滑（比如少打了小数点） */
      if (isFinite(n) && Math.abs(n) <= 43200) offsets.push(n);
    }
    /* mode / anchor（2026-10-28 加）：
       日程台算「下一次该响了」用的是 anchor（锚点时刻）+ offsets（偏移分钟数组）。
       我们原来只存 offsets，anchor 一丢，它的提醒中心就算不出具体时间 ——
       红点数字会永远对不上。mode 是它的提醒策略名（如「艾宾浩斯」），一并留着。 */
    const mode = str(input.mode, 20);
    const anchor = str(input.anchor, 40);
    if (!offsets.length && !mode && !anchor) return null;
    offsets.sort(function (a, b) { return a - b; });
    return {
      mode: mode,
      anchor: anchor,
      offsets: offsets,
      read: Array.isArray(input.read) ? input.read.slice(0, 32) : []
    };
  }

  /**
   * 把补丁包装成「整体替换」语义再交给 doc().update()。**别随手删**。
   *
   * 起因（2026-10-30 用户报「改 AI 建的事项提示同步失败」）：
   *   CloudBase 的 doc().update() 对**嵌套对象**做的是点路径深度合并
   *   （等价 $set: {'remind.mode': …}）。而 remind 在「没设提醒」时会被写成
   *   字面量 null，往 null 上创建子字段直接失败：
   *     [FailedOperation] Cannot create field 'anchor' in element {remind: null}
   *   整条 update 因此 500，前端只能报「同步失败，请检查网络」。
   *   实测库里 35 条有 32 条 remind=null —— 也就是说**改任何一条没设提醒的事项
   *   都会失败**，跟是不是 AI 建的毫无关系。
   *
   * cmd.set(v) 表示「这个字段整个变成 v」，跳过合并，null 也能被整体覆盖。
   * 我们这里每个键传的都是**完整值**（partial 更新只作用于顶层键，不作用于键内部），
   * 所以整体替换就是正确语义。
   */
  function patchSet(obj) {
    const out = {};
    const cmd = db.command;
    const canSet = cmd && typeof cmd.set === 'function';
    Object.keys(obj).forEach(function (k) {
      out[k] = canSet ? cmd.set(obj[k]) : obj[k];
    });
    return out;
  }

  /* 清单名归一（2026-11-01 加）。
     AI 习惯写英文枚举（inbox / work / life / study —— LISTS 里就是这个），
     而网页的清单是**中文自由文本**。英文名一旦落库，侧栏会凭空多出一个
     「work」清单，同时「工作」少一条数据，人只会以为丢数据了。
     这里把已知英文别名折回中文原名；不认识的保持原样（用户自建的中文清单不能被吃掉）。 */
  const LIST_ALIAS = { inbox: '收集箱', work: '工作', life: '生活', study: '学习' };
  function listNormalize(v) {
    const s = str(v, 20);
    if (!s) return '收集箱';
    return LIST_ALIAS[s.toLowerCase()] || s;
  }

  /**
   * 新建时的完整清洗。create 与 update 共用，靠 partial 区分：
   *   partial = true  → 只校验传进来的字段（未传的保持原值）
   *   partial = false → 补齐所有默认值（新建）
   * 返回值：{ value } 或 { error }
   */
  function itemSanitize(input, partial) {
    const o = input && typeof input === 'object' ? input : {};
    const v = {};
    const has = function (k) { return Object.prototype.hasOwnProperty.call(o, k); };

    if (!partial || has('title')) {
      const title = str(o.title, MAX_TITLE);
      if (!title) return { error: '标题不能为空' };
      v.title = title;
    }
    if (!partial || has('note')) v.note = str(o.note, MAX_NOTE);
    if (!partial || has('list')) {
      /* 清单名放宽为自由文本（2026-10-28 改）。
         起因：前端改为复用「日程台」的 UI，它的清单是用户可自行增删的自由列表
         （收集箱 / 工作 / 生活 / 学习 …）。旧逻辑把不在 LISTS 里的名字静默改成 'work'，
         而前端的筛选、侧栏计数都按清单名精确匹配 —— 一改就对不上，数据看着像丢了。
         现在只做「去空白 + 长度上限 + 空值兜底」，不再强制枚举。

         ★ 兜底值必须是 '收集箱'，不能是 'work'（2026-10-28 改）：
           前端清单字典是中文四选一，bridge.js 读不到就 `it.list || '收集箱'`。
           兜底写英文 'work' 会造出一条**前端看不见的幽灵清单** ——
           侧栏「清单」区里凭空多一个 work，而「工作」少了数据，人只会以为是丢数据。 */
      v.list = str(o.list, 20) || '收集箱';
    }
    if (!partial || has('tags')) v.tags = tagsSanitize(o.tags);
    if (!partial || has('important')) v.important = asBool(o.important);
    if (!partial || has('urgent')) v.urgent = asBool(o.urgent);
    if (!partial || has('prio')) v.prio = clampInt(o.prio, 0, 3, 2);
    if (!partial || has('status')) {
      const s = str(o.status, 12);
      v.status = STATUSES.indexOf(s) >= 0 ? s : 'todo';
    }
    if (!partial || has('date')) v.date = ymd(o.date);
    if (!partial || has('time')) v.time = hhmm(o.time);
    if (!partial || has('estimate')) v.estimate = clampInt(o.estimate, 0, MAX_ESTIMATE, 0);
    if (!partial || has('subs')) v.subs = subsSanitize(o.subs);
    if (!partial || has('repeat')) {
      const r = str(o.repeat, 12);
      v.repeat = REPEATS.indexOf(r) >= 0 ? r : 'none';
    }
    if (!partial || has('remind')) v.remind = remindSanitize(o.remind);
    if (!partial || has('goal')) v.goal = str(o.goal, 80);
    /* goalId（2026-10-31 加）：指向 todo_goals 的目标 id。
       ★ 与 goal 字符串**并存、不互斥**：goal 是给人/AI 读的一句话，
         goalId 是给机器做关联的外键。保留 goal 是为了让 200 条存量数据
         和 AI 只读接口一行都不改；goalId 为空就是「还没挂到目标上」。 */
    if (!partial || has('goalId')) v.goalId = str(o.goalId, 60);
    /* goalSort（2026-11-01 加）：**在这个目标内部**的执行顺序，从 1 开始。
       ★ 和 sort 是两个维度，别合并：sort 是列表里的通用排序，goalSort 只决定
         目标卡里「先做哪条」。混用一个数会互相踩 —— 在列表里拖一下就打乱阶段。
       0 = 从没排过顺序，此时前端回退按日期排。 */
    if (!partial || has('goalSort')) v.goalSort = clampInt(o.goalSort, 0, 9999, 0);
    if (!partial || has('link')) v.link = str(o.link, 500);
    if (!partial || has('sort')) v.sort = clampInt(o.sort, -999999, 999999, 0);
    /* 跨天数（2026-10-28 加）：日程台 UI 有「持续」字段，用来把一件事画成跨多天的条。
       我们原来没有这个字段，不补的话它的时间线视图会把跨天事项都压成单日。 */
    if (!partial || has('span')) v.span = clampInt(o.span, 1, 365, 1);
    if (!partial || has('src')) {
      const src = str(o.src, 10);
      v.src = (src === 'import' || src === 'ai') ? src : 'web';
    }
    return { value: v };
  }

  /* =========================================================
   * 二·五、备注修改历史（2026-10-31 加，A 方案）
   *
   * 起因：用户问「有没有变更记录（谁、何时、从什么改成什么）」。
   *   全量字段 diff 是 B 方案（要挂 17 个字段的所有写入出口 + 前端历史面板）；
   *   这一版**只做备注 note 这一项** —— 它是唯一「写丢了就找不回」的字段，
   *   占了实际内容改动的绝大部分；标题/日期/状态改错了肉眼立刻能看出来。
   *
   * 存储要点（★ 别随手改，改了会撑爆库）：
   *   ① 备注上限 6 万字，**绝不存全文**。存长度 + 「公共前后缀裁掉后剩下的中间段」
   *      （单侧最多 400 字）+ 前后缀长度。改错一个字时，中间段就恰恰是那一句，
   *      体积比全文小两个数量级，又比只存长度有用得多。
   *   ② 每条事项最多留 HIS_PER_ITEM 条，写完顺手删最老的 ——
   *      每天 append 一条工作日报，一年 365 条，不清就会无限长。
   *   ③ **写历史失败绝不影响主写入**：全程 try/catch 吞掉。
   *      历史是锦上添花，不能让它把「备注改成功」变成「备注改失败」。
   *
   * 「谁」的粒度受鉴权限制：全站单密码、token payload 里只有 exp 没有用户身份，
   *   所以只能区分 web（网页端）与 ai（AI 写接口，附带它自报的 clientId）。
   *   要精确到人得先改登录体系 —— 那不是这个功能该顺带解决的事。
   * ========================================================= */

  const COLL_NOTEHIS = 'todo_note_history';
  const HIS_PER_ITEM = 20;     // 每条事项保留的历史条数上限
  const HIS_MID_CHARS = 400;   // 单侧中间段存库上限
  const HIS_MID_MD = 120;      // 单侧中间段在 markdown 里显示上限

  /** 极简 diff：剥掉公共前缀/后缀，剩下的就是「这次到底动了哪一块」 */
  function noteDelta(a, b) {
    const x = String(a == null ? '' : a);
    const y = String(b == null ? '' : b);
    const n = Math.min(x.length, y.length);
    let p = 0;
    while (p < n && x.charCodeAt(p) === y.charCodeAt(p)) p++;
    let s = 0;
    while (s < n - p &&
      x.charCodeAt(x.length - 1 - s) === y.charCodeAt(y.length - 1 - s)) s++;
    const fromMid = x.slice(p, x.length - s);
    const toMid = y.slice(p, y.length - s);
    return {
      prefixLen: p,
      suffixLen: s,
      fromMidLen: fromMid.length,
      toMidLen: toMid.length,
      fromMid: fromMid.slice(0, HIS_MID_CHARS),
      toMid: toMid.slice(0, HIS_MID_CHARS)
    };
  }

  /** 压成单行：markdown 里一处改动不该把版面撑成十几行 */
  function oneLine(s, max) {
    const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
    return t.length > max ? t.slice(0, max) + '…' : t;
  }

  /**
   * 记一条备注历史。
   * @param {string} itemId
   * @param {string} from   改之前的全文（可以很长，只用来算 diff，不落库）
   * @param {string} to     改之后的全文
   * @param {object} meta   { title, by:'web'|'ai', byClient, at }
   */
  async function noteHistoryAdd(itemId, from, to, meta) {
    const m = meta || {};
    try {
      const a = String(from == null ? '' : from);
      const b = String(to == null ? '' : to);
      if (a === b) return;                    // 没变就不记 —— 否则「点一次保存多一条」
      const d = noteDelta(a, b);
      const rec = {
        _id: newId('nh'),
        itemId: itemId,
        itemTitle: str(m.title, MAX_TITLE),
        at: m.at || nowIso(),
        by: m.by === 'ai' ? 'ai' : 'web',
        fromLen: a.length,
        toLen: b.length,
        prefixLen: d.prefixLen,
        suffixLen: d.suffixLen,
        fromMidLen: d.fromMidLen,
        toMidLen: d.toMidLen,
        fromMid: d.fromMid,
        toMid: d.toMid
      };
      if (m.byClient) rec.byClient = str(m.byClient, 60);
      await db.collection(COLL_NOTEHIS).add(rec);
      await noteHistoryTrim(itemId);
    } catch (e) {
      /* 集合不存在 / 超时 / 权限 —— 一律不影响主写入。日志留着，排查时能看到。 */
      console.warn('[todo] 备注历史写入失败（已忽略）：' + ((e && e.message) || e));
    }
  }

  /**
   * 历史的排序键。at 只到毫秒，AI 批量连写很容易撞同一毫秒 ——
   * 单靠 at 排序时同毫秒内顺序不稳，修剪就可能「删掉刚写的那条、留下旧的」。
   * 拼上 _id 至少让排序**确定**（同一批数据每次算出来一样）。
   */
  function hisKey(x) { return String(x.at) + '|' + String(x._id); }

  /** 修剪：每条事项只留最近 HIS_PER_ITEM 条 */
  async function noteHistoryTrim(itemId) {
    try {
      /* ⚠️ 刻意不用 orderBy('at')：那会给集合加一个索引依赖，
         没建索引时查询直接报错。历史条数很少，取回来自己排更稳。 */
      const r = await db.collection(COLL_NOTEHIS).where({ itemId: itemId }).limit(100).get();
      const rows = (r && r.data ? r.data : []).slice();
      if (rows.length <= HIS_PER_ITEM) return;
      rows.sort(function (x, y) { return hisKey(x) < hisKey(y) ? -1 : 1; });
      const drop = rows.slice(0, rows.length - HIS_PER_ITEM);
      for (let i = 0; i < drop.length; i++) {
        try { await db.collection(COLL_NOTEHIS).doc(drop[i]._id).remove(); }
        catch (e) { /* 已不存在，忽略 */ }
      }
    } catch (e) { /* 清理失败不致命：下次写入还会再清一遍 */ }
  }

  /** 读历史，新的在前 */
  async function noteHistoryList(itemId, limit) {
    const n = clampInt(limit, 1, 50, HIS_PER_ITEM);
    try {
      const r = await db.collection(COLL_NOTEHIS).where({ itemId: itemId })
        .limit(n > HIS_PER_ITEM ? n : HIS_PER_ITEM).get();
      const rows = (r && r.data ? r.data : []).slice();
      rows.sort(function (x, y) { return hisKey(x) < hisKey(y) ? 1 : -1; });
      return rows.slice(0, n);
    } catch (e) { return []; }
  }

  /** 历史的 markdown 渲染（AI 侧读） */
  function noteHistoryMd(rows) {
    if (!rows || !rows.length) {
      return ['（没有记录 —— 这条的备注自本功能上线以来没改过，或改动发生在 2026-10-31 之前）'];
    }
    const L = [];
    rows.forEach(function (x, i) {
      const who = x.by === 'ai'
        ? ('AI' + (x.byClient ? '（' + x.byClient + '）' : ''))
        : '网页';
      const at = String(x.at || '').replace('T', ' ').slice(0, 19);
      L.push('**' + (i + 1) + '. ' + at + '　' + who + '　' + x.fromLen + ' → ' + x.toLen + ' 字**');
      const midFrom = oneLine(x.fromMid, HIS_MID_MD);
      const midTo = oneLine(x.toMid, HIS_MID_MD);
      L.push('- 删掉：' + (midFrom ? '…' + midFrom + '…' : '（无）') +
        (x.fromMidLen > HIS_MID_MD ? '（原段共 ' + x.fromMidLen + ' 字）' : ''));
      L.push('- 加上：' + (midTo ? '…' + midTo + '…' : '（无）') +
        (x.toMidLen > HIS_MID_MD ? '（原段共 ' + x.toMidLen + ' 字）' : ''));
      L.push('');
    });
    return L;
  }

  /* =========================================================
   * 二·七、目标层（2026-10-31 加，扩展功能）
   *
   * 起因：用户看项目甘特图时想到 —— 「获得稳定养老工作」本身就是一个目标，
   *   考公 / 考编 / 考国企 是它的几条路径，读国开换专业是提升**所有**路径
   *   成功率的解耦器。他希望事项台能看到这一层，而不是一堆散在日历上的任务。
   *
   * ★★ 这一层是纯加法，三条硬约束（别破坏）：
   *   ① 不动现有 200 条事项的 goal 字符串 —— AI 只读接口、导出、前端全靠它
   *   ② 不动现有任何视图，只在侧边栏多一个入口
   *   ③ 删目标**不删事项**，只把 goalId 置空。宁可留孤儿事项，
   *      也不能因为删一个目标把真实的任务数据带走。
   *
   * ★ 为什么 role 分三种，而不是「项目 / 工作包 / 任务」三级：
   *   · root    根目标（获得稳定养老工作）—— 可能永远不「完成」，只衡量推进
   *   · path    路径（考公/考编/考国企）—— **互斥可选**，达成一条就够（any-of）
   *   · enabler 解锁器（读国开本科换专业）—— 不是路径，但同时抬升所有路径的成功率
   *
   *   甘特那套 WBS 是 all-of（工作包全做完才交付），套到这类目标上会算出
   *   「还差 3 条路径没完成」的假进度条 —— 那三条本来就是三选一。
   *   所以这里刻意不叫「工作包」，只保留 root/path/enabler 的语义。
   * ========================================================= */
  const COLL_GOALS = 'todo_goals';
  const GOAL_ROLES = ['root', 'path', 'enabler'];
  /* archived（2026-11-01 加）：用户要的「归档」。
     ★ 和 done 区分开：done 是「事项全做完了」（能自动判出来，也可能被撤销），
       archived 是「不想再看见它了」（人工决定，跟事项做没做完无关）。
       一个目标可能永远做不完但就是要收起来；也可能做完了还想留着看几天。
       两者混成一个状态，就没法表达「做完了但我不想归档」。 */
  const GOAL_STATES = ['active', 'paused', 'done', 'dropped', 'archived'];
  const MAX_GOAL_NAME = 40;
  const MAX_GOAL_WHY = 120;
  const GOAL_ROLE_CN = { root: '根目标', path: '路径', enabler: '解锁' };
  /* 健康度中文（2026-11-01 加）。给 AI 概览用 —— 光给一个 active/idle 的英文词，
     AI 还得自己翻译一遍才敢下结论；给中文它就能直接说「这个目标休眠 12 天」。 */
  const GOAL_STATE_CN = {
    active: '在推进', idle: '休眠', stale: '凉了', parked: '未启动',
    never: '还没动', empty: '没挂事', done: '全完成'
  };
  const GOAL_IDLE_WARN = 7;    // 多少天没推进算「休眠」
  const GOAL_IDLE_STALE = 21;  // 多少天没推进算「凉了」

  /** 目标字段清洗 —— 与 itemSanitize 同款：create 全量、update 只看带上的键 */
  function goalSanitize(o, partial) {
    const v = {};
    const has = function (k) { return Object.prototype.hasOwnProperty.call(o, k); };

    if (!partial || has('name')) {
      const n = str(o.name, MAX_GOAL_NAME);
      if (!n) return { error: '目标名不能为空' };
      v.name = n;
    }
    if (!partial || has('role')) {
      const r = str(o.role, 12);
      v.role = GOAL_ROLES.indexOf(r) >= 0 ? r : 'root';
    }
    if (!partial || has('status')) {
      const s = str(o.status, 12);
      v.status = GOAL_STATES.indexOf(s) >= 0 ? s : 'active';
    }
    if (!partial || has('parentId')) v.parentId = str(o.parentId, 60);
    if (!partial || has('deadline')) v.deadline = ymd(o.deadline);
    if (!partial || has('why')) v.why = str(o.why, MAX_GOAL_WHY);
    if (!partial || has('sort')) v.sort = clampInt(o.sort, -999999, 999999, 0);
    return { value: v };
  }

  /* ---------- 目标名归一化 + 查重（2026-11-01 加） ----------
   *
   * 用户的原话：「以后我和 AI 议论复杂的事项的时候，也会让 AI 先建立目标」。
   * 这句话的另一面是：每讨论一次就多一个同义目标 —— 他库里已经有一例
   * 「省考参考」和「2027省考备考」并存，3 条最急的事挂在没人看的那一边。
   * AI 建目标如果不查重，一年后目标页就是一堆近义卡片。
   *
   * ★ 分级处理，不一刀切：
   *   - 归一化后**完全相等** → 硬拦，返回现有 id（防重试、防重复确认）
   *   - 名字**互相包含**且长度差 ≤ 8 → 不拦，但结果里列候选 + 警告
   * 为什么近似的不硬拦：真会遇到合理近似（牙齿矫正 / 牙齿矫正复诊）。
   * 硬拦之下 AI 不会放弃，它会改名绕过（加个年份前缀就"通过"了），
   * 那比不拦更乱 —— 拦住的是名字，拦不住意图。
   */
  function goalNormName(s) {
    return String(s || '')
      /* 全角空格、半角空格、连字符、各种括号引号、标点全去掉：
         「2027 省考备考」「2027省考（备考）」归一化后是同一个词 */
      .replace(/[\s\u3000]+/g, '')
      .replace(/[()\[\]（）【】「」『』《》""''·・,，.。、:：;；!！?？\-—_~～/\\|+&*#@]/g, '')
      .toLowerCase();
  }

  /** 查同名 / 近似名的目标。集合不存在时当「没有」，不能让它把建目标整个打挂。 */
  async function goalFindByName(name) {
    const norm = goalNormName(name);
    let gs = [];
    try { gs = await fetchAll(COLL_GOALS, null, 500); } catch (e) { gs = []; }
    const exact = [], similar = [];
    gs.forEach(function (g) {
      const gn = goalNormName(g.name);
      if (!gn) return;
      if (gn === norm) { exact.push(g); return; }
      /* 有一方是另一方的子串（「省考备考」⊂「2027省考备考」）→ 算近似。
         长度差卡 8 字，否则「学习」会跟所有带「学习」的目标都近似。 */
      if (norm.length >= 2 && gn.length >= 2 &&
        (gn.indexOf(norm) >= 0 || norm.indexOf(gn) >= 0) &&
        Math.abs(gn.length - norm.length) <= 8) {
        similar.push(g);
      }
    });
    return { exact: exact, similar: similar };
  }

  /**
   * 删目标 + 解引用（网页 goalsOps 和 AI 的 goal_delete 共用）。
   * ★ 事项一条都不删，只把 goalId 置空；子目标不跟着删，升成独立根。
   * 两个入口各写一份迟早分叉（一边清事项一边不清），所以抽出来。
   */
  async function goalRemoveAndDetach(id) {
    await db.collection(COLL_GOALS).doc(id).remove();
    let cleared = 0, orphan = 0, kids = 0;
    try {
      const r = await db.collection(COLL_ITEMS).where({ goalId: id }).limit(1000).get();
      const ls = (r && r.data) ? r.data : [];
      for (let i = 0; i < ls.length; i++) {
        try { await db.collection(COLL_ITEMS).doc(ls[i]._id).update({ goalId: '' }); cleared++; }
        catch (err) { orphan++; }
      }
    } catch (err) { /* 查不到就算了，孤儿事项不影响读 */ }
    try {
      const r2 = await db.collection(COLL_GOALS).where({ parentId: id }).limit(200).get();
      const ls2 = (r2 && r2.data) ? r2.data : [];
      for (let i = 0; i < ls2.length; i++) {
        try { await db.collection(COLL_GOALS).doc(ls2[i]._id).update({ parentId: '' }); kids++; }
        catch (err) { }
      }
    } catch (err) { }
    return { itemsDetached: cleared, failed: orphan, kidsDetached: kids };
  }

  /** 一天差：b - a（都是 YYYY-MM-DD），为正表示 b 比 a 晚 */
  function dayGap(a, b) {
    const pa = String(a || '').split('-'), pb = String(b || '').split('-');
    if (pa.length !== 3 || pb.length !== 3) return null;
    const ta = Date.UTC(+pa[0], +pa[1] - 1, +pa[2]);
    const tb = Date.UTC(+pb[0], +pb[1] - 1, +pb[2]);
    if (isNaN(ta) || isNaN(tb)) return null;
    return Math.round((tb - ta) / 86400000);
  }

  /**
   * 状态判定：只吃几个数（total / open / undated / lastDone）。
   * 抽出来是因为 self 和 rollup 要用**同一套规则** —— 两边各写一份迟早分叉，
   * 会出现「子目标说休眠、父目标说在推进」这种自相矛盾的展示。
   */
  function judgeState(o, todayStr) {
    const st = { state: 'active', idleDays: null };
    if (!o.total) { st.state = 'empty'; return st; }
    if (!o.open) { st.state = 'done'; return st; }
    if (!o.lastDone) {
      st.state = 'never';
      /* 一件事都没完成过，而且全堆在收集箱 —— 等于这个目标还没启动。
         这跟「开始做了但停下来了」是两回事，要分开显示。 */
      if (o.open > 0 && o.undated === o.open) st.state = 'parked';
      return st;
    }
    st.idleDays = dayGap(o.lastDone, todayStr);
    if (st.idleDays === null) st.state = 'active';
    else if (st.idleDays >= GOAL_IDLE_STALE) st.state = 'stale';
    else if (st.idleDays >= GOAL_IDLE_WARN) st.state = 'idle';
    else st.state = 'active';
    return st;
  }

  /**
   * 单个目标自己的健康度（不含子目标）。
   * ⚠️ 这里**不查库**，只吃已经取回来的事项数组 —— 一次请求只读一次库。
   */
  function goalStatSelf(list, todayStr) {
    const s = {
      total: 0, done: 0, open: 0, undated: 0, overdue: 0,
      lastDone: '', idleDays: null, next: null, state: 'active'
    };
    const opens = [];
    (list || []).forEach(function (it) {
      /* 母版不算进目标 —— 它不在待办列表里，也不算"这个目标下的一件事"。
         不排掉的话，「挂了 3 条」里可能有一条其实是每天自动生成的规则，
         进度条会永远差一截（实例打完勾了，母版还 open）。 */
      if (it.status === 'dropped' || isTplOf(it)) return;
      s.total++;
      if (it.status === 'done') {
        s.done++;
        /* doneAt 是 ISO 时间戳，取日期部分比 */
        const d = String(it.doneAt || it.date || '').slice(0, 10);
        if (d && d > s.lastDone) s.lastDone = d;
        return;
      }
      s.open++;
      if (!it.date) s.undated++;
      else if (todayStr && it.date < todayStr) s.overdue++;
      opens.push(it);
    });
    if (s.total) s.progress = Math.round(s.done * 100 / s.total);

    /* 「下一步」= 未完成里最靠前的：先挑已排期的（按日期），都排期了再退回未排期。
       这是整个目标层最有用的一个数 —— 人不需要看 40 条，只需要知道下一步做哪一条。 */
    if (opens.length) {
      const dated = opens.filter(function (it) { return it.date; })
        .sort(function (a, b) {
          if (a.date !== b.date) return a.date < b.date ? -1 : 1;
          return String(a.time || '') < String(b.time || '') ? -1 : 1;
        });
      const pick = dated.length ? dated[0] : opens[0];
      s.next = {
        id: pick._id, title: pick.title, date: pick.date || '',
        time: pick.time || '', undated: !pick.date
      };
    }

    /* 休眠判定 —— 这是「缺少长期指引」最直接的补丁：
       事业单位上岸那条目标的每日刷题连删 4 天，如果没人算这个数，就没人会知道。 */
    const js = judgeState(s, todayStr);
    s.state = js.state;
    s.idleDays = js.idleDays;
    return s;
  }

  /**
   * 把子目标的数字并到父目标（只并一层：目标树的深度实际不会超过 2）
   *
   * ★ 为什么 roll 也要算 lastDone / idleDays / state：
   *   真实用法里「获得稳定养老工作」这种根目标**自己不挂任何事项**，
   *   事项全在「考公」「国开」这些子目标下面。如果根目标只报自己的数字，
   *   它会永远显示「还没挂事项」，而子目标明明在动 —— 等于整个视图最顶部
   *   那一格是废的。所以要按子目标的最近完成时间往上合并。
   */
  function goalRollup(goals, selfMap, todayStr) {
    const kidsOf = {};
    const dead = {};
    goals.forEach(function (g) {
      /* ★ 已删除的目标，连它名下的事项一起退出统计（2026-11-01 修）。
         'dropped' 是合法的目标状态，AI 的 goal_edit 就能设 —— 不是只有网页删除
         才会出现。不排的话，删掉的目标下那几条事项会**永远**替父目标算进度：
         父目标显示 12 条在做，点进去只数得出 9 条，多的 3 条再也找不到。
         （网页删目标走的是真删 + 解引用，所以只有 AI 侧设 dropped 才会踩到）
         注意这里是把**整棵子树**摘掉：父目标已删，它下面还挂着的子目标概念上也失效了。 */
      if ((g.status || 'active') === 'dropped') { dead[g._id] = 1; return; }
      const p = str(g.parentId, 60);
      if (p && p !== g._id) (kidsOf[p] = kidsOf[p] || []).push(g._id);
    });
    const rollMap = {};
    goals.forEach(function (g) {
      const seen = {};
      const roll = {
        total: 0, done: 0, open: 0, undated: 0, overdue: 0,
        lastDone: '', kids: kidsOf[g._id] || []
      };
      const walk = function (gid, depth) {
        if (depth > 3 || seen[gid] || dead[gid]) return;   // 防环 + 深度上限 + 跳过已删除
        seen[gid] = 1;
        const st = selfMap[gid];
        if (st) {
          roll.total += st.total; roll.done += st.done; roll.open += st.open;
          roll.undated += st.undated; roll.overdue += st.overdue;
          /* 取最晚的一次完成时间（YYYY-MM-DD 直接字符串比较即可） */
          if (st.lastDone && st.lastDone > roll.lastDone) roll.lastDone = st.lastDone;
        }
        (kidsOf[gid] || []).forEach(function (k) { walk(k, depth + 1); });
      };
      walk(g._id, 0);
      roll.progress = roll.total ? Math.round(roll.done * 100 / roll.total) : 0;
      const js = judgeState(roll, todayStr);
      roll.state = js.state;
      roll.idleDays = js.idleDays;
      rollMap[g._id] = roll;
    });
    return { kidsOf: kidsOf, rollMap: rollMap };
  }

  /**
   * GET /todo/goals —— 目标树 + 每个目标的健康度
   * ⚠️ 集合不存在时返回空数组而不是 500：万一部署顺序错了（代码先上、集合没建），
   *    前端也只是显示「还没有目标」，不会白屏。
   */
  async function goalsList(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    let goals = [];
    let noColl = false;
    try {
      goals = await fetchAll(COLL_GOALS, null, 500);
    } catch (err) {
      const m = String(err && err.message || err);
      if (/not exist|not found|not_exist|collection/i.test(m)) noColl = true;
      else return fail(500, '读取目标失败：' + m);
    }

    /* 事项全取回来内存里聚合。当前 200 条量级完全没问题；
       真到几千条再改成按 goalId 分组查询（现在提前优化只是徒增出错面）。 */
    const items = await fetchAll(COLL_ITEMS, null, 3000);
    const todayStr = shToday();
    const byGoal = {};
    const legacyMap = {};
    items.forEach(function (it) {
      if (it.status === 'dropped') return;
      const gid = str(it.goalId, 60);
      if (gid) {
        (byGoal[gid] = byGoal[gid] || []).push(it);
      } else {
        /* 存量数据只有 goal 字符串、没有 goalId —— 不改它们，
           单独汇总成「未认领」，让用户自己决定要不要变成正式目标。 */
        const gs = str(it.goal, 80);
        if (gs) (legacyMap[gs] = legacyMap[gs] || []).push(it);
      }
    });

    const selfMap = {};
    goals.forEach(function (g) {
      selfMap[g._id] = goalStatSelf(byGoal[g._id] || [], todayStr);
    });
    const ru = goalRollup(goals, selfMap, todayStr);

    /* 排序：根 → 路径 → 解锁器，同 role 内按 sort 再按创建时间 */
    const roleRank = { root: 0, path: 1, enabler: 2 };
    const out = goals.slice().sort(function (a, b) {
      const ra = roleRank[a.role] == null ? 3 : roleRank[a.role];
      const rb = roleRank[b.role] == null ? 3 : roleRank[b.role];
      if (ra !== rb) return ra - rb;
      const sa = a.sort || 0, sb = b.sort || 0;
      if (sa !== sb) return sa - sb;
      return String(a.createdAt || '') < String(b.createdAt || '') ? -1 : 1;
    }).map(function (g) {
      return Object.assign({}, g, {
        self: selfMap[g._id],
        roll: ru.rollMap[g._id],
        kids: ru.kidsOf[g._id] || []
      });
    });

    const legacy = Object.keys(legacyMap).sort(function (a, b) {
      return legacyMap[b].length - legacyMap[a].length;
    }).map(function (name) {
      const st = goalStatSelf(legacyMap[name], todayStr);
      return { name: name, self: st };
    });

    return ok({
      goals: out, legacy: legacy, today: todayStr,
      noColl: noColl,
      hint: noColl ? ('集合 ' + COLL_GOALS + ' 还不存在，先在云开发控制台建一个') : ''
    });
  }

  /**
   * POST /todo/goals
   * body: { action: 'add'|'update'|'delete'|'claim' }
   *   claim —— 把一批「只有 goal 字符串」的存量事项认领成正式目标：
   *            { action:'claim', name:'事业单位上岸' } → 建目标 + 回填这些事项的 goalId
   */
  async function goalsOps(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const b = bodyOf(e);
    const action = str(b.action, 20);

    if (action === 'add' || action === 'create') {
      const s = goalSanitize(b, false);
      if (s.error) return fail(400, s.error);
      /* 根目标不挂上级 —— 和前端「父目标只能选根目标」是同一条约束的另一半。
         两处都拦，是因为前端约束挡不住直接打接口（AI 也会写这个接口）。 */
      if (s.value.role === 'root') s.value.parentId = '';
      const doc = Object.assign({}, s.value, {
        _id: str(b._id, 60) || newId('g'),
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      try {
        await db.collection(COLL_GOALS).add(doc);
      } catch (err) {
        const m = String(err && err.message || err);
        if (/duplicate|already exists|重复/i.test(m)) return fail(409, '目标已存在：' + doc._id);
        return fail(500, '写入目标失败：' + m);
      }
      return ok({ goal: doc });
    }

    /* ---------- 认领存量 goal 字符串 ---------- */
    if (action === 'claim') {
      const name = str(b.name, MAX_GOAL_NAME);
      if (!name) return fail(400, '缺少 name');
      /* 已经有同名目标就直接复用，不重复建 */
      let exist = null;
      try {
        const r = await db.collection(COLL_GOALS).where({ name: name }).limit(1).get();
        const ls = (r && r.data) ? r.data : [];
        exist = ls.length ? ls[0] : null;
      } catch (err) { /* 集合不存在时按「没有」处理，下面 add 会报错 */ }
      let goal = exist;
      if (!goal) {
        goal = {
          _id: newId('g'), name: name, role: 'root', status: 'active',
          parentId: '', deadline: '', why: '', sort: 0,
          createdAt: nowIso(), updatedAt: nowIso()
        };
        try { await db.collection(COLL_GOALS).add(goal); }
        catch (err) { return fail(500, '建目标失败：' + String(err && err.message || err)); }
      }
      /* 回填：把「goal 等于这个名字、且还没有 goalId」的事项挂上去。
         ⚠️ 只动匹配的那些条，别的字段一个都不碰。 */
      let patched = 0;
      try {
        const r = await db.collection(COLL_ITEMS)
          .where({ goal: name }).limit(500).get();
        const ls = (r && r.data) ? r.data : [];
        for (let i = 0; i < ls.length; i++) {
          if (str(ls[i].goalId, 60)) continue;
          try {
            await db.collection(COLL_ITEMS).doc(ls[i]._id).update({ goalId: goal._id });
            patched++;
          } catch (err) { /* 单条失败不影响其他 */ }
        }
      } catch (err) {
        return ok({ goal: goal, patched: patched, warn: '目标建好了，但回填事项失败：' + String(err && err.message || err) });
      }
      return ok({ goal: goal, patched: patched });
    }

    /* ---------- 重排：把目标内事项的执行顺序写成 goalSort ---------- */
    if (action === 'reorder') {
      const gid = str(b.goalId, 60);
      if (!gid) return fail(400, '缺少 goalId');
      const ids = Array.isArray(b.ids) ? b.ids : [];
      if (!ids.length) return fail(400, '缺少 ids（按新顺序排好的事项 id 数组）');
      if (ids.length > 500) return fail(400, '一次最多重排 500 条');
      /* 先把这个目标名下的事项全查出来，只认这个集合里的 id。
         不查就照传进来的 id 直接写，等于「知道任意事项 id 就能改它的顺序」。 */
      const own = {};
      try {
        const r = await db.collection(COLL_ITEMS).where({ goalId: gid }).limit(1000).get();
        const ls = (r && r.data) ? r.data : [];
        for (let i = 0; i < ls.length; i++) own[ls[i]._id] = true;
      } catch (err) {
        return fail(500, '读取该目标下的事项失败：' + String(err && err.message || err));
      }
      let n = 0, skipped = 0, failed = 0;
      for (let i = 0; i < ids.length; i++) {
        const iid = str(ids[i], 60);
        if (!iid || !own[iid]) { skipped++; continue; }
        try { await db.collection(COLL_ITEMS).doc(iid).update({ goalSort: i + 1 }); n++; }
        catch (err) { failed++; }
      }
      return ok({ goalId: gid, ordered: n, skipped: skipped, failed: failed });
    }

    /* ---------- 丢弃旧标签：清空 goal 字符串（事项一条都不删） ----------
       起因（2026-10-31 用户实测）：认领了一个旧标签 → 删掉那个目标 →
       事项的 goalId 被清空，可 goal 字符串还在 → 又变回「未认领」。
       认领与删除变成死循环，这几个标签永远清不掉。
       ★ 所以删目标时**不清** goal 字符串（那是历史信息，删了就找不回），
         而是单独给一个明确的「不要了」。两个动作分开之后：
         - 删目标   = 事项还在、标签还在，以后可能挂到别处
         - 丢弃标签 = 标签清掉、事项还在，彻底不再问 */
    if (action === 'disown') {
      const name = str(b.name, MAX_GOAL_NAME);
      if (!name) return fail(400, '缺少 name');
      let cleared = 0, failed = 0, kept = 0;
      try {
        const r = await db.collection(COLL_ITEMS).where({ goal: name }).limit(500).get();
        const ls = (r && r.data) ? r.data : [];
        for (let i = 0; i < ls.length; i++) {
          /* 已经挂了正式目标的不动 —— 那是别的目标的引用，不该被这个旧标签连坐 */
          if (str(ls[i].goalId, 60)) { kept++; continue; }
          try { await db.collection(COLL_ITEMS).doc(ls[i]._id).update({ goal: '' }); cleared++; }
          catch (err) { failed++; }
        }
      } catch (err) {
        return fail(500, '读取事项失败：' + String(err && err.message || err));
      }
      return ok({ name: name, cleared: cleared, kept: kept, failed: failed });
    }

    const id = str(b.id, 60);
    if (!id) return fail(400, '缺少 id');

    if (action === 'update' || action === 'edit') {
      const s = goalSanitize(b, true);
      if (s.error) return fail(400, s.error);
      if (!Object.keys(s.value).length) return fail(400, '没有要改的字段');
      /* 自己不能当自己的爹 */
      if (s.value.parentId && s.value.parentId === id) s.value.parentId = '';
      /* 改成根目标 = 自动从父级摘下来（否则会出现「根目标还挂在别人下面」） */
      if (s.value.role === 'root') s.value.parentId = '';
      const val = Object.assign({}, s.value, { updatedAt: nowIso() });
      try {
        await db.collection(COLL_GOALS).doc(id).update(patchSet(val));
      } catch (err) {
        return fail(500, '更新目标失败：' + String(err && err.message || err));
      }
      return ok({ goal: Object.assign({ _id: id }, val) });
    }

    if (action === 'delete' || action === 'drop') {
      let det;
      try {
        det = await goalRemoveAndDetach(id);
      } catch (err) {
        return fail(500, '删除目标失败：' + String(err && err.message || err));
      }
      /* 解引用：事项的 goalId 置空（**事项本身一条都不删**），
         子目标的 parentId 置空（升成独立根，不跟着被删）。 */
      return ok(Object.assign({ deleted: id }, det));
    }

    return fail(400, '不认识的 action：' + action + '（支持 add / update / delete / claim / reorder / disown）');
  }

  /* =========================================================
   * 三、集合读取
   * ========================================================= */

  async function getDoc(coll, id) {
    try {
      const r = await db.collection(coll).doc(id).get();
      const list = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
      return list.length ? list[0] : null;
    } catch (e) {
      /* 文档不存在时 SDK 抛错，这是正常情况不是故障 —— 吞掉返回 null */
      return null;
    }
  }

  /** 分页取（带硬上限，永不「全量拉」） */
  async function fetchAll(coll, build, maxItems) {
    const out = [];
    let skip = 0;
    while (out.length < maxItems) {
      let q = db.collection(coll);
      if (build) q = build(q);
      const take = Math.min(PAGE_MAX, maxItems - out.length);
      const r = await q.skip(skip).limit(take).get();
      const list = (r && r.data) ? r.data : [];
      out.push.apply(out, list);
      if (list.length < take) break;
      skip += list.length;
    }
    return out;
  }

  async function listItems(opt) {
    opt = opt || {};
    return fetchAll(COLL_ITEMS, function (q) {
      /* ⚠️ CloudBase 的 where 不支持「!=」组合得很自由，这里的过滤全部在内存里再做一遍，
         数据库层只做能下推的粗筛（大字段是 note，尽量少搬）。 */
      if (opt.date) q = q.where({ date: opt.date });
      return q;
    }, opt.max || PAGE_MAX);
  }

  /* =========================================================
   * 四、重复任务 · 懒结算实例化
   * ========================================================= */

  /** 判断某个模板在指定日期是否应该出现 */
  function repeatHit(tpl, dateStr) {
    const start = tpl.date || '';
    if (start && dateStr < start) return false;   // 还没到开始日
    const d = new Date(dateStr + 'T00:00:00Z');
    switch (tpl.repeat) {
      case 'daily': return true;
      case 'workday': {
        const w = d.getUTCDay();                  // 0=周日 6=周六
        return w >= 1 && w <= 5;
      }
      case 'weekly': {
        const s = new Date((start || dateStr) + 'T00:00:00Z');
        return s.getUTCDay() === d.getUTCDay();
      }
      case 'monthly': {
        const s = new Date((start || dateStr) + 'T00:00:00Z');
        return s.getUTCDate() === d.getUTCDate();
      }
      /* 每年（2026-10-28 加）：日程台的重复选项里有「每年」，我们原来没有。
         纪念日、年检、续签这类都得靠它，缺了会被静默降级成「不重复」。 */
      case 'yearly': {
        const s = new Date((start || dateStr) + 'T00:00:00Z');
        return s.getUTCMonth() === d.getUTCMonth() && s.getUTCDate() === d.getUTCDate();
      }
      default: return false;
    }
  }

  /** 从 fromStr 起（含当天）往后找第一个命中的日期，最多找 maxDays 天。
   *  用于回答「这条规则下次什么时候出现」—— 光说「今天没有实例」，AI 分不清
   *  是「正常的周末不跑」还是「这条规则根本坏了」，容易误报。 */
  function repeatNextDate(tpl, fromStr, maxDays) {
    const base = ymd(fromStr) || shToday(0);
    const start = new Date(base + 'T00:00:00Z');
    for (let i = 0; i < (maxDays || 400); i++) {
      const d = new Date(start.getTime() + i * 86400000).toISOString().slice(0, 10);
      if (repeatHit(tpl, d)) return d;
    }
    return '';
  }

  /**
   * 把「今天该有的重复实例」补齐。
   * ⚠️ 幂等：实例 _id 由 模板id + 日期 决定，重复调用不会产生多条。
   * ⚠️ 只在读接口里顺带调用，不开定时器（云函数没有常驻进程，
   *    任何「定时生成」的方案都会在没人访问时静默失效）。
   */
  async function ensureInstances(dateStr) {
    const today = dateStr || shToday(0);
    let templates = [];
    try {
      templates = await fetchAll(COLL_ITEMS, function (q) {
        return q.where({ repeat: db.command.neq('none') });
      }, 200);
    } catch (e) {
      /* 拿不到模板就算了 —— 实例化是「锦上添花」，不能因为它让今天的数据读不出来 */
      return { created: 0, error: String(e && e.message || e) };
    }
    let created = 0;
    for (let i = 0; i < templates.length; i++) {
      const tpl = templates[i];
      if (tpl.instanceOf) continue;                     // 实例自己不参与
      if (tpl.status === 'dropped') continue;           // 已废弃的模板不再生成
      if (!repeatHit(tpl, today)) continue;
      const iid = 'r_' + tpl._id + '_' + today;
      const exist = await getDoc(COLL_ITEMS, iid);
      if (exist) continue;
      const inst = {
        _id: iid,
        title: tpl.title,
        note: '',                                       // 实例的备注留空：日报要写今天的内容，不继承模板
        list: tpl.list,
        tags: tpl.tags || [],
        important: tpl.important,
        urgent: tpl.urgent,
        prio: tpl.prio,
        status: 'todo',
        date: today,
        time: tpl.time || '',
        estimate: tpl.estimate || 0,
        subs: (tpl.subs || []).map(function (s) {
          return { title: s.title, min: s.min, done: false };   // 子任务的完成态不继承
        }),
        repeat: 'none',                                 // 实例本身不再重复，避免套娃
        remind: tpl.remind || null,
        goal: tpl.goal || '',
        link: tpl.link || '',
        sort: tpl.sort || 0,
        src: tpl.src || 'web',
        instanceOf: tpl._id,
        doneAt: '',
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      try {
        await db.collection(COLL_ITEMS).add(inst);
        created++;
      } catch (e) {
        /* 并发下可能撞主键（两个请求同时补同一天），撞了说明已经有了，正常 */
      }
    }
    return { created: created };
  }

  /* =========================================================
   * 五、元数据（清单 / 标签字典）
   * ---------------------------------------------------------
   * 清单字典四个（inbox/work/life/study），显示名可改 ——
   *   本模块只管名字，不提供「增删清单」的口子（用户 2026-10-28 定：先三个业务清单）。
   *   「收集箱」是未排期事项的容器，不是第四个业务分类，所以 order 排在最前。
   * 标签是从事项里自动汇总出来的，不单独存字典 —— 少一处不一致。
   * ========================================================= */
  const DEFAULT_META = {
    lists: {
      inbox: { name: '收集箱', order: 0 },
      work: { name: '工作', order: 1 },
      life: { name: '生活', order: 2 },
      study: { name: '学习', order: 3 }
    }
  };

  async function readMeta() {
    const d = await getDoc(COLL_META, META_ID);
    if (!d) return JSON.parse(JSON.stringify(DEFAULT_META));
    const lists = d.lists && typeof d.lists === 'object' ? d.lists : {};
    const merged = {};
    LISTS.forEach(function (k) {
      merged[k] = lists[k] && lists[k].name
        ? { name: str(lists[k].name, 20), order: clampInt(lists[k].order, 0, 99, 0) }
        : DEFAULT_META.lists[k];
    });
    return { lists: merged };
  }

  /* =========================================================
   * 六、统计（全部在前端也能算，这里只给「一眼看」的几个数）
   * ========================================================= */
  function summarize(items) {
    const today = shToday(0);
    const s = {
      total: items.length,
      todo: 0, done: 0, dropped: 0,
      todayTotal: 0, todayDone: 0,
      overdue: 0,
      /* 清单计数按**实际清单名**动态开键（2026-10-28 改）。
         原来写死 { work:0, life:0, study:0 }，但前端复用「日程台」后清单名是中文
         （收集箱/工作/生活/学习），写死的键一个都对不上，统计恒定全 0，
         而 AI 概览里那句「按清单：工作 0 / 生活 0 / 学习 0」会把人误导得很彻底。 */
      byList: {}
    };
    items.forEach(function (it) {
      if (it.status === 'done') s.done++;
      else if (it.status === 'dropped') s.dropped++;
      else s.todo++;
      if (it.date === today) {
        s.todayTotal++;
        if (it.status === 'done') s.todayDone++;
      }
      /* 逾期 = 有计划日、早于今天、还没完成。没有计划日的收件箱事项不算逾期 */
      if (it.status === 'todo' && it.date && it.date < today) s.overdue++;
      if (it.status !== 'dropped') {
        const lk = it.list || '未分类';
        s.byList[lk] = (s.byList[lk] || 0) + 1;
      }
    });
    return s;
  }

  /* =========================================================
   * 七、接口：启动 / 列表 / 增删改
   * ========================================================= */

  /** GET /todo/boot —— 一次拿齐首屏要的东西（清单名 + 今日 + 逾期 + 统计） */
  async function boot(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const meta = await readMeta();
    const today = shToday(0);
    await ensureInstances(today);
    const all = await listItems({ max: PAGE_MAX * 3 });
    const todayItems = all.filter(function (it) { return it.date === today; })
      .sort(sortCmp);
    const overdue = all.filter(function (it) {
      return it.status === 'todo' && it.date && it.date < today;
    }).sort(function (a, b) { return (a.date || '') < (b.date || '') ? -1 : 1; });
    const inbox = all.filter(function (it) {
      return !it.date && it.status === 'todo';
    }).sort(sortCmp);
    /* 标签从数据里汇总，不存字典 —— 永远和实际数据一致，不会出现「标签删了但事项还挂着」 */
    const tagCount = {};
    all.forEach(function (it) {
      (it.tags || []).forEach(function (t) { tagCount[t] = (tagCount[t] || 0) + 1; });
    });
    const tags = Object.keys(tagCount).map(function (t) {
      return { tag: t, n: tagCount[t] };
    }).sort(function (a, b) { return b.n - a.n; }).slice(0, 100);
    return ok({
      today: today,
      meta: meta,
      todayItems: todayItems,
      overdue: overdue.slice(0, 50),
      inbox: inbox.slice(0, 50),
      stats: summarize(all),
      tags: tags
    });
  }

  /** 排序：未完成在前 → 时间早的在前 → 手动 sort → 创建早的在前 */
  function sortCmp(a, b) {
    const ad = a.status === 'done' ? 1 : 0;
    const bd = b.status === 'done' ? 1 : 0;
    if (ad !== bd) return ad - bd;
    const at = a.time || '99:99';
    const bt = b.time || '99:99';
    if (at !== bt) return at < bt ? -1 : 1;
    const as = Number(a.sort) || 0;
    const bs = Number(b.sort) || 0;
    if (as !== bs) return as - bs;
    return String(a.createdAt || '') < String(b.createdAt || '') ? -1 : 1;
  }

  /**
   * GET /todo/items
   * 参数：list / status / tag / q / from / to / date / repeat / limit / offset
   * ⚠️ limit 有硬上限 PAGE_MAX，不接受更大值 —— 事项带 markdown 正文，
   *    一个 5000 条的请求会把函数内存打爆。
   */
  async function itemsList(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const q = qs(e);
    const limit = clampInt(q.limit, 1, PAGE_MAX, PAGE_MAX);
    const offset = clampInt(q.offset, 0, 100000, 0);

    let all = await fetchAll(COLL_ITEMS, null, 5000);

    if (q.list) all = all.filter(function (i) { return i.list === q.list; });
    if (q.status) all = all.filter(function (i) { return i.status === q.status; });
    if (q.tag) all = all.filter(function (i) { return (i.tags || []).indexOf(q.tag) >= 0; });
    if (q.date) all = all.filter(function (i) { return i.date === ymd(q.date); });
    if (q.from) {
      const f = ymd(q.from);
      if (f) all = all.filter(function (i) { return i.date && i.date >= f; });
    }
    if (q.to) {
      const t = ymd(q.to);
      if (t) all = all.filter(function (i) { return i.date && i.date <= t; });
    }
    if (q.repeat === '1') all = all.filter(function (i) { return i.repeat !== 'none'; });
    if (q.q) {
      const kw = str(q.q, 60).toLowerCase();
      if (kw) {
        all = all.filter(function (i) {
          return String(i.title || '').toLowerCase().indexOf(kw) >= 0 ||
            String(i.note || '').toLowerCase().indexOf(kw) >= 0 ||
            (i.tags || []).some(function (t) { return String(t).toLowerCase().indexOf(kw) >= 0; });
        });
      }
    }

    all.sort(function (a, b) {
      /* 带 from/to 时按日期升序（日历视角），否则按 sortCmp（列表视角） */
      if (q.from || q.to) {
        if ((a.date || '') !== (b.date || '')) return (a.date || '') < (b.date || '') ? -1 : 1;
        return sortCmp(a, b);
      }
      return sortCmp(a, b);
    });

    const total = all.length;
    const page = all.slice(offset, offset + limit);
    return ok({
      total: total,
      offset: offset,
      limit: limit,
      truncated: total > offset + limit,
      items: page.map(stripNote),          // 列表不下发 markdown 正文（可能几万字），点开再取
      stats: summarize(all)
    });
  }

  /** 列表里的轻量投影：把 note 去掉，只留长度给前端判断「有没有备注」 */
  function stripNote(it) {
    const o = {};
    const noteLen = String(it.note || '').length;
    Object.keys(it).forEach(function (k) {
      if (k === 'note') { o.noteLen = noteLen; return; }
      o[k] = it[k];
    });
    /* noteHint（2026-10-31 加）：只有长度没有正文时，读的人容易当成「没备注」。
       给一句话把出口说清楚。见 aiItem 里同名注释。 */
    if (noteLen) {
      o.noteHint = '有 ' + noteLen + ' 字备注正文（列表不下发）。读全文：GET /todo/item?id=' + it._id;
    }
    return o;
  }

  /**
   * GET /todo/item?id=xxx —— 单条完整内容（含 markdown 正文）
   * 加 &history=1 时附带备注修改历史（2026-10-31）。默认不查 —— 多一次读库，
   * 而绝大多数打开详情的人只是想看正文。
   */
  async function itemGet(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const q = qs(e);
    const id = str(q.id, 60);
    if (!id) return fail(400, '缺少 id');
    const d = await getDoc(COLL_ITEMS, id);
    if (!d) return fail(404, '事项不存在（可能已被删除）');
    const out = { item: d };
    if (str(q.history, 4) === '1') {
      out.noteHistory = await noteHistoryList(id, q.hlimit);
    }
    return ok(out);
  }

  /**
   * GET /todo/full —— 全量拉取（**含 markdown 正文**），供前端复用的「日程台」UI 用。
   *
   * 和 itemsList 的区别：
   *   itemsList 走 stripNote，只给 noteLen，是为「我原来自己写的那个列表 UI」设计的，
   *   它靠点开单条再取正文，省流量。
   *   但日程台的交互是**一次性把所有数据拿到前端**（S.tasks 全量在内存里），
   *   它的搜索、筛选、四象限、看板、统计全部在本地算 —— 拿不到 note 就搜不到备注里的内容。
   *   所以这里单独开一个口子，按 offset/limit 分页，返回完整 doc。
   *
   * 为什么不做成 itemsList 加参数：两条路径的取舍完全相反（一个刻意裁剪、一个刻意完整），
   * 混在一个函数里以后改一处必然误伤另一处。
   */
  async function todoFull(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const q = qs(e);
    const limit = clampInt(q.limit, 1, PAGE_MAX, PAGE_MAX);
    const offset = clampInt(q.offset, 0, 100000, 0);

    /* ★ 补今天的重复实例（2026-10-28 加）：
       前端 loadAll 调的是 /todo/full，**不是 /todo/boot** —— 所以只在 boot 里跑
       ensureInstances 等于从不执行。原来之所以没暴露，是因为母版本身也下发，
       页面上「看起来有这一条」；一旦母版被排除（见下），没补实例就等于当天凭空消失。 */
    try { await ensureInstances(shToday(0)); } catch (e) { /* 补不出来不能挡住读数据 */ }

    let all = await fetchAll(COLL_ITEMS, null, 20000);
    /* 回收站（2026-11-01 加）：软删（status=dropped）的事项从主列表里排除，
       但**不能就此消失** —— 网页原来没有回收站，删掉的东西只能在数据库里躺着，
       用户想反悔只能让 AI 拿着 id 去 restore（他根本不知道 id）。
       这里单独下发一份精简清单，只在第一页带（和 templates 一样，分页时重复传没意义）。
       ⚠️ 只取最近 100 条：dropped 是只增不减的（网页不做彻底删除），
          不设上限的话这个数组会随年头一直长，而它每次开页都要传。 */
    let trashOut = [];
    if (offset === 0) {
      trashOut = all.filter(function (i) { return i.status === 'dropped'; })
        .sort(function (a, b) {
          /* updatedAt 就是软删那一刻（delete 写的就是它），新的在前 */
          const ua = String(a.updatedAt || ''), ub = String(b.updatedAt || '');
          if (ua !== ub) return ua < ub ? 1 : -1;
          return String(a._id) < String(b._id) ? 1 : -1;
        })
        .slice(0, 100)
        .map(function (i) {
          return {
            id: i._id,
            title: i.title || '',
            list: i.list || '',
            date: i.date || '',
            deletedAt: i.updatedAt || '',
            /* 母版被「停止重复」也会置 dropped，要能区分 —— 否则回收站里
               一堆同名条目，分不清哪条是规则、哪条是做过的任务 */
            isTpl: isTplOf(i)
          };
        });
    }
    /* 软删的（status=dropped）不下发到主列表：日程台 UI 有自己的「归档」概念，
       混进去会让它的归档区出现幽灵条目。 */
    all = all.filter(function (i) { return i.status !== 'dropped'; });
    /* ★ 母版不下发（2026-10-28 修 bug）：
       用户在页面上看到「每日工作上报」今天出现了两条 —— 一条母版
       （t_xxx，repeat=workday，date=今天）加一条当天实例（r_t_xxx_2026-10-28）。
       根因是两套重复模型并存：后端「母版 + 当天实例」，前端「一条任务打勾后顺延」
       （spawnNextRepeat）。让前端看见母版，它既会把母版当待办显示，
       又会在打勾时再 spawn 一条 —— 两边各长一条。
       所以：**母版只是规则，不进待办列表**。这和 AI 出口（aiTodo）口径一致，
       否则会出现「AI 说今天 3 件、页面显示 4 条」这种两边对不上的情况。
       ⚠️ 代价：重复规则（含改名、改时间、停掉某条重复）在前端暂时改不了，
          要走 AI 写接口（edit 母版 id）。彻底解法是把重复统一成一套模型，
          等用户定（见交付说明）。 */
    /* ★ 母版单列下发（2026-11-01 加）：
       列表里仍然不显示母版（原因见上），但必须**告诉前端有哪些重复规则**，
       否则界面上没有任何地方能回答「这条每天自己冒出来的东西，规则在哪儿、怎么停」。

       起因：用户报「每日刷题 60-90 分钟」删了明天又出现、「我查看这个事项又不是
       一个每日重复事项」。查下来母版 ai_plan_20261028_daily（repeat=daily，AI 于
       10-28 建）被 isTplOf() 过滤、从不下发；他删的永远是当天那份实例
       （repeat=none、instanceOf=母版），母版毫发无损 —— 第二天 ensureInstances
       又补一条。而且他删完刷新，**当天就会立刻重建**，所以这毛病看起来像「删不掉」。

       只下发精简字段：ID / 标题 / 频率 / 开始日 / 清单。够回答「这是哪条规则」，
       不会把整份备注（这条有 500 多字）塞进每次都拉的 40 万字符全量里。
       只在第一页下发 —— 分页时重复传一串没人用。 */
    let tplsOut = [];
    if (offset === 0) {
      const _td = shToday(0);
      const _tm = shToday(1);
      tplsOut = all.filter(function (i) { return isTplOf(i); }).map(function (i) {
        return {
          id: i._id,
          title: i.title || '',
          repeat: i.repeat,
          date: i.date || '',
          list: i.list || '',
          /* 下次出现（2026-11-01 加，网页「重复规则」页要用）：
             ★ 必须和 AI 概览的 nextDate 走同一个函数。前端要是自己再算一遍，
               repeatHit 里「起始日未到 / 月末 31 号 / 工作日遇周末」这些边界必然分叉，
               于是 AI 说 11-05 出现、网页说 11-06 —— 两边都没法信。
             ⚠️ 这个字段**含今天**（今天该触发就是今天）：AI 问的是「下次什么时候出现」，
                答今天是对的。
             网页要的是另一个问题：「今天这条之外，下一次是哪天」——
                今天的实例已经生成了（或已被删），再把「下次」写成今天就是自相矛盾。 */
          nextDate: repeatNextDate(i, _td),
          nextAfter: repeatNextDate(i, _tm)
        };
      });
    }

    all = all.filter(function (i) { return !isTplOf(i); });
    all.sort(function (a, b) {
      /* 用创建时间兜底排序，保证分页时顺序稳定 —— 否则两次请求之间顺序可能变，
         offset 分页会漏条或重复。真正的展示排序由前端自己算。 */
      const ca = String(a.createdAt || ''), cb = String(b.createdAt || '');
      if (ca !== cb) return ca < cb ? -1 : 1;
      return String(a._id) < String(b._id) ? -1 : 1;
    });

    const total = all.length;
    return ok({
      total: total,
      offset: offset,
      limit: limit,
      truncated: total > offset + limit,
      items: all.slice(offset, offset + limit),
      templates: tplsOut,
      trash: trashOut
    });
  }

  /* =========================================================
   * 五之二、杂项表（习惯 / 倒计时 / 番茄）
   *
   * 日程台 UI 除了任务还有这三类数据。它们的字段和任务差异很大（习惯是名称+打卡记录，
   * 倒计时是日期+分组，番茄是时长+开始时间），而且**都不需要 AI 深度介入** ——
   * AI 要的是「今天该干什么」，不太需要读你每个习惯的连续天数。
   *
   * 所以这里不做结构化建模，用一张 todo_misc 集合原样存 props（中文键值对），
   * 按 kind 区分。好处：前端换新字段、加新表都不用改后端。
   * 代价：这几张表 AI 读起来是模糊的 —— 可接受，它们不是需求重点。
   * ========================================================= */

  const COLL_MISC = 'todo_misc';
  const MISC_KINDS = ['habits', 'countdowns', 'pomodoros'];

  async function miscList(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const kind = str(qs(e).kind, 20);
    if (MISC_KINDS.indexOf(kind) < 0) return fail(400, '未知的表：' + kind);
    const rows = await fetchAll(COLL_MISC, null, 20000);
    return ok({ rows: rows.filter(function (r) { return r.kind === kind; }) });
  }

  async function miscOps(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const b = bodyOf(e);
    const kind = str(b.kind, 20);
    if (MISC_KINDS.indexOf(kind) < 0) return fail(400, '未知的表：' + kind);
    const action = str(b.action, 20);
    const id = str(b.id, 60);
    const p = (b.p && typeof b.p === 'object') ? b.p : {};

    if (action === 'add') {
      const doc = {
        /* 允许前端指定 id（2026-10-28）：
           日程台的习惯/倒计时/番茄是**前端先 uid() 造 id，再走 update** 的写法
           （见它的 hbSave：`h.id = uid()` 之后才调 apiSaveHabit）。
           它原平台那边 update 是 upsert 语义，我们这边没有，
           所以 update 分支会补建，这里也留一个指定 id 的入口，方便导入时幂等。 */
        _id: str(b.id, 60) || newId('m'),
        kind: kind,
        p: p,
        createdAt: nowIso(),
        updatedAt: nowIso()
      };
      try {
        await db.collection(COLL_MISC).add(doc);
      } catch (err) {
        return fail(500, '写入失败：' + String(err && err.message || err));
      }
      return ok({ id: doc._id, row: doc });
    }

    if (!id) return fail(400, '缺少 id');

    if (action === 'update') {
      /* 先查再决定更新还是补建 —— 这就是「upsert」。
         不能靠 doc().update() 抛错来兜底：云开发那句报错是英文的、措辞会变，
         靠正则去认太脆。多一次读库（约 20ms），换的是确定性。 */
      let exist = null;
      try {
        const r = await db.collection(COLL_MISC).doc(id).get();
        const list = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
        exist = list.length ? list[0] : null;
      } catch (e) { exist = null; }

      if (!exist) {
        try {
          await db.collection(COLL_MISC).add({
            _id: id, kind: kind, p: p, createdAt: nowIso(), updatedAt: nowIso()
          });
        } catch (err) {
          return fail(500, '补建失败：' + String(err && err.message || err));
        }
        return ok({ id: id, created: true });
      }

      try {
        /* p 是嵌套对象，同样走整体替换（这里本来就是整条覆盖语义） */
        await db.collection(COLL_MISC).doc(id).update(patchSet({ p: p, updatedAt: nowIso() }));
      } catch (err) {
        return fail(500, '更新失败：' + String(err && err.message || err));
      }
      return ok({ id: id });
    }

    if (action === 'delete') {
      /* 这三张表用**真删**，不是软删：习惯的打卡记录、番茄的历史时长如果留着，
         统计会一直把它们算进去；而且它们没有「归档」这个 UI 概念，软删等于数据永远赖着。 */
      try {
        await db.collection(COLL_MISC).doc(id).remove();
      } catch (err) {
        return fail(500, '删除失败：' + String(err && err.message || err));
      }
      return ok({ id: id });
    }

    return fail(400, '未知的 action：' + (action || '(空)') + '（可用：add / update / delete）');
  }

  /**
   * POST /todo/items
   * body: { action: 'create'|'update'|'toggle'|'delete'|'restore'|'reorder', ... }
   * ⚠️ 用一个入口 + action 分发，而不是 create/update/delete 三条路由：
   *    云函数的路由表是手写的，路由越少越不容易漏挂、漏鉴权。
   */
  async function itemsOps(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const b = bodyOf(e);
    const action = str(b.action, 20);
    const id = str(b.id, 60);

    /* ---------- 新建 ---------- */
    if (action === 'create') {
      const s = itemSanitize(b, false);
      if (s.error) return fail(400, s.error);
      /* 允许前端指定 id（导入时需要幂等），否则自己生成 */
      const wantId = str(b._id, 60);
      const doc = Object.assign({}, s.value, {
        _id: wantId || newId('t'),
        instanceOf: str(b.instanceOf, 60),   // 只有「手工把实例钉到模板上」时才需要
        doneAt: '',
        createdAt: nowIso(),
        updatedAt: nowIso()
      });
      if (doc.status === 'done') doc.doneAt = nowIso();
      /* remind 为空时**不落 null**，直接不写这个键。
         起因：写 null 会让后续任何含 remind 的 update 报
         「Cannot create field … in element {remind: null}」（见 patchSet 注释）。
         新建时没有提醒就等于「没有这个字段」，读侧 toFrontTask 拿到 undefined
         和拿到 null 的结论一样（都是「不提醒」）。 */
      if (doc.remind === null || doc.remind === undefined) delete doc.remind;
      try {
        await db.collection(COLL_ITEMS).add(doc);
      } catch (err) {
        const m = String(err && err.message || err);
        if (/duplicate|already exists|重复/i.test(m)) return fail(409, '已存在同 id 的事项：' + doc._id);
        return fail(500, '写入失败：' + m);
      }
      return ok({ item: doc });
    }

    /* ---------- 其余操作都要 id ---------- */
    if (!id) return fail(400, '缺少 id');

    const cur = await getDoc(COLL_ITEMS, id);
    if (!cur) return fail(404, '事项不存在（可能已被删除）');

    /* ---------- 更新 ---------- */
    if (action === 'update') {
      const s = itemSanitize(b, true);
      if (s.error) return fail(400, s.error);
      /* ⚠️ 这里用 val（纯值）算逻辑、用 patchSet(val) 去写库：
         patchSet 会把每个键包成 command.set，绕开嵌套对象的深度合并 —— 见 patchSet 注释。
         返回体必须用 val 而不是包装后的补丁，否则会把命令对象漏给前端。 */
      const val = Object.assign({}, s.value);
      /* 状态改成 done 时补 doneAt；从 done 改回 todo 时清掉 —— 否则「完成时间」会一直是旧的，
         统计里的完成率会算错 */
      if (Object.prototype.hasOwnProperty.call(val, 'status')) {
        if (val.status === 'done' && cur.status !== 'done') val.doneAt = nowIso();
        if (val.status !== 'done') val.doneAt = '';
      }
      val.updatedAt = nowIso();
      try {
        await db.collection(COLL_ITEMS).doc(id).update(patchSet(val));
      } catch (err) {
        return fail(500, '更新失败：' + String(err && err.message || err));
      }
      /* 备注历史（2026-10-31）：放在写库成功**之后** —— 写失败就不该留记录。
         前端编辑器保存是「全字段提交」，note 每次都会带过来，
         所以这里不判「是不是只改了备注」，交给 noteHistoryAdd 内部的字符串比较去挡。 */
      if (val.note !== undefined) {
        await noteHistoryAdd(id, cur.note, val.note, {
          title: cur.title, by: 'web', at: val.updatedAt
        });
      }
      return ok({ item: Object.assign({}, cur, val) });
    }

    /* ---------- 打勾 / 取消打勾（最高频操作，单独一条省一次全量校验） ---------- */
    if (action === 'toggle') {
      const next = cur.status === 'done' ? 'todo' : 'done';
      const patch = {
        status: next,
        doneAt: next === 'done' ? nowIso() : '',
        updatedAt: nowIso()
      };
      try {
        await db.collection(COLL_ITEMS).doc(id).update(patch);
      } catch (err) {
        return fail(500, '打勾失败：' + String(err && err.message || err));
      }
      return ok({ id: id, status: next, doneAt: patch.doneAt });
    }

    /* ---------- 删除（软删：改状态，不真删） ---------- */
    if (action === 'delete') {
      const patch = { status: 'dropped', updatedAt: nowIso() };
      try {
        await db.collection(COLL_ITEMS).doc(id).update(patch);
      } catch (err) {
        return fail(500, '删除失败：' + String(err && err.message || err));
      }
      return ok({ id: id, status: 'dropped' });
    }

    /* ---------- 停止重复（2026-11-01 加） ----------
       用户报：「每日刷题 60-90 分钟」删了明天还有，删了刷新还有 ——
       界面上找不到任何地方能停掉它。

       根因不是删除失效，是**他删的从来不是那个东西**：
       这条是「母版 + 每天实例」两套模型里的实例（repeat=none，
       instanceOf=ai_plan_20261028_daily）。母版 repeat=daily，
       被 isTplOf() 过滤、从不下发前端，于是：
         · 详情面板读 t.repeat 拿到 'none' → 不显示「重复」行 → 看着像普通任务
         · 删除只软删当天实例 → 母版还在 → 下次读 /todo/full 的
           ensureInstances 又补一条（同一天刷新都会重建）
       这是全站唯一能碰到母版的写入口。传实例 id 或母版 id 都行 ——
       前端手上多半只有实例 id。 */
    if (action === 'stopRepeat') {
      if (!id) return fail(400, '缺 id');
      let doc = null;
      try { doc = await getDoc(COLL_ITEMS, id); } catch (e) { doc = null; }
      if (!doc) return fail(404, '事项不存在：' + id);

      /* 传实例就顺着 instanceOf 找母版；传母版就用它自己 */
      const tplId = str(doc.instanceOf, 60) || id;
      let tpl = null;
      try { tpl = await getDoc(COLL_ITEMS, tplId); } catch (e) { tpl = null; }
      if (!tpl) {
        return fail(404, '这条重复的规则已经不在了（母版 ' + tplId + ' 查不到）');
      }
      if (!isTplOf(tpl)) {
        return fail(400, '「' + (tpl.title || tplId) + '」不是重复任务，没有可停的规则');
      }
      /* 已经停过就直说，不要当成失败 —— 前端连点两下不该弹红字 */
      if (tpl.status === 'dropped') {
        return ok({ stopped: true, already: true, tplId: tplId, title: tpl.title, repeat: tpl.repeat });
      }
      try {
        await db.collection(COLL_ITEMS).doc(tplId).update({
          status: 'dropped', updatedAt: nowIso()
        });
      } catch (err) {
        return fail(500, '停止重复失败：' + String(err && err.message || err));
      }
      /* 只停规则，不顺手删今天这条：他可能只是想「以后别再来了，今天这条我做」。
         要删今天那条，前端照常用 delete —— 两件事分开，不替他做决定。 */
      return ok({ stopped: true, tplId: tplId, title: tpl.title, repeat: tpl.repeat });
    }

    /* ---------- 恢复 ---------- */
    if (action === 'restore') {
      const patch = { status: 'todo', updatedAt: nowIso() };
      try {
        await db.collection(COLL_ITEMS).doc(id).update(patch);
      } catch (err) {
        return fail(500, '恢复失败：' + String(err && err.message || err));
      }
      return ok({ id: id, status: 'todo' });
    }

    /* ---------- 拖动排序 ---------- */
    if (action === 'reorder') {
      const s = clampInt(b.sort, -999999, 999999, 0);
      try {
        await db.collection(COLL_ITEMS).doc(id).update({ sort: s, updatedAt: nowIso() });
      } catch (err) {
        return fail(500, '排序失败：' + String(err && err.message || err));
      }
      return ok({ id: id, sort: s });
    }

    return fail(400, '未知的 action：' + (action || '(空)') +
      '（可用：create / update / toggle / delete / restore / reorder / stopRepeat）');
  }

  /* =========================================================
   * 八、接口：元数据 / 统计 / 导出 / 体检
   * ========================================================= */

  async function metaGet(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    return ok({ meta: await readMeta() });
  }

  /** POST /todo/meta —— 目前只支持改清单显示名 */
  async function metaOps(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const b = bodyOf(e);
    const lists = b.lists && typeof b.lists === 'object' ? b.lists : null;
    if (!lists) return fail(400, '只支持更新 lists（清单显示名）');
    const cur = await readMeta();
    LISTS.forEach(function (k) {
      if (lists[k] && lists[k].name) {
        cur.lists[k].name = str(lists[k].name, 20) || cur.lists[k].name;
      }
    });
    try {
      /* set 是「有就覆盖、没有就创建」，正好适合单文档元数据 */
      await db.collection(COLL_META).doc(META_ID).set(cur);
    } catch (err) {
      return fail(500, '保存失败：' + String(err && err.message || err));
    }
    return ok({ meta: cur });
  }

  async function statsGet(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const all = await fetchAll(COLL_ITEMS, null, 5000);
    const byDay = {};
    const byList = {};
    const byTag = {};
    all.forEach(function (it) {
      if (it.date) {
        byDay[it.date] = byDay[it.date] || { total: 0, done: 0 };
        byDay[it.date].total++;
        if (it.status === 'done') byDay[it.date].done++;
      }
      const l = it.list || 'work';
      byList[l] = byList[l] || { total: 0, done: 0 };
      byList[l].total++;
      if (it.status === 'done') byList[l].done++;
      (it.tags || []).forEach(function (t) {
        byTag[t] = byTag[t] || { total: 0, done: 0 };
        byTag[t].total++;
        if (it.status === 'done') byTag[t].done++;
      });
    });
    return ok({
      stats: summarize(all),
      byDay: byDay,
      byList: byList,
      byTag: byTag
    });
  }

  /** GET /todo/export —— 全量导出（换端/备份/喂给 AI 都靠它） */
  async function exportAll(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const all = await fetchAll(COLL_ITEMS, null, 10000);
    return ok({
      exportedAt: nowIso(),
      meta: await readMeta(),
      count: all.length,
      items: all
    });
  }

  /** GET /todo/health —— 体检：不鉴权以外不做任何写操作，只看数据是否说得通 */
  async function healthGet(e, h) {
    const bad = await needAuth(h); if (bad) return bad;
    const all = await fetchAll(COLL_ITEMS, null, 10000);
    const issues = [];
    const seen = {};
    all.forEach(function (it) {
      if (!it._id) issues.push('有文档缺 _id');
      if (seen[it._id]) issues.push('_id 重复：' + it._id);
      seen[it._id] = 1;
      if (!it.title) issues.push('缺标题：' + it._id);
      /* 清单值校验（2026-10-28 改）：list 已放宽为自由中文文本，
         不能再拿 LISTS（那是英文显示名键）去比对 —— 否则每条中文清单名都会被判成「非法」，
         体检一开就刷几百条假告警。这里只查「非空 + 不超长」。 */
      if (!it.list) issues.push('清单为空：' + it._id);
      else if (String(it.list).length > 20) issues.push('清单名超长：' + it._id);
      if (STATUSES.indexOf(it.status) < 0) issues.push('状态值非法：' + it._id + ' = ' + it.status);
      if (it.note && String(it.note).length > MAX_NOTE) issues.push('备注超长：' + it._id);
    });
    return ok({
      healthy: issues.length === 0,
      checked: all.length,
      issues: issues.slice(0, 100),
      today: shToday(0)
    });
  }

  /* =========================================================
   * 九、AI 只读接口
   * ---------------------------------------------------------
   * 由 index.js 的 routeAiTodo 调用：**token 校验与 aiDisabled 判定都在那边做**，
   * 这里只负责取数并组织成 AI 好读的形状（本函数不做任何鉴权判断）。
   *
   * 为什么单独开一个出口，而不是让 AI 直接调 /todo/items：
   *   ① /todo/* 用的是**登录态 token**（能读能写的那套），不能给 AI；
   *      AI 用的是另一套只读 token（挂在 URL 上，泄露也只能读）
   *   ② AI 要的是「一屏能看懂的概览」，直接甩原始文档会让它自己算半天
   *   ③ 概览里必须显式带上「今天日期」，否则 AI 说「明天」时会算错
   * ========================================================= */
  function quadKeyOf(it) {
    if (it.important && it.urgent) return 'q1';
    if (it.important && !it.urgent) return 'q2';
    if (!it.important && it.urgent) return 'q3';
    return 'q4';
  }
  const QUAD_LABEL = { q1: '重要且紧急', q2: '重要不紧急', q3: '紧急不重要', q4: '都不' };

  /** 给 AI 的紧凑投影：结论先行的字段顺序，长文本只给长度 */
  /**
   * 是不是「重复任务的母版」。
   * ★ 母版不是「要做的事」，是生成实例的**规则**。统计待办时必须排除，
   *   否则同一天会出现「母版 + 当天实例」两条同名，AI 数出来的件数直接翻倍。
   *   （2026-10-28 实测撞出：用户建的「每日工作上报」是 workday 重复，
   *     当天同时躺着 t_mvrw4etw1d5xw5 和 r_t_mvrw4etw1d5xw5_2026-10-28。）
   *   实例的特征：_id 以 'r_' 开头、repeat 为空。
   */
  function isTplOf(it) {
    if (!it) return false;
    if (String(it._id).indexOf('r_') === 0) return false;      // 实例，不是母版
    return !!(it.repeat && it.repeat !== 'none');
  }

  /**
   * AI 看的单条投影。
   *
   * ★ 读写必须对称（2026-10-28 改）：原来这里只回 14 个字段，而写接口能收 18 个 ——
   *   所以 AI 写完 important / urgent / span / link / remind 之后，**读回来是查不到这些字段的**。
   *   它于是以为没写成功，换个字段名再写一遍……「小心翼翼的探测」有一半是这么来的。
   *   规律：只要是写接口能改的字段，读接口就必须能读回来，否则 AI 无法自检。
   */
  function aiItem(it, withNote) {
    const o = {
      id: it._id,
      title: it.title,
      list: it.list,
      status: it.status,
      date: it.date || '',
      time: it.time || '',
      quad: quadKeyOf(it),
      prio: it.prio == null ? 2 : it.prio,
      important: !!it.important,
      urgent: !!it.urgent,
      estimate: it.estimate || 0,
      span: it.span || 1,
      repeat: it.repeat && it.repeat !== 'none' ? it.repeat : '',
      goal: it.goal || '',
      goalId: it.goalId || '',
      /* 写接口能写 goalSort，读接口就必须读回来 —— 否则 AI 无法自检顺序有没有生效 */
      goalSort: it.goalSort || 0,
      link: it.link || '',
      src: it.src || 'web'
    };
    if (isTplOf(it)) o.isTemplate = true;     // 只有 ?templates=1 时才可能看到
    if (it.instanceOf) o.instanceOf = it.instanceOf;   // 实例指回母版，AI 靠它认出「这是自动生成的」
    if (it.tags && it.tags.length) o.tags = it.tags;
    /* subs 用**与写入完全相同的结构**。原来是 ["写周报✓"] 这种拍扁字符串，
       AI 想改子任务时无从下手（它不知道 min 是什么、怎么标完成）。 */
    if (it.subs && it.subs.length) {
      o.subs = it.subs.map(function (s) {
        return { title: s.title, min: s.min || 0, done: !!s.done };
      });
    }
    if (it.remind && (it.remind.mode || (it.remind.offsets || []).length)) {
      o.remind = {
        mode: it.remind.mode || '',
        anchor: it.remind.anchor || '',
        offsets: (it.remind.offsets || []).slice(0, 32)   // read 数组不给：AI 不需要知道哪些已弹过
      };
    }
    if (it.doneAt) o.doneAt = String(it.doneAt).slice(0, 10);
    if (withNote) {
      o.note = it.note || '';
    } else if (it.note) {
      const n = String(it.note).length;
      o.noteLen = n;
      /* noteHint（2026-10-31 加）：
         起因是用户说「AI 读上次计划事项的备注，读出来是空的」。
         查下来不是数据缺失，而是**列表接口刻意不下发正文**（备注可达 6 万字，
         全量带上下发会让每次列表请求重到没法用）。但只给一个裸的 noteLen，
         AI 很容易理解成「没有备注」，然后就绕过去了。
         这里把话说全：有正文、多少字、去哪里拿。省掉一次「它到底有没有」的猜测。 */
      o.noteHint = '有 ' + n + ' 字备注正文（列表不返回）。读全文：' +
        'GET /api/ai/todo?id=' + it._id + '&token=<同一个只读token>';
    }
    return o;
  }

  async function aiTodo(q, f) {
    const todayStr = shToday(0);
    q = q || {};

    /* ---------- 单条全文（要读备注时用这个） ---------- */
    const wantId = str(q.id, 60);
    if (wantId) {
      const d = await getDoc(COLL_ITEMS, wantId);
      if (!d) return f.fail(404, '没有这条事项：' + wantId);
      const one = aiItem(d, true);
      const md = [
        '# ' + d.title, '',
        '- 清单：' + d.list + '　状态：' + d.status + '　四象限：' +
          QUAD_LABEL[quadKeyOf(d)] + '　优先级：P' + (d.prio == null ? 2 : d.prio),
        '- 计划：' + (d.date || '未排期') + (d.time ? ' ' + d.time : '') +
          '　预计：' + (d.estimate || 0) + ' 分钟',
        d.repeat && d.repeat !== 'none' ? '- 重复：' + d.repeat : null,
        d.goal ? '- 目标：' + d.goal : null,
        /* goalId 单独一行：goal 是给人看的一句话，goalId 才是能和概览里
           目标表对上号的键。两者可以都有，也可以都空。 */
        d.goalId ? '- 目标 id：' + d.goalId + '（名字见概览的「目标」表）' : null,
        d.tags && d.tags.length ? '- 标签：' + d.tags.join('、') : null,
        d.doneAt ? '- 完成于：' + String(d.doneAt).slice(0, 10) : null,
        '', '## 备注', '',
        (d.note || '（无备注）')
      ].filter(function (x) { return x !== null; });

      /* &history=1：附带备注修改历史（2026-10-31）。
         AI 在被问「上次那条备注怎么写的 / 谁改成这样的」时才有东西可答 ——
         光看当前正文，它只能看到结果，看不到怎么变成这样的。 */
      const out = { item: one };
      if (str(q.history, 4) === '1') {
        const his = await noteHistoryList(wantId, clampInt(q.hlimit, 1, 50, HIS_PER_ITEM));
        out.noteHistory = his;
        md.push('', '## 备注修改历史（最近 ' + his.length + ' 条，新的在前）', '');
        noteHistoryMd(his).forEach(function (x) { md.push(x); });
      }
      return f.mdOrJson(q, md.join('\n'), out);
    }

    /* ---------- 取数 ---------- */
    const all = await fetchAll(COLL_ITEMS, null, 5000);
    let pool = all.slice();

    const from = ymd(q.from), to = ymd(q.to);
    if (from) pool = pool.filter(function (i) { return i.date && i.date >= from; });
    if (to) pool = pool.filter(function (i) { return i.date && i.date <= to; });
    const listQ = str(q.list, 12);
    if (listQ) pool = pool.filter(function (i) { return i.list === listQ; });
    const statusQ = str(q.status, 12);
    if (statusQ === 'open') pool = pool.filter(function (i) { return i.status === 'todo'; });
    else if (statusQ === 'done') pool = pool.filter(function (i) { return i.status === 'done'; });
    const tagQ = str(q.tag, 20);
    if (tagQ) pool = pool.filter(function (i) { return (i.tags || []).indexOf(tagQ) >= 0; });
    /* 母版默认不进明细分页 —— 理由见 isTplOf。要看规则本身加 ?templates=1，
       这时每条的 JSON 里会带 isTemplate:true，AI 自己就能区分。 */
    if (str(q.templates, 4) !== '1') {
      pool = pool.filter(function (i) { return !isTplOf(i); });
    }

    /* ---------- 明细（part=items） ---------- */
    if (str(q.part, 12) === 'items') {
      const limit = clampInt(q.limit, 1, 200, 60);      // 事项带字段多，默认给小一点
      const offset = clampInt(q.offset, 0, 100000, 0);
      pool.sort(sortCmp);
      const page = pool.slice(offset, offset + limit);
      const md = [
        '# 事项明细（共 ' + pool.length + ' 条，本次 ' + page.length + ' 条）', '',
        f.mdTable(['计划日', '时间', '清单', '标题', '状态', '四象限', '预计'],
          page.map(function (i) {
            return [i.date || '未排期', i.time || '', i.list || '', i.title,
              i.status === 'done' ? '已完成' : (i.status === 'dropped' ? '已删' : '未完成'),
              QUAD_LABEL[quadKeyOf(i)], String(i.estimate || '')];
          }))
      ];
      return f.mdOrJson(q, md.join('\n'), {
        part: 'items', total: pool.length, offset: offset, limit: limit,
        truncated: pool.length > offset + limit,
        items: page.map(function (i) { return aiItem(i, false); })
      });
    }

    /* ---------- 概览（默认） ---------- */
    /* ⚠️ open 排除母版：母版代表规则，当天要做的事由实例承载。
       不排的话「今天 4 条」会变成「今天 5 条」，其中两条还是同一个名字。
       母版本身不丢 —— 下面单列成 repeating，让 AI 知道有哪些周期性的事。 */
    const tpls = all.filter(isTplOf);
    const open = all.filter(function (i) { return i.status === 'todo' && !isTplOf(i); });
    const todayItems = open.filter(function (i) { return i.date === todayStr; }).sort(sortCmp);
    const overdue = open.filter(function (i) { return i.date && i.date < todayStr; })
      .sort(function (a, b) { return (a.date || '') < (b.date || '') ? -1 : 1; });
    const inbox = open.filter(function (i) { return !i.date; }).sort(sortCmp);
    const upcoming = open.filter(function (i) { return i.date && i.date > todayStr; })
      .sort(function (a, b) { return (a.date || '') < (b.date || '') ? -1 : 1; })
      .slice(0, 30);

    const byList = {};
    const byQuad = { q1: 0, q2: 0, q3: 0, q4: 0 };
    const tagN = {};
    open.forEach(function (i) {
      const lk = i.list || '未分类';
      byList[lk] = (byList[lk] || 0) + 1;
      byQuad[quadKeyOf(i)]++;
      (i.tags || []).forEach(function (t) { tagN[t] = (tagN[t] || 0) + 1; });
    });
    const tags = Object.keys(tagN).map(function (t) { return { tag: t, n: tagN[t] }; })
      .sort(function (a, b) { return b.n - a.n; }).slice(0, 20);

    /* visibleToday（2026-11-01 加）：这条规则今天有没有生成实例。
       ★ 为什么必须在概览里标出来：母版不进待办列表，网页上又**没有任何地方**
         渲染母版本身（templates 只用来查「这条实例来自哪条规则」）。
         所以「今天不触发的规则」在用户眼里根本不存在 —— 他看不到、也删不掉，
         只能等它到期自己冒出来。这是「每日刷题删不掉」的镜像版本。
         根治要给网页加「重复规则」管理入口；在那之前，至少让 AI 每次都看得见
         这些「隐形规则」，能主动告诉他。 */
    const repeatRule = tpls.filter(function (i) { return i.status !== 'dropped'; })
      .map(function (i) {
        const hitToday = repeatHit(i, todayStr);
        return {
          id: i._id, title: i.title, repeat: i.repeat, date: i.date || '', list: i.list,
          visibleToday: hitToday,
          /* 没实例时 AI 可以直接说「这条现在网页上看不见」 */
          invisible: !hitToday,
          /* 下次出现的日子：让 AI 说得清「周三才冒出来」而不是干说「今天没有」 */
          nextDate: hitToday ? todayStr : repeatNextDate(i, todayStr)
        };
      });

    /* 目标层（2026-10-31 加）：给 AI 一份 id → 名字 的对照表。
       没有它，事项里的 goalId="g_xxx" 对 AI 就是纯噪音 —— 它既不知道
       那个 id 指向什么目标，也没法在写事项时填对。目标数量很少（个位数到几十），
       放进概览不占多少 token。
       2026-11-01 补：带上进度和健康度。只给名字的话，AI 建目标前没法判断
       「这个是不是已经有一个了」，也说不出一句「这个目标两周没动了」。
       ⚠️ 集合不存在时降级成空数组，不能让整个概览 500。
       ★ 2026-11-01 修（真 bug）：原先这里只算 goalStatSelf（不含子目标）。
         后果是「根目标自己不挂事项、事项全在子目标下」时一律显示 0/0
         —— 网页同一个目标显示 1/9，AI 读到的却是 0/0，两边对不上，
         AI 会据此判断「这个目标还没启动」，开口就是错的。
         现在改用 goalRollup（与网页 /todo/goals 同一套口径），
         并把自身数字单列成 self*，让 AI 能分清进度是它自己的还是子目标撑的。 */
    let goalsBrief = [];
    /* 已删除（dropped）的目标不上表，但要**点名说出来**。
       只过滤不吭声 = 让 AI 以为这个目标不存在，它下次就重建一个同名的。 */
    let goalsDropped = [];
    /* ★ 读失败必须说出来。原先 catch 里只置空数组，AI 会读到
       「目前一个目标都没有」—— 这是把「读不到」伪装成「不存在」，
       和写接口静默丢字段是同一类错误。 */
    let goalsErr = '';
    try {
      const gs = await fetchAll(COLL_GOALS, null, 200);
      const gname = {};
      gs.forEach(function (g) { gname[g._id] = g.name; });
      const byG = {};
      all.forEach(function (it) {
        const gid = str(it.goalId, 60);
        /* 母版不算数：它不在列表里、也不该被当成「这个目标下的一件事」 */
        if (gid && !isTplOf(it)) (byG[gid] = byG[gid] || []).push(it);
      });
      /* ★ rollup 的输入必须是**全量目标**（含已删除的），和 goalsList 一字不差。
         少喂一种，就会出现「挂在已删除目标下的子目标」这种孤儿：一边算进合计、
         一边不算，网页和 AI 又对不上。输出时再过滤掉已删除的即可。 */
      /* 先排序再 rollup：kidsOf 的先后决定「下一步」从哪个子目标取，
         fetchAll 返回顺序不保证稳定，不排的话同一份数据两次请求可能给出不同答案。 */
      const rank = { root: 0, path: 1, enabler: 2 };
      const sorted = gs.slice().sort(function (a, b) {
        const ra = rank[a.role] == null ? 3 : rank[a.role];
        const rb = rank[b.role] == null ? 3 : rank[b.role];
        if (ra !== rb) return ra - rb;
        const sa = a.sort || 0, sb = b.sort || 0;
        if (sa !== sb) return sa - sb;
        return String(a.createdAt || '') < String(b.createdAt || '') ? -1 : 1;
      });
      const selfMap = {};
      sorted.forEach(function (g) { selfMap[g._id] = goalStatSelf(byG[g._id] || [], todayStr); });
      const ru2 = goalRollup(sorted, selfMap, todayStr);

      /* 「下一步」：自己名下没有就往下找第一个有子目标。深度上限与 goalRollup 对齐。 */
      const nextOf = function (gid, seen, depth) {
        if (depth > 3 || seen[gid]) return null;
        seen[gid] = 1;
        const st = selfMap[gid];
        if (st && st.next) return st.next;
        const kids = ru2.kidsOf[gid] || [];
        for (let i = 0; i < kids.length; i++) {
          const n = nextOf(kids[i], seen, depth + 1);
          if (n) return n;
        }
        return null;
      };

      goalsBrief = sorted
        .filter(function (g) { return (g.status || 'active') !== 'dropped'; })
        .map(function (g) {
        const st = selfMap[g._id];
        const roll = ru2.rollMap[g._id] || st;
        const nx = nextOf(g._id, {}, 0);
        return {
          id: g._id, name: g.name, role: g.role || 'root',
          parentName: (g.parentId && gname[g.parentId]) ? gname[g.parentId] : '',
          why: g.why || '', deadline: g.deadline || '',
          status: g.status || 'active',
          /* total/open/done = **含子目标**的合计（与网页一致） */
          total: roll.total, open: roll.open, done: roll.done,
          /* self* = 只算这个目标自己挂的事项，用来分清进度归属 */
          selfTotal: st.total, selfOpen: st.open, selfDone: st.done,
          state: roll.state, stateCn: GOAL_STATE_CN[roll.state] || roll.state,
          idleDays: roll.idleDays,
          next: nx ? nx.title : ''
        };
      });
      goalsDropped = sorted
        .filter(function (g) { return (g.status || 'active') === 'dropped'; })
        .map(function (g) { return { id: g._id, name: g.name }; });
    } catch (e) {
      goalsBrief = [];
      goalsErr = String((e && e.message) || e || '未知错误');
    }

    const summary = {
      today: todayStr,
      timezone: 'Asia/Shanghai',
      /* ★ 计数口径（2026-11-01 修）：全组数字统一**排除母版**，母版单独由
         templates 计，这样 total = open + done + dropped 恒成立。
         原来只有 open 排了母版，done、dropped 没排 —— 于是
         open+done+dropped = 274，而 total = 277，AI 拿这三个数怎么加都对不上
         total，也查不出差的 3 条是什么（其实是 3 条 todo 状态的母版；
         dropped 那边还多算了 2 条已删的母版）。
         现在 total 和 ?part=items 的 total 是同一个数（272），两处不会打架。 */
      total: all.length - tpls.length,
      templates: tpls.length,
      open: open.length,
      done: all.filter(function (i) { return i.status === 'done' && !isTplOf(i); }).length,
      dropped: all.filter(function (i) { return i.status === 'dropped' && !isTplOf(i); }).length,
      todayOpen: todayItems.length,
      overdue: overdue.length,
      inbox: inbox.length,
      byList: byList,
      byQuadOpen: byQuad,
      topTags: tags,
      /* 重复规则单列。AI 需要知道「哪些事周期性要做」，但这些**不算进 open**
         —— 它们的当日实例已经在上面算过了。 */
      repeating: repeatRule,
      /* 目标层：写事项时把 goalId 填成这里的 id */
      goals: goalsBrief,
      /* 已删除的目标（不在 goals 表里）。非空 = 这几个别当成「没建过」 */
      goalsDropped: goalsDropped,
      /* 非空 = 目标层没读到，此时 goals 为空数组不能当「没有目标」用 */
      goalsError: goalsErr
    };

    const L = [
      '# 用户的事项台 · 概览', '',
      '今天是 **' + todayStr + '**（东八区）。下面的所有「今天/逾期/未来」都以此为准。', '',
      '## 一句话现状',
      '- 未完成 **' + open.length + '** 条：今天 ' + todayItems.length + ' 条，逾期 ' +
        overdue.length + ' 条，未排期 ' + inbox.length + ' 条',
      '- 按清单：' + (Object.keys(byList).length
        ? Object.keys(byList).sort(function (a, b) { return byList[b] - byList[a]; })
            .map(function (k) { return k + ' ' + byList[k]; }).join(' / ')
        : '（暂无未完成事项）'),
      '- 四象限（只在未完成里数）：重要且紧急 ' + byQuad.q1 + '，重要不紧急 ' + byQuad.q2 +
        '，紧急不重要 ' + byQuad.q3 + '，都不 ' + byQuad.q4,
      ''
    ];
    if (overdue.length) {
      L.push('## ⚠️ 逾期（' + overdue.length + '）');
      L.push(f.mdTable(['计划日', '逾期', '清单', '标题', '四象限'],
        overdue.slice(0, 20).map(function (i) {
          const dd = Math.round((new Date(todayStr) - new Date(i.date)) / 86400000);
          return [i.date, dd + ' 天', i.list || '', i.title, QUAD_LABEL[quadKeyOf(i)]];
        })));
      L.push('');
    }
    if (todayItems.length) {
      L.push('## 今天要做（' + todayItems.length + '）');
      L.push(f.mdTable(['时间', '清单', '标题', '四象限', '预计分钟'],
        todayItems.map(function (i) {
          return [i.time || '', i.list || '', i.title, QUAD_LABEL[quadKeyOf(i)],
            String(i.estimate || '')];
        })));
      L.push('');
    } else {
      L.push('## 今天要做'); L.push('_(今天没有排期的事项)_'); L.push('');
    }
    if (upcoming.length) {
      L.push('## 未来已排期（最近 ' + upcoming.length + ' 条）');
      L.push(f.mdTable(['计划日', '清单', '标题', '状态'],
        upcoming.map(function (i) { return [i.date, i.list || '', i.title, i.status]; })));
      L.push('');
    }
    if (inbox.length) {
      L.push('## 收件箱（还没排期，' + inbox.length + '）');
      L.push(inbox.slice(0, 20).map(function (i) { return '- ' + i.title; }).join('\n'));
      L.push('');
    }
    if (repeatRule.length) {
      const RN = { daily: '每天', workday: '工作日', weekly: '每周', monthly: '每月', yearly: '每年' };
      L.push('## 重复规则（' + repeatRule.length + ' 条，**不是待办、不算进上面的件数**）');
      L.push(f.mdTable(['重复', '清单', '标题', '起始日', '下次出现', '今天网页上'],
        repeatRule.map(function (i) {
          return [RN[i.repeat] || i.repeat, i.list || '', i.title, i.date || '未设',
            i.visibleToday ? '就是今天' : (i.nextDate || '算不出来'),
            i.visibleToday ? '看得到' : '**看不到（今天没生成实例）**'];
        })));
      L.push('> 这些是母版，负责每天生成实例。要改规则改它们，要打勾请打当天的实例。');
      /* ★ 2026-11-01 加：说清「页面不渲染母版」这件事。
         不写的话，AI 会以为「列表里没有 = 不存在」，重复建、或者答「没这条规则」。 */
      L.push('> ⚠️ 母版本身**不出现在网页待办列表里**，网页也没有「重复规则」管理页面。' +
        '一条规则如果今天没生成实例（比如起始日在未来、或每周但今天不是那天），' +
        '用户在页面上**完全看不到它、也删不掉**，只能等它到期自己冒出来。' +
        '所以：报「今天没有实例」的规则时请一并说明它什么时候会出现；' +
        '他问「有没有什么东西在偷偷重复」时，请直接把这张表念给他。');
      L.push('');
    }
    if (goalsBrief.length) {
      L.push('## 目标（' + goalsBrief.length + '）');
      L.push(f.mdTable(['目标', '角色', '推进', '截止', 'id'],
        goalsBrief.map(function (g) {
          const arrow = g.total ? (g.done + '/' + g.total) : '0/0';
          /* 进度不全来自自己时标出来，否则 AI 看到根目标 1/9 会以为它自己挂了 9 条 */
          const from = g.selfTotal !== g.total
            ? (g.selfTotal ? '（含子目标）' : '（全在子目标）') : '';
          const extra = (g.state === 'idle' || g.state === 'stale') && g.idleDays
            ? (g.stateCn + g.idleDays + '天') : g.stateCn;
          return [g.name + (g.parentName ? '（属：' + g.parentName + '）' : '') +
            (g.status === 'archived' ? '［已归档］' : ''),
          GOAL_ROLE_CN[g.role] || g.role,
          arrow + from + ' ' + extra, g.deadline || '—', g.id];
        })));
      L.push('> 要说明某条事「为了什么」，把 goalId 填成上面对应的 id；留空 = 没挂目标。' +
        '**留空是正常状态**，简单的事不该硬挂。');
      L.push('> 「推进」是**含子目标的合计**（和网页显示一致）。带「全在子目标」的目标自己一条没挂，' +
        '它的进度全部来自下级；要只看它自己挂了什么，读 JSON 里的 selfTotal / selfDone。');
      L.push('> 角色含义：根目标＝方向本身（可能永远不完成）；路径＝达成一条就够（多条路径三选一）；' +
        '解锁＝不是路径，但抬高所有路径的成功率。');
      L.push('> **同一目标下要排先后，写 goalSort（整数，从 1 起）**：' +
        '同目标内 goalSort 小的先做，0 表示没排过（按日期排）。' +
        '拆解一个带依赖的计划时请一次把 1..N 都排好，别只填其中几条。');
      L.push('> 要建新目标（或建目标 + 顺带拆阶段事项）用 POST 写接口的 goal_add，' +
        '**先看这张表有没有同义的**。［已归档］的不会出现在网页目标列表里，' +
        '要复用先 goal_restore。');
      L.push('');
    } else if (goalsErr) {
      L.push('## 目标');
      L.push('> ⚠️ 读目标失败了：' + goalsErr);
      L.push('> 这**不代表没有目标**。要动目标层请先排查，别按「没有目标」去新建 —— ' +
        '很可能一建就是重复的。');
      L.push('');
    } else {
      L.push('## 目标');
      L.push('> 目前一个目标都没有。要长期追踪的事（考公考编、学历、健康）适合先建目标：' +
        'POST 写接口 {action:"goal_add", name, why}，带 items 数组还能一次把阶段事项拆好。');
      L.push('');
    }
    /* 已删除的目标：不管上面走哪个分支都要点名。
       写在 if 链外面 —— 否则「一个活动目标都没有、但有个被删的」这种组合下它就沉默了。 */
    if (goalsDropped.length) {
      L.push('> 另有 ' + goalsDropped.length + ' 个**已删除**目标没上表：' +
        goalsDropped.map(function (x) { return x.name + '（' + x.id + '）'; }).join('、') +
        '。它们的关系还在，别当成「没建过」重建；要让它们回来，用 goal_restore（或先问用户）。');
      L.push('');
    }
    L.push('---');
    L.push('> 备注正文不在这里（体积大）。要看某条的备注，用 `?id=<id>` 单独取。');
    L.push('> 要按日期区间看明细，用 `?part=items&from=&to=`。');
    L.push('> 重复任务的母版默认不出现在明细里；非要看规则本体加 `&templates=1`。');

    return f.mdOrJson(q, L.join('\n'), {
      overview: summary,
      todayItems: todayItems.map(function (i) { return aiItem(i, false); }),
      overdue: overdue.slice(0, 20).map(function (i) { return aiItem(i, false); }),
      upcoming: upcoming.map(function (i) { return aiItem(i, false); }),
      inbox: inbox.slice(0, 20).map(function (i) { return aiItem(i, false); })
    });
  }

  /* =========================================================
   * 十一、AI 写接口（2026-10-28 加）
   * ---------------------------------------------------------
   * 用户的原始痛点：「和 AI 讨论出的计划还要手工誊抄」。
   * 只读接口解决了「AI 知道」，这一段解决「AI 能落」。全项目就为这一条。
   *
   * ★ 与 /todo/* 的登录态写接口（itemsOps）刻意**不共用同一份实现**：
   *   两条通道的风险模型不一样 —— 登录态背后是人，AI 背后是一段随时可能
   *   被提示词带偏的模型。语义本来就该分：AI 只准动白名单字段、只准软删、
   *   每条写入必留 aiAt 印记。一旦合成一份，将来总有人「顺手统一」。
   *
   * ★ 安全底线（沿用 timelog 写通道踩出来的三条）：
   *   ① 独立 token（todo_writetoken/ai），与只读 token 分表，吊销互不影响
   *   ② 动作白名单 —— 没有「改 _id」「改 createdAt」「硬删」
   *   ③ 单次最多 20 个 op，防一次提示词失误写出几百条
   * ========================================================= */
  const AI_WRITE_MAX_OPS = 20;
  /* AI 允许改的字段白名单。**没有** _id / createdAt / src / doneAt ——
     doneAt 由 status 推导，src 由通道决定，_id 不可变。 */
  const AI_WRITE_FIELDS = ['title', 'note', 'list', 'tags', 'important', 'urgent',
    'prio', 'status', 'date', 'time', 'estimate', 'subs', 'repeat', 'remind',
    'goal', 'goalId', 'goalSort', 'link', 'sort', 'span'];

  /* ★ 2026-10-28 加：不认识的字段**必须回话**，不能静默丢掉。
     起因 —— 用户把接口丢给别的 AI，对方小心翼翼探测半天。实测查到的真因：
     传 {due, deadline, priority, desc} 会返回 200 + ok:true，而落库是
     date='' prio=2 note='' —— 一句提示都没有。AI 收到「成功」但查库没变化，
     于是换一组名字再试，这就是「探测」。
     同义表只做**提示**，绝不自动改名：自动改名等于替调用方猜意图，
     猜错了（比如 due 到底是 date 还是 date+time）比报错更难查。 */
  const AI_WRITE_ALIAS = {
    due: 'date', duedate: 'date', deadline: 'date', startdate: 'date', datetime: 'date',
    priority: 'prio', level: 'prio', rank: 'prio',
    desc: 'note', description: 'note', content: 'note', remark: 'note', memo: 'note',
    body: 'note', comment: 'note', comments: 'note',
    tag: 'tags', label: 'tags', labels: 'tags',
    category: 'list', project: 'list', bucket: 'list', folder: 'list',
    duration: 'estimate', minutes: 'estimate', cost: 'estimate',
    starttime: 'time', clock: 'time',
    done: 'status', completed: 'status', finished: 'status', checked: 'status',
    children: 'subs', subtasks: 'subs', checklist: 'subs', steps: 'subs',
    recurring: 'repeat', recurrence: 'repeat', rule: 'repeat', cycle: 'repeat',
    reminder: 'remind', alarm: 'remind', notify: 'remind',
    url: 'link', href: 'link',
    star: 'important', starred: 'important', pinned: 'important', key: 'important',
    name: 'title', subject: 'title', summary: 'title',
    allday: 'span', days: 'span'
  };

  /** 除业务字段外，请求体里还允许出现的控制键 */
  const AI_WRITE_CTRL = ['action', 'id', '_id', 'clientId', 'ops', 'text', 'append'];

  /**
   * 挑出请求体里不认识的键。
   * @returns {null|object} null = 都认识；否则 {ignored, warn}
   */
  function wrUnknown(b, allowed) {
    const bad = [];
    Object.keys(b || {}).forEach(function (k) {
      if (allowed.indexOf(k) < 0) bad.push(k);
    });
    if (!bad.length) return null;
    const shown = bad.map(function (k) {
      const t = AI_WRITE_ALIAS[String(k).toLowerCase()];
      return t ? k + '→' + t : k;
    });
    return {
      ignored: bad,
      warn: '以下字段不认识、本次**没有写入**：' + shown.join('、') +
        '。请求返回 ok 只代表这个 op 执行了，不代表这些字段存进去了。' +
        '可用字段见 GET /api/ai/todo/write；最常错的两组：due/deadline→date，priority/desc→prio/note。'
    };
  }
  /** add 能收的全部键 = 业务字段 + 控制键 */
  const AI_WRITE_ADD_KEYS = AI_WRITE_FIELDS.concat(AI_WRITE_CTRL);
  /** edit 同理，但它自己就不接受 text/append，多露一个会误导 */
  const AI_WRITE_EDIT_KEYS = AI_WRITE_FIELDS.concat(['action', 'id', '_id', 'clientId']);

  /* ---------- 目标动作（2026-11-01 加） ----------
   *
   * 起因：动作白名单原来只有事项级动作，所以用户设想的
   * 「先让 AI 建目标，再按目标拆一系列阶段事项」这条链是**断的** ——
   * AI 能读目标表、能给事项填 goalId、能排 goalSort，但建不了目标。
   * 每次讨论完只能他自己去网页上点「新建目标」，那条链就没人走。
   *
   * ⚠️ 用 `goal_` 前缀，不用 {action:'goal', op:'add'}：aiWriteOne 是按
   *    action 单层分派的，嵌套 op 会让「未知 action」的报错变成两层，
   *    AI 打错字时更难自查。
   * ⚠️ 目标名字段叫 name，不叫 title —— title 在事项里是标题，
   *    同名不同义最容易被 AI 自动脑补错。
   */
  const AI_GOAL_FIELDS = ['name', 'role', 'deadline', 'why', 'parentId', 'status'];
  const AI_GOAL_ADD_KEYS = AI_GOAL_FIELDS.concat(['action', 'items', 'clientId']);
  const AI_GOAL_EDIT_KEYS = AI_GOAL_FIELDS.concat(['action', 'id', '_id']);
  /* 一次能带多少阶段事项。太大会撞云函数超时（每条都是一次写库），
     太小又逼 AI 分好几轮。40 条够拆完一个季度的计划。 */
  const AI_GOAL_MAX_ITEMS = 40;

  /** 把 wrUnknown 的结果并进返回体 —— 两边都有 warn 时不能互相覆盖 */
  function wrMerge(out, unk) {
    if (!unk) return out;
    if (unk.warn) out.warn = out.warn ? (out.warn + ' ' + unk.warn) : unk.warn;
    if (unk.ignored) out.ignored = unk.ignored;
    return out;
  }

  /** 单个 op 的执行结果统一成 { ok, ... } —— 批量里某条失败不该拖垮整批 */
  function wrOk(extra) { return Object.assign({ ok: true }, extra || {}); }
  function wrBad(msg, code) { return { ok: false, code: code || 400, msg: msg }; }

  /**
   * AI 侧严格校验（2026-11-01 加）。
   *
   * 起因（端到端审计实测，不是推测）：
   *   AI 传 date:'2026/11/05' → 接口回 200 + ok:true，落库 date=''（被 ymd 静默清空）。
   *   AI 以为排上了，网页上那条却躺在收集箱里 —— 而且**没有任何提示**。
   *   repeat 同理：写 'everyday' 被静默降级成 none，AI 以为建了每天重复，
   *   实际只是一条普通事项。status 也一样。
   *   「静默降级成默认值」比直接报错危险得多：报错 AI 会改，静默它只会以为成功。
   *
   * ★ 只作用于 AI 写接口。itemSanitize 保持宽松 —— 网页端传的是结构化控件值，
   *   格式本来就对，共用严格校验只会在边界上误伤正常写入。
   *
   * @returns '' 表示没问题；非空是可直接回给 AI 的错误文案
   */
  function aiStrictFields(b) {
    const has = function (k) { return Object.prototype.hasOwnProperty.call(b, k); };
    if (has('date')) {
      const d = str(b.date, 10);
      if (d && ymd(d) !== d) {
        return 'date 必须是 YYYY-MM-DD，收到「' + str(b.date, 40) + '」。' +
          '不要用 2026/11/05、11-05 这类写法；确实不排期就传空串。';
      }
    }
    if (has('time')) {
      const t = str(b.time, 5);
      if (t && hhmm(t) !== t) {
        return 'time 必须是 HH:mm（小时补零，如 09:00），收到「' + str(b.time, 40) + '」。';
      }
    }
    if (has('repeat')) {
      const r = str(b.repeat, 12).toLowerCase();
      if (r && REPEATS.indexOf(r) < 0) {
        return 'repeat 只能是 ' + REPEATS.join(' / ') + '，收到「' + str(b.repeat, 40) + '」。' +
          '只是「今天做一件事」就别传 repeat（等价于 none）。';
      }
    }
    if (has('status')) {
      const s = str(b.status, 12).toLowerCase();
      if (s && STATUSES.indexOf(s) < 0) {
        return 'status 只能是 ' + STATUSES.join(' / ') + '，收到「' + str(b.status, 40) + '」。';
      }
      /* 建的时候就 dropped = 造一条列表里永远看不见的东西（网页没有回收站）。
         审计里这一条是真实可以写成功的，必须堵掉。 */
      if (s === 'dropped') {
        return '不要直接写 status=dropped：那会造出一条网页上看不见的事项。' +
          '要删用 action=delete（软删，能 restore）。';
      }
    }
    return '';
  }

  /**
   * 「这条是重复规则，但今天不触发」→ 必须在返回里说清楚（2026-11-01 加）。
   *
   * 审计结论：母版（repeat≠none 且不是实例）不出现在网页待办列表里 —— 这是设计，
   * 否则同一天会出现「母版 + 实例」两条同名。但网页上用 templates 只做「这条从哪来」的
   * 查表，**没有渲染母版的地方**。于是「起始日在未来的规则」「每周但今天不是那天」
   * 这类规则，建完之后网页上**一点痕迹都没有**，用户既看不到也删不掉，
   * 只能等它自己到期冒出来 —— 这正是「每日刷题删不掉」的镜像版本。
   *
   * 根治要给网页加「重复规则」管理入口；在那之前，至少每一步都让 AI 知道这件事，
   * 由它当场告诉用户「这条现在看不见」。
   */
  function repeatVisibilityWarn(doc) {
    if (!doc || !doc.repeat || doc.repeat === 'none') return null;
    if (doc.instanceOf) return null;
    if (repeatHit(doc, shToday(0))) return null;
    return {
      warn: '★ 这是**重复规则（母版）**，但今天不会生成实例（频率 ' + doc.repeat +
        '，开始日 ' + (doc.date || '未设') + '）。母版本身不进待办列表，' +
        '所以**网页上现在完全看不到它**，要等到下一个触发日才会以「当天那一条」出现。' +
        '如果你要的是「今天就要做的一件普通事」，请 action=delete id=' + doc._id +
        ' 删掉它，再不带 repeat 重建。'
    };
  }

  /* 动作白名单。★ 必须先于「要 id」校验 —— 否则 AI 打错动作名时收到的是
     「缺少 id」这种驴唇不对马嘴的报错，它会去补 id 而不是改动作，白转两轮。 */
  const AI_WRITE_VERBS = ['add', 'create', 'edit', 'update', 'done', 'undone',
    'undo', 'note', 'delete', 'archive', 'restore',
    /* 目标层（2026-11-01 加） */
    'goal_add', 'goal_create', 'goal_edit', 'goal_update',
    'goal_archive', 'goal_restore', 'goal_delete'];

  const AI_VERB_HINT = '可用：add / edit / done / undone / note / delete / restore，' +
    '以及目标层的 goal_add / goal_edit / goal_archive / goal_restore / goal_delete。';

  /**
   * 一条 op
   * @param {object} b      op 本体
   * @param {object} quote  上下文 { clientId, now }
   */
  async function aiWriteOne(b, quote) {
    const action = str(b.action, 20).toLowerCase();
    if (!action) return wrBad('缺少 action');
    if (AI_WRITE_VERBS.indexOf(action) < 0) {
      return wrBad('未知 action：' + action + '（' + AI_VERB_HINT + '）');
    }
    /* 未知字段提醒。只有 add / edit 需要：done / note / delete 本来就只收 id（+text），
       顺手带上别的键多半是同一个提示词模板里复制过来的，提醒一下没坏处但不该报错。 */
    let unk = null;

    /* ================= 目标层 ================= */

    /* ---------- 建目标（可顺带把阶段事项一起拆好） ---------- */
    if (action === 'goal_add' || action === 'goal_create') {
      unk = wrUnknown(b, AI_GOAL_ADD_KEYS);
      const s = goalSanitize(b, false);
      if (s.error) return wrBad(s.error);
      /* status=dropped 的目标：aiTodo 概览把它过滤掉、网页却当正常目标卡显示 ——
         两边不一致，AI 下次会「忘了」这个目标还在。所以建目标一律 active，
         要收起来用 goal_archive（可逆、可见），真删用 goal_delete。 */
      if (s.value.status === 'dropped') {
        return wrBad('建目标不要用 status=dropped：它会从 AI 的目标表里消失，' +
          '网页上却还挂着一张正常卡片。想让它从列表里收起来用 goal_archive，真要删用 goal_delete。');
      }

      /* ★ 先校验 items 规模，再建目标。反过来的话会留下一个空壳目标：
         目标建成、事项因为超限一条没建，而返回里还写着 created:true。 */
      const arr = Array.isArray(b.items) ? b.items : [];
      if (arr.length > AI_GOAL_MAX_ITEMS) {
        return wrBad('items 最多 ' + AI_GOAL_MAX_ITEMS + ' 条，本次 ' + arr.length +
          ' 条，目标**没有**建。请拆成多次：先 goal_add 只建目标，再批量 add 事项并填 goalId。');
      }

      /* 父目标：只有根目标能当上级（树深固定 2，天然不可能成环） */
      if (s.value.parentId) {
        const p = await getDoc(COLL_GOALS, s.value.parentId);
        if (!p) {
          return wrBad('父目标不存在：' + s.value.parentId +
            '。先 GET /api/ai/todo?format=md 看一眼现有目标清单。');
        }
        if ((p.role || 'root') !== 'root') {
          return wrBad('只有根目标能当上级：「' + p.name + '」的角色是 ' +
            (GOAL_ROLE_CN[p.role] || p.role) + '。');
        }
        /* ⚠️ 判「有没有显式写 role」，不能用 s.value.role === 'root' 判 ——
           goalSanitize 在没传 role 时会默认填 root，那样「省略 role 建子目标」
           会被自己的校验拦下，而错误信息又叫你「省略 role」，等于死结。
           （2026-11-01 写第一版时就踩了这个，自检第一轮才暴露。） */
        const roleGiven = Object.prototype.hasOwnProperty.call(b, 'role');
        if (roleGiven && s.value.role === 'root') {
          return wrBad('role=root 和 parentId 不能同时给（根目标不挂上级）。' +
            '要建子目标请省略 role，或写 role=path。');
        }
        /* 挂了父就不再是根 */
        s.value.role = 'path';
      }

      /* 查重：完全同名 → 不建，把现有的 id 返给 AI */
      const dup = await goalFindByName(s.value.name);
      if (dup.exact.length) {
        const g = dup.exact[0];
        const extra = dup.exact.length > 1
          ? '（另外还有 ' + (dup.exact.length - 1) + ' 个同名目标，建议用 goal_delete 清掉多余的）'
          : '';
        return wrOk(wrMerge({
          action: 'goal_add', existed: true, created: false,
          id: g._id, name: g.name, role: g.role || 'root', status: g.status || 'active',
          hint: '已有同名目标「' + g.name + '」（id=' + g._id + '），本次**没有新建**。' +
            '要给它挂事项，把 goalId 写成这个 id；确实要另建一个，请换一个能区分的名字。' + extra +
            ((g.status || 'active') !== 'active'
              ? ' ⚠️ 它现在是 ' + g.status + ' 状态（不在目标列表里），要重新启用先 goal_restore。'
              : '')
        }, unk));
      }

      const doc = Object.assign({}, s.value, {
        _id: newId('g'), createdAt: quote.now, updatedAt: quote.now
      });
      try {
        await db.collection(COLL_GOALS).add(doc);
      } catch (err) {
        const m = String(err && err.message || err);
        if (/duplicate|already exists|重复/i.test(m)) return wrBad('目标 id 冲突，请重试', 409);
        return wrBad('建目标失败：' + m, 500);
      }

      /* 顺着把阶段事项拆好：goalSort 自动 1..N。
         递归调 aiWriteOne 而不是在这里再写一遍落库 ——
         字段校验、幂等键、未知字段提示、日期格式告警全在那边，抄一遍必然漏。 */
      const made = [], failedItems = [];
      for (let i = 0; i < arr.length; i++) {
        const raw = arr[i];
        if (!raw || typeof raw !== 'object') {
          failedItems.push({ index: i, msg: '不是对象' });
          continue;
        }
        const one = Object.assign({}, raw, {
          action: 'add', goalId: doc._id, goalSort: i + 1
        });
        let r;
        try { r = await aiWriteOne(one, quote); }
        catch (e) { r = wrBad('执行异常：' + String(e && e.message || e), 500); }
        if (r.ok) {
          made.push({ index: i, id: r.id, title: r.title, date: r.date || '',
            existed: !!r.existed });
        } else {
          failedItems.push({ index: i, msg: r.msg, code: r.code || 400 });
        }
      }

      const out = {
        action: 'goal_add', created: true, id: doc._id, name: doc.name,
        role: doc.role, deadline: doc.deadline || '',
        items: made, itemsFailed: failedItems
      };
      /* 近似名只警告不拦（硬拦会让 AI 改名绕过，加个年份前缀就"通过"了）。
         但必须说清怎么收场，否则警告等于没说。 */
      if (dup.similar.length) {
        out.similar = dup.similar.map(function (g) { return { id: g._id, name: g.name }; });
        out.warn = '有 ' + dup.similar.length + ' 个名字接近的已有目标：' +
          out.similar.map(function (g) { return '「' + g.name + '」(' + g.id + ')'; }).join('、') +
          '。如果其实是同一件事，请 goal_delete id=' + doc._id +
          ' 并把新事项改挂到那个 id 上；确实不同就忽略这句。';
      }
      if (failedItems.length) {
        out.warn = (out.warn ? out.warn + ' ' : '') + '目标建好了，但有 ' +
          failedItems.length + ' 条事项没建成（见 itemsFailed）。目标本身是好的，' +
          '补建事项时记得填 goalId=' + doc._id + '。';
      }
      return wrOk(wrMerge(out, unk));
    }

    /* ---------- 改目标 ---------- */
    if (action === 'goal_edit' || action === 'goal_update') {
      unk = wrUnknown(b, AI_GOAL_EDIT_KEYS);
      const gid = str(b.id || b._id, 60);
      if (!gid) return wrBad('缺少 id');
      const cur = await getDoc(COLL_GOALS, gid);
      if (!cur) return wrBad('目标不存在：' + gid, 404);
      const s = goalSanitize(b, true);
      if (s.error) return wrBad(s.error);
      if (s.value.status === 'dropped') {
        return wrBad('不要把目标改成 status=dropped（会从 AI 的目标表里消失，网页上却还显示）。' +
          '要收起来用 goal_archive，要真删用 goal_delete。');
      }
      if (!Object.keys(s.value).length) {
        return wrBad('没有任何可改字段（可用：' + AI_GOAL_FIELDS.join(' / ') + '）' +
          (unk ? '。' + unk.warn : ''));
      }
      /* 改名必须查重。破坏力比新建更大：新建重了是两张卡能看见，
         改名重了是两张一模一样的卡，挂在上面的东西再也分不清谁是谁。 */
      if (s.value.name && s.value.name !== cur.name) {
        const dup = await goalFindByName(s.value.name);
        const other = dup.exact.filter(function (g) { return g._id !== gid; });
        if (other.length) {
          return wrBad('已有同名目标「' + other[0].name + '」（id=' + other[0]._id + '），改名会撞车。');
        }
      }
      const nextRole = Object.prototype.hasOwnProperty.call(s.value, 'role')
        ? s.value.role : (cur.role || 'root');
      const nextParent = Object.prototype.hasOwnProperty.call(s.value, 'parentId')
        ? s.value.parentId : (cur.parentId || '');
      if (nextRole === 'root' && nextParent) {
        return wrBad('role=root 和 parentId 不能同时成立（根目标不挂上级）。' +
          '要变成子目标请把 role 改成 path，或把 parentId 清空。');
      }
      if (nextParent) {
        if (nextParent === gid) return wrBad('目标不能挂在自己下面');
        const p = await getDoc(COLL_GOALS, nextParent);
        if (!p) return wrBad('父目标不存在：' + nextParent);
        if ((p.role || 'root') !== 'root') {
          return wrBad('只有根目标能当上级：「' + p.name + '」是 ' +
            (GOAL_ROLE_CN[p.role] || p.role) + '。');
        }
      }
      try {
        await db.collection(COLL_GOALS).doc(gid)
          .update(patchSet(Object.assign({}, s.value, { updatedAt: quote.now })));
      } catch (err) {
        return wrBad('改目标失败：' + String(err && err.message || err), 500);
      }
      return wrOk(wrMerge({
        action: 'goal_edit', id: gid, name: s.value.name || cur.name,
        changed: Object.keys(s.value)
      }, unk));
    }

    /* ---------- 归档 / 取消归档 ---------- */
    if (action === 'goal_archive' || action === 'goal_restore') {
      const gid = str(b.id || b._id, 60);
      if (!gid) return wrBad('缺少 id');
      const cur = await getDoc(COLL_GOALS, gid);
      if (!cur) return wrBad('目标不存在：' + gid, 404);
      /* archive 和 done 是两件事：done 是事项全做完（能算出来，也可撤销），
         archived 是不想再看见（人工决定，跟做没做完无关）。别混。 */
      const to = action === 'goal_archive' ? 'archived' : 'active';
      if ((cur.status || 'active') === to) {
        return wrOk({ action: action, id: gid, name: cur.name, already: true, status: to });
      }
      try {
        await db.collection(COLL_GOALS).doc(gid)
          .update(patchSet({ status: to, updatedAt: quote.now }));
      } catch (err) {
        return wrBad('改状态失败：' + String(err && err.message || err), 500);
      }
      return wrOk({ action: action, id: gid, name: cur.name, status: to });
    }

    /* ---------- 删目标 ---------- */
    if (action === 'goal_delete') {
      const gid = str(b.id || b._id, 60);
      if (!gid) return wrBad('缺少 id');
      const cur = await getDoc(COLL_GOALS, gid);
      if (!cur) return wrBad('目标不存在：' + gid, 404);
      let det;
      try { det = await goalRemoveAndDetach(gid); }
      catch (err) { return wrBad('删目标失败：' + String(err && err.message || err), 500); }
      return wrOk(Object.assign({
        action: 'goal_delete', id: gid, name: cur.name
      }, det, {
        note: '目标删了，挂在它上面的事项**一条都没删**（只是不再属于任何目标），' +
          '子目标也还在、已变成独立根目标。以后只想让它从列表里消失、不想拆掉关系，' +
          '用 goal_archive。'
      }));
    }

    /* ================= 事项层 ================= */

    /* ---------- 新增 ---------- */
    if (action === 'add' || action === 'create') {
      unk = wrUnknown(b, AI_WRITE_ADD_KEYS);
      const strictAdd = aiStrictFields(b);
      if (strictAdd) return wrBad(strictAdd);
      /* 清单名英文别名折回中文 —— **只对 AI 生效**。
         网页那条路不能折：清单改名是自由文本，用户真把清单叫 work 时，
         偷偷改成「工作」等于篡改他的数据。 */
      const bAdd = Object.assign({}, b);
      if (Object.prototype.hasOwnProperty.call(bAdd, 'list')) bAdd.list = listNormalize(bAdd.list);
      const s = itemSanitize(bAdd, false);
      if (s.error) return wrBad(s.error);
      /* goalId 必须指向真实目标：写一个不存在的 id，事项会在列表里正常显示、
         却永远进不了任何目标卡 —— 属于「看起来没坏、其实挂空了」的脏数据。 */
      if (s.value.goalId) {
        const g = await getDoc(COLL_GOALS, s.value.goalId);
        if (!g) {
          return wrBad('goalId 指向的目标不存在：' + s.value.goalId +
            '。先 GET /api/ai/todo?format=md 看一眼「## 目标」表里的 id；' +
            '不挂目标就把 goalId 留空（这是正常状态）。');
        }
      }

      /* 幂等键：AI 重试同一条时不该写出两份。
         用 clientId 拼出确定的 _id，靠「文档已存在」天然去重。 */
      const cid = str(b.clientId, 60).replace(/[^A-Za-z0-9_-]/g, '');
      const id = str(b._id, 60) || (cid ? 'ai_' + cid : newId('ai'));
      const exist = await getDoc(COLL_ITEMS, id);
      if (exist) {
        return wrOk(Object.assign({ id: id, existed: true, action: action,
          hint: '同 id 已存在，本次没有覆盖。要改它请用 action=edit。' }, unk || {}));
      }

      const doc = Object.assign({}, s.value, {
        _id: id,
        src: 'ai',                 // ← 覆盖 itemSanitize 默认的 'web'，这是审计入口
        aiAt: quote.now,
        clientId: cid,
        doneAt: '',
        createdAt: quote.now,
        updatedAt: quote.now
      });
      if (doc.status === 'done') doc.doneAt = quote.now;
      /* 日期没给就不塞今天：默认落「收件箱（未排期）」比乱塞今天安全 ——
         塞进今天会直接把今天的列表冲乱，且 AI 很难预知用户今天已排了什么。 */
      try {
        await db.collection(COLL_ITEMS).add(doc);
      } catch (err) {
        const m = String(err && err.message || err);
        if (/duplicate|already exists|重复/i.test(m)) {
          return wrOk(Object.assign({ id: id, existed: true, action: action }, unk || {}));
        }
        return wrBad('写入失败：' + m, 500);
      }
      return wrOk(wrMerge(wrMerge({
        id: id, action: action, title: doc.title, date: doc.date || '',
        list: doc.list, status: doc.status, repeat: doc.repeat || 'none'
      }, unk), repeatVisibilityWarn(doc)));
    }

    /* ---------- 以下都要 id ---------- */
    const id = str(b.id || b._id, 60);
    if (!id) return wrBad('缺少 id');
    const cur = await getDoc(COLL_ITEMS, id);
    if (!cur) return wrBad('事项不存在或已删除：' + id, 404);

    const patch = { updatedAt: quote.now, aiAt: quote.now };

    /* ---------- 改字段 ---------- */
    if (action === 'edit' || action === 'update') {
      unk = wrUnknown(b, AI_WRITE_EDIT_KEYS);
      const strictEdit = aiStrictFields(b);
      if (strictEdit) return wrBad(strictEdit);
      const picked = {};
      let any = false;
      AI_WRITE_FIELDS.forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(b, k)) { picked[k] = b[k]; any = true; }
      });
      if (!any) {
        return wrBad('没有任何可改字段（可用：' + AI_WRITE_FIELDS.join(' / ') + '）' +
          (unk ? '。' + unk.warn : ''));
      }
      if (Object.prototype.hasOwnProperty.call(picked, 'list')) picked.list = listNormalize(picked.list);
      const s = itemSanitize(picked, true);
      if (s.error) return wrBad(s.error);
      /* 改 goalId 同样要指到真实目标（传空串 = 摘下来，合法） */
      if (s.value.goalId) {
        const g = await getDoc(COLL_GOALS, s.value.goalId);
        if (!g) {
          return wrBad('goalId 指向的目标不存在：' + s.value.goalId +
            '。要把它从目标上摘下来请传空串 goalId:""。');
        }
      }
      Object.assign(patch, s.value);
      if (Object.prototype.hasOwnProperty.call(s.value, 'status')) {
        if (s.value.status === 'done' && cur.status !== 'done') patch.doneAt = quote.now;
        if (s.value.status !== 'done') patch.doneAt = '';
      }
    }
    /* ---------- 打勾 / 取消 ---------- */
    else if (action === 'done') {
      if (cur.status === 'done') return wrOk({ id: id, action: 'done', already: true, status: 'done' });
      patch.status = 'done'; patch.doneAt = quote.now;
    }
    else if (action === 'undone' || action === 'undo') {
      if (cur.status !== 'done') return wrOk({ id: id, action: 'undone', already: true, status: cur.status });
      patch.status = 'todo'; patch.doneAt = '';
    }
    /* ---------- 写备注（支持追加，这是「往今天那条记录里补一句」的主路径） ---------- */
    else if (action === 'note') {
      /* ⚠️ 这里**不能**用 str(…, MAX_NOTE)：那会在校验之前就悄悄截断，
         等于「正文写超了不报错、后半段凭空消失」。必须先拿原始长度判，再落库。 */
      const raw = String((b.text == null ? b.note : b.text) || '').trim();
      if (!raw) return wrBad('缺少 text');
      if (raw.length > MAX_NOTE) {
        return wrBad('text 本身超长（' + raw.length + ' > ' + MAX_NOTE + ' 字符），请拆成多次 append。');
      }
      const old = cur.note || '';
      const next = asBool(b.append) && old ? (old + '\n\n' + raw) : raw;
      if (next.length > MAX_NOTE) {
        return wrBad('追加后会超长（' + next.length + ' > ' + MAX_NOTE + '），本次没有写入。' +
          '要么精简旧正文，要么用不带 append 的 note 整段覆盖。');
      }
      patch.note = next;
    }
    /* ---------- 软删（用户 2026-10-28 定：AI 可以删，但只软删，能恢复） ---------- */
    else if (action === 'delete' || action === 'archive') {
      if (cur.status === 'dropped') return wrOk({ id: id, action: 'delete', already: true, status: 'dropped' });
      patch.status = 'dropped';
      patch.droppedAt = quote.now;
      patch.droppedBy = 'ai';
    }
    else if (action === 'restore') {
      patch.status = 'todo'; patch.doneAt = ''; patch.droppedAt = ''; patch.droppedBy = '';
    }
    else {
      return wrBad('未知 action：' + action + '（' + AI_VERB_HINT + '）');
    }

    try {
      /* AI 也可以改 remind（AI_WRITE_FIELDS 里有），同样必须整体替换，
         否则撞上库里 remind:null 会 500。见 patchSet 注释。 */
      await db.collection(COLL_ITEMS).doc(id).update(patchSet(patch));
    } catch (err) {
      return wrBad('写入失败：' + String(err && err.message || err), 500);
    }
    /* 备注历史（2026-10-31）：edit 里带了 note、或显式 action=note，都走这里。
       byClient 用 AI 自报的 clientId —— 这是单密码体系下能拿到的唯一「谁」的线索，
       能区分「哪一次 AI 会话改的」，比笼统一个 ai 有用。 */
    if (Object.prototype.hasOwnProperty.call(patch, 'note')) {
      await noteHistoryAdd(id, cur.note, patch.note, {
        title: cur.title, by: 'ai', at: quote.now, byClient: str(b.clientId, 60)
      });
    }
    const out = { id: id, action: action, title: cur.title };
    if (patch.status) out.status = patch.status;
    if (patch.date !== undefined) out.date = patch.date;
    if (patch.note !== undefined) out.noteLen = patch.note.length;
    /* 改完之后如果成了「今天不触发的规则」，同样要当场说清网页上看不见 */
    return wrOk(wrMerge(wrMerge(out, unk),
      (action === 'edit' || action === 'update')
        ? repeatVisibilityWarn(Object.assign({}, cur, patch))
        : null));
  }

  /**
   * 写接口的自描述（2026-10-28 加）。
   *
   * 起因：用户把接口丢给别的 AI，对方「小心翼翼地探测半天」。除了未知字段静默丢弃
   * 之外，还有一个更基础的问题 —— GET 打过来只回一句「请使用 POST」，
   * 拿不到任何字段信息，只能靠猜。
   *
   * 所以这里让接口自己讲清楚：动作、字段、子结构、返回形状、常见报错。
   * 有了它，**不给文档 AI 也能自己学会**；文档退化成给人看的速查表。
   * 只读不写，拿写 token 调，不消耗也不改任何数据。
   */
  function aiWriteSpec(q, f) {
    const F = [
      { k: 'title', t: 'string', lim: '≤' + MAX_TITLE + ' 字', need: 'add 必填',
        d: '标题。空串直接报错「标题不能为空」。' },
      { k: 'note', t: 'markdown', lim: '≤' + MAX_NOTE + ' 字', need: '否',
        d: '备注正文。超长报错、不会截断；要分段写用 action=note + append。' +
          '每次改动都会自动记一条历史（见 readBack 的 &history=1）。' },
      { k: 'list', t: 'string', lim: '≤20 字', need: '否',
        d: '清单名，用中文原名：收集箱 / 工作 / 生活 / 学习。不传默认「收集箱」。' +
          '传英文 inbox/work/life/study 会被自动折回对应中文（2026-11-01 起），' +
          '但**别依赖它** —— 其它英文名照样会造出一个网页上莫名多出来的清单。' },
      { k: 'tags', t: 'string[]', lim: '≤' + MAX_TAGS + ' 个，每个 ≤' + MAX_TAG + ' 字', need: '否',
        d: '标签，自动去重。' },
      { k: 'important', t: 'boolean', lim: '', need: '否', d: '四象限的「重要」轴。' },
      { k: 'urgent', t: 'boolean', lim: '', need: '否', d: '四象限的「紧急」轴。' },
      { k: 'prio', t: 'number', lim: '0–3', need: '否',
        d: '优先级 P0–P3，不传默认 2。超范围夹到边界、不报错。' },
      { k: 'status', t: 'string', lim: STATUSES.join(' / '), need: '否',
        d: '不传默认 todo。⚠️ 写 dropped 会直接**报错**（网页没有回收站，' +
          '建一条 dropped = 造一条谁都看不见的东西）。要删用 action=delete。' },
      { k: 'date', t: 'string', lim: 'YYYY-MM-DD', need: '否',
        d: '哪天做。不传 = 收件箱（未排期）。⚠️ 格式不对会**直接报错**（2026-11-01 起），' +
          '不再静默清空 —— 静默清空会让 AI 以为排上了、实际躺在收件箱。' },
      { k: 'time', t: 'string', lim: 'HH:MM', need: '否',
        d: '几点，必须补零（09:00）。格式不对直接报错。' },
      { k: 'estimate', t: 'number', lim: '0–' + MAX_ESTIMATE, need: '否', d: '预计分钟数。' },
      { k: 'span', t: 'number', lim: '1–365', need: '否', d: '占几天（时间线画长条用），不传 1。' },
      { k: 'repeat', t: 'string', lim: REPEATS.join(' / '), need: '否',
        d: '重复规则，只认 ' + REPEATS.join(' / ') + '，别的值直接报错。' +
          '⚠️ 写 none 以外 = 建一条**母版**：系统每天自动生成当天实例，' +
          '母版本身不进待办列表、不算件数，**网页上也没有管理母版的页面**；' +
          '如果今天不触发（起始日在未来 / 每周但今天不是那天），网页上完全看不到它。' +
          '只是「今天要做一件事」就**不要**设 repeat。' },
      { k: 'subs', t: 'object[]', lim: '≤' + MAX_SUBS + ' 项', need: '否',
        d: '子任务：[{title, min, days, done}]，min 是分钟数。加总即实际耗时。' },
      { k: 'remind', t: 'object', lim: 'offsets ≤8 个', need: '否',
        d: '提醒：{mode, anchor, offsets}。offsets 单位分钟、负数=提前，anchor 是 "YYYY-MM-DD HH:MM"。' },
      { k: 'goalId', t: 'string', lim: '目标 id', need: '否',
        d: '★ 挂到哪个目标上，填 overview.goals 里的 id（形如 g_xxx）。' +
          '留空 = 不挂目标（这是**正常**状态，不是缺字段）。' },
      { k: 'goalSort', t: 'number', lim: '0–9999', need: '否',
        d: '在这个目标内的执行顺序，从 1 起。0 = 没排过（按日期排）。' +
          '⚠️ 和 sort 是两个维度：sort 是列表里的通用排序，goalSort 是阶段顺序，别混。' },
      { k: 'goal', t: 'string', lim: '≤80 字', need: '否',
        d: '⚠️ **历史遗留字段，不要用**。它是早年 AI 随手填的自由文本，前端从来不显示，' +
          '只会在目标页堆成「还没挂到目标的旧标签」。要挂目标请用 goalId。' },
      { k: 'link', t: 'string', lim: '≤500 字', need: '否',
        d: '外部链接（文档 / WPS 地址等）。**必须是 http:// 或 https:// 开头**——' +
          '别的形式会被存下来但网页上不给点（防止 javascript: 这类能执行的东西）。' +
          '2026-11-01 起网页详情面板会把它渲染成可点链接，所以可以如实告诉用户' +
          '「链接已经加上了」。' },
      { k: 'sort', t: 'number', lim: '', need: '否', d: '列表内手动排序值，不传 0。' }
    ];
    const A = [
      { a: 'add', need: 'title', d: '新建。带 clientId 则幂等：同 clientId 重试不会写出两条，返回 existed:true。' },
      { a: 'edit', need: 'id + 至少一个字段', d: '改字段。只改传了的，没传的保持原值。传空串可清空 date/note。' },
      { a: 'done', need: 'id', d: '打勾。幂等，已完成的再打返回 already:true。' },
      { a: 'undone', need: 'id', d: '取消打勾（别名 undo）。' },
      { a: 'note', need: 'id + text', d: '写备注。不带 append = 整段覆盖；append:true = 追加到末尾（空行分隔）。' },
      { a: 'delete', need: 'id', d: '软删：status 变 dropped，列表里消失但数据还在，能 restore（别名 archive）。' },
      { a: 'restore', need: 'id', d: '恢复软删的，status 回 todo。' }
    ];

    /* 目标动作（2026-11-01 加）。和事项动作分开列，是因为两者的
       「必须有什么」完全不同 —— 目标要 name，事项要 title，
       混在一张表里 AI 极容易写成 goal_add + title。 */
    const AG = [
      { a: 'goal_add', need: 'name', d: '建目标。**带 items 数组可以一次把阶段事项一起建好**，' +
        '并自动给每条填 goalSort = 1、2、3…（顺序就是数组顺序）。' +
        '同名目标已存在时不新建，返回 existed:true 和那个目标的 id。' },
      { a: 'goal_edit', need: 'id + 至少一个字段', d: '改目标。改名也会查重（撞名直接报错）。' },
      { a: 'goal_archive', need: 'id', d: '归档：从目标列表里收起来，关系都还在，可 goal_restore 撤回。' },
      { a: 'goal_restore', need: 'id', d: '取消归档，status 回 active。' },
      { a: 'goal_delete', need: 'id', d: '真删目标。⚠️ 挂在它上面的事项**一条都不删**，只是不再属于任何目标；' +
        '子目标也不删，会变成独立根目标。只想让它消失就用 goal_archive。' }
    ];

    const FG = [
      { k: 'name', t: 'string', lim: '≤' + MAX_GOAL_NAME + ' 字', need: '必填',
        d: '目标名。⚠️ **不是 title** —— title 是事项标题，目标用 name。' },
      { k: 'role', t: 'string', lim: GOAL_ROLES.join(' / '), need: '否',
        d: '不传默认 root。root＝方向本身（可能永远不完成）；' +
          'path＝达成一条就够（多条路径是**三选一**，不是都要做）；' +
          'enabler＝不是路径，但抬高所有路径的成功率（比如「先补个计算机本科学历」）。' },
      { k: 'why', t: 'string', lim: '≤' + MAX_GOAL_WHY + ' 字', need: '否',
        d: '这个目标为了什么。建议写 —— 三个月后没人记得当初为什么建它。' },
      { k: 'deadline', t: 'string', lim: 'YYYY-MM-DD', need: '否', d: '截止日（可选）。' },
      { k: 'parentId', t: 'string', lim: '目标 id', need: '否',
        d: '父目标。⚠️ 只有 role=root 的目标能当上级；给了 parentId 就不能再写 role=root。' },
      { k: 'status', t: 'string', lim: GOAL_STATES.join(' / '), need: '否',
        d: '不传默认 active。归档用 goal_archive，别直接写 archived；' +
          '⚠️ 写 dropped 会**直接报错** —— 它会从 AI 的目标表里消失，网页上却还挂着一张正常卡片，' +
          '两边对不上。要收起来用 goal_archive，要真删用 goal_delete。' },
      { k: 'items', t: 'object[]', lim: '≤' + AI_GOAL_MAX_ITEMS + ' 条，仅 goal_add', need: '否',
        d: '顺带建的事项，每条就是 add 的字段（title/date/list/note…）。' +
          'goalId 和 goalSort 由服务端填，**不要自己写** —— 写了也会被覆盖。' }
    ];

    const spec = {
      endpoint: '/api/ai/todo/write',
      method: 'POST',
      auth: '需要**写 token**（云开发 todo_writetoken/ai）。它和只读 token 不通用：' +
        '拿只读 token 打这里一律 401，反之亦然。',
      body: '单条：{action, ...字段}；批量：{ops:[{action,...}, ...]}，一次最多 ' + AI_WRITE_MAX_OPS + ' 个。',
      response: '每个 op 一条结果：{ok, index, id, action, ...}。**部分失败也是 HTTP 200**，' +
        '看 results[].ok 判断哪条成了。整批不合法才 400。',
      actions: A,
      fields: F,
      /* 目标层（2026-11-01 加）单列，不和事项混在一张表里 */
      goalActions: AG,
      goalFields: FG,
      unknownFields: '不认识的字段会被忽略，但结果里带 ignored[] 和 warn 告诉你哪些没写进去。' +
        '最常错：due/deadline→date，priority→prio，desc/description→note，tag→tags，category→list。',
      caveats: [
        'date / time / repeat / status 格式不合法时**直接报错**（2026-11-01 起不再静默回落），' +
          '报错文案里写了正确格式。写完仍建议用 GET /api/ai/todo?id=<id> 读回来核对。',
        '不传 date 会落「收件箱」，不会自动塞今天。',
        'repeat 不等于 none 会生成母版，母版不进待办列表、不计入今天的件数。',
        'delete 是软删，没有硬删接口。',
        '改 note 会自动留一条历史（谁/何时/改前改后片段），每条事项只留最近 20 条、' +
          '片段最多 400 字 —— 它是「找回被改掉的那句话」用的，**不是版本库**，' +
          '别指望靠它恢复整段历史正文。',
        /* ---- 目标层（2026-11-01 加）的二条硬规矩 ---- */
        '★ 建目标之前先 GET /api/ai/todo?format=md 看一眼「## 目标」那段的现有清单。' +
          '已经有同义的（名字差不多、或压根就是同一件事的两种叫法）就**用那个 id**，不要新建。' +
          '库里已经有一例：「省考参考」和「2027省考备考」并存，最急的 3 条挂在没人看的那一边。' +
          '完全同名会被拦下并返回 existed:true + 现有 id；名字接近的**只警告不拦** —— ' +
          '所以看到 warn 里的 similar 一定要自己判断，别当没看见。',
        '★ 目标是可选层，不是每条事都得挂。洗车、剪头发这类「为了什么」说不清的事就不要挂；' +
          '一旦变成必填，收集箱会变成无归属垃圾场，目标层只剩几张好看的废卡。',
        '★ 阶段事的先后用 goalSort 表达，**不要靠编日期来表达顺序**。' +
          '后一条依赖前一条、前一条没做完后面排不出时间，那就让 date 空着（落收集箱），' +
          'goalSort 照样能把 1、2、3 排出来。硬编日期等于假装知道哪天能开工。'
      ],
      examples: [
        {
          what: '新建一条今天下午的事',
          body: { action: 'add', title: '交土地征收报表', date: shToday(0), time: '15:00',
            list: '工作', important: true, urgent: true, prio: 0, tags: ['审计'] }
        },
        {
          what: '讨论完一次落三条（批量）',
          body: { ops: [
            { action: 'add', title: '整理审计整改材料', date: shToday(0), list: '工作' },
            { action: 'add', title: '核对 Word 与 Excel 源数据', date: shToday(0), list: '工作' },
            { action: 'add', title: '写本周周报', date: shToday(1), list: '工作', prio: 1 }
          ] }
        },
        {
          what: '往今天的「每日工作上报」后面补今天的实际内容',
          body: { action: 'note', id: '<先 GET /api/ai/todo?part=items&status=open 找到那条实例的 id>',
            text: '**工作已完成**\n- 城市大脑运行监测表更新', append: true }
        },
        {
          what: '★ 讨论完：建一个目标 + 一次把 4 条阶段事项拆好（顺序自动 1..4）',
          body: { action: 'goal_add', name: '2027 四川省考上岸', role: 'root',
            why: '要一份稳定养老的工作；英语专业只能报三不限，需先补计算机本科',
            deadline: '2027-12-31',
            items: [
              { title: '摸底：行测 + 申论各做一卷', date: shToday(1), list: '学习' },
              { title: '第 1 周：资料分析 + 判断推理方法', list: '学习' },
              { title: '第 2 周：言语 + 政治常识积累', list: '学习' },
              { title: '第 3 周：数量取舍 + 第一次计时模考', list: '学习' }
            ] },
          hint: '后三条故意不带 date —— 它们依赖前一条，前面的没做完后面排不出时间。' +
            '顺序由 goalSort 表达，不要为了「有顺序」硬编日期。'        },
        {
          what: '给已有目标补一条阶段事项（普通 add，只是多填 goalId）',
          body: { action: 'add', title: '第 4 周：申论补练 + 全科复盘',
            list: '学习', goalId: '<从 GET /api/ai/todo 的 overview.goals 里拿>' }
        }
      ],
      readBack: '写完自检用 GET /api/ai/todo?token=<只读token>&id=<id>；' +
        '列表用 GET /api/ai/todo?token=<只读token>&part=items&status=open&format=md。' +
        '想看某条备注的修改历史（谁、何时、改前改后）加 &history=1，' +
        '例：GET /api/ai/todo?token=<只读token>&id=<id>&history=1'
    };

    if (f && f.mdOrJson) {
      /* mdTable 由 index.js 注入；本地自检没给时退化成简单表格，不能让自描述接口自己挂掉 */
      const T = (typeof f.mdTable === 'function') ? f.mdTable : function (h, rows) {
        return [h.join(' | ')].concat((rows || []).map(function (r) { return r.join(' | '); })).join('\n');
      };
      const L = [];
      L.push('# 事项台 AI 写接口');
      L.push('> ' + spec.method + ' `' + spec.endpoint + '`');
      L.push('> 需要写 token，与只读 token 不通用。');
      L.push('');
      L.push('## 请求体');
      L.push(spec.body);
      L.push(spec.response);
      L.push('');
      L.push('## 动作');
      L.push(T(['action', '必需', '说明'], A.map(function (x) { return [x.a, x.need, x.d]; })));
      L.push('');
      L.push('## 字段');
      L.push(T(['字段', '类型', '范围', '必需', '说明'],
        F.map(function (x) { return [x.k, x.t, x.lim || '—', x.need, x.d]; })));
      L.push('');
      L.push('## 目标动作（长期事务才有，可选层）');
      L.push(T(['action', '必需', '说明'], AG.map(function (x) { return [x.a, x.need, x.d]; })));
      L.push('');
      L.push('## 目标字段');
      L.push(T(['字段', '类型', '范围', '必需', '说明'],
        FG.map(function (x) { return [x.k, x.t, x.lim || '—', x.need, x.d]; })));
      L.push('');
      L.push('## 容易踩的');
      spec.caveats.forEach(function (x) { L.push('- ' + x); });
      L.push('');
      L.push('## 写完请自检');
      L.push(spec.readBack);
      return f.mdOrJson(q, L.join('\n'), spec);
    }
    return spec;
  }

  /**
   * AI 写入口
   * 请求体两种写法都收：
   *   单条  { action:'add', title:'…', date:'…' }
   *   批量  { ops:[ {action:…}, … ] }        ← 讨论完一次落多条走这个
   * 返回逐条结果；**部分失败仍是 200**，让 AI 能看清哪几条成了、哪几条没成。
   * 只有「整批都不合法」这种才用 400。
   */
  async function aiTodoWrite(body) {
    const b = body && typeof body === 'object' ? body : {};
    let ops = [];
    if (Array.isArray(b.ops)) ops = b.ops;
    else if (b.action) ops = [b];
    else return fail(400, '缺少 action，或改用 { ops: [...] } 批量提交');

    if (!ops.length) return fail(400, 'ops 为空');
    if (ops.length > AI_WRITE_MAX_OPS) {
      return fail(400, '单次最多 ' + AI_WRITE_MAX_OPS + ' 个 op，本次 ' + ops.length +
        ' 个。请拆成多次提交。');
    }

    const quote = { now: nowIso() };
    const results = [];
    for (let i = 0; i < ops.length; i++) {
      const one = ops[i];
      if (!one || typeof one !== 'object') {
        results.push(Object.assign({ index: i }, wrBad('第 ' + (i + 1) + ' 个不是对象')));
        continue;
      }
      let r;
      try {
        r = await aiWriteOne(one, quote);
      } catch (e) {
        r = wrBad('执行异常：' + String(e && e.message || e), 500);
      }
      results.push(Object.assign({ index: i }, r));
    }

    const done = results.filter(function (r) { return r.ok; }).length;
    return ok({
      ok: true,
      count: results.length,
      succeeded: done,
      failed: results.length - done,
      results: results,
      /* 显式告知：删除是软删。AI 不该对用户说「已经彻底删掉了」。 */
      note: 'delete 是软删（status=dropped），可用 restore 恢复。'
    });
  }

  /* =========================================================
   * 十、导出
   * ========================================================= */
  function items(e, h) { return methodOf(e) === 'GET' ? itemsList(e, h) : itemsOps(e, h); }

  return {
    boot: boot,
    items: items,
    itemsList: itemsList,
    itemsOps: itemsOps,
    itemGet: itemGet,
    /* 前端复用「日程台」UI 专用：全量完整拉取 + 三张杂项表 */
    todoFull: todoFull,
    miscList: miscList,
    miscOps: miscOps,
    metaGet: metaGet,
    metaOps: metaOps,
    statsGet: statsGet,
    exportAll: exportAll,
    healthGet: healthGet,
    /* 目标层（2026-10-31 加）：目标树 + 健康度 + 存量 goal 字符串认领 */
    goalsList: goalsList,
    goalsOps: goalsOps,
    /* AI 只读（token 校验在 index.js 做，这里只管取数） */
    aiTodo: aiTodo,
    /* AI 可写（2026-10-28 加；写 token 校验同样在 index.js，这里只管落库） */
    aiTodoWrite: aiTodoWrite,
    /* 写接口自描述：GET 打写接口时回一份字段规格，让 AI 不用靠猜 */
    aiWriteSpec: aiWriteSpec,
    /* 暴露给本地自检用：不经过 HTTP 也能测实例化和清洗逻辑 */
    _internal: {
      ensureInstances: ensureInstances,
      repeatHit: repeatHit,
      /* 母版/实例的判定是重复机制的核心分界（2026-11-01 暴露给自检）。
         判错一边就是「母版进列表、同一天两条同名」那种事故。 */
      isTplOf: isTplOf,
      itemSanitize: itemSanitize,
      sortCmp: sortCmp,
      summarize: summarize,
      aiItem: aiItem,
      quadKeyOf: quadKeyOf,
      shToday: shToday,
      aiWriteOne: aiWriteOne,
      AI_WRITE_FIELDS: AI_WRITE_FIELDS,
      /* 备注历史（2026-10-31）：给本地自检直接测 diff 算法，不用起 HTTP */
      noteDelta: noteDelta,
      noteHistoryAdd: noteHistoryAdd,
      noteHistoryList: noteHistoryList,
      noteHistoryMd: noteHistoryMd,
      /* 目标层：健康度算法用纯函数暴露，本地自检不用起 HTTP */
      goalSanitize: goalSanitize,
      goalStatSelf: goalStatSelf,
      goalRollup: goalRollup,
      judgeState: judgeState,
      dayGap: dayGap,
      /* 目标查重 / 删目标解引用（2026-11-01）：AI 建目标靠它防同义分裂，
         自检要能单独验归一化和近似判定，不能只验接口返回 */
      goalNormName: goalNormName,
      goalFindByName: goalFindByName,
      goalRemoveAndDetach: goalRemoveAndDetach,
      GOAL_STATE_CN: GOAL_STATE_CN,
      AI_GOAL_MAX_ITEMS: AI_GOAL_MAX_ITEMS,
      AI_WRITE_VERBS: AI_WRITE_VERBS
    }
  };
};
