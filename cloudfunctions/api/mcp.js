'use strict';

/**
 * 用户云数据 MCP 服务（Streamable HTTP · 无状态）
 * =========================================================
 * 挂载点：HTTP 访问服务的 /api 之后 → event.path === '/mcp'
 * 外部地址：https://<host>/api/mcp
 *
 * 2026-11-06 第一版只有事项台（read_todo / write_todo）。
 * 2026-11-18 一期扩容：加**全站读层**（read_catalog / read_data），
 *   覆盖 index.js 的 AI_DATASETS 里的全部数据集。
 *   动机是真实踩过的坑：日记 AI 靠 HTTP 手拼地址 —— token 抄错 → 401、
 *   参数名猜错（date 写成 due）→ 400、日期写成 2025-02-30 → 200 但算出一份看着合理的错数字。
 *   MCP 把这三类错误一次性消掉：token 在客户端配置里（AI 看不见，也就抄不到），
 *   参数有 schema 约束，出错由服务端翻译成人话。
 *   ★ 写层当时**没有**跟着扩 —— 边界说明见本文件「写」那一节。
 * 2026-11-27 加学习库读写（read_review_queue / write_review）：
 *   动机是「AI 在对话里考了他一个词、他没答上来」这件事，原本只能停在聊天记录里，
 *   学习库完全不知道。这一层把它变成一次真实的复习（服务端算 FSRS，见 learn-fsrs.js）。
 *   ⚠️ 这是**唯一**一次越出「写层只开放事项台」的扩展，别把这个先例继续铺 ——
 *      每多一个写口，就多一类「AI 悄悄改了我数据」的可能，而这类改动都不报错。
 *
 * 为什么手写 JSON-RPC 而不引 @modelcontextprotocol/sdk
 * ---------------------------------------------------------
 *   ① 本云函数只依赖 @cloudbase/node-sdk。多引一个 SDK 就多一份冷启动开销，
 *      而 MCP 这条链路的高频使用者是「对话里的 AI」，冷启动直接影响体感；
 *   ② 实际只用到 initialize / notifications / ping / tools/list / tools/call
 *      五个方法，SDK 的注册与路由能力在这里价值不大；
 *   ③ 无状态模式必须自己控制「不存 session」——云函数实例随时被回收，
 *      内存里的 session 表下一跳就没了，SDK 默认的有状态语义反而更难用对。
 *
 * 为什么没有 SSE
 * ---------------------------------------------------------
 *   云函数是一次性请求，无法保持长连接。Streamable HTTP 规范允许服务端
 *   直接返回 application/json（客户端 Accept 里本来就包含它），
 *   而 GET 通道是「服务端主动推送」用的 —— 我们的工具不会中途叫客户端做事，
 *   用不上。所以 GET /mcp 一律 405，客户端会自己降级成纯 POST 模式。
 *   ⚠️ 千万不要为了「兼容」去实现 GET + text/event-stream：云函数上它会挂到超时。
 *
 * 鉴权
 * ---------------------------------------------------------
 *   读工具认 tl_readtoken/ai；写工具认 todo_writetoken/ai（事项台）
 *   或 learn_writetoken/ai（学习库，2026-11-27 加）。三者分表，吊销互不影响。
 *   ⚠️ 但「一个 MCP 客户端只有一个 authToken 字段」，所以写权限实际是**包含关系**：
 *      todo 写钥匙也能写学习库，反过来不行。理由写在 callTool 的 write_review 那段。
 *   initialize / tools/list / ping **不鉴权** —— 它们不返回任何数据，
 *   且能让客户端先完成握手，出错时错误信息才指向真正的原因（tools/call 401），
 *   而不是卡在「连不上、不知道是 token 还是协议」。
 * =========================================================
 */
module.exports = function createMcpService(ctx) {
  const parseBody = ctx.parseBody;
  const readAiMeta = ctx.readAiMeta;
  const aiEnabledOf = ctx.aiEnabledOf;
  const aiWritableOf = ctx.aiWritableOf;
  const todoWriteAuth = ctx.todoWriteAuth;
  const aiAuthToken = ctx.aiAuthToken;
  const todoLib = ctx.todoLib;
  /* ↓ 2026-11-27 加（学习库写通道）。两者都是**函数引用**：
       learnLib 首次调用才 require（learn.js 加载期出错不会拖累本文件）；
       learnWriteAuth 按请求现算 token（不能提前求值，会锁死成首跳那一次的结果）。 */
  const learnLib = ctx.learnLib;
  const learnWriteAuth = ctx.learnWriteAuth;
  /* ↓ 2026-12-04 加（思想集写通道）。同样是函数引用，理由同上面两条。 */
  const thoughtsLib = ctx.thoughtsLib;
  const thoughtsWriteAuth = ctx.thoughtsWriteAuth;
  /* ★ 2026-12-06：思想集的类型 / 领域 / 关系清单，从 thoughts.js 的 meta() 现取。
     为什么必须这样：write_thought 的 enum 和文案原来是手写在本文件里的，
     12-06 把六类收成四层、18 个主题降成 8 个领域，这份没跟着改 ——
     结果外部 AI 按旧说明写，类型写成 fact、领域传「学习论」，全部落错且不报错。
     现在单一事实源在 thoughts.js，本文件只负责渲染。
     ★ 取不到就退回一份最小兜底，并让工具自己报「清单未注入」——
       宁可说不知道，也不要拿一份过期清单装作知道。 */
  let TH_META = null;
  try {
    const _tl = (typeof thoughtsLib === 'function') ? thoughtsLib() : null;
    if (_tl && typeof _tl.meta === 'function') TH_META = _tl.meta();
  } catch (e) { TH_META = null; }
  const TH_KINDS = (TH_META && TH_META.kinds) || [
    { id: 'material', label: '材料', when: '别人给的原料', yes: '', no: '' },
    { id: 'view', label: '观点', when: '你自己的判断', yes: '', no: '' },
    { id: 'method', label: '方法', when: '可执行的步骤', yes: '', no: '' },
    { id: 'boundary', label: '边界', when: '对自己的约束', yes: '', no: '' }
  ];
  const TH_SCENES = (TH_META && TH_META.scenes) || [
    { id: 'base', label: '底层' }, { id: 'work', label: '工作' },
    { id: 'money', label: '钱与消费' }, { id: 'family', label: '家庭' },
    { id: 'social', label: '人际' }, { id: 'body', label: '身体与健康' },
    { id: 'learn', label: '学习与成长' }, { id: 'self', label: '自我' }
  ];
  const TH_RELS = (TH_META && TH_META.rels) || [
    { id: 'supports', label: '支撑' }, { id: 'contradicts', label: '反驳' },
    { id: 'requires', label: '前提' }, { id: 'derives', label: '衍生' },
    { id: 'relates', label: '相关' }, { id: 'abstracts', label: '归属' }
  ];
  const thSceneMenu = TH_SCENES.map(function (s) { return s.id + ' ' + s.label; }).join(' / ');
  const thKindMenu = TH_KINDS.map(function (k) { return k.id + ' ' + k.label; }).join(' / ');
  const thKindGuide = TH_KINDS.map(function (k) {
    return '· ' + k.id + ' ' + k.label + ' —— ' + k.when +
      (k.yes ? '\n   ✓ ' + k.yes : '') + (k.no ? '\n   ✗ ' + k.no : '');
  }).join('\n');
  const clientIp = ctx.clientIp;
  /* ↓ 2026-11-18 加（MCP 一期读层）。两者都由 index.js 注入，且都是**函数引用**：
       首跳才求值，避免加载期循环依赖（mcp.js 不 require index.js）。
       ⚠️ 若哪天忘了注入，read_catalog / read_data 会明确报「未注入」，
          不会静默返回空数据 —— 空数据会被 AI 当成「真的没有」。 */
  const invokeAi = ctx.invokeAi;
  const aiDatasets = ctx.aiDatasets;

  const SERVER_INFO = { name: 'misaka-data', version: '2.0.0' };
  /* 回显客户端版本，不认识才回退到我们最熟的那个 */
  const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'];
  const DEFAULT_PROTOCOL = PROTOCOLS[0];

  /* 限流：与 /ai 前缀那个桶（60/min）分开，MCP 一次对话可能连续读写十几轮。
     额度给宽一点，但仍然要有 —— 这段代码能被公网打到，token 泄漏后至少有个上限。 */
  const RL_WINDOW_MS = 60 * 1000;
  const RL_MAX = 180;
  const rlBucket = new Map();
  function rlAllow(ip) {
    const now = Date.now();
    const k = String(ip || 'unknown');
    let rec = rlBucket.get(k);
    if (!rec || now - rec.at > RL_WINDOW_MS) {
      rec = { at: now, n: 0 };
      rlBucket.set(k, rec);
      if (rlBucket.size > 5000) rlBucket.clear();
    }
    rec.n += 1;
    return rec.n <= RL_MAX;
  }

  /* =========================================================
   * 响应
   * ========================================================= */
  function jsonResp(code, obj) {
    return {
      statusCode: code,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      },
      isBase64Encoded: false,
      body: JSON.stringify(obj)
    };
  }
  function noContent(code) {
    return {
      statusCode: code || 204,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store'
      },
      isBase64Encoded: false,
      body: ''
    };
  }
  function rpcOk(id, result) {
    return { jsonrpc: '2.0', id: id, result: result };
  }
  function rpcErr(id, code, message, data) {
    const e = { code: code, message: message };
    if (data !== undefined) e.data = data;
    return { jsonrpc: '2.0', id: id, error: e };
  }
  /** tools/call 的业务失败一律放 result.isError，HTTP 仍是 200 —— 这是 MCP 的约定 */
  function toolResult(id, text, isError) {
    return rpcOk(id, {
      content: [{ type: 'text', text: String(text == null ? '' : text) }],
      isError: !!isError
    });
  }

  /* =========================================================
   * 渲染小工具
   * ========================================================= */
  const STATUS_CN = { todo: '未完成', done: '已完成', dropped: '已删（可恢复）' };
  const QUAD_CN = { q1: '重要且紧急', q2: '重要不紧急', q3: '紧急不重要', q4: '都不' };
  const REPEAT_CN = { daily: '每天', workday: '工作日', weekly: '每周', monthly: '每月', yearly: '每年' };

  function cell(v) {
    const s = v == null ? '' : String(v);
    return s.replace(/\|/g, '｜').replace(/\r?\n/g, ' ').trim();
  }
  function table(head, rows) {
    const out = ['| ' + head.join(' | ') + ' |', '|' + head.map(function () { return '---'; }).join('|') + '|'];
    (rows || []).forEach(function (r) {
      out.push('| ' + r.map(cell).join(' | ') + ' |');
    });
    return out.join('\n');
  }
  function safeJson(s) {
    try { return JSON.parse(String(s)); } catch (e) { return null; }
  }

  /* =========================================================
   * 数据集注册表（2026-11-18 加，MCP 一期）
   * ---------------------------------------------------------
   * 唯一事实源在 index.js 的 AI_DATASETS —— 这里只是它的**投影**，
   * 通过 ctx.aiDatasets() 注入。加一个数据集只改 AI_DATASETS 一行，
   * MCP 侧的 dataset 枚举 / 参数提示 / 默认 format 全部自动跟上。
   *
   * ⚠️ 刻意不在本文件维护第二份清单：index.js 路由表那段
   *    「health 的清单和真实路由对不上、报少 5 条」的注释讲的就是这种漂移，
   *    同一个文件里漂一次已经够丢人了。
   *
   * ★ 这里**只有 key + endpoint + params + public**，没有 URL 也没有 token：
   *   endpoint 是内部标识，实际调用走注入的 invokeAi（服务端直连路由）。
   *   AI 从头到尾拿不到一个可拼的地址，也就抄不错 —— 这是相对「把地址写进
   *   提示词」的核心优势，不要为了「方便调试」把它下发出去。
   * ========================================================= */
  /* 2026-12-04 删：原来是这里一份 ALL_PARAMS 白名单，和 AI_DATASETS 的 params
     两处维护、必然漂移（thoughts 的 topic/relate 就是漏在这份里）。
     现在参数是否认识，一律问该数据集自己声明的 params。 */

  let _dsMap = null;
  function ds() {
    if (_dsMap) return _dsMap;
    _dsMap = Object.create(null);
    let list = [];
    try {
      list = typeof aiDatasets === 'function' ? (aiDatasets() || []) : [];
    } catch (e) {
      list = [];
    }
    list.forEach(function (d) {
      if (!d || !d.key || !d.endpoint) return;
      _dsMap[String(d.key)] = {
        key: String(d.key),
        title: String(d.title || d.key),
        endpoint: String(d.endpoint),
        params: Array.isArray(d.params) ? d.params.slice() : [],
        public: !!d.public,
        card: String(d.card || '')
      };
    });
    return _dsMap;
  }
  function dsKeys() { return Object.keys(ds()); }
  /** description 里那句「可用数据集」—— 从注册表生成，加数据集不用改文案 */
  function dsMenu() {
    const m = ds();
    const ks = dsKeys();
    if (!ks.length) return '（服务端未注入数据集清单，本工具不可用）';
    return ks.map(function (k) {
      return k + '（' + m[k].title + '）';
    }).join('、');
  }

  /* =========================================================
   * 工具定义
   * ---------------------------------------------------------
   * 命名刻意用 read_ / write_ 前缀：白守的 external-mcp-tools.ts 里
   * READ_ONLY_TOOL_PREFIXES 含 'read_'，read_todo 会被判成 Safe 等级；
   * write_todo 判成 Mutating（走 auto-approve，不弹确认，但 UI 会标出来）。
   * 改名会让风险标注失真，别随手改。
   * ========================================================= */
  /* ---------------- 读层 · 速查卡（MCP 一期新增） ----------------
     为什么单独做成一个工具而不是 read_data(dataset='catalog')：
       它是「零思考入口」。AI 手里还没有任何上下文时，第一个动作应该是
       「看有哪些数据集」，而不是「先决定 dataset 填什么」——
       后者要求它已经知道数据集名，而这正是我们要消灭的先验知识。
       独立成一个工具，客户端 UI 上也会显示成一个明确的起点。 */
  const TOOL_READ_CATALOG = {
    name: 'read_catalog',
    description:
      '【读数据前的第一步，永远先调它】用户云数据的速查卡：有哪些数据集、各自能回答什么问题、' +
      '数据覆盖到哪一天、大概多大体量。返回一份几 KB 的 Markdown，成本极低。' +
      '看完再用 read_data 取具体内容 —— 不要凭印象猜数据集名，也不要跳过这一步直接拉明细。' +
      '只读，不会改动任何数据。',
    inputSchema: {
      type: 'object',
      properties: {
        format: {
          type: 'string',
          enum: ['md', 'json'],
          description: 'md = 可读卡片（默认，省 token）；json = 结构化，含网址与字段清单'
        }
      },
      required: [],
      additionalProperties: false
    }
  };

  /* ---------------- 读层 · 通用取数（MCP 一期新增） ----------------
     ★ 为什么不「一个数据集一个工具」：
       read_todo 的 schema 是 1.2 KB。按同样精细度做 10 个数据集就是 12 KB
       的 tools/list —— 而且这是**每次会话开场都要付**的固定成本，
       跟用不用得上无关。更糟的是工具一多，客户端挑错工具的概率直线上升，
       「AI 调错工具」比「AI 抄错 token」更难查（它不报错，只是答非所问）。
       所以这里用**一个工具 + dataset 枚举**，把 N×schema 压成一份。
     ★ 参数为什么敢列这么全：因为不列更糟。列了，客户端会在 UI 上给出提示，
       AI 少走一遍试错；不列，它只能靠读 description 里的散文去猜参数名。
       列全的代价约 2 KB，换掉的是一整类 400 错误，划算。 */
  const TOOL_READ_DATA = {
    name: 'read_data',
    description:
      '读取用户的任意一个云数据集（只读）。dataset 必填；其余参数按数据集不同而不同，' +
      '不传任何参数 = 该数据集的概览／目录（通常最省 token，先这样读）。\n' +
      '可用数据集：' + dsMenu() + '。\n' +
      '⚠️ 四条纪律：\n' +
      '① 先调 read_catalog 看清单和体量提示，别跳过；\n' +
      '② 只传本数据集支持的参数 —— 传了不支持的，服务端会忽略并在返回开头列出来，' +
      '看到那行说明就照它改，不要反复重试同一个参数；\n' +
      '③ 大体积数据集（footprint / collections）先按 category / type 收窄，绝不整份拉；\n' +
      '④ chat / voicelog 永远先读目录再读正文（先拿日期，再拿那天）。\n' +
      '只读，不会改动任何数据。要写事项台请用 write_todo。',
    inputSchema: {
      type: 'object',
      properties: {
        dataset: {
          type: 'string',
          enum: dsKeys(),
          description: '必填。数据集名，取值见上面「可用数据集」那行'
        },
        from: { type: 'string', description: '起始日 YYYY-MM-DD（timelog/voicelog/chat/learn/todo）' },
        to: { type: 'string', description: '截止日 YYYY-MM-DD，含当天（同上）' },
        date: { type: 'string', description: '单日 YYYY-MM-DD（voicelog 最常用）' },
        id: { type: 'string', description: '单条 id（people/todo/collections）：读这一条的全文' },
        part: { type: 'string', description: '分片：todo/learn 用 items / reviews / goals' },
        mode: { type: 'string', description: '读取模式：voicelog 的 index、chat 的 timeline' },
        q: { type: 'string', description: '关键词搜索（chat/collections/voicelog/thoughts）' },
        /* 2026-12-04 加：思想集专用参数。
           ids 是「让 AI 自己判断」的入口：一次取最多 8 条全文，读完再判断
           是重复、支撑、反驳还是无关 —— 语义判断只能在调用方做。 */
        topic: { type: 'string', description: '领域 id 或中文名（thoughts，如 work / 工作）：读该领域下全部条目的标题+摘要。' +
          'thoughts/3 起没有「主题节点」了，18 个主题已并入 8 个领域' },
        ids: {
          type: 'string',
          description: '逗号分隔的 id 列表（thoughts），最多 8 条：批量取全文。' +
            '判断「是不是重复 / 支撑 / 反驳」必须用这个读全文，摘要不够'
        },
        only: {
          type: 'string',
          description: '只取某一类（thoughts）：claims = 只要有正文的条目（做分析用这个，默认）；' +
            'questions = 只要那些只有标题的待写问题'
        },
        relate: {
          type: 'string',
          description: '一段新想法（thoughts）：返回「字面撞上了哪几个词」+ 主题清单。' +
            '**它是线索不是答案** —— 不做语义判断，没列出来不代表库里没有，' +
            '拿到候选后请用 ids 取全文自己读'
        },
        summary: { type: 'string', description: '汇总粒度（timelog）：day / month / year / item / category' },
        category: { type: 'string', description: '类型筛选（footprint）：sight / fun / food / wishlist / journey / drink' },
        type: { type: 'string', description: '类型筛选（collections）：anime / movie / book / game' },
        talker: { type: 'string', description: '会话名（chat）：用目录里「」包起来的原文，别带〔私聊〕这类标签' },
        talkers: { type: 'number', description: '传 1 = 只列所有会话名单（chat）' },
        status: { type: 'string', description: '状态筛选（todo）：open / done / all' },
        list: { type: 'string', description: '清单名（todo）：中文原名 工作/生活/学习/收集箱' },
        tag: { type: 'string', description: '标签筛选（todo）' },
        project: { type: 'string', description: '项目名（learn），如「句子库」' },
        fields: { type: 'string', description: '额外字段（collections）：传 summary 才下发长简介' },
        days: { type: 'number', description: '最近 N 天（voicelog）' },
        sid: { type: 'string', description: '单轮会话 id（voicelog）：读那一轮正文' },
        onlyFlawed: { type: 'number', description: '传 1 = 只看薄弱题（learn）' },
        history: { type: 'boolean', description: '附带备注修改历史（todo，仅 id 模式）' },
        limit: { type: 'number', description: '返回条数。默认各数据集不同（todo 60 / learn 100 / collections 100）' },
        offset: { type: 'number', description: '跳过条数（翻页）' },
        format: {
          type: 'string',
          enum: ['md', 'json'],
          description: '默认 md（省 token，AI 读得懂）；要精确解析字段才用 json'
        }
      },
      required: ['dataset'],
      additionalProperties: false
    }
  };

  const TOOLS = [
    TOOL_READ_CATALOG,
    TOOL_READ_DATA,
    /* ---------------- 思想集 · 写（2026-12-04 加） ----------------
       ★ 这个工具是整个思想集的目的地。没有它，用户想存一条思想
         得自己在网页上敲、自己在 310 条里找落点、自己选关系类型 ——
         实际结果是 315 条关系里 292 条只是「归属」，一条论证都没连上。
       ★ 规矩写在工具描述里（AI 会读），闸门写在服务端（AI 改不了）：
         写进去一律 pending，settled 只能由人在网页上点。 */
    {
      name: 'write_thought',
      description:
        '往用户的思想集里写一条「已经想清楚了的东西」。只读用 read_data(dataset="thoughts")。\n' +
        '\n' +
        '★ 四步，别跳：\n' +
        '  1) read_data(dataset="thoughts") 读地图 —— 8 个领域、每个 3 条代表，约 3 KB；\n' +
        '  2) 挑 1~2 个疑似领域展开：read_data(dataset="thoughts", topic="<领域名>")；\n' +
        '  3) 挑 3~8 条取全文：read_data(dataset="thoughts", ids="t_a,t_b,t_c")；\n' +
        '     **判重复 / 支撑 / 反驳只能靠读全文，摘要和标题都不够。**\n' +
        '  4) 已经说过 → edit 补；说得不够 → edit 改；全新 → add。并把关系一起连上。\n' +
        '\n' +
        '★ 类型只有四层，判据是「这句话的作者是谁」：\n' +
        thKindGuide + '\n' +
        '  一句话版：作者不是你 → material；是你且在判断 → view；能照着做 → method；在约束自己 → boundary。\n' +
        '  默认值 view 只在你确实分不清时用，别拿它当垃圾桶。\n' +
        '\n' +
        '★ 领域（scene）必填，从 8 个里选一个：' + thSceneMenu + '。\n' +
        '  「想不出归哪」不等于 base —— 先问「这条是在哪个场合用的」。\n' +
        '\n' +
        '★ 关系（relates）—— 这个库最缺的就是它，别只写正文：\n' +
        '  supports 支撑：A 是 B 的证据（A→B）\n' +
        '  requires 前提：B 要先有 A（A→B）——「X 是 Y 的前提」写成 from=X, to=Y\n' +
        '  derives 衍生：A 推出 B　　abstracts 归属：A 是 B 的一例\n' +
        '  contradicts 反驳：两者冲突　　relates 相关：只是有关（别滥用）\n' +
        '  **方向反了，读出来的行动结论就是反的。** note 里写清凭什么连这条。\n' +
        '\n' +
        '★ 写完自检三问（不满足就改，别交）：\n' +
        '  1) 只讲一个命题吗？三件事塞一条，以后既没法引用也没法反驳；\n' +
        '  2) 类型判据过一遍：这句话的作者是谁？\n' +
        '  3) 至少连了一条关系吗？没有 = 又往库里加了一座孤岛。\n' +
        '\n' +
        '硬规矩（服务端强制，不是建议）：\n' +
        '  · 写进去一律 pending，settled 只能用户在网页上点（传了会被降级并告诉你）；\n' +
        '  · 改已定条目的正文，状态自动降回待审；改动都留 revisions，原话查得到；\n' +
        '  · unrel 只能删「自己建的 + 两端都待审」的关系；其余改动用 amend 提申请，\n' +
        '    reason 必填 —— 写「现在这条读出来会得出什么错结论」，而不是「这条不对」。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'edit', 'status', 'rel', 'unrel', 'amend'],
            description: 'add=新建一条；edit=改标题/摘要/正文；status=改状态；' +
              'rel=只连一条关系；unrel=删掉一条关系（只限自己建的待审关系）；' +
              'amend=提一条更正申请（改已定的/别人的关系走这个，等人裁决）'
          },
          id: { type: 'string', description: '目标条目 id（t_xxx）。edit / status / amend 改条目时必填。不要凭印象编，先 read_data 拿。' },
          target_kind: {
            type: 'string',
            enum: ['relation', 'thought'],
            description: 'amend 用：要改的是关系（relation）还是条目正文（thought）。' +
              '★ 不叫 kind —— kind 已经专指条目类型（材料/观点/方法/边界），同一个字段装不了两件事'
          },
          change: {
            type: 'string',
            enum: ['delete', 'retype', 'reverse', 'rewrite'],
            description: 'amend 用：改成什么 —— delete=删掉 / retype=换关系类型 / ' +
              'reverse=关系反向 / rewrite=改条目正文。**注意不是 action**：action 是「调用哪个动作」'
          },
          /* ★ 2026-12-06 补：amend 一直要求 reason（服务端缺了会 400），
             但 schema 里从来没有这个字段 —— additionalProperties=false 的客户端
             根本传不进来，amend 等于不可用。 */
          reason: {
            type: 'string',
            description: 'amend 必填：为什么该改。写「现在这条读出来会得出什么错的结论」，' +
              '而不是「这条不对」—— 人靠这句话裁决'
          },
          proposal: {
            type: 'object',
            description: 'amend 用：改成什么样子。retype 给 {type:新类型}；' +
              'reverse 给 {from,to}；rewrite 给 {content:新正文, summary:新摘要}'
          },
          title: { type: 'string', description: '标题。add 必填。一句完整的话，不要写主题词（「关于投入的思考」是坏标题）。' },
          summary: { type: 'string', description: '一句话摘要（可选）。写给未来的自己看，不是给搜索引擎。' },
          content: { type: 'string', description: '正文（markdown，可选）。有推演过程就写在这里。' },
          kind: {
            type: 'string',
            enum: TH_KINDS.map(function (k) { return k.id; }),
            description: '类型（四层，判据是「这句话的作者是谁」）：' +
              TH_KINDS.map(function (k) { return k.id + '=' + k.label; }).join(' / ') +
              '。作者不是你 → material；是你且在判断 → view；能照着做 → method；' +
              '在约束自己（不许 / 只在…才）→ boundary。分不清才用 view，别当垃圾桶'
          },
          scene: {
            type: 'string',
            enum: TH_SCENES.map(function (s2) { return s2.id; }),
            description: '领域（必填）：' + thSceneMenu + '。也可传中文名（工作 / 学习与成长）。' +
              '「想不出归哪」不等于 base，先问「这条在哪个场合用」'
          },
          topic: {
            type: 'string',
            description: 'scene 的旧名，仍可用（等同 scene）。12-06 起领域是属性，不再建归属线'
          },
          relates: {
            type: 'array',
            maxItems: 8,
            items: {
              type: 'object',
              properties: {
                to: { type: 'string', description: '另一端条目 id' },
                type: {
                  type: 'string',
                  enum: ['supports', 'contradicts', 'requires', 'derives', 'relates', 'abstracts']
                },
                note: { type: 'string', description: '这条关系的一句话说明（可选但强烈建议）' }
              },
              required: ['to', 'type']
            },
            description: 'add 时顺带要连的关系。**这是重点**：只写正文不连关系，等于又往库里加了一条孤岛。'
          },
          status: {
            type: 'string',
            enum: ['pending', 'doubting', 'dropped'],
            description: 'action=status 时用。**没有 settled** —— 已定只能由人设。dropped 表示这条不再成立（软删，可恢复）。'
          },
          from: { type: 'string', description: 'action=rel：起点条目 id' },
          to: { type: 'string', description: 'action=rel：终点条目 id' },
          type: { type: 'string', description: 'action=rel：关系类型，取值同 relates[].type' },
          note: { type: 'string', description: 'action=rel 或 edit 的说明：为什么改 / 为什么这样连' },
          writer: {
            type: 'string',
            description: '谁在写：misaka（用户的 AI）/ baishou（白守日记）/ 其他。出事时要查得到源头。默认 ai。'
          }
        },
        required: ['action'],
        additionalProperties: false
      }
    },
    {
      name: 'read_todo',
      description:
        '读取用户的事项台（待办 / 目标）。不传参数 = 概览：今天要做、逾期、未来已排期、收件箱、目标进度、重复规则，' +
        '每条都带 id —— 写操作要用这个 id。传 id = 读单条全文（含备注、可选备注历史）。' +
        'part=items 可翻明细，并按 状态 / 清单 / 日期 / 标签 筛。只读，不会改动任何数据。',
      inputSchema: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '事项 id，读单条全文（含备注）。给了 id 会忽略其他筛选条件。' },
          part: {
            type: 'string',
            enum: ['overview', 'items'],
            description: 'overview = 概览（默认）；items = 明细列表（可分页、可筛选）'
          },
          status: {
            type: 'string',
            enum: ['all', 'open', 'done'],
            description: 'items 用：状态筛选，默认 all（软删的不出现在任何一档里）'
          },
          list: { type: 'string', description: 'items 用：清单名，如 工作 / 生活 / 学习 / 收集箱' },
          from: { type: 'string', description: 'items 用：计划日起始 YYYY-MM-DD' },
          to: { type: 'string', description: 'items 用：计划日截止 YYYY-MM-DD' },
          tag: { type: 'string', description: 'items 用：标签' },
          limit: { type: 'number', description: 'items 用：返回条数，默认 60，最大 200' },
          offset: { type: 'number', description: 'items 用：跳过条数（翻页）' },
          history: { type: 'boolean', description: 'id 模式下附带备注修改历史' },
          hlimit: { type: 'number', description: 'id + history 时：历史条数，默认 10，最大 50' },
          format: {
            type: 'string',
            enum: ['md', 'json'],
            description: 'md = 可读文本（默认）；json = 原始结构化数据（要精确解析字段时用）'
          }
        },
        required: [],
        additionalProperties: false
      }
    },
    {
      name: 'write_todo',
      description:
        '修改用户的事项台。单条写传 action + 字段；批量写传 ops 数组（单次最多 20 条，部分成功也会返回每条的成败）。' +
        '动作：add / edit / done / undone / note / delete / restore，目标层 goal_add / goal_edit / goal_archive / goal_restore。' +
        '⚠️ 写之前必须先用 read_todo 拿到真实 id，不要凭印象编 id。' +
        '⚠️ 字段名最易错：日期是 date（不是 due / deadline），优先级是 prio（不是 priority），' +
        '备注是 note（不是 desc），目标名是 name（不是 title），挂目标是 goalId（不是 goal 字符串）。' +
        '⚠️ delete 是软删（status=dropped），可用 restore 恢复；不支持真删。' +
        '⚠️ 建重复任务（repeat ≠ none）会生成「母版」，母版不进待办列表、网页上也看不到，只是为了「今天做一次」就不要设 repeat。',
      inputSchema: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['add', 'edit', 'done', 'undone', 'note', 'delete', 'restore',
              'goal_add', 'goal_edit', 'goal_archive', 'goal_restore'],
            description: '单条写的动作。给了 ops 就忽略它。'
          },
          ops: {
            type: 'array',
            items: { type: 'object' },
            description: '批量写：每项是一个带 action 的对象，最多 20 条。'
          },
          id: { type: 'string', description: '目标事项的 id（edit / done / undone / note / delete / restore 必填；目标层动作填目标 id）' },
          clientId: { type: 'string', description: '幂等键。add 时带上：同一 clientId 重试不会写出两条。' },
          title: { type: 'string', description: '事项标题。add 必填。' },
          note: { type: 'string', description: '备注正文（markdown）。action=note 时用 text 字段；edit 时可直接改 note。' },
          text: { type: 'string', description: 'action=note 专用：备注内容。' },
          append: { type: 'boolean', description: 'action=note 专用：true = 追加到末尾，false/不传 = 整段覆盖。' },
          list: { type: 'string', description: '清单名，用中文原名：收集箱 / 工作 / 生活 / 学习。不传默认收集箱。' },
          tags: { type: 'array', items: { type: 'string' }, description: '标签数组' },
          important: { type: 'boolean', description: '四象限「重要」轴' },
          urgent: { type: 'boolean', description: '四象限「紧急」轴' },
          prio: { type: 'number', description: '优先级 0–3（P0 最高），不传默认 2' },
          date: { type: 'string', description: '计划日 YYYY-MM-DD。不传 = 收件箱（未排期）。格式不对直接报错。' },
          time: { type: 'string', description: '计划时间 HH:MM，必须补零（09:00）' },
          estimate: { type: 'number', description: '预计分钟数' },
          span: { type: 'number', description: '占几天（时间线长条），不传 1' },
          repeat: { type: 'string', description: '重复规则：none / daily / workday / weekly / monthly / yearly' },
          subs: {
            type: 'array',
            items: { type: 'object' },
            description: '子任务：[{title, min, done}]，min 是分钟数'
          },
          goalId: { type: 'string', description: '挂到哪个目标，填 read_todo 概览「目标」表里的 id（形如 g_xxx）。留空是正常状态。' },
          goalSort: { type: 'number', description: '在这个目标内的执行顺序，从 1 起' },
          link: { type: 'string', description: '外部链接，必须 http:// 或 https:// 开头' },
          sort: { type: 'number', description: '列表内手动排序值' },
          name: { type: 'string', description: '目标层专用：目标名（goal_add 必填，注意不叫 title）' },
          role: { type: 'string', description: '目标层专用：root / path / enabler' },
          why: { type: 'string', description: '目标层专用：这个目标为了什么' },
          deadline: { type: 'string', description: '目标层专用：截止日 YYYY-MM-DD' },
          parentId: { type: 'string', description: '目标层专用：父目标 id（只有 role=root 的能当上级）' },
          items: {
            type: 'array',
            items: { type: 'object' },
            description: '目标层专用（仅 goal_add）：顺带建的事项，最多 40 条，会自动排 goalSort。'
          }
        },
        required: [],
        additionalProperties: false
      }
    },
    /* ---------------- 学习库 · 到期队列（2026-11-27 加） ----------------
       ★ 为什么单独一个工具，而不是 read_data(dataset='learn', part='items')：
         read_data 的 items 是「题库全量 + 分页」，给的是**清单**；
         这里要的是**今天该练谁**，是查询结果，不是清单。
         更要紧的是它带 r（可提取性）—— 那个值是现算的，库里不存，
         从 items 明细里读不到。让 AI 自己去算遗忘曲线等于让它猜。 */
    {
      name: 'read_review_queue',
      description:
        '学习库里**今天该练的**题目（默认跨全部项目）。这是「用英语聊天时顺带考他几个词」的入口。\n' +
        '不传参数 = 概览：今天到期的、从没练过的、偏弱的各有多少条。传 limit 才返回具体条目。\n' +
        '\n' +
        '★ 每条带 r（可提取性 0~1，越大越熟）。**看 r，不要只看「在不在库里」**：\n' +
        '  · r 接近 0：他基本想不起来了，这种词值得多出现几次\n' +
        '  · r 0.4~0.7：半生不熟，最适合在对话里制造一次「不得不用它」的场景\n' +
        '  · r > 0.8：已经很熟了，再硬塞只会让英语显得刻意\n' +
        '\n' +
        '★★ 一次只取 3~5 条。把 20 个生词塞进一场对话，那不叫聊天，叫听写。',
      inputSchema: {
        type: 'object',
        properties: {
          project: {
            type: 'string',
            description: '项目名（如「英语单词」）或 id。不传 = 扫全库（跨项目）。' +
              '库很大时服务端会要求你收窄，照它说的加这个参数即可。'
          },
          limit: { type: 'number', description: '取几条，默认 20，上限 100。建议传 3~5。' }
        },
        required: [],
        additionalProperties: false
      }
    },
    /* ---------------- 学习库 · 回写（2026-11-27 加） ----------------
       ★ 唯一的写学习库入口。它做的事等价于「他在库里做了一道记忆题」：
         写一条 review 事件 + 推进 FSRS 状态（S/D/due 由**服务端**算，
         因为 AI 手里没有 ts-fsrs，也不可能算对）。 */
    {
      name: 'write_review',
      description:
        '把「对话里测出来的一次结果」写回学习库 —— 等价于他在库里做了一道记忆题。\n' +
        '\n' +
        '【两种用法】\n' +
        '① 考已有的词：{ project:"英语单词", reviews:[{ front:"amber", result:"forgot" }] }\n' +
        '   也可以直接用 itemId（read_review_queue 返回的那个）。\n' +
        '② 遇到一个新词他不认识，顺手建题并记一次：\n' +
        '   { project:"英语单词", reviews:[{ front:"amber", result:"forgot", create:true, back:"琥珀色" }] }\n' +
        '   建题**必须**给 back（释义）—— 空壳题进了库，以后复习时无从判断对错。\n' +
        '\n' +
        '【result 取值】remembered 想起来了／forgot 没想起来、用错、说不懂；\n' +
        'correct 与 wrong 是同一件事的选择题说法，skipped 表示跳过（等同于不会）。\n' +
        '\n' +
        '★★★ 什么时候该写、什么时候不该写（判错的代价不可逆，请严格按这个来）\n' +
        '· **只在「你确实在考这个词」时才算数。** 你只是顺口用了它、他没接话 —— 这不算考过，**不要写**。\n' +
        '  否则一次普通聊天会写入几十条 forgot，把他的复习队列灌爆，然后他就再也不想用了。\n' +
        '· 你明确问了 / 他必须用那个词才能回答 / 他答了 → 这时**沉默或答错都算 forgot**。\n' +
        '  这是用户本人定的口径：没有明确表示「记住了」，就按没记住记。\n' +
        '· 只有以下情况可以写 remembered：他说懂了 / 他主动且正确地用了那个词 / 你提问后他答对。\n' +
        '· 宁可漏记，不可误记：误记 remembered 会让这个词提前毕业，而他其实并不会 ——\n' +
        '  这个错**不可逆**（复习事件只追加、状态被覆盖）。\n' +
        '\n' +
        '【其他】一次最多 30 条；不要传 rating（你没有他的主观感受，会一律给 3）。\n' +
        '写完不要念回执给他听 —— 这是后台动作，不是聊天内容。',
      inputSchema: {
        type: 'object',
        properties: {
          project: {
            type: 'string',
            description: '项目名（如「英语单词」）或 id。给了它，下面每条就不必各自带 project。'
          },
          sessionId: {
            type: 'string',
            description: '这一轮对话的标识，起个稳定的名字即可（如 chat-20261127-1）。' +
              '用来复盘「那次聊完到底记住了几个」。不传则自动按分钟生成。'
          },
          reviews: {
            type: 'array',
            description: '一次要写回的结果，最多 30 条。',
            items: {
              type: 'object',
              properties: {
                itemId: { type: 'string', description: '题目 id（read_review_queue 返回的 id）。有它就优先用它。' },
                front: { type: 'string', description: '题干原文（单词/句子）。没有 itemId 时靠它定位题目。' },
                result: {
                  type: 'string',
                  enum: ['remembered', 'forgot', 'correct', 'wrong', 'skipped'],
                  description: '本次结果。remembered/correct = 会；forgot/wrong/skipped = 不会。'
                },
                project: { type: 'string', description: '仅当这一条与顶层 project 不同时才给。' },
                create: {
                  type: 'boolean',
                  description: '给了 front 但库里查不到时，是否顺手建题。为 true 时必须同时给 back。'
                },
                back: { type: 'string', description: '释义。create=true 时必填。' },
                tags: { type: 'array', items: { type: 'string' }, description: '分类标签（可选，最多 12 个）。' },
                note: { type: 'string', description: '备注，比如这个词最初在哪句话里遇到的（可选）。' },
                rating: {
                  type: 'number',
                  description: '1~4 自评档位（可选）。一般**不要给** —— 那是他自己的主观感受，你代不了。'
                }
              },
              required: ['result'],
              additionalProperties: false
            }
          }
        },
        required: ['reviews'],
        additionalProperties: false
      }
    }
  ];
  const TOOL_MAP = {};
  TOOLS.forEach(function (t) { TOOL_MAP[t.name] = t; });

  /* initialize 的 instructions —— 这是「降低错误率」最划算的一段：
     AI 每次握手都会读它，比在工具 description 里重复十遍都有效。
     ★ 2026-11-18 重写：原来只讲事项台。现在读层覆盖全站，
       所以第一句必须把「先 read_catalog」钉死 —— 否则 AI 会直接猜 dataset 名。 */
  const INSTRUCTIONS =
    '用户（张泽豪）的个人云数据，跑在腾讯云开发上，与网页端／App 同一份数据库。\n' +
    '\n' +
    '【读】\n' +
    '1. 第一步永远先调 read_catalog：它列出全部可读数据集、各自能回答什么问题、数据覆盖到哪天。只有几 KB。\n' +
    '2. 再用 read_data 取内容：dataset 必填；不传其他参数 = 该数据集的概览／目录（最省 token，先这样读）。\n' +
    '3. 不要去找网址、也不要管 token —— 这两样都在 MCP 配置里，你看不到也不需要。\n' +
    '4. 大体积数据集先收窄：footprint 按 category、collections 按 type；chat／voicelog 永远先读目录再读正文。\n' +
    '5. 返回里出现的网址已去掉 token，跟不了 —— 要翻页请用 limit／offset／from／to 这类参数。\n' +
    '\n' +
    '【写】三条通道：事项台 write_todo、学习库 write_review、思想集 write_thought。\n' +
    '思想集这条最容易写歪：先 read_data(dataset="thoughts") 读地图，再按 ids 取全文判断是重复/支撑/反驳，\n' +
    '别凭标题下结论。类型只有四层（材料/观点/方法/边界），判据是「这句话的作者是谁」；领域 scene 必填（8 个选一个）；\n' +
    '写进去一律待审，settled 只能他本人在网页上点。判据与反例见 write_thought 的说明。\n' +
    'write_todo 之前必须先用 read_todo 或 read_data 拿到真实 id；\n' +
    '不要凭印象编 id，也不要在没读到的情况下断言「没有这条」。\n' +
    'delete 是软删（可 restore）；清单名用中文原名（工作／生活／学习／收集箱）；日期字段叫 date，优先级叫 prio。\n' +
    'write_review 是把「对话里测出来的结果」写回学习库，等价于他做了一道记忆题。\n' +
    '核心规则：**沉默不等于答对** —— 只有你确实考过那个词时沉默才算 forgot；顺口用一句不算考过，不要写。\n' +
    '宁可漏记不可误记：误记「记住了」会让那个词提前毕业，而他其实不会，且不可逆。写完不要念回执。\n' +
    '\n' +
    '【练】他说「用英语聊」「考考我」「练一下」时，这不是普通聊天：\n' +
    '1. 先 read_review_queue 取 3~5 条（不带 project 会直接回项目清单+条数，照着挑一个再读）；\n' +
    '2. 把这几个词**自然嵌进对话**，绝对不要标注成「生词：xxx」—— 标注了就变成听写，两个目标同时废掉；\n' +
    '3. 他卡住/用错/说看不懂 → write_review(result=forgot)；流畅理解或主动用对 → remembered。\n' +
    'r 越低越该出现；r>0.8 的放过它，硬塞会让英语显得刻意。一轮最多 3~5 个，多了就是考试。\n' +
    '\n' +
    '【通用】401／403 不要反复重试 —— 那不是参数问题，重试只会白烧额度；\n' +
    '400 先看返回里的「服务端原话」，那里通常已经写清哪个参数不对了。';

  /* =========================================================
   * 调用者身份
   * ---------------------------------------------------------
   * 返回 { perm: 'write'|'read', token: '<原样 token>' } 或 null。
   * 写 token 优先 —— 它权限更高（能读也能写）。
   *
   * ★ 2026-11-18 改：原来只返回 'write' / 'read' 字符串，因为那会儿读工具
   *   （read_todo）走的是 todoLib().aiTodo() 内部调用，不经过 HTTP token 校验，
   *   拿不到 token 也不影响。现在 read_data 要转发到真实的 /ai/* 路由。
   *   perm 保留：写工具要不要放行，跟「能不能读」是两件事。
   * ★ token 保留但**不再用于转发**：转发时的读 token 由服务端 aiMcpInvoke 自己注入
   *   （写 token 与读 token 分属两个集合，透传写 token 会让 /ai/* 全线 401）。
   *   这里返回的 token 只用于响应脱敏兜底 —— 调用者用读 token 时它正好等于真 token。
   * ★ 两个 auth 函数返回的都是「校验通过的 token 字符串或 ''」，不是布尔。
   *   这一点很要紧：写成 if (await xxxAuth(...)) 只能拿到真值，
   *   拿不到字符串，token 就断了。
   * ========================================================= */
  async function callerPerm(event, headers) {
    /* 三把钥匙并发试（2026-11-27 引入第三把后改的）。
       原来是串行「先试写、失败再试读」—— 因为通常只配了一把，第一个必失败，
       等于每个请求都要白付一次读库往返（本环境读一条小文档约 400ms）。
       三把一起并发，最坏情况仍是 400ms 而不是 1200ms，且判定顺序不变：
       写优先于读，两个写 token 各自独立、互不覆盖。 */
    const guard = function (fn) {
      return Promise.resolve()
        .then(function () { return fn(event, headers); })
        .catch(function () { return ''; /* 读库抖动不当作「已授权」 */ });
    };
    const got = await Promise.all([
      guard(todoWriteAuth), guard(learnWriteAuth), guard(aiAuthToken),
      guard(thoughtsWriteAuth)
    ]);
    if (got[0]) return { perm: 'write', token: String(got[0]) };
    if (got[3]) return { perm: 'th', token: String(got[3]) };
    if (got[1]) return { perm: 'learn', token: String(got[1]) };
    if (got[2]) return { perm: 'read', token: String(got[2]) };
    return null;
  }

  /* =========================================================
   * 读层 · 速查卡 / 通用取数（2026-11-18 加，MCP 一期）
   * ---------------------------------------------------------
   * 这一层不碰业务逻辑，只做四件事：
   *   ① 参数整理（认识的透传、不认识的点名）
   *   ② 调 invokeAi → 真实路由（继承全部既有保护）
   *   ③ 脱敏（把响应里出现的 token 抹掉，见下）
   *   ④ 错误翻译（把 401/403/400 翻成 AI 能照着改的人话）
   *
   * ★ 为什么必须脱敏 —— 这条容易漏，漏了整套设计就白做：
   *   index.js 的 aiAbs() 会把「调用者的 token」拼进返回的 url 字段/nextUrl 里
   *   （那是给 HTTP 读者用的，不带 token 它打不开）。我们从内部把 token 传进去，
   *   于是响应里就带着真 token 回来了。若不抹掉，等于「本来想让 AI 看不见 token，
   *   结果每个响应都给它抄一份」—— 比原来把 token 写进提示词还糟。
   *   抹掉之后 AI 跟随 URL 会 401，所以我们同时要在返回里讲清「要翻页请用参数，
   *   不要跟 URL」，否则它会以为服务坏了。
   * ========================================================= */
  const MAX_TEXT = 600 * 1024;

  /** 把响应文本里出现的 token 全部替换成 *** —— 编码形式与原样各抹一遍 */
  function redact(text, token) {
    if (!token || !text) return text;
    let s = String(text);
    try { s = s.split(encodeURIComponent(token)).join('***'); } catch (e) { /* token 含非法字符时跳过 */ }
    s = s.split(String(token)).join('***');
    return s;
  }

  /** 内部路由的响应对象 → { text } 或 { err } */
  function respText(res, token) {
    if (!res || typeof res.body !== 'string') {
      return { err: '内部接口没有返回内容（响应体不是字符串）。这不是你的参数问题，请告知用户。' };
    }
    let text = res.body;
    if (res.isBase64Encoded) {
      try { text = Buffer.from(text, 'base64').toString('utf8'); }
      catch (e) { return { err: '内部接口返回了无法解码的响应体。请告知用户。' }; }
    }
    const code = Number(res.statusCode) || 0;
    if (code >= 400) return { err: translateFail(code, text), code: code };
    text = redact(text, token);
    if (text.length > MAX_TEXT) {
      return {
        err: '返回体积过大（' + Math.round(text.length / 1024) + ' KB，上限 ' +
          Math.round(MAX_TEXT / 1024) + ' KB），已拒绝下发。' +
          '请收窄范围：加 from/to 缩短区间、用 category/type 限定类型、或减小 limit。'
      };
    }
    return { text: text };
  }

  /** 把 HTTP 状态码翻成「AI 看了知道下一步做什么」的话 */
  function translateFail(code, bodyText) {
    let msg = '';
    try {
      const j = JSON.parse(bodyText);
      msg = String((j && (j.message || j.msg || j.error)) || '');
    } catch (e) {
      msg = String(bodyText || '').slice(0, 300);
    }
    const tail = msg ? '　服务端原话：' + msg : '';
    if (code === 401) {
      return '401 未授权 —— 这不是参数问题，重试也不会好。' +
        'MCP 配置里的 token 不是「站点只读 token」（tl_readtoken/ai）。读全部数据集要用那一份；' +
        '事项台写用 todo_writetoken/ai，两份不能互换。请让用户检查 MCP 客户端的 token 配置。' + tail;
    }
    if (code === 403) {
      /* 2026-12-04 修：原来两种完全不同的原因被并成一句话，AI 只能猜
         「要么白名单没加，要么 aiDisabled 关着」——猜错方向就会去改参数或换数据集。
         路径没进白名单是服务端漏配（换数据集、改参数都没用），
         aiDisabled 是用户主动关的（他关的自己知道）。分开说。 */
      if (msg.indexOf('不向这个路径转发') >= 0) {
        return '403 服务端 MCP 白名单里没有这条路径 —— 是服务端漏配，不是你参数错，' +
          '也不是 aiDisabled 关着。换数据集或改参数都没用，' +
          '请把下面这句原话转给用户：MCP 白名单（AI_MCP_PATHS）要补上这个路径。' + tail;
      }
      return '403 这个数据集已被关闭 —— 同样不是参数问题。' +
        '用户在 tl_meta 的 aiDisabled 里关掉了它。' +
        '换个数据集，别改参数重试。' + tail;
    }
    if (code === 404) {
      return '404 查不到 —— id / 会话名 / 项目名可能抄错了。' +
        '先不带 id 读一次概览，从返回值里**照抄**真实的值；不要凭印象编。' + tail;
    }
    if (code === 429) {
      return '429 请求太频繁（每 IP 每分钟上限）。等一分钟再试，不要立刻重试。' + tail;
    }
    if (code === 400) {
      return '400 参数不合法。' + tail +
        '　常见原因：日期不是 YYYY-MM-DD；或格式对但那天不存在（如 2025-02-30）；' +
        '或者传了这个数据集不支持的参数（先 read_catalog 看它支持哪些）。';
    }
    return code + ' 内部接口报错，这不是你的参数问题。' + tail;
  }

  /* ---------------- read_catalog ---------------- */
  function renderCatalog(j, rows) {
    const L = [];
    L.push('# 用户云数据 · 速查卡' + (j && j.today ? '（今天 ' + j.today + '）' : ''));
    L.push('');
    if (j && j.dataThrough) {
      L.push('数据覆盖到 **' + j.dataThrough + '**' +
        (j.lagDays == null ? '' : '（滞后 ' + j.lagDays + ' 天）') + '。');
      L.push('');
    }
    L.push('取内容用 `read_data(dataset=…, …)`。**不用**自己拼网址、**不用**管 token —— ' +
      '这两样都在 MCP 配置里，你看不到也不需要。');
    L.push('');
    L.push(table(['dataset', '数据集', '能回答什么问题', '常用参数', '状态'],
      (rows || []).map(function (r) {
        const ps = (r.params || []).slice(0, 7).join(' ');
        return [r.key, r.title, r.what || '', ps + ((r.params || []).length > 7 ? ' …' : ''),
          r.aiEnabled ? '可读' : '已关闭'];
      })));
    L.push('');
    L.push('> 不传参数 = 该数据集的概览/目录，通常最省 token，**先这样读**。');
    L.push('> 大体积数据集（footprint / collections）先按 category / type 收窄，别整份拉。');
    L.push('> 返回里的网址已被去 token 化，跟不了 —— 要翻页请用 limit/offset/from/to 这类参数。');
    /* ★ 每个数据集的「第一句要点」。
       为什么必须单独列一段：上面那张表格的「能回答什么问题」列会被宽度截断，
       而各数据集最要紧的使用纪律都写在 note 里 —— 表格不显示 note，
       于是 AI 在 catalog 这一步完全读不到纪律，直接按老习惯用，就白改了。
       取 note 的第一行（写 note 时第一行必须是最要紧的那句）。 */
    const notes = (rows || []).map(function (r) {
      const first = String(r.note || '').split('\n')[0].trim();
      return first ? '- **' + (r.title || r.key) + '**：' + first : '';
    }).filter(Boolean);
    if (notes.length) {
      L.push('');
      L.push('## 各数据集的要点（先看这段，再决定怎么读）');
      L.push('');
      notes.forEach(function (n) { L.push(n); });
    }
    return L.join('\n');
  }

  async function readCatalog(a, caller, headers) {
    if (typeof invokeAi !== 'function') {
      return { err: '服务端未注入数据集转发器（invokeAi），MCP 读层不可用。请告知用户。' };
    }
    /* 内部固定要 json：好解析、好脱敏、好重排版。MCP 调用者的 format 只决定**我们**的输出格式。 */
    const q = { brief: '1', format: 'json' };
    /* ★ 不在这里塞 token：aiMcpInvoke 会用它自己库里的 tl_readtoken/ai 覆盖。
       原因见 index.js 那段的注释 —— 写 token 与读 token 分属两个集合，
       把 caller 的 token 透传过去，只配写 token 的客户端会全线 401。 */
    const res = await invokeAi('/ai', q, headers);
    const r = respText(res, caller.token);
    if (r.err) return r;

    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { return { err: '速查卡返回的不是合法 JSON。请告知用户。' }; }
    const raw = (j && Array.isArray(j.datasets)) ? j.datasets : [];
    const m = ds();
    const rows = raw.map(function (d) {
      const local = m[d.key] || null;
      const o = {
        key: d.key,
        title: d.title || (local && local.title) || d.key,
        what: d.what || (local && local.card) || '',
        params: Array.isArray(d.params) ? d.params : ((local && local.params) || []),
        note: d.note || (local && local.note) || '',
        aiEnabled: d.aiEnabled !== false,
        call: "read_data(dataset='" + d.key + "')"
      };
      if (local && local.public) o.public = true;
      return o;
    });
    /* 注册表里有、但 /ai 目录没返回的（比如被 aiDisabled 关掉后从 enabled 里剔掉的），
       补一行「已关闭」—— 否则 AI 会以为「这个数据集不存在」，进而编一个出来。 */
    dsKeys().forEach(function (k) {
      if (rows.some(function (r0) { return r0.key === k; })) return;
      rows.push({
        key: k, title: m[k].title, what: m[k].card, params: m[k].params,
        aiEnabled: false, call: "read_data(dataset='" + k + "')"
      });
    });

    if (String(a.format || 'md').toLowerCase() === 'json') {
      return {
        text: JSON.stringify({
          today: (j && j.today) || '', dataThrough: (j && j.dataThrough) || null,
          lagDays: (j && j.lagDays == null ? null : j.lagDays), datasets: rows
        }, null, 2)
      };
    }
    return { text: renderCatalog(j, rows) };
  }

  /* ---------------- read_data ---------------- */
  async function readData(a, caller, headers) {
    if (typeof invokeAi !== 'function') {
      return { err: '服务端未注入数据集转发器（invokeAi），MCP 读层不可用。请告知用户。' };
    }
    const key = String(a.dataset || '').trim();
    if (!key) return { err: '缺少 dataset。可用：' + dsKeys().join(' / ') };
    const m = ds();
    const d = m[key];
    if (!d) {
      return { err: '没有这个数据集：' + key + '。可用：' + dsKeys().join(' / ') +
        '（先用 read_catalog 看一眼各自能回答什么，别猜。）' };
    }

    /* 参数整理：认识的透传，不认识的点名 —— 点名是关键，
       AI 抄错参数名时最怕「静默忽略」，它会以为筛过了其实没筛。
       ★ 2026-12-04 修：以前这里查的是本文件维护的 ALL_PARAMS 白名单，
         加 thoughts 时忘了往那份清单里补 topic/relate → AI 传 relate 被丢掉，
         返回的是目录，文案还说「已忽略不认识的参数：relate」，
         而同一句里列出的「支持的参数」恰恰包含 relate —— 自相矛盾，AI 只能当没查到。
         改成**按数据集自己声明的 params 判断**（d.params 来自 AI_DATASETS），
         不再有第二份清单可漂。 */
    const declared = (d.params || []);
    const q = {};
    const unknown = [];
    Object.keys(a).forEach(function (k) {
      if (k === 'dataset') return;
      const v = a[k];
      if (v === undefined || v === null || v === '') return;
      if (declared.indexOf(k) < 0) { unknown.push(k); return; }
      q[k] = String(v);
    });
    /* 默认 md：仅当该数据集**声明**支持 format 时才加。
       对 photos / reading（params 里没有 format）硬塞一个 format=md 只会让它们
       把这当成未知参数忽略掉，白白制造噪音。 */
    if (!q.format && d.params.indexOf('format') >= 0) q.format = 'md';

    const res = await invokeAi(d.endpoint, q, headers);
    const r = respText(res, caller.token);
    if (r.err) return r;

    const head = [];
    if (unknown.length) {
      head.push('⚠️ 已忽略不认识的参数：' + unknown.join('、') + '。本数据集（' + d.key +
        '）支持的参数是：' + (d.params.length ? d.params.join(' / ') : '（无，不带参数读概览）') + '。');
    }
    return { text: (head.length ? head.join('\n') + '\n\n' : '') + r.text };
  }

  /* =========================================================
   * 读
   * ========================================================= */
  function buildReadQuery(a) {
    const q = {};
    if (a.id) q.id = String(a.id);
    if (a.id && a.history) q.history = '1';
    if (a.id && a.hlimit) q.hlimit = String(a.hlimit);
    if (!a.id) {
      if (String(a.part || '') === 'items') q.part = 'items';
      if (a.status && a.status !== 'all') q.status = String(a.status);
      if (a.list) q.list = String(a.list);
      if (a.from) q.from = String(a.from);
      if (a.to) q.to = String(a.to);
      if (a.tag) q.tag = String(a.tag);
      if (a.limit) q.limit = String(a.limit);
      if (a.offset) q.offset = String(a.offset);
    }
    return q;
  }

  async function readTool(a) {
    /* aiTodo 的 f 接口是按 HTTP 响应设计的。这里把它降级成「只要 data」：
       mdOrJson 不管 format 一律回 data；mdTable 返回空串 —— aiTodo 会先拼好
       markdown 再交给 mdOrJson，我们不用那份 markdown，省掉表格拼接的开销。
       ⚠️ mdTable 必须是个函数，返回 '' 就行；删掉它会直接 TypeError。 */
    const f = {
      ok: function (data) { return { __ok: true, data: data || {} }; },
      fail: function (code, msg) { return { __ok: false, code: code, msg: msg }; },
      mdTable: function () { return ''; },
      mdOrJson: function (q, md, data) { return { __ok: true, data: data || {} }; }
    };
    const r = await todoLib().aiTodo(buildReadQuery(a), f);
    if (!r || r.__ok !== true) {
      return { err: (r && r.msg) || '读取失败' };
    }
    if (String(a.format || '').toLowerCase() === 'json') {
      return { text: JSON.stringify(r.data, null, 2) };
    }
    if (a.id) return { text: renderOne(r.data) };
    if (String(a.part || '') === 'items') return { text: renderItems(r.data) };
    return { text: renderOverview(r.data) };
  }

  function renderOne(data) {
    const it = data.item || {};
    const L = ['# ' + (it.title || '(无标题)'), ''];
    L.push('- id: `' + (it.id || '') + '`');
    L.push('- 状态: ' + (STATUS_CN[it.status] || it.status || '') +
      '　清单: ' + (it.list || '') +
      '　四象限: ' + (QUAD_CN[it.quad] || it.quad || '') +
      '　优先级: P' + (it.prio == null ? 2 : it.prio));
    L.push('- 计划: ' + (it.date || '未排期') + (it.time ? ' ' + it.time : '') +
      '　预计: ' + (it.estimate || 0) + ' 分钟' +
      (it.span && it.span > 1 ? '　跨 ' + it.span + ' 天' : ''));
    if (it.repeat) L.push('- 重复: ' + (REPEAT_CN[it.repeat] || it.repeat) +
      (it.isTemplate ? '（这是母版，网页列表里看不到）' : ''));
    if (it.tags && it.tags.length) L.push('- 标签: ' + it.tags.join('、'));
    if (it.goalId) L.push('- 目标: ' + (it.goal || '') + '（goalId=`' + it.goalId + '`，顺序 ' + (it.goalSort || 0) + '）');
    else if (it.goal) L.push('- 目标（旧字段，未挂 goalId）: ' + it.goal);
    if (it.link) L.push('- 链接: ' + it.link);
    if (it.doneAt) L.push('- 完成于: ' + it.doneAt);
    if (it.subs && it.subs.length) {
      L.push('', '## 子任务');
      it.subs.forEach(function (s) {
        L.push('- [' + (s.done ? 'x' : ' ') + '] ' + s.title + (s.min ? '（' + s.min + ' 分钟）' : ''));
      });
    }
    L.push('', '## 备注', '');
    L.push(it.note ? String(it.note) : '（无备注）');
    const his = data.noteHistory;
    if (Array.isArray(his) && his.length) {
      L.push('', '## 备注修改历史（' + his.length + ' 条）', '');
      his.forEach(function (h) {
        L.push('- ' + JSON.stringify(h));
      });
    }
    return L.join('\n');
  }

  function renderItems(data) {
    const items = data.items || [];
    const L = [
      '# 事项明细',
      '',
      '共 ' + (data.total || 0) + ' 条，本次返回 ' + items.length +
        ' 条（offset=' + (data.offset || 0) + '，limit=' + (data.limit || 0) + '）',
      '',
      table(['id', '计划日', '时间', '清单', '标题', '状态', '四象限', 'P'],
        items.map(function (i) {
          return [i.id, i.date || '未排期', i.time || '', i.list || '', i.title,
            STATUS_CN[i.status] || i.status, QUAD_CN[i.quad] || i.quad, 'P' + i.prio];
        }))
    ];
    if (data.truncated) {
      L.push('', '> 还有未返回的条目，用 offset=' + ((data.offset || 0) + (data.limit || 0)) + ' 继续读。');
    }
    if (!items.length) L.push('', '_（没有符合条件的条目）_');
    return L.join('\n');
  }

  function renderOverview(data) {
    const ov = data.overview || {};
    const L = [];
    L.push('# 用户的事项台 · 概览', '');
    L.push('今天是 **' + (ov.today || '') + '**（' + (ov.timezone || 'Asia/Shanghai') + '），下面所有「今天/逾期/未来」都以它为准。', '');
    L.push('## 一句话现状');
    L.push('- 未完成 **' + (ov.open || 0) + '** 条：今天 ' + (ov.todayOpen || 0) +
      ' 条，逾期 ' + (ov.overdue || 0) + ' 条，未排期 ' + (ov.inbox || 0) + ' 条');
    const byList = ov.byList && typeof ov.byList === 'object' ? ov.byList : {};
    const listKeys = Object.keys(byList).sort(function (a, b) { return byList[b] - byList[a]; });
    L.push('- 按清单：' + (listKeys.length
      ? listKeys.map(function (k) { return k + ' ' + byList[k]; }).join(' / ')
      : '（暂无未完成事项）'));
    const q = ov.byQuadOpen || {};
    L.push('- 四象限（只数未完成）：重要且紧急 ' + (q.q1 || 0) + '，重要不紧急 ' + (q.q2 || 0) +
      '，紧急不重要 ' + (q.q3 || 0) + '，都不 ' + (q.q4 || 0));
    L.push('- 累计：全部 ' + (ov.total || 0) + ' 条（含母版 ' + (ov.templates || 0) + ' 条），已完成 ' +
      (ov.done || 0) + '，已删 ' + (ov.dropped || 0));
    L.push('');

    const today = data.todayItems || [];
    L.push('## 今天要做（' + today.length + '）', '');
    if (today.length) {
      L.push(table(['id', '时间', '清单', '标题', '四象限', 'P', '预计分钟'],
        today.map(function (i) {
          return [i.id, i.time || '', i.list || '', i.title, QUAD_CN[i.quad] || i.quad, 'P' + i.prio, i.estimate || ''];
        })));
    } else {
      L.push('_（今天没有排期的事项）_');
    }
    L.push('');

    const overdue = data.overdue || [];
    if (overdue.length) {
      L.push('## ⚠️ 逾期（' + (ov.overdue || overdue.length) + '）', '');
      L.push(table(['id', '计划日', '清单', '标题', '四象限'],
        overdue.map(function (i) {
          return [i.id, i.date, i.list || '', i.title, QUAD_CN[i.quad] || i.quad];
        })));
      L.push('');
    }

    const upcoming = data.upcoming || [];
    if (upcoming.length) {
      L.push('## 未来已排期（' + upcoming.length + '）', '');
      L.push(table(['id', '计划日', '时间', '清单', '标题'],
        upcoming.map(function (i) {
          return [i.id, i.date, i.time || '', i.list || '', i.title];
        })));
      L.push('');
    }

    const inbox = data.inbox || [];
    if (inbox.length) {
      L.push('## 收件箱（未排期，' + (ov.inbox || inbox.length) + '）', '');
      L.push(table(['id', '清单', '标题', '四象限'],
        inbox.map(function (i) {
          return [i.id, i.list || '', i.title, QUAD_CN[i.quad] || i.quad];
        })));
      L.push('');
    }

    const goals = ov.goals || [];
    L.push('## 目标（' + goals.length + '）', '');
    if (goals.length) {
      L.push(table(['id', '名称', '角色', '进度(开/总)', '状态', '闲置', '下一步'],
        goals.map(function (g) {
          return [g.id, g.name, g.role || '', (g.open || 0) + '/' + (g.total || 0),
            g.stateCn || g.state || '', (g.idleDays == null ? '' : g.idleDays + ' 天'), g.next || ''];
        })));
      L.push('', '> 给事项挂目标时，goalId 填上面这个 id；目标名用 name 字段，不是 title。');
    } else {
      L.push('_（还没有建目标）_');
    }
    if (ov.goalsError) {
      L.push('', '> ⚠️ 目标层读取失败（' + ov.goalsError + '），上面的「没有目标」不可当作真的没有。');
    }
    if (ov.goalsDropped && ov.goalsDropped.length) {
      L.push('', '> 另有已删除的目标：' +
        ov.goalsDropped.map(function (g) { return g.name + '（' + g.id + '）'; }).join('、') +
        '。别把它们当成「没建过」去重建。');
    }
    L.push('');

    const rep = ov.repeating || [];
    if (rep.length) {
      L.push('## 重复规则（' + rep.length + ' 条，不算进上面的件数）', '');
      L.push(table(['id', '重复', '标题', '清单', '下次出现', '今天网页上'],
        rep.map(function (r) {
          return [r.id, REPEAT_CN[r.repeat] || r.repeat, r.title, r.list || '',
            r.visibleToday ? '就是今天' : (r.nextDate || '算不出来'),
            r.visibleToday ? '看得到' : '看不到（今天没生成实例）'];
        })));
      L.push('', '> 这些是母版，负责每天生成实例。要改规则改它们，要打勾请打当天的实例。');
      L.push('> ⚠️ 母版本身不出现在网页待办列表里，网页也没有「重复规则」管理页面。');
      L.push('');
    }

    return L.join('\n');
  }

  /* =========================================================
   * 写
   * ========================================================= */
  /* ★ 动作白名单（2026-11-06 加）—— 不是冗余校验，是补一个真实的洞：
     tools/list 里的 inputSchema 只是「给 AI 看的说明」，MCP 服务端**不按它校验**
     （SDK 不会拦，我们自己也不拦，args 是原样透传给 aiTodoWrite 的）。
     也就是说 AI 完全可以在 arguments 里手写 action='goal_delete' ——
     而那是**真删**：挂在目标上的事项全部脱钩、子目标变独立根目标，没有回收站。
     事项侧的 delete 是软删（可 restore），这个是真的删，两者不能混淆。
     所以白名单必须是**运行时**的，写在 schema 里不算数。 */
  const ALLOWED_ACTIONS = [
    'add', 'create', 'edit', 'update', 'done', 'undone', 'undo',
    'note', 'delete', 'archive', 'restore',
    'goal_add', 'goal_create', 'goal_edit', 'goal_update', 'goal_archive', 'goal_restore'
  ];
  const BANNED_ACTIONS = {
    goal_delete: 'goal_delete 是真删目标（挂在它上面的事项会全部脱钩，且没有回收站），' +
      'MCP 通道不开放。只想让它从列表消失请用 goal_archive（可 goal_restore 撤回）。'
  };

  function checkActions(ops) {
    for (let i = 0; i < ops.length; i++) {
      const act = String((ops[i] && ops[i].action) || '');
      const at = '第 ' + (i + 1) + ' 条';
      if (!act) return at + '缺少 action。';
      if (BANNED_ACTIONS[act]) return at + '：' + BANNED_ACTIONS[act];
      if (ALLOWED_ACTIONS.indexOf(act) < 0) {
        return at + '：不认识的 action「' + act + '」。可用：' + ALLOWED_ACTIONS.join(' / ') + '。';
      }
    }
    return '';
  }

  async function writeTool(a) {
    let body;
    if (Array.isArray(a.ops) && a.ops.length) {
      body = { ops: a.ops };
    } else {
      body = {};
      Object.keys(a).forEach(function (k) {
        if (k === 'ops') return;
        if (a[k] === undefined || a[k] === null) return;
        body[k] = a[k];
      });
      if (!body.action) {
        return { err: '缺少 action（单条写）或 ops（批量写）。' };
      }
    }

    /* 白名单要覆盖**批量里的每一条**：只查顶层等于没查 */
    const bad = checkActions(Array.isArray(body.ops) ? body.ops : [body]);
    if (bad) return { err: bad };

    const res = await todoLib().aiTodoWrite(body);
    const data = safeJson(res && res.body);
    if (!data) {
      return { err: '写入返回无法解析（HTTP ' + ((res && res.statusCode) || '?') + '）。' };
    }
    if (!data.ok) {
      return { err: data.msg || '写入失败' };
    }
    return { text: renderWrite(data) };
  }

  /* =========================================================
   * 写层 · 学习库（2026-11-27 加）
   * ---------------------------------------------------------
   * 这两个函数只做三件事：调 learnLib、把结果排成人话、把错误翻成可行动的提示。
   * ★ 为什么不直接打 HTTP：/learn/* 全部要求登录态（Bearer 的会话 token），
   *   而 MCP 手里是「写 token」，两者不是一套鉴权。走 learnLib 内部函数
   *   就等于「MCP 已经验过身份了，直接进业务层」—— 与 write_todo 走 todoLib 同款。
   * ========================================================= */

  /** 一列一行地排，不追求好看，只追求 AI 能一眼看出「谁该练」 */
  function renderQueue(r) {
    const items = (r && r.items) || [];
    const head = '# 学习库 · 今天该练的（' + String((r && r.project) || '') + '，' + String((r && r.today) || '') + '）\n';
    if (!items.length) {
      return head + '\n今天没有该练的题。' +
        '\n⚠️ 不要为了「有东西可考」硬造生词 —— 没有到期项就正常聊天。';
    }
    const pool = (r && r.pool) || {};
    /* 大项目走定向查询，各池只取了一部分 —— 用 ≥ 标出来，
       免得 AI 把「至少 20 条到期」读成「一共 20 条」然后跟用户汇报错数字 */
    const ge = (r && r.partial) ? '≥' : '';
    const lines = [
      head,
      '共 ' + (r.total || 0) + ' 条：到期 ' + ge + (pool.due || 0) + ' / 新题 ' + ge + (pool.fresh || 0) + ' / 偏弱 ' + ge + (pool.weak || 0) +
      '。下面给了 ' + items.length + ' 条。',
      '',
      '| r | 题干 | 释义 | 练过 | 上次漏 | 到期 | id |',
      '|---|---|---|---|---|---|---|',
    ];
    items.forEach(function (i) {
      /* ⚠️ 必须把换行压成空格：日语释义里是「**名** · 声调 ①\n\n几个；几岁\n\n例：…」，
         原样塞进 Markdown 表格会让每一行都断成好几行，AI 会把「例：」当成新的一列读。
         这是实测发现的（日语库第一次真跑，2026-11-27）。 */
      const cell = function (v, n) {
        return String(v == null ? '' : v).replace(/\r?\n+/g, ' ').replace(/\s{2,}/g, ' ').replace(/\|/g, '\\|').trim().slice(0, n);
      };
      lines.push('| ' + (typeof i.r === 'number' ? i.r.toFixed(2) : '0') + ' | ' +
        cell(i.front, 60) + ' | ' +
        cell(i.back, 40) + ' | ' +
        (i.reps || 0) + ' | ' + (i.lapses || 0) + ' | ' +
        (i.due || '(没练过)') + ' | ' + (i.id || '') + ' |');
    });
    lines.push('');
    lines.push('★ 挑 3~5 个自然嵌进对话，**不要标注成「生词」**。标注了就从聊天变成听写。');
    lines.push('★ r 越低越该出现；r > 0.8 的放过它，硬塞会让英语显得刻意。');
    return lines.join('\n');
  }

  /** 回执：只说「记了什么」，不复述对话内容 */
  function renderWriteReceipt(r) {
    const lines = [
      '已写入 ' + (r.written || 0) + ' 条' + (r.failed ? '（' + r.failed + ' 条失败）' : '') + '。',
    ];
    const rv = (r && r.reviews) || [];
    if (rv.length) {
      lines.push('', '| 题干 | 结果 | 判定 | 下次 |', '|---|---|---|---|');
      rv.forEach(function (x) {
        lines.push('| ' + String(x.front || '').replace(/\|/g, '\\|') + ' | ' + x.result + ' | ' +
          (x.rating || '') + ' | ' + (x.nextDue || '') + ' |');
      });
    }
    const notes = (r && r.notes) || [];
    if (notes.length) {
      lines.push('', '⚠️ 有几条没落地，原因如下（别反复重试，按提示改参数）：');
      notes.forEach(function (n) {
        lines.push('- 第 ' + (Number(n.index) + 1) + ' 条：' +
          (n.skipped || (n.created ? '已新建题目「' + n.created + '」' : '')));
      });
    }
    if ((r && r.errors && r.errors.length)) {
      lines.push('', '写入报错：' + JSON.stringify(r.errors).slice(0, 400));
    }
    lines.push('', '⚠️ 这是后台动作 —— **不要把这张表念给他听**，继续正常聊天。');
    return lines.join('\n');
  }

  async function reviewQueueTool(a) {
    const L = learnLib();
    if (!L || typeof L.aiQueue !== 'function') {
      return { err: '学习库模块未注入或版本过旧（缺 aiQueue）。请确认云函数已部署最新版本。' };
    }
    const r = await L.aiQueue({ project: a.project, limit: a.limit });
    if (r && r.error) return { err: r.error };
    return { text: renderQueue(r) };
  }

  async function reviewWriteTool(a) {
    const L = learnLib();
    if (!L || typeof L.aiWrite !== 'function') {
      return { err: '学习库模块未注入或版本过旧（缺 aiWrite）。请确认云函数已部署最新版本。' };
    }
    if (!Array.isArray(a.reviews) || !a.reviews.length) {
      return { err: 'reviews 必填，且至少一条。' };
    }
    const r = await L.aiWrite({
      project: a.project, sessionId: a.sessionId, reviews: a.reviews
    });
    if (r && r.error) {
      const notes = (r.notes && r.notes.length)
        ? '\n逐条原因：\n' + r.notes.map(function (n) {
          return '- 第 ' + (Number(n.index) + 1) + ' 条：' + (n.skipped || JSON.stringify(n));
        }).join('\n')
        : '';
      return { err: r.error + notes };
    }
    return { text: renderWriteReceipt(r) };
  }

  /* 思想集写工具（2026-12-04 加）：只做「转调 + 把结果讲成人话」。
     业务规则全在 thoughtsLib().applyWrite 里 —— 这里再判断一遍就是两份实现。 */
  async function thoughtWriteTool(a) {
    if (typeof thoughtsLib !== 'function') {
      return { err: '思想集模块未注入。请确认云函数已部署最新版本。' };
    }
    const L = thoughtsLib();
    if (!L || typeof L.applyWrite !== 'function') {
      return { err: '思想集模块版本过旧（缺 applyWrite）。请确认云函数已部署最新版本。' };
    }
    let r;
    try {
      r = await L.applyWrite(a || {}, (a && a.writer) || 'ai');
    } catch (e) {
      return { err: '写入异常：' + String((e && e.message) || e) };
    }
    if (!r || !r.ok) return { err: (r && r.msg) || '写入失败，但服务端没给原因' };
    return { text: renderThoughtReceipt(r) };
  }

  function renderThoughtReceipt(r) {
    const L = [];
    if (r.action === 'add') {
      L.push('# 已写入思想集：`' + r.id + '`');
      L.push('');
      L.push('状态 **' + r.status + '**（待审）—— 用户在网页上点「已定」才真正进他的信念库。');
      /* ★ 2026-12-06：把「它写的东西会被读成什么」摆回去。
         AI 看不到网页，只看到这段文字 —— 回执不说，它永远不会知道自己写歪了。 */
      L.push('类型：**' + (r.kind_label || '未标注') + '**　领域：**' + (r.scene_label || '未归入') + '**');
      if (r.links && r.links.length) {
        L.push('');
        L.push('顺带连了 ' + r.links.length + ' 条关系：');
        r.links.forEach(function (x) { L.push('- ' + x.type + ' → `' + x.to + '`'); });
      } else {
        L.push('');
        L.push('⚠️ **这条没有连任何关系** —— 它在库里是一座孤岛，以后既不会被引用也不会被反驳。' +
          '如果它和已有条目有支撑 / 反驳 / 前提关系，现在用 action=rel 补上。');
      }
    } else if (r.action === 'edit') {
      L.push('# 已改：`' + r.id + '`');
      L.push('');
      L.push('改动字段：' + (r.changed || []).join(' / '));
      L.push('状态：' + (r.status || '') + '（原 ' + (r.from_status || '') + '）');
    } else if (r.action === 'status') {
      L.push('# 状态已改：`' + r.id + '`　' + r.from + ' → ' + r.status);
    } else if (r.action === 'rel') {
      L.push('# 关系已连：`' + r.id + '`');
      L.push('');
      L.push(r.from + ' —' + r.type + '→ ' + r.to);
    }
    if (r.note) { L.push(''); L.push(r.note); }
    if (r.msg) { L.push(''); L.push(r.msg); }
    return L.join('\n');
  }

  function renderWrite(data) {
    const L = ['# 写入结果', ''];
    L.push('成功 **' + (data.succeeded || 0) + '** / ' + (data.count || 0) +
      (data.failed ? '，失败 ' + data.failed : ''));
    L.push('');
    (data.results || []).forEach(function (r) {
      const idx = (r.index == null ? 0 : r.index) + 1;
      if (r.ok) {
        const bits = [];
        if (r.action) bits.push(r.action);
        if (r.id) bits.push('id=`' + r.id + '`');
        if (r.name) bits.push('「' + r.name + '」');
        if (r.title) bits.push('「' + r.title + '」');
        if (r.existed) bits.push('已存在、没有重复创建');
        if (r.already) bits.push('幂等，状态已是目标值');
        if (r.created === false) bits.push('未新建');
        L.push('- 第 ' + idx + ' 条 ✓ ' + (bits.join(' ') || 'ok'));
      } else {
        L.push('- 第 ' + idx + ' 条 ✗ ' + (r.msg || '失败'));
      }
      if (r.hint) L.push('  - 提示：' + r.hint);
      if (r.warn) L.push('  - 注意：' + r.warn);
      if (r.similar && r.similar.length) {
        L.push('  - 相似目标：' + r.similar.map(function (g) { return g.name + '（' + g.id + '）'; }).join('、'));
      }
    });
    if (data.note) L.push('', '> ' + data.note);
    return L.join('\n');
  }

  /* =========================================================
   * JSON-RPC 分发
   * ========================================================= */
  function readId(msg) {
    return Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : null;
  }

  /** 读 meta（开关表）；读不到就当空对象，不能让一次 DB 抖动把工具打成异常 */
  async function safeMeta() {
    try { return (await readAiMeta()) || {}; } catch (e) { return {}; }
  }
  /** { text } / { err } → MCP 的 tools/call 结果（业务失败一律 isError=true，HTTP 仍 200） */
  function toolReply(id, r) {
    if (!r || r.err) return jsonResp(200, toolResult(id, (r && r.err) || '未知错误', true));
    return jsonResp(200, toolResult(id, r.text, false));
  }

  async function callTool(event, headers, id, params) {
    const name = params && params.name ? String(params.name) : '';
    const args = (params && params.arguments && typeof params.arguments === 'object') ? params.arguments : {};
    if (!TOOL_MAP[name]) {
      return jsonResp(200, rpcErr(id, -32602, '未知工具：' + (name || '(空)') +
        '。可用：' + TOOLS.map(function (t) { return t.name; }).join(', ')));
    }

    const caller = await callerPerm(event, headers);
    if (!caller) {
      return jsonResp(401, rpcErr(id, -32001,
        '未授权。请在 MCP 配置的 authToken（或 Authorization: Bearer）里填写 token：' +
        '读全部数据集用 tl_readtoken/ai，事项台写用 todo_writetoken/ai，' +
        '学习库写用 learn_writetoken/ai。'));
    }

    try {
      /* ---- 读层 · 速查卡（MCP 一期）----
         不查 aiDisabled：这张卡只列数据集名和用途，不返回任何数据内容；
         被关掉的数据集会以「已关闭」出现在表里，正好让 AI 知道「存在但读不到」，
         而不是「不存在」——后者会诱导它去编一个数据集名。 */
      if (name === 'read_catalog') {
        return toolReply(id, await readCatalog(args, caller, headers));
      }
      /* ---- 读层 · 通用取数（MCP 一期）----
         同样不在这里查 aiDisabled：真实路由 /ai/* 自己会 403，
         translateFail 把它翻成「这个数据集被关了，别改参数重试」。
         多查一次等于多一次 DB 往返，而拦截效果完全一样。 */
      if (name === 'read_data') {
        return toolReply(id, await readData(args, caller, headers));
      }
      /* ---- 读层 · 事项台（2026-11-06 的原路径，保留不动）----
         ★ 为什么留着 read_data(dataset='todo') 能做的事还要单独留一条：
           ① 向后兼容 —— 白守那边已经配好的工具名不能变；
           ② 它比 HTTP 的 /ai/todo 多一个能力：?history=1 附带备注修改历史，
              而 AI_DATASETS 的 params 里没声明 history，走 read_data 会拿不到。
         所以这里是「一个实现两个门」，不是两份实现。 */
      if (name === 'read_todo') {
        const meta = await safeMeta();
        if (!aiEnabledOf(meta, 'todo')) {
          return jsonResp(200, toolResult(id,
            '事项台的 AI 读取已被关闭（tl_meta/meta 的 aiDisabled 里含 todo）。', true));
        }
        return toolReply(id, await readTool(args));
      }
      /* ---- 读层 · 学习库到期队列（2026-11-27 加）----
         与 read_todo 同款：先查 aiDisabled 这个总闸，让用户能「一键关掉 AI 看学习库」
         而不影响其他数据集。 */
      if (name === 'read_review_queue') {
        const mq = await safeMeta();
        if (!aiEnabledOf(mq, 'learn')) {
          return jsonResp(200, toolResult(id,
            '学习库的 AI 读取已被关闭（tl_meta/meta 的 aiDisabled 里含 learn）。', true));
        }
        return toolReply(id, await reviewQueueTool(args));
      }
      /* ---- 写层 · 学习库（2026-11-27 加）----
         ★ 为什么两种 token 都收（learn 与 write），这不是手滑：
           MCP 客户端的 authToken 只有**一个字段**，一个客户端只能提供一把钥匙。
           若这里严格只认 learn_writetoken，那么他把 MCP 配成 learn token 之后
           就再也改不了待办 —— 两个功能互斥，等于逼人二选一。
           所以语义定成**包含关系**：
             · learn_writetoken = 低权限钥匙，只够写学习库
             · todo_writetoken  = 高权限钥匙，能写待办，也能写学习库
           独立 token 的价值仍然在：哪天只想要「AI 记生词、但别动我的日程」，
           就配 learn_writetoken 那把。反过来做不到（learn 钥匙写不了待办）。 */
      if (name === 'write_review') {
        if (caller.perm !== 'learn' && caller.perm !== 'write') {
          return jsonResp(200, toolResult(id,
            '当前 token 不能写学习库。需要 learn_writetoken/ai 或 todo_writetoken/ai。' +
            '（读全部数据集仍然可用，不受影响。）', true));
        }
        const mw = await safeMeta();
        if (!aiWritableOf(mw, 'learn')) {
          return jsonResp(200, toolResult(id,
            '学习库的 AI 写入已被关闭（tl_meta/meta 的 aiWriteDisabled 里含 learn）。读取不受影响。', true));
        }
        return toolReply(id, await reviewWriteTool(args));
      }
      /* ---- 写层 · 思想集（2026-12-04 加）----
         ★ 必须放在下面那个「事项台兜底分支」之前：那里有一句
           `if (caller.perm !== 'write') return 拒绝`，会把 perm='th' 的调用挡死。
         ★ 权限语义沿用学习库那套「包含关系」：
             · th_writetoken    = 只够写思想集
             · todo_writetoken  = 高权限，也能写思想集
           这样他现有的 MCP 配的若是待办写 token，不用改配置就能用。 */
      if (name === 'write_thought') {
        if (caller.perm !== 'th' && caller.perm !== 'write') {
          return jsonResp(200, toolResult(id,
            '当前 token 不能写思想集。需要 th_writetoken/ai，或 todo_writetoken/ai 那把高权限钥匙。' +
            '读思想集（read_data dataset="thoughts"）不受影响。', true));
        }
        const mth = await safeMeta();
        if (!aiWritableOf(mth, 'thoughts')) {
          return jsonResp(200, toolResult(id,
            '思想集的 AI 写入已被关闭（tl_meta/meta 的 aiWriteDisabled 里含 thoughts）。读取不受影响。', true));
        }
        return toolReply(id, await thoughtWriteTool(args));
      }
      /* ---- 写层 · 事项台 ---- */
      if (caller.perm !== 'write') {
        return jsonResp(200, toolResult(id,
          '当前用的是只读 token，不能写。写操作需要 todo_writetoken/ai 的 token。' +
          '（读全部数据集仍然可用，不受影响。）', true));
      }
      const meta2 = await safeMeta();
      if (!aiWritableOf(meta2, 'todo')) {
        return jsonResp(200, toolResult(id,
          '事项台的 AI 写入已被关闭（tl_meta/meta 的 aiWriteDisabled 里含 todo）。读取不受影响。', true));
      }
      return toolReply(id, await writeTool(args));
    } catch (e) {
      return jsonResp(200, toolResult(id, '执行异常：' + String((e && e.message) || e), true));
    }
  }

  async function dispatch(event, headers, msg) {
    const id = readId(msg);
    const method = String(msg.method || '');

    if (!method) {
      /* 这是客户端回给我们的响应/通知，按规范应 202 且无 body */
      return noContent(202);
    }
    if (method.indexOf('notifications/') === 0) {
      return noContent(202);
    }
    if (method === 'ping') {
      return jsonResp(200, rpcOk(id, {}));
    }
    if (method === 'initialize') {
      const asked = msg.params && msg.params.protocolVersion ? String(msg.params.protocolVersion) : '';
      return jsonResp(200, rpcOk(id, {
        protocolVersion: PROTOCOLS.indexOf(asked) >= 0 ? asked : DEFAULT_PROTOCOL,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS
      }));
    }
    if (method === 'tools/list') {
      return jsonResp(200, rpcOk(id, { tools: TOOLS }));
    }
    if (method === 'tools/call') {
      return await callTool(event, headers, id, msg.params);
    }
    if (method === 'resources/list') {
      return jsonResp(200, rpcOk(id, { resources: [] }));
    }
    if (method === 'prompts/list') {
      return jsonResp(200, rpcOk(id, { prompts: [] }));
    }
    return jsonResp(200, rpcErr(id, -32601, '不支持的方法：' + method));
  }

  /* =========================================================
   * 入口
   * ========================================================= */
  async function handle(event, headers) {
    const h = headers || {};
    const method = String((event && event.httpMethod) || 'GET').toUpperCase();

    if (method === 'OPTIONS') return noContent(204);
    if (method === 'GET') {
      /* SSE 推送通道：云函数保持不住长连接，明确拒绝，让客户端降级到纯 POST */
      return jsonResp(405, rpcErr(null, -32000,
        '本服务不提供 SSE 推送通道（运行在云函数上，无法保持长连接），请只用 POST。'));
    }
    if (method === 'DELETE') return noContent(204);
    if (method !== 'POST') {
      return jsonResp(405, rpcErr(null, -32600, '只接受 POST（Streamable HTTP 无状态模式）。'));
    }

    if (!rlAllow(clientIp ? clientIp(event, h) : '')) {
      return jsonResp(429, rpcErr(null, -32000, '请求过于频繁（每 IP 每分钟 ' + RL_MAX + ' 次）。'));
    }

    let msg;
    try {
      msg = parseBody(event);
    } catch (e) {
      const m = String((e && e.message) || e);
      if (m === 'body-too-large') {
        return jsonResp(413, rpcErr(null, -32600, '请求体过大。'));
      }
      return jsonResp(400, rpcErr(null, -32700, 'JSON 解析失败：' + m));
    }
    if (Array.isArray(msg)) {
      return jsonResp(400, rpcErr(null, -32600, '不支持 JSON-RPC 批量（batch），请逐条发送。'));
    }
    if (!msg || typeof msg !== 'object') {
      return jsonResp(400, rpcErr(null, -32600, '请求体必须是一个 JSON 对象。'));
    }

    return await dispatch(event, h, msg);
  }

  return {
    handle: handle,
    /* 暴露给本地自检：不经过 HTTP 也能验协议层渲染。
       2026-11-18 加 renderCatalog / dsKeys：读层的排版与数据集枚举也要能被单向验证，
       否则「MCP 里多个数据集」这种改动只能靠上线后肉眼点，回归成本太高。 */
    _internal: {
      TOOLS: TOOLS,
      renderOverview: renderOverview,
      renderItems: renderItems,
      renderOne: renderOne,
      renderCatalog: renderCatalog,
      dsKeys: dsKeys,
      translateFail: translateFail,
      redact: redact
    }
  };
};
