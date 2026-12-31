'use strict';
/* 聊天记录只读接口（2026-11-11 从独立云函数 chatapi 并入本函数）
 * =========================================================
 * 用途：给用户的日记 AI 按需检索「今天/这周我和谁聊了什么」。
 *       聊天数据由 clawbot 云函数经微信 iLink 官方通道收下来，存在
 *       chat_messages / chat_talkers 两个集合里（见 cloudfunctions/clawbot）。
 *
 * 两层读取结构（这是设计核心，别把两层合成一层 —— 合了 AI 就得整份拉）：
 *   第 1 层 目录：不给 talker → 按天、按会话聚合，只给「谁、几条、几点到几点、尾句」
 *   第 2 层 正文：给 talker（可再给 from/to）→ 那个会话那段时间的原文
 *   旁路    搜索：给 q → 跨会话关键词命中（正则扫，不是全文索引，见下）
 *
 * 为什么并入 api 而不是继续独立：
 *   ① /api/ai 第 0 层目录要能自描述 —— 独立函数的话，AI 从目录里根本看不到聊天这个数据集；
 *   ② api 有 keepalive-5min 定时保活，本接口搭它的热实例，省掉每次冷启动（0.5~2s）；
 *   ③ 少维护一个函数、少一份 package.json。
 *   代价：以后改聊天接口要重传 5.96 MB 全包 —— 但本函数早就是 9 数据集共用一个包了。
 *
 * ⚠️ 惰性加载（由 index.js 的 chatLib() 做），本模块加载期出错只让 /ai/chat 返回 500，
 *    博客/媒体/时间日志/学习库/事项台一概不受影响。所以本文件**不要**在顶层做任何 IO。
 *
 * ⚠️ 搜索用的是正则扫描（db.RegExp），**不是全文索引** —— NoSQL 版 CloudBase 没有中文分词。
 *    数据量到十万级后 q= 会变慢，届时应改为按 talker+date 缩小范围后再搜，或建 bigram 辅助表。
 * ========================================================= */
module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const mdResp = ctx.mdResp;
  const aiAuthToken = ctx.aiAuthToken;
  const ai401 = ctx.ai401;
  const aiQ = ctx.aiQ;
  const isDateStr = ctx.isDateStr;
  const shiftDate = ctx.shiftDate;
  const shDateStr = ctx.shDateStr;
  const daysCount = ctx.daysCount;

  const COLL_MSG = 'chat_messages';
  const COLL_TALKER = 'chat_talkers';

  const PAGE = 1000;          // 单次 skip/limit 上限（CloudBase 单请求最多 1000 条）
  const DIR_MAX_ROWS = 20000; // 目录层最多扫这么多行，超了标 truncated 让 AI 缩范围
  const BODY_MAX = 500;       // 正文层单页上限
  const DIR_MAX_DAYS = 366;   // 目录层时间跨度上限
  const TL_MAX_DAYS = 31;     // 时间线（正文）一次最多 31 天 —— 再长体积就没法用了

  function qs(event) { return aiQ(event); }

  /* ---------- 分页取数 ----------
   * 为什么手写循环：CloudBase 单次最多 1000 条，而目录层常常要上万行。
   * 为什么用 skip 而不是游标：这里只按 time 升序、且时间区间固定，
   *   区间内的行数在一次请求内不会变（写入是另一个人在做，跨分钟级），skip 足够。
   *   ⚠️ 若将来写入频率高到同一次分页里出现新行，才需要换成 _id 游标。 */
  async function fetchPaged(coll, where, field, orderKey, orderDir, maxRows) {
    const out = [];
    let skip = 0;
    for (;;) {
      let q = db.collection(coll).where(where);
      if (field) q = q.field(field);
      const r = await q.orderBy(orderKey, orderDir).skip(skip).limit(PAGE).get();
      const list = (r && r.data) || [];
      for (let i = 0; i < list.length; i++) out.push(list[i]);
      if (list.length < PAGE || out.length >= maxRows) break;
      skip += PAGE;
    }
    return out.slice(0, maxRows);
  }

  const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
  function weekdayOf(date) {
    const p = String(date).split('-').map(Number);
    return WEEK[new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay()];
  }

  /* ---------- 第 1 层：目录（谁、哪天、多少条） ----------
   * 只取 8 个字段，且 text 只用来算「尾句」—— 不把正文带出去。
   * 聚合全在内存里做：一次 2 万行的 Map 聚合，Node20 下是几十毫秒的事，
   * 比让 AI 自己拉原始行再算省得多（那才是真贵）。 */
  async function buildDirectory(from, to) {
    const cmd = db.command;
    const rows = await fetchPaged(
      COLL_MSG,
      { date: cmd.gte(from).and(cmd.lte(to)) },
      { _id: 0, date: 1, talker: 1, talkerType: 1, speaker: 1, isSelf: 1, time: 1, text: 1 },
      'time', 'asc',
      DIR_MAX_ROWS
    );

    const byDate = new Map();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const d = r.date;
      if (!byDate.has(d)) byDate.set(d, new Map());
      const tm = byDate.get(d);
      const k = r.talker;
      if (!tm.has(k)) {
        tm.set(k, { talker: k, type: r.talkerType || 'single', count: 0, firstAt: r.time, lastAt: r.time, last: '' });
      }
      const t = tm.get(k);
      t.count++;
      if (r.time < t.firstAt) t.firstAt = r.time;
      if (r.time >= t.lastAt) { t.lastAt = r.time; t.last = String(r.text || ''); }
    }

    const days = [];
    let total = 0;
    const allTalkers = new Set();
    Array.from(byDate.keys()).sort().forEach(function (d) {
      const tm = byDate.get(d);
      const list = [];
      let dayCount = 0;
      Array.from(tm.values()).sort(function (a, b) { return b.count - a.count; }).forEach(function (t) {
        dayCount += t.count;
        allTalkers.add(t.talker);
        list.push({
          talker: t.talker,
          type: t.type,
          count: t.count,
          firstAt: String(t.firstAt).slice(11, 16),
          lastAt: String(t.lastAt).slice(11, 16),
          last: t.last.length > 40 ? t.last.slice(0, 40) + '…' : t.last
        });
      });
      total += dayCount;
      days.push({ date: d, weekday: weekdayOf(d), count: dayCount, talkers: list });
    });

    return {
      from: from, to: to,
      totalMessages: total, talkerCount: allTalkers.size, dayCount: days.length,
      truncated: rows.length >= DIR_MAX_ROWS,
      days: days
    };
  }

  /* ---------- 第 2 层：正文 ----------
   * 先 count 再取页 —— AI 需要知道「一共多少条、这次拿了几条、还有没有更多」，
   * 否则它会把一页当成全部，然后写出「那天只聊了 200 句」这种结论。 */
  async function buildBody(talker, from, to, limit, offset) {
    const cmd = db.command;
    const where = { talker: talker };
    if (from || to) {
      let c = null;
      if (from) c = cmd.gte(from);
      if (to) c = c ? c.and(cmd.lte(to)) : cmd.lte(to);
      where.date = c;
    }
    const cnt = await db.collection(COLL_MSG).where(where).count();
    const total = (cnt && cnt.total) || 0;

    const r = await db.collection(COLL_MSG).where(where)
      .field({ _id: 0, id: 1, talker: 1, talkerType: 1, speaker: 1, isSelf: 1, date: 1, time: 1, text: 1, hasMedia: 1 })
      .orderBy('time', 'asc').skip(offset).limit(limit).get();
    const raw = (r && r.data) || [];
    const items = raw.map(function (m) {
      return {
        id: m.id, date: m.date, time: String(m.time).slice(11, 16),
        speaker: m.speaker, isSelf: !!m.isSelf, text: m.text, hasMedia: !!m.hasMedia
      };
    });

    /* 会话元信息（members / 总条数）拿不到就算了 —— 它是锦上添花，
       不该因为 chat_talkers 少一条记录就让正文接口整个 500。 */
    let meta = null;
    try {
      const tr = await db.collection(COLL_TALKER).where({ talker: talker }).limit(1).get();
      meta = ((tr && tr.data) || [])[0] || null;
    } catch (e) { meta = null; }

    return {
      talker: talker,
      type: (raw[0] && raw[0].talkerType) || (meta && meta.type) || null,
      members: (meta && meta.members) || null,
      from: from || null, to: to || null,
      total: total, offset: offset, count: items.length,
      hasMore: offset + items.length < total,
      items: items
    };
  }

  /* ---------- 时间线：区间内所有会话的正文，按时间合并 ----------
   * 与 buildBody 的区别：不带会话维度，跨会话合并。
   * 与 buildDirectory 的区别：给的是**正文**，不是「谁几条」的摘要。
   * 三者关系：目录（有哪些对话）→ 时间线（这一天全聊了啥）→ 正文（某一段的逐条原文）。 */
  async function buildTimeline(from, to, limit, offset) {
    const cmd = db.command;
    const where = { date: cmd.gte(from).and(cmd.lte(to)) };
    const cnt = await db.collection(COLL_MSG).where(where).count();
    const total = (cnt && cnt.total) || 0;

    const r = await db.collection(COLL_MSG).where(where)
      .field({ _id: 0, id: 1, talker: 1, talkerType: 1, speaker: 1, date: 1, time: 1, text: 1 })
      .orderBy('time', 'asc').skip(offset).limit(limit).get();
    const raw = (r && r.data) || [];
    const items = raw.map(function (m) {
      return {
        id: m.id, date: m.date, time: String(m.time).slice(11, 16),
        talker: m.talker, talkerType: m.talkerType || null,
        speaker: m.speaker, text: m.text
      };
    });
    const seen = new Set();
    items.forEach(function (m) { seen.add(m.talker); });

    return {
      from: from, to: to, total: total, offset: offset, count: items.length, limit: limit,
      hasMore: offset + items.length < total,
      truncated: items.length >= limit && offset + items.length < total,
      talkerCount: seen.size, items: items
    };
  }

  /* ---------- 搜索 ---------- */
  async function buildSearch(q, from, to, limit) {
    const cmd = db.command;
    const esc = String(q).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const where = { text: db.RegExp({ regexp: esc, options: 'i' }) };
    if (from || to) {
      let c = null;
      if (from) c = cmd.gte(from);
      if (to) c = c ? c.and(cmd.lte(to)) : cmd.lte(to);
      where.date = c;
    }
    const r = await db.collection(COLL_MSG).where(where)
      .field({ _id: 0, id: 1, talker: 1, talkerType: 1, speaker: 1, date: 1, time: 1, text: 1 })
      .orderBy('time', 'desc').limit(limit).get();
    const items = ((r && r.data) || []).map(function (m) {
      const t = String(m.text || '');
      const i = t.toLowerCase().indexOf(String(q).toLowerCase());
      const snip = i < 0 ? t.slice(0, 60) : t.slice(Math.max(0, i - 20), i + 40);
      return { id: m.id, date: m.date, time: String(m.time).slice(11, 16), talker: m.talker, speaker: m.speaker, snippet: snip };
    });
    return { q: q, from: from || null, to: to || null, count: items.length, items: items };
  }

  /* ---------- 会话清单（有哪些人会跟我聊） ---------- */
  async function buildTalkers() {
    const r = await db.collection(COLL_TALKER).orderBy('lastSeen', 'desc').limit(200).get();
    const items = ((r && r.data) || []).map(function (m) {
      return {
        talker: m.talker, type: m.type, members: m.members || null,
        msgCount: m.msgCount || null, firstSeen: m.firstSeen || null, lastSeen: m.lastSeen || null
      };
    });
    return { count: items.length, items: items };
  }

  /* 会话类型标签。群聊的会话名里已经写明「群聊 · 甲、乙、丙」，不再重复加标签。
     ★ 「有几个人说话」是事实，「我有没有参与」不是这里能猜的：微信只能从自己在的会话里
       转发聊天记录，所以「能转发」就等于「我在场」—— 两个人当着我的面互相聊、我一句没说，
       那也是群聊，不是「别人的对话」。不要再往这里加 other/旁观 类型。 */
  function tagOf(type) {
    if (type === 'single' || type === 'self') return '〔私聊〕';
    if (type === 'note') return '〔笔记〕';
    return '';
  }
  /** 给正文标题用的中文类型词（不用〔〕，避免又变成「抄错名字」的来源） */
  function typeWord(type) {
    if (type === 'single') return '私聊';
    if (type === 'self') return '只有我发的';
    if (type === 'note') return '随手笔记';
    return '群聊';
  }

  /* ---------- 会话名容错 ----------
   * 为什么需要：talker 是**显示名与查询键合一**的字段，一旦展示层把标签拼上去，
   *   抄错就必然发生。与其只靠「改好展示格式」指望对方一次抄对，
   *   不如让服务端在这里多兜一层 —— 抄错了也能命中，命中不了就明说抄错了。
   * 三层尝试：原样 → 剥掉〔标签〕/（标签）→ 拿 chat_talkers 做包含匹配。
   * ⚠️ 包含匹配要求 base 至少 2 个字符：单个字（比如「N」）会匹配到一堆会话，
   *    那种情况宁可不猜，直接把候选列表还给 AI 让它自己选。 */
  function stripLabel(s) {
    return String(s)
      .replace(/〔[^〕]*〕/g, '')
      .replace(/【[^】]*】/g, '')
      .replace(/\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  async function resolveTalker(input) {
    const raw = String(input).trim();
    const tries = [raw];
    const stripped = stripLabel(raw);
    if (stripped && stripped !== raw) tries.push(stripped);

    for (let i = 0; i < tries.length; i++) {
      const c = await db.collection(COLL_MSG).where({ talker: tries[i] }).count();
      if (((c && c.total) || 0) > 0) {
        return { talker: tries[i], matchedFrom: tries[i] === raw ? '' : raw };
      }
    }

    /* 兜底：列出现有会话做包含匹配 */
    let all = [];
    try {
      const r = await db.collection(COLL_TALKER).orderBy('lastSeen', 'desc').limit(200).get();
      all = ((r && r.data) || []).map(function (x) { return String(x.talker || ''); }).filter(Boolean);
    } catch (e) { all = []; }

    const base = stripped || raw;
    if (base.length >= 2) {
      const cands = all.filter(function (t) {
        return t.indexOf(base) >= 0 || base.indexOf(t) >= 0;
      });
      if (cands.length === 1) {
        const c = await db.collection(COLL_MSG).where({ talker: cands[0] }).count();
        if (((c && c.total) || 0) > 0) return { talker: cands[0], matchedFrom: raw };
      }
      if (cands.length > 1) return { error: true, candidates: cands };
    }
    return { error: true, candidates: all.slice(0, 12) };
  }

  /* ---------- Markdown 渲染 ----------
   * 默认输出 md 而不是 JSON：这几个接口主要喂给 AI 读，
   * 实测 md 比 JSON 省 40~60% token（对比同一批 20 条消息的两种序列化）。
   * ⚠️ 与本目录其它「默认 JSON、加 &format=md 才转」的数据集**刻意不一致** ——
   *    那些是给前端/脚本用的，这个从一开始就是给 AI 用的。加 &format=json 可拿 JSON。 */
  function mdDirectory(d) {
    const L = [];
    L.push('# 聊天目录 ' + d.from + ' ~ ' + d.to);
    L.push('共 ' + d.totalMessages + ' 条 · ' + d.talkerCount + ' 个会话 · ' + d.dayCount + ' 天有记录');
    if (d.truncated) L.push('⚠️ 结果已截断（扫描上限 ' + DIR_MAX_ROWS + ' 行），请缩小时间范围');
    if (!d.days.length) L.push('（该区间没有聊天记录）');
    d.days.forEach(function (day) {
      L.push('');
      L.push('## ' + day.date + ' ' + day.weekday + ' · ' + day.count + ' 条 · ' + day.talkers.length + ' 个会话');
      day.talkers.forEach(function (t) {
        /* ★ 会话名用「」包起来，类型标签一律放在「」**外面**（2026-11-11 修）。
           原来写成「Citera〔私聊〕 4 条」，标签和名字之间没有分隔符，
           日记 AI 照抄整串当 talker 去查 —— 库里存的是干净的「Citera」，于是 0 条。
           更糟的是当时查不到还返回 200+0 条，她无从判断是自己抄错还是真没消息。
           「」就是给 AI 的边界标记：抄引号里的原文，别抄标签。 */
        let line = '- 「' + t.talker + '」' + tagOf(t.type) + ' · ' + t.count + ' 条 · ' + t.firstAt + '–' + t.lastAt;
        if (t.last) line += ' · 尾句「' + t.last + '」';
        L.push(line);
      });
    });
    L.push('');
    L.push('读正文：同一地址加 &talker=<「」里的原文>&from=<日期>&to=<日期>');
    L.push('⚠️ talker 只填「」里面那段（例如 Citera）。**不要带上〔私聊〕/〔笔记〕这类标签** —— ' +
      '标签是给人看的，库里没有它，带上去会查不到。');
    L.push('★ 想一次拿区间内**全部会话的正文**（写日记常用）：加 &mode=timeline，按时间合并返回，不用一个会话发一次请求。');
    return L.join('\n');
  }
  function mdBody(b) {
    const L = [];
    /* 标题只放 talker 本体，类型另起一行 —— 标题里再拼标签，等于把上面那个坑搬一遍。 */
    L.push('# ' + b.talker);
    L.push(typeWord(b.type) + ' · 时间范围：' + (b.from || '不限') + ' ~ ' + (b.to || '不限') + ' · 共 ' + b.total + ' 条'
      + (b.count < b.total ? '（本次返回 ' + b.count + ' 条，offset=' + b.offset + '）' : ''));
    if (b.matchedFrom) L.push('（你查的是「' + b.matchedFrom + '」，已自动匹配到这里）');
    L.push('');
    b.items.forEach(function (m) {
      L.push(m.date + ' ' + m.time + ' ' + m.speaker + '：' + String(m.text || '').replace(/\n/g, ' / '));
    });
    if (b.hasMore) L.push('\n（还有更多，加 &offset=' + (b.offset + b.count) + ' 继续）');
    return L.join('\n');
  }
  /* 时间线：把区间内**所有会话**的正文按时间合并成一份。
   * 为什么需要它：写日记那天要的是「这一天发生的全部对话」，
   *   而按会话读必须一个会话发一次请求 —— 会话有十几个时就是十几次往返。
   * 为什么每行还要带会话名：合并之后会话会交替出现，只给说话人会让 AI 分不清
   *   这句是私聊还是群聊里说的。同一会话连续的行才省略会话名（沿用上一条）。
   * ★ 体积是这里唯一要防的东西：一天几百条 × 平均几十字 = 几万字节，
   *   所以有 limit（默认 300，上限 500）并且 truncated/hasMore 必须显式告诉 AI。 */
  function mdTimeline(t) {
    const L = [];
    L.push('# 聊天时间线 ' + t.from + ' ~ ' + t.to);
    L.push('共 ' + t.total + ' 条 · ' + t.talkerCount + ' 个会话'
      + (t.count < t.total ? '（本次返回 ' + t.count + ' 条，offset=' + t.offset + '）' : ''));
    L.push('格式：时间 会话 ▸ 说话人：内容；**同一会话连续的行省略会话名**（沿用上一条）。');
    if (t.truncated) L.push('⚠️ 已达单次上限 ' + t.limit + ' 条，后面的还没给 —— 缩小日期范围或用 &offset= 继续。');
    if (!t.items.length) L.push('（该区间没有聊天记录）');
    let lastDate = '';
    let lastTalker = '';
    t.items.forEach(function (m) {
      if (m.date !== lastDate) {
        L.push('');
        L.push('## ' + m.date + ' ' + weekdayOf(m.date));
        lastDate = m.date;
        lastTalker = '';
      }
      let line = '- ' + m.time + ' ';
      if (m.talker !== lastTalker) {
        line += '「' + m.talker + '」▸ ';
        lastTalker = m.talker;
      }
      L.push(line + m.speaker + '：' + String(m.text || '').replace(/\n/g, ' / '));
    });
    if (t.hasMore) L.push('\n（还有更多，加 &offset=' + (t.offset + t.count) + ' 继续）');
    return L.join('\n');
  }
  function mdSearch(s) {
    const L = [];
    L.push('# 搜索「' + s.q + '」 命中 ' + s.count + ' 条');
    if (!s.items.length) L.push('（没有命中）');
    s.items.forEach(function (m) {
      L.push(m.date + ' ' + m.time + ' 「' + m.talker + '」▸ ' + m.speaker + '：' + String(m.snippet || '').replace(/\n/g, ' / '));
    });
    return L.join('\n');
  }
  function mdTalkers(t) {
    const L = ['# 会话清单 共 ' + t.count + ' 个', '', '用法：把「」里的原文填进 &talker=，不要带标签。', ''];
    t.items.forEach(function (m) {
      L.push('- 「' + m.talker + '」' + tagOf(m.type)
        + (m.msgCount ? ' · ' + m.msgCount + ' 条' : '')
        + (m.lastSeen ? ' · 最后 ' + m.lastSeen : ''));
    });
    return L.join('\n');
  }

  /* ---------- 入口 ----------
   * 鉴权复用站点只读 token（tl_readtoken/ai），与 /api/ai 其它数据集同一把。
   * 不复用 chatapi 原来那份 readToken：并入后由 index.js 注入 aiAuthToken，
   * 保证「一把 token 读全部数据集」，AI 从目录里拿到的地址必然能用。 */
  async function read(event, headers) {
    const token = await aiAuthToken(event, headers);
    if (!token) return ai401();

    const q = qs(event);
    const format = String(q.format || 'md').toLowerCase() === 'json' ? 'json' : 'md';

    let to = isDateStr(q.to) ? String(q.to) : shDateStr();
    let from = isDateStr(q.from) ? String(q.from) : shiftDate(to, -6);
    if (from > to) { const t = from; from = to; to = t; }

    try {
      if (String(q.talkers || '') === '1') {
        const d = await buildTalkers();
        return format === 'json' ? ok(d) : mdResp(mdTalkers(d));
      }

      if (String(q.mode || '').toLowerCase() === 'timeline') {
        const limit = Math.min(Math.max(parseInt(q.limit, 10) || 300, 1), BODY_MAX);
        const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
        if (daysCount(from, to) > TL_MAX_DAYS) {
          return fail(400, '时间线一次最多 ' + TL_MAX_DAYS + ' 天，请缩小范围');
        }
        const d = await buildTimeline(from, to, limit, offset);
        return format === 'json' ? ok(d) : mdResp(mdTimeline(d));
      }

      if (q.q && String(q.q).trim()) {
        const limit = Math.min(Math.max(parseInt(q.limit, 10) || 20, 1), 100);
        const d = await buildSearch(String(q.q).trim(), from, to, limit);
        return format === 'json' ? ok(d) : mdResp(mdSearch(d));
      }

      if (q.talker && String(q.talker).trim()) {
        const limit = Math.min(Math.max(parseInt(q.limit, 10) || (format === 'md' ? 200 : 100), 1), BODY_MAX);
        const offset = Math.max(parseInt(q.offset, 10) || 0, 0);
        /* ★ 查之前先解析名称（2026-11-11 修）：抄了「Citera〔私聊〕」也能命中，
           真查不到就 404 并把现有会话列出来 —— 原来静默返回 200+「共 0 条」，
           AI 无法区分「抄错名字」和「这个会话真没消息」，只能瞎猜。 */
        const who = await resolveTalker(String(q.talker).trim());
        if (who.error) {
          return fail(404, '没有这个会话：' + String(q.talker).trim()
            + '。现有会话是：' + (who.candidates.length ? who.candidates.join(' ｜ ') : '（库里还没有任何会话）')
            + '。请原样使用会话名（不要带〔私聊〕/〔笔记〕这类标签），或先加 &talkers=1 列一遍。');
        }
        /* ⚠️ 这里刻意只在**显式传了** from/to 时才过滤：不传就返回该会话全部历史。
           若照目录的默认值（最近 7 天）套上来，AI 读某个会话时会莫名只看到 7 天，
           而它没法从返回内容里看出这一点。 */
        const d = await buildBody(who.talker, q.from ? from : '', q.to ? to : '', limit, offset);
        if (who.matchedFrom) d.matchedFrom = who.matchedFrom;
        return format === 'json' ? ok(d) : mdResp(mdBody(d));
      }

      if (daysCount(from, to) > DIR_MAX_DAYS) {
        return fail(400, '时间范围过大（上限 ' + DIR_MAX_DAYS + ' 天），请缩小范围');
      }
      const d = await buildDirectory(from, to);
      return format === 'json' ? ok(d) : mdResp(mdDirectory(d));
    } catch (e) {
      return fail(500, '查询失败：' + (e && e.message ? e.message : String(e)));
    }
  }

  return { read: read };
};
