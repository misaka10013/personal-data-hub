/* ============================================================
   思想集 · 数据契约
   ------------------------------------------------------------
   这里是**唯一**定义字段、关系类型、颜色的地方。
   store / render / sidebar / io 都只能从这里取值，不许各处硬编码。

   ⚠️ 数据格式是给未来的 AI 网关用的，改这里等于改契约：
      · schema 版本号变了就要在 migrate() 里补一步
      · 字段只增不删，删字段必须先走一个版本的兼容读取
      · layout 是「你看它的方式」，不是「它在说什么」——
        AI 提取语义时应当整块跳过，所以它必须单独包一层
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  /* thoughts/3：类型从六种收成四层，领域从「节点 + 归属线」变成「属性」。
     ------------------------------------------------------------
     六种类型里 fact/source 是同一件事（都是原料），rule/claim 是同一件事
     （都是判断），topic 更不是类型而是位置。所以收成四层：
       材料 → 观点 → 方法 → 边界
     领域（原来 18 个 topic 节点）降级成单值属性 scene，8 个场景。
     理由：18 个主题节点全无正文、无一条思想归属多个主题、
           292 条归属线占全部关系的 93% —— 删掉零信息损失。 */
  const SCHEMA_ID = 'thoughts/3';

  /* ---------- 六种关系 ----------
     dash: 虚线节奏；arrow: 是否带箭头；width: 线宽
     语义按「你拉线那一刻在做什么」分，不按语言学分类 */
  const REL = {
    derives: {
      label: '衍生', color: '#5B7FBF', dash: [], arrow: true, width: 1.7,
      desc: 'A 推出 B'
    },
    supports: {
      label: '支撑', color: '#4F8A62', dash: [], arrow: true, width: 2.3,
      desc: 'A 是 B 的证据'
    },
    contradicts: {
      label: '反驳', color: '#C2564A', dash: [7, 5], arrow: false, width: 1.9,
      desc: '两者冲突'
    },
    abstracts: {
      label: '归属', color: '#8A6FA8', dash: [6, 5], arrow: true, width: 1.7,
      desc: 'A 是 B 的一例'
    },
    requires: {
      label: '前提', color: '#B08A3E', dash: [2, 4], arrow: true, width: 1.7,
      desc: 'B 需先有 A'
    },
    relates: {
      label: '相关', color: '#9A9791', dash: [3, 4], arrow: false, width: 1.4,
      desc: '只是有关'
    }
  };
  const REL_ORDER = ['derives', 'supports', 'contradicts', 'abstracts', 'requires', 'relates'];

  /* ---------- 八种便签底色 ----------
     bg 要跟 tokens.css 的 --note-* 一致，换主题时两边一起改
     thoughts/3 起底色不再由用户随手选，而是由「场景」决定（见 SCENE）：
     同色的卡片＝同一个生活面，扫一眼就能分组。 */
  const COLORS = {
    sand:  { bg: '#F2EBDF', line: '#DFD3BE', name: '沙色' },
    sky:   { bg: '#DEEDF9', line: '#BFD9EC', name: '天蓝' },
    amber: { bg: '#FDF3D4', line: '#E6D5A2', name: '琥珀' },
    rose:  { bg: '#FBE2E1', line: '#EFC7C5', name: '绯红' },
    mint:  { bg: '#DEEFE3', line: '#C0DFC9', name: '薄荷' },
    teal:  { bg: '#DDF0EF', line: '#BCE0DE', name: '青瓷' },
    lime:  { bg: '#EEF0D5', line: '#DDE2B4', name: '苔绿' },
    lilac: { bg: '#EBE4F7', line: '#D5C8EC', name: '藕紫' }
  };
  const COLOR_ORDER = ['sand', 'sky', 'amber', 'rose', 'mint', 'teal', 'lime', 'lilac'];

  /* ---------- 八个场景（领域）----------
     原来的 18 个主题混了三个轴：对象（对他人）、场景（职场）、抽象层级（世界观）。
     这里只留场景轴，因为人回忆事情是按「哪个场合会用到」走的，不按对象走。
     「底层」是关键：专装跨场景的东西（世界观、价值观、人生意义），
     没有它，每次都会卡在「这条放工作还是放人生」。 */
  const SCENE = {
    base:   { label: '底层', desc: '管所有场合：世界观、价值观、人生意义', color: 'sand' },
    work:   { label: '工作', desc: '职业、事业、同事关系', color: 'sky' },
    money:  { label: '钱与消费', desc: '买东西、理财、物质', color: 'amber' },
    family: { label: '家庭', desc: '家人、亲子、家务', color: 'rose' },
    social: { label: '人际', desc: '朋友、社交、亲密关系', color: 'mint' },
    body:   { label: '身体与健康', desc: '睡眠、运动、饮食、看病', color: 'teal' },
    learn:  { label: '学习与成长', desc: '学习方法、考试、技能', color: 'lime' },
    self:   { label: '自我', desc: '性格、心理、自我认知', color: 'lilac' }
  };
  const SCENE_ORDER = ['base', 'work', 'money', 'family', 'social', 'body', 'learn', 'self'];

  /* ---------- 状态：三态 ----------
     已定 = 认可，拿来用
     存疑 = 不确定（外部来的还没想透，或自己后来不信了，不再细分）
     已弃 = 不用了，但留作溯源 —— 它不是删除，删除用 revoked，两件事不要混

     视觉分工（这条要守住，否则两套语义会打架）：
       用户选的 color 只决定「卡片底色」
       status 只决定「边框 / 左侧竖条 / 角标 / 透明度」
     color 是「这条在说什么」，status 是「这条可不可信」。 */
  const STATUS = {
    /* 2026-12-04 加 pending（待审）：AI 写进来的条目只能是这个状态，
       人在网页上确认后才变 settled。它不是「第五种态度」，
       而是「还没被我看过」—— 视觉上要给得比存疑更「未定」：
       虚线 + 顶部一条待审角标，而不是画成跟存疑一样，
       否则待审的条目会混进「我主动存疑」的那一堆里。 */
    pending:  { label: '待审', desc: 'AI 写的，我还没看过', mark: '⌛', color: '#6B7BD6' },
    settled:  { label: '已定', desc: '认可，拿来用', mark: '●', color: '#4F8A62' },
    doubting: { label: '存疑', desc: '不确定，或外部来的还没想透', mark: '?', color: '#C08A2E' },
    dropped:  { label: '已弃', desc: '不用了，留作溯源', mark: '✕', color: '#8D8A84' }
  };
  const STATUS_ORDER = ['pending', 'settled', 'doubting', 'dropped'];
  /* 人手动能设的三个 —— 不含 pending。
     「待审」是 AI 写入时的初始态，不是一种态度：人把它设成待审等于说
     「我还没看」，那和「已经看过了」矛盾。所以人工菜单 / 快捷键循环 /
     批量改状态都不用这一项，只有筛选条要（他得找得到待审的）。 */
  const STATUS_PICK = ['settled', 'doubting', 'dropped'];

  /* thoughts/1 的第四个状态「待解」并入「存疑」。
     老数据读进来时映射过去，条目不丢，只丢「待解 / 动摇」这个细分。 */
  const STATUS_LEGACY = { open: 'doubting' };

  /* ---------- 条目类型：四层 ----------
     判定只问三个问题，且问的对象不同（事 / 路径 / 走法），所以不会混：
       这件事该不该？     → 观点
       该做的话怎么做？   → 方法
       这么做哪种走法不行？→ 边界
       这是从外面拿来的吗？→ 材料

     topic 只为读旧数据保留（thoughts/3 起领域是属性 scene，不再是节点），
     它不进 KIND_ORDER，界面上任何地方都不该再出现。 */
  const KIND = {
    material: { label: '材料', desc: '我看到的：我的经历、别人的经历、书和数据', mark: '▣' },
    view:     { label: '观点', desc: '该不该、是不是 —— 对一件事的判断', mark: '●' },
    method:   { label: '方法', desc: '应当怎么做 —— 一条能照着走的路径', mark: '▤' },
    boundary: { label: '边界', desc: '不要这样做 —— 路径上的禁区', mark: '⊘' },
    topic:    { label: '主题', desc: '（旧）条目归到它下面', mark: '⬡', legacy: true }
  };
  const KIND_ORDER = ['material', 'view', 'method', 'boundary'];

  /* 旧 kind 往四层收：
       claim→观点、rule→边界、method→方法、
       fact / source→材料（来源用 tags 记：亲历 / 非亲历） */
  const KIND_LEGACY = { claim: 'view', rule: 'boundary', fact: 'material', source: 'material' };
  /* 旧 kind 带来的来源标记，只在迁移时补一次 */
  const ORIGIN_TAG = { fact: '亲历', source: '非亲历' };

  /* ---------- 显示密度：用户偏好，与缩放级别取「更简」者 ---------- */
  const DENSITY = {
    full:  { label: '标题 + 摘要', desc: '默认，节点较大' },
    title: { label: '仅标题', desc: '节点变小，适合想法很多时' }
  };
  const DENSITY_ORDER = ['full', 'title'];

  /* ---------- 缩放分级阈值 ----------
     k >= TITLE_AT  显示摘要
     k >= DOT_AT    只显示标题
     k <  DOT_AT    变成圆点 */
  const LEVEL = { TITLE_AT: 0.55, DOT_AT: 0.26 };

  /* 卡片尺寸要和导入时的格子（220×134）留出呼吸缝，否则 300 条铺开就是一张贴纸墙 */
  const NODE_SIZE = {
    full:  { w: 206, h: 122 },
    title: { w: 190, h: 62 },
    dot:   { w: 20,  h: 20 }
  };

  /* ---------- 删除保护门槛 ----------
     正文超过这么多字、或者牵着非「归属」的关联，删除前先问一句。
     实测这 310 条里能卡到 ~11%，日常删测试数据不会每次都弹框。 */
  const DELETE_GUARD = { chars: 400, rels: 1 };

  /* ---------- id 生成 ---------- */
  let seq = 0;
  function uid(prefix) {
    seq = (seq + 1) % 1296;
    const t = Date.now().toString(36).slice(-6);
    const r = Math.floor(Math.random() * 46656).toString(36).padStart(3, '0');
    const s = seq.toString(36).padStart(2, '0');
    return prefix + t + s + r;
  }

  /* ---------- 时间 ----------
     全部存带时区的 ISO 8601。AI 不需要推断「这是几周前的」 */
  function nowISO() {
    const d = new Date();
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
    const local = new Date(d.getTime() + off * 60000).toISOString().slice(0, 19);
    return local + sign + pad(off / 60) + ':' + pad(off % 60);
  }

  function parseTime(s) {
    if (!s) return null;
    const t = Date.parse(s);
    return isFinite(t) ? t : null;
  }

  function relTime(s) {
    const t = parseTime(s);
    if (!t) return '—';
    const diff = Date.now() - t;
    const m = Math.floor(diff / 60000);
    if (m < 1) return '刚刚';
    if (m < 60) return m + ' 分钟前';
    const h = Math.floor(m / 60);
    if (h < 24) return h + ' 小时前';
    const d = Math.floor(h / 24);
    if (d < 30) return d + ' 天前';
    const dt = new Date(t);
    return dt.getFullYear() + '-' + pad2(dt.getMonth() + 1) + '-' + pad2(dt.getDate());
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function fmtTime(s) {
    const t = parseTime(s);
    if (!t) return '—';
    const d = new Date(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
           ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  /* ---------- 单条思想的规范化 ----------
     容错优先：脏字段就地修，不让一个坏节点毁掉整份数据 */
  function normThought(raw, idx) {
    const t = (raw && typeof raw === 'object') ? raw : {};
    const lay = (t.layout && typeof t.layout === 'object') ? t.layout : {};
    const id = typeof t.id === 'string' && t.id ? t.id : uid('t_');

    const x = Number(lay.x);
    const y = Number(lay.y);

    /* 类型：新值直接用，旧值按 KIND_LEGACY 收层 */
    const rawKind = t.kind;
    const kind = KIND[rawKind] ? rawKind : (KIND_LEGACY[rawKind] || 'view');

    const tags = Array.isArray(t.tags)
      ? t.tags.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()).slice(0, 12)
      : [];
    /* fact / source 并进材料时，把「这是谁的」补成标签，不然来源信息就丢了 */
    const ot = ORIGIN_TAG[rawKind];
    if (ot && tags.indexOf(ot) < 0) tags.push(ot);

    const scene = SCENE[t.scene] ? t.scene : '';

    return {
      id: id,
      title: str(t.title),
      summary: str(t.summary),
      content: str(t.content),
      status: STATUS[t.status] ? t.status : (STATUS_LEGACY[t.status] || 'doubting'),
      kind: kind,
      scene: scene,
      origin: normOrigin(t.origin),
      tags: tags,
      revoked: t.revoked === true,
      layout: {
        x: isFinite(x) ? x : (Math.random() - 0.5) * 520,
        y: isFinite(y) ? y : (Math.random() - 0.5) * 400,
        /* 有场景就跟着场景走，没场景才退回旧底色 —— 底色从此是「领域」的视觉，不再随手选 */
        color: scene ? SCENE[scene].color : (COLORS[lay.color] ? lay.color : 'sand')
      },
      created_at: typeof t.created_at === 'string' && t.created_at ? t.created_at : nowISO(),
      updated_at: typeof t.updated_at === 'string' && t.updated_at ? t.updated_at : nowISO(),
      revisions: Array.isArray(t.revisions) ? t.revisions.slice(-20) : []
    };
  }

  function normRelation(raw, i) {
    const r = (raw && typeof raw === 'object') ? raw : {};
    if (!r.from || !r.to) return null;
    return {
      id: typeof r.id === 'string' && r.id ? r.id : 'r_' + (i || 0) + '_' + uid('').slice(2, 8),
      from: String(r.from),
      to: String(r.to),
      type: REL[r.type] ? r.type : 'relates',
      note: str(r.note),
      created_at: typeof r.created_at === 'string' && r.created_at ? r.created_at : nowISO()
    };
  }

  /* ---------- 溯源 ----------
     记下这条是从哪个文件的哪个 ### 标题来的。
     用途有二：将来增量同步 Obsidian 时知道该改哪儿；
     AI 回写时知道该插进哪一节。不属于语义，也不属于视图，单独一层。 */
  function normOrigin(raw) {
    const o = (raw && typeof raw === 'object') ? raw : {};
    const out = {};
    if (typeof o.file === 'string' && o.file) out.file = o.file;
    if (typeof o.heading === 'string' && o.heading) out.heading = o.heading;
    if (typeof o.section === 'string' && o.section) out.section = o.section;
    return out;
  }

  function str(v) {
    if (v === null || v === undefined) return '';
    return String(v);
  }

  /* ---------- 整份数据的规范化 ----------
     返回 { data, warnings }：warnings 里收集被修掉的问题，
     绝不静默丢字段（跟你网关「字段名写错静默忽略」正好反着做） */
  function normalize(input) {
    const warnings = [];
    const src = (input && typeof input === 'object') ? input : {};

    if (src.schema && src.schema !== SCHEMA_ID) {
      warnings.push('数据版本是 ' + src.schema + '，已按 ' + SCHEMA_ID + ' 解析');
    }

    const rawThoughts = Array.isArray(src.thoughts) ? src.thoughts : [];
    const thoughts = [];
    const seen = Object.create(null);
    let migrated = 0;
    rawThoughts.forEach((raw, i) => {
      if (raw && typeof raw === 'object' && raw.status && !STATUS[raw.status]) migrated++;
      const t = normThought(raw, i);
      if (seen[t.id]) {
        t.id = uid('t_');
        warnings.push('发现重复 id，已重新分配：' + t.title);
      }
      seen[t.id] = true;
      thoughts.push(t);
    });
    if (migrated) {
      warnings.push(migrated + ' 条的旧状态「待解」已并入「存疑」');
    }

    const ids = Object.create(null);
    thoughts.forEach((t) => { ids[t.id] = true; });

    const rawRels = Array.isArray(src.relations) ? src.relations : [];
    const relations = [];
    const seenRel = Object.create(null);
    rawRels.forEach((raw, i) => {
      const r = normRelation(raw, i);
      if (!r) { warnings.push('跳过了一条缺端点的关系'); return; }
      if (!ids[r.from] || !ids[r.to]) {
        warnings.push('跳过了指向不存在节点的关系：' + r.type);
        return;
      }
      if (r.from === r.to) { warnings.push('跳过了一条自己连自己的关系'); return; }
      /* 同一对节点同一种关系只留一条（方向敏感） */
      const key = r.from + '>' + r.to + '>' + r.type;
      if (seenRel[key]) return;
      seenRel[key] = true;
      relations.push(r);
    });

    const st = (src.settings && typeof src.settings === 'object') ? src.settings : {};
    const settings = {
      density: DENSITY[st.density] ? st.density : 'full',
      minimap: st.minimap !== false
    };

    return {
      data: {
        schema: SCHEMA_ID,
        thoughts: thoughts,
        relations: relations,
        settings: settings
      },
      warnings: warnings
    };
  }

  function emptyData() {
    return { schema: SCHEMA_ID, thoughts: [], relations: [], settings: { density: 'full', minimap: true } };
  }

  /* ---------- 文本摘录 ---------- */
  function plain(md) {
    return String(md || '')
      .replace(/```[\s\S]*?```/g, ' ')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/^\s*\|[\s:|-]+\|\s*$/gm, ' ')
      .replace(/\|/g, ' ')
      .replace(/^[#>\-*+\d.\s]+/gm, ' ')
      .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  TS.Schema = {
    SCHEMA_ID, REL, REL_ORDER, COLORS, COLOR_ORDER, STATUS, STATUS_ORDER, STATUS_PICK, STATUS_LEGACY,
    KIND, KIND_ORDER, KIND_LEGACY, SCENE, SCENE_ORDER, DENSITY, DENSITY_ORDER, LEVEL, NODE_SIZE, DELETE_GUARD,
    uid, nowISO, relTime, fmtTime, parseTime,
    normalize, emptyData, normThought, normRelation, plain
  };
})();
