'use strict';
const crypto = require('crypto');
/* 思想集 · AI 只读接口（2026-12-04 加）
 * ---------------------------------------------------------
 * 用户的 310 条思想，从 Obsidian 01-指令区 导入，与网页版
 * https://example.com/thoughts/ 同一份数据。
 *
 * ★ 为什么单独一个模块、不塞进 index.js：
 *   本文件加载期出错只影响 /ai/thoughts 这一条路由，其余 40 多条照常。
 *   与 vl.js / mediaai.js 同一个理由。
 *
 * ★ 分层读，与其它数据集同一套纪律：
 *   不带参数 = 目录（几 KB）→ 再按主题/单条/搜索往下钻。
 *   310 条全文是 285 KB，整份下发等于把 AI 的上下文一次烧掉。
 *
 * ★ **relate 是本模块存在的核心理由**：
 *   以前用户贴一条新思想，得自己在 310 条里回忆「这条该连谁」，
 *   实际结果是 315 条关系里 292 条是「归属」，支撑/反驳/前提 0 条。
 *   人做语义检索做不动，所以才给他一个「给一段话，返回最像的几条」的入口。
 *   打分是本地 bigram + IDF，不调模型 —— 快、免费、结果可复现。
 *
 * ★ 本模块**只读**。写入走 /ai/thoughts/write（第二阶段，独立写 token）。
 */
module.exports = function (ctx) {
  const fail = ctx.fail;
  const aiQ = ctx.aiQ;
  const aiAuthToken = ctx.aiAuthToken;
  const mdOrJson = ctx.mdOrJson;
  const readAiMeta = ctx.readAiMeta;
  const aiEnabledOf = ctx.aiEnabledOf;
  /* 2026-12-04 加：数据源从静态快照迁到数据库后需要读句柄。
     没注入也能跑（回退静态 JSON），但那样 AI 写入就看不见 —— 启动时打一条警告。 */
  const db = ctx.db;

  const STATUS_LABEL = { settled: '已定', doubting: '存疑', dropped: '已弃', pending: '待审' };
  /* ★ 旧四态的 open（待解）已在 schema/2 并入 doubting。
     网页端是在 normalize 时映射的，云端这份是原始数据，得自己转 ——
     漏了这一步的后果是 36 条老「待解」在统计里凭空消失（实测过：
     已定 255 + 存疑 1 = 256，而实际有 292 条）。 */
  const STATUS_ALIAS = { open: 'doubting' };
  const REL_LABEL = {
    derives: '衍生', supports: '支撑', contradicts: '反驳',
    abstracts: '归属', requires: '前提', relates: '相关'
  };
  const KIND_LABEL = {
    material: '材料', view: '观点', method: '方法', boundary: '边界',
    /* 旧值保留：库里还有 thoughts/2 的存量，读到要能翻译成人话 */
    claim: '观点', rule: '边界', fact: '事实', source: '素材', topic: '主题'
  };
  /* ★ 2026-12-06：写入用的四层类型。
     ★ 为什么要有别名表：外部 AI 手里可能还是旧 schema（MCP 的 write_thought
       描述一度写着 claim/fact/rule/source 五个值）。照着旧说明认真写的东西，
       直接拒收等于惩罚调用方 —— 所以旧值自动翻译，并在回执里说明「你写的
       fact 已存成 材料」。只有真正编出来的值（'idea'、'note'）才 400。
     ★ 为什么不静默兜底成 view：静默兜底是「AI 以为写对了、人三个月后
       发现一堆条目类型是错的」。翻译要留痕，非法要报错。 */
  const KIND_ALIAS = { claim: 'view', rule: 'boundary', fact: 'material', source: 'material', topic: 'view' };
  const KIND_ORDER = ['material', 'view', 'method', 'boundary'];
  /* 判据 + 正例 + 反例。**MCP 的工具说明直接由这份生成** ——
     改这里等于改所有外部 AI 看到的说明，不需要再去 mcp.js 手抄一遍。
     正例反例都取库里真实的句子，抽象定义 AI 记不住，反例它记得住。 */
  const KIND_META = {
    material: {
      when: '别人 / 外部给的原料：书里的话、数据、别人的观点、理论、新闻。判据是「这句话的作者不是你」。',
      yes: '「世界在走向熵增，人类是局部有序的耗散结构」——物理学的说法，不是你发明的',
      no: '「所以人应该趁早做减法」——你在替它下结论，这条是观点'
    },
    view: {
      when: '你自己的判断 / 结论 / 解释。作者是你，说的是「X 是 Y」「X 应该 Y」。',
      yes: '「教是最好的学」',
      no: '「每次学完写一篇讲给别人听」——照着能做的步骤，这条是方法'
    },
    method: {
      when: '可执行的做法 / 步骤。作者是你，能回答「具体怎么做」。',
      yes: '「谈判先给对方三个选项，让他选，而不是让他答」',
      no: '「谈判的本质是信息不对称」——这是判断，这条是观点'
    },
    boundary: {
      when: '对自己行为的约束 / 禁令 / 适用条件。作者是你，句子里有「不许 / 不做 / 只在…才」。',
      yes: '「禁止买非刚需的手办」',
      no: '「手办很占地方」——这是观察，这条是观点'
    }
  };
  const SCENE_LABEL = {
    base: '底层', work: '工作', money: '钱与消费', family: '家庭',
    social: '人际', body: '身体与健康', learn: '学习与成长', self: '自我'
  };
  const SCENE_ORDER = ['base', 'work', 'money', 'family', 'social', 'body', 'learn', 'self'];
  /* 中文名 → id，给 ?topic=工作 这种调用用 */
  const SCENE_KEY = Object.create(null);
  Object.keys(SCENE_LABEL).forEach(function (k) { SCENE_KEY[SCENE_LABEL[k]] = k; });
  const DEF_LIMIT = 30;
  const MAX_LIMIT = 120;

  /* ---------- 索引：首次请求建一次，之后按 TTL 从库里重取 ----------
     ★ 2026-12-04 改（第五轮）：数据源从「打进函数包的 data/thoughts.json」换成
       云开发数据库的 th_nodes / th_links。
       为什么必须换：快照是导出那一刻的复制品 —— Obsidian 改了它不变、
       网页上的改动它看不见、AI 更写不进去。写通道做在快照上等于往影子上写字。
     ★ 静态 JSON 不删，留作**降级**：库读不到（鉴权、网络、集合被误删）时
       仍然能返回一份旧数据，而不是整条接口 500。降级会在目录里明说，不装成正常的。
     ★ TTL 60 秒：AI 写完立刻读要能看到自己的写入，所以不能永久缓存；
       又不能每次请求查 310 条，所以给一分钟。 */
  const TTL_MS = 60 * 1000;
  let _idx = null;
  let _idxAt = 0;
  let _src = '';

  function build(raw, settings) {
    const all = Array.isArray(raw.thoughts) ? raw.thoughts : [];
    const relsAll = Array.isArray(raw.relations) ? raw.relations : [];
    const byId = Object.create(null);
    const revoked = [];
    const list = [];
    const topics = [];
    all.forEach(function (t) {
      if (STATUS_ALIAS[t.status]) t.status = STATUS_ALIAS[t.status];
      /* ★ 只有标题、没有正文的条目 —— 这不是「他想不清的信念」，是「他留给自己的问题」。
         实测（2026-12-04）：37 条存疑里 **36 条是这种**（摘要与正文全空），
         存疑里正文超过 200 字的有 0 条。所以「37 条存疑」这个数字一直被误读 ——
         它不是 37 个悬而未决的判断，是 36 个待写的题目 + 1 条真的存疑。

         为什么必须分开：AI 拿着一条只有标题的条目去判断「这条支撑我 / 反驳我」，
         是无从判断的 —— 没有论述就没有可比较的东西。
         所以读的时候标出来（_blank），做分析（relate）时默认排除，
         想看「他还没想清楚什么」时用 ?only=questions 单独调。

         ★ 这个标记**运行时算，不入库**：它是「当前缺正文」的事实，
           他哪天补上正文，标记自动消失；写进库里就变成要手工维护的脏字段。 */
      t._blank = !(String(t.summary || '').trim() || String(t.content || '').trim());
      byId[t.id] = t;
      /* revoked 是网页端的软删除（删掉但仍留档），和 status='dropped' 不是一回事：
         dropped 是「这个判断我不认了」，revoked 是「这条记录本来就不该存在」
         （例如误触新建的空白条、录重复了的那一版）。
         目录 / 搜索 / 查重 / 统计一律排除，否则 AI 会把废弃稿当成有效思想引用；
         只有按 id 单读还能查到 —— 溯源要用。 */
      if (t.revoked) { revoked.push(t); return; }
      list.push(t);
      if (t.kind === 'topic') topics.push(t);
    });
    /* 一端已软删除的关系也不进索引：否则 relate 会把废弃稿当邻居带出来 */
    const rels = relsAll.filter(function (r) {
      const a = byId[r.from];
      const b = byId[r.to];
      return a && b && !a.revoked && !b.revoked;
    });
    const relOf = Object.create(null);
    const topicOf = Object.create(null);
    const children = Object.create(null);
    rels.forEach(function (r) {
      (relOf[r.from] || (relOf[r.from] = [])).push(r);
      (relOf[r.to] || (relOf[r.to] = [])).push(r);
      if (r.type === 'abstracts') {
        topicOf[r.from] = r.to;
        (children[r.to] || (children[r.to] = [])).push(r.from);
      }
    });
    return {
      raw: raw, list: list, rels: rels, relsAll: relsAll, byId: byId, topics: topics,
      relOf: relOf, topicOf: topicOf, children: children,
      revoked: revoked, total: all.length,
      settings: settings || {}
    };
  }

  function idxStatic() {
    if (_idx) return _idx;
    _src = 'static';
    _idx = build(require('./data/thoughts.json'));
    _idxAt = Date.now();
    return _idx;
  }

  /* 库 → 索引需要的那份结构。_id ↔ id 的互换只在这里做，
     别处一律用 id（网页端、关系表、AI 看到的都是 id）。 */
  function fromDb(nodes, links) {
    return {
      thoughts: nodes.map(function (d) {
        const t = Object.assign({}, d);
        t.id = t._id;
        delete t._id;
        delete t.schema;
        return t;
      }),
      relations: links.map(function (d) {
        const r = Object.assign({}, d);
        r.id = r._id;
        delete r._id;
        return r;
      })
    };
  }

  async function ensureIdx() {
    const now = Date.now();
    if (_idx && now - _idxAt < TTL_MS) return _idx;
    if (!db) return idxStatic();
    try {
      const r = await Promise.all([
        db.collection('th_nodes').limit(1000).get(),
        db.collection('th_links').limit(1000).get(),
        db.collection('th_meta').doc('main').get().catch(function () { return null; })
      ]);
      const nodes = (r[0] && r[0].data) || [];
      const links = (r[1] && r[1].data) || [];
      const meta = (r[2] && r[2].data && r[2].data[0]) || {};
      if (!nodes.length) throw new Error('th_nodes 为空');
      _idx = build(fromDb(nodes, links), meta.settings);
      _idxAt = now;
      _src = 'db';
      return _idx;
    } catch (e) {
      /* 降级：返回旧快照，但在输出里标明 —— 不让人以为看到的是最新状态 */
      console.error('[thoughts] 读库失败，降级到静态快照：', e && e.message);
      return idxStatic();
    }
  }

  function idx() { return _idx || idxStatic(); }

  /* ---------- 相似度：bigram + IDF ----------
     中文没有空格，用 2 字切片当词。df 太高的是「的了是我」这类噪音，
     直接当停用词丢掉，否则任何两条都会被它们拉高相似度。 */
  let _gm = null;
  function gramIdx() {
    if (_gm) return _gm;
    const it = idx();
    const df = Object.create(null);
    const bags = Object.create(null);
    it.list.forEach(function (t) {
      const bag = grams((t.title || '') + ' ' + (t.summary || '') + ' ' + (t.content || ''));
      bags[t.id] = bag;
      bag.forEach(function (g) { df[g] = (df[g] || 0) + 1; });
    });
    _gm = { df: df, bags: bags, n: it.list.length || 1 };
    return _gm;
  }

  function grams(text) {
    /* 只保留中日韩、字母、数字，其余（标点、空格、emoji）全去掉 */
    const s = String(text || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '');
    const set = new Set();
    if (s.length < 2) {
      if (s.length === 1) set.add(s);
      return set;
    }
    for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
    return set;
  }

  function gramsN(text, n) {
    const s = String(text || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '');
    const set = new Set();
    for (let i = 0; i + n <= s.length; i++) set.add(s.slice(i, i + n));
    return set;
  }

  /* 三字组合在全库里的条数（df）。只存计数不存集合，内存约 15 MB。 */
  let _df3 = null;
  function df3Index() {
    if (_df3) return _df3;
    const it = idx();
    const df = Object.create(null);
    it.list.forEach(function (t) {
      const s = String((t.title || '') + ' ' + (t.summary || '') + ' ' + (t.content || ''))
        .replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '');
      const seen = new Set();
      for (let i = 0; i + 3 <= s.length; i++) {
        const g = s.slice(i, i + 3);
        if (seen.has(g)) continue;
        seen.add(g);
        df[g] = (df[g] || 0) + 1;
      }
    });
    _df3 = df;
    return df;
  }

  /* 展示用：给出命中的原文片段 + 上下文。
     旧的 sharedWords3 / sharedWords 一并废止 —— 它们判断不了真假词。 */
  function hitWords(text, tid, qbag) {
    return hitSpans(text, tid, 2);
  }

  /* ★★ 「撞上了哪一段」—— 最终形态（2026-12-04 第八轮）
     前两版都不够好：
       第一版给分数（0.10）→ 分数让人误当结论；
       第二版给二字词 → 「让自」「活不」「是为」这种跨词边界的垃圾，
         还混在真命中里（白守实测：12 条候选全是「不知道/是为了/不是/感受到」这种虚词撞车）。
     第三版试过用「df 一致性」判断真假词 —— **行不通，实测证伪**：
       真词的 df 天然低于其组成部分（「感受到」df=2，但「感受」df=7），
       虚词的 df 反而高（「是为了」df=5，前「是为」9、后「为了」10 —— 判成真词）。
       这个判据正好把事情判反了。

     ★ 所以不再判断「这是不是词」，而是**把撞上的原文摆出来**：
       命中「感受到」→ 直接给出目标里的原话「因为我很难**感受到**压力」。
       AI 一眼就知道：撞的是「感受到压力」，跟「感受到时间」不是一回事 ——
       不需要它懂分词，也不需要它信任何分数。

     实现：找查询与目标共有的**最长连续片段**（上限 8 字），
     比固定 3-gram 准（「不是为」是 2 个词粘的，「感受到」是一个词）。 */
  function cleanText(s) {
    return String(s || '').replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, '');
  }

  function longestShared(query, blob, maxLen) {
    const q = cleanText(query);
    const b = cleanText(blob);
    const cap = Math.min(maxLen || 8, q.length, b.length);
    for (let L = cap; L >= 2; L--) {
      const found = [];
      for (let i = 0; i + L <= q.length; i++) {
        const seg = q.slice(i, i + L);
        if (b.indexOf(seg) >= 0 && found.indexOf(seg) < 0) found.push(seg);
      }
      if (found.length) {
        /* 同一长度下取更长的原文字符数（更可能是完整词组），再按出现位置排 */
        found.sort(function (x, y) {
          if (y.length !== x.length) return y.length - x.length;
          return b.indexOf(x) - b.indexOf(y);
        });
        return found;
      }
    }
    return [];
  }

  /* 命中片段 + 目标里的原话上下文 */
  function hitSpans(text, tid, cap) {
    const it = idx();
    const t = it.byId[tid];
    if (!t) return [];
    const blob = (t.title || '') + ' ' + (t.summary || '') + ' ' + (t.content || '');
    const segs = longestShared(text, blob, 8);
    const df3 = df3Index();
    const df2 = gramIdx().df;
    const out = [];
    segs.forEach(function (seg) {
      const at = blob.indexOf(seg);
      if (at < 0) return;
      const s = Math.max(0, at - 16);
      const e = Math.min(blob.length, at + seg.length + 16);
      const ctx = (s > 0 ? '…' : '') + blob.slice(s, e).replace(/\s+/g, ' ').trim() +
        (e < blob.length ? '…' : '');
      /* df 取片段本身的：3 字用三字表，2 字用二字表，更长则取它所有 3 字子串里
         **最稀有**的那个（片段越长，包含的子串越多，用最稀有的那个代表整体罕见度）。 */
      let d = 0;
      if (seg.length >= 3) {
        let mn = 99999;
        for (let i = 0; i + 3 <= seg.length; i++) {
          const v = df3[seg.slice(i, i + 3)] || 0;
          if (v > 0 && v < mn) mn = v;
        }
        d = mn === 99999 ? 0 : mn;
      } else {
        d = df2[seg] || 0;
      }
      if (!d) d = 1;   /* 库里查不到（片段横跨了词边界）—— 当作极稀有，但也可能是碎片 */
      out.push({
        seg: seg,
        df: d,
        ctx: ctx.replace(seg, '**' + seg + '**')
      });
    });
    /* 先按片段长度降序（长的更可能是完整词组），再按 df 升序（稀有的更说明问题） */
    out.sort(function (a, b) {
      if (b.seg.length !== a.seg.length) return b.seg.length - a.seg.length;
      return a.df - b.df;
    });
    return out.slice(0, cap || 2);
  }

  function hitScore(qbag, tid, minHits) {
    const g = gramIdx();
    const tbag = g.bags[tid];
    if (!tbag) return 0;
    let wInt = 0;   /* 交集权重 */
    let wQ = 0;     /* 查询侧有效权重 */
    let hits = 0;
    qbag.forEach(function (x) {
      const d = g.df[x] || 0;
      /* d=0 说明库里根本没有这片词（idf 会除零）；d 超过 30% 的是「的了是我」这类噪音 */
      if (!d || d > g.n * 0.3) return;
      const idf = Math.log(1 + g.n / d);
      wQ += idf;
      if (tbag.has(x)) { wInt += idf; hits++; }
    });
    /* ★ 召回阈值故意放得很低（hits>=1）：
       本函数只负责「别漏」，排序和判断交给调用方那个 AI ——
       「这条支撑那条还是反驳那条」需要读懂意思，2-gram 读不懂。
       实测过：用户那段讲「投入方向」的话与《公务员考试（10月底）》
       语义高度相关，但字面只重合「投入/考试/产出/法考」4 个词，
       分数 0.039，跟无关条目的 0.05 分不开。字面匹配到不了语义。 */
    if (!wInt || hits < (minHits || 2)) return 0;
    let wT = 0;
    tbag.forEach(function (x) {
      const d = g.df[x] || 0;
      if (!d || d > g.n * 0.3) return;
      wT += Math.log(1 + g.n / d);
    });
    if (!wQ || !wT) return 0;
    /* ★ 分母取 sqrt(wQ·wT) —— 这是 TF-IDF 向量的余弦相似度：
         除以 wQ   → 长查询永远得低分（实测：讲投入方向那段和《公务员考试》
                     语义高度相关，却只有 0.039，跟无关条目分不开）；
         除以 min  → 短目标永远虚高（一条 13 个 bigram 的标题，
                     只因撞上「决策」一个词就拿到 0.158 排第一）。
       几何平均把两头都压住，只留下「两边都真正重合」的。 */
    return wInt / Math.sqrt(wQ * wT);
  }

  /* ---------- 视图 ---------- */
  function statusCount() {
    const it = idx();
    const c = { settled: 0, doubting: 0, dropped: 0, pending: 0 };
    it.list.forEach(function (t) {
      if (t.kind === 'topic') return;
      c[t.status] = (c[t.status] || 0) + 1;
    });
    return c;
  }

  /* 只有标题、没有正文的条目数（他留给自己的问题清单）。
     与 statusCount 分开报 —— 混在一起会把「36 个待写的题目」
     说成「36 条他想不清的信念」，性质完全不同。 */
  function blankCount() {
    const it = idx();
    let n = 0;
    it.list.forEach(function (t) {
      if (t.kind === 'topic') return;
      if (t._blank) n++;
    });
    return n;
  }

  function relCount() {
    const it = idx();
    const c = Object.create(null);
    it.rels.forEach(function (r) { c[r.type] = (c[r.type] || 0) + 1; });
    return c;
  }

  function brief(t) {
    return {
      id: t.id,
      title: t.title || '未命名',
      summary: t.summary || '',
      status: t.status || 'settled',
      kind: t.kind || 'view',
      scene: t.scene || '',
      sceneName: SCENE_LABEL[t.scene] || '',
      blank: !!t._blank
    };
  }

  function oneMd(t) {
    const it = idx();
    const L = [];
    L.push('# ' + (t.title || '未命名'));
    L.push('');
    const meta = ['状态：' + (STATUS_LABEL[t.status] || t.status)];
    /* 单读能查到软删除的条目（溯源用），但必须当场说明它已废弃 ——
       否则 AI 引用了废弃稿还以为自己找到了一条有效思想 */
    if (t.revoked) meta.push('⚠️ 已软删除（作者废弃，勿引用，仅存档）');
    if (t.scene && SCENE_LABEL[t.scene]) meta.push('领域：' + SCENE_LABEL[t.scene]);
    if (t.kind && t.kind !== 'view') meta.push('类型：' + (KIND_LABEL[t.kind] || t.kind));
    L.push('- ' + meta.join('　'));
    if (t.tags && t.tags.length) L.push('- 标签：' + t.tags.join('、'));
    L.push('');
    if (t.summary) { L.push('## 摘要'); L.push(''); L.push(t.summary); L.push(''); }
    if (t.content) { L.push('## 正文'); L.push(''); L.push(t.content); L.push(''); }
    const rels = it.relOf[t.id] || [];
    if (rels.length) {
      L.push('## 关联（' + rels.length + '）');
      L.push('');
      rels.forEach(function (r) {
        const out = r.from === t.id;
        const o = it.byId[out ? r.to : r.from];
        if (!o) return;
        L.push('- ' + (out ? '→' : '←') + ' ' + (REL_LABEL[r.type] || r.type) +
          '：' + (o.title || '未命名') + '　`' + o.id + '`');
      });
      L.push('');
    }
    return L.join('\n');
  }

  /* ---------- 批量取全文（2026-12-04 第七轮加） ----------
     这是「让 AI 自己判断」的关键入口，也是这一轮改动的核心。
     之前的 relate 只给 10 条 + 两个主题（约 2.6KB），却让 AI 相信那就是答案；
     真正相关的那条连候选都没进 —— 不是排序排低了，是材料压根没给。
     判断「是不是同一个意思」「这条支撑我还是要反驳我」，必须读全文，摘要不够。
     单条平均 500 字节，一次取 8 条约 4~6KB，这个代价换成准确的判断很划算。 */
  const MAX_IDS = 8;

  function idsView(list) {
    const it = idx();
    const ask = String(list || '').split(',')
      .map(function (x) { return x.trim(); })
      .filter(Boolean);
    const uniq = [];
    ask.forEach(function (x) { if (uniq.indexOf(x) < 0) uniq.push(x); });

    const got = [];
    const miss = [];
    uniq.slice(0, MAX_IDS).forEach(function (id) {
      const t = it.byId[id];
      if (t) got.push(t); else miss.push(id);
    });

    const L = ['# 批量全文（' + got.length + ' 条）', ''];
    if (uniq.length > MAX_IDS) {
      L.push('（你要了 ' + uniq.length + ' 条，只给前 ' + MAX_IDS + ' 条 —— 再多请分批取）');
      L.push('');
    }
    /* 找不到的 id 必须点名：静默跳过会让 AI 以为「库里没有这条」，
       而实际上可能只是 id 抄错了（第 N 次踩这个坑之后的规矩） */
    if (miss.length) {
      L.push('⚠️ 这些 id 在库里不存在（检查是否抄错）：' + miss.join('、'));
      L.push('');
    }

    got.forEach(function (t) {
      L.push('## ' + (t.title || '未命名'));
      L.push('');
      const meta = ['`' + t.id + '`', '状态：' + (STATUS_LABEL[t.status] || t.status)];
      if (t.revoked) meta.push('⚠️ 已软删除（勿引用）');
      /* 空壳要当场说清：只有标题的条目没有论述，
         拿它去判断「支撑 / 反驳 / 重复」是无从判断的 —— 别硬凑。 */
      if (t._blank) meta.push('⚠️ **只有标题，没有正文** —— 这是一条待写的问题，不是已成型的想法');
      if (t.scene && SCENE_LABEL[t.scene]) meta.push('领域：' + SCENE_LABEL[t.scene]);
      if (t.kind && t.kind !== 'view') meta.push('类型：' + (KIND_LABEL[t.kind] || t.kind));
      if (t.updated_at) meta.push('更新：' + String(t.updated_at).slice(0, 10));
      L.push('- ' + meta.join('　'));
      L.push('');
      L.push('**摘要**：' + (t.summary || '（作者没写摘要）'));
      L.push('');
      L.push('**正文**：');
      L.push('');
      L.push(t.content || '（空白）');
      L.push('');
      const rels = (it.relOf[t.id] || []).filter(function (r) {
        const o = it.byId[r.from === t.id ? r.to : r.from];
        return o && !o.revoked;
      });
      if (rels.length) {
        L.push('**已有关联**：' + rels.map(function (r) {
          const out = r.from === t.id;
          const o = it.byId[out ? r.to : r.from];
          return (out ? '→' : '←') + (REL_LABEL[r.type] || r.type) + ' ' + (o.title || '未命名');
        }).join('；'));
        L.push('');
      }
      L.push('---');
      L.push('');
    });

    if (got.length) {
      L.push('读完请自己判断：哪些是同一个意思（该合并）、哪些是支撑、哪些是反驳、');
      L.push('哪些只是用词相近但说的不是一回事。这类判断本接口做不了，只能你做。');
    }
    return { md: L.join('\n'), got: got, miss: miss };
  }

  /* ---------- 代表条目 ----------
     目录里每个主题列 3 条，让 AI 从内容反推「这个主题收什么」。
     光有主题名不够：「自我管理体系」这四个字看不出它收的是「回应别人给的建议」，
     而「禁止令牌与绿色许可令牌」这种名字不看条目根本猜不到是什么。

     选取规则必须是**确定性**的（同一份数据每次给同样 3 条），否则 AI 上一轮
     记住的标题这一轮变了，会以为自己读错了库。所以按内容长度降序、长度相同按 id，
     不按时间、不随机。长的那几条通常论述最完整，代表性也最好。 */
  function repsOf(tp, n) {
    const ids = (idx().children[tp.id] || []).slice();
    const kids = ids.map(function (id) { return idx().byId[id]; }).filter(Boolean);
    /* 空壳（只有标题）当代表条目没有意义 —— 主题本来就空，
       再列三个问句，看不出这个主题到底收什么。优先挑有论述的。 */
    const solid = kids.filter(function (t) { return !t._blank; });
    const pool = solid.length ? solid : kids;
    pool.sort(function (a, b) {
      const la = (a.content || '').length;
      const lb = (b.content || '').length;
      if (lb !== la) return lb - la;
      return String(a.id) < String(b.id) ? -1 : 1;
    });
    return pool.slice(0, n || 3);
  }

  function dirView() {
    const it = idx();
    const st = statusCount();
    const rc = relCount();
    const ground = (rc.supports || 0) + (rc.contradicts || 0) + (rc.requires || 0);
    const L = [];
    L.push('# 思想集 · 目录');
    L.push('');
    /* 数据源要明写：这次「速查卡说可读、实际 403」的教训是
       —— 看不见数据从哪来，就没法判断看到的是不是最新的。 */
    L.push('数据源：' + (_src === 'db'
      ? '云开发数据库（实时）'
      : '⚠️ 函数包内静态快照（读库失败，已降级 —— 可能不是最新）'));
    L.push('');
    L.push(it.list.length + ' 条　已定 ' + st.settled +
      ' · 存疑 ' + st.doubting + ' · 已弃 ' + st.dropped +
      (st.pending ? ' · **待审 ' + st.pending + '**' : ''));
    if (it.revoked.length) {
      L.push('（另有 ' + it.revoked.length + ' 条已软删除，不在上述统计与索引里）');
    }
    /* ★ 把「只有标题的问题」和「有正文的信念」分开报。
       实测：37 条存疑里 36 条是只有标题、正文全空的（存疑里正文超 200 字的有 0 条）。
       所以「存疑 37」这个数字一直被误读 —— 它不是 37 个悬而未决的判断，
       是 **36 个他留给自己的待写问题 + 1 条真的存疑**。
       混着报，AI 会把「一个问句」当成「一条信念」去引用、去支撑、去反驳。 */
    const blanks = blankCount();
    if (blanks) {
      L.push('其中 **' + blanks + ' 条只有标题、没有正文** —— 那是待写的问题，不是已成型的想法。');
      L.push('   做支撑/反驳/查重分析时用 `?only=claims` 排除它们；想看他还没想清楚什么用 `?only=questions`。');
    }
    L.push('');
    L.push('关系：' + Object.keys(rc).map(function (k) {
      return (REL_LABEL[k] || k) + ' ' + rc[k];
    }).join(' · '));
    L.push('');
    if (!ground) {
      L.push('⚠️ **目前 0 条依据关系**（支撑/反驳/前提）。这些是分组好的笔记，不是论证链 ——');
      L.push('   所以「某条有没有依据」这个问题，现在对任何一条的答案都是「没有」。');
      L.push('   这个只能靠「读完再写回去」长出来：发现 A 支撑 B，就用 write_thought 的 rel 写进去（待审）。');
      L.push('');
    }
    /* thoughts/3：18 个主题节点并入 8 个领域属性（2026-12-06）。
       主题节点和归属线都删了，所以这里按 t.scene 分组，
       而不是再遍历 it.topics（那会是空的）。 */
    L.push('## 领域（8 个场景，每个列 3 条代表条目，用来看清它收的是什么）');
    L.push('');
    /* ★ 2026-12-06：读地图的时候顺手把「类型判据」给出去。
       目录是外部 AI 最先读到的东西（约 3 KB），在这里写一句比写在别处有效 ——
       它写新条目时的类型选择，就是照着这一句做的。 */
    L.push('类型只有四层，判据是「这句话的作者是谁」：' +
      KIND_ORDER.map(function (k) { return k + ' ' + KIND_LABEL[k]; }).join(' / ') +
      '。作者不是用户 → 材料；是他且在判断 → 观点；能照着做 → 方法；在约束自己 → 边界。');
    L.push('');
    const byScene = Object.create(null);
    it.list.forEach(function (t) {
      if (t.kind === 'topic') return;
      const sc = SCENE_LABEL[t.scene] ? t.scene : 'base';
      (byScene[sc] || (byScene[sc] = [])).push(t);
    });
    SCENE_ORDER.forEach(function (sc) {
      const kids = byScene[sc] || [];
      if (!kids.length) return;
      const d = kids.filter(function (t) { return t.status === 'doubting'; }).length;
      L.push('- **' + SCENE_LABEL[sc] + '** ' + kids.length + ' 条' +
        (d ? '（存疑 ' + d + '）' : '') + '　`' + sc + '`');
      kids.slice(0, 3).forEach(function (t) {
        L.push('    - ' + (t.title || '未命名') + '　`' + t.id + '`');
      });
    });
    L.push('');
    /* ★ 「我还没想清楚什么」单独一节。
       这 36 条不是垃圾，是主人留给自己的题目 —— 对 AI 是有用的信号：
       他在纠结什么，比他已定的结论更能说明他当前的处境。 */
    if (blanks) {
      L.push('## 只有标题的问题（' + blanks + ' 条 —— 他留给自己的待写题目）');
      L.push('');
      L.push('这些**没有论述**，不能当信念引用。列出来是为了让你知道他在纠结什么。');
      L.push('');
      it.list.filter(function (t) {
        return t.kind !== 'topic' && t._blank;
      }).forEach(function (t) {
        const tp = it.topicOf[t.id] ? it.byId[it.topicOf[t.id]] : null;
        L.push('- ' + (t.title || '未命名') + (tp ? '（' + tp.title + '）' : '') + '　`' + t.id + '`');
      });
      L.push('');
    }
    /* 这段是给 AI 的免责声明，必须显眼。
       实测过的教训：某条标题写「我基本上不怀疑自己」，正文第一句是
       「我不是一个努力的人」—— 摘要和标题字面相反。光看标题就判断，
       一定会错，而且错得很自信。 */
    L.push('⚠️ **标题会骗人**：上表只是标题，判断内容必须展开主题或按 id 读全文。');
    L.push('   库里有一条标题写「我基本上不怀疑自己」，正文开头却是「我不是一个努力的人」——');
    L.push('   只看标题就下结论，会错得很自信。');
    L.push('');
    L.push('## 往下读');
    L.push('');
    L.push('- `?topic=<领域名>` —— 那个领域下全部条目的标题 + 摘要（底层 / 工作 / 钱与消费 / 家庭 / 人际 / 身体与健康 / 学习与成长 / 自我）');
    L.push('- `?ids=<id1,id2,...>` —— **批量取全文**（最多 8 条），判断支撑/反驳/重复都靠它');
    L.push('- `?id=<id>` —— 单条全文 + 全部关联');
    L.push('- `?q=关键词` —— 关键词检索（人找东西用；不判断语义）');
    L.push('- `?relate=一段话` —— 字面线索 + 地图（**不替你判断**，只告诉你「哪些字撞上了」）');
    L.push('- `?only=claims` —— 只要有正文的条目（做分析时用这个）');
    L.push('- `?only=questions` —— 只要那些只有标题的待写问题');
    L.push('- `?status=settled|doubting|pending|dropped` —— 按状态筛');
    return L.join('\n');
  }

  function topicView(key, st, only) {
    const it = idx();
    const k = String(key || '').trim();

    /* thoughts/3：领域已经是单值属性。先按 8 个场景（id 或中文名）匹配，
       匹配不上再退回旧的主题节点 —— 兼容还没迁的存量数据。 */
    const scKey = SCENE_LABEL[k] ? k : (SCENE_KEY[k] || null);
    if (scKey) {
      let kids = it.list.filter(function (t) {
        return t.kind !== 'topic' && (SCENE_LABEL[t.scene] ? t.scene : 'base') === scKey;
      });
      if (st) kids = kids.filter(function (t) { return t.status === st; });
      if (only === 'claims') kids = kids.filter(function (t) { return !t._blank; });
      if (only === 'questions') kids = kids.filter(function (t) { return t._blank; });
      return { topic: { id: scKey, title: SCENE_LABEL[scKey] }, items: kids };
    }

    const tp = it.byId[k] || it.topics.filter(function (x) {
      return (x.title || '') === k || (x.title || '').indexOf(k) >= 0;
    })[0] || null;
    if (!tp) {
      return { err: '没有这个领域：' + k + '。现有领域：' +
        SCENE_ORDER.map(function (x) { return SCENE_LABEL[x]; }).join('、') };
    }
    let kids = (it.children[tp.id] || []).map(function (id) { return it.byId[id]; })
      .filter(Boolean);
    if (st) kids = kids.filter(function (t) { return t.status === st; });
    if (only === 'claims') kids = kids.filter(function (t) { return !t._blank; });
    if (only === 'questions') kids = kids.filter(function (t) { return t._blank; });
    return { topic: tp, items: kids };
  }

  /* ---------- 关键词检索 ----------
     ★ 2026-12-04 改（第七轮）：这里**不判断语义**，只负责「这个词在哪出现过」。
       语义判断交给调用方的大模型 —— 它读得到全文，比任何打分都准。

     ★ 改之前的问题（白守实测指出）：只要整串关键词在某条里出现过，分数恒为 1.00，
       标题再命中就 +0.35。于是搜「时间」出 30 条，24 条全是 1.00 —— **同分等于没排序**，
       只能人肉从 30 条里挑。根源是把「是否命中」当成了「有多相关」。

     ★ 现在按「命中密度」排：出现次数（取对数，防止长文本堆砌碾压）+ 标题加权 + 摘要加权。
       这仍然只是字面统计，但至少同分档被拆开了，30 条能排出先后。 */
  const W_TITLE = 0.35;
  const W_SUMMARY = 0.2;

  function countOf(hay, needle) {
    if (!needle) return 0;
    let n = 0, i = 0;
    for (;;) {
      const k = hay.indexOf(needle, i);
      if (k < 0) break;
      n++; i = k + needle.length;
      if (n > 50) break;
    }
    return n;
  }

  function searchView(kw, st, limit, only) {
    const it = idx();
    const qbag = grams(kw);
    const plain = String(kw).toLowerCase();
    const out = [];
    it.list.forEach(function (t) {
      if (t.kind === 'topic') return;
      if (st && t.status !== st) return;
      if (only === 'claims' && t._blank) return;
      if (only === 'questions' && !t._blank) return;
      const title = (t.title || '').toLowerCase();
      const sum = (t.summary || '').toLowerCase();
      const body = (t.content || '').toLowerCase();
      let s = 0;
      if (plain && (title + ' ' + sum + ' ' + body).indexOf(plain) >= 0) {
        const n = countOf(body, plain) + countOf(sum, plain) + countOf(title, plain) * 2;
        s = 1 + Math.min(0.5, 0.12 * Math.log2(1 + n));
        if (title.indexOf(plain) >= 0) s += W_TITLE;
        if (sum.indexOf(plain) >= 0) s += W_SUMMARY;
      } else {
        s = hitScore(qbag, t.id);
      }
      if (s > 0.02) out.push({ t: t, s: s });
    });
    out.sort(function (a, b) {
      if (Math.abs(b.s - a.s) > 1e-9) return b.s - a.s;
      /* 同分时长的在前：内容多的通常更完整，至少比随机的强 */
      return (b.t.content || '').length - (a.t.content || '').length;
    });
    return out.slice(0, limit);
  }

  /* ---------- 主题聚类：找落点的第二路召回 ----------
     用户的库已经按 18 个主题分好组，主题本身就是人工确认过的语义聚类。
     新想法在字面上可能一条都对不上，但它要落的位置几乎一定在某个主题里。
     所以「字面 Top N」之外再给一路「最像的 2 个主题下的条目」，
     覆盖语义相关但用词不同的情况（例如讲脱产考公的风险，
     标题却写成「单选一条路」，字面零重合）。 */
  function topicRank(qbag) {
    const it = idx();
    const out = [];
    /* thoughts/3：主题节点没了，改用 8 个领域做聚类。
       领域同样是人工确认过的语义聚类，作用完全一样。 */
    const groups = SCENE_ORDER.map(function (sc) {
      return {
        id: sc,
        title: SCENE_LABEL[sc],
        ids: it.list.filter(function (t) {
          return t.kind !== 'topic' && (SCENE_LABEL[t.scene] ? t.scene : 'base') === sc;
        }).map(function (t) { return t.id; })
      };
    });
    groups.forEach(function (tp) {
      const ids = tp.ids;
      const kids = [];
      ids.forEach(function (id) {
        const t = it.byId[id];
        if (t) kids.push({ t: t, s: hitScore(qbag, id, 1) });
      });
      kids.sort(function (a, b) { return b.s - a.s; });
      let sum = 0;
      let best = 0;
      kids.forEach(function (x) { sum += x.s; if (x.s > best) best = x.s; });
      const avg = ids.length ? sum / ids.length : 0;
      out.push({ tp: { id: tp.id, title: tp.title }, kids: kids, count: ids.length, best: best, avg: avg, rank: best * 2 + avg });
    });
    out.sort(function (a, b) { return b.rank - a.rank; });
    return out;
  }

  /* ---------- 入口 ---------- */
  async function run(event, headers) {
    if (!(await aiAuthToken(event, headers))) {
      return fail(401, '未授权。请确认地址里的 token 正确（本接口只读，token 可被随时吊销换新）');
    }
    let meta = null;
    try { meta = await readAiMeta(); } catch (e) { meta = null; }
    if (meta && !aiEnabledOf(meta, 'thoughts')) return fail(403, '这个数据集已被关闭');

    const q = aiQ(event);
    const st = String(q.status || '').trim();
    /* only=claims（默认）只要有正文的；only=questions 只要只有标题的。
       为什么要这个开关：查重、判断支撑/反驳，只能拿有论述的东西比 ——
       一条只有标题的条目没有内容，拿它比什么都是空对空。
       但「他还没想清楚什么」本身是有价值的信息，所以另一个方向也留着。 */
    const only = String(q.only || '').trim().toLowerCase();
    let limit = parseInt(q.limit, 10);
    if (!limit || limit < 1) limit = DEF_LIMIT;
    if (limit > MAX_LIMIT) limit = MAX_LIMIT;

    const it = await ensureIdx();
    const id = String(q.id || '').trim();
    const relate = String(q.relate || '').trim();
    const topic = String(q.topic || '').trim();
    const kw = String(q.q || '').trim();

    /* 单条：全文 + 关联 */
    if (id) {
      const t = it.byId[id];
      if (!t) return fail(404, '没有这个 id 的思想：' + id);
      return mdOrJson(q, oneMd(t), {
        thought: {
          id: t.id, title: t.title, summary: t.summary, content: t.content,
          status: t.status, kind: t.kind, scene: t.scene || '', tags: t.tags || []
        },
        relations: (it.relOf[t.id] || []).map(function (r) {
          const out = r.from === t.id;
          const o = it.byId[out ? r.to : r.from];
          return {
            type: r.type, dir: out ? 'out' : 'in',
            other: o ? { id: o.id, title: o.title } : null
          };
        })
      });
    }

    /* 批量取全文：优先级最高，因为它是「让 AI 自己判断」的入口 */
    const ids = String(q.ids || '').trim();
    if (ids) {
      const r = idsView(ids);
      return mdOrJson(q, r.md, {
        count: r.got.length,
        missing: r.miss,
        thoughts: r.got.map(function (t) {
          const b = brief(t);
          b.content = t.content || '';
          b.updated_at = t.updated_at || '';
          return b;
        })
      });
    }

    /* 找落点：给一段话 → 给材料，不给判断（2026-12-04 第七轮重写）
       ★ 上一版这里输出「字面分 0.10 / 0.07 …」再加一句
         「一条都对不上的，说明它真是新的」—— 两样都是错的：
         分数让人以为它测的是「像不像」，其实只测「有没有共同的二字词」；
         那句话更糟，它让调用方在 0.10 分时直接判定「库里没有」。
         白守拿「记录生活是为了让自己感受到时间」实测：0.10 分排第一的是
         「贷款存钱（很难感受到压力）」—— 得分全部来自「感受 / 受到」三个字的巧合，
         而真正相关的「生命的长度与厚度」只有 0.02，连候选都没进。
       ★ 所以改成：不给分数，给「撞上了哪几个词」+ 主题清单 + 明确的下一步。
         判断权交回调用方的大模型 —— 它读得到全文，比任何打分都准。 */
    if (relate) {
      const qbag = grams(relate);
      const scored = [];
      const skippedBlank = [];
      it.list.forEach(function (t) {
        if (t.kind === 'topic') return;
        /* 空壳默认不进候选：只有标题的条目没有论述，
           拿它跟新想法比「像不像」是空对空，纯噪音。
           真要看它们（他在纠结什么），用 ?only=questions。 */
        if (t._blank && only !== 'questions') { skippedBlank.push(t); return; }
        if (only === 'claims' && t._blank) return;
        /* ★★ 召回不再用 hitScore 的「至少命中 2 个词」门槛。
           那个门槛当初的理由是「别漏」，但实测它漏的正是最该出现的：
           讲「主观时间体验决定生命厚度」那条，与「记录生活是为了让自己感受到时间」
           只共享「时间」一个 2-gram → hits=1 → 得分 0 → **连候选都进不了**。
           而它恰恰是最相关的那条。
           改用「有没有 ≥2 字的共有片段」做召回：片段本身就是信号，
           至于这个片段是真词还是巧合，**交给上下文去判断**（下面会给出原话）。 */
        const blob = (t.title || '') + ' ' + (t.summary || '') + ' ' + (t.content || '');
        let any2 = false;
        qbag.forEach(function (g2) { if (blob.indexOf(g2) >= 0) any2 = true; });
        if (!any2) return;
        scored.push({ t: t, s: hitScore(qbag, t.id), words: hitSpans(relate, t.id, 2) });
      });
      /* ★ 排序：先看「撞上的片段有多长」（长的更可能是完整词组），
         再看「这个片段在库里多稀有」，最后才看字面分。
         白守实测：上一版 12 条候选全是「不知道 / 是为了 / 不是 / 感受到」
         这种虚词撞车 —— 全是库里到处都是的词，撞上它们说明不了任何事。
         稀有度用实测数据算：这个片段在 293 条里被多少条用到。
         越少越说明问题（撞上「厚度」2 条是真线索，撞上「不是」77 条是废话）。 */
      scored.forEach(function (x) { if (!x.words) x.words = hitWords(relate, x.t.id, qbag); });
      scored.sort(function (a, b) {
        const la = a.words.length ? a.words[0].seg.length : 0;
        const lb = b.words.length ? b.words[0].seg.length : 0;
        if (la !== lb) return lb - la;
        const da = a.words.length ? a.words[0].df : 9999;
        const db = b.words.length ? b.words[0].df : 9999;
        if (da !== db) return da - db;
        return b.s - a.s;
      });
      /* ★★ 只把「撞上 3 字以上片段」的列出来，2 字命中的一律不列。
         实测（本地复现，白守那句话）：293 条里 163 条有字面命中，
         其中**只有 16 条撞上 3 字以上**，剩下 147 条全是「不是」「时间」「记录」
         这种到处都是的 2 字词 —— 2 字信号在这个库上根本没有判别力：
           真正相关那条（讲主观时间体验决定生命厚度）撞的是「不是」(df=77) 和「时间」(df=30)，
           排到第 53~60 位，捞不出来；
           而「否则」(df=3)、「据是」(df=2) 这种跨词边界的碎片反而 df 最低、最靠前。
         ★ df 在 2 字片段上是**反的**：真词被反复使用所以 df 高，碎片每次切法不同所以 df 低。
           所以既不能按 df 升序也不能按 df 降序救它 —— 2 字命中这个信号本身没用。
         ★ 于是不列。列出来只是给 AI 一堆噪音，还挤掉了真正有信息的 3 字命中。
           **语义相关的召回靠主题展开**（下面有全部 18 个主题），不靠 2 字词。 */
      const allStrong = scored.filter(function (x) {
        return (x.words || []).some(function (w) { return w.seg.length >= 3; });
      });
      const allWeak = scored.filter(function (x) {
        return !(x.words || []).some(function (w) { return w.seg.length >= 3; });
      });
      const cap = Math.min(limit, 16);
      const flat = allStrong.slice(0, cap);
      const ranked = topicRank(qbag).slice(0, 3);

      const L = ['# 找落点 · 材料', ''];
      L.push('**这个接口不做语义判断。** 下面列的是「字面上撞上了哪些词」，不是「哪些相关」。');
      L.push('意思相同但用词不同的条目，这里一定会漏 —— **漏了不代表库里没有**。');
      L.push('');
      L.push('要判断重复 / 支撑 / 反驳，请用 `?ids=` 取全文自己读。');
      if (skippedBlank.length) {
        L.push('');
        L.push('（另有 ' + skippedBlank.length + ' 条只有标题的待写问题没进候选 —— ' +
          '它们没有论述，比不了。想知道他在纠结什么，用 `?only=questions`）');
      }
      L.push('');

      if (!flat.length) {
        L.push('## 一、字面撞上的条目：0 条');
        L.push('');
        L.push('**这不等于「这是新的」。** 只是这句话里没有一个二字词在库里出现过。');
        L.push('换几种说法再试，或者按下面的主题一个个展开看。');
      } else {
        L.push('## 一、字面撞上的 ' + flat.length + ' 条');
        L.push('');
        L.push('每条给出**撞上的原文片段**和它在目标里的**原话上下文** ——');
        L.push('「撞上感受到」和「撞上感受到压力」是两回事，看上下文就知道该不该当回事。');
        L.push('括号里的「库里 N 条用到」是这段字在全库的常见程度：N 越大越常见，撞上它越说明不了什么。');
        L.push('');
        /* 只展示 strong 组（撞上 3 字以上片段的）；weak 组只报数量，不列条目。 */
        const strong = flat;
        const weak = allWeak;
        const dump = function (arr, head, note) {
          if (!arr.length) return;
          L.push('### ' + head + '（' + arr.length + ' 条）' + (note ? '　' + note : ''));
          L.push('');
          arr.forEach(function (x) {
            const b = brief(x.t);
            const words = x.words || [];
            L.push('- **' + b.title + '**（' + b.status + (b.sceneName ? ' · ' + b.sceneName : '') + '）`' + b.id + '`');
            if (!words.length) {
              L.push('  　撞上：（只有零散单字重合，没有可用的片段）');
            } else {
              words.forEach(function (w) {
                L.push('  　撞上「' + w.seg + '」（库里 ' + w.df + ' 条用到）→ 原话：' + w.ctx);
              });
              /* 全是常用词时当场说破，别让 AI 以为是线索 */
              if (words.every(function (w) { return w.df >= 30; })) {
                L.push('  　↑ 全是常用词撞车，这条基本是巧合，别当相关');
              }
            }
            if (b.summary) L.push('  　' + b.summary);
          });
          L.push('');
        };
        dump(strong, '撞上 3 字以上片段的（' + strong.length + ' 条）—— 大概率是真词组，先看这组');
        if (weak.length) {
          L.push('（另有 ' + weak.length + ' 条只撞上 2 个字 —— 「不是」「时间」「记录」这类到处都是的词，' +
            '列出来是噪音，不列。**语义相关的靠下面 8 个领域去找。**）');
          L.push('');
        }
      }
      L.push('');

      /* ★ 这里必须给**全部 18 个主题**，不能只给字面最接近的 3 个。
         实测踩过的坑：问「记录生活是为了让自己感受到时间」，字面最接近的是
         「自我认知 / 职场与事业 / 世界观·终极」，而真正相关的那条
         （「关于生命的长度、人生的长度和质量」，讲主观时间体验决定生命厚度）
         在「人生观」主题里 —— 只有 3 条，且条数最少（3 条）。
         AI 如果顺着「最接近的 3 个」去找，就永远找不到它。
         ★ 所以：**语义相关的召回靠主题展开，不靠字面排序**。
           主题名本身携带语义（「人生观」「禁止令牌与绿色许可令牌」），
           给全 18 个，AI 自己认。成本只有几百字节。 */
      const hotIds = ranked.map(function (r) { return r.tp.id; });
      const allTps = SCENE_ORDER.map(function (sc) {
        return {
          id: sc,
          title: SCENE_LABEL[sc],
          n: it.list.filter(function (t) {
            return t.kind !== 'topic' && (SCENE_LABEL[t.scene] ? t.scene : 'base') === sc;
          }).length
        };
      }).sort(function (a, b) { return b.n - a.n; });
      L.push('## 二、全部 ' + allTps.length + ' 个领域（★ = 字面最接近的，**但语义相关的往往在没打星的领域里**）');
      L.push('');
      allTps.forEach(function (tp) {
        const n = tp.n;
        const hot = hotIds.indexOf(tp.id) >= 0;
        L.push('- ' + (hot ? '★ ' : '') + (tp.title || '未命名') + '（' + n + ' 条）`?topic=' + tp.id + '`');
      });
      L.push('');

      if (ranked.length) {
        L.push('### 字面最接近的 3 个领域，里面最像的几条');
        L.push('');
        ranked.forEach(function (r) {
          L.push('**' + (r.tp.title || '未命名') + '**（共 ' + r.count + ' 条）`?topic=' + r.tp.id + '`');
          L.push('');
          const show = r.kids.filter(function (x) { return x.s > 0; }).slice(0, 5);
          if (show.length) {
            show.forEach(function (x) {
              const b = brief(x.t);
              L.push('- ' + b.title + '（' + b.status + '）`' + b.id + '`');
            });
          } else {
            L.push('（这个领域下的条目字面都不重合，但领域整体最接近 —— 值得展开看）');
          }
          L.push('');
        });
      }

      L.push('---');
      L.push('怎么找语义相关的：');
      L.push('  1. 上面 8 个领域全在里面 —— 领域名本身就带语义，自己认哪个像；');
      L.push('  2. `?topic=<领域>` 展开那个领域（标题 + 摘要），一条条读；');
      L.push('  3. 挑出真该细看的 3~8 条 → `?ids=<id1,id2,...>` 取全文 → 自己判断。');
      L.push('**不要因为上面没列出来就说不存在** —— 这里只覆盖字面重合的部分。');
      return mdOrJson(q, L.join('\n'), {
        hint: '字面线索，不是语义判断；漏了不代表没有',
        flatCount: flat.length,
        flat: flat.map(function (x) {
          const b = brief(x.t);
          b.shared = (x.words || hitWords(relate, x.t.id, qbag));
          return b;
        }),
        topics: ranked.map(function (r) {
          return {
            id: r.tp.id, title: r.tp.title, count: r.count,
            items: r.kids.filter(function (x) { return x.s > 0; }).slice(0, 5).map(function (x) {
              const b = brief(x.t);
              b.shared = (x.words || hitWords(relate, x.t.id, qbag));
              return b;
            })
          };
        })
      });
    }

    /* 主题下 */
    if (topic) {
      const r = topicView(topic, st, only);
      if (r.err) return fail(404, r.err);
      const items = r.items.slice(0, limit);
      const L = ['# ' + (r.topic.title || '未命名') + '（' + r.items.length + ' 条）', ''];
      const tp = r.topic.summary || r.topic.content;
      if (tp) { L.push(tp); L.push(''); }
      items.forEach(function (t) {
        L.push('- **' + (t.title || '未命名') + '**（' + (STATUS_LABEL[t.status] || t.status) +
          (t._blank ? ' · **只有标题，没写正文**' : '') + '）`' + t.id + '`');
        if (t.summary) L.push('  ' + t.summary);
      });
      if (r.items.length > items.length) {
        L.push('');
        L.push('（还有 ' + (r.items.length - items.length) + ' 条，用 limit/offset 翻）');
      }
      return mdOrJson(q, L.join('\n'), {
        topic: { id: r.topic.id, title: r.topic.title, total: r.items.length },
        items: items.map(brief)
      });
    }

    /* 关键词搜索 */
    if (kw) {
      const hits = searchView(kw, st, limit, only);
      const L = ['# 搜索「' + kw + '」→ ' + hits.length + ' 条', ''];
      if (!hits.length) L.push('没有命中。换个说法，或者用 `?relate=一段话` 让我按意思找。');
      hits.forEach(function (x) {
        const b = brief(x.t);
        L.push('- `' + x.s.toFixed(2) + '` **' + b.title + '**（' + b.status +
          (b.sceneName ? ' · ' + b.sceneName : '') +
          (x.t._blank ? ' · **只有标题，没写正文**' : '') + '）`' + b.id + '`');
        if (b.summary) L.push('  ' + b.summary);
      });
      return mdOrJson(q, L.join('\n'), {
        query: kw,
        count: hits.length,
        items: hits.map(function (x) { const b = brief(x.t); b.score = Number(x.s.toFixed(3)); return b; })
      });
    }

    /* 默认：目录 */
    const dirJson = {
      total: it.list.length,
      scenes: SCENE_ORDER.length,
      relations: it.rels.length,
      status: statusCount(),
      relTypes: relCount(),
      sceneList: SCENE_ORDER.map(function (sc) {
        return {
          id: sc, title: SCENE_LABEL[sc],
          count: it.list.filter(function (t) {
            return t.kind !== 'topic' && (SCENE_LABEL[t.scene] ? t.scene : 'base') === sc;
          }).length
        };
      }),
      howToRead: ['?topic=', '?id=', '?q=', '?relate=', '?status=']
    };
    return mdOrJson(q, dirView(), dirJson);
  }

  /* =========================================================
   * 写（2026-12-04 第五轮加）
   * ---------------------------------------------------------
   * 这里是**唯一**允许 AI 落笔的地方。三条铁律，写死在代码里而不是写在提示词里：
   *
   * 1) 新写入只能是 pending（待审）。
   *    允许 AI 直接写 settled 等于让它在没人看的情况下修改信念 ——
   *    库里会慢慢长出一堆「AI 觉得对的句子」，而每一条都盖着他的章。
   *
   * 2) 改一条已经 settled 的内容，状态自动降回 pending。
   *    这条比第 1 条更要紧：AI 改不了状态，但能改正文 —— 如果改完还是「已定」，
   *    等于绕过第 1 条。降级是让改动重新进入人的视线，不是惩罚 AI。
   *
   * 3) 修订必留痕（revisions）。改几轮之后人会忘记原话，那是争吵的起点。
   *
   * 不做 delete：软删也不给。弃用的表达方式是 status=dropped，可恢复、可见。
   * ========================================================= */
  const AI_STATUS = { pending: 1, doubting: 1, dropped: 1 };
  const REL_TYPES = { derives: 1, supports: 1, contradicts: 1, abstracts: 1, requires: 1, relates: 1 };
  const W_MAX = { title: 200, summary: 600, content: 12000, note: 500 };

  function newId(prefix) { return prefix + crypto.randomBytes(4).toString('hex'); }
  function nowIso() { return new Date().toISOString(); }
  function cut(v, n) { return String(v == null ? '' : v).slice(0, n); }

  /* 新节点没有画布坐标 → 网页端会画到原点并跟别的节点叠在一起。
     给一个「贴着主题往下排」的保守位置，人再拖走。
     不追求好看：布局是人的事，AI 负责内容。

     ★ 2026-12-05 重写。旧实现是 bx+260 / by+200+(n%8)*150，其中 n 取的是
       **全库条数**、不是「这个主题下的第几条」，于是：
         · 每写一条，行号就跳一次，跟主题里已有的节点完全不相干；
         · 8 条一个循环，第 9 条必然撞回第 1 条，位置直接叠住。
       这就是「AI 写进去的位置很随意」的真正原因 —— 不是随机，是算错了。
     新规则：贴着这个主题**已有的子节点**排网格，从左上往右下扫第一个空格，
       并且跟全库任何节点都不重叠。
       于是坐标的含义变成：**主题（落在哪一片）+ 到达顺序（占第几格）**。 */
  const GRID = { w: 220, h: 134, cols: 6, rows: 12 };

  function guessLayout(it, sceneId) {
    /* thoughts/3：主题节点已删，起点改成「该领域现有节点的左上角」——
       新条目接在同领域已有条目旁边，而不是散到画布中央。 */
    let baseX = 240;
    let baseY = 240;
    const kids = sceneId ? it.list.filter(function (t) {
      return t.kind !== 'topic' && (SCENE_LABEL[t.scene] ? t.scene : 'base') === sceneId;
    }) : [];
    let minX = Infinity;
    let minY = Infinity;
    kids.forEach(function (t) {
      if (!t.layout) return;
      const x = Number(t.layout.x);
      const y = Number(t.layout.y);
      if (isFinite(x) && x < minX) minX = x;
      if (isFinite(y) && y < minY) minY = y;
    });
    if (isFinite(minX)) baseX = minX;
    if (isFinite(minY)) baseY = minY;

    /* 全库占位图：用「距离小于 0.75 格」近似，因为存量坐标并不都整齐对齐 */
    const taken = [];
    it.list.forEach(function (t) {
      if (!t.layout) return;
      const x = Number(t.layout.x);
      const y = Number(t.layout.y);
      if (isFinite(x) && isFinite(y)) taken.push([x, y]);
    });
    function free(x, y) {
      for (let i = 0; i < taken.length; i++) {
        if (Math.abs(taken[i][0] - x) < GRID.w * 0.75 &&
            Math.abs(taken[i][1] - y) < GRID.h * 0.75) return false;
      }
      return true;
    }

    for (let row = 0; row < GRID.rows; row++) {
      for (let col = 0; col < GRID.cols; col++) {
        const x = Math.round(baseX + col * GRID.w);
        const y = Math.round(baseY + row * GRID.h);
        if (free(x, y)) return { x: x, y: y };
      }
    }
    /* 兜底：宁可离远一点，也不要叠在一起 */
    return { x: Math.round(baseX), y: Math.round(baseY + GRID.rows * GRID.h) };
  }

  async function writeNode(doc) {
    const out = Object.assign({}, doc);
    out._id = out.id;
    delete out.id;
    out.schema = 'thoughts/1';
    await db.collection('th_nodes').add(out);
    return doc.id;
  }

  async function writeLink(rel) {
    const out = Object.assign({}, rel);
    out._id = out.id;
    delete out.id;
    await db.collection('th_links').add(out);
    return rel.id;
  }

  /* 落库后的缓存必须立刻失效，否则 AI 写完马上读还是旧的（TTL 60s）。
     这是「写-读一致性」问题，不是性能问题。 */
  /* ★ 写完必须把三份缓存都清掉。
     原来只清了 _idxAt（索引本身），漏了 _gm（词频索引）——
     后果：AI 刚写进去的条目，relate 永远搜不到它（词频表里根本没这条）。
     写完立刻读能看不到自己的写入，等于写通道没有闭环。 */
  function bust() { _idxAt = 0; _gm = null; _df3 = null; }

  async function applyWrite(body, writer) {
    if (!db) return { ok: false, code: 503, msg: '写通道不可用：云函数没有注入数据库句柄' };
    const b = body || {};
    const act = String(b.action || '').trim();
    const w = cut(writer || b.writer || 'ai', 20);
    let it = await ensureIdx();
    const at = nowIso();

    /* ---------- add ---------- */
    if (act === 'add') {
      /* ★ 落位必须基于**最新的**坐标表。索引缓存 TTL 是 60s，而 AI 经常在
         几十秒内连写好几条 —— 第二条如果拿的是第一条写入前的缓存，
         算出来的空格跟第一条一模一样，两个节点就叠死了（2026-12-05 实测到）。
         所以这里先 bust 再重读一次，代价是一次集合查询，换的是不重叠。 */
      bust();
      it = await ensureIdx();
      const title = cut(b.title, W_MAX.title).trim();
      if (!title) return { ok: false, code: 400, msg: 'add 需要 title' };
      const summary = cut(b.summary, W_MAX.summary).trim();
      const content = cut(b.content, W_MAX.content).trim();

      /* 同标题去重：AI 很容易把一句话重复写两遍，而人不会去 310 条里比对。
         只拦「标题完全一样」这一种，不做模糊匹配 —— 宁可多一条，不要吞掉一条。 */
      const dup = it.list.filter(function (t) {
        return t.kind !== 'topic' && (t.title || '').trim() === title;
      })[0];
      if (dup) {
        return {
          ok: false, code: 409,
          msg: '库里已经有同名条目：' + dup.id + '（' + (STATUS_LABEL[dup.status] || dup.status) + '）。' +
            '要么用 edit 改它，要么换个更具体的标题。',
          id: dup.id
        };
      }

      /* 领域：接受 id（work / money…）或中文名（工作 / 钱与消费）。
         thoughts/3 起领域是**属性**，不再建归属线 —— 所以这里只写 doc.scene。
         ★ 2026-12-06 改：**必须给，且必须对**。
           原来「对不上就置空」的后果是条目静默掉进「底层」——
           AI 以为写对了，人三个月后才发现 40 条躺在底层。静默兜底是最坏的一种。
           给了但写错 → 400 并列出 8 个值；没给 → 400，并说明「确实不属于任何领域才用 base/底层」。 */
      const wantScene = cut(b.scene || b.topic, 60).trim();
      if (!wantScene) {
        return {
          ok: false, code: 400,
          msg: 'add 必须给 scene（领域）。可用：' +
            SCENE_ORDER.map(function (x) { return x + '=' + SCENE_LABEL[x]; }).join(' / ') +
            '。确实不属于任何具体领域才用 base（底层）—— 不要因为「想不出归哪」就默认底层。'
        };
      }
      const sceneId = SCENE_LABEL[wantScene] ? wantScene : (SCENE_KEY[wantScene] || '');
      if (!sceneId) {
        return {
          ok: false, code: 400,
          msg: '领域「' + wantScene + '」不在 8 个场景里。可用：' +
            SCENE_ORDER.map(function (x) { return x + '=' + SCENE_LABEL[x]; }).join(' / ')
        };
      }

      /* 类型：四层 + 旧值翻译 + 非法报错（见文件头 KIND_META 的注释）。
         ★ 为什么不在 schema 里就卡死：MCP 客户端对 enum 的校验是「看客户端心情」的，
           有的直接透传。闸门必须在服务端，否则换个客户端就绕过去了。 */
      const askedKind = cut(b.kind, 20).trim();
      let kind = askedKind || 'view';
      const kindAliased = KIND_ALIAS[kind] ? kind : '';
      if (kindAliased) kind = KIND_ALIAS[kindAliased];
      if (KIND_ORDER.indexOf(kind) < 0) {
        return {
          ok: false, code: 400,
          msg: 'kind「' + askedKind + '」不认识。只能是：' +
            KIND_ORDER.map(function (k) { return k + '=' + KIND_LABEL[k]; }).join(' / ') +
            '。判据：这句话的作者是谁？不是你 → material；是你且在判断 → view；' +
            '是你且能照着做 → method；是你且是「不许 / 只在…才」→ boundary。'
        };
      }

      /* 状态：AI 只能写这三个；传 settled 一律降成 pending 并在返回里说清 */
      const asked = String(b.status || '').trim();
      const status = AI_STATUS[asked] ? asked : 'pending';
      const downgraded = asked === 'settled';

      const id = newId('t_');
      const doc = {
        id: id, title: title, summary: summary, content: content,
        status: status, kind: kind, tags: [],
        origin: { file: '', heading: '', section: '' },
        scene: sceneId,
        layout: guessLayout(it, sceneId),
        revoked: false,
        created_at: at, updated_at: at,
        revisions: [], writer: w, pending_since: at
      };
      await writeNode(doc);

      const made = [];
      /* 领域不再建归属线（thoughts/3）：它已经是 doc.scene 这个属性了 */
      /* 附带关系：AI 常需要一次把「支撑/反驳/前提」也连上，否则又变成纯归属 */
      const rels = Array.isArray(b.relates) ? b.relates.slice(0, 8) : [];
      for (const r of rels) {
        const to = cut(r && r.to, 40).trim();
        const ty = cut(r && r.type, 20).trim();
        if (!it.byId[to]) continue;
        if (!REL_TYPES[ty]) continue;
        if (to === id) continue;
        const rid = newId('r_');
        await writeLink({ id: rid, from: id, to: to, type: ty, note: cut(r && r.note, W_MAX.note), created_at: at, writer: w });
        made.push({ type: ty, to: to, id: rid });
      }

      bust();
      return {
        ok: true, action: 'add', id: id, status: status,
        kind: kind, kind_label: KIND_LABEL[kind],
        scene: sceneId, scene_label: SCENE_LABEL[sceneId],
        links: made,
        /* ★ 回执要能让调用方自查（2026-12-06 加）：AI 看不到网页，
           只看到这段文字。把「它写进去的东西会被读成什么」直接摆出来，
           它下一次调用就会自己修正 —— 这比在说明里写十条规矩都有效。 */
        note: (downgraded ? '你要的是 settled，已按规矩写成 pending —— 已定只能由人设。' : '') +
          (kindAliased ? '你传的 kind=' + kindAliased + ' 是旧值，已存成 ' + kind + '（' + KIND_LABEL[kind] + '）。' +
            '下次直接传 ' + KIND_ORDER.map(function (k) { return k; }).join(' / ') + ' 之一。' : '') +
          (!askedKind ? '你没传 kind，已按默认「观点」存。四层是 material / view / method / boundary，' +
            '判据：这句话的作者是谁？不是你 → material；是你且在判断 → view；能照着做 → method；在约束自己 → boundary。' : '')
      };
    }

    /* ---------- edit ---------- */
    if (act === 'edit') {
      const id = cut(b.id, 40).trim();
      const t = it.byId[id];
      if (!t) return { ok: false, code: 404, msg: '没有这个 id：' + id };
      const set = {};
      const before = {};
      ['title', 'summary', 'content'].forEach(function (k) {
        if (b[k] == null) return;
        const v = cut(b[k], W_MAX[k]).trim();
        if (String(t[k] || '') === v) return;
        before[k] = t[k] || '';
        set[k] = v;
      });
      if (!Object.keys(set).length) return { ok: true, action: 'edit', id: id, changed: [], msg: '内容没变，什么都没写。' };

      /* ★ 铁律 2：改了就重新进待审。人再点一次「已定」的成本很低，
         而「AI 悄悄改了一条已定信念」的代价是整库可信度。 */
      const was = t.status;
      set.status = 'pending';
      set.pending_since = at;
      set.updated_at = at;
      set.writer = w;

      const rev = { at: at, writer: w, before: before, note: cut(b.note, W_MAX.note), from_status: was };
      const revs = (t.revisions || []).concat([rev]).slice(-30);
      set.revisions = revs;

      delete set.id;
      await db.collection('th_nodes').doc(id).update(set);
      bust();
      return {
        ok: true, action: 'edit', id: id, changed: Object.keys(before),
        from_status: was, status: 'pending',
        msg: was === 'pending' ? '' : '原状态「' + (STATUS_LABEL[was] || was) + '」已降回待审，需要人重新确认。'
      };
    }

    /* ---------- status ---------- */
    if (act === 'status') {
      const id = cut(b.id, 40).trim();
      const t = it.byId[id];
      if (!t) return { ok: false, code: 404, msg: '没有这个 id：' + id };
      const st = String(b.status || '').trim();
      if (st === 'settled') {
        return {
          ok: false, code: 403,
          msg: '不允许 AI 把条目设为「已定」。这是全库唯一的人工闸门：' +
            '已定只能由用户在网页上点。你可以写 pending，让他去确认。'
        };
      }
      if (!AI_STATUS[st]) {
        return { ok: false, code: 400, msg: 'status 只能是 pending / doubting / dropped' };
      }
      await db.collection('th_nodes').doc(id).update({
        status: st, updated_at: at, writer: w,
        pending_since: st === 'pending' ? at : t.pending_since || ''
      });
      bust();
      return { ok: true, action: 'status', id: id, from: t.status, status: st };
    }

    /* ---------- rel ---------- */
    /* ---------- amend：提一条更正申请（2026-12-04 加） ----------
       ★ 为什么要有这个，而不是让 AI 直接改：
         白守实测过 —— C→A 挂成「支撑」实际应是「限定」，她看得见错误却改不掉
         （那时候只有 add）。后来虽然加了 unrel，但 unrel 给 AI 的权限太大
         （能拆任何关系）。所以分成两级：
           · 自己建的、还在待审的 → 直接改（unrel / rel 覆盖）
           · 别人的、已定的        → 提申请（amend），人在网页上裁决
       ★ 申请的数据结构放在 th_amends 集合，网页端同步时拉下来显示成待审卡片。
       ★ 提案里必须写「改成什么样」，不能只说「这条不对」——
         否则人裁决时还得自己去想该怎么改，等于把活推回给 AI。 */
    if (act === 'amend') {
      /* ★ 2026-12-06 改：`kind` 这个字段名已经归「条目类型」（material/view…）了，
         amend 要区分「改关系还是改条目」改用 target_kind。
         旧写法 kind=relation 仍然认（不然 12-04 之后写过的人会突然 400），
         但传 kind=view 这种会明确报错，而不是悄悄当成 relation 去改。 */
      const rawKind = cut(b.target_kind || b.amend_kind || b.kind, 20).trim();
      if (rawKind && rawKind !== 'relation' && rawKind !== 'thought') {
        return {
          ok: false, code: 400,
          msg: 'amend 请用 target_kind=relation|thought 指定改的是「关系」还是「条目」。' +
            'kind 现在专指条目类型（material / view / method / boundary），不再兼任这个用途。'
        };
      }
      const kind = rawKind || 'relation';
      /* ★ 改法字段叫 change，不叫 action ——
         action 已经是「调用哪个动作」了（这里就是 amend），
         同一个字段装不了两件事：action=amend 就没法同时说「改成什么」。 */
      const what = cut(b.change || b.amend_action || '', 20).trim();
      const reason = cut(b.reason, 500).trim();
      if (['relation', 'thought'].indexOf(kind) < 0) {
        return { ok: false, code: 400, msg: 'kind 只能是 relation / thought' };
      }
      if (['delete', 'retype', 'reverse', 'rewrite'].indexOf(what) < 0) {
        return {
          ok: false, code: 400,
          msg: 'change 只能是 delete（删掉）/ retype（改关系类型）/ reverse（关系反向）/ rewrite（改条目正文）'
        };
      }
      if (!reason) {
        return { ok: false, code: 400, msg: 'amend 必须写 reason —— 人要靠它判断该不该改' };
      }

      const doc = {
        id: newId('am_'),
        kind: kind,
        action: what,
        reason: reason,
        by: w,
        status: 'pending',
        created_at: at
      };

      if (kind === 'relation') {
        const from = cut(b.from, 40).trim();
        const to = cut(b.to, 40).trim();
        const ty = cut(b.type, 20).trim();
        if (!it.byId[from] || !it.byId[to]) {
          return { ok: false, code: 404, msg: 'from / to 不存在：' + from + ' / ' + to };
        }
        const hit = it.rels.filter(function (r) {
          return (r.from === from && r.to === to) || (r.from === to && r.to === from);
        })[0];
        if (!hit) {
          return { ok: false, code: 404, msg: '这两条之间没有关系' };
        }
        doc.from = hit.from;
        doc.to = hit.to;
        doc.type = hit.type;
        doc.rel_id = hit.id;
        if (what === 'retype' || what === 'reverse') {
          const p2 = b.proposal || {};
          const nty = cut(p2.type, 20).trim();
          if (what === 'retype') {
            if (!REL_TYPES[nty]) {
              return { ok: false, code: 400, msg: 'proposal.type 只能是：' + Object.keys(REL_TYPES).join(' / ') };
            }
            doc.proposal = { type: nty, from: hit.from, to: hit.to };
          } else {
            doc.proposal = { type: hit.type, from: hit.to, to: hit.from };
          }
        }
      } else {
        const tid = cut(b.id, 40).trim();
        const t = it.byId[tid];
        if (!t) return { ok: false, code: 404, msg: '没有这个 id 的思想：' + tid };
        doc.target = tid;
        doc.title = t.title || '';
        if (what === 'rewrite') {
          const p2 = b.proposal || {};
          doc.proposal = {
            content: cut(p2.content, 12000),
            summary: cut(p2.summary, 600)
          };
          if (!doc.proposal.content && !doc.proposal.summary) {
            return { ok: false, code: 400, msg: 'rewrite 必须给 proposal.content 或 proposal.summary' };
          }
        }
      }

      await db.collection('th_amends').add(Object.assign({ _id: doc.id }, doc));
      bust();
      return {
        ok: true, action: 'amend', id: doc.id, kind: kind, amend_action: what,
        status: 'pending',
        note: '更正申请已提交，等用户在网页上裁决。它不会自己生效。'
      };
    }

    /* ---------- unrel：删一条关系（2026-12-04 加） ----------
       ★ 为什么必须有：AI 会把关系挂错（白守实测：C→A 挂成「支撑」，
         实际是「限定」——挂错方向时读出来的行动结论是反的）。
         只有 add 没有 remove，等于**看得见错误却改不掉**，
         那条错的论证边就一直躺在库里，比不挂更糟。
       ★ 只允许按 from/to/type 精确删，不给「按 id 删」——
         按 id 删最容易误删（id 抄错就删了别人的关系）。
       ★ 删不掉要说清楚现在有什么，不要只回一句 404：
         调用方（另一个 AI）需要知道是「关系不存在」还是「类型写错了」。 */
    if (act === 'unrel') {
      const from = cut(b.from, 40).trim();
      const to = cut(b.to, 40).trim();
      const ty = cut(b.type, 20).trim();
      const both = it.rels.filter(function (r) {
        return (r.from === from && r.to === to) || (r.from === to && r.to === from);
      });
      if (!both.length) {
        return { ok: false, code: 404, msg: '这两条之间没有关系。' };
      }
      const hit = ty ? both.filter(function (r) { return r.type === ty; })[0] : both[0];
      if (!hit) {
        return {
          ok: false, code: 404,
          msg: '没有「' + ty + '」这条关系。这两条之间现有的是：' +
            both.map(function (r) { return r.type; }).join(' / ')
        };
      }
      /* ★ 权限收窄（2026-12-04，用户拍板）：
         只允许删「**自己建的** + 「**两端都还是待审**」的关系。
         理由：AI 的写入本来只能是待审 —— 待审的是草稿，草稿写错了自己收拾干净天经地义；
         而已定的、或者别人建的关系，它没有权力拆 —— 只能提更正申请（amend），由人裁决。
         这也堵住了「AI 因为觉得关系挂错，就把论证网拆了」这条路。 */
      const mine = !hit.writer || hit.writer === w;
      const fromT = it.byId[hit.from];
      const toT = it.byId[hit.to];
      const bothPending = fromT && toT &&
        fromT.status === 'pending' && toT.status === 'pending';
      if (!mine || !bothPending) {
        const why = [];
        if (!mine) why.push('这条关系不是' + w + '建的');
        if (!bothPending) why.push('两端不是都待审（' +
          (fromT ? fromT.status : '?') + ' / ' + (toT ? toT.status : '?') + '）');
        return {
          ok: false, code: 403,
          msg: '不能直接删这条关系：' + why.join('；') +
            '。要改它，请用 action=amend 提一条更正申请（写清改成什么样、为什么），' +
            '由用户在网页上裁决。'
        };
      }
      await db.collection('th_links').doc(hit.id).remove();
      bust();
      return {
        ok: true, action: 'unrel', id: hit.id,
        from: hit.from, to: hit.to, type: hit.type,
        note: '已删除：' + hit.type + '（自己建的待审关系）'
      };
    }

    if (act === 'rel') {
      const from = cut(b.from, 40).trim();
      const to = cut(b.to, 40).trim();
      const ty = cut(b.type, 20).trim();
      if (!it.byId[from]) return { ok: false, code: 404, msg: 'from 不存在：' + from };
      if (!it.byId[to]) return { ok: false, code: 404, msg: 'to 不存在：' + to };
      if (!REL_TYPES[ty]) return { ok: false, code: 400, msg: 'type 只能是：' + Object.keys(REL_TYPES).join(' / ') };
      if (from === to) return { ok: false, code: 400, msg: '两端不能是同一条' };
      const same = it.rels.filter(function (r) {
        return r.from === from && r.to === to && r.type === ty;
      })[0];
      if (same) return { ok: true, action: 'rel', id: same.id, msg: '这条关系已存在，没有重复写。' };
      const rid = newId('r_');
      await writeLink({ id: rid, from: from, to: to, type: ty, note: cut(b.note, W_MAX.note), created_at: at, writer: w });
      bust();
      return { ok: true, action: 'rel', id: rid, from: from, to: to, type: ty };
    }

    return { ok: false, code: 400, msg: 'action 只能是 add / edit / status / rel / unrel / amend' };
  }

  /* ---------- 网页端回写 · push（2026-12-04 加） ----------
     ★ 为什么必须有：网页端原来的写（改状态、拖位置、连线、删）只落在 localStorage，
       不回云端 —— 那「在网页上审核修改」就没意义：审完了，云端不知道，
       别的 AI 读到的还是旧的。
     ★ 推的粒度：**只推改动过的**。网页端记着哪些条目改过、哪些关系新加、哪些关系删了。
     ★ 墓碑为什么必须有：关系没有 updated_at，网页端删掉一条关系后，
       云端那条还在，下次同步会被「只增不改」的合并复活 —— 删了等于没删。 */
  async function push(body, who) {
    if (!db) return { ok: false, code: 503, msg: '写通道不可用：云函数没有注入数据库句柄' };
    const b = body || {};
    const w = cut(who || 'web', 20);
    const it = await ensureIdx();
    const at = nowIso();

    const pushedThoughts = Array.isArray(b.thoughts) ? b.thoughts : [];
    const pushedRels = Array.isArray(b.rels) ? b.rels : [];
    const deadRels = Array.isArray(b.deadRels) ? b.deadRels : [];

    const applied = { thoughts: 0, rels: 0, deadRels: 0, purged: 0 };
    const skipped = [];
    /* 本次 push 进去的 id：端点检查要用 ——
       it 是调用开始时的索引快照，刚写进去的条目它还看不见，
       不记这一份的话，「先推条目、再推连接它们的关系」会被静默跳过。 */
    const pushedIds = Object.create(null);

    /* ---- 条目 ---- */
    for (let i = 0; i < pushedThoughts.length; i++) {
      const t = pushedThoughts[i] || {};
      const id = cut(t.id, 40).trim();
      if (!id) { skipped.push({ id: id, reason: '没有 id' }); continue; }
      const cur = it.byId[id];
      const curAt = cur ? String(cur.updated_at || '') : '';
      const newAt = String(t.updated_at || '');

      /* 后写胜出：推送的比云端旧 → 不覆盖，并明说。
         （相等也算跳过：那是同一份改动推了两次，幂等。） */
      if (cur && curAt && newAt && newAt <= curAt) {
        skipped.push({
          id: id, title: cur.title,
          reason: curAt === newAt ? '云端已是同一版本' :
            '云端版本更新（云端 ' + curAt + ' ≥ 本地 ' + newAt + '），本地这次改动没推上去'
        });
        continue;
      }

      const before = cur ? {
        title: cur.title, summary: cur.summary, content: cur.content,
        status: cur.status, kind: cur.kind, scene: cur.scene
      } : null;
      const changed = [];
      if (cur) {
        ['title', 'summary', 'content', 'status', 'kind', 'scene'].forEach(function (k) {
          if (t[k] !== undefined && String(t[k]) !== String(cur[k])) changed.push(k);
        });
      } else {
        changed.push('title');
      }

      const doc = {
        title: cut(t.title, W_MAX.title),
        summary: cut(t.summary, W_MAX.summary),
        content: cut(t.content, W_MAX.content),
        status: t.status || (cur ? cur.status : 'settled'),
        kind: t.kind || (cur ? cur.kind : 'view'),
        /* thoughts/3：领域从「节点 + 归属线」降级成单值属性。
           老客户端不传 scene 时不能把云端已有的值抹成空 —— 只在显式给了才写。 */
        tags: Array.isArray(t.tags) ? t.tags.slice(0, 12) : (cur ? cur.tags || [] : []),
        layout: (t.layout && typeof t.layout === 'object') ? t.layout : (cur ? cur.layout : {}),
        updated_at: newAt || at,
        writer: w
      };
      if (t.scene !== undefined) doc.scene = cut(t.scene, 20);
      /* ★ 软删除标记必须显式带上（2026-12-05 修）。
         网页端点「删除」= revoked=true + 推上来，但以前 doc 里没这个字段，
         而 update 只改列出来的字段 → 云端永远不知道它被删了，
         下次拉取原样回来。用户看到的「删了又回来」就是这个。
         只在推送方明确给了才写，避免没传 revoked 的旧客户端把它改回 false。 */
      if (t.revoked !== undefined) doc.revoked = t.revoked === true;
      /* AI 写入只能待审这条规矩，对**网页端**不适用 ——
         网页端是用户本人的审核动作，他当然可以直接定成「已定」。 */
      if (cur) {
        const revs = Array.isArray(cur.revisions) ? cur.revisions.slice(-19) : [];
        if (before && changed.length) {
          revs.push({ at: at, writer: w, changed: changed, before: before });
        }
        doc.revisions = revs;
        /* ★ 用 update 不用 set：
             set 是整份覆盖 —— 会把 created_at、origin 这些没传的字段抹掉；
             而且 doc(id).set({_id:...}) 直接报「不能更新 _id 的值」。
             update 只改我们列出来的字段，其余原样留着。 */
        await db.collection('th_nodes').doc(id).update(doc);
      } else {
        doc.id = id;
        doc.created_at = newAt || at;
        doc.revisions = [];
        doc.schema = 'thoughts/1';
        await db.collection('th_nodes').add(Object.assign({ _id: id }, doc));
      }
      applied.thoughts++;
      pushedIds[id] = true;
    }

    /* ---- 新增关系 ---- */
    for (let j = 0; j < pushedRels.length; j++) {
      const r = pushedRels[j] || {};
      const from = cut(r.from, 40).trim();
      const to = cut(r.to, 40).trim();
      const ty = cut(r.type, 20).trim();
      if (!REL_TYPES[ty]) { skipped.push({ reason: '关系类型不对：' + ty }); continue; }
      const fromOk = pushedIds[from] || !!(it.byId[from]);
      const toOk = pushedIds[to] || !!(it.byId[to]);
      if (!fromOk || !toOk) { skipped.push({ reason: '关系端点不存在：' + from + ' / ' + to }); continue; }
      const dup = it.rels.filter(function (x) {
        return x.from === from && x.to === to && x.type === ty;
      })[0];
      if (dup) continue;   /* 幂等 */
      const rid = newId('r_');
      await writeLink({
        id: rid, from: from, to: to, type: ty,
        note: cut(r.note, W_MAX.note), created_at: at, writer: w
      });
      applied.rels++;
    }

    /* ---- 墓碑：网页端删掉的关系 ---- */
    for (let k = 0; k < deadRels.length; k++) {
      const d = deadRels[k] || {};
      const from = cut(d.from, 40).trim();
      const to = cut(d.to, 40).trim();
      const ty = cut(d.type, 20).trim();
      const hit = it.rels.filter(function (x) {
        return x.from === from && x.to === to && (!ty || x.type === ty);
      })[0];
      if (!hit) continue;
      await db.collection('th_links').doc(hit.id).remove();
      applied.deadRels++;
    }

    /* ---- 彻底删除：网页端回收站里清掉的那批 ----
       ★ 2026-12-05 语义定死（用户原话：画布删除 = 软删除进回收站，
         回收站里再删 = 彻底不想看到它，那才是真物理删除）：
           · 画布删除 → revoked=true，云端保留（软删，可恢复）
           · 回收站删除 → 云端真删，不留档
       以前这里做成了「软删留档」，跟产品语义反了，已改。
       连带删掉挂在它身上的关系边，否则云端会留一堆指向空气的连线。 */
    const purgedIds = Array.isArray(b.purged) ? b.purged : [];
    for (let m = 0; m < purgedIds.length; m++) {
      const pid = cut(purgedIds[m], 40).trim();
      if (!pid) continue;

      const gone = it.rels.filter(function (x) {
        return x.from === pid || x.to === pid;
      });
      for (let n = 0; n < gone.length; n++) {
        try { await db.collection('th_links').doc(gone[n].id).remove(); }
        catch (e) { /* 已经不在了：幂等 */ }
      }

      try { await db.collection('th_nodes').doc(pid).remove(); }
      catch (e) { /* 云端本来就没有：幂等，算成功 */ }

      /* 更正申请里指向它的那批也一并作废，免得留下悬空引用 */
      try {
        const am = await db.collection('th_amends').limit(200).get();
        const rows = (am && am.data) || [];
        for (let p = 0; p < rows.length; p++) {
          if (rows[p] && rows[p].target === pid && rows[p].status === 'pending') {
            await db.collection('th_amends').doc(rows[p]._id).update({
              status: 'rejected', decided_at: at, decided_by: w,
              decision_note: '目标条目已被彻底删除，申请自动作废'
            });
          }
        }
      } catch (e) { /* 更正申请表不存在或查询失败：不影响删除本身 */ }

      applied.purged++;
    }

    bust();
    return {
      ok: true, applied: applied, skipped: skipped,
      note: skipped.length
        ? '有 ' + skipped.length + ' 处没推上去（云端版本更新），原因见 skipped'
        : '全部推上去了'
    };
  }

  /* ---------- 更正申请 · 拉取与裁决（2026-12-04 加） ---------- */
  async function amends(body, who) {
    if (!db) return { ok: false, code: 503, msg: '写通道不可用：云函数没有注入数据库句柄' };
    const b = body || {};
    const w = cut(who || 'web', 20);
    const it = await ensureIdx();
    const at = nowIso();

    let rows = [];
    try {
      const r = await db.collection('th_amends').limit(200).get();
      rows = (r && r.data) || [];
    } catch (e) { rows = []; }
    rows = rows.map(function (d) {
      const o = Object.assign({}, d);
      o.id = o._id || o.id;
      delete o._id;
      return o;
    });

    const act = cut(b.action, 20).trim();

    if (!act || act === 'list') {
      const pending = rows.filter(function (r) { return r.status === 'pending'; });
      /* 带上目标条目的标题，网页端不用再查一次 */
      pending.forEach(function (r) {
        if (r.kind === 'relation') {
          r.from_title = it.byId[r.from] ? it.byId[r.from].title : r.from;
          r.to_title = it.byId[r.to] ? it.byId[r.to].title : r.to;
        } else if (r.target) {
          r.target_title = it.byId[r.target] ? it.byId[r.target].title : r.target;
        }
      });
      return { ok: true, pending: pending, total: rows.length };
    }

    if (act === 'decide') {
      const id = cut(b.id, 40).trim();
      const decision = cut(b.decision, 20).trim();
      const rec = rows.filter(function (r) { return r.id === id; })[0];
      if (!rec) return { ok: false, code: 404, msg: '没有这条更正申请：' + id };
      if (rec.status !== 'pending') {
        return { ok: false, code: 409, msg: '这条申请已经被裁决过了（' + rec.status + '）' };
      }
      if (decision === 'reject') {
        await db.collection('th_amends').doc(id).update({
          status: 'rejected', decided_at: at, decided_by: w,
          decision_note: cut(b.note, 500)
        });
        bust();
        return { ok: true, id: id, decision: 'rejected' };
      }
      if (decision !== 'apply') {
        return { ok: false, code: 400, msg: 'decision 只能是 apply / reject' };
      }

      /* ---- 真的执行 ---- */
      let done = { ok: false, msg: '还没处理' };
      if (rec.kind === 'relation') {
        const hit = it.rels.filter(function (r) { return r.id === rec.rel_id; })[0];
        if (!hit) {
          done = { ok: false, msg: '要改的那条关系已经不在了（可能已被别的操作删掉）' };
        } else if (rec.action === 'delete') {
          await db.collection('th_links').doc(hit.id).remove();
          done = { ok: true, msg: '已删除 ' + hit.type + ' 关系' };
        } else if (rec.action === 'retype' || rec.action === 'reverse') {
          const p2 = rec.proposal || {};
          const nty = p2.type || hit.type;
          const nf = p2.from || hit.from;
          const nt = p2.to || hit.to;
          if (!REL_TYPES[nty]) {
            done = { ok: false, msg: '类型不对：' + nty };
          } else if (it.byId[nf] && it.byId[nt]) {
            await db.collection('th_links').doc(hit.id).remove();
            const rid = newId('r_');
            await writeLink({
              id: rid, from: nf, to: nt, type: nty,
              note: cut(rec.reason, W_MAX.note), created_at: at, writer: w
            });
            done = { ok: true, msg: '已改成 ' + nty + '（' + nf + ' → ' + nt + '）' };
          } else {
            done = { ok: false, msg: '改后的端点不存在' };
          }
        } else {
          done = { ok: false, msg: '不认识的关系改法：' + rec.action };
        }
      } else if (rec.kind === 'thought') {
        const t = it.byId[rec.target];
        if (!t) {
          done = { ok: false, msg: '要改的那条已经不在了' };
        } else if (rec.action === 'delete') {
          await db.collection('th_nodes').doc(rec.target).update({ revoked: true, updated_at: at });
          done = { ok: true, msg: '已移入回收站' };
        } else if (rec.action === 'rewrite') {
          const p2 = rec.proposal || {};
          const before = { content: t.content, summary: t.summary };
          const revs = Array.isArray(t.revisions) ? t.revisions.slice(-19) : [];
          revs.push({ at: at, writer: w, changed: ['content'], before: before });
          const patch = { updated_at: at, revisions: revs };
          if (p2.content !== undefined) patch.content = cut(p2.content, W_MAX.content);
          if (p2.summary !== undefined) patch.summary = cut(p2.summary, W_MAX.summary);
          await db.collection('th_nodes').doc(rec.target).update(patch);
          done = { ok: true, msg: '正文已改（原文进了修订记录）' };
        } else {
          done = { ok: false, msg: '不认识的条目改法：' + rec.action };
        }
      }

      if (done.ok) {
        await db.collection('th_amends').doc(id).update({
          status: 'applied', decided_at: at, decided_by: w,
          decision_note: cut(b.note, 500), applied_result: done.msg
        });
        bust();
      } else {
        await db.collection('th_amends').doc(id).update({
          status: 'failed', decided_at: at, decided_by: w,
          applied_result: done.msg
        });
      }
      return { ok: done.ok, id: id, decision: done.ok ? 'applied' : 'failed', msg: done.msg };
    }

    return { ok: false, code: 400, msg: 'action 只能是 list / decide' };
  }

  /* ---------- 整棵树（网页端用，2026-12-04 加） ----------
     AI 读是分层的（目录 → 主题 → 单条），网页要的是一次拿全 ——
     画布没有全量就画不出关系网。两条出口共用同一份索引，
     但走两个路径：/ai/thoughts 是读 token，/thoughts/tree 是登录态。
     这里只负责「给数据」，鉴权在上层，因为同一个形状要被两种凭证喂。 */
  /* 这里必须给**全量**，包括软删除的条目和挂在它们上面的关系 ——
     网页端有回收站，回收站里的东西多端得一致。排除 revoked 只发生在
     「给 AI 读的视图」里（目录/搜索/查重），那是判断可信度的问题；
     这里是数据镜像，丢一条就会在另一台设备上被误当成已同步。 */
  async function tree() {
    if (!db) return { ok: false, code: 503, msg: '云函数没有注入数据库句柄' };
    const it = await ensureIdx();
    return {
      ok: true,
      schema: 'thoughts/3',
      exported_at: new Date().toISOString(),
      source: _src,
      thoughts: it.list.concat(it.revoked),
      relations: it.relsAll,
      settings: it.settings || {}
    };
  }

  /* 类型 / 领域 / 关系的**唯一事实源**，给 MCP 生成工具说明用。
     ★ 为什么要有这个导出：write_thought 的 enum 和文案原来是手写在 mcp.js 里的，
       12-06 把六类收成四层、把 18 个主题降成 8 个领域，mcp.js 那份没跟着改 ——
       于是外部 AI 看到的还是旧世界，写进来的东西类型和领域全错。
       现在说明从这份生成，改一处、所有入口同步变。
     ★ 纯常量，不碰 db，加载期就能调用。 */
  function meta() {
    return {
      kinds: KIND_ORDER.map(function (k) {
        return { id: k, label: KIND_LABEL[k], when: KIND_META[k].when, yes: KIND_META[k].yes, no: KIND_META[k].no };
      }),
      scenes: SCENE_ORDER.map(function (s) { return { id: s, label: SCENE_LABEL[s] }; }),
      rels: Object.keys(REL_LABEL).map(function (r) { return { id: r, label: REL_LABEL[r] }; }),
      statuses: Object.keys(STATUS_LABEL).map(function (s) { return { id: s, label: STATUS_LABEL[s] }; })
    };
  }

  return {
    run: run, applyWrite: applyWrite, tree: tree,
    push: push, amends: amends, meta: meta
  };
};
