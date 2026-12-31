/**
 * 用户博客 · 自研后端聚合云函数
 * =========================================================
 * 挂在 HTTP 访问服务路径 /api 上（Event 类型 + API 网关协议）。
 * 只服务"自研模块"，Twikoo 保持独立函数、互不干扰。
 *
 * 路由（子路径由网关剥离 /api 前缀后传入 event.path）：
 *   GET  /health                公开 · 存活探测 + 配置自检
 *   POST /auth/login            公开 · 校验主密码，签发 HMAC token
 *   GET  /auth/ping             带 token · 校验 token 是否仍有效
 *   POST /auth/passwd           带 token + 旧密码 · 改主密码（改完旧 token 全部失效）
 *   GET  /media/list?type=xxx   公开 · 取某类型文档（公开条目 + 私密密文列表）
 *   POST /media/ops             带 token · 增量写入（rev 乐观锁）
 *   GET  /map/list              公开 · 取地图文档（公开点位 + 私密密文 + 分类/配置）
 *   POST /map/ops               带 token · 增量写入（rev 乐观锁，支持 meta）
 *   GET  /stat/top?limit=50     公开 · 文章阅读量排行（读 Twikoo 的 counter 集合）
 *   GET  /res/list              公开 · 资源清单（未验证时不下发文件路径）
 *   POST /res/ops               带 token · 资源清单增量写入
 *   POST /res/sign              带 token · 签发临时下载链接（唯一的下发入口）
 *   POST /res/uploadurl         带 token · 签发云存储上传凭证
 *   POST /res/filemeta          带 token · 读云存储文件信息（大小等）
 *   POST /res/probe             带 token · 云存储链路自检（阶段 1 调试用）
 *   GET  /atlas/list            公开 · 历史地图实体（?id= / ?ids= / ?layer= / ?year= / ?origin= / ?fields=meta）
 *   GET  /atlas/bootstrap       公开 · 首屏一次取全（9 层名录 + 用户增量 + 当年疆域/事件）
 *   POST /atlas/ops             带 token · 实体批量写入（先整批校验再整批落库）
 *   GET  /atlas/health          公开 · 集合自检（?stats=1 附带按层计数）
 *
 *   [AI 只读接口 · 2026-10-16 加]  —— 给外部 AI 按需读取，只读、不给写
 *   GET  /ai                    带只读 token · 数据集目录（第 0 层：有什么、怎么读）
 *   GET  /ai/brief              带只读 token · 现成简报（默认直接返回 Markdown）
 *   GET  /ai/timelog            带只读 token · 时间日志（概览 / 聚合 / 明细）
 *   GET  /ai/people             带只读 token · 追星档案（目录 / 单人）
 *   GET  /ai/footprint          带只读 token · 足迹点位（概览 / 按类型筛）
 *   ⚠️ 完整地址是 https://<host>/api/ai…（网关剥掉 /api 前缀后才进本函数）
 *   ⚠️ token 存在 tl_readtoken/ai，换掉那个字符串即等于把旧地址全部作废
 *   ⚠️ 关掉某数据集：往 tl_meta/meta 的 aiDisabled 数组里加它的 key（服务端生效）
 *
 * ---------------------------------------------------------
 * 阅读量排行为什么不自己统计（2026-09-29）
 * ---------------------------------------------------------
 * 全站没有任何第三方统计（busuanzi/百度/GA 全关），唯一的阅读量来源
 * 是 Twikoo 的 counter 集合 —— 也就是文章页顶上「阅读量: N」那个数。
 * 它的结构是**一个 url 一条文档**，time 字段即该页面的累计访问次数，
 * 所以排行直接 orderBy('time','desc') 就行，不用聚合、不用新建埋点。
 * 计数时机受主题 comments.lazyload 影响：本站是 false（Twikoo 页面一打开
 * 就 init 并 +1），所以这个数等于文章页 PV，是准的。
 *
 * ---------------------------------------------------------
 * 无 token 不下发 priv（2026-09-29）
 * ---------------------------------------------------------
 * 访客态（未登录）永远用不到 priv 字段，下发它只有坏处：
 * 白白多传几十上百 KB，更要命的是**密文一旦可下载就能离线字典爆破**。
 * 所以 /media/list 与 /map/list 在无有效 token 时一律返回 priv: []。
 * 副作用：未登录时导出的快照不含私密块（要完整备份请先登录）。
 *
 * ---------------------------------------------------------
 * 主密码存在哪
 * ---------------------------------------------------------
 * 优先读数据库 auth_guard 文档 _id='main' 的 passHash 字段；
 * 没有该文档时回退读环境变量 MAIN_PASS_HASH（仅用于第一次上线引导）。
 * 这样「改密码」不必动云函数的配置，一条 HTTP 请求就能完成。
 * token 的签名密钥里混入了当前密码哈希 → 改密码即等于让所有旧 token 失效。
 *
 * ---------------------------------------------------------
 * 为什么是「增量 ops」而不是「整份覆盖写」
 * ---------------------------------------------------------
 * 实测：CloudBase HTTP 访问服务的**请求体上限约 100 KB**
 * （96 KB 通过、100 KB 返回 413 EXCEED_MAX_PAYLOAD_SIZE），
 * 而**响应体 6 MB 都正常**。movie 类型紧凑 JSON 就有 1479 KB，
 * 整份上传的路线直接堵死。所以写侧改为 op 级增量：
 *   {k:'pub',    item}        新增/覆盖一条公开条目（按 item.id）
 *   {k:'pubdel', id}          移除一条公开条目
 *   {k:'priv',   id, blob}    新增/覆盖一条**已加密**私密条目
 *   {k:'privdel',id}          移除一条私密条目
 *   {k:'meta',   meta}        更新配置类字段（仅地图：{categories?, config?}）
 * 前端把一批 op 压到 ~64 KB 一发，多批串行推进。
 *
 * 删除是**逻辑删除**（前端在 item 上打 deleted:true），所以云端 op 只做"覆盖"不做"移除"；
 * pubdel/privdel 保留给"彻底不要了"的场景（地图的导出/重置会用到）。
 *
 * ---------------------------------------------------------
 * 数据模型：一条类型一个文档
 * ---------------------------------------------------------
 *   { _id:'movie', rev, items:[公开条目明文…], priv:[{id, blob}…],
 *     kdf:{name,hash,iterations,salt}|null, count, updatedAt }
 *
 * 私密条目**逐条独立加密**（各自 iv），密钥由主密码在浏览器里 PBKDF2 派生。
 * 云函数只搬运密文，自己也不知道口令、解不开内容。
 *
 * ---------------------------------------------------------
 * 安全约束（阶段 0 实测得出，别改）
 * ---------------------------------------------------------
 *  1. token 必须走 Authorization 请求头。HTTP 访问服务的 CORS 会
 *     自动回显任意 Origin（连 evil.example.com 都放通），若身份放
 *     Cookie 会自动携带 → 等于给 CSRF 开门。
 *  2. 主密码只以 PBKDF2 哈希存在环境变量里，函数自身不知道原文。
 * =========================================================
 */
'use strict';

const crypto = require('crypto');
const zlib = require('zlib');
const cloud = require('@cloudbase/node-sdk');

const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV });
const db = app.database();

/* =========================================================
 * 配置（密钥类一律来自环境变量，绝不写进代码 / 仓库）
 * ========================================================= */
const MAIN_PASS_HASH = String(process.env.MAIN_PASS_HASH || '');
const TOKEN_SECRET = String(process.env.TOKEN_SECRET || '');

const PASS_SALT = 'misaka-auth-v1';   // 非密钥，仅用于拉开字典表
const PASS_ITER = 120000;
const PASS_KEYLEN = 32;

const TOKEN_TTL_MS = 180 * 24 * 3600 * 1000; // 登录态半年（按用户要求"保持现状"）
const LOCK_MAX_FAILS = 5;                    // 同一 IP 连错 5 次
const LOCK_MS = 10 * 60 * 1000;              // 锁 10 分钟
const GLOBAL_LOCK_MAX_FAILS = 30;            // 全站累计（防换 IP 绕锁）
const GLOBAL_LOCK_MS = 30 * 60 * 1000;

const MEDIA_COLL = 'media';           // 一个集合装所有"数据集"，每个数据集一个文档（_id = 数据集 key）
const GUARD_COLL = 'auth_guard';
const PASS_DOC_ID = 'main';          // 主密码哈希落在 auth_guard/main
const MEDIA_TYPES = ['anime', 'movie', 'book', 'game'];
const MAP_KEY = 'map';               // 地图是第 5 个数据集：文档结构多出 categories / config 两个字段
const RES_KEY = 'res';               // 资源下载是第 6 个数据集：条目可携带云存储文件（定义在下方 RES_* 块）
const PEOPLE_KEY = 'people';         // 追星档案是第 7 个数据集：条目带写真（云存储图片）+ 三维私密
const PHOTOS_KEY = 'photos';         // 照片墙是第 8 个数据集：云存储图片，**全公开、无私密维度**
const DATA_KEYS = MEDIA_TYPES.concat([MAP_KEY, RES_KEY, PEOPLE_KEY, PHOTOS_KEY]);
const MIN_PASS_LEN = 8;

const MAX_BODY_BYTES = 200 * 1024;   // 网关实测上限约 100 KB；留一倍余量做友好报错
const MAX_OPS = 500;
const MAX_BLOB_BYTES = 2 * 1024 * 1024; // 单条私密密文上限（文档总大小上限 16 MB）

/* ---- 访客热度计数（/people/hit）----
   本后端第一条「免 token、访客可直接调用、且会写库」的路径，安全边界全靠自己兜：
   白名单 kind / id 长度 / 每 IP 每分钟 60 次闸 / 同 IP+kind+目标 60s 窗口去重 /
   只对确实存在的人物 id 写计数，且只走原子自增、绝不推进 rev、不动 items。
   去重表与 IP 闸**持久化在 people 文档**（hitAt / hitIp），不再用模块级 Map ——
   CloudBase 会并发起多实例并回收实例，进程内 Map 跨实例看不见彼此（实测 6 对相同
   请求漏了 3 对去重）。 */
const HIT_WINDOW_MS = 60 * 1000;   // 同 IP + 同 kind + 同目标 的计数窗口
const HIT_IP_MAX = 60;             // 每个 IP **每分钟有效计数**上限（只管真正写库的计数）
const HIT_REQ_MAX = 300;           // 每个 IP **每分钟请求总量**上限（覆盖去重命中 / 不存在的 id）
                                   // ⚠️ 为什么要有第二个更宽松的闸：早返回路径以前完全不写库，
                                   //    于是那个自增丢了、桶永远停在原值 ——
                                   //    实测 100 次不存在的 id 全部 200、一次 429 都没有，等于给了个
                                   //    免费的读放大接口（每条请求仍会读一次 110KB 的人物文档）。
                                   // ⚠️ 也不能让这个闸复用 60/分 那个配额：那会让"连点赞"把配额吃光，
                                   //    把接下来**真实访问**的计数挤掉 → 排位数据失真。

/* ---- 阅读排行（/stat/top）---- */
const STAT_COLL = 'counter';          // Twikoo 的阅读量集合，不属于自研侧，只读不写
const STAT_TOP_MAX = 200;             // 单次最多返回的条数（同时是后端扫描窗口）
const STAT_CACHE_MS = 5 * 60 * 1000;  // 实例级内存缓存，避免每次首页访问都去查库
const POST_PATH_PREFIX = '/p/';       // 文章永久链接前缀（_config.yml: permalink: p/:abbrlink.html）
const SITE_TITLE_SUFFIX = ' | YOUR-NAME'; // counter 里的 title 带站点后缀，展示前裁掉
let statCache = { at: 0, items: [] }; // 模块级：同一实例内跨请求复用

/* ---- 导航点击统计（/menu/hit + /menu/top）----
   一条点击一个文档，存 menu_clicks 集合：{ path, name, ts, ip }。
   免 token 匿名可写（跟 /people/hit 同款安全边界）：
   白名单 path（只记 / 开头的站内路径）/ name 长度 / 同 IP + path 60s 去重 /
   每 IP 每分钟 60 次有效计数闸。
   查询侧 get /menu/top 匿名只读，模块级缓存 1 分钟，返回累计排行 + 最近点击。
   ⚠️ 去重状态持久化在 menu_clicks 的 _meta 文档里（不用模块级 Map，跨实例看不见）。 */
const MENU_COLL = 'menu_clicks';
const META_DOC_ID = '_meta';
const MENU_DEDUP_MS = 60 * 1000;
const MENU_IP_MAX = 60;
const MENU_TOP_LIMIT = 20;       // 排行最多返回多少条
const MENU_RECENT_LIMIT = 10;    // 最近点击最多返回多少条
const MENU_CACHE_MS = 60 * 1000;
let menuCache = { at: 0, top: [], recent: [] }; // 模块级缓存

/* =========================================================
 * 资源下载（/res）—— 第 6 个数据集
 * ---------------------------------------------------------
 * 与媒体库 / 地图最大的不同：条目可能**自带文件**（存云存储）。
 * 「能不能下载」由服务端按 token 决定 —— 云存储桶是私有的，
 * 未签名的对象 URL 一律 403（实测），所以未验证者即使拿到路径也下不了；
 * 更进一步，未验证时**连路径都不下发**（见 maskResItems）。
 *
 * op 协议、rev 乐观锁、token 校验完全复用媒体库那一套，没有新造。
 * ========================================================= */
const RES_PREFIX = 'res/';                  // 所有自存文件必须在此前缀之下（防越权签别的对象）
const RES_URL_TTL = 600;                    // 临时下载链接有效期（秒）
const RES_MAX_UPLOAD = 100 * 1024 * 1024;   // 页面上传上限 100 MB（更大请用客户端传，官方不推荐浏览器直传大文件）
const RES_PATH_RE = /^[A-Za-z0-9._\-\/\u4e00-\u9fa5]{1,200}$/;
const RES_SLUG_RE = /^[A-Za-z0-9._\-]{1,64}$/;
/* 云存储桶名（含 APPID 后缀）。fileID 的真实拼法由 /res/probe 实测确认 */
const RES_BUCKET = 'YOUR-ENV-ID';
/**
 * ⚠️ 必须**惰性求值**，不能在模块作用域算好。
 * `process.env.TCB_ENV` 由运行时在模块加载**之后**才注入 ——
 * 写成模块级常量会固化成 `cloud://.<bucket>`（env 段为空），
 * 签链接全体报 STORAGE_FILE_NONEXIST。已由 /res/probe 实测踩到：
 *   自拼 cloud://.<bucket>/res/...  vs  真实 cloud://<env>.<bucket>/res/...
 */
function resEnv() { return String(process.env.TCB_ENV || ''); }
function resCosRoot() { return 'cloud://' + resEnv() + '.' + RES_BUCKET; }

/* =========================================================
 * 基础工具
 * ========================================================= */
function resp(code, body) {
  return {
    statusCode: code,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    },
    isBase64Encoded: false,
    body: JSON.stringify(body)
  };
}
function ok(data) { return resp(200, Object.assign({ ok: true }, data || {})); }
function fail(code, msg, extra) { return resp(code, Object.assign({ ok: false, msg: msg }, extra || {})); }

function lowerHeaders(h) {
  const out = {};
  if (h && typeof h === 'object') {
    Object.keys(h).forEach(function (k) { out[String(k).toLowerCase()] = h[k]; });
  }
  return out;
}
function parseBody(event) {
  let raw = event.body;
  if (raw == null || raw === '') return {};
  if (event.isBase64Encoded) raw = Buffer.from(String(raw), 'base64').toString('utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) throw new Error('body-too-large');
  try { return JSON.parse(raw); } catch (e) { throw new Error('bad-json'); }
}
function safeEqual(a, b) {
  const ba = Buffer.from(String(a == null ? '' : a), 'utf8');
  const bb = Buffer.from(String(b == null ? '' : b), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
function derivePassHash(pwd) {
  return crypto.pbkdf2Sync(String(pwd), PASS_SALT, PASS_ITER, PASS_KEYLEN, 'sha256').toString('hex');
}

/* =========================================================
 * token：HMAC 签名 + 过期时间，服务端无状态
 * ========================================================= */
function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function unb64url(s) {
  let t = String(s).replace(/-/g, '+').replace(/_/g, '/');
  while (t.length % 4) t += '=';
  return Buffer.from(t, 'base64');
}
function signToken(hash) {
  const payload = { iat: Date.now(), exp: Date.now() + TOKEN_TTL_MS };
  const body = b64url(JSON.stringify(payload));
  // 把当前密码哈希混进签名密钥：改密码 → 所有旧 token 自动失效（无状态吊销）
  const key = TOKEN_SECRET + '|' + hash;
  const sig = b64url(crypto.createHmac('sha256', key).update(body).digest());
  return { token: body + '.' + sig, exp: payload.exp };
}
function verifyToken(token, hash) {
  if (!token || !TOKEN_SECRET || !hash) return null;
  const parts = String(token).split('.');
  if (parts.length !== 2) return null;
  const key = TOKEN_SECRET + '|' + hash;
  const expect = b64url(crypto.createHmac('sha256', key).update(parts[0]).digest());
  if (!safeEqual(expect, parts[1])) return null;
  let payload = null;
  try { payload = JSON.parse(unb64url(parts[0]).toString('utf8')); } catch (e) { return null; }
  if (!payload || typeof payload.exp !== 'number' || payload.exp < Date.now()) return null;
  return payload;
}
function bearer(headers) {
  const h = headers.authorization || headers.Authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h).trim());
  return m ? m[1].trim() : '';
}

/* =========================================================
 * 主密码哈希：数据库优先，环境变量兜底
 * ========================================================= */
async function getPassHash() {
  try {
    const doc = await readDoc(GUARD_COLL, PASS_DOC_ID);
    if (doc && typeof doc.passHash === 'string' && doc.passHash) return doc.passHash;
  } catch (e) { /* 落到环境变量 */ }
  return MAIN_PASS_HASH;
}
/** 校验登录态：返回 { payload, hash } 或 null */
async function authOf(headers) {
  /* ⚠️ 先看有没有 token 再读库。
     `getPassHash()` 是一次 DB 往返，在本环境实测约 **400ms**（旁证：/health 什么都不做、
     只读一条小文档就要 380~410ms）。而**匿名请求也能走到这里** —— 没这一行的话，
     每一个访客请求都要白付一次读库。2026-10-02 实测：匿名 /people/list P50 322ms，
     其中一大半就是这次无用的往返。
     行为完全等价：verifyToken(null, hash) 本来就返回 null，所以提前 return 不改变任何鉴权结果。
     附带好处：匿名请求不再因为「读密码哈希失败」而 500。 */
  const token = bearer(headers);
  if (!token) return null;
  const hash = await getPassHash();
  const payload = verifyToken(token, hash);
  return payload ? { payload: payload, hash: hash } : null;
}

/* =========================================================
 * 失败锁定（同一 IP 一份，另加全站兜底）
 * ========================================================= */
function clientIp(event, headers) {
  const xff = headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  const rc = event.requestContext || {};
  return rc.sourceIp || rc.source_ip || '';
}
function guardId(kind, seed) {
  return crypto.createHash('sha256').update(kind + '|' + (seed || 'unknown')).digest('hex').slice(0, 32);
}
async function getGuardDoc(id) {
  try {
    const r = await db.collection(GUARD_COLL).doc(id).get();
    const list = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
    return list[0] || null;
  } catch (e) { return null; }
}
async function putGuardDoc(id, doc) {
  try {
    const r = await db.collection(GUARD_COLL).doc(id).update(doc);
    if (!r || !r.updated) throw new Error('no-doc');
  } catch (e) {
    try { await db.collection(GUARD_COLL).add(Object.assign({ _id: id }, doc)); }
    catch (e2) { /* 锁定机制失效不应阻断正常登录 */ }
  }
}
function lockRemain(doc) {
  if (!doc || !doc.lockedUntil) return 0;
  const left = Number(doc.lockedUntil) - Date.now();
  return left > 0 ? left : 0;
}

/* =========================================================
 * 数据库读写（一条类型一个文档）
 * ========================================================= */
async function readDoc(coll, id) {
  const r = await db.collection(coll).doc(id).get();
  const list = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
  return list[0] || null;
}
/* =========================================================
 * 条件写（CAS）：只有「云端当前 rev 正好等于我读到的那个」才允许写。
 *
 * 为什么需要它：原来的 upsertDoc 是**无条件** update，而 routeOps 是
 * 「读 rev → 比较 → 整份覆盖写」——多实例并发时多个请求会读到同一个 rev、
 * 一起通过校验、各自覆盖，**后写的赢，前面的静默消失**。
 * 实测（2026-10-02，20 路并发各写一条不同的临时条目）：3 轮里分别丢了 7 / 19 / 19 条，
 * 而**所有请求都返回了 200 成功**。
 *
 * ⚠️ 为什么不能直接改 upsertDoc：它还被 `routePasswd`（改主密码）用来写
 * `auth_guard/main` 的锁定文档，那份数据**没有 rev 字段**，加 rev 条件会当场把登录锁定搞坏。
 *
 * 🔴 为什么要有「降级分支」：这条改动影响的是**全部四个数据集**的写路径
 * （/media/ops、/map/ops、/res/ops、/people/ops）。如果 `where().update()` 在这个 SDK 上
 * 不生效（不支持 / 返回结构不同），那每一次写都会匹配 0 条 → 被判成"冲突" → **全站不能写**。
 * 所以匹配 0 条时**再读一次**：
 *   · 文档不存在        → add（首次创建）
 *   · 存在 且 rev 没变  → 说明 CAS 机制没生效（不是真冲突）→ **退回无条件写，保证站点可用**，
 *                        并在响应里带 `casUnsupported` 让调用方/测试能发现
 *   · 存在 且 rev 变了  → 真的有人抢先写了 → 409
 * ========================================================= */
async function upsertDocCAS(coll, id, data, expectRev) {
  let r = null;
  try {
    r = await db.collection(coll).where({ _id: id, rev: expectRev }).update(data);
  } catch (e) {
    /* 🔴 整条 CAS 调用直接抛异常（最可能是「SDK 不支持 where().update()」或形状不对）。
       绝不能因此让全站写不了 —— 退回无条件写，并带上标记让测试立刻发现。
       （如果连 upsertDoc 也失败，那是真的 DB 故障，会被 routeOps 外层的 try 兜成 500，符合预期。） */
    await upsertDoc(coll, id, data);
    return { result: 'updated', casUnsupported: true, casError: String((e && e.message) || e) };
  }
  if (r && Number(r.updated) > 0) return { result: 'updated' };

  const cur = await readDoc(coll, id);
  if (!cur) {
    await db.collection(coll).add(Object.assign({ _id: id }, data));
    return { result: 'created' };
  }
  const curRev = Number(cur.rev) || 0;
  if (curRev === expectRev) {
    // CAS 没起作用（不是并发冲突）→ 退回无条件写，并标记出来
    await upsertDoc(coll, id, data);
    return { result: 'updated', casUnsupported: true };
  }
  return { result: 'conflict', serverRev: curRev };
}

async function upsertDoc(coll, id, data) {
  try {
    const r = await db.collection(coll).doc(id).update(data);
    if (!r || !r.updated) throw new Error('no-doc');
    return 'updated';
  } catch (e) {
    await db.collection(coll).add(Object.assign({ _id: id }, data));
    return 'created';
  }
}

/* =========================================================
 * 路由
 * ========================================================= */
async function routeHealth() {
  const hash = await getPassHash();
  return ok({
    service: 'misaka-api',
    /* 42：语音记录只读改为共用站点 token（目录页不再给 401 的地址）。
       改版本号是为了让「线上是否是新代码」可判定 —— 41 及以前是独立 token 版本。 */
    /* 52：资源下载页 AI 补全（/res/aiprefill）—— 与媒体库同款 hy4-flash，
       六个客观字段（分类/费用/平台/官网/图标/说明），后端枚举归一化防野值。 */
    /* 53：hy4-flash 关闭默认深度思考（thinking:{type:'disabled'}）——
       思考 token 计入 completion 但不在 textStream 里，实测冷门条目 3037→72 token、27.6s→3.5s。 */
    /* 54：导航点击统计 —— /menu/hit（匿名写、IP+path 60s 去重）+ /menu/top（匿名读、1 分钟缓存），
       数据存 menu_clicks 集合，数据看板第 5 页签展示。 */
    /* 55：修复 menu 点击写入结构 —— 服务端 SDK 的 add() 直接传文档对象，不包 data；
       54 版多套一层 data 导致 /menu/top 读不到（已清理脏数据）。 */
    /* 56：云中转（/relay/*，9 条）—— 文字暂存 + 文件 P2P 中继。
       文件本体不经本函数，只转 WebRTC 信令，所以再大的文件也不吃云函数资源。
       鉴权复用 authOf（博客登录态），不另建密码；集合 relay_text / relay_offer / relay_filelog。 */
    /* 57：云中转 SDP 取值加固 —— 56 用 String(body.sdp)，客户端若传
       RTCSessionDescription 对象会静默变成 "[object Object]" 入库，
       直到对端 setRemoteDescription 才报错。57 起对象形态也收（取 .sdp）。
       升号是为了让 56→57 可判定：56 的包已经发出去过。 */
    /* 58：云中转补两件事 ——
       ① 云端应急中转（/relay/cloud/prepare + /relay/claim）：P2P 打不通时的退路。
          文件由浏览器直传对象存储，云函数只发凭证、签下载链接，不碰字节。
          额度：单文件 30MB / 一次 10 个 / 单次 100MB / 每日 300MB；2 小时过期连文件一起删。
       ② 在线设备列表：poll 带 hb=1 时写心跳，90 秒内算在线（不每次轮询都写库）。
       同时修一个真 bug：sweepOffers 的 5 分钟清理会连 cloud 记录一起删，
       而文件还在存储里 —— 用户会看到「记录不存在」且留下孤儿文件。 */
    /* 59：云中转修「待接收卡片闪几秒就消失」——
       58 的 poll 只发增量（createdAt > offerSince），而前端是整体替换 S.offers，
       第二轮 poll 增量为空就把还在的卡片全清了。
       59 起 poll 额外返回 live[]（此刻所有活着的 id + 取走次数 + 过期时间，约 60B/条），
       完整对象（含 SDP）仍然只发新增的，前端按 id 合并。
       附带：claimer 非空的 offer 不再返回，跨设备取走后旧卡片会真的消失。 */
    /* 60：资源 AI 补全不再返回 icon —— 模型给不出「图标直达 URL」，只会编一个
       看起来像的地址；错图标比没图标更糟（前端 onerror 只救得了加载失败，
       救不了「能加载但不是这个软件」）。改回 5 个字段，icon 恒空走人工。 */
    /* 61：照片墙分类拆分 —— 创作(art) 拆为 draw 绘画 / game 游戏截图 / ai AI制图；
       PHOTOS_CATS 补新枚举并保留 art（老照片 path 仍在 photos/art/ 下，删除校验要认）。
       不动存储路径、不搬文件。 */
    /* 65：轨迹图层 —— /map/tracks（GET 读整包密文 / POST 分片上传），
       都只认登录 token；密文存 media 集合的 map_tracks + map_tracks_p* 文档，
       浏览器用主密码密钥解密。匿名访问一律 401，不泄露条数。 */
    version: 65,
    time: new Date().toISOString(),
    configured: { password: !!hash, tokenSecret: !!TOKEN_SECRET, passwordFromDb: hash !== MAIN_PASS_HASH },
    /* ⚠️ 路由清单**由 ROUTE_TABLE 派生**，不在这里手写。
       教训：这里原来是一份手写数组，加一批路由时忘了同步，于是健康检查报 25 条路由、
       而实际有 30 条 —— 自检信息开始说谎。
       现在 dispatch 和 health 读同一张表，结构上不可能再漂移。
       （ROUTE_TABLE 是 const，定义在 routeMain 上方；routeHealth 只在请求期被调用，
         那时模块早已求值完毕，所以不存在 TDZ 问题。） */
    routes: ROUTE_TABLE.map(function (r) { return r[0]; }),
    routeCount: ROUTE_TABLE.length,
    storage: { bucket: RES_BUCKET, prefix: RES_PREFIX, urlTtl: RES_URL_TTL, maxUpload: RES_MAX_UPLOAD }
  });
}

async function routeLogin(event, headers) {
  const currentHash = await getPassHash();
  if (!currentHash || !TOKEN_SECRET) {
    return fail(503, '服务端未配置主密码，请先运行 _tools/set-main-pass.js 初始化');
  }
  const body = parseBody(event);
  const pwd = body && body.password != null ? String(body.password) : '';
  if (!pwd) return fail(400, '缺少 password');
  if (pwd.length > 512) return fail(400, 'password 过长');

  const ip = clientIp(event, headers);
  const gid = guardId('ip', ip);
  const ggid = guardId('global', 'all');

  const both = await Promise.all([getGuardDoc(gid), getGuardDoc(ggid)]);
  const left = Math.max(lockRemain(both[0]), lockRemain(both[1]));
  if (left > 0) return fail(429, '尝试次数过多，请稍后再试', { retryAfterMs: left });

  if (safeEqual(derivePassHash(pwd), currentHash)) {
    await Promise.all([
      putGuardDoc(gid, { fails: 0, lockedUntil: 0, updatedAt: Date.now() }),
      putGuardDoc(ggid, { fails: 0, lockedUntil: 0, updatedAt: Date.now() })
    ]);
    const t = signToken(currentHash);
    return ok({ token: t.token, exp: t.exp });
  }

  const fIp = (Number(both[0] && both[0].fails) || 0) + 1;
  const fAll = (Number(both[1] && both[1].fails) || 0) + 1;
  await Promise.all([
    putGuardDoc(gid, {
      fails: fIp,
      lockedUntil: fIp >= LOCK_MAX_FAILS ? Date.now() + LOCK_MS : 0,
      updatedAt: Date.now()
    }),
    putGuardDoc(ggid, {
      fails: fAll,
      lockedUntil: fAll >= GLOBAL_LOCK_MAX_FAILS ? Date.now() + GLOBAL_LOCK_MS : 0,
      updatedAt: Date.now()
    })
  ]);

  const remain = LOCK_MAX_FAILS - fIp;
  return fail(401, remain > 0 ? '口令不正确' : '口令错误次数过多，已锁定 10 分钟', {
    remainTries: remain > 0 ? remain : 0
  });
}

async function routePing(headers) {
  const a = await authOf(headers);
  return ok({ valid: !!a, exp: a ? a.payload.exp : null });
}

/**
 * 改主密码。要求同时带「有效 token」和「旧密码」——
 * 只偷到 localStorage 里的 token 改不了密码。
 * 改完密码哈希变了 → 所有旧 token 立即失效。
 */
async function routePasswd(event, headers) {
  const currentHash = await getPassHash();
  if (!currentHash || !TOKEN_SECRET) return fail(503, '服务端未配置主密码');
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }
  const oldPwd = String(body.oldPassword || '');
  const newPwd = String(body.newPassword || '');
  if (!safeEqual(derivePassHash(oldPwd), currentHash)) return fail(401, '旧密码不正确');
  if (newPwd.length < MIN_PASS_LEN) return fail(400, '新密码至少 ' + MIN_PASS_LEN + ' 位');
  if (newPwd.length > 512) return fail(400, '新密码过长');
  if (newPwd === oldPwd) return fail(400, '新密码与旧密码相同');

  const newHash = derivePassHash(newPwd);
  await upsertDoc(GUARD_COLL, PASS_DOC_ID, { passHash: newHash, updatedAt: Date.now() });
  return ok({ changed: true, tokenRevoked: true });
}

/**
 * 取一个数据集文档。
 * @param fixedKey 非空则固定用该 key（/map/list）；为空则从 query 的 type 取（/media/list）
 * 无有效 token 时**不下发 priv**：访客态永远用不到密文（导出/提交按钮都不给访客），
 * 白白多传几十上百 KB，且密文可被离线字典爆破 —— 不下发等于直接堵死这条路。
 */
async function routeList(event, headers, fixedKey) {
  const q = event.queryStringParameters || {};
  const key = fixedKey || String(q.type || '').trim();
  /* 🔴 people 有自己的读路由（三维脱敏 + 公开写真签名）。这里**直接转发**过去。
     2026-10-02 实测的漏洞：`/media/list?type=people` 能过 DATA_KEYS 校验，
     而下面的脱敏只对 `key === RES_KEY` 做 → **noteCipher 原样下发**。
     实测同一时刻匿名请求：正规入口 0 条密文 ✅，这条旁路 **2 条**（志田未来 / 长泽雅美）🔴。
     为什么是转发而不是在这里再写一遍脱敏：people 的脱敏不只要删字段，还要**给公开写真签名**，
     复制一份必然和 routePeopleList 漂移（这个错本项目已经犯过一次：加 res 时记得了、加 people 时忘了）。
     ⚠️ 必须放在 `authOf` / `readDoc` **之前**，否则会白做一次鉴权 + 一次读库（各约 400ms）。
     ⚠️ 只在 `!fixedKey` 时转发 —— /map/list、/res/list 走的是 fixedKey，不受影响。 */
  if (!fixedKey && key === PEOPLE_KEY) return await routePeopleList(event, headers);
  /* photos 同理：它有自己的读路由（要批量签 24h 临时链接），
     而且**全公开、不需要脱敏** —— 但一样必须转发，否则 `/media/list?type=photos`
     会走通用分支、下发一堆**没有 url 字段**的条目（前端拿到 path 也加载不出来）。
     与 people 一样放在 authOf / readDoc 之前，省掉白做的鉴权与读库。 */
  if (!fixedKey && key === PHOTOS_KEY) return await routePhotosList(event, headers);
  if (DATA_KEYS.indexOf(key) === -1) return fail(400, '未知数据集：' + (key || '(空)'));

  const authed = !!(await authOf(headers));

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, key); } catch (e) { doc = null; }

  if (!doc) {
    return ok({
      type: key, items: [], priv: [], privCount: 0, kdf: null, rev: 0,
      updatedAt: null, exists: false, privateLocked: false
    });
  }

  const priv = Array.isArray(doc.priv) ? doc.priv : [];
  let items = Array.isArray(doc.items) ? doc.items : [];
  // 资源下载：把 stats 里的下载次数并进条目；未验证时剥掉云存储路径。
  // 放在这里而不是各路由里，是为了让 /media/list?type=res 这条"旁路"也被同样脱敏。
  if (key === RES_KEY) {
    items = maskResItems(withResStats(items, doc.stats), authed);
  }
  const out = {
    type: key,
    items: items,
    // 密文只在有 token 时下发；**条数**则始终返回 —— 这个数字确认为可公开
    // （界面要显示"私密 N 个"，不给的话未解锁用户什么都看不到）。
    priv: authed ? priv : [],
    privCount: priv.length,
    kdf: doc.kdf || null,
    rev: Number(doc.rev) || 0,
    updatedAt: doc.updatedAt || null,
    exists: true,
    privateLocked: !authed && priv.length > 0
  };
  // 地图文档多带两个"配置类"字段（媒体库文档没有，就不返回）
  if (Array.isArray(doc.categories)) out.categories = doc.categories;
  if (doc.config && typeof doc.config === 'object') out.config = doc.config;
  return ok(out);
}

/* =========================================================
 * 轨迹图层（/map/tracks，2026-12-29 加）
 * ---------------------------------------------------------
 * 形态：一份**主密码 AES-256-GCM 加密的「轨迹包」**（明文是 JSON 字符串：
 *   {v,crs,count,km,tracks:[{t,d,s,e,p}]}；p 为 GCJ-02 的 encoded polyline）。
 * 存储（media 集合）：
 *   _id='map_tracks'         清单 { parts, bytes, count, km, gen, kdf, updatedAt }
 *   _id='map_tracks_p0'..    分片 { data } —— 每片 ≤ 64KB，绕开网关 ~100KB 的请求体上限
 * 规则：
 *   · GET  必须**有效登录 token** 才下发整包密文；匿名 401，连条数/是否存在都不告诉访客。
 *   · POST 同样只认登录态；分片按 index 幂等覆盖写，最后一片带 final:true 时才写清单
 *     （顺序反了会出现「清单已指新包、分片还是旧包」的坏窗口）。
 *   · 不走 /map/ops、不加 rev 乐观锁：轨迹包只由发布脚本整包覆盖，没有多处编辑场景。
 *   · 密文在浏览器用 sessionStorage 里的主密码密钥解开，云端与 token 都看不到明文。
 * ========================================================= */
const MAP_TRACKS_KEY = 'map_tracks';
const MAP_TRACKS_PART_PREFIX = 'map_tracks_p';
const MAP_TRACKS_MAX_PARTS = 32;

async function routeMapTracksGet(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '需要登录后才能查看轨迹');
  let manifest = null;
  try { manifest = await readDoc(MEDIA_COLL, MAP_TRACKS_KEY); } catch (e) { manifest = null; }
  if (!manifest || !manifest.parts) return ok({ exists: false, count: 0 });
  const total = Number(manifest.parts) || 0;
  if (total < 1 || total > MAP_TRACKS_MAX_PARTS) return fail(500, '轨迹清单损坏');
  const jobs = [];
  for (let i = 0; i < total; i++) {
    jobs.push(readDoc(MEDIA_COLL, MAP_TRACKS_PART_PREFIX + i).catch(function () { return null; }));
  }
  const docs = await Promise.all(jobs);
  let blob = '';
  for (let i = 0; i < total; i++) {
    const d = docs[i];
    if (!d || typeof d.data !== 'string') return fail(500, '轨迹分片缺失：' + i);
    blob += d.data;
  }
  return ok({
    exists: true,
    blob: blob,
    parts: total,
    count: Number(manifest.count) || 0,
    km: Number(manifest.km) || 0,
    kdf: manifest.kdf || null,
    updatedAt: manifest.updatedAt || null
  });
}

async function routeMapTracksPut(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');
  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }
  const total = Number(body.total);
  const index = Number(body.index);
  const chunk = body.chunk;
  if (!isFinite(total) || Math.floor(total) !== total || total < 1 || total > MAP_TRACKS_MAX_PARTS) {
    return fail(400, 'total 不合法（1~' + MAP_TRACKS_MAX_PARTS + ' 的整数）');
  }
  if (!isFinite(index) || Math.floor(index) !== index || index < 0 || index >= total) {
    return fail(400, 'index 不合法（0~' + (total - 1) + '）');
  }
  if (typeof chunk !== 'string' || !chunk || chunk.length > 80000) {
    return fail(400, 'chunk 不合法（非空字符串且 ≤ 80000 字符）');
  }
  const now = new Date().toISOString();
  await upsertDoc(MEDIA_COLL, MAP_TRACKS_PART_PREFIX + index, { data: chunk, updatedAt: now });
  if (body.final === true) {
    if (!body.kdf || typeof body.kdf !== 'object') return fail(400, '缺少 kdf');
    await upsertDoc(MEDIA_COLL, MAP_TRACKS_KEY, {
      parts: total,
      bytes: Number(body.bytes) || 0,
      count: Number(body.count) || 0,
      km: Number(body.km) || 0,
      gen: String(body.gen || '').slice(0, 64),
      kdf: body.kdf,
      updatedAt: now
    });
  }
  return ok({ index: index, total: total, final: body.final === true });
}

/** 校验并应用一批 op；返回新增/更新计数 */
function applyOps(doc, ops, kdfIn) {
  const items = Array.isArray(doc.items) ? doc.items : [];
  const priv = Array.isArray(doc.priv) ? doc.priv : [];
  /* ⚠️ 必须用 Object.create(null)，不能用 {}。
     普通对象有原型链：`itemIdx['__proto__']` 会读到 Object.prototype（**不是 undefined**），
     于是 `itemIdx[it.id] !== undefined` 判定为「已有这条」→ 走覆盖分支 →
     写到数组的非下标属性上 → 序列化时被丢掉 → **条目静默消失**，而 applied 还多报了一个。
     实测：一次提交 4 条（含 __proto__ / constructor / toString）→ 响应 applied:4，实际只落 1 条。
     原型干净的字典是这里唯一正确的选择。 */
  const itemIdx = Object.create(null);
  items.forEach(function (it, i) { if (it && it.id) itemIdx[it.id] = i; });
  const privIdx = Object.create(null);
  priv.forEach(function (p, i) { if (p && p.id) privIdx[p.id] = i; });

  let applied = 0;
  // 地图文档的"配置类"字段：只有 meta op 能改（媒体库文档没有这两项，保持 undefined）
  const meta = {
    categories: Array.isArray(doc.categories) ? doc.categories : undefined,
    config: (doc.config && typeof doc.config === 'object') ? doc.config : undefined
  };
  ops.forEach(function (o) {
    if (!o || typeof o !== 'object') return;
    const k = String(o.k || '');

    if (k === 'pub') {
      const it = o.item;
      if (!it || typeof it !== 'object' || !it.id) return;
      it.type = it.type || doc._id;
      if (itemIdx[it.id] !== undefined) items[itemIdx[it.id]] = it;
      else { itemIdx[it.id] = items.length; items.push(it); }
      applied++;
      return;
    }
    if (k === 'pubdel') {
      const i = itemIdx[String(o.id)];
      if (i !== undefined) { items.splice(i, 1); reindex(items); applied++; }
      return;
    }
    if (k === 'priv') {
      const id = String(o.id || '');
      const blob = o.blob;
      if (!id || typeof blob !== 'string' || !blob) return;
      if (Buffer.byteLength(blob) > MAX_BLOB_BYTES) return;
      if (privIdx[id] !== undefined) priv[privIdx[id]] = { id: id, blob: blob };
      else { privIdx[id] = priv.length; priv.push({ id: id, blob: blob }); }
      applied++;
      return;
    }
    if (k === 'privdel') {
      const i = privIdx[String(o.id)];
      if (i !== undefined) { priv.splice(i, 1); reindexPriv(priv); applied++; }
      return;
    }
    if (k === 'meta') {
      const m = o.meta;
      if (!m || typeof m !== 'object') return;
      if (Array.isArray(m.categories)) meta.categories = m.categories;
      if (m.config && typeof m.config === 'object') meta.config = m.config;
      applied++;
      return;
    }
  });

  const next = { items: items, priv: priv };
  if (meta.categories) next.categories = meta.categories;
  if (meta.config) next.config = meta.config;
  if (kdfIn && typeof kdfIn === 'object' && kdfIn.salt) next.kdf = kdfIn;
  return { next: next, applied: applied };

  function reindex(arr) {
    Object.keys(itemIdx).forEach(function (kk) { delete itemIdx[kk]; });
    arr.forEach(function (it, i) { if (it && it.id) itemIdx[it.id] = i; });
  }
  function reindexPriv(arr) {
    Object.keys(privIdx).forEach(function (kk) { delete privIdx[kk]; });
    arr.forEach(function (p, i) { if (p && p.id) privIdx[p.id] = i; });
  }
}

/**
 * 增量写入一个数据集（rev 乐观锁）。
 * @param fixedKey 非空则固定用该 key（/map/ops）；为空则从 body.type 取（/media/ops）
 */
async function routeOps(event, headers, fixedKey) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const key = fixedKey || String(body.type || '').trim();
  if (DATA_KEYS.indexOf(key) === -1) return fail(400, '未知数据集：' + (key || '(空)'));
  const ops = body.ops;
  if (!Array.isArray(ops) || ops.length === 0) return fail(400, 'ops 必须是非空数组');
  if (ops.length > MAX_OPS) return fail(400, '单次 op 数量过多（上限 ' + MAX_OPS + '）');

  const clientRev = Number(body.rev);
  if (!isFinite(clientRev) || clientRev < 0) return fail(400, '缺少有效的 rev');

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, key); } catch (e) { doc = null; }
  const serverRev = doc ? (Number(doc.rev) || 0) : 0;
  if (serverRev !== clientRev) {
    return fail(409, '云端数据已变化（本地 rev=' + clientRev + '，云端 rev=' + serverRev + '），请重新拉取最新数据再提交', {
      code: 'REV_MISMATCH',
      serverRev: serverRev
    });
  }

  if (!doc) doc = { _id: key, items: [], priv: [], kdf: null, rev: 0 };
  const r = applyOps(doc, ops, body.kdf);

  const newRev = serverRev + 1;
  const now = new Date().toISOString();
  const record = {
    items: r.next.items,
    priv: r.next.priv,
    kdf: r.next.kdf || doc.kdf || null,
    rev: newRev,
    count: r.next.items.length,
    privCount: r.next.priv.length,
    updatedAt: now
  };
  if (key === MAP_KEY) {   // 地图文档独有的两个配置类字段
    record.categories = r.next.categories || [];
    record.config = r.next.config || {};
  }
  let cas = null;
  try {
    cas = await upsertDocCAS(MEDIA_COLL, key, record, serverRev);
  } catch (e) {
    return fail(500, '写入失败：' + e.message);
  }
  if (cas.result === 'error') return fail(500, '写入失败：' + cas.error);
  if (cas.result === 'conflict') {
    /* 并发时有人抢先写了 —— 必须明确告诉客户端「你这份没写进去」，不能像以前那样谎报成功。
       ⚠️ 走到这里说明「读 rev → 比较 → 写」这个窗口里被插了队，
          这条 409 和上面那条 rev 不匹配的 409 是同一个语义（客户端应重新拉数据再提交）。 */
    return fail(409, '云端数据已被其他会话修改（并发写入），请重新拉取最新数据再提交', {
      code: 'REV_MISMATCH',
      serverRev: cas.serverRev
    });
  }
  const resp = { type: key, rev: newRev, applied: r.applied, count: record.count, privCount: record.privCount, updatedAt: now };
  if (cas.casUnsupported) resp.casUnsupported = true;   // 让测试能发现「CAS 没生效，已退回旧行为」
  return ok(resp);
}

/**
 * 文章阅读量排行。
 *
 * 数据源是 Twikoo 的 counter 集合（**只读，绝不写**）：
 *   { _id:<hex>, url:'/p/xxx.html', title:'… | 站点名', time:<累计访问次数>, … }
 * time 就是该页面的访问次数，直接倒序取即可，不需要聚合。
 *
 * 只保留文章页（/p/ 前缀）—— counter 里也会积累首页、留言板、独立页的记录。
 * 前端还会拿页面里内嵌的文章索引再对一遍，这里过滤只是为了少传数据。
 *
 * 缓存：模块级变量，5 分钟内直接命中（云函数实例复用期间有效）。
 * 没有这个缓存的话，每次首页访问都要查一次库，且被刷时毫无保护。
 */
async function routeStatTop(event) {
  const q = event.queryStringParameters || {};
  let limit = parseInt(q.limit, 10);
  if (!isFinite(limit) || limit <= 0) limit = 50;
  if (limit > STAT_TOP_MAX) limit = STAT_TOP_MAX;

  const now = Date.now();
  if (statCache.items.length && now - statCache.at < STAT_CACHE_MS) {
    return ok({
      source: 'twikoo-counter', cached: true, updatedAt: statCache.at,
      total: statCache.items.length, items: statCache.items.slice(0, limit)
    });
  }

  let rows = [];
  try {
    const r = await db.collection(STAT_COLL).orderBy('time', 'desc').limit(STAT_TOP_MAX).get();
    rows = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
  } catch (e) {
    // 读不到就返回空列表 + 标记，前端降级显示，不要让整页报错
    return ok({ source: 'twikoo-counter', cached: false, updatedAt: now, total: 0, items: [], degraded: String(e && e.message || e) });
  }

  const items = [];
  rows.forEach(function (row) {
    if (!row) return;
    const url = String(row.url || '');
    if (url.indexOf(POST_PATH_PREFIX) !== 0) return;   // 只要文章页
    const n = Number(row.time) || 0;
    if (n <= 0) return;
    items.push({ url: url, title: cleanStatTitle(row.title), time: n });
  });

  statCache = { at: now, items: items };
  return ok({
    source: 'twikoo-counter', cached: false, updatedAt: now,
    total: items.length, items: items.slice(0, limit)
  });
}

/** 裁掉 counter 标题里的站点后缀（'xxx | YOUR-NAME' → 'xxx'） */
function cleanStatTitle(t) {
  let s = String(t == null ? '' : t).trim();
  if (s.length > SITE_TITLE_SUFFIX.length && s.slice(-SITE_TITLE_SUFFIX.length) === SITE_TITLE_SUFFIX) {
    s = s.slice(0, -SITE_TITLE_SUFFIX.length).trim();
  }
  return s;
}

/* =========================================================
 * 导航点击统计（/menu/hit + /menu/top）
 * ---------------------------------------------------------
 * /menu/hit 免 token 匿名可写，安全边界自兜：
 *   path 白名单（只记 / 开头的站内路径）/ name 长度 / 同 IP+path 60s 去重 /
 *   每 IP 每分钟 60 次有效计数闸。去重表持久化在 _meta 文档，跨实例可见。
 * /menu/top 匿名只读：按 path 聚合出累计排行，另取最近 N 笔点击，缓存 1 分钟。
 * 每条点击一个文档（menu_clicks），_meta 文档单独存去重状态，不参与统计。
 * ========================================================= */

/** 剪枝去重表 {key: [windowStartMs, count]} —— 只留窗口内的，防无限膨胀 */
function menuPrune(src, now) {
  const out = {};
  if (src && typeof src === 'object') {
    Object.keys(src).forEach(function (k) {
      const v = src[k];
      if (Array.isArray(v) && isFinite(Number(v[0])) && now - Number(v[0]) < MENU_DEDUP_MS) {
        out[k] = [Number(v[0]), Number(v[1]) || 0];
      }
    });
  }
  return out;
}

/**
 * POST /menu/hit —— 记一笔导航点击。
 * body: { path: '/rank/', name: '数据看板' }
 */
async function routeMenuHit(event, headers) {
  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const path = String(body.path || '').trim().slice(0, 120);
  if (!path || path.charAt(0) !== '/' || path.indexOf('//') === 0) return fail(400, '非法 path');
  const name = String(body.name || '').trim().slice(0, 40);

  const ip = clientIp(event, headers) || 'unknown';
  const ipField = ip.replace(/\./g, '_');   // Mongo 字段名不能含 .
  const key = (ipField + '|' + path).slice(0, 200);
  const now = Date.now();

  let meta = null;
  try { meta = await readDoc(MENU_COLL, META_DOC_ID); } catch (e) { meta = null; }

  // 请求总量闸：每 IP 每分钟 60 次有效计数
  const keep = menuPrune(meta && meta.hitIp, now);
  const bucket = keep[ipField];
  if (!Array.isArray(bucket) || now - Number(bucket[0]) > MENU_DEDUP_MS) {
    keep[ipField] = [now, 1];
  } else if (Number(bucket[1]) >= MENU_IP_MAX) {
    return fail(429, '太频繁了，稍后再试');
  } else {
    keep[ipField] = [Number(bucket[0]), Number(bucket[1]) + 1];
  }

  // 同 IP + path 60s 去重：命中就只更新 meta，不写点击
  // ⚠️ set() 是整份覆盖，必须把 seen 一起写回去，否则 hitAt 被抹掉 → 下次不去重
  const seen = menuPrune(meta && meta.hitAt, now);
  if (seen[key] !== undefined) {
    try {
      await db.collection(MENU_COLL).doc(META_DOC_ID).set({ hitAt: seen, hitIp: keep });
    } catch (e) { /* 闸写失败不影响主流程 */ }
    return ok({ deduped: true });
  }
  seen[key] = [now, 1];

  try {
    await db.collection(MENU_COLL).add({
      path: path, name: name, ts: now, ip: ipField
    });
    // _meta 文档可能不存在：set() 在不存在时创建、存在时整份覆盖（去重表每次全量重写）
    await db.collection(MENU_COLL).doc(META_DOC_ID).set({ hitAt: seen, hitIp: keep });
  } catch (e) {
    return fail(500, '记录失败：' + ((e && e.message) || e));
  }
  return ok({ deduped: false });
}

/**
 * GET /menu/top?limit=N —— 累计排行 + 最近点击（匿名只读）
 * 返回 { ok, source:'menu_clicks', cached, total, items:[{path,name,count,lastAt}], recent:[{path,name,ts}] }
 */
async function routeMenuTop(event) {
  const q = event.queryStringParameters || {};
  let limit = parseInt(q.limit, 10);
  if (!isFinite(limit) || limit <= 0) limit = MENU_TOP_LIMIT;
  if (limit > MENU_TOP_LIMIT) limit = MENU_TOP_LIMIT;

  const now = Date.now();
  if (menuCache.items && menuCache.items.length && now - menuCache.at < MENU_CACHE_MS) {
    return ok({
      source: 'menu_clicks', cached: true, updatedAt: menuCache.at,
      total: menuCache.total, items: menuCache.items.slice(0, limit),
      recent: menuCache.recent
    });
  }

  let rows = [];
  try {
    const r = await db.collection(MENU_COLL).orderBy('ts', 'desc').limit(500).get();
    rows = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
  } catch (e) {
    return ok({
      source: 'menu_clicks', cached: false, updatedAt: now, total: 0,
      items: [], recent: [], degraded: String((e && e.message) || e)
    });
  }

  const agg = {};
  const recent = [];
  rows.forEach(function (row) {
    if (!row || row.path === undefined) return;             // 跳过 _meta 文档
    const path = String(row.path || '');
    if (!path || path.charAt(0) !== '/') return;
    const ts = Number(row.ts) || 0;
    const name = String(row.name || '');
    if (!agg[path]) agg[path] = { path: path, name: name, count: 0, lastAt: ts };
    agg[path].count += 1;
    if (ts > agg[path].lastAt) agg[path].lastAt = ts;
    if (!agg[path].name && name) agg[path].name = name;
    if (recent.length < MENU_RECENT_LIMIT) recent.push({ path: path, name: name, ts: ts });
  });

  const items = Object.keys(agg).map(function (k) { return agg[k]; });
  items.sort(function (a, b) { return b.count - a.count || b.lastAt - a.lastAt; });

  menuCache = { at: now, items: items, recent: recent, total: items.length };
  return ok({
    source: 'menu_clicks', cached: false, updatedAt: now,
    total: items.length, items: items.slice(0, limit), recent: recent
  });
}

/* =========================================================
 * 资源下载（/res）路由实现
 * ---------------------------------------------------------
 * 设计要点：清单读写复用媒体库的 routeList / routeOps（同一个 media 集合，
 * _id='res'），这里只补三件媒体库没有的事：
 *   1. 未验证时**连文件路径都不下发**（maskResItems）
 *   2. 下载必须经过服务端签发的**临时链接**（桶是私有的，未签名一律 403）
 *   3. 上传凭证由服务端按 token 签发，前端拿到后直传云存储
 *      —— 不走云函数，否则大文件会卡在网关 100 KB 请求体上限上
 *
 * 条目结构（2026-09-30 起为多文件）：
 *   { id, name, desc, site, cat, cost, status, platform[], rating, icon,
 *     files: [ { path, label, fileName, size, version, added } ], added }
 *   「cat」是软件分类（效率工具/文档笔记/…），刻意不叫 type ——
 *   框架层的 `type` 表示「属于哪个数据集」，两者混用会打架。
 * ========================================================= */

/** 由云存储路径拼出 fileID（真实格式由 /res/probe 实测确认） */
function resFileId(path) {
  return resCosRoot() + '/' + String(path || '').replace(/^\/+/, '');
}

/** 校验云存储路径：必须在本模块前缀之下，且不含越权 / 歧义片段 */
function resPathOk(path) {
  const p = String(path || '');
  if (p.indexOf(RES_PREFIX) !== 0) return false;
  if (!RES_PATH_RE.test(p)) return false;
  if (p.indexOf('..') !== -1) return false;
  if (p.indexOf('//') !== -1) return false;
  return true;
}

/**
 * ⚠️ CDN 缓存规避（2026-09-30 实测踩到，务必保留）
 *
 * 云存储域名 `*.tcb.qcloud.la` 是 **CDN 域名**，会按**完整 URL（含 query）**缓存对象。
 * 而 `getTempFileURL()` 对「同一文件 + 同一时效窗口」生成的是**逐字节相同的签名链接**，
 * 于是同一路径覆盖上传后，访客仍会命中旧缓存：
 *
 *   PUT 19B → 读 19B / 下 19B   （首次，正常）
 *   PUT 30B → 读 19B / 下 19B   （age=2，旧；加 &_ck=随机 才拿到 30B）
 *
 * 对"重传新版本"是致命的：用户覆盖上传了，访客拿到的还是旧包。
 * 解法：给链接附一个**随文件版本/大小变化**的参数，强制换一个缓存键。
 * （COS 校验签名时会忽略这类额外 query 参数，不影响鉴权。）
 */
function resCacheTag(file) {
  const f = file || {};
  const v = String(f.version || '').replace(/[^A-Za-z0-9._-]/g, '');
  return (v || 'v0') + '-' + (Number(f.size) || 0);
}
function withCacheTag(url, tag) {
  if (!url) return url;
  return url + (url.indexOf('?') === -1 ? '?' : '&') + '_ck=' + encodeURIComponent(String(tag));
}

/**
 * 归一化「条目携带的文件」。一个软件条目可挂多个包（各带 label，如
 * 「Windows 版」「Android 版」），所以正解是 `files: [{…}]`。
 * 这里同时兼容早期的单文件写法 `file: {…}`，避免老数据读不出来。
 */
function resFilesOf(item) {
  if (!item || typeof item !== 'object') return [];
  if (Array.isArray(item.files)) {
    return item.files.filter(function (f) { return f && typeof f === 'object'; });
  }
  if (item.file && typeof item.file === 'object') return [item.file];
  return [];
}

/**
 * 未验证者看不到每个包的 path / fileId。
 * 桶是私有的（拿到路径也下不了），但没必要暴露"文件放在哪"；
 * label / size / 版本号 / 文件名留着 —— 访客要靠它判断值不值得解锁。
 */
function maskResItems(items, authed) {
  if (authed || !Array.isArray(items)) return items;
  return items.map(function (it) {
    if (!it || typeof it !== 'object') return it;
    const files = resFilesOf(it);
    if (!files.length && !it.file && !it.files) return it;
    const c = Object.assign({}, it);
    delete c.file;                                  // 老字段不再对外暴露
    c.files = files.map(function (f) {
      return {
        hasFile: !!f.path,
        label: f.label || '',
        size: Number(f.size) || 0,
        version: f.version || '',
        fileName: f.fileName || ''
      };
    });
    return c;
  });
}

/** 把 stats 里的下载次数合并进条目（stats 由原子 inc 维护，不参与 rev） */
function withResStats(items, stats) {
  const s = (stats && typeof stats === 'object') ? stats : {};
  return items.map(function (it) {
    if (!it || typeof it !== 'object') return it;
    return Object.assign({}, it, { downloads: Number(s[it.id]) || 0 });
  });
}

/**
 * 下载计数。刻意**不改 rev、不动 items** —— 下载是高频动作，
 * 若每次下载都推进 rev，前端随后的提交会反复撞 409 重试。
 * 用 stats.<id> 原子自增，与清单数据彻底解耦。
 */
async function bumpResDownload(id) {
  try {
    const _ = db.command;
    const upd = {};
    upd['stats.' + String(id)] = _.inc(1);
    await db.collection(MEDIA_COLL).doc(RES_KEY).update(upd);
  } catch (e) { /* 计数失败绝不影响下载 */ }
}

async function findResItem(id) {
  const doc = await readDoc(MEDIA_COLL, RES_KEY);
  const items = (doc && Array.isArray(doc.items)) ? doc.items : [];
  for (let i = 0; i < items.length; i++) {
    if (items[i] && items[i].id === id) return items[i];
  }
  return null;
}

/** POST /res/sign —— 签发临时下载链接。未验证者走不到这里 */
async function routeResSign(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }
  const id = String(body.id || '').trim();
  if (!id) return fail(400, '缺少 id');

  let item = null;
  try { item = await findResItem(id); } catch (e) { return fail(500, '读取资源失败：' + e.message); }
  if (!item) return fail(404, '未找到该资源：' + id);

  // 一个条目可挂多个包（各带 label），用 idx 指定；不传则默认第一个
  const files = resFilesOf(item);
  const idxRaw = Number(body.idx);
  const idx = (isFinite(idxRaw) && idxRaw >= 0) ? Math.floor(idxRaw) : 0;
  const f = files[idx];
  if (!f) return fail(404, '该资源没有自存文件，请使用官方下载地址');

  const path = String(f.path || '');
  if (!path) return fail(400, '该文件缺少存储路径');
  if (!resPathOk(path)) return fail(400, '文件路径非法');

  let r = null;
  try {
    r = await app.getTempFileURL({ fileList: [{ fileID: resFileId(path), maxAge: RES_URL_TTL }] });
  } catch (e) { return fail(502, '签发下载链接失败：' + ((e && e.message) || e)); }

  const one = (r && Array.isArray(r.fileList)) ? r.fileList[0] : null;
  if (!one || !one.tempFileURL) {
    return fail(502, '签发下载链接失败：' + ((one && one.code) || (r && r.message) || 'unknown'));
  }

  await bumpResDownload(id);

  return ok({
    id: id,
    idx: idx,
    label: f.label || '',
    // 附缓存键：同一路径覆盖上传后必须立刻拿到新包（见 withCacheTag 注释）
    url: withCacheTag(one.tempFileURL, resCacheTag(f)),
    fileName: f.fileName || item.name || '',
    size: Number(f.size) || 0,
    expiresIn: RES_URL_TTL
  });
}

/**
 * POST /res/uploadurl —— 签发云存储上传凭证
 * body: { name:'xxx.zip', folder:'tools/qflow', size:12345 }
 * 前端拿到凭证后 PUT 直传；这里只校验大小与路径，不碰文件内容。
 */
async function routeResUploadUrl(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const name = String(body.name || '').trim();
  const folder = String(body.folder || '').trim().replace(/^\/+|\/+$/g, '');
  const size = Number(body.size) || 0;

  if (!name) return fail(400, '缺少文件名');
  if (!RES_PATH_RE.test(name)) return fail(400, '文件名含非法字符（只允许中英文、数字、点、下划线、连字符）');
  if (folder && !RES_SLUG_RE.test(folder)) return fail(400, '目录名只允许字母、数字、点、下划线、连字符');
  if (size > RES_MAX_UPLOAD) {
    return fail(413, '文件 ' + (size / 1048576).toFixed(1) + ' MB 超过页面上传上限 '
      + (RES_MAX_UPLOAD / 1048576) + ' MB，请改用客户端上传后回填路径');
  }

  const cloudPath = RES_PREFIX + (folder ? folder + '/' : '') + name;
  if (!resPathOk(cloudPath)) return fail(400, '存储路径非法：' + cloudPath);

  let m = null;
  try {
    m = await app.getUploadMetadata({ cloudPath: cloudPath });
  } catch (e) { return fail(502, '获取上传凭证失败：' + ((e && e.message) || e)); }

  const d = (m && m.data) ? m.data : null;
  if (!d || !d.url || !d.authorization) {
    return fail(502, '获取上传凭证失败：' + ((m && m.message) || 'unknown'));
  }

  return ok({
    cloudPath: cloudPath,
    uploadUrl: d.url,
    authorization: d.authorization,
    token: d.token || '',
    cosFileId: d.cosFileId || '',
    fileId: d.fileId || '',
    maxBytes: RES_MAX_UPLOAD
  });
}

/**
 * POST /res/filemeta —— 读云存储文件信息
 * 用途：大文件用客户端手动上传后，页面凭路径自动回填 size。
 * body: { path:'res/tools/qflow/v1.2.zip' }
 */
async function routeResFileMeta(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }
  const path = String(body.path || '').trim().replace(/^\/+/, '');
  if (!resPathOk(path)) return fail(400, '路径必须以 ' + RES_PREFIX + ' 开头，且不含非法字符');

  let r = null;
  try { r = await app.getFileInfo({ fileList: [{ fileID: resFileId(path), maxAge: 60 }] }); }
  catch (e) { return fail(502, '读取文件信息失败：' + ((e && e.message) || e)); }

  const one = (r && Array.isArray(r.fileList)) ? r.fileList[0] : null;
  if (!one) return fail(502, '读取文件信息失败：' + ((r && r.message) || 'unknown'));
  if (one.code && String(one.code) !== 'SUCCESS') return fail(404, '文件不存在或不可读：' + one.code);

  // getFileInfo 内部是对未带缓存键的临时链接做 HEAD —— 若该路径刚被覆盖上传，
  // CDN 会返回**旧对象的 content-length**（实测：PUT 30B 读回 19B）。
  // 这里自己再 HEAD 一次，并附加时间戳缓存键，拿到的才是当前真实大小。
  let size = Number(one.size) || 0;
  let contentType = one.contentType || one.mime || '';
  try {
    const head = await fetch(withCacheTag(one.tempFileURL, Date.now()), { method: 'HEAD' });
    if (head.ok) {
      const cl = Number(head.headers.get('content-length'));
      if (isFinite(cl) && cl >= 0) size = cl;
      const ct = head.headers.get('content-type');
      if (ct) contentType = ct;
    }
  } catch (e) { /* 拿不到就用 getFileInfo 的值兜底 */ }

  return ok({
    path: path,
    fileId: resFileId(path),
    size: size,
    fileName: one.fileName || '',
    contentType: contentType
  });
}

/**
 * POST /res/probe —— 云存储链路自检（必须带 token）
 * 一次性验证：服务端上传 → 返回的真实 fileID → 用「自行拼的 fileID」签发临时链接 →
 * 读回文件信息。存在的意义是**确认 fileID 的真实拼法**，不靠文档猜格式。
 */
async function routeResProbe(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  const probePath = RES_PREFIX + '_probe/hello.txt';
  const probeBody = 'misaka-res-probe ' + new Date().toISOString();
  const out = {
    env: resEnv(),
    bucket: RES_BUCKET,
    cosRoot: resCosRoot(),
    assumedFileId: resFileId(probePath)
  };

  // 1) 服务端上传，拿到 SDK 返回的**真实 fileID**
  try {
    const up = await app.uploadFile({
      cloudPath: probePath,
      fileContent: Buffer.from(probeBody)
    });
    out.uploadOk = !!(up && up.fileID);
    out.uploadFileId = (up && up.fileID) || '';
    out.fileIdMatchesAssumption = out.uploadFileId === out.assumedFileId;
  } catch (e) {
    out.uploadOk = false;
    out.uploadError = String((e && e.message) || e);
  }

  /** 对一个 fileID 做「签链接 + 读信息」，返回是否成功 */
  async function probeOne(fileID) {
    const r = { fileID: fileID };
    try {
      const t = await app.getTempFileURL({ fileList: [{ fileID: fileID, maxAge: 60 }] });
      const one = (t && Array.isArray(t.fileList)) ? t.fileList[0] : null;
      r.signOk = !!(one && one.tempFileURL);
      r.signCode = (one && one.code) || '';
      r.tempFileURL = (one && one.tempFileURL) || '';
    } catch (e) {
      r.signOk = false;
      r.signError = String((e && e.message) || e);
    }
    try {
      const i = await app.getFileInfo({ fileList: [{ fileID: fileID, maxAge: 60 }] });
      const one = (i && Array.isArray(i.fileList)) ? i.fileList[0] : null;
      r.infoCode = (one && one.code) || '';
      r.infoOk = r.infoCode === 'SUCCESS';
      r.fileSize = one ? (Number(one.size) || 0) : 0;
      r.contentType = one ? (one.contentType || one.mime || '') : '';
    } catch (e) {
      r.infoOk = false;
      r.infoError = String((e && e.message) || e);
    }
    return r;
  }

  // 2) 分别用「真实 fileID」和「自拼 fileID」验证一次。
  //    两个都成功 = 拼法正确；只有真实成功 = 拼法错了（去比 uploadFileId 与 assumedFileId 的差）
  if (out.uploadFileId) {
    const byActual = await probeOne(out.uploadFileId);
    out.signByActual = byActual.signOk === true;
    out.infoByActual = byActual.infoOk === true;
    out.fileSize = byActual.fileSize;
    out.contentType = byActual.contentType;
  }
  const byAssumed = await probeOne(out.assumedFileId);
  out.signByAssumed = byAssumed.signOk === true;
  out.infoByAssumed = byAssumed.infoOk === true;
  out.signCode = byAssumed.signCode;
  if (byAssumed.tempFileURL) out.tempUrlHead = byAssumed.tempFileURL.slice(0, 130);

  // 兼容旧字段名（前端/脚本可能已在用）
  out.signOk = out.signByAssumed === true;
  out.infoOk = out.infoByAssumed === true;

  // 3) 自检产物默认自删，免得每次自检都在桶里留垃圾。传 {keep:true} 可保留。
  let keep = false;
  try { keep = parseBody(event).keep === true; } catch (e) { keep = false; }
  if (!keep && out.uploadFileId) {
    try {
      await app.deleteFile({ fileList: [out.uploadFileId] });
      out.cleanedUp = true;
    } catch (e) {
      out.cleanedUp = false;
      out.cleanupError = String((e && e.message) || e);
    }
  }

  return ok(out);
}

/* =========================================================
 * 追星档案（/people）—— 第 7 个数据集
 * ---------------------------------------------------------
 * 三个私密维度（用户 2026-10-01 定）：
 *   1. 私密人物  → 整条条目 AES-GCM 加密进 priv 密文块（列表/轮播/搜索完全隐形）
 *   2. 私密评价  → 公开人物条目里的 note 换成 noteCipher 密文（未解锁只显 🔒）
 *   3. 私密写真  → 走 people/priv/ 前缀，未解锁连路径都不下发
 *
 * 写真图**全进云存储私有桶**（与 res 同桶，前缀 people/）：
 *   - people/pub/<personId>/<n>.jpg    公开写真（服务端签好名下发）
 *   - people/priv/<personId>/<随机>.bin 私密写真（加头混淆 + 签名，解锁才下发）
 * 上传时前端对图片**加随机头混淆**（顶掉 JPEG/PNG 魔数，让云审核解析不出内容），
 * 文件名随机化 + .bin 后缀，进一步让审核系统无法识别。
 *
 * 图片处理：云存储支持数据万象（imageMogr2），签名与缩略参数**可解耦**
 *   （2026-10-01 实测：?sign=..&imageMogr2/.. 与 ?imageMogr2/..&sign=.. 都返回处理后的图），
 *   所以服务端只签「裸 URL」，前端自由追加 &imageMogr2/thumbnail/<W>x 拿各档缩略。
 *
 * 清单读写复用 routeOps（同一 media 集合 _id='people'），这里只补媒体库没有的三件事：
 *   1. 未验证时剥掉 noteCipher 与 people/priv/ 写真路径（三维私密脱敏）
 *   2. 公开写真批量签 24h 临时链接（/people/list 时顺带做，实例级缓存 5 分钟）
 *   3. 私密写真按需签 10 分钟临时链接（/people/sign，只有解锁后才会调）
 * ========================================================= */
const PEOPLE_PREFIX = 'people/';
const PEOPLE_PUB_PREFIX = 'people/pub/';
const PEOPLE_PRIV_PREFIX = 'people/priv/';
const PEOPLE_URL_TTL = 24 * 3600;              // 公开写真签名有效期（秒）：一整天
const PEOPLE_PRIV_TTL = 10 * 60;               // 私密写真签名有效期（秒）：10 分钟
const PEOPLE_MAX_UPLOAD = 20 * 1024 * 1024;    // 写真单张上限 20 MB
// 上传文件名：可含子目录（如 p1/001.bin），按人物分目录，避免几百张图平铺一个目录
const PEOPLE_NAME_RE = /^[A-Za-z0-9._\-]{1,64}(\/[A-Za-z0-9._\-]{1,64}){0,4}$/;
const PEOPLE_SIGN_BATCH = 50;                  // getTempFileURL 单批上限，超过则分批发
const PEOPLE_CACHE_MS = 5 * 60 * 1000;         // 公开写真签名缓存窗口（实例级）

let peoplePubCache = { key: '', at: 0, map: {} };  // 公开写真签名缓存（path → 临时链接）

/** people 写真路径校验：必须在本模块前缀下，且不含越权/歧义片段 */
function peoplePathOk(path) {
  const p = String(path || '');
  if (p.indexOf(PEOPLE_PREFIX) !== 0) return false;
  if (!RES_PATH_RE.test(p)) return false;
  if (p.indexOf('..') !== -1 || p.indexOf('//') !== -1) return false;
  return true;
}

/** 批量签临时链接：paths → { path: tempFileURL }。分批发（每批 PEOPLE_SIGN_BATCH），漏签静默跳过 */
async function peopleBatchSign(paths, ttl) {
  const map = {};
  const uniq = Array.from(new Set(paths.filter(Boolean)));
  for (let i = 0; i < uniq.length; i += PEOPLE_SIGN_BATCH) {
    const slice = uniq.slice(i, i + PEOPLE_SIGN_BATCH);
    let r = null;
    try { r = await app.getTempFileURL({ fileList: slice.map(function (p) { return { fileID: resFileId(p), maxAge: ttl }; }) }); }
    catch (e) { continue; }
    const list = (r && Array.isArray(r.fileList)) ? r.fileList : [];
    list.forEach(function (one, j) {
      if (one && one.tempFileURL && slice[j]) map[slice[j]] = one.tempFileURL;
    });
  }
  return map;
}

/** 收集条目里所有公开写真路径（用于批量签名）。原图与缩略图都要收 */
function peoplePubPaths(items) {
  const out = [];
  (Array.isArray(items) ? items : []).forEach(function (person) {
    if (!person || !Array.isArray(person.photos)) return;
    person.photos.forEach(function (ph) {
      if (!ph) return;
      if (ph.path && String(ph.path).indexOf(PEOPLE_PUB_PREFIX) === 0) out.push(String(ph.path));
      // 缩略图（400px，列表/头像/网格用，体积约原图 1/6）—— 2026-10-01 加
      if (ph.thumbPath && String(ph.thumbPath).indexOf(PEOPLE_PUB_PREFIX) === 0) out.push(String(ph.thumbPath));
    });
  });
  return out;
}

/** 给条目的 photos 附签名 URL；未解锁时私密写真连路径都不下发 */
function peopleAttachPhotos(photoList, pubSignMap, authed) {
  const photos = [];
  let privPhotoCount = 0;
  (Array.isArray(photoList) ? photoList : []).forEach(function (ph) {
    if (!ph || typeof ph !== 'object' || !ph.path) return;
    const path = String(ph.path);
    const isPriv = path.indexOf(PEOPLE_PRIV_PREFIX) === 0;
    if (isPriv) privPhotoCount++;
    if (isPriv && !authed) return;                       // 未解锁：私密写真连路径都不下发
    const c = { w: Number(ph.w) || 0, h: Number(ph.h) || 0 };
    if (ph.label) c.label = ph.label;
    const tp = ph.thumbPath ? String(ph.thumbPath) : '';
    if (isPriv) {
      c.path = path;                                     // 私密写真给路径+标记，前端解锁后另调 /people/sign
      c.priv = true;
      if (tp) c.thumbPath = tp;
    } else {
      c.path = path;                                     // 🔴 path 必须给：前端是「整条覆盖」写回，只给 url 会把 path 抹掉
      if (tp) c.thumbPath = tp;                          // 🔴 同理，漏了 thumbPath 缩略图就白传了
      if (pubSignMap[path]) c.url = pubSignMap[path];    // 公开写真：签好的裸 URL（24h）
      if (tp && pubSignMap[tp]) c.thumbUrl = pubSignMap[tp];
    }
    photos.push(c);
  });
  return { photos: photos, privPhotoCount: privPhotoCount };
}

/** GET /people/list —— 公开人物（脱敏 + 公开写真签名）+ 私密人物密文块 */
async function routePeopleList(event, headers) {
  const authed = !!(await authOf(headers));

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PEOPLE_KEY); } catch (e) { doc = null; }

  const priv = (doc && Array.isArray(doc.priv)) ? doc.priv : [];
  const items = (doc && Array.isArray(doc.items)) ? doc.items : [];

  // 公开写真批量签 24h，实例级缓存 5 分钟（与 statCache 同思路，避免每次访问都签一轮）
  const pubPaths = peoplePubPaths(items);
  let signMap = {};
  if (pubPaths.length) {
    const cacheKey = pubPaths.join('|');
    const now = Date.now();
    if (peoplePubCache.key === cacheKey && now - peoplePubCache.at < PEOPLE_CACHE_MS) {
      signMap = peoplePubCache.map;
    } else {
      signMap = await peopleBatchSign(pubPaths, PEOPLE_URL_TTL);
      peoplePubCache = { key: cacheKey, at: now, map: signMap };
    }
  }

  // 三维私密脱敏 + 附签名
  const outItems = items.map(function (person) {
    if (!person || typeof person !== 'object') return person;
    const c = Object.assign({}, person);
    // 维度 2：私密评价（noteCipher）—— 未解锁不下发密文，只留一个标记
    if (person.noteCipher && typeof person.noteCipher === 'string' && person.noteCipher) {
      if (authed) { /* 解锁：保留 noteCipher，前端解密 */ }
      else { delete c.noteCipher; c.hasPrivNote = true; }
    }
    // 维度 3：私密写真（people/priv/ 前缀）
    const ph = peopleAttachPhotos(person.photos, signMap, authed);
    c.photos = ph.photos;
    c.privPhotoCount = ph.privPhotoCount;
    return c;
  });

  // 热度计数：只下发「本次响应里真的发给客户端的那些人」的 key。
  // 🔴 不能全量下发 —— 未解锁时 priv 不下发，若 views 里带 "p2":37，
  //    访客就能从 key 名得知「藏着一个私密人物还被点了 37 次」，等于绕过铁律。
  // 同上：用 id 当 key 的字典一律要原型干净，否则 `visibleIds['__proto__']=true` 写不进去（静默失效）
  const visibleIds = Object.create(null);
  for (let i = 0; i < outItems.length; i++) {
    const p = outItems[i];
    if (p && typeof p === 'object' && p.id) visibleIds[String(p.id)] = true;
  }
  if (authed) {
    for (let i = 0; i < priv.length; i++) {
      const p = priv[i];
      if (p && typeof p === 'object' && p.id) visibleIds[String(p.id)] = true;
    }
  }
  const pickCounts = function (src) {
    const out = {};
    const s = (src && typeof src === 'object') ? src : {};
    Object.keys(s).forEach(function (k) {
      const n = Number(s[k]) || 0;
      if (n > 0 && visibleIds[k]) out[k] = n;   // 计数为 0 的不下发，保持响应体小
    });
    return out;
  };

  return ok({
    type: PEOPLE_KEY,
    items: outItems,
    // 维度 1：私密人物（整条密文）—— 无 token 一律不下发（复用媒体库铁律）
    priv: authed ? priv : [],
    privCount: priv.length,
    kdf: (doc && doc.kdf) || null,
    rev: (doc && Number(doc.rev)) || 0,
    updatedAt: (doc && doc.updatedAt) || null,
    exists: !!doc,
    privateLocked: !authed && priv.length > 0,
    // 热度计数（扁平映射 { "p1": 12 }），已按可见性过滤
    views: pickCounts(doc && doc.views),
    likes: pickCounts(doc && doc.likes)
  });
}

/** 人物 id 是否存在：公开 items 或私密 priv 都算（私密人物也要能计数） */
function peopleHasId(doc, id) {
  if (!doc) return false;
  const items = Array.isArray(doc.items) ? doc.items : [];
  for (let i = 0; i < items.length; i++) {
    if (items[i] && String(items[i].id) === id) return true;
  }
  const priv = Array.isArray(doc.priv) ? doc.priv : [];
  for (let i = 0; i < priv.length; i++) {
    if (priv[i] && String(priv[i].id) === id) return true;
  }
  return false;
}

/** 剪枝 hitAt（{key: 时间戳}）—— 只留 60s 内的条目，防 map 无限膨胀 */
function pruneHitAt(src, now) {
  const out = {};
  if (src && typeof src === 'object') {
    Object.keys(src).forEach(function (k) {
      const v = Number(src[k]);
      if (isFinite(v) && now - v < HIT_WINDOW_MS) out[k] = v;
    });
  }
  return out;
}

/** 剪枝 hitIp（{ip: [windowStartMs, count]}）—— 同上，只留 60s 内的桶 */
function pruneHitIp(src, now) {
  const out = {};
  if (src && typeof src === 'object') {
    Object.keys(src).forEach(function (k) {
      const v = src[k];
      if (Array.isArray(v)) {
        const t0 = Number(v[0]), n = Number(v[1]);
        if (isFinite(t0) && isFinite(n) && now - t0 < HIT_WINDOW_MS) out[k] = [t0, n];
      }
    });
  }
  return out;
}

/**
 * POST /people/hit —— 访客热度计数（view / like）
 * ---------------------------------------------------------
 * 🔴 本后端第一条**免 token**且**会写库**的路径（其余写路径第一句都是 authOf）。
 *    安全边界全在这里兜：kind 白名单 / id 长度 / 每 IP 每分钟 60 次闸 /
 *    同 IP+kind+目标 60s 窗口去重 / id 必须真实存在（否则静默忽略，不报错、不泄露存在性）。
 * 🔴 写计数只走 `views.<id>` / `likes.<id>` 的原子自增，**绝不推进 rev、不动 items**
 *    —— 否则管理员每次提交都会撞 409 REV_MISMATCH（与 res 下载计数同一铁律）。
 *
 * ⚠️ 已知局限（别假装它是原子的）：hitAt / hitIp 是「读-改-写」，不是原子操作。
 *    两个并发 hit 可能互相覆盖对方的条目，导致偶发漏去重 / 漏计数。个人博客量级下
 *    这个代价可以接受，换来的是**跨实例可靠** —— 相比之下之前的模块级 Map 实测
 *    6 对相同请求里漏了 3 对。
 * ⚠️ MongoDB 字段名不允许含 `.`，所以 hitAt 的 key 与 hitIp 的 ip 一律把 `.` 换成 `_`
 *    （真实 IP 全是点；去重 key 里的写真路径 photo 也带点）。
 */
async function routePeopleHit(event, headers) {
  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const kind = String(body.kind || '').trim();
  if (kind !== 'view' && kind !== 'like') return fail(400, 'kind 必须是 view 或 like');

  const id = String(body.id || '').trim().slice(0, 64);
  if (!id) return fail(400, '缺少 id');

  const photo = String(body.photo || '').slice(0, 200);   // 仅参与去重 key，顺带防超长 map key

  const ip = clientIp(event, headers) || 'unknown';
  const now = Date.now();

  // 需要 doc 来读/写持久化的窗口状态（hitAt / hitIp）
  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PEOPLE_KEY); } catch (e) { doc = null; }

  const ipField = ip.replace(/\./g, '_');                 // Mongo 字段名不能含 .

  // ① 请求总量闸（宽松，300/分）：**覆盖所有到达本路由的请求**，包括去重命中与不存在的 id。
  //    它的自增必须在**每一条返回路径**上持久化，否则又会退化成"桶永远停在原值"。
  const reqKeep = pruneHitIp(doc && doc.hitReq, now);      // 与 hitIp 同构，复用同一个剪枝函数
  const rbk = reqKeep[ipField];
  if (!Array.isArray(rbk) || now - Number(rbk[0]) > HIT_WINDOW_MS) {
    reqKeep[ipField] = [now, 1];
  } else if (Number(rbk[1]) >= HIT_REQ_MAX) {
    return fail(429, '太频繁了，稍后再试', { retryAfterMs: Math.max(0, Number(rbk[0]) + HIT_WINDOW_MS - now) });
  } else {
    reqKeep[ipField] = [Number(rbk[0]), Number(rbk[1]) + 1];
  }
  /** 把请求闸的自增落库（早返回路径专用；正常路径会和计数一起写） */
  async function persistReqOnly() {
    try {
      const _ = db.command;
      await db.collection(MEDIA_COLL).doc(PEOPLE_KEY).update({ hitReq: _.set(reqKeep) });
    } catch (e) { /* 限流状态写失败不该影响主流程 */ }
  }

  // ② 有效计数闸（60/分）：只管真正会写库的那条路径（状态持久化在 doc.hitIp）
  const ipKeep = pruneHitIp(doc && doc.hitIp, now);
  const bkt = ipKeep[ipField];
  if (!Array.isArray(bkt) || now - Number(bkt[0]) > HIT_WINDOW_MS) {
    ipKeep[ipField] = [now, 1];
  } else if (Number(bkt[1]) >= HIT_IP_MAX) {
    return fail(429, '太频繁了，稍后再试', { retryAfterMs: Math.max(0, Number(bkt[0]) + HIT_WINDOW_MS - now) });
  } else {
    ipKeep[ipField] = [Number(bkt[0]), Number(bkt[1]) + 1];
  }

  // 窗口去重：同 IP + kind + 目标（+ photo）60s 内只算一次。状态持久化在 doc.hitAt
  const key = (ip + '|' + kind + '|' + id + '|' + photo).replace(/\./g, '_');
  const atKeep = pruneHitAt(doc && doc.hitAt, now);
  if (atKeep[key] !== undefined) {                    // 去重命中：不计数，但**请求闸要落库**
    await persistReqOnly();
    return ok({ id: id, kind: kind, deduped: true });
  }

  // id 必须真实存在（公开或私密）；不存在则静默忽略，不报错、不泄露存在性
  if (!peopleHasId(doc, id)) {                        // id 不存在：静默忽略，同样要让请求闸生效
    await persistReqOnly();
    return ok({ id: id, kind: kind, deduped: false, ignored: true });
  }

  atKeep[key] = now;

  // 一次性写入：计数自增 + 两个窗口状态；绝不动 rev、不动 items
  // 🔴 hitAt / hitIp 必须用 _.set() 而不是直接赋纯对象！
  //    CloudBase 的 update({obj}) 对嵌套纯对象是**按点号路径合并**（只 set 不删），
  //    直接赋值会让剪枝彻底失效、map 无限膨胀（实测：写一次后 10 条过期条目一条没删）。
  //    _.set(v) 才会把整个字段替换成 v（官方文档：'能够指定字段等于一个对象'）。
  try {
    const _ = db.command;
    const upd = {};
    upd[(kind === 'like' ? 'likes.' : 'views.') + id] = _.inc(1);
    upd.hitAt = _.set(atKeep);
    upd.hitIp = _.set(ipKeep);
    upd.hitReq = _.set(reqKeep);          // 请求闸的自增（正常路径与计数一次写完）
    await db.collection(MEDIA_COLL).doc(PEOPLE_KEY).update(upd);
  } catch (e) {
    return fail(500, '计数失败：' + ((e && e.message) || e));
  }

  return ok({ id: id, kind: kind, deduped: false });
}

/** POST /people/sign —— 私密写真按需签临时链接（只有解锁后才会调） */
/* =========================================================
 * /people/photodel —— 真正删除云存储里的照片对象（2026-10-01 新增）
 *
 * 为什么原来没有删除路由：删对象不可逆，不想在公网上留入口。
 * 但「只摘清单、文件永远留着」的代价是桶里攒孤儿，而清孤儿只能靠一个
 * 「桶里有、清单没引用就删」的批处理脚本 —— 那个判据有**消除不掉的盲区**：
 * 私密人物的写真路径存在密文里，脚本读不到，于是会把他**还在用**的文件判成孤儿。
 * 2026-10-01 实测误报过一次（把 people/pub/p2/ 下 4 个还在用的文件列进了删除清单）。
 *
 * 所以改成：管理员在页面上主动删某一张时，就真删它。五道护栏：
 *   ① 必须带 token（authOf）—— 未解锁的人删不了
 *   ② 路径必须在 people/ 前缀下（peoplePathOk）
 *   ③ 路径形态必须是 people/(pub|priv)/<personId>/<文件名>，且那个 personId 真实存在，
 *      且请求里的 personId 与路径里的必须一致
 *      → 接口在结构上摸不到本数据集以外的任何对象（例如 res/ 的下载文件）
 *   ④ **仍被引用就不删**：若该 path 还被 items 里任何条目引用（重复引用的产物），
 *      删掉会连带弄坏另一条 → 跳过，返回 skipped
 *   ⑤ 缩略图 xxx.bin → xxx.t.bin 由后端推导，一起删
 *
 * ⚠️ 调用顺序由前端保证：**先摘清单（/people/ops 成功）再调本接口**。
 *    反过来（先删对象）一旦摘清单失败，清单就会指向不存在的文件 → 破图。
 *    按现在的顺序，最坏结果只是留个孤儿（无害）。
 * ========================================================= */
const PEOPLE_DEL_MAX = 50;
const PEOPLE_PHOTO_RE = /^people\/(pub|priv)\/([A-Za-z0-9_\-]{1,32})\/[A-Za-z0-9._\-]{1,64}$/;

async function routePeoplePhotoDel(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const personId = String(body.personId || '').trim();
  if (!personId) return fail(400, '缺少 personId');
  let paths = Array.isArray(body.paths) ? body.paths : (body.path ? [body.path] : []);
  paths = paths.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
  if (!paths.length) return fail(400, '缺少 paths');
  if (paths.length > PEOPLE_DEL_MAX) return fail(400, '单次最多删 ' + PEOPLE_DEL_MAX + ' 个文件');

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PEOPLE_KEY); } catch (e) { doc = null; }
  if (!doc) return fail(500, '读不到 people 数据集');
  if (!peopleHasId(doc, personId)) return fail(400, '没有这个人物：' + personId);

  // 「仍被清单引用」的路径集合。
  // 只扫 items —— 私密人物的引用在密文里读不到，但那种情况由 personId 一致性和 ① 的 token 兜底。
  // ⚠️ 用 Object.create(null)：路径里可能带 `__proto__` 这类片段，普通对象会让判断静默失效。
  const stillRef = Object.create(null);
  const items = Array.isArray(doc.items) ? doc.items : [];
  items.forEach(function (p) {
    (p && Array.isArray(p.photos) ? p.photos : []).forEach(function (ph) {
      /* ⚠️ **主图和缩略图都要收**。
         以前只收 `ph.path`，于是：传缩略图路径来删时，它「没被引用」→ 真删了缩略图，
         而那条记录里 `thumbPath` 仍指向它 → **悬空引用 → 前端破图**。
         实测：一次请求 deleted:2，而条目里的 thumbPath 已经指向不存在的对象。
         收进来之后，同一张缩略图被两条记录共用时也不会被误删 —— 代价只是可能留个孤儿缩略图（无害）。 */
      const k = ph && ph.path ? String(ph.path) : '';
      if (k) stillRef[k] = true;
      const t = ph && ph.thumbPath ? String(ph.thumbPath) : '';
      if (t) stillRef[t] = true;
    });
  });

  const toDelete = [], skipped = [], rejected = [];
  paths.forEach(function (p) {
    if (!peoplePathOk(p)) { rejected.push({ path: p, why: '路径不合法（必须在 people/ 下）' }); return; }
    const m = PEOPLE_PHOTO_RE.exec(p);
    if (!m) { rejected.push({ path: p, why: '路径形态不对（应为 people/pub|priv/<人物id>/<文件名>）' }); return; }
    if (m[2] !== personId) { rejected.push({ path: p, why: '这张照片不属于 ' + personId }); return; }
    if (stillRef[p]) { skipped.push({ path: p, why: '仍被清单里的条目引用，删了会连带破图' }); return; }
    toDelete.push(p);
    if (/\.bin$/.test(p)) toDelete.push(p.replace(/\.bin$/, '.t.bin'));   // ⑤ 缩略图一起删
  });

  const uniq = Array.from(new Set(toDelete));
  let deleted = 0;
  const failed = [];
  for (let i = 0; i < uniq.length; i += PEOPLE_DEL_MAX) {
    const slice = uniq.slice(i, i + PEOPLE_DEL_MAX);
    try {
      await app.deleteFile({ fileList: slice.map(resFileId) });
      // deleteFile 对「本来就不存在」的文件也算成功（幂等），所以按请求数计
      deleted += slice.length;
    } catch (e) {
      slice.forEach(function (x) { failed.push({ path: x, why: String((e && e.message) || e) }); });
    }
  }

  return ok({ deleted: deleted, requested: paths.length, skipped: skipped, rejected: rejected, failed: failed });
}

async function routePeopleSign(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const rawPaths = Array.isArray(body.paths) ? body.paths : [];
  if (!rawPaths.length) return fail(400, '缺少 paths');
  if (rawPaths.length > PEOPLE_SIGN_BATCH) return fail(400, '单次最多签 ' + PEOPLE_SIGN_BATCH + ' 个');

  const clean = [];
  for (let i = 0; i < rawPaths.length; i++) {
    const p = String(rawPaths[i] || '');
    // 2026-10-01 放开允许 people/pub/：
    //   私密人物（整条在 doc.priv 密文块里）的**公开写真**也在密文里，而批量签名只扫 doc.items、
    //   后端根本看不见它们 → 管理员解锁后满屏破图。必须让前端能单独来签。
    //   安全性不变：这条路由本来就要 token（上面已校验），且 peoplePathOk 仍限制在 people/ 前缀内。
    if (!peoplePathOk(p) || (p.indexOf(PEOPLE_PUB_PREFIX) !== 0 && p.indexOf(PEOPLE_PRIV_PREFIX) !== 0)) {
      return fail(400, '路径必须在 people/ 写真前缀下：' + p);
    }
    clean.push(p);
  }

  const map = await peopleBatchSign(clean, PEOPLE_PRIV_TTL);
  return ok({
    urls: clean.map(function (p) { return { path: p, url: map[p] || '' }; }),
    expiresIn: PEOPLE_PRIV_TTL
  });
}

/** POST /people/uploadurl —— 签写真上传凭证（前端直传云存储，不走云函数） */
async function routePeopleUploadUrl(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const name = String(body.name || '').trim();
  const scope = String(body.scope || 'priv').trim();
  const size = Number(body.size) || 0;

  if (!name) return fail(400, '缺少文件名');
  if (!PEOPLE_NAME_RE.test(name)) return fail(400, '文件名只允许字母、数字、点、下划线、连字符（可含子目录）');
  if (scope !== 'pub' && scope !== 'priv') return fail(400, 'scope 必须是 pub 或 priv');
  if (size > PEOPLE_MAX_UPLOAD) return fail(413, '图片 ' + (size / 1048576).toFixed(1) + ' MB 超过 20 MB 上限');

  const cloudPath = (scope === 'pub' ? PEOPLE_PUB_PREFIX : PEOPLE_PRIV_PREFIX) + name;
  if (!peoplePathOk(cloudPath)) return fail(400, '存储路径非法：' + cloudPath);

  let m = null;
  try { m = await app.getUploadMetadata({ cloudPath: cloudPath }); }
  catch (e) { return fail(502, '获取上传凭证失败：' + ((e && e.message) || e)); }

  const d = (m && m.data) ? m.data : null;
  if (!d || !d.url || !d.authorization) return fail(502, '获取上传凭证失败：' + ((m && m.message) || 'unknown'));

  return ok({
    cloudPath: cloudPath,
    uploadUrl: d.url,
    authorization: d.authorization,
    token: d.token || '',
    cosFileId: d.cosFileId || '',
    fileId: d.fileId || '',
    maxBytes: PEOPLE_MAX_UPLOAD
  });
}

/* =========================================================
 * 照片墙（/photos）路由实现
 * ---------------------------------------------------------
 * 与 res / people 共用同一个私有桶，但**前缀独立**为 photos/：
 *   photos/<cat>/<名字>.<ext>      原图，cat ∈ photo（摄影）| group（合影）| draw（绘画）| game（游戏截图）| ai（AI制图）
 *                                  （2026-12-18 起原 art「创作」拆成 draw/game/ai；art 是历史分类——
 *                                   老照片只改了 cat 元数据、path 仍在 photos/art/ 下，删除校验仍需认它）
 *
 * 与另外两个存储模块的区别（这是它能大幅简化的原因）：
 *   1. **全公开，没有 priv 维度** —— 不加密、不需要 secrets.js、也不做任何脱敏
 *   2. **不需要单独的缩略图对象** —— 云存储的「图片基础处理」默认开启，
 *      前端在签名 URL 后追加 `&imageMogr2/thumbnail/<W>x` 即可拿到各档缩略。
 *      （people 的写真因为加过混淆头才必须上传时另行生成缩略图，这里没有那层限制）
 *   3. 桶是**私有读**（实测：匿名 GET → 403），所以「公开」是靠 /photos/list 时
 *      批量签 24h 临时链接实现的，**不是真·公开直链** ——
 *      分享出去的图片链接次日失效。要真·公开直链只能把桶改成公有读，
 *      而那会让 res/ 的付费资源与 people/priv/ 的私密写真一起裸奔，绝不可取。
 * ========================================================= */
const PHOTOS_PREFIX = 'photos/';
const PHOTOS_CATS = ['photo', 'group', 'art', 'draw', 'game', 'ai'];
const PHOTOS_URL_TTL = 24 * 3600;              // 24h（getTempFileURL 的 maxAge 上限）
const PHOTOS_CACHE_MS = 5 * 60 * 1000;         // 签名结果实例级缓存，避免每次访问都签一轮
const PHOTOS_MAX_UPLOAD = 20 * 1024 * 1024;    // 单张上限 20 MB
const PHOTOS_DEL_MAX = 50;                     // 单次最多删的文件数
// 上传文件名：允许子目录（如 photo/00001.jpg），按分类分目录，避免几十上百张平铺一层
const PHOTOS_NAME_RE = /^[A-Za-z0-9._\-]{1,64}(\/[A-Za-z0-9._\-]{1,64}){0,3}$/;
// 删除时的路径形态：必须恰好是 photos/<cat>/<文件名>（比上传更严，不给多级子目录留口子）
const PHOTOS_PHOTO_RE = /^photos\/([A-Za-z0-9_\-]+)\/([A-Za-z0-9._\-]{1,100})$/;

let photosPubCache = { key: '', at: 0, map: {} };   // { 路径串指纹, 时间, {path: url} }

/** 照片路径校验：必须在 photos/ 之下，且不含越权 / 歧义片段 */
function photosPathOk(path) {
  const p = String(path || '');
  if (p.indexOf(PHOTOS_PREFIX) !== 0) return false;
  if (!RES_PATH_RE.test(p)) return false;
  if (p.indexOf('..') !== -1 || p.indexOf('//') !== -1) return false;
  return true;
}

/** 收集所有需要签名的路径（照片墙每个条目只有一个 path，没有缩略图对象） */
function photosPaths(items) {
  const out = [];
  (Array.isArray(items) ? items : []).forEach(function (it) {
    if (it && it.path && String(it.path).indexOf(PHOTOS_PREFIX) === 0) out.push(String(it.path));
  });
  return out;
}

/**
 * GET /photos/list —— 全公开，不做脱敏；只给每个 path 附一个 24h 签名 URL。
 * 输出结构与 routeList 保持同构（priv 恒为空），前端可以用同一套解析。
 */
async function routePhotosList(event, headers) {
  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PHOTOS_KEY); } catch (e) { doc = null; }

  const items = (doc && Array.isArray(doc.items)) ? doc.items : [];
  const paths = photosPaths(items);

  let signMap = {};
  if (paths.length) {
    const cacheKey = paths.join('|');
    const now = Date.now();
    if (photosPubCache.key === cacheKey && now - photosPubCache.at < PHOTOS_CACHE_MS) {
      signMap = photosPubCache.map;
    } else {
      // 复用 people 的批量签名器（纯函数：paths → {path: tempFileURL}，分批 + 漏签静默跳过）
      signMap = await peopleBatchSign(paths, PHOTOS_URL_TTL);
      photosPubCache = { key: cacheKey, at: now, map: signMap };
    }
  }

  const outItems = items.map(function (it) {
    if (!it || typeof it !== 'object') return it;
    const c = Object.assign({}, it);
    /* 🔴 path 必须随行下发：前端保存是「整条覆盖」，只给 url 会把 path 抹掉，
       下次读取时后端就没有可签的对象了 → 照片静默消失（people 踩过这个真事故）。 */
    if (c.path && signMap[c.path]) c.url = signMap[c.path];
    return c;
  });

  return ok({
    type: PHOTOS_KEY,
    items: outItems,
    count: outItems.length,
    // 与 routeList 同构的四个字段，让前端不必写分支
    priv: [], privCount: 0, kdf: null, privateLocked: false,
    rev: (doc && Number(doc.rev)) || 0,
    updatedAt: (doc && doc.updatedAt) || null,
    exists: !!doc
  });
}

/** POST /photos/uploadurl —— 签上传凭证（前端 XHR PUT 直传，不走云函数，否则大图会撞 100KB 上限） */
async function routePhotosUploadUrl(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  const name = String(body.name || '').trim();
  const size = Number(body.size) || 0;
  if (!name) return fail(400, '缺少文件名');
  if (!PHOTOS_NAME_RE.test(name)) return fail(400, '文件名只允许字母、数字、点、下划线、连字符（可含一级子目录）');
  if (size > PHOTOS_MAX_UPLOAD) return fail(413, '图片 ' + (size / 1048576).toFixed(1) + ' MB 超过 20 MB 上限');

  const cloudPath = PHOTOS_PREFIX + name;
  if (!photosPathOk(cloudPath)) return fail(400, '存储路径非法：' + cloudPath);

  let m = null;
  try { m = await app.getUploadMetadata({ cloudPath: cloudPath }); }
  catch (e) { return fail(502, '获取上传凭证失败：' + ((e && e.message) || e)); }

  const d = (m && m.data) ? m.data : null;
  if (!d || !d.url || !d.authorization) return fail(502, '获取上传凭证失败：' + ((m && m.message) || 'unknown'));

  return ok({
    cloudPath: cloudPath,
    uploadUrl: d.url,
    authorization: d.authorization,
    token: d.token || '',
    cosFileId: d.cosFileId || '',
    fileId: d.fileId || '',
    maxBytes: PHOTOS_MAX_UPLOAD
  });
}

/**
 * POST /photos/photodel —— 真删云存储里的照片（要 token）。
 * 无 personId 这一层（照片墙没有"归属实体"），护栏相应简化为三道：
 *   ① 必须 token ② 路径必须在 photos/ 下且形态为 photos/<cat>/<文件> 且 cat 在白名单
 *   ③ **仍被清单引用 → 跳过不删**（防重复引用时连环破图）
 * ⚠️ 调用顺序由前端保证：先摘清单（/photos/ops 成功）再删对象。反过来会破图。
 * ⚠️ 照片墙没有独立缩略图对象（缩略走 imageMogr2 动态生成），所以不必推导 .t. 一起删。
 */
async function routePhotosPhotoDel(event, headers) {
  const a = await authOf(headers);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');

  let body;
  try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }

  let paths = Array.isArray(body.paths) ? body.paths : (body.path ? [body.path] : []);
  paths = paths.map(function (x) { return String(x || '').trim(); }).filter(Boolean);
  if (!paths.length) return fail(400, '缺少 paths');
  if (paths.length > PHOTOS_DEL_MAX) return fail(400, '单次最多删 ' + PHOTOS_DEL_MAX + ' 个文件');

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PHOTOS_KEY); } catch (e) { doc = null; }
  if (!doc) return fail(500, '读不到 photos 数据集，拒绝删除');

  // 「仍被清单引用」的路径集合。用原型干净的字典 —— 路径里可能带 __proto__ 这类片段。
  const stillRef = Object.create(null);
  (Array.isArray(doc.items) ? doc.items : []).forEach(function (it) {
    const k = it && it.path ? String(it.path) : '';
    if (k) stillRef[k] = true;
  });

  const toDelete = [], skipped = [], rejected = [];
  paths.forEach(function (p) {
    if (!photosPathOk(p)) { rejected.push({ path: p, why: '路径不合法（必须在 photos/ 下）' }); return; }
    const m = PHOTOS_PHOTO_RE.exec(p);
    if (!m) { rejected.push({ path: p, why: '路径形态不对（应为 photos/<分类>/<文件名>）' }); return; }
    if (PHOTOS_CATS.indexOf(m[1]) === -1) { rejected.push({ path: p, why: '未知分类：' + m[1] }); return; }
    if (stillRef[p]) { skipped.push({ path: p, why: '仍被清单里的条目引用，删了会破图' }); return; }
    toDelete.push(p);
  });

  const uniq = Array.from(new Set(toDelete));
  let deleted = 0;
  const failed = [];
  for (let i = 0; i < uniq.length; i += PHOTOS_DEL_MAX) {
    const slice = uniq.slice(i, i + PHOTOS_DEL_MAX);
    try {
      await app.deleteFile({ fileList: slice.map(resFileId) });
      // deleteFile 对「本来就不存在」的文件也算成功（幂等），所以按请求数计
      deleted += slice.length;
    } catch (e) {
      slice.forEach(function (x) { failed.push({ path: x, why: String((e && e.message) || e) }); });
    }
  }

  return ok({ deleted: deleted, requested: paths.length, skipped: skipped, rejected: rejected, failed: failed });
}

/* =========================================================
 * 入口
 * ========================================================= */
/* 路由分发（原 exports.main 的**全部逻辑**，只改了函数名，一行未动）——
   ⚠️ 把入口拆成「分发 + 出口」两层，是为了给下面那个统一的 gzip 出口让位：
      resp() 有几十个调用点散在各 routeXxx 里，逐个传 Accept-Encoding 既啰嗦又必漏；
      收口到 exports.main 一处，只要一个 if。 */

/* =========================================================
 * AI 只读接口（/ai/*）—— 2026-10-16 加（M4，需求文档第 84 条）
 * ---------------------------------------------------------
 * ⚠️ 路径写法：网关已剥掉 `/api` 前缀（见文件头注释），
 *    所以这里注册的是 `/ai`、`/ai/timelog`…，
 *    而**用户要贴进提示词的完整地址是 `https://<host>/api/ai?token=…`**。
 *    两者差一个 `/api`，别搞混（目录里会直接给出绝对地址，AI 不用自己拼）。
 *
 * 目的：让「一段提示词复制到任何 AI 都能用」成为现实 ——
 *   把地址写进提示词（白守日记 / WorkBuddy / 任何能联网的 AI），
 *   AI 自己 GET 第 0 层目录，再按需往下钻。
 *
 * 为什么不是 MCP：MCP 配在**客户端配置层**（换个 AI 要重配、白守日记这类不支持，
 *   而且它的强项是「让 AI 操作东西」）。这里要的是「只读 + 与客户端无关」——
 *   那正好是纯 HTTP 的强项。将来真想要 MCP，可以在同一批接口上加个适配层，
 *   一份数据两种出口，不冲突。
 *
 * 三层「由粗到细」（AI 上下文有限，绝不能「给个地址就一次全拉」）：
 *   GET /api/ai                       第 0 层：有哪些数据集、多大、能怎么切
 *   GET /api/ai/timelog               第 1 层：该数据集概览（不带明细）
 *   GET /api/ai/timelog?from=&to=     第 2 层：具体数据（按需切）
 *
 * ---------------------------------------------------------
 * ★ 安全模型（本模块唯一需要小心的地方）
 * ---------------------------------------------------------
 * token 要写进提示词 → 提示词要发给 AI 厂商 → **这个 token 等于半公开**。
 * 所以它被刻意限制成「只读 + 只能读 /api/ai/* + 可一键吊销」：
 *   ① **绝不复用 /auth/login 的 HMAC token** —— 那个带读写权，
 *      泄了别人能改追星档案 / 照片墙 / 地图。
 *   ② 只接受 GET（方法在 ROUTE_TABLE 里写死）→ 写方法一律 405。
 *      这不是防君子，是让「AI 手滑写了什么」在结构上不可能发生。
 *   ③ token 明文存在 tl_readtoken/ai —— **换掉那一个字符串 = 旧地址全部作废**。
 *      「泄露了按一下全废」比「拆成 8 个 token 再查哪个漏了」实用得多。
 *   ④ **不做「无 token 也能读一部分」** —— 半开放的规则最容易写成漏洞。
 *      要么全通，要么 401。
 *   ⑤ 关掉某个数据集靠 tl_meta/aiDisabled（字符串数组），**在服务端生效**，不靠 AI 自觉。
 *
 * ⚠️ 为什么允许把 token 放在 query 里：因为要写进提示词，
 *    **不能要求 AI 自定义请求头**（很多对话式 AI 根本发不了 header）。
 *    这是刻意的降级（token 会进访问日志），代价由上面 4 条兜底。
 *
 * ---------------------------------------------------------
 * ★ 口径必须与 App 的 StatsCalc 一致
 * ---------------------------------------------------------
 *   占比分母 = 已记录 + 未记录 = 到此刻（历史日 = 1440），**不是恒 1440**；
 *   「还没到」的时间不算未记录（对未来的天，cut = 0，一条都不铺）。
 *
 *   为此 tl_days 里**存显式的空白段**（g:1），保证每天恒 1440 ——
 *   空白**不在读的时候重算**，否则全站就有了第二个「空白怎么算」的定义处
 *   （App 侧的 Density.gapRanges 才是唯一权威）。这条是拿真金白银换来的教训。
 *
 * ⚠️ 还有一个极易搞错的区别：**「某天没文档」≠「那天未记录」**。
 *   前者是「还没上云 / 没数据」，后者是「我那天真的没记」。
 *   混在一起，AI 会说出「你 2024 年整年都没记录」这种完全错误的结论。
 *   → 本模块一律把没文档的天单独统计成 daysWithoutData，**且不计入分母**。
 * ========================================================= */
const TL_DAYS_COLL = 'tl_days';         // 一天一文档，_id = 'YYYY-MM-DD'
const TL_META_COLL = 'tl_meta';         // 单文档 'meta'：事项/分类字典 + 同步游标 + aiDisabled
const AI_TOKEN_COLL = 'tl_readtoken';   // 单文档 'ai'：只读 token（明文）
const AI_TOKEN_DOC = 'ai';
/* App 上传专用的写 token（2026-10-17 加，M4-B）。
   ★ 为什么**必须**与只读 token 分开：只读 token 要写进提示词交给外部 AI，
     等于半公开；一旦它同时具备写权，拿到提示词的人就能改用户的账本。
     两条 token 分表存放，吊销互不影响。 */
const TL_WRITETOKEN_COLL = 'tl_writetoken';   // 单文档 'app'：App 上传专用 token
const TL_WRITETOKEN_DOC = 'app';
/* 事项台的写 token（2026-10-28 加，P0）。
   ★ 为什么再开一张表、不复用 tl_writetoken/app：
     timelog 的写 token 只能写时间日志；事项台的写 token 只能写待办。
     泄漏一个丢一半，不是丢全部。吊销也各管各的 —— 换待办的 token
     不该逼着用户重新配一次手机 App。 */
const TODO_WRITETOKEN_COLL = 'todo_writetoken';   // 单文档 'ai'：AI 写待办专用 token
const TODO_WRITETOKEN_DOC = 'ai';
/* 学习库写 token（2026-11-27 加）：MCP 回写复习结果 / AI 就地建题。
   ★ 独立一张表而不是复用 todo_writetoken —— 两把钥匙分开，吊销互不影响。
     合成一把的话，「我撤了 AI 改我日程的权限」会顺手把「AI 记生词」也关掉，
     而这两件事的信任程度根本不同：一个会改你的日程，一个只是记一笔。 */
const LEARN_WRITETOKEN_COLL = 'learn_writetoken';
const LEARN_WRITETOKEN_DOC = 'ai';
/* 思想集写 token（2026-12-04 加）：AI 往思想集里写条目 / 改正文 / 连关系。
   ★ 同样独立一张表。这把钥匙的特殊之处：它**写不进「已定」** ——
     那句限制在 thoughts.js 的 applyWrite 里，不在 token 层，
     因为 token 只回答「你是谁」，不回答「你能写成什么样」。 */
const TH_WRITETOKEN_COLL = 'th_writetoken';
const TH_WRITETOKEN_DOC = 'ai';
const TL_SYNC_MAX_DAYS = 60;            // 单次最多传 60 天（一天几 KB，60 天正好压住 100KB 请求体上限）
const TL_SYNC_MAX_SEGS = 3000;          // 单天段数上限 —— 正常一天几十段，3000 是防炸而不是限制
/* 末条 b 允许比服务端算出的 cut 大多少分钟。
   App 的钟可能比服务端快一点，差 1~2 分钟属正常；给 5 分钟容差，
   是为了不让「上传时刚好跨过一分钟」这种时序抖动变成一次失败。 */
const TL_SYNC_CUT_TOLERANCE = 5;
const TL_MIN_PER_DAY = 1440;
const AI_MAX_DAYS = 400;                // 明细上限（防上下文爆炸）
/* ⚠️ 聚合必须给一个**大得多**的上限：按月的输出只有几十行，
   但「全区间按月看一眼」是极自然的用法（实测：652 天会被 400 的闸拦掉，
   而那只是个 26 行的表）。闸要卡的是**输出规模**，不是**读取规模**。 */
const AI_MAX_DAYS_SUMMARY = 1500;
const TL_PAGE = 1000;                   // ⚠️ CloudBase 服务端 limit 上限就是 1000，超过要分页
const AI_DEF_DAYS = 7;
const AI_BRIEF_DAYS_MAX = 90;
const AI_TOKEN_MIN_LEN = 24;
const SH_TZ_OFFSET_MIN = 8 * 60;        // Asia/Shanghai（云函数跑在 UTC，必须显式换算）

/* 数据集注册表 —— ★ 加新数据集**只改这张表**，不用改协议、不用改 AI 的提示词。
   每个数据集自己声明「能怎么切」（params / summaryBy）和「怎么用」（examples），
   AI 读第 0 层目录就能自己上手。
   ★ endpoint 一律**相对于 apiRoot**（= `https://<host>/api`）——
     这样目录里能把它拼成绝对地址，AI 不用猜 host、也不用猜前缀。
   `public: true` = 本来就存在的公开接口（不含 /api/ai），不需要 token。 */
const AI_DATASETS = [
  {
    key: 'timelog', title: '时间日志', mode: 'range', viaAi: true,
    endpoint: '/ai/timelog',
    /* ★ card（2026-11-11）：瘦目录（?brief=1）用的一句话用途，**只写「能回答什么问题」**，
       不写细则。细则一律留在 what / note / limits 里，只在完整目录里出现。
       加新数据集时记得补这条 —— 不补也不会崩（会自动截 what 的第一句），但会变糙。 */
    card: '用户每天的时间去向，回答「那天时间花在哪了」',
    what: '用户每天的时间记录。一天恒 1440 分钟；没记的部分是「未记录」空白（不代表没发生，只代表当时没记）。',
    params: ['from', 'to', 'summary', 'format'],
    summaryBy: ['day', 'month', 'year', 'item', 'category'],
    limits: { detailDays: AI_MAX_DAYS, summaryDays: AI_MAX_DAYS_SUMMARY, briefDays: AI_BRIEF_DAYS_MAX },
    examples: [
      '/ai/timelog?summary=month&from=2026-09-01',
      '/ai/timelog?summary=item&from=2026-10-01&to=2026-10-15&format=md',
      '/ai/timelog?from=2026-10-13&to=2026-10-15&format=md'
    ]
  },
  {
    key: 'voicelog', title: '语音记录', mode: 'range', viaAi: true,
    endpoint: '/ai/voicelog',
    /* ★ 2026-11-07 起**不再用独立 token**，与本目录其它数据集共用站点只读 token。
       原因：分开的话，AI 从本目录拿到的地址必然 401，必须由人再手工补一份 token
       才能读；而它并没有带来真实隔离（这个 token 本来就只给用户自己的 AI，
       且数据集在这里一列出，存在性就已公开）。vl.js 侧同时兼容旧的 vl_readtoken。
       不要再给这一条加回 ownToken —— 那会让外部 AI 又一次读不到。 */
    card: '手机上被动录到的日常对话文字，回答「那天周围都说了些什么」',
    what: '用户用手机持续监听、自动只录「有人说话」的片段，事后在端侧转写成的对话文字。' +
      '**只有文字，没有音频**（音频永不离开手机）。注意它记录的是被动听来的日常对话，' +
      '不是主动写的内容：可能有闲聊与重复，也可能漏录（静音、通话、关机期间为空）。',
    params: ['days', 'date', 'from', 'to', 'mode', 'sid', 'q', 'ctx', 'after', 'format'],
    limits: { detailDays: 30, sessionsPerRead: 200, overviewDays: 400, overviewSessions: 1200 },
    size: { hint: '规模随使用增长。先读目录（不带参数）看覆盖与体量，别一上来就拉一个月明细。' },
    examples: [
      '/ai/voicelog',
      '/ai/voicelog?date=2026-11-07&mode=index',
      '/ai/voicelog?date=2026-11-07&format=md',
      '/ai/voicelog?q=装修&from=2026-11-01&to=2026-11-07&format=md'
    ],
    note: '分四层读：不带参数=目录（哪些天有内容）→ ?date=&mode=index=当天有哪几轮 → ' +
      '?date= / ?sid= =正文 → ?q=关键词=跨天检索。明细单次最多 200 轮，' +
      '超出时返回值里的 nextUrl 就是「下一段该抓的地址」，直接跟随即可。'
  },
  {
    key: 'chat', title: '聊天记录', mode: 'range', viaAi: true,
    endpoint: '/ai/chat',
    /* ★ 这条**默认返回 Markdown**，加 &format=json 才是 JSON —— 与目录里别的数据集相反。
       别以为它坏了：它唯一的读者是 AI，md 比 JSON 省 40~60% token。 */
    card: '微信转存的对话片段，回答「那天我说了什么话」',
    what: '用户的微信聊天与随手笔记。数据是他自己从微信里「合并转发」给 clawbot 的，' +
      '所以**只包含他主动存下来的片段，不是全量聊天史** —— 没有的日期不代表那天没聊，只代表没存。' +
      '群聊的会话名直接写成「群聊 · 甲、乙、丙」（按码位排序的说话人名），' +
      '会话名里出现人名就说明这几个人的话都在这一条里，不用去猜是哪个群、群名是什么。' +
      '⚠️ 聊天记录是**用户本人视角的转述片段**：他可以只截对自己有用的几句，' +
      '也可能整段转发别人的对话。当作「他关注的对话」，不是「客观完整的对话记录」。',
    params: ['talker', 'from', 'to', 'q', 'talkers', 'mode', 'limit', 'offset', 'format'],
    limits: { dirDays: 366, dirMaxRows: 20000, bodyMax: 500, searchMax: 100, timelineDays: 31 },
    size: {
      hint: '规模随用户转发的频率增长。**永远先读目录**（不带 talker）看有哪些天、哪些会话、各多少条，' +
        '再决定读哪一段正文；不要一上来就拉正文。'
    },
    examples: [
      '/ai/chat',
      '/ai/chat?from=2026-11-01&to=2026-11-11',
      '/ai/chat?talkers=1',
      '/ai/chat?mode=timeline&from=2026-11-11&to=2026-11-11',
      '/ai/chat?talker=Citera&format=json',
      '/ai/chat?q=糯米&from=2026-10-01&to=2026-11-11'
    ],
    note: '三种读法，按需要选，别用错层级：' +
      '① **目录**（不给 talker）= 按天列出每个会话的条数、起止时间、尾句 —— 回答「今天/这周我和谁聊了」；' +
      '② **时间线**（&mode=timeline，必带 from/to）= **正文**，区间内所有会话按时间合并成一份，' +
      '一次就能拿到「这一天到底聊了啥」，不用按会话发 N 次请求（写日记用这个）；' +
      '③ **单会话正文**（&talker=）= 那个会话的逐条原话，适合回头细看某一段。' +
      '带 talkers=1 只列所有会话（谁跟我聊过、最后一句是哪天）。带 q=关键词 是跨会话搜索，' +
      '用正则扫全部正文 —— 十万条以后会变慢，先缩小 from/to。' +
      '★ 会话名一律用目录里**「」包起来的那段原文**（例如 Citera），**不要带上〔私聊〕/〔笔记〕这类标签** —— ' +
      '标签是给人看的，库里没有它。万一抄错也不会静默失败：带标签会被服务端自动剥掉，' +
      '真查不到会返回 404 并把现有会话名列出来，照那个抄即可。' +
      '⚠️ 单会话正文不给 from/to 时返回该会话**全部历史**（不是默认 7 天），条目多时用 limit/offset 翻页。'
  },
  {
    key: 'people', title: '追星档案', mode: 'list', viaAi: true,
    endpoint: '/ai/people',
    card: '追星用的公众人物档案（简介、写真张数）',
    what: '用户收藏的公众人物档案（追星用）：姓名、简介、写真张数。带 id 参数读单条完整档案。',
    params: ['id', 'format'],
    size: { records: 73, bytes: 32718, measuredAt: '2026-10-17', hint: '整份目录约 33 KB，可以直接拉。简介被截断时该字段会多出一个 <字段名>Truncated:true。' },
    examples: ['/ai/people', '/ai/people?id=<id>&format=md']
  },
  {
    key: 'footprint', title: '足迹点位', mode: 'list', viaAi: true,
    endpoint: '/ai/footprint',
    card: '去过与想去的地点（景点、玩乐、美食、想去）',
    what: '用户去过/想去的地点：名称、坐标、标签。★ 按类型筛用 category —— sight 景点 / fun 玩乐 /' +
      ' food 美食 / wishlist 想去 / journey 旅途 / drink 饮品。（type 是历史别名，等价可用；' +
      '传了不存在的值会返回 400，不会静默给空列表。）',
    params: ['category', 'type', 'format'],
    size: { records: 463, bytes: 150679, measuredAt: '2026-10-17', hint: '整份约 15 万字节（≈5 万 token）；只关心某一类就带 category=。' },
    examples: ['/ai/footprint', '/ai/footprint?category=food&format=md', '/ai/footprint?category=sight']
  },
  {
    key: 'learn', title: '学习库', mode: 'list', viaAi: true,
    endpoint: '/ai/learn',
    card: '刷题库与句子库，含题目、每次答题记录、学习目标',
    what: '用户的个人学习库（间隔重复刷题）。不给参数读**概览**：项目清单 + 各项目题数与标签频次 + ' +
      '复习记录条数与日期范围 + 目标数。带 part 读明细：part=items 是题目（含 FSRS 的 S/D/R）、' +
      'part=reviews 是每一次答题事件、part=goals 是学习目标。' +
      '⚠️ 掌握度分布 / 薄弱标签 / 恢复率这类**派生指标不在这里** —— 原料都给了，请自己算。' +
      '★ 用户收集的**句子**全在这里的项目「句子库」（front=句子原文、back=出处+分类、tags=分类）：' +
      '想了解他收集/练习了哪些句子、都是什么分类，读这个项目即可 —— 句子库已不再有独立接口。',
    params: ['part', 'project', 'onlyFlawed', 'from', 'to', 'limit', 'offset', 'format'],
    limits: { limit: { def: 100, max: 500 } },
    size: {
      records: 2605, bytes: 1431, measuredAt: '2026-10-17',
      hint: '不带参数只有 1.4 KB（概览，随便拉）。part=items 共 2605 题，默认一页 100 条 = 52 KB；' +
        '**别把 limit 拉到上限 500**（= 255 KB ≈ 8.5 万 token）。part=reviews 现有 110 条 = 29 KB。'
    },
    examples: [
      '/ai/learn',
      '/ai/learn?part=items&limit=50&format=md',
      '/ai/learn?part=items&onlyFlawed=1',
      '/ai/learn?part=reviews&from=2026-10-01&to=2026-10-16&format=md',
      '/ai/learn?part=goals'
    ]
  },
  {
    key: 'thoughts', title: '思想集', mode: 'list', viaAi: true,
    endpoint: '/ai/thoughts',
    card: '用户的思想笔记（283 条 / 8 个领域，四层类型：材料·观点·方法·边界）。' +
      '**这个接口不判断语义 —— 相关性要靠你读全文自己判**',
    what: '用户从 Obsidian 导入的思想笔记，与网页版 https://example.com/thoughts/ 同一份数据（云开发数据库实时）。' +
      '每条有标题、摘要、正文、状态（已定 / 存疑 / 待审 / 已弃）、**类型**（材料 / 观点 / 方法 / 边界）、' +
      '**领域**（底层 / 工作 / 钱与消费 / 家庭 / 人际 / 身体与健康 / 学习与成长 / 自我）与时间。' +
      '★ 2026-12-06 改过结构：原来 6 类收成 4 层，原来 18 个「主题节点」降级成 8 个领域属性（不再有归属线）。' +
      '⚠️ 关系共 21 条（支撑 7 / 相关 6 / 前提 3 / 衍生 4 / 反驳 1）—— 它是分组整齐的笔记，还不是论证链。' +
      '「某条想法有没有依据」对大多数条目仍会答「暂时没有」，**不要据此判断用户的想法没根据**，那是数据还没长出来。' +
      '★ 反过来这也意味着：你读完如果发现「A 支撑 B」「C 反驳 D」，这个判断是有价值的新信息，' +
      '可以用 write_thought 写回去（写进去是待审，他点头才生效）。' +
      '⚠️ **标题会骗人**：库里有一条标题写「我基本上不怀疑自己」，正文第一句是「我不是一个努力的人」。' +
      '光看标题下结论会错得很自信 —— 判断内容必须取全文。',
    params: ['id', 'ids', 'topic', 'q', 'relate', 'status', 'only', 'limit', 'format'],
    limits: { limit: { def: 30, max: 120 } },
    size: {
      records: 283, bytes: 143000, measuredAt: '2026-12-06（条数实时；字节为 12-04 估值）',
      hint: '不带参数 = **地图**（8 个领域 × 各 3 条代表），约 3 KB，可以随便拉。' +
        '展开一个领域 0.4~8.6 KB（最大的「底层」93 条）。' +
        '按 id 取全文约 0.5 KB/条，一次最多 8 条。' +
        '**没有「一次拉全部」的用法**：283 条全文 143 KB，会烧掉半个上下文。'
    },
    examples: [
      '/ai/thoughts',
      '/ai/thoughts?topic=工作',
      '/ai/thoughts?ids=t_8lcw0401h9x,t_53e60ace7d',
      '/ai/thoughts?q=考证',
      '/ai/thoughts?relate=<一段新想法>',
      '/ai/thoughts?status=doubting'
    ],
    note: '★★ **这个接口刻意不做语义判断 —— 相关性要靠你读全文自己判。**\n' +
      '★★ **库里 283 条里有 1 条只有标题、没有正文** —— 那是用户留给自己的待写问题，' +
      '不是已成型的想法。做支撑/反驳/查重分析时用 `?only=claims` 把它们排除（默认就会排除），' +
      '想知道他在纠结什么用 `?only=questions`。把一个问句当信念去引用，是错的。\n' +
      '★ 类型只有四层，判据是「这句话的作者是谁」：' +
      '作者不是他 → material（材料）；是他且在判断 → view（观点）；是他且能照着做 → method（方法）；' +
      '是他且是「不许 / 只在…才」→ boundary（边界）。' +
      '写新条目时类型选错比不写更麻烦 —— 他会拿「观点」当自己的信念，「材料」只是别人说的话。\n' +
      '它以前有个「查重打分」版：给一段话返回字面最像的 10 条带 0~1 分，末尾还写「一条都对不上说明是新的」。' +
      '实测失败：白守拿「记录生活是为了让自己感受到时间」去查，0.10 分排第一的是「贷款存钱（很难感受到压力）」，' +
      '得分全部来自「感受 / 受到」三个字的巧合；而真正相关的「生命的长度与厚度」只有 0.02，连候选都没进。' +
      '**问题不在阈值，在于二字词统计根本没有语义能力**，而且那句结论让它把「字面没撞上」误当成「库里没有」。\n' +
      '★ 现在的分工：接口只负责把材料备齐（地图 / 领域展开 / 批量全文），**判断归你**。' +
      '标准流程：读地图 → 认领域 → `?topic=` 看摘要 → `?ids=` 取 3~8 条全文 → 自己判断是重复、支撑、反驳还是无关。\n' +
      '★ 三个会让你判断出错的陷阱：\n' +
      '  · 别把 relate 的返回当成「查过了」。它只做字面重合，意思相同但用词不同的必然漏；' +
      '    它现在也**不再输出分数**，只告诉你撞上了哪几个词 —— 看到只撞「感受 / 受到」这种常用词，基本就是巧合。\n' +
      '  · 别只看标题。库里有一条标题写「我基本上不怀疑自己」，正文第一句是「我不是一个努力的人」。\n' +
      '  · 别把「存疑」当「已定」用，别引用「已弃」和「已软删除」的条目当依据。\n' +
      '★ 反过来说：你读完发现「A 支撑 B」「C 反驳 D」，这个判断是有价值的新信息 —— ' +
      '库里真正的依据关系只有十几条，可以用 write_thought 写回去（写进去是待审，他点头才生效）。' +
      '默认返回 Markdown（唯一读者是 AI，md 比 JSON 省 40~60% token），要精确解析加 &format=json。' +
      '`?relate=` 现在只给「撞上了哪几个词」+ 全部 8 个领域，**它是线索不是答案**，没列出来不代表不存在。'
  },
  {
    key: 'todo', title: '事项台（待办 / 日程）', mode: 'list', viaAi: true,
    endpoint: '/ai/todo',
    card: '待办与日程，回答「那天排了什么、接下来要做什么」',
    what: '用户的待办与日程 —— 也就是「**将来要做什么**」这一层。不给参数读**概览**：' +
      '今天是哪天、未完成／逾期／今天要做各多少条、按清单（工作 / 生活 / 学习 / 收集箱，' +
      '**中文名**，见下 note）与四象限的分布、最近已排期的事项。' +
      '带 part=items 读明细分页；带 id 读单条（**含 markdown 备注全文**）。' +
      '⚠️ 记着区分两层：本数据集是**计划**（还没发生的事），已经花掉的时间在 timelog（时间日志）里，' +
      '两边互补、不要混着算。',
    params: ['part', 'id', 'from', 'to', 'list', 'status', 'tag', 'limit', 'offset', 'format'],
    limits: { limit: { def: 60, max: 200 } },
    size: {
      measuredAt: '2026-10-28',
      hint: '概览只有几 KB，随便拉。part=items 默认 60 条；备注正文只在 ?id= 时下发（可能几万字）。'
    },
    examples: [
      '/ai/todo',
      '/ai/todo?status=open&format=md',
      '/ai/todo?part=items&from=2026-10-01&to=2026-10-31&format=md',
      '/ai/todo?id=<id>'
    ],
    note: '⚠️ 清单名是**中文自由文本**，不是 work/life/study 这类英文键：' +
      '前端种下的是「收集箱 / 工作 / 生活 / 学习」，`?list=` 必须传中文原名（如 list=工作），' +
      '传英文会筛出空结果。概览里的 byList 也是拿中文名当键，别去猜英文映射。' +
      '四象限由 important + urgent 两个**布尔**决定（不是枚举，别按字符串筛）：' +
      'q1 都真 / q2 只重要 / q3 只紧急 / q4 都不。' +
      '重复任务（repeat=none/daily/weekly/monthly/yearly/workday）会在当天由系统生成一条实例，' +
      '所以概览里看到的「今天那一条」就是实例，不是模板 —— 改它只影响当天，' +
      '要改模板请用 ?id= 找到 repeat ≠ none 的那条母版。' +
      '⚠️ 标签 `每日记录` 下有 145 条「每日工作生活记录」（2026-03-29 起一天一条，' +
      '正文是用户当天的工作/生活明细，不是待办）：统计完成数时记得把它们排除，' +
      '否则会误判成「他完成了很多事」。',
    /* ★ AI 写接口（2026-10-28 加）。
       刻意**不把写 token 拼进目录** —— 目录是用只读 token 拉的，一旦把写 token
       写进来，等于把钥匙挂在门上看。这里只声明「有这扇门、怎么敲」，钥匙由用户
       自己决定讲给谁听。 */
    write: {
      method: 'POST',
      endpoint: '/ai/todo/write',
      auth: '需要**独立的写 token**（todo_writetoken/ai），与读这个目录用的只读 token 不是同一个；' +
        '只读 token 打过来一律 401。目录里刻意不提供写 token。',
      body: '单条 { action, … } 或批量 { ops: [ {action, …}, … ] }（一次最多 20 个）',
      actions: {
        add: '新建。title 必填；date 不给则进「收件箱（未排期）」，不会默认今天',
        edit: '改字段。只允许：' + 'title/note/list/tags/important/urgent/prio/status/date/time/estimate/subs/repeat/remind/goal/link/sort/span',
        done: '打勾（幂等，已完成的再打一次不报错）',
        undone: '取消打勾',
        note: '写备注。带 append:true 则追加到现有正文后（"往今天那条记录里补一句"用这个）',
        delete: '**软删**：status 置为 dropped，列表里不再出现，但数据还在，可用 restore 恢复',
        restore: '恢复被软删的'
      },
      idempotent: 'add 支持 clientId —— 重试同一个 clientId 不会写出两条。',
      audit: '经此通道写入的每条都会带 src="ai" 和 aiAt 时间戳，事后可筛「哪些是 AI 写的」。',
      examples: [
        '{"action":"add","title":"交土地征收报表","date":"2026-10-29","time":"15:00","list":"工作","important":true}',
        '{"ops":[{"action":"add","title":"A"},{"action":"done","id":"t_xxx"}]}',
        '{"action":"note","id":"imp_daily_20261028","text":"上午核对报表","append":true}'
      ]
    }
  },
  {
    key: 'collections', title: '收藏清单（番剧/电影/书/游戏）', mode: 'list', viaAi: true,
    endpoint: '/ai/collections',
    card: '看过的番剧／电影／书／游戏清单',
    what: '用户的收藏整理：看过的番剧 anime / 电影 movie、读过的书 book、玩过的游戏 game。' +
      '不带参数读**概览**（各 type 条数、年份与评分分布、高频 creator / region）；带 type 读明细分页；' +
      '?q= 搜标题或主创；带 id 读单条全文。⚠️ 默认**不下发** summary（长简介）与 cover（封面图），要长简介加 &fields=summary。' +
      '资源下载清单在公开接口 /res/list（31 条，15 KB）。',
    params: ['type', 'limit', 'offset', 'q', 'id', 'fields', 'format'],
    limits: { limit: { def: 100, max: 500 } },
    size: { records: 1868, bytes: 1663323, measuredAt: '2026-10-17', hint: 'movie 单类型 1868 条 = 1.66 MB ≈ 46 万 token，会撑爆上下文。**绝不要**直接拉 /media/list?type=movie —— 用本端点。' },
    examples: [
      '/ai/collections',
      '/ai/collections?type=movie&limit=100',
      '/ai/collections?type=anime&q=宫崎&format=md',
      '/ai/collections?id=movie_00000'
    ]
  },
  {
    key: 'photos', title: '照片墙', mode: 'list', public: true,
    endpoint: '/photos/list',
    card: '照片墙（公开），只有张数与时间',
    what: '用户的照片墙（公开）。对文字类 AI 用处不大，主要是「有多少张、什么时候的」。',
    params: [],
    size: { records: 41, bytes: 18337, measuredAt: '2026-10-17', hint: '约 18 KB，可以直接拉。' },
    examples: ['/photos/list'],
    note: '博客前端接口，返回 JSON（不认 &format=md），不需要 token。'
  },
  {
    key: 'reading', title: '博客阅读量', mode: 'list', public: true,
    endpoint: '/stat/top',
    card: '博客文章阅读量排行（无正文）',
    what: '用户博客文章的阅读量排行。**这里只有标题和阅读数，没有正文** —— 想读文章正文请看 howToUse 里「博客正文」那一条。',
    params: ['limit'],
    size: { records: 20, bytes: 1824, measuredAt: '2026-10-17', hint: '约 1.8 KB，可以直接拉。' },
    examples: ['/stat/top?limit=20'],
    note: '博客前端接口，返回 JSON（不认 &format=md），不需要 token。'
  },
  {
    key: 'reading', title: '阅读记录', mode: 'range', viaAi: true,
    endpoint: '/ai/reading',
    card: '「页边」App 的阅读数据：读了多久、哪个设备读得多、几点读、哪些书画了线聊过天',
    what: '用户在「页边」阅读 App 里的阅读记录摘要：每天/时段的阅读时长与页数、各设备（手机 / 文石电纸书）分布、' +
      '书籍进度、笔记/高亮/书签数量、和 AI 讨论过的书。数据由各设备云同步后汇总写入，' +
      '最近一次同步时间看 generatedAt；还没同步的新进度可能不在这里。',
    params: ['part', 'from', 'to', 'device', 'filter', 'q', 'limit', 'period', 'format'],
    limits: { dailyDays: 400, booksLimit: 100 },
    size: { hint: '摘要很小（几 KB～几十 KB）。先不带参数看总览，再用 part 钻取。' },
    examples: [
      '/ai/reading',
      '/ai/reading?part=compare&format=md',
      '/ai/reading?part=devices&format=md',
      '/ai/reading?part=hours&format=md',
      '/ai/reading?part=books&filter=notes&format=md',
      '/ai/reading?part=daily&from=2026-12-01&to=2026-12-25&format=md'
    ],
    note: 'part=overview（默认）/compare/devices/hours/books/daily。小时分布是全量；' +
      'daily 支持 from/to（最多 400 天）和 device（设备名或 id）；books 支持 filter=notes|discussion|all 与 q 关键词。' +
      '写日记/做总结时加 &format=md 更省 token。'
  }
];

/* =========================================================
 * AI 接口 · 基础工具
 * ========================================================= */
function shNow() { return new Date(Date.now() + SH_TZ_OFFSET_MIN * 60000); }
function shDateStr() { return shNow().toISOString().slice(0, 10); }
function shMinuteOfDay() { const t = shNow(); return t.getUTCHours() * 60 + t.getUTCMinutes(); }
function isDateStr(s) {
  /* 只查形状会放过 2025-13-45 / 2025-02-30 这种「格式对、日期不存在」的值，
     结果是接口不报错、却按错日期算出一份看起来合理的数字出去 —— AI 会照抄。
     所以必须回环校验：解析回来还要等于原串。 */
  const t = String(s || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(t)) return false;
  const d = new Date(t + 'T00:00:00Z');
  return isFinite(d.getTime()) && d.toISOString().slice(0, 10) === t;
}
function shiftDate(s, delta) {
  const p = String(s).split('-');
  const t = Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2])) + delta * 86400000;
  return new Date(t).toISOString().slice(0, 10);
}
/** 含首含尾的天数 */
function daysCount(from, to) {
  const a = Date.parse(String(from) + 'T00:00:00Z');
  const b = Date.parse(String(to) + 'T00:00:00Z');
  if (!isFinite(a) || !isFinite(b) || b < a) return 0;
  return Math.round((b - a) / 86400000) + 1;
}
function monthOf(day) { return String(day).slice(0, 7); }
function yearOf(day) { return String(day).slice(0, 4); }
/** 与 App 的 viewCut() 三分同构：过去铺满 / 今天铺到此刻 / 未来一条都不铺 */
function cutOfDay(day) {
  const today = shDateStr();
  if (day < today) return TL_MIN_PER_DAY;
  if (day === today) return shMinuteOfDay();
  return 0;
}
function dur(min) {
  const m = Math.max(0, Math.round(Number(min) || 0));
  const h = Math.floor(m / 60);
  const r = m % 60;
  return h > 0 ? (h + ' 时 ' + r + ' 分') : (r + ' 分');
}
function errMsg(e) { return String((e && e.message) || e || ''); }

/* ---------------------------------------------------------
 * AI 通道 · IP 速率闸（2026-10-17 加）
 * ---------------------------------------------------------
 * 动机：只读 token 是**全域通行**、还必须写进提示词 → 它本质上是半公开的。
 *   而 `/ai/*` 原来**完全没有限流**（只有 /people/hit 有），
 *   一旦 token 外泄就能被全量轮询。
 * 阈值刻意给宽：正常用法（读目录 → 概览 → 几次明细分页）每分钟远低于 60 次。
 * ⚠️ 与其他打点接口同构的已知局限：CloudBase 会并发多实例、实例级 Map 不共享，
 *   所以这只能**粗防刷**，不追求计数精确 —— 精确去重得落库，不值当。
 * ⚠️ 只作用 `/ai` 前缀，博客前端接口一个都不受影响。
 * --------------------------------------------------------- */
const AI_RL_WINDOW_MS = 60 * 1000;
const AI_RL_MAX = 60;                 // 每 IP 每分钟上限
const aiRlBucket = new Map();
function aiRlAllow(ip) {
  const now = Date.now();
  const k = String(ip || 'unknown');
  let rec = aiRlBucket.get(k);
  if (!rec || now - rec.at > AI_RL_WINDOW_MS) {
    rec = { at: now, n: 0 };
    aiRlBucket.set(k, rec);
    if (aiRlBucket.size > 5000) aiRlBucket.clear();   // 粗清理，防内存无限涨
  }
  rec.n += 1;
  return rec.n <= AI_RL_MAX;
}
function mdResp(text) {
  return {
    statusCode: 200,
    headers: { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' },
    isBase64Encoded: false,
    body: String(text)
  };
}
function mdTable(head, rows) {
  const out = ['| ' + head.join(' | ') + ' |', '|' + head.map(function () { return '---'; }).join('|') + '|'];
  (rows || []).forEach(function (r) { out.push('| ' + r.join(' | ') + ' |'); });
  return out.join('\n');
}
/** 只返回 md 还是 JSON —— 由 &format=md 决定（默认 JSON） */
function mdOrJson(q, md, data) {
  if (String(q.format || '').toLowerCase() === 'md') return mdResp(md);
  return ok(Object.assign({ format: 'json' }, data || {}));
}
function aiQ(event) { return (event && event.queryStringParameters) ? event.queryStringParameters : {}; }
/** 站点 API 根（网关把路径 /api 之后的交给本函数，所以这里要补回来） */
function aiApiRoot(headers) {
  const proto = String((headers && headers['x-forwarded-proto']) || 'https').split(',')[0].trim() || 'https';
  const host = String((headers && (headers.host || headers['x-forwarded-host'])) || '').split(',')[0].trim();
  return host ? (proto + '://' + host + '/api') : '';
}
/** endpoint（相对 apiRoot）→ 绝对地址；viaAi 的自动带上 token */
function aiAbs(apiRoot, endpoint, token) {
  if (!apiRoot) return endpoint;
  const u = apiRoot + endpoint;
  if (!token) return u;
  return u + (endpoint.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent(token);
}

/* =========================================================
 * AI 接口 · 鉴权
 * ---------------------------------------------------------
 * ★ 返回「校验通过的 token 字符串」或 ''（而不是 true/false）——
 *   因为第 0 层目录要把它拼进示例地址里发给 AI，
 *   否则 AI 得自己猜「token 怎么加到后面的接口上」。
 * ========================================================= */
function aiTokenFrom(event, headers) {
  const q = aiQ(event);
  const t = String(q.token || q.t || '').trim();
  if (t) return t;
  return bearer(headers);
}
async function aiAuthToken(event, headers) {
  const got = aiTokenFrom(event, headers);
  if (!got) return '';
  let doc = null;
  try { doc = await readDoc(AI_TOKEN_COLL, AI_TOKEN_DOC); } catch (e) { doc = null; }
  const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
  if (!want || want.length < AI_TOKEN_MIN_LEN) return '';
  return safeEqual(got, want) ? got : '';
}
/** 统一的 401 —— ⚠️ 刻意不区分「没 token」「token 错」，不给探测者信息 */
function ai401() {
  return fail(401, '未授权。请确认地址里的 token 正确（本接口只读，token 可被随时吊销换新）');
}
/** 关掉的入口：服务端拒绝，不靠 AI 自觉 */
function ai403() {
  return fail(403, '这个数据集已被关闭（tl_meta/aiDisabled 里列着它）');
}

/* =========================================================
 * App 上传通道（2026-10-17 加，M4-B）
 * ---------------------------------------------------------
 * 只做一件时间日志上云的事：把 App 里改过的天整份推上来。
 * ⚠️ 与 AI 只读通道是**两套独立凭证**（tl_writetoken/app vs tl_readtoken/ai）：
 *   只读 token 泄漏丢的是隐私，写 token 泄漏丢的是数据本身。
 *   共用一份实现的话，将来「顺手放松一下」会同时放松两边 —— 而两边风险不对称。
 * ========================================================= */
function bodyOrEmpty(event) {
  try { return parseBody(event) || {}; } catch (e) { return {}; }
}
/** 写通道的凭证可从 query / Authorization 头 / body.token 三处来（App 三处都方便） */
function tlWriteTokenFrom(event, headers) {
  const q = aiQ(event);
  const t = String(q.token || q.t || '').trim();
  if (t) return t;
  const b = bearer(headers);
  if (b) return b;
  return String(bodyOrEmpty(event).token || '').trim();
}
async function tlWriteAuth(event, headers) {
  const got = tlWriteTokenFrom(event, headers);
  if (!got) return '';
  let doc = null;
  try { doc = await readDoc(TL_WRITETOKEN_COLL, TL_WRITETOKEN_DOC); } catch (e) { doc = null; }
  const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
  if (!want || want.length < AI_TOKEN_MIN_LEN) return '';
  return safeEqual(got, want) ? got : '';
}

/* 事项台写通道的鉴权（2026-10-28 加）。
   ★ 取 token 的方式复用 tlWriteTokenFrom（query / Authorization / body.token 三处），
     那一段与业务无关，只是「从哪些地方找 token」，共用不会串险。
   ★ 校验对象换成 todo_writetoken/ai —— 这条才是真正的隔离点。 */
async function todoWriteAuth(event, headers) {
  const got = tlWriteTokenFrom(event, headers);
  if (!got) return '';
  let doc = null;
  try { doc = await readDoc(TODO_WRITETOKEN_COLL, TODO_WRITETOKEN_DOC); } catch (e) { doc = null; }
  const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
  if (!want || want.length < AI_TOKEN_MIN_LEN) return '';
  return safeEqual(got, want) ? got : '';
}

/* 学习库写通道的鉴权（2026-11-27 加）。
   ★ 结构与 todoWriteAuth 完全相同，但读**另一张表**（learn_writetoken/ai）。
   ★ 取 token 的方式仍复用 tlWriteTokenFrom —— 那一段只回答「从哪些地方找 token」
     （query / Authorization / body.token），与业务无关，共用不会串险。
   ⚠️ 表不存在（还没配 token）时一律返回 ''，也就是**默认拒绝**。
      这个默认方向是对的：新功能上线时忘了配 token，表现应该是「写不进去」，
      而不是「任何人都能往学习库里灌数据」。 */
async function learnWriteAuth(event, headers) {
  const got = tlWriteTokenFrom(event, headers);
  if (!got) return '';
  let doc = null;
  try { doc = await readDoc(LEARN_WRITETOKEN_COLL, LEARN_WRITETOKEN_DOC); } catch (e) { doc = null; }
  const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
  if (!want || want.length < AI_TOKEN_MIN_LEN) return '';
  return safeEqual(got, want) ? got : '';
}

/* 思想集写通道的鉴权（2026-12-04 加）：结构与上面两个相同，读 th_writetoken/ai。
   ★ 表不存在时返回 ''，也就是**默认拒绝**。新功能忘了配 token 的表现应该是
     「写不进去」，而不是「谁都能往思想集里灌句子」。

   ★ 2026-12-04 补：也接受 **todo_writetoken/ai**（事项台那把高权限钥匙）。
     原因：mcp.js 里 write_thought 的权限判定本来就写着
     「perm='th' 或 perm='write'」，且注释明说「todo 写钥匙 = 高权限，也能写思想集」——
     **但这里的实现只认 th_writetoken，注释与代码不一致**，结果是：
     白守日记那边能 write_todo（拿的是 todo 写钥匙），却 write_thought 401。
     一个 MCP 客户端只有一个 authToken 字段，两把钥匙没法同时配 ——
     所以只能让高权限钥匙真的高权限。
     ★ 安全闸门不受影响：思想集写入的规矩（只能写 pending、改已定会降回待审、
       改动留痕、不能删）全在 thoughts.js 里，与用哪把钥匙无关。 */
async function thoughtsWriteAuth(event, headers) {
  const got = tlWriteTokenFrom(event, headers);
  if (!got) return '';
  const sources = [
    [TH_WRITETOKEN_COLL, TH_WRITETOKEN_DOC],
    [TODO_WRITETOKEN_COLL, TODO_WRITETOKEN_DOC]
  ];
  for (let i = 0; i < sources.length; i++) {
    let doc = null;
    try { doc = await readDoc(sources[i][0], sources[i][1]); } catch (e) { doc = null; }
    const want = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
    if (!want || want.length < AI_TOKEN_MIN_LEN) continue;
    if (safeEqual(got, want)) return got;
  }
  return '';
}

/* ---------------------------------------------------------
 * 一的分段合法性 —— ★ 云端**唯一**的密铺守门人
 * ---------------------------------------------------------
 * App 侧 `ensureDense()` 已经保证密铺，理论上不会传坏。但「理论上」不值钱：
 *   云端这份数据是 AI 直接读的，一旦某天传进来半截（比如从 08:00 才开始），
 *   接口**不会报错**，AI 只会算出「那天前 8 小时不存在」—— 数字看着还挺合理。
 *   这类错最难被发现，所以卡在入口：宁可同步失败（App 会把错误显示出来），
 *   也不要静默写坏一份看起来正常的数据。
 * --------------------------------------------------------- */
function checkDaySegs(day, segs) {
  if (!Array.isArray(segs)) return 'segs 必须是数组';
  if (!segs.length) return 'segs 不能为空（未来的天不该上传）';
  if (segs.length > TL_SYNC_MAX_SEGS) return '段数 ' + segs.length + ' 超过上限 ' + TL_SYNC_MAX_SEGS;
  const cut = cutOfDay(day);
  if (cut <= 0) return day + ' 是未来日，不该上传';
  let prevEnd = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (!s || typeof s !== 'object') return '第 ' + (i + 1) + ' 段不是对象';
    const a = Number(s.a);
    const b = Number(s.b);
    if (!isFinite(a) || !isFinite(b)) return '第 ' + (i + 1) + ' 段的 a/b 不是数字';
    if (a < 0 || b > TL_MIN_PER_DAY) return '第 ' + (i + 1) + ' 段越界：[' + a + ',' + b + ')';
    if (b <= a) return '第 ' + (i + 1) + ' 段长度非正：[' + a + ',' + b + ')';
    if (a !== prevEnd) return '第 ' + (i + 1) + ' 段接不上：前段止于 ' + prevEnd + '，本段从 ' + a + ' 开始';
    prevEnd = b;
  }
  /* 历史日必须严丝合缝铺满 1440；今天允许比服务端算的 cut 略早（网络延迟），
     但**绝不允许超前** —— 那是「铺到未来」，正是本设计明令禁止的事。 */
  if (cut >= TL_MIN_PER_DAY) {
    if (prevEnd !== TL_MIN_PER_DAY) return '历史日必须铺满 ' + TL_MIN_PER_DAY + ' 分钟，实得 ' + prevEnd;
  } else if (prevEnd > cut + TL_SYNC_CUT_TOLERANCE) {
    return '末段止于 ' + prevEnd + '，超过今天的 cut=' + cut + '（不允许铺到未来）';
  }
  return '';
}

/** tl_days 的真实首尾与天数（coverage 以库为准，不采信 App 报的） */
async function metaCoverage() {
  let from = null;
  let to = null;
  let days = 0;
  try {
    const a = await db.collection(TL_DAYS_COLL).orderBy('_id', 'asc').limit(1).get();
    from = (a.data && a.data[0] && a.data[0]._id) || null;
    const b = await db.collection(TL_DAYS_COLL).orderBy('_id', 'desc').limit(1).get();
    to = (b.data && b.data[0] && b.data[0]._id) || null;
    /* ⚠️ days 必须是**真数**，不能省。
       2026-10-17 实测踩到：只更新了 from/to 而没管 days，而 CloudBase 的
       `doc().update()` 对嵌套对象是**深合并**（不是整份替换）—— 于是 days
       停留在灌历史数据时的 652，接口照常返回 200，但目录里出现了
       「区间 655 天 / 有数据 652 天」这种自相矛盾的描述。
       AI 看到那个会得出「另外 3 天你没记录」—— 而那 3 天明明有。 */
    const c = await db.collection(TL_DAYS_COLL).count();
    days = Number(c && c.total) || 0;
  } catch (e) { /* 空集合时保持 null / 0 */ }
  return { from: from, to: to, days: days };
}

/**
 * POST /tl/sync —— App 增量上传。
 *
 * 请求：`{ token?, device?, meta?: {items?, categories?}, days: [{day, segs:[{a,b,i?,g?,t?}]}] }`
 * 幂等：同一天重复推送 = 整份覆盖，不会重复计数。
 * 返回：`{ written, days[], coverage:{from,to}, serverTime }`
 *
 * ⚠️ **先全量校验、再统一落库**。不能边校验边写 —— 否则第 3 天有问题时
 *   前 2 天已经进库了，重试又是「覆盖」（幂等所以不致命，但用户会看到
 *   「同步失败」却有一部分生效，那种状态最让人不信任）。
 */
async function routeTlSync(event, headers) {
  if (!(await tlWriteAuth(event, headers))) {
    return fail(401, '未授权。请在 App 设置页填入正确的同步 token（AI 的只读 token 不能用来写）');
  }
  let body = null;
  try {
    body = parseBody(event);
  } catch (e) {
    return fail(400, '请求体解析失败：' + errMsg(e) + '（单次请求上限约 100 KB，请减少天数后重试）');
  }
  const days = Array.isArray(body.days) ? body.days : [];
  const hasMeta = !!(body.meta && typeof body.meta === 'object');
  if (!days.length && !hasMeta) return fail(400, '什么都没传：days 与 meta 至少要有一个');
  if (days.length > TL_SYNC_MAX_DAYS) {
    return fail(400, '单次最多 ' + TL_SYNC_MAX_DAYS + ' 天，本次 ' + days.length + ' 天（请分批）');
  }

  const prepared = [];
  for (let i = 0; i < days.length; i++) {
    const d = days[i] || {};
    const day = String(d.day || '');
    if (!isDateStr(day)) return fail(400, '第 ' + (i + 1) + ' 天的日期不合法：' + day);
    const bad = checkDaySegs(day, d.segs);
    if (bad) return fail(400, day + '：' + bad);
    /* 只留云端需要的字段 —— App 侧的临时字段不原样搬上来，
       免得几个月后看到一堆没人知道含义的键。 */
    const segs = d.segs.map(function (s) {
      const out = { a: Number(s.a), b: Number(s.b) };
      if (s.g) out.g = 1;
      if (s.i != null) out.i = String(s.i);
      if (Array.isArray(s.t) && s.t.length) out.t = s.t.map(String).slice(0, 12);
      /* 备注。★ 2026-11-16 补：这份白名单原来只有 a/b/g/i/t，App 传上来的备注
         被**静默丢弃** —— 不报错、不同步失败，只有事后翻云端才发现「备注没了」。
         跟当初丢 t（标签）是同一个错误的两半，一起收掉。
         截 200 字：备注是短注记，一天最多 1440 段，不截的话单文档可能撑破上限。 */
      if (s.n != null && String(s.n).trim()) out.n = String(s.n).slice(0, 200);
      return out;
    });
    prepared.push({ day: day, segs: segs });
  }

  const now = new Date().toISOString();
  const device = String(body.device || '').slice(0, 40);
  const writtenDays = [];
  for (let i = 0; i < prepared.length; i++) {
    const p = prepared[i];
    await upsertDoc(TL_DAYS_COLL, p.day, {
      segs: p.segs, segCount: p.segs.length, syncedAt: now, device: device
    });
    writtenDays.push(p.day);
  }

  /* meta 每次都刷 lastSync 与 coverage（天数据一变，这两项就变了）；
     items / categories 只在 App 真的传了时覆盖 —— 没传就别把已有字典清空。
     ⚠️ 时间戳要写**两个**字段：`freshness()` 读的是 `lastSyncAt`（灌历史数据时用的名字），
        而这一版新写的是 `lastSync`。只写一个的话，另一个会永远停在旧值，
        而目录里 freshness 显示的正是那个旧值 —— 看起来像「同步一直没生效」。 */
  const patch = { lastSync: now, lastSyncAt: now };
  if (hasMeta) {
    if (Array.isArray(body.meta.items)) patch.items = body.meta.items;
    if (Array.isArray(body.meta.categories)) patch.categories = body.meta.categories;
  }
  const cov = await metaCoverage();
  patch.coverage = cov;
  await upsertDoc(TL_META_COLL, 'meta', patch);

  return ok({
    written: writtenDays.length,
    days: writtenDays,
    metaWritten: hasMeta,
    coverage: cov,
    serverTime: now
  });
}

/* =========================================================
 * AI 接口 · 通用「概览」工具
 * ---------------------------------------------------------
 * ★ 刻意做成「数据集无关」的：只对**标量字段**做取值普查
 *   （低基数 → 给出各值计数；高基数 → 只报「有多少个不同值」），
 *   数组/对象只报个数。
 *   好处：加新数据集不用为它写一个专门的概览函数；
 *   而且**天然不会把正文 / 密文 / 长文本泄漏进概览里**。
 * ========================================================= */
function census(items, maxCard) {
  const acc = Object.create(null);
  (items || []).forEach(function (it) {
    if (!it || typeof it !== 'object') return;
    Object.keys(it).forEach(function (k) {
      const v = it[k];
      if (v == null) return;
      const t = typeof v;
      if (t !== 'string' && t !== 'number' && t !== 'boolean') return;
      if (t === 'string' && String(v).length > 40) return;   // 长文本不算「分类依据」
      const b = acc[k] || (acc[k] = { values: Object.create(null), n: 0 });
      const key = String(v);
      b.values[key] = (b.values[key] || 0) + 1;
      b.n++;
    });
  });
  const res = {};
  Object.keys(acc).forEach(function (k) {
    const vals = acc[k].values;
    const keys = Object.keys(vals);
    if (keys.length <= (maxCard || 20)) res[k] = vals;
    else res[k] = { distinct: keys.length };
  });
  return res;
}
/** 一条记录的「目录级」摘要：只留短标量 + 数组长度，长字符串截断
 *  ★ 截断必须**说出来**（2026-10-17 加）：只留 120 字 + 一个「…」，
 *    AI 会把截断处当完整简介引用，甚至顺着省略号往下编。
 *    所以截断时额外给两个伴随字段：<key>Truncated:true 与 <key>FullLen。
 *    通用设计 —— 所有走 briefOf 的数据集（people / footprint / map）一并受益。 */
function briefOf(obj, maxLen) {
  const lim = maxLen || 120;
  const out = {};
  if (!obj || typeof obj !== 'object') return out;
  Object.keys(obj).forEach(function (k) {
    const v = obj[k];
    if (v == null) return;
    const t = typeof v;
    if (t === 'number' || t === 'boolean') { out[k] = v; return; }
    if (t === 'string') {
      const s = String(v);
      if (s.length <= lim) { out[k] = s; return; }
      out[k] = s.slice(0, lim) + '…';
      out[k + 'Truncated'] = true;
      out[k + 'FullLen'] = s.length;
      return;
    }
    if (Array.isArray(v)) { out[k] = v.length; return; }
    out[k] = '{' + Object.keys(v).length + ' keys}';   // 密文 blob 这类绝不展开
  });
  return out;
}

/** ★ 数据新鲜度（2026-10-17 加，本轮最高价值的一条）
 * ---------------------------------------------------------
 * 实测那天：today = 2026-10-17 而 meta.coverage.to = 2026-10-14 → **滞后 3 天**。
 * 而原来没有任何字段解释这件事 —— AI 被问「他昨天在干嘛」，
 * 会拿到 10-14 的日志、当真地回答「你昨天…」，错得无声无息。
 * 所以把「云端数据到哪天」变成一个 AI 必须先看见的显式字段。
 * ⚠️ 数据同步链路不在这里（那是 App 侧的事）；这里只负责「如实转述」。 */
function freshness(meta) {
  const cov = (meta && meta.coverage) || {};
  const today = shDateStr();
  const through = isDateStr(cov.to) ? String(cov.to) : '';
  const lag = through ? Math.max(0, daysCount(through, today) - 1) : null;
  return {
    today: today,
    dataThrough: through || null,
    lagDays: lag,
    lastSync: (meta && meta.lastSyncAt) || null,
    note: through
      ? ('云端时间日志最新同步到 ' + through +
         (lag > 0
           ? ('，比今天(' + today + ')早 ' + lag + ' 天。回答「今天 / 昨天 / 最近几天」这类问题前先看这里，' +
              '**不要假设数据到今天**；要读最近记录就用 from=' + through + ' 往回取。')
           : ('，就是今天（' + today + '）。想读最近记录用 from=' + through + ' 往回取。')))
      : '云端还没有时间日志数据。'
  };
}
/** 密文 / blob / priv 一律不出去 —— 云端也解不开，留着只增加泄漏面 */
function stripPrivate(obj) {
  const c = Object.assign({}, obj || {});
  delete c.noteCipher;
  delete c.blob;
  delete c.priv;
  return c;
}

/* =========================================================
 * AI 接口 · 时间日志（tl_days / tl_meta）
 * ========================================================= */
async function readAiMeta() {
  try { return (await readDoc(TL_META_COLL, 'meta')) || {}; } catch (e) { return {}; }
}
function aiDisabledList(meta) {
  const a = (meta && Array.isArray(meta.aiDisabled)) ? meta.aiDisabled : [];
  return a.map(function (x) { return String(x); });
}
function aiEnabledOf(meta, key) { return aiDisabledList(meta).indexOf(String(key)) < 0; }
/** 写通道的**独立总闸**（2026-10-28 加）：tl_meta.aiWriteDisabled 里列着的 key 禁止 AI 写。
    ★ 与 aiDisabled 分开是有意的：出问题时最想要的是「立刻关掉写、但保留读」——
      合用一个开关的话，你为了止血关写，顺手也把 AI 的眼睛蒙上了。 */
function aiWritableOf(meta, key) {
  const a = (meta && Array.isArray(meta.aiWriteDisabled)) ? meta.aiWriteDisabled : [];
  return a.map(function (x) { return String(x); }).indexOf(String(key)) < 0;
}

/** 取区间内的日文档：首选 _id 区间查询（**带分页**，因为服务端 limit 上限 1000）；
    区间查询不可用时退回逐天读（只在 ≤60 天时做，否则太慢）。 */
async function fetchDayDocs(from, to, cap) {
  const n = daysCount(from, to);
  const limit = Math.min(n, cap || AI_MAX_DAYS);
  const map = Object.create(null);
  let degraded = '';
  const cmd = db.command;
  try {
    let got = 0;
    while (got < limit) {
      const want = Math.min(TL_PAGE, limit - got);
      const r = await db.collection(TL_DAYS_COLL)
        .where({ _id: cmd.gte(from).and(cmd.lte(to)) })
        .orderBy('_id', 'asc').skip(got).limit(want).get();
      const list = Array.isArray(r.data) ? r.data : (r.data ? [r.data] : []);
      if (!list.length) break;
      list.forEach(function (d) { if (d && d._id) map[String(d._id)] = d; });
      got += list.length;
      if (list.length < want) break;      // 已经取完
    }
  } catch (e) {
    degraded = '区间查询不可用：' + errMsg(e);
    if (limit <= 60) {
      degraded += '；已退回逐天读';
      for (let i = 0; i < limit; i++) {
        const day = shiftDate(from, i);
        let d = null;
        try { d = await readDoc(TL_DAYS_COLL, day); } catch (e2) { d = null; }
        if (d) map[day] = d;
      }
    } else {
      degraded += '；区间过大，未退回逐天读（请缩小范围）';
    }
  }
  return { map: map, degraded: degraded, capped: n > limit, totalDays: n, usedDays: limit };
}

/** 一天的段列表 → 已记录 / 未记录 / 按事项 / 按分类 */
function accumDay(day, doc, itemCat) {
  const res = {
    day: day, rec: 0, gap: 0, cut: cutOfDay(day), segs: 0,
    byItem: Object.create(null), byCat: Object.create(null)
  };
  const segs = (doc && Array.isArray(doc.segs)) ? doc.segs : [];
  segs.forEach(function (s) {
    if (!s || typeof s !== 'object') return;
    const a = Number(s.a) || 0;
    const b = s.b == null ? res.cut : Number(s.b);   // 进行中的那条（b 为 null）算到此刻
    const len = Math.max(0, b - a);
    if (!len) return;
    res.segs++;
    if (s.g) { res.gap += len; return; }
    res.rec += len;
    const name = String(s.i == null ? '（未命名）' : s.i);
    res.byItem[name] = (res.byItem[name] || 0) + len;
    const cat = itemCat[name] || '未分类';
    res.byCat[cat] = (res.byCat[cat] || 0) + len;
  });
  return res;
}
function sumInto(dst, src) {
  Object.keys(src).forEach(function (k) { dst[k] = (dst[k] || 0) + src[k]; });
  return dst;
}
function topEntries(obj, n) {
  return Object.keys(obj).map(function (k) { return { name: k, minutes: obj[k] }; })
    .sort(function (a, b) { return b.minutes - a.minutes; })
    .slice(0, n || 10);
}
function pct(x, total) { return total > 0 ? Math.round((x / total) * 100) : 0; }

/** ★ 区间聚合 —— 「口径」的唯一来源，brief 也复用它（绝不写第二份） */
async function timelogAgg(from, to, meta, cap) {
  const fetched = await fetchDayDocs(from, to, cap || AI_MAX_DAYS);
  const items = (meta && Array.isArray(meta.items)) ? meta.items : [];
  const cats = (meta && Array.isArray(meta.categories)) ? meta.categories : [];
  /* ⚠️ 必须把 categoryId 翻成**中文分类名**再出去。
     直接吐 'rest' / 'work' 这种 id，AI 只会照抄进结论里 ——
     用户看到的是「你 rest 花了 8 小时」，而 App 里明明写着「生理休息」。
     两处名字不一样，是最容易让人不信任数据的那种偏差。 */
  const catName = Object.create(null);
  cats.forEach(function (c) { if (c && c.id) catName[String(c.id)] = String(c.name || c.id); });
  const itemCat = Object.create(null);
  items.forEach(function (it) {
    if (!it || !it.name) return;
    const cid = String(it.categoryId || '');
    itemCat[String(it.name)] = catName[cid] || cid || '未分类';
  });
  const days = [];
  const byItem = Object.create(null);
  const byCat = Object.create(null);
  let rec = 0, gap = 0, denom = 0, segs = 0;
  for (let i = 0; i < fetched.totalDays && i < fetched.usedDays; i++) {
    const day = shiftDate(from, i);
    const doc = fetched.map[day];
    if (!doc) { days.push({ day: day, noData: true }); continue; }
    const a = accumDay(day, doc, itemCat);
    rec += a.rec; gap += a.gap; denom += a.cut; segs += a.segs;
    sumInto(byItem, a.byItem);
    sumInto(byCat, a.byCat);
    days.push(a);
  }
  const withData = days.filter(function (d) { return !d.noData; }).length;
  return {
    from: from, to: to, days: days,
    daysWithData: withData, daysWithoutData: days.length - withData,
    totalMinutes: denom, recordedMinutes: rec, gapMinutes: gap,
    notYetMinutes: Math.max(0, denom - rec - gap),
    segments: segs, byItem: byItem, byCat: byCat, itemCat: itemCat,
    degraded: fetched.degraded, capped: fetched.capped
  };
}

/* =========================================================
 * 事项台 · 时间账本统计（2026-11-15 加，只读）
 * ---------------------------------------------------------
 * 用途：给 source/todo 的统计页加一块「时间账本」。
 *
 * ★ 为什么写在这里、不写进 todo.js：
 *   取数（fetchDayDocs）和分类翻译（itemCat）都是本文件的私有实现，
 *   todo.js require 不到它们。想把口径抽成公共模块，就得动
 *   timelogAgg / accumDay 两处**既有**逻辑，风险不值当。
 *   所以本块一律**只新增**函数，一行既有代码都不改 ——
 *   /ai/brief 与 /ai/timelog 的输出完全不受影响。
 *
 * ★ 次数口径（用户 2026-11-15 定）：**一段算一次**。
 *   跨天 00:00 被切开就是两次，不做任何合并 —— 简单、可解释、
 *   与 App 里看到的段数一致。
 *
 * ★ 不读 meta.segments：实测它是同步快照（6516），与 segs 实际累加
 *   （7286）不一致，所以段数一律现数，绝不引用那个字段。
 * ========================================================= */
const TS_DEF_DAYS = 30;      // 默认窗口（天）
/* 单次上限。定 1500（= AI_MAX_DAYS_SUMMARY）而不是 400 的原因：
   全量覆盖 2023-04-26 ~ 2026-11-15 共 1299 天，「全部」视图要能一次查完。
   实测 365 天耗时 393ms（取数走 TL_PAGE=1000，一次查询搞定）。 */
const TS_MAX_DAYS = 1500;

/** 区间聚合（段数口径）。cut = 当天可切到的分钟，今天只算到此刻 */
async function tsAgg(from, to, metaDoc, cap) {
  const items = (metaDoc && Array.isArray(metaDoc.items)) ? metaDoc.items : [];
  const cats = (metaDoc && Array.isArray(metaDoc.categories)) ? metaDoc.categories : [];
  const catName = Object.create(null);
  cats.forEach(function (c) { if (c && c.id) catName[String(c.id)] = String(c.name || c.id); });
  const itemCat = Object.create(null);
  items.forEach(function (it) {
    if (!it || !it.name) return;
    const cid = String(it.categoryId || '');
    itemCat[String(it.name)] = catName[cid] || cid || '';
  });

  const fetched = await fetchDayDocs(from, to, cap || TS_MAX_DAYS);
  const byItem = Object.create(null);
  const byCat = Object.create(null);
  const daily = [];
  /* 24 小时分布：按「分钟」摊到小时，不是按段数。
     一段 19:00-22:30 的事要同时占用 19/20/21/22 四个小时，
     只记在起始小时会让夜间长段（睡觉）把整幅图压偏。 */
  const byHour = new Array(24).fill(0);
  const byHourCat = Object.create(null);
  /* ---- 以下 5 组是 2026-11-15 V3 新增，全部只在 tsAgg 内部攒、只在返回体里加，
     不读也不改上面任何既有变量，/ai/brief 与 /ai/timelog 完全不受影响 ----
     segLens    每段时长原始值，用于算 p10/p50/p90（7141 段，内存不到 60KB）
     segBucket  「时间颗粒度」7 个桶的段数：≤15m / 15-30m / 30-60m / 1-2h / 2-4h / 4-8h / >8h
     byHourWk   工作日（周一~周五）的分类×小时
     byHourWe   周末（周六日）的分类×小时
     byTag      价值标签（段上的 t 数组）汇总                                      */
  const segLens = [];
  const segBucket = [0, 0, 0, 0, 0, 0, 0];
  const byHourWk = Object.create(null);
  const byHourWe = Object.create(null);
  const byTag = Object.create(null);
  let taggedSegs = 0, lastTagDay = '', firstTagDay = '';
  let wkDays = 0, weDays = 0;   // 工作日 / 周末 各自「有天有段」的天数，做日均分母
  let rec = 0, gap = 0, denom = 0, segs = 0, withData = 0;

  for (let i = 0; i < fetched.totalDays && i < fetched.usedDays; i++) {
    const day = shiftDate(from, i);
    const cut = cutOfDay(day);
    denom += cut;
    const doc = fetched.map[day];
    if (!doc) { daily.push({ day: day, rec: 0, gap: 0, segs: 0, noData: true }); continue; }
    withData++;
    /* 0=周日 … 6=周六（与 JS getDay 一致，前端同一套映射） */
    const wd = new Date(day + 'T12:00:00+08:00').getDay();
    let dRec = 0, dGap = 0, dSegs = 0;
    const arr = Array.isArray(doc.segs) ? doc.segs : [];
    arr.forEach(function (s) {
      if (!s || typeof s !== 'object') return;
      const a = Number(s.a) || 0;
      const b = (s.b === null || s.b === undefined) ? cut : (Number(s.b) || 0);
      const len = b - a;
      if (!(len > 0)) return;
      if (s.g) { dGap += len; return; }        // 显式「未记录」段：算时长，不算次数
      dRec += len; dSegs++;
      const name = String(s.i == null ? '（未命名）' : s.i);
      const cat = itemCat[name] || '未分类';
      /* --- V3：段长（时间颗粒度）--- */
      segLens.push(len);
      segBucket[len <= 15 ? 0 : len <= 30 ? 1 : len <= 60 ? 2
        : len <= 120 ? 3 : len <= 240 ? 4 : len <= 480 ? 5 : 6]++;
      /* --- V3：价值标签。t 是段的标签数组（一段可能有 2 个），
         所以 byTag 的 minutes 之和会大于总时长 —— 这是标签口径，不是重复计时，
         前端只用它做「构成占比」，不要拿它和 recordedMinutes 相加。 --- */
      const tg = Array.isArray(s.t) ? s.t : null;
      if (tg && tg.length) {
        taggedSegs++;
        if (!firstTagDay || day < firstTagDay) firstTagDay = day;
        if (day > lastTagDay) lastTagDay = day;
        for (let ti = 0; ti < tg.length; ti++) {
          const tn = String(tg[ti]);
          const tt = byTag[tn] || (byTag[tn] = { name: tn, minutes: 0, count: 0 });
          tt.minutes += len; tt.count++;
        }
      }
      /* 摊到小时：a 与 b 都是当天分钟数（0~1440），逐小时求交集长度。
         同时按分类记一份 —— 每小时的总量恒等于 60，只有「构成」在变，
         所以这张图必须画占比，画总量会是一条平线（实测已证实）。
         V3 再按「工作日 / 周末」拆两份：getDay() 0=周日、6=周六，
         所以 1~5 是工作日。实测赚钱营生在工作日 9 点是 29 分钟/小时，
         周末只有 3 分钟 —— 这是整套数据里区分度最大的一处。            */
      let hc = byHourCat[cat];
      if (!hc) hc = byHourCat[cat] = new Array(24).fill(0);
      const wkMap = (wd >= 1 && wd <= 5) ? byHourWk : byHourWe;
      let wc = wkMap[cat];
      if (!wc) wc = wkMap[cat] = new Array(24).fill(0);
      for (let hh = Math.floor(a / 60); hh < 24 && hh * 60 < b; hh++) {
        const lo = Math.max(a, hh * 60);
        const hi = Math.min(b, (hh + 1) * 60);
        if (hi > lo) { byHour[hh] += hi - lo; hc[hh] += hi - lo; wc[hh] += hi - lo; }
      }
      let o = byItem[name];
      if (!o) {
        o = byItem[name] = {
          name: name, cat: cat, minutes: 0, count: 0, maxSeg: 0, minSeg: 0,
          wd: [0, 0, 0, 0, 0, 0, 0], hr: new Array(24).fill(0)
        };
      }
      o.minutes += len;
      o.count += 1;
      if (len > o.maxSeg) o.maxSeg = len;
      if (!o.minSeg || len < o.minSeg) o.minSeg = len;
      o.wd[wd] += 1;
      o.hr[Math.min(23, Math.max(0, Math.floor(a / 60)))] += 1;
      const c = byCat[cat] || (byCat[cat] = { name: cat, minutes: 0, count: 0 });
      c.minutes += len; c.count += 1;
      /* V3：分类级的段长样本，循环后算中位/长段占比再删掉，不进返回体 */
      (c._lens || (c._lens = [])).push(len);
    });
    rec += dRec; gap += dGap; segs += dSegs;
    if (dSegs > 0) { if (wd >= 1 && wd <= 5) wkDays++; else weDays++; }
    daily.push({ day: day, rec: dRec, gap: dGap, segs: dSegs });
  }

  const itemList = Object.keys(byItem).map(function (k) {
    const o = byItem[k];
    let tw = -1, twMax = 0;
    o.wd.forEach(function (v, i) { if (v > twMax) { twMax = v; tw = i; } });
    let th = -1, thMax = 0;
    o.hr.forEach(function (v, i) { if (v > thMax) { thMax = v; th = i; } });
    return {
      name: o.name, cat: o.cat, minutes: o.minutes, count: o.count,
      avg: Math.round(o.minutes / o.count),
      maxSeg: o.maxSeg, minSeg: o.minSeg,
      topWeekday: tw, topHour: th
    };
  }).sort(function (x, y) { return y.minutes - x.minutes; });

  const catList = Object.keys(byCat).map(function (k) {
    const c = byCat[k];
    let med = 0, p90 = 0;
    if (c._lens && c._lens.length) {
      c._lens.sort(function (x, y) { return x - y; });
      med = tsQuantile(c._lens, 0.5);
      p90 = tsQuantile(c._lens, 0.9);
    }
    /* 三段话很重要，别删：
       ① medLen 是「这类事通常一次花多久」的中位数，比 avg 抗极端值。
          赚钱营生 medLen=240、爱好 medLen=37 —— 差 6 倍，这才有解释力；
          avg 会被「睡觉 8 小时」这种长段拉到没有意义。
       ② longRatio 是「这类事里有多少比例是 ≥2 小时的长段」，
          用来回答「哪类事必须留整块时间」。
       ③ _lens 必须删掉，否则每类几百个数字全塞进 JSON，返回体要涨十几倍。 */
    const longN = c._lens ? c._lens.filter(function (x) { return x >= 120; }).length : 0;
    const out = {
      name: c.name, minutes: c.minutes, count: c.count,
      medLen: med, p90Len: p90,
      longRatio: c.count ? Math.round(longN / c.count * 100) : 0
    };
    delete c._lens;
    return out;
  }).sort(function (x, y) { return y.minutes - x.minutes; });

  /* 段长分位数。用「最近秩」取值（不用线性插值）：分钟粒度上差不到 1 分钟，
     但结果是数据里真实存在的一段，不会出现 64.6 分钟这种不存在的值。 */
  segLens.sort(function (x, y) { return x - y; });
  const segStat = {
    n: segLens.length,
    min: segLens.length ? segLens[0] : 0,
    p10: tsQuantile(segLens, 0.1),
    p50: tsQuantile(segLens, 0.5),
    p90: tsQuantile(segLens, 0.9),
    max: segLens.length ? segLens[segLens.length - 1] : 0,
    avgLen: segs ? Math.round(rec / segs) : 0
  };
  const GB_LABELS = ['≤15分', '15-30分', '30-60分', '1-2时', '2-4时', '4-8时', '>8时'];
  /* 占比用「最大余数法」凑成整 100 —— 每桶各自四舍五入会得到
     10+16+22+18+13+17+5 = 101%，看起来像算错了。 */
  const grRaw = segBucket.map(function (n) { return segs ? n / segs * 100 : 0; });
  const grPct = grRaw.map(function (x) { return Math.floor(x); });
  let grLeft = segs ? 100 - grPct.reduce(function (a, b) { return a + b; }, 0) : 0;
  grRaw.map(function (x, i) { return { i: i, r: x - Math.floor(x) }; })
    .sort(function (a, b) { return b.r - a.r; })
    .forEach(function (o) { if (grLeft > 0) { grPct[o.i]++; grLeft--; } });
  const segGrain = segBucket.map(function (n, i) {
    return { label: GB_LABELS[i], n: n, pct: grPct[i] };
  });

  /* 每小时按分类的分钟数。hours 是 24 个数的数组，索引即小时。
     排序与 byCat 完全一致 —— 前端两处取同一个色板下标，颜色才对得上。 */
  const hourCatList = Object.keys(byHourCat).map(function (k) {
    const hrs = byHourCat[k];
    let tot = 0;
    hrs.forEach(function (v) { tot += v; });
    return { name: k, minutes: tot, hours: hrs };
  }).sort(function (x, y) { return y.minutes - x.minutes; });

  /* 工作日 / 周末两组，分类集合严格按 hourCatList 的顺序对齐 ——
     前端两处取同一个色板下标，颜色才对得上；某类只出现在周末的话，
     工作日那份补 0 数组，而不是让它缺席（缺席会让图例错位）。 */
  function tsSide(m) {
    return hourCatList.map(function (c) {
      return { name: c.name, hours: m[c.name] || new Array(24).fill(0) };
    });
  }

  /* 价值标签：按分钟倒序。minutes 是标签口径（一段多标签会重复计），
     前端只用它算构成占比，绝不能和 recordedMinutes 相加。 */
  const tagList = Object.keys(byTag).map(function (k) {
    return byTag[k];
  }).sort(function (x, y) { return y.minutes - x.minutes; });

  return {
    from: from, to: to, spanDays: fetched.totalDays, usedDays: fetched.usedDays,
    daysWithData: withData, daysWithoutData: fetched.totalDays - withData,
    totalMinutes: denom, recordedMinutes: rec, gapMinutes: gap,
    notYetMinutes: Math.max(0, denom - rec - gap),
    segments: segs,
    byItem: itemList, byCat: catList, daily: daily,
    byHour: byHour, byHourCat: hourCatList,
    /* ---- V3 新增（全部只加字段，旧字段一个没改）---- */
    segStat: segStat, segGrain: segGrain,
    byHourWk: tsSide(byHourWk), byHourWe: tsSide(byHourWe),
    dayCount: { wk: wkDays, we: weDays },
    byTag: tagList,
    tagInfo: {
      taggedSegs: taggedSegs, totalSegs: segs,
      from: firstTagDay, to: lastTagDay
    },
    degraded: fetched.degraded, capped: fetched.capped
  };
}

/** 分位数（最近秩）。arr 必须是已升序排好的数组。 */
function tsQuantile(arr, p) {
  if (!arr || !arr.length) return 0;
  const i = Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1));
  return arr[i];
}

/**
 * GET /todo/timestats?days=30      最近 N 天（默认 30，上限 400）
 * GET /todo/timestats?from=&to=   自定义区间
 * 可选 &compare=0 关掉「上一周期」对比（省一次取数）
 *
 * 登录态只读 —— /todo/* 整组都是全私有，这里复用同一套 authOf。
 */
async function routeTodoTimestats(e, h) {
  const a = await authOf(h);
  if (!a) return fail(401, '登录态无效或已过期，请重新登录');
  const qs = (e && e.queryStringParameters) || {};
  const metaDoc = await readDoc(TL_META_COLL, 'meta');
  const cov = (metaDoc && metaDoc.coverage) || {};
  const endDefault = isDateStr(cov.to) ? String(cov.to) : shDateStr();

  const to = isDateStr(qs.to) ? String(qs.to) : endDefault;
  let from;
  /* ?all=1：「全部」= App 上报的覆盖区间。
     为什么不能直接 days=1500：那样会把 2023-04-26 之前的天数也算进分母，
     日均和覆盖率会被稀释成假数字。 */
  if (String(qs.all || '') === '1' && isDateStr(cov.from)) {
    from = String(cov.from);   // to 已在上方默认取到 cov.to
  } else if (isDateStr(qs.from)) {
    from = String(qs.from);
  } else {
    let n = parseInt(qs.days, 10);
    if (!(n > 0)) n = TS_DEF_DAYS;
    if (n > TS_MAX_DAYS) n = TS_MAX_DAYS;
    from = shiftDate(to, -(n - 1));
  }
  if (from > to) return fail(400, 'from 不能晚于 to');
  const span = daysCount(from, to);
  if (span > TS_MAX_DAYS) return fail(400, '区间最多 ' + TS_MAX_DAYS + ' 天，当前 ' + span + ' 天');

  const t0 = Date.now();
  const cur = await tsAgg(from, to, metaDoc, TS_MAX_DAYS);

  /* 上一周期：紧邻的同长度窗口，供「对比上一周期 ±x%」用 */
  let prev = null;
  if (String(qs.compare || '1') !== '0') {
    const pTo = shiftDate(from, -1);
    const pFrom = shiftDate(pTo, -(span - 1));
    try {
      const p = await tsAgg(pFrom, pTo, metaDoc, TS_MAX_DAYS);
      prev = {
        from: pFrom, to: pTo,
        recordedMinutes: p.recordedMinutes, gapMinutes: p.gapMinutes,
        segments: p.segments, daysWithData: p.daysWithData
      };
    } catch (err) { prev = null; }   // 对比失败不该拖垮主数据
  }

  const unclassified = cur.byItem.filter(function (it) { return it.cat === '未分类'; })
    .map(function (it) { return it.name; });

  return ok({
    range: { from: from, to: to, spanDays: span },
    coverage: { from: cov.from || '', to: cov.to || '', days: Number(cov.days) || 0 },
    totals: {
      recordedMinutes: cur.recordedMinutes, gapMinutes: cur.gapMinutes,
      notYetMinutes: cur.notYetMinutes, totalMinutes: cur.totalMinutes,
      segments: cur.segments,
      daysWithData: cur.daysWithData, daysWithoutData: cur.daysWithoutData
    },
    byItem: cur.byItem,
    byCat: cur.byCat,
    daily: cur.daily,
    byHour: cur.byHour,
    byHourCat: cur.byHourCat,
    /* V3：时间颗粒度 / 工作日vs周末 / 价值标签 —— 纯新增，旧字段不变 */
    segStat: cur.segStat,
    segGrain: cur.segGrain,
    byHourWk: cur.byHourWk,
    byHourWe: cur.byHourWe,
    dayCount: cur.dayCount,
    byTag: cur.byTag,
    tagInfo: cur.tagInfo,
    prev: prev,
    notes: {
      countRule: '一段算一次；跨天 00:00 被切开算两次，不做合并',
      gapRule: '标记为「未记录」的段不计入次数，单独统计分钟数',
      unclassified: unclassified,
      unclassifiedNote: unclassified.length
        ? '这些事项在 App 里没配分类，网页按「未分类」显示，不做猜测'
        : '',
      itemCount: cur.byItem.length,
      categoryCount: cur.byCat.length,
      degraded: cur.degraded || '',
      capped: !!cur.capped
    },
    elapsedMs: Date.now() - t0
  });
}

/** 时间日志 · 第 1 层：概览 */
async function aiTimelogOverview(meta) {
  const cov = (meta && meta.coverage) || {};
  const items = (meta && Array.isArray(meta.items)) ? meta.items : [];
  const cats = (meta && Array.isArray(meta.categories)) ? meta.categories : [];
  const today = shDateStr();
  const hasCov = isDateStr(cov.from) && isDateStr(cov.to);
  const from = hasCov ? cov.from : today;
  const to = hasCov ? cov.to : today;
  const spanDays = hasCov ? daysCount(from, to) : 0;
  // ★ 「真的有数据的天」与「首尾之间的日历天数」**必须分开报** ——
  //   实测用户这 652 天的区间跨度是 653 天（中间有一天没记录），
  //   只报一个数字的话，AI 拿它去除总数就会悄悄算错。
  const daysWithData = hasCov ? (Number(cov.days) || spanDays) : 0;
  // 「最近一段」的画像：结束点取 min(今天, 有数据的最后一天)，回看 7 天
  let recent = null;
  const rEnd = to < today ? to : today;
  const rStart = shiftDate(rEnd, -(AI_DEF_DAYS - 1));
  if (rStart <= rEnd) {
    try { recent = await timelogAgg(rStart, rEnd, meta, AI_MAX_DAYS); } catch (e) { recent = null; }
  }
  return {
    overview: true,
    coverage: {
      from: from, to: to,
      daysWithData: daysWithData,
      spanDays: spanDays,
      note: 'daysWithData = 真的有数据的天；spanDays = 首尾之间的日历天数。两者不等，说明中间有几天云端没有数据。'
    },
    size: {
      days: daysWithData,
      records: Number(meta && meta.segments) || 0,
      items: items.length, categories: cats.length,
      tags: (meta && Array.isArray(meta.tags)) ? meta.tags.length : 0
    },
    unit: '所有时长单位都是「分钟」；一天恒 1440 分钟。',
    timezone: 'Asia/Shanghai（本接口所有日期都按中国标准时间）',
    denominatorRule: '占比分母 = 已记录 + 未记录 = 到此刻（历史日 = 1440），不是恒定 1440。「还没到」的时间不算未记录。',
    note: '「某天没有数据」＝那天还没上云，**不等于**那天未记录 —— 两者本接口分开统计。',
    items: items.map(function (it) { return String(it.name); }),
    categories: cats.map(function (c) { return String(c.name); }),
    recent: recent ? {
      from: recent.from, to: recent.to,
      daysWithData: recent.daysWithData, daysWithoutData: recent.daysWithoutData,
      recordedMinutes: recent.recordedMinutes, gapMinutes: recent.gapMinutes,
      topItems: topEntries(recent.byItem, 8)
    } : null,
    lastSync: (meta && meta.lastSyncAt) || null
  };
}

/** 时间日志 · 第 2 层：聚合（summary=day|month|year|item|category） */
function aiTimelogSummary(agg, by) {
  const mode = String(by || 'day');
  if (mode === 'item') {
    const rows = topEntries(agg.byItem, 500).map(function (e) {
      return {
        item: e.name, category: agg.itemCat[e.name] || '未分类',
        minutes: e.minutes, share: pct(e.minutes, agg.totalMinutes),
        perDay: agg.daysWithData ? Math.round(e.minutes / agg.daysWithData) : 0
      };
    });
    return {
      summaryBy: 'item', from: agg.from, to: agg.to,
      denominatorMinutes: agg.totalMinutes, daysWithData: agg.daysWithData,
      daysWithoutData: agg.daysWithoutData, items: rows, degraded: agg.degraded || undefined
    };
  }
  if (mode === 'category') {
    const rows = topEntries(agg.byCat, 100).map(function (e) {
      return { category: e.name, minutes: e.minutes, share: pct(e.minutes, agg.totalMinutes) };
    });
    return {
      summaryBy: 'category', from: agg.from, to: agg.to,
      denominatorMinutes: agg.totalMinutes, daysWithData: agg.daysWithData,
      daysWithoutData: agg.daysWithoutData, categories: rows, degraded: agg.degraded || undefined
    };
  }
  // day / month / year：先按天，再按粒度归并
  const keyFn = mode === 'year' ? yearOf : (mode === 'month' ? monthOf : function (d) { return d; });
  const buckets = Object.create(null);
  const order = [];
  agg.days.forEach(function (d) {
    if (d.noData) return;
    const k = keyFn(d.day);
    if (!buckets[k]) {
      buckets[k] = { key: k, rec: 0, gap: 0, denom: 0, days: 0, byItem: Object.create(null) };
      order.push(k);
    }
    const b = buckets[k];
    b.rec += d.rec; b.gap += d.gap; b.denom += d.cut; b.days++;
    sumInto(b.byItem, d.byItem);
  });
  const rows = order.sort().map(function (k) {
    const b = buckets[k];
    return {
      key: b.key, days: b.days,
      recordedMinutes: b.rec, gapMinutes: b.gap, denominatorMinutes: b.denom,
      gapRate: pct(b.gap, b.denom),
      topItems: topEntries(b.byItem, 6)
    };
  });
  return {
    summaryBy: mode, from: agg.from, to: agg.to,
    denominatorMinutes: agg.totalMinutes,
    daysWithData: agg.daysWithData, daysWithoutData: agg.daysWithoutData,
    rows: rows, degraded: agg.degraded || undefined
  };
}

/** 时间日志 · 第 2 层：明细（逐天） */
function aiTimelogDetail(agg) {
  const days = [];
  agg.days.forEach(function (d) {
    if (d.noData) return;
    days.push({
      day: d.day, cut: d.cut, recordedMinutes: d.rec, gapMinutes: d.gap,
      items: topEntries(d.byItem, 100)
    });
  });
  return {
    detail: true, from: agg.from, to: agg.to,
    daysWithData: agg.daysWithData, daysWithoutData: agg.daysWithoutData,
    totalMinutes: agg.totalMinutes, recordedMinutes: agg.recordedMinutes, gapMinutes: agg.gapMinutes,
    days: days, degraded: agg.degraded || undefined, capped: agg.capped || undefined
  };
}

/* ---- 时间日志的 Markdown 渲染 ---- */
function mdTimelogOverview(v, apiRoot, token) {
  const L = [];
  L.push('# 时间日志 · 概览');
  L.push('');
  L.push('- 覆盖范围：' + v.coverage.from + ' → ' + v.coverage.to +
    '（有数据 ' + v.coverage.daysWithData + ' 天／区间 ' + v.coverage.spanDays + ' 天）');
  if (v.freshness) L.push('- ⚠️ 数据新鲜度：' + v.freshness.note);
  L.push('- 规模：' + v.size.records + ' 段记录 / ' + v.size.items + ' 个事项 / ' + v.size.categories + ' 个分类 / ' + v.size.tags + ' 个标签');
  L.push('- 时区：' + v.timezone + '；单位：分钟，一天恒 1440 分钟');
  L.push('- 口径：' + v.denominatorRule);
  L.push('- 注意：' + v.note);
  if (v.lastSync) L.push('- 最后同步：' + v.lastSync);
  L.push('');
  L.push('## 事项（' + v.size.items + ' 个）');
  L.push(v.items.join('、'));
  L.push('');
  L.push('## 分类（' + v.size.categories + ' 个）');
  L.push(v.categories.join('、'));
  if (v.recent) {
    L.push('');
    L.push('## 最近 ' + v.recent.from + ' → ' + v.recent.to);
    L.push('- 有数据 ' + v.recent.daysWithData + ' 天 / 无数据 ' + v.recent.daysWithoutData + ' 天');
    L.push('- 已记录 ' + dur(v.recent.recordedMinutes) + '，未记录 ' + dur(v.recent.gapMinutes));
    L.push('');
    L.push(mdTable(['事项', '合计'], v.recent.topItems.map(function (e) { return [e.name, dur(e.minutes)]; })));
  }
  L.push('');
  /* ★ 下钻链接必须是**带 token 的绝对地址**（2026-10-17 修）。
     原来写的是相对路径 `?summary=month…`，AI 照着拼会直接撞 401 ——
     然后它会告诉用户「这个接口可能失效了」。aiAbs 在拿不到 host 时会退回相对路径，
     所以网关不传 host 的场景也不会更差。 */
  L.push('> 下一步（下面都是可直接访问的完整地址）：');
  L.push('- 按月聚合：`' + aiAbs(apiRoot, '/ai/timelog?summary=month&from=' + v.coverage.from, token) + '`');
  L.push('- 按事项聚合：`' + aiAbs(apiRoot, '/ai/timelog?summary=item&from=' + v.coverage.from + '&to=' + v.coverage.to + '&format=md', token) + '`');
  L.push('- 按分类聚合：`' + aiAbs(apiRoot, '/ai/timelog?summary=category&from=' + v.coverage.from + '&format=md', token) + '`');
  L.push('- 最近 7 天明细：`' + aiAbs(apiRoot, '/ai/timelog?from=' + shiftDate(v.coverage.to, -6) + '&to=' + v.coverage.to + '&format=md', token) + '`');
  return L.join('\n');
}
function mdTimelogSummary(v) {
  const label = { day: '天', month: '月', year: '年', item: '事项', category: '分类' }[v.summaryBy] || v.summaryBy;
  const L = ['# 时间日志 · 按' + label + '聚合', ''];
  L.push('范围：' + v.from + ' → ' + v.to + '　分母（已记录 + 未记录）：' + dur(v.denominatorMinutes));
  if (v.daysWithoutData) L.push('（其中有 ' + v.daysWithoutData + ' 天云端没数据，未计入）');
  L.push('');
  if (v.summaryBy === 'item') {
    L.push(mdTable(['事项', '分类', '合计', '占比', '日均'],
      v.items.map(function (e) { return [e.item, e.category, dur(e.minutes), e.share + '%', dur(e.perDay)]; })));
  } else if (v.summaryBy === 'category') {
    L.push(mdTable(['分类', '合计', '占比'],
      v.categories.map(function (e) { return [e.category, dur(e.minutes), e.share + '%']; })));
  } else {
    L.push(mdTable(['时段', '天数', '已记录', '未记录', '未记录率', '主要去向'],
      v.rows.map(function (r) {
        return [r.key, r.days, dur(r.recordedMinutes), dur(r.gapMinutes), r.gapRate + '%',
          r.topItems.slice(0, 3).map(function (t) { return t.name + ' ' + dur(t.minutes); }).join('、')];
      })));
  }
  if (v.degraded) { L.push(''); L.push('> ⚠️ ' + v.degraded); }
  return L.join('\n');
}
function mdTimelogDetail(v) {
  const L = ['# 时间日志 · 明细', ''];
  L.push('范围：' + v.from + ' → ' + v.to + '　已记录 ' + dur(v.recordedMinutes) + '／未记录 ' + dur(v.gapMinutes));
  L.push('');
  v.days.forEach(function (d) {
    L.push('## ' + d.day);
    L.push(mdTable(['事项', '时长'], d.items.map(function (e) { return [e.name, dur(e.minutes)]; })));
    L.push('');
  });
  if (v.daysWithoutData) L.push('> 区间内有 ' + v.daysWithoutData + ' 天在云端没有数据（≠ 那天未记录）。');
  if (v.capped) L.push('> ⚠️ 区间被截断到 ' + AI_MAX_DAYS + ' 天。');
  return L.join('\n');
}

/** GET /api/ai/timelog */
async function routeAiTimelog(event, headers) {
  const token = await aiAuthToken(event, headers);
  if (!token) return ai401();
  const q = aiQ(event);
  const apiRoot = aiApiRoot(headers);
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'timelog')) return ai403();

  const cov = (meta && meta.coverage) || {};
  const today = shDateStr();
  let from = String(q.from || '').trim();
  let to = String(q.to || '').trim();
  if (from && !isDateStr(from)) return fail(400, 'from 需要 YYYY-MM-DD 格式');
  if (to && !isDateStr(to)) return fail(400, 'to 需要 YYYY-MM-DD 格式');
  const summary = String(q.summary || '').trim().toLowerCase();
  if (summary && ['day', 'month', 'year', 'item', 'category'].indexOf(summary) < 0) {
    return fail(400, 'summary 只支持 day / month / year / item / category');
  }

  // 第 1 层：什么都没带 → 概览
  if (!from && !to && !summary) {
    const v = await aiTimelogOverview(meta);
    v.today = today;
    v.freshness = freshness(meta);
    return mdOrJson(q, mdTimelogOverview(v, apiRoot, token), { timelog: v });
  }

  // 补默认范围：明细默认最近 7 天，聚合默认最近 30 天
  if (!from && !to) {
    to = today;
    from = shiftDate(to, -((summary ? 30 : AI_DEF_DAYS) - 1));
  } else {
    if (!to) to = (isDateStr(cov.to) && cov.to < today && !summary) ? cov.to : today;
    if (!from) from = shiftDate(to, -(AI_DEF_DAYS - 1));
  }
  if (to < from) { const t = from; from = to; to = t; }
  const cap = summary ? AI_MAX_DAYS_SUMMARY : AI_MAX_DAYS;
  const n = daysCount(from, to);
  if (n > cap) {
    return fail(400, '区间过大（' + n + ' 天 > ' + cap + ' 天）。' +
      (summary ? '请先按年聚合，或缩小范围。' : '请缩小范围，或改用 ?summary=month 聚合。'));
  }

  const agg = await timelogAgg(from, to, meta, cap);
  if (summary) {
    const v = aiTimelogSummary(agg, summary);
    v.coverage = cov;
    v.today = today;
    v.freshness = freshness(meta);
    v.timezone = 'Asia/Shanghai';
    return mdOrJson(q, mdTimelogSummary(v), { summary: v });
  }
  const v = aiTimelogDetail(agg);
  v.today = today;
  v.freshness = freshness(meta);
  v.timezone = 'Asia/Shanghai';
  return mdOrJson(q, mdTimelogDetail(v), { detail: v });
}

/* =========================================================
 * AI 接口 · 已在云上的数据集（people / footprint）
 * ========================================================= */
async function routeAiPeople(event, headers) {
  if (!(await aiAuthToken(event, headers))) return ai401();
  const q = aiQ(event);
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'people')) return ai403();

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, PEOPLE_KEY); } catch (e) { doc = null; }
  const items = (doc && Array.isArray(doc.items)) ? doc.items : [];

  const id = String(q.id || '').trim();
  if (id) {
    let hit = null;
    items.forEach(function (p) { if (p && String(p.id) === id) hit = p; });
    if (!hit) return fail(404, '没有这个 id 的人物');
    const one = briefOf(stripPrivate(hit), 400);
    const md = ['# ' + String(hit.name || hit.title || id), '',
      '```json', JSON.stringify(one, null, 2), '```'].join('\n');
    return mdOrJson(q, md, { person: one });
  }

  const people = items.map(function (p) { return briefOf(stripPrivate(p), 120); });
  const v = {
    total: people.length,
    census: census(items, 12),
    people: people,
    note: '私密评价与私密写真不下发（云端也解不开密文）。'
  };
  const md = ['# 追星档案 · 目录（' + people.length + ' 位）', '',
    mdTable(['id', '姓名', '简介'],
      people.map(function (p) {
        return [p.id || '', p.name || p.title || '',
          String(p.desc || p.intro || p.note || p.summary || '').slice(0, 60)];
      })),
    '', '> 用 `/api/ai/people?id=<id>&format=md` 读单人完整档案。'].join('\n');
  return mdOrJson(q, md, { people: v });
}

async function routeAiFootprint(event, headers) {
  if (!(await aiAuthToken(event, headers))) return ai401();
  const q = aiQ(event);
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'footprint')) return ai403();

  let doc = null;
  try { doc = await readDoc(MEDIA_COLL, MAP_KEY); } catch (e) { doc = null; }
  const items = (doc && Array.isArray(doc.items)) ? doc.items : [];
  const cats = (doc && Array.isArray(doc.categories)) ? doc.categories : [];
  const catOf = function (it) { return String((it && (it.category || it.cat)) || '').trim(); };
  const catName = Object.create(null);
  cats.forEach(function (c) {
    const k = String((c && (c.key || c.id)) || '').trim();
    if (k) catName[k] = String((c && c.name) || k);
  });

  /* ★ 分类字段是 `category`，**不是 `type`**。
     ⚠️ 2026-10-17 修：这里原来筛 `it.type`，而地图条目的 `type` 恒为 'map'
        （那是「属于哪个数据集」的标识）→ `?type=food` 恒返回 200 + `shown: 0`，
        还回显 `typeFilter` 假装筛过了。AI 照目录里的例子调用，会得出
        「用户没有任何美食 / 景点收藏」—— 而且**完全察觉不到自己错了**。
     现在：category 为主、type 作历史别名；未知值一律 400 ——
        「我筛错了」必须能和「确实没有」区分开，否则 AI 只能猜一个讲给用户听。 */
  const rawType = String(q.category || q.type || '').trim();
  const known = Object.keys(catName);
  items.forEach(function (it) {
    const k = catOf(it);
    if (k && known.indexOf(k) < 0) known.push(k);
  });
  if (rawType && known.indexOf(rawType) < 0) {
    return fail(400, '未知类型：' + rawType + '（可用：' +
      (known.join(' / ') || '（数据里还没出现任何分类）') + '）');
  }
  const list = rawType ? items.filter(function (it) { return catOf(it) === rawType; }) : items;
  const points = list.map(function (it) { return briefOf(it, 80); });

  /* ★ 按 `category` 统计。原来按 `it.type` 统计 → 恒为 `{map: 463}`，
     与本响应里的 `census.category`（sight 211 / fun 42 / food 29 / wishlist 181）
     自相矛盾；AI 看到两个打架的分布只会更迷惑。 */
  const byCategory = Object.create(null);
  items.forEach(function (it) {
    const k = catOf(it) || '未标类型';
    byCategory[k] = (byCategory[k] || 0) + 1;
  });

  const v = {
    total: items.length, categoryFilter: rawType || null, shown: points.length,
    byCategory: byCategory,
    categoryNames: catName,
    categories: cats.map(function (c) { return briefOf(c, 40); }),
    census: census(items, 12),
    points: points
  };
  const md = ['# 足迹点位 · ' +
    (rawType ? ('类型 ' + rawType + (catName[rawType] ? '（' + catName[rawType] + '）' : '')) : '全部') +
    '（' + points.length + ' / 共 ' + items.length + '）', '',
    '按类型：' + Object.keys(byCategory).map(function (k) { return k + ' ' + byCategory[k]; }).join('、'), '',
    mdTable(['名称', '类型', '坐标', '备注'],
      points.slice(0, 200).map(function (p) {
        const coord = (p.lat != null && p.lng != null) ? (p.lat + ',' + p.lng) : '';
        return [p.name || '', p.category || '', coord,
          String(p.content || '').replace(/\s+/g, ' ').slice(0, 40)];
      }))].join('\n');
  return mdOrJson(q, md, { footprint: v });
}

/* =========================================================
 * AI 接口 · 学习库（阶段 K）
 * ---------------------------------------------------------
 * ⚠️ 数据逻辑写在 `learn.js` 里（与 /learn/* 同一份集合常量与分页工具），
 *    这里只做三件事：只读 token 鉴权 → aiDisabled 软关闭 → 转发。
 * ⚠️ `learnLib()` 是**惰性 require**（见下面的注释）：learn.js 有加载期错误时，
 *    只让这一个接口 500，不会把 /ai 目录和其它几十条路由一起拖下水。
 * ========================================================= */
async function routeAiLearn(event, headers) {
  if (!(await aiAuthToken(event, headers))) return ai401();
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'learn')) return ai403();
  return learnLib().aiLearn(aiQ(event), {
    ok: ok, fail: fail, mdOrJson: mdOrJson, mdTable: mdTable
  });
}

/**
 * GET /api/ai/todo
 * ---------------------------------------------------------
 * 事项台的 AI 只读出口（2026-10-28 加）。
 * ★ 用的仍是**只读 token**（tl_readtoken/ai.token），与 /todo/* 的登录态 token 是两套：
 *   AI 拿到 URL 里的只读 token 也只能读，改不了任何东西。
 * ★ 数据新鲜度：与 timelog 不同，事项是**实时写库**（前端直接写 CloudBase），
 *   没有「同步延迟」这回事，所以这里不需要 dataThrough/lagDays。
 *   ⚠️ 唯一的例外是「重复任务的当日实例」：它由 /todo/boot 懒结算生成。
 *      如果 AI 在用户当天还没打开过事项台时来读，今天的日报实例可能还没生成 ——
 *      所以这里也顺手补一次，保证 AI 看到的就是今天的真实样子。
 */
async function routeAiTodo(event, headers) {
  if (!(await aiAuthToken(event, headers))) return ai401();
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'todo')) return ai403();
  /* 补今天的重复实例：AI 也是「读者之一」，谁读谁补，和 boot 同一口径 */
  try { await todoLib()._internal.ensureInstances(null); } catch (e) { /* 补不出来不影响读 */ }
  return todoLib().aiTodo(aiQ(event), {
    ok: ok, fail: fail, mdOrJson: mdOrJson, mdTable: mdTable
  });
}

/**
 * POST /api/ai/todo/write
 * ---------------------------------------------------------
 * 事项台的 AI **写**出口（2026-10-28 加，P0）。
 *
 * ★ 这是全站**第二条** AI 写通道（第一条是 /tl/sync，只能写时间日志）。
 *   上面那段注释写着「AI 接口方法一律写死 GET，写方法直接 405 ——
 *   『不让 AI 手滑写数据』由结构保证」。这里刻意开了口子，所以要多付代价：
 *     ① 独立路径（不是给 /ai/todo 换方法）—— 日后审计一眼能看出哪些请求是写的
 *     ② 独立 token（todo_writetoken/ai）—— 只读 token 依然一个字节都写不了
 *     ③ 独立总闸（tl_meta.aiWriteDisabled）—— 能只关写、不关读
 *     ④ 落库侧（todo.js 的 aiTodoWrite）动作白名单 + 禁硬删 + 单次 20 条上限
 *   口子开了，但四条锁都得在。
 *
 * ★ 方法从 'POST' 放宽为不限（2026-10-28 改）：GET 现在返回**字段自描述**。
 *   原来 GET 只回「请使用 POST」—— AI 拿到这一句话，既不知道字段叫什么、
 *   也不知道有哪些动作，只能一条条试着发，看上去就是「小心翼翼地探测」。
 *   放宽后仍需写 token 才能看，不泄露任何数据，只是把用法讲清楚。
 *   写操作仍然只认 POST：方法在里面判，别的动词一律 405。
 * ★ 部分成功仍返回 200：批量落 5 条错 1 条时，AI 最需要知道的是「哪 4 条成了」，
 *   而不是一个笼统的 400。
 */
async function routeAiTodoWrite(event, headers) {
  if (!(await todoWriteAuth(event, headers))) {
    return fail(401, '未授权。写接口用的是**独立的写 token**（不是只读 token）——' +
      '请确认地址或请求头里带的是 todo_writetoken/ai 的 token。');
  }
  const method = String((event && event.httpMethod) || 'GET').toUpperCase();
  /* 自描述放最前：它不改数据，也不该被「AI 写入已关闭」挡住 ——
     关掉写权限时，调用方更需要知道为什么、怎么开。 */
  if (method === 'GET' || method === 'HEAD') {
    return todoLib().aiWriteSpec(aiQ(event), { ok: ok, fail: fail, mdOrJson: mdOrJson });
  }
  if (method !== 'POST') return fail(405, '写操作用 POST；GET 可以看字段自描述。');

  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'todo')) return ai403();
  if (!aiWritableOf(meta, 'todo')) {
    return fail(403, '事项台的 AI 写入已被关闭（tl_meta/aiWriteDisabled 里列着 todo）。' +
      '读取不受影响，仍可用 GET /api/ai/todo。');
  }
  /* 写之前先补今天的重复实例：AI 想说「把今天的日报打勾」时，那条实例得先存在 */
  try { await todoLib()._internal.ensureInstances(null); } catch (e) { /* 补不出来不影响写 */ }
  return todoLib().aiTodoWrite(bodyOrEmpty(event));
}

/* 思想集的 AI 写通道（2026-12-04 加）。
   与事项台写通道同构，差别只有两处：
     1) 凭证是 th_writetoken/ai；
     2) **写不进「已定」** —— 这条限制在 thoughtsLib().applyWrite 内部，
        刻意不放在这里：路由只该回答「你是谁、写开关开没开」，
        「你能写成什么样」是业务规则，跟着模块走才不会漏。
   aiWriteDisabled 里列 thoughts 即可整体关掉写入（读不受影响）。 */
async function routeAiThoughtsWrite(event, headers) {
  if (!(await thoughtsWriteAuth(event, headers))) {
    return fail(401, '未授权。写接口用的是**独立的写 token**（th_writetoken/ai），' +
      '不是只读 token —— 只读 token 打到这里一律 401。');
  }
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'thoughts')) return ai403();
  if (!aiWritableOf(meta, 'thoughts')) {
    return fail(403, '思想集的 AI 写入已被关闭（tl_meta/aiWriteDisabled 里列着 thoughts）。' +
      '读取不受影响。');
  }
  let body = {};
  try { body = parseBody(event) || {}; } catch (e) { return fail(400, '请求体不是合法 JSON'); }
  const r = await thoughtsLib().applyWrite(body, body.writer);
  if (!r.ok) return fail(r.code || 400, r.msg);
  return ok(r);
}

/* =========================================================
 * AI 接口 · 分页与统计小工具（2026-10-17 加）
 * ========================================================= */
const AI_LIMIT_DEF = 100;
const AI_LIMIT_MAX = 500;
/** 统一 limit/offset 解析：解析失败回落默认，绝不静默放大 */
function aiInt(v, def, min, max) {
  const n = parseInt(v, 10);
  if (!isFinite(n)) return def;
  return Math.max(min, Math.min(max, n));
}
/** 高频取值 TopN（creator / region 这类高基数字段用，census 只会给 distinct 数） */
function topKeys(items, key, n) {
  const acc = Object.create(null);
  (items || []).forEach(function (it) {
    const v = it && it[key];
    if (v == null || v === '') return;
    const k = String(v);
    acc[k] = (acc[k] || 0) + 1;
  });
  return Object.keys(acc).map(function (k) { return { name: k, n: acc[k] }; })
    .sort(function (a, b) { return b.n - a.n; })
    .slice(0, n || 10);
}
function yearRange(items) {
  let from = null, to = null;
  (items || []).forEach(function (it) {
    const y = String((it && it.year) || '').trim();
    if (!/^\d{4}$/.test(y)) return;
    if (from === null || y < from) from = y;
    if (to === null || y > to) to = y;
  });
  return { from: from, to: to };
}

/* =========================================================
 * AI 接口 · 收藏清单镜像端点（/api/ai/collections，2026-10-17 加）
 * ---------------------------------------------------------
 * 为什么要有它：AI 通道原来直接指向博客前端的 `/media/list?type=movie` ——
 *   那条接口是给影视页「一次渲染 1868 条」设计的，实测 1 663 323 B（≈46 万 token），
 *   拉一次就把 AI 的上下文撑爆；而且它根本不认 &format=md。
 * ★ 公开接口 `/media/list` **一个字节都不动**（影视页在依赖它的响应形状）——
 *   这里是另开一条只读镜像：字段裁剪 + 分页 + 关键词搜索，只服务 AI。
 * ⚠️ 绝不允许出现 people / photos 这两个 key（见 routeList 里那段旁路注释 ——
 *   历史上出过 people 的 noteCipher 原样下发的真事故）。本端点只碰 MEDIA_TYPES 四个。
 * ========================================================= */
const AI_COLL_FIELDS = ['id', 'title', 'type', 'year', 'creator', 'region', 'rating', 'status', 'tags', 'added', 'private'];

async function routeAiCollections(event, headers) {
  const token = await aiAuthToken(event, headers);
  if (!token) return ai401();
  const q = aiQ(event);
  const apiRoot = aiApiRoot(headers);
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'collections')) return ai403();

  const docs = Object.create(null);
  await Promise.all(MEDIA_TYPES.map(async function (t) {
    try { docs[t] = await readDoc(MEDIA_COLL, t); } catch (e) { docs[t] = null; }
  }));
  const itemsOf = function (t) {
    const d = docs[t];
    return (d && Array.isArray(d.items)) ? d.items : [];
  };

  const id = String(q.id || '').trim();
  const type = String(q.type || '').trim();
  const kw = String(q.q || '').trim().toLowerCase();
  const fields = String(q.fields || '').split(',').map(function (s) { return s.trim(); })
    .filter(function (s) { return !!s; });
  const wantSummary = fields.indexOf('summary') >= 0;
  const limit = aiInt(q.limit, AI_LIMIT_DEF, 1, AI_LIMIT_MAX);
  const offset = aiInt(q.offset, 0, 0, 1e9);

  if (fields.filter(function (f) { return f !== 'summary'; }).length) {
    return fail(400, 'fields 目前只支持 summary（收到：' + fields.join(',') + '）');
  }

  /* ---- 第 3 层：单条全文 ---- */
  if (id) {
    let hit = null, hitType = '';
    MEDIA_TYPES.forEach(function (t) {
      itemsOf(t).forEach(function (it) { if (it && String(it.id) === id) { hit = it; hitType = t; } });
    });
    if (!hit) return fail(404, '没有这个 id 的条目（id 形如 movie_00000 / anime_00012）');
    const one = stripPrivate(hit);
    const md = ['# ' + String(one.title || id), '',
      '- 类型：' + hitType + '　年份：' + (one.year || '—') + '　评分：' + (Number(one.rating) || 0) + '　状态：' + (one.status || '—'),
      '- 主创：' + (one.creator || '—') + '　地区：' + (one.region || '—'),
      '- 标签：' + ((one.tags && one.tags.length) ? one.tags.join('、') : '（无）'),
      '', '## 简介', String(one.summary || '（无简介）')].join('\n');
    return mdOrJson(q, md, {
      collection: {
        id: one.id, type: hitType, title: one.title, year: one.year, creator: one.creator,
        region: one.region, rating: one.rating, status: one.status, tags: one.tags || [],
        link: one.link || '', summary: one.summary || '', comment: one.comment || ''
      }
    });
  }

  /* ---- 第 1 层：不带 type 也不带 q → 概览（只报分布，不含任何明细）----
     ⚠️ 必须是「!type && !kw」：只带 q 时如果也走概览，就等于**静默丢掉筛选条件**，
        AI 会以为「搜宫崎 = 一部都没有」——和足迹那条 type 的坑一模一样。 */
  if (!type && !kw) {
    const per = [];
    MEDIA_TYPES.forEach(function (t) {
      if (!docs[t]) return;
      const its = itemsOf(t);
      per.push({
        type: t, total: its.length,
        years: yearRange(its),
        topCreators: topKeys(its, 'creator', 10),
        topRegions: topKeys(its, 'region', 8),
        byRating: census(its, 20).rating || {},
        byStatus: census(its, 20).status || {}
      });
    });
    const v = {
      overview: true,
      total: per.reduce(function (s, p) { return s + p.total; }, 0),
      types: per,
      fields: AI_COLL_FIELDS,
      note: '概览只报分布。明细：?type=movie&limit=100；搜索：?q=宫崎（匹配标题或主创）；单条全文：?id=movie_00000。' +
        '⚠️ 明细**默认不下发** summary（长简介）与 cover（封面图）—— 要长简介加 &fields=summary。',
      resNote: '资源下载清单不在这里，在公开接口 /res/list（31 条 / 15 KB，不用 token）。'
    };
    const md = ['# 收藏清单 · 概览', '',
      mdTable(['类型', '条数', '年份范围', '高频主创'],
        per.map(function (p) {
          return [p.type, String(p.total),
            (p.years.from ? (p.years.from + '–' + p.years.to) : '—'),
            p.topCreators.slice(0, 4).map(function (c) { return c.name + '×' + c.n; }).join('、') || '—'];
        })),
      '', '## 评分 / 状态分布'];
    per.forEach(function (p) {
      const rt = Object.keys(p.byRating).sort().map(function (k) { return k + '★ ' + p.byRating[k]; }).join('、') || '—';
      const st = Object.keys(p.byStatus).map(function (k) { return k + ' ' + p.byStatus[k]; }).join('、') || '—';
      md.push('- **' + p.type + '**：评分 ' + rt + '；状态 ' + st);
    });
    md.push('', '## 下一步（完整地址，可直接访问）');
    md.push('- 电影明细：`' + aiAbs(apiRoot, '/ai/collections?type=movie&limit=100&format=md', token) + '`');
    md.push('- 按关键词找：`' + aiAbs(apiRoot, '/ai/collections?type=anime&q=宫崎&format=md', token) + '`');
    return mdOrJson(q, md, { collections: v });
  }

  /* ---- 第 2 层：带 type → 明细分页；只带 q → 跨全部类型搜 ---- */
  let its = [];
  if (type) {
    if (MEDIA_TYPES.indexOf(type) < 0) {
      return fail(400, 'type 只支持 ' + MEDIA_TYPES.join(' / ') + '（收到：' + type + '）。' +
        '想看全部类型的概览就不带 type，别传空值。');
    }
    itemsOf(type).forEach(function (it) { its.push({ it: it, t: type }); });
  } else {
    MEDIA_TYPES.forEach(function (t) {
      itemsOf(t).forEach(function (it) { its.push({ it: it, t: t }); });
    });
  }
  if (kw) {
    its = its.filter(function (x) {
      return String(x.it.title || '').toLowerCase().indexOf(kw) >= 0 ||
        String(x.it.creator || '').toLowerCase().indexOf(kw) >= 0;
    });
  }
  const total = its.length;
  const page = its.slice(offset, offset + limit);
  const list = page.map(function (x) {
    const o = {};
    AI_COLL_FIELDS.forEach(function (f) { if (x.it[f] !== undefined) o[f] = x.it[f]; });
    if (o.type === undefined) o.type = x.t;      // 跨类型搜时补上「它属于哪个库」
    if (wantSummary) o.summary = String(x.it.summary || '');
    return o;
  });
  const v = {
    type: type || null, query: kw || null, total: total,
    offset: offset, limit: limit, returned: list.length,
    hasMore: (offset + list.length) < total,
    fields: AI_COLL_FIELDS.concat(wantSummary ? ['summary'] : []),
    items: list
  };
  const md = ['# 收藏清单 · ' + (type || '全部类型') + '（' + (list.length ? (offset + 1) + '–' + (offset + list.length) : '0') +
    ' / 共 ' + total + '）' + (kw ? '　关键词：' + kw : ''), '',
    mdTable(['id', '标题', '年份', '主创', '地区', '评分', '状态'],
      list.map(function (it) {
        return [it.id || '', String(it.title || '').slice(0, 30),
          String(it.year || ''), String(it.creator || '').slice(0, 18),
          String(it.region || '').slice(0, 10), String(it.rating || 0), String(it.status || '')];
      })),
    ''];
  if (!wantSummary) md.push('> 本次**未下发**长简介（summary）与封面（cover）。要长简介加 `&fields=summary`。');
  if (v.hasMore) md.push('> 还有更多：下一页 `&offset=' + (offset + list.length) + '`（limit 上限 ' + AI_LIMIT_MAX + '）。');
  if (list.length) md.push('> 单条全文：`' + aiAbs(apiRoot, '/ai/collections?id=' + list[0].id, token) + '`');
  return mdOrJson(q, md.join('\n'), { collections: v });
}

/* =========================================================
 * AI 接口 · 第 0 层目录
 * ---------------------------------------------------------
 * ★ 目录里直接给**绝对地址**（含 token）——AI 不用猜 host、不用猜前缀、
 *   不用猜「token 加在哪」。这一条能让「AI 自己发现并按需读」稳很多。
 * ========================================================= */
async function routeAiIndex(event, headers) {
  const token = await aiAuthToken(event, headers);
  if (!token) return ai401();
  const q = aiQ(event);
  const meta = await readAiMeta();
  const today = shDateStr();
  const cov = (meta && meta.coverage) || {};
  const hasCov = isDateStr(cov.from) && isDateStr(cov.to);
  const apiRoot = aiApiRoot(headers);

  /* ★ 瘦目录 / 速查卡（2026-11-11 加，日记 AI 提的需求）
     动机：完整目录实测 21.4 KB（约 5~6k token），而一次「今天说了什么」的正文才几百 token。
     写日记前每开一次工就读一遍完整目录，等于一次读掉几十天的量；
     想靠「存进记忆」省这笔钱又有过期风险（接口改了两版，她按旧理解连查错两次）。
     → 给一条便宜、每次都准的校准入口：只返回「数据集名 + 一句话用途 + 可直接 GET 的地址」。
     ★ 同源：一律从 AI_DATASETS + aiEnabledOf(meta) 生成，**不维护第二份清单**；
       以后加数据集只要补一个 card 字段（不补也能跑，退化到截 what 的第一句）。
     ★ 不带 brief 参数时走的仍是下面原有的完整路径，一个字节都不变。 */
  if (aiCardReq(q)) return aiCardResp(q, token, apiRoot, meta, today);

  const datasets = AI_DATASETS.map(function (d) {
    /* ★ ownToken：给「确实需要独立凭据」的数据集留的通用机制（**当前无使用者**，
       语音记录已于 2026-11-07 改为共用站点 token）。
       它的作用是：若某数据集用自己的 token，就把端点的 token 参数留空，
       并用 authNote 说明该用哪一份 —— 因为拼上请求者的 token 必然 401，
       而 AI 只会看到「目录里写着的地址打不开」，无从判断是自己抄错还是权限问题。 */
    const useToken = d.ownToken ? '' : (d.public ? '' : token);
    const o = {
      key: d.key, title: d.title, mode: d.mode,
      what: d.what,
      url: aiAbs(apiRoot, d.endpoint, useToken),
      params: d.params,
      examples: (d.examples || []).map(function (e) { return aiAbs(apiRoot, e, useToken); })
    };
    if (d.ownToken) {
      o.authNote = '本接口不用上面那个本站只读 token，而是用「' + d.ownToken +
        '」对应的另一份 token（形如 ?token=xxx）。两份 token 不能互换，也不能混拼到一个地址里。';
    }
    if (d.summaryBy) o.summaryBy = d.summaryBy;
    if (d.note) o.note = d.note;
    /* 写通道声明（2026-10-28 加）：只给「地址 + 用法」，**绝不给写 token**。
       URL 里 aiAbs 的 token 参数传空串，是这里最要紧的一个空串。 */
    if (d.write) {
      o.write = Object.assign({}, d.write, { url: aiAbs(apiRoot, d.write.endpoint, '') });
      delete o.write.endpoint;
      o.write.aiEnabled = aiWritableOf(meta, d.key);
    }
    /* ★ 体积与上限必须让 AI 看见（B3）—— 目录里原来只有 timelog 标了规模，
       而且标的是**记录数**不是**字节数**。AI 拿到体积信息才会自己控制请求规模，
       这是「让 AI 自己守规矩」里成本最低的一招。 */
    if (d.size) o.size = d.size;
    if (d.limits) o.limits = d.limits;
    o.authRequired = !d.public;
    o.aiEnabled = aiEnabledOf(meta, d.key);
    if (d.key === 'timelog' && hasCov) {
      o.coverage = {
        from: cov.from, to: cov.to,
        daysWithData: Number(cov.days) || daysCount(cov.from, cov.to),
        spanDays: daysCount(cov.from, cov.to)
      };
      o.size = Object.assign({ measuredAt: today }, o.size || {}, {
        records: Number(meta && meta.segments) || 0,
        days: o.coverage.daysWithData
      });
    }
    return o;
  });
  const enabled = datasets.filter(function (d) { return d.aiEnabled; });
  const disabled = datasets.filter(function (d) { return !d.aiEnabled; });

  const briefUrl = aiAbs(apiRoot, '/ai/brief', token);
  const fresh = freshness(meta);
  /* ★ 博客正文**不在本接口里** —— 让 AI 直接去读公开的博客（用户 2026-10-17 拍板）。
     实测（2026-10-17）：atom.xml 641 330 B / 含**最近 20 篇全文**；
     sitemap.xml 521 条 URL（全部页面）；search.xml 2 207 242 B / 181 篇全文（太大，别整份拉）。
     所以这里只给「去哪读、怎么读」，不新增同步链路、不碰博客构建。 */
  const blog = {
    site: 'https://example.com/',
    feed: 'https://example.com/atom.xml',
    feedNote: 'Atom 订阅源，含**最近 20 篇的全文 HTML**（约 640 KB）。想读最近写的东西就用它，一次拿到 20 篇。',
    sitemap: 'https://example.com/sitemap.xml',
    sitemapNote: '全部页面 URL 清单（500+ 条，含每篇文章地址）。要读更早的文章，先从它取 URL，再逐篇抓那一个页面。',
    fullSearch: 'https://example.com/search.xml',
    fullSearchNote: '全站搜索索引，**含全部文章的正文**，但体积 2.2 MB —— 不要整份拉进上下文。',
    articles: 181,
    measuredAt: '2026-10-17',
    note: '博客是公开站点，任何能联网的 AI 都能直接读，本接口不为它单独做通道。' +
      '读法：要最近的文章用 atom.xml；要找更早的某篇，先用 sitemap.xml 取 URL 再抓那一页。'
  };

  const v = {
    owner: '用户',
    readonly: true,
    generatedAt: new Date().toISOString(),
    today: today,
    timezone: 'Asia/Shanghai',
    /* ★ 数据新鲜度（C1）—— 「数据到哪天」在目录层就要能看见 */
    freshness: fresh,
    brief: briefUrl,
    blog: blog,
    howToUse: [
      '本接口只读，所有路径仅接受 GET。先读这个目录，再按下面的 url 取具体数据 —— 不要一次全拉。',
      '下面的 url 都是**可直接访问的完整地址**（已经带好 token），直接用，不要自己拼。',
      '/api/ai/* 下的接口都支持加 &format=md（把内容贴进对话里时用它，人可读）；' +
        'authRequired=false 的那几条是博客前端接口，**一律返回 JSON、不认 format 参数**。',
      '不带参数访问某个数据集，返回的是它的「概览」；先看概览再决定要不要细读。',
      '★ 只想快速校准「有哪些数据集、地址是什么」而不需要细则时，用同一地址加 `&brief=1`' +
        '（或 `&format=card`）—— 返回约 3 KB 的速查卡，不含示例/上限/备注，比本目录小 7 倍。',
      '★ 每个数据集都标了 size（条数／未压缩字节／量测日期）。**先看 size 再决定拉多少** ——' +
        '超过 10 万字节的一律用 limit/offset 分页，或先加筛选条件（type / category / q）。',
      '★ 数据同步有延迟：云端最新数据只到 freshness.dataThrough，比今天早 freshness.lagDays 天。' +
        '回答「今天 / 昨天 / 最近几天」这类问题前**先看它**，不要假设数据到今天。',
      'token 失效会返回 401；此时请让我换一个新地址。',
      '时间日志的单位是分钟，一天恒 1440 分钟；「未记录」代表当时没记，不代表没发生。',
      'authRequired=false 的那些是本来就公开的接口，不需要 token。',
      '想「一眼看最近情况」就直接读 brief 那个地址（现成的 Markdown 简报，可加 &days=30）。',
      '想看用户写的文章正文，读下面 blog 段给的博客地址 —— 本接口只给阅读量排行，不给正文。'
    ],
    datasets: enabled,
    disabled: disabled.map(function (d) {
      return { key: d.key, title: d.title, note: '这个数据集被关掉了（tl_meta/aiDisabled）' };
    })
  };

  const L = ['# 用户的数据接口 · 目录', '',
    '只读接口。今天是 ' + today + '（东八区）。先看目录，再按下面的地址取数据。', '',
    '## ⚠️ 数据新鲜度（先看这个）',
    '- ' + fresh.note,
    '- dataThrough = ' + (fresh.dataThrough || '—') + '　lagDays = ' +
      (fresh.lagDays == null ? '—' : fresh.lagDays) + '　lastSync = ' + (fresh.lastSync || '—'), '',
    '## 现成简报',
    '- `' + briefUrl + '`　← 想一眼看最近情况就读这个（可加 `&days=30` / `&format=json`）', '',
    '## 可用数据集（' + enabled.length + '）'];
  enabled.forEach(function (d) {
    L.push('');
    L.push('### ' + d.title + '（`' + d.key + '`）');
    L.push('- 地址：`' + d.url + '`' + (d.authRequired ? '' : '　（公开，不需要 token）'));
    L.push('- 是什么：' + d.what);
    if (d.params && d.params.length) L.push('- 参数：`' + d.params.join('` `') + '`');
    if (d.summaryBy) L.push('- 可聚合维度：`' + d.summaryBy.join('` `') + '`');
    if (d.size) {
      L.push('- 体积（' + (d.size.measuredAt || '未标') + ' 实测）：' +
        (d.size.records != null ? (d.size.records + ' 条') : '') +
        (d.size.days != null ? ('／' + d.size.days + ' 天') : '') +
        (d.size.bytes != null ? ('／' + d.size.bytes + ' 字节') : '') +
        (d.size.hint ? ('　' + d.size.hint) : ''));
    }
    if (d.limits) {
      L.push('- 上限：' + Object.keys(d.limits).map(function (k) {
        const lv = d.limits[k];
        if (lv && typeof lv === 'object') {
          return k + '（默认 ' + (lv.def != null ? lv.def : '—') + ' / 上限 ' + (lv.max != null ? lv.max : '—') + '）';
        }
        return k + ' = ' + lv;
      }).join('、'));
    }
    if (d.coverage) L.push('- 覆盖：' + d.coverage.from + ' → ' + d.coverage.to + '（有数据 ' + d.coverage.daysWithData + ' 天）');
    if (d.examples && d.examples.length) L.push('- 例：`' + d.examples.join('`　`') + '`');
    if (d.note) L.push('- 备注：' + d.note);
  });
  if (disabled.length) {
    L.push('');
    L.push('## 已关闭（' + disabled.length + '）');
    disabled.forEach(function (d) { L.push('- ' + d.title + '（`' + d.key + '`）'); });
  }
  L.push('');
  L.push('## 博客正文（在博客站上，不在本接口里）');
  L.push('- 站点：' + blog.site);
  L.push('- 订阅源：`' + blog.feed + '` —— ' + blog.feedNote);
  L.push('- 全部文章 URL：`' + blog.sitemap + '` —— ' + blog.sitemapNote);
  L.push('- 全站索引（慎用）：`' + blog.fullSearch + '` —— ' + blog.fullSearchNote);
  L.push('- 现有文章约 ' + blog.articles + ' 篇（' + blog.measuredAt + ' 实测）。' + blog.note);
  L.push('');
  L.push('> 你正在读的就是这个目录；同一地址加 `&format=md` 得到本页。');
  return mdOrJson(q, L.join('\n'), { directory: v });
}

/* =========================================================
 * AI 接口 · 瘦目录（/api/ai?brief=1 或 &format=card）
 * ---------------------------------------------------------
 * 只做一件事：把「有哪些数据集 + 一句话用途 + 可直接 GET 的地址」用最小的体积给出去。
 * 目标读者是**每次开工都要校准一次**的 AI —— 它需要的是「对不对」，不是「全不全」。
 * 细则（examples / limits / note / size / coverage / write）一律不给，
 * 要细则就读完整目录（去掉 brief 参数）。
 * ========================================================= */
/** 是否要瘦目录：brief=1（也认 format=card）。brief=0/false/空 视为「不要」。 */
function aiCardReq(q) {
  const f = String((q && q.format) || '').toLowerCase();
  if (f === 'card') return true;
  const b = q && q.brief;
  if (b == null) return false;
  const s = String(b).trim().toLowerCase();
  return !(s === '' || s === '0' || s === 'false' || s === 'no');
}
/** 一句话用途：优先 card 字段；没写就截 what 的第一句（保证新数据集不会因此漏掉） */
function aiCardWhat(d) {
  if (d && d.card) return d.card;
  const s = String((d && d.what) || '').replace(/\*\*/g, '');
  const i = s.indexOf('。');
  return i > 0 ? s.slice(0, i) : s.slice(0, 40);
}
async function aiCardResp(q, token, apiRoot, meta, today) {
  const fresh = freshness(meta);
  const rows = AI_DATASETS.filter(function (d) { return aiEnabledOf(meta, d.key); })
    .map(function (d) {
      const useToken = d.ownToken ? '' : (d.public ? '' : token);
      const o = {
        key: d.key,
        title: d.title,
        what: aiCardWhat(d),
        url: aiAbs(apiRoot, d.endpoint, useToken)
      };
      if (d.params && d.params.length) o.params = d.params.slice();
      /* ★ 2026-12-04：瘦目录也带 note 的**第一行**。
         为什么不带全文：note 平均几百字，11 个数据集全带会让「几 KB 的速查卡」变十几 KB。
         为什么第一行值得带：写 note 时约定第一行就是最要紧的那句纪律。
         背景 —— MCP 的 read_catalog 走的就是这个瘦目录，而瘦目录原来**完全不带 note**，
         于是各数据集的使用纪律在 catalog 这一步彻底看不见：
         AI 读完 catalog 就动手，用的还是老习惯（实测：思想集那边一直在用 relate 的分数当结论）。
         只加第一行，代价是每个数据集一行字，收益是纪律一定读得到。 */
      const firstNote = String(d.note || '').split('\n')[0].trim();
      if (firstNote) o.note = firstNote;
      return o;
    });
  const lag = fresh.lagDays == null ? null : fresh.lagDays;
  const hint = '地址已带 token，直接 GET。参数含义／示例／上限／备注在完整目录里：' +
    '去掉 brief 参数（或改 format=json）重读一次本地址。';

  if (String(q.format || '').toLowerCase() === 'md') {
    const L = ['# 数据接口 · 速查卡 ' + today,
      '数据到 ' + (fresh.dataThrough || '—') + '（滞后 ' + (lag == null ? '—' : lag) + ' 天）。' +
      '地址已带 token，直接 GET；要完整说明去掉 brief 重读目录。'];
    rows.forEach(function (o) {
      L.push('');
      L.push('- **' + o.key + '**｜' + o.title + '｜' + o.what);
      L.push('  `' + o.url + '`');
      if (o.params) L.push('  参数：`' + o.params.join('` `') + '`');
    });
    return mdResp(L.join('\n'));
  }

  return ok({
    format: 'card',
    owner: '用户',
    readonly: true,
    generatedAt: new Date().toISOString(),
    today: today,
    timezone: 'Asia/Shanghai',
    dataThrough: fresh.dataThrough || null,
    lagDays: lag,
    hint: hint,
    datasets: rows
  });
}

/* =========================================================
 * AI 接口 · 现成简报（/api/ai/brief）
 * ---------------------------------------------------------
 * 为什么值得有：用户的场景（写日记 / 周复盘 / 月度复盘）有个共同点 ——
 *   「每次都要先看一眼最近的情况」。与其让 AI 每次自己去拼数据
 *   （费 token、结果还不稳定），不如服务端直接给一份现成的。
 * 「什么值得说」由用户自己定义，不靠 AI 每次自由发挥。
 * ⚠️ 只复用上面的 timelogAgg，**绝不写第二份口径**。
 * 返回形态：**默认就是 Markdown**（贴进对话 / 存成文件都最顺）；要 JSON 加 &format=json。
 * 这也是「白守日记发不了 HTTP」时的降级入口 —— 本地脚本定时把它存成文件即可。
 * ========================================================= */
async function routeAiBrief(event, headers) {
  const token = await aiAuthToken(event, headers);
  if (!token) return ai401();
  const q = aiQ(event);
  const apiRoot = aiApiRoot(headers);
  const meta = await readAiMeta();
  if (!aiEnabledOf(meta, 'timelog')) return ai403();

  const today = shDateStr();
  /* ⚠️ days / to 的参数校验（2026-10-17 改）：
     原来 `days=abc` / `days=-3` 会被**静默换成 7 天**，`days=365` 被**静默截到 90 天** ——
     AI 拿到结果后分不清「我参数写错了」和「数据本来就这么少」，只能赌一个讲给用户听。
     现在：写错 → 400；超上限 → 照旧截断，但在响应里显式回显 daysRequested / daysCapped。 */
  let daysReq = null;
  if (q.days != null && String(q.days).trim() !== '') {
    daysReq = parseInt(q.days, 10);
    if (!isFinite(daysReq) || daysReq <= 0) {
      return fail(400, 'days 需要是正整数（收到：' + String(q.days) + '）。不传则默认 ' + AI_DEF_DAYS + ' 天，上限 ' + AI_BRIEF_DAYS_MAX + ' 天。');
    }
  }
  if (q.to != null && String(q.to).trim() !== '' && !isDateStr(q.to)) {
    return fail(400, 'to 需要 YYYY-MM-DD 格式（收到：' + String(q.to) + '）');
  }
  const days = Math.min(daysReq == null ? AI_DEF_DAYS : daysReq, AI_BRIEF_DAYS_MAX);
  const daysCapped = daysReq != null && daysReq > AI_BRIEF_DAYS_MAX;
  const fresh = freshness(meta);
  const cov = (meta && meta.coverage) || {};
  const to = isDateStr(q.to) ? String(q.to) : ((isDateStr(cov.to) && cov.to < today) ? cov.to : today);
  const from = shiftDate(to, -(days - 1));

  const agg = await timelogAgg(from, to, meta, AI_MAX_DAYS_SUMMARY);
  let prev = null;
  try { prev = await timelogAgg(shiftDate(from, -days), shiftDate(from, -1), meta, AI_MAX_DAYS_SUMMARY); } catch (e) { prev = null; }

  const top = topEntries(agg.byItem, 12);
  const prevMap = Object.create(null);
  if (prev) topEntries(prev.byItem, 500).forEach(function (e) { prevMap[e.name] = e.minutes; });

  const L = [];
  L.push('# 最近 ' + days + ' 天简报（' + from + ' → ' + to + '）');
  L.push('');
  /* ★ 简报开头就把「数据到哪天」说清楚（C1）——
     否则 AI 会把 10-14 的数据当成「昨天」。 */
  L.push('> 数据新鲜度：' + fresh.note);
  L.push('');
  if (daysCapped) {
    L.push('> ⚠️ 你请求了 ' + daysReq + ' 天，本接口上限 ' + AI_BRIEF_DAYS_MAX + ' 天，实际按 ' + days + ' 天计算。' +
      '要更长区间请改用 /ai/timelog?summary=month 按月聚合。');
    L.push('');
  }
  if (agg.daysWithoutData) {
    L.push('> ⚠️ 这 ' + days + ' 天里有 ' + agg.daysWithoutData + ' 天在云端没有数据，下面的结论只基于有数据的 ' + agg.daysWithData + ' 天。');
    L.push('');
  }
  L.push('## 时间去向');
  L.push('（日均 = 合计 ÷ 有数据的天数；分母 = 已记录 + 未记录 = 到此刻）');
  L.push('');
  L.push(mdTable(['事项', '日均', '合计', '占比', '比上一周期'],
    top.map(function (e) {
      const pd = Math.round(e.minutes / (agg.daysWithData || 1));
      let delta = '—';
      if (prev && typeof prevMap[e.name] === 'number') {
        const pv = Math.round(prevMap[e.name] / (prev.daysWithData || 1));
        const d = pd - pv;
        delta = (d === 0 ? '持平' : (d > 0 ? '多 ' : '少 ') + Math.abs(d) + ' 分');
      }
      return [e.name, dur(pd), dur(e.minutes), pct(e.minutes, agg.totalMinutes) + '%', delta];
    })));
  L.push('');
  L.push('- 已记录合计 ' + dur(agg.recordedMinutes) + '（日均 ' + dur(Math.round(agg.recordedMinutes / (agg.daysWithData || 1))) + '）');
  L.push('- 未记录合计 ' + dur(agg.gapMinutes));
  L.push('');
  L.push('## 分类分布');
  L.push('');
  L.push(mdTable(['分类', '合计', '占比'],
    topEntries(agg.byCat, 20).map(function (e) { return [e.name, dur(e.minutes), pct(e.minutes, agg.totalMinutes) + '%']; })));
  L.push('');
  L.push('## 一句话');
  L.push('最近 ' + days + ' 天主要花在：' +
    top.slice(0, 3).map(function (e) { return e.name + ' ' + dur(Math.round(e.minutes / (agg.daysWithData || 1))) + '/天'; }).join('、') +
    '。未记录合计 ' + dur(agg.gapMinutes) + '。');
  L.push('');
  /* ★ 必须给**带 token 的绝对地址**（2026-10-17 修）：
     原来这里是相对路径 `/api/ai/timelog?…`（没有 host、没有 token），
     AI 顺着点 → 401 → 它会告诉用户「这个接口可能失效了」。 */
  L.push('> 明细（完整地址，可直接访问）：`' +
    aiAbs(apiRoot, '/ai/timelog?from=' + from + '&to=' + to + '&summary=item&format=md', token) + '`');
  const md = L.join('\n');

  const data = {
    brief: md, from: from, to: to, days: days,
    daysRequested: daysReq, daysCapped: daysCapped,
    dataThrough: fresh.dataThrough, lagDays: fresh.lagDays, lastSync: fresh.lastSync,
    daysWithData: agg.daysWithData, daysWithoutData: agg.daysWithoutData,
    recordedMinutes: agg.recordedMinutes, gapMinutes: agg.gapMinutes,
    topItems: top, byCategory: topEntries(agg.byCat, 20)
  };
  if (String(q.format || '').toLowerCase() === 'json') return ok(data);
  return mdResp(md);
}

/* =========================================================
 * 路由表 —— 唯一事实源（2026-10-15 加）
 * ---------------------------------------------------------
 * 为什么要有它：dispatch 原来是一长串 `if (path === '...')`，
 *   而 /health 的 routes 清单**另手写了一份数组**。两份必然漂移，
 *   实际已经漂过：health 的清单和真实路由对不上（有一次报少 5 条）。
 * 现在 dispatch 与 health 读同一张表 —— 加路由只改这一处，结构上不可能再漂。
 *
 * 表项：[路径, 允许的方法（null = 不限方法）, 处理函数( event, headers )]
 * 405 文案由方法派生，与原实现逐字一致（'请使用 GET' / '请使用 POST'）。
 * ⚠️ 顺序不影响匹配（按 path 精确查表），但保持一致便于比对。
 * ========================================================= */
const ROUTE_TABLE = [
  ['/',                 null,   function (e, h) { return routeHealth(); }],
  ['/health',           null,   function (e, h) { return routeHealth(); }],
  ['/auth/login',       'POST', function (e, h) { return routeLogin(e, h); }],
  ['/auth/ping',        null,   function (e, h) { return routePing(h); }],
  ['/auth/passwd',      'POST', function (e, h) { return routePasswd(e, h); }],
  /* 媒体库 / 地图 / 资源下载 / 追星档案 / 照片墙：清单读写共用 routeList / routeOps，
     靠第三个参数（数据集 key）区分，所以这里用包一层的写法。 */
  ['/media/list',       'GET',  function (e, h) { return routeList(e, h, null); }],
  ['/media/ops',        'POST', function (e, h) { return routeOps(e, h, null); }],
  ['/media/aiprefill',  'POST', function (e, h) { return mediaAiLib().run(e, h); }],
  ['/map/list',         'GET',  function (e, h) { return routeList(e, h, MAP_KEY); }],
  ['/map/ops',          'POST', function (e, h) { return routeOps(e, h, MAP_KEY); }],
  /* 2026-12-29 加：轨迹图层（见 routeMapTracksGet / routeMapTracksPut）。同一路径 GET 读整包密文、
     POST 分片上传，所以方法写 null 由处理函数自己判；两条都只认登录态（匿名 401）。 */
  ['/map/tracks',       null,   function (e, h) {
    const m = String((e && e.httpMethod) || 'GET').toUpperCase();
    if (m === 'GET') return routeMapTracksGet(e, h);
    if (m === 'POST') return routeMapTracksPut(e, h);
    return fail(405, '请使用 GET 或 POST');
  }],
  ['/stat/top',         'GET',  function (e, h) { return routeStatTop(e); }],
  ['/menu/hit',         'POST', function (e, h) { return routeMenuHit(e, h); }],
  ['/menu/top',         'GET',  function (e, h) { return routeMenuTop(e); }],
  ['/res/list',         'GET',  function (e, h) { return routeList(e, h, RES_KEY); }],
  ['/res/ops',          'POST', function (e, h) { return routeOps(e, h, RES_KEY); }],
  ['/res/sign',         'POST', function (e, h) { return routeResSign(e, h); }],
  ['/res/uploadurl',    'POST', function (e, h) { return routeResUploadUrl(e, h); }],
  ['/res/filemeta',     'POST', function (e, h) { return routeResFileMeta(e, h); }],
  ['/res/probe',        'POST', function (e, h) { return routeResProbe(e, h); }],
  ['/res/aiprefill',    'POST', function (e, h) { return resAiLib().run(e, h); }],
  ['/people/list',      'GET',  function (e, h) { return routePeopleList(e, h); }],
  ['/people/ops',       'POST', function (e, h) { return routeOps(e, h, PEOPLE_KEY); }],
  ['/people/sign',      'POST', function (e, h) { return routePeopleSign(e, h); }],
  ['/people/uploadurl', 'POST', function (e, h) { return routePeopleUploadUrl(e, h); }],
  ['/people/hit',       'POST', function (e, h) { return routePeopleHit(e, h); }],
  ['/people/photodel',  'POST', function (e, h) { return routePeoplePhotoDel(e, h); }],
  /* 照片墙：全公开，**没有 /photos/sign** —— 列表里已签好 24h，
     不为「管理时长超过 24h」这种边角场景多养一条路由（刷新页面即可换新链接）。 */
  ['/photos/list',      'GET',  function (e, h) { return routePhotosList(e, h); }],
  ['/photos/ops',       'POST', function (e, h) { return routeOps(e, h, PHOTOS_KEY); }],
  ['/photos/uploadurl', 'POST', function (e, h) { return routePhotosUploadUrl(e, h); }],
  ['/photos/photodel',  'POST', function (e, h) { return routePhotosPhotoDel(e, h); }],

  /* ---- AI 只读接口（2026-10-16 加，M4 第 84 条）----
     ⚠️ 方法一律写死 'GET'：这样 dispatch 会把任何写方法直接挡成 405 ——
        「不让 AI 手滑写数据」由结构保证，不靠约定。
     ⚠️ 路径不带 /api 前缀（网关已剥掉）；用户贴进提示词的完整地址是
        https://<host>/api/ai?token=…（第 0 层目录里会给出带 token 的绝对地址）。 */
  ['/ai',               'GET',  function (e, h) { return routeAiIndex(e, h); }],
  ['/ai/brief',         'GET',  function (e, h) { return routeAiBrief(e, h); }],
  ['/ai/timelog',       'GET',  function (e, h) { return routeAiTimelog(e, h); }],
  ['/ai/people',        'GET',  function (e, h) { return routeAiPeople(e, h); }],
  ['/ai/footprint',     'GET',  function (e, h) { return routeAiFootprint(e, h); }],
  ['/ai/learn',         'GET',  function (e, h) { return routeAiLearn(e, h); }],
  /* 2026-10-28 加：事项台。AI 读待办/日程走这条，用只读 token。
     ⚠️ 与 /todo/* 是两套凭证 —— 那边是登录态（可读可写），这边是 URL 只读 token。 */
  ['/ai/todo',          'GET',  function (e, h) { return routeAiTodo(e, h); }],
  /* 2026-10-28 加：事项台的 AI **写**通道 —— 全站第二条 AI 写口（第一条是 /tl/sync）。
     ★ 上面那段「AI 一律 GET」的规矩在这里有了例外，所以刻意用**独立路径**而不是
       给 /ai/todo 换方法：日后看日志，写请求和读请求一眼分得开。
     ★ 凭证是 todo_writetoken/ai，与只读 token（tl_readtoken/ai）不同表；
       只读 token 打到这里一律 401 —— 这条由 todoWriteAuth 保证，不靠约定。 */
  /* 方法写 null（不限）：GET 返回字段自描述，POST 才真正写入。
     自描述需写 token，不泄露数据 —— 详见 routeAiTodoWrite 顶部注释。 */
  ['/ai/todo/write',    null,   function (e, h) { return routeAiTodoWrite(e, h); }],
  /* 2026-10-17 加：收藏清单的**镜像端点** ——
     原来 AI 通道直接指向博客前端接口，会把 1.66 MB 灌进 AI 的上下文。
     公开接口一个字不动，这里另开只读镜像（分页 + 字段裁剪 + 关键词搜索）。 */
  ['/ai/collections',   'GET',  function (e, h) { return routeAiCollections(e, h); }],
  /* 2026-12-25 加：阅读记录只读摘要（页边 App 云同步写入的 reading-summary.json）。
     方法与其它 /ai/* 一样写死 GET —— AI 只能读，不能写。 */
  ['/ai/reading',       'GET',  function (e, h) { return readingLib().run(e, h); }],

  /* 2026-12-04 加：思想集（只读）。数据是 Obsidian 01-指令区 导入的 310 条，
     与网页版 /thoughts/ 同一份。方法这里同样写死 'GET' —— 写入要等第二阶段，
     届时用**独立路径 + 独立写 token**，与 /ai/todo/write 同一个理由：
     看日志时读写一眼分得开，吊销也互不影响。 */
  ['/ai/thoughts',      'GET',  function (e, h) { return thoughtsLib().run(e, h); }],
  /* 2026-12-04 加：思想集写通道。凭证 th_writetoken/ai —— 与只读 token 不同表。
     ★ 方法写死 'POST'：GET 打过来被 dispatch 挡成 405，不会误触发一次空写。
     ★ 写进去的一律是「待审」，设不了「已定」 —— 闸门在 thoughts.js 的 applyWrite，
       不在这一行；这里只回答「你是谁」。 */
  ['/ai/thoughts/write', 'POST', function (e, h) { return routeAiThoughtsWrite(e, h); }],

  /* 2026-12-04 加：思想集网页端的**全量读**。
     ★ 为什么单独一条、不复用 /ai/thoughts：那边是读 token（URL 里带 token，
       等于把读权限放进浏览器历史），这边要的是登录态。
       同一个数据形状，两种凭证 —— 因为它们的使用者不同：AI 和浏览器。
     ★ 只读：网页端的写（改状态、拖位置、连线）这一轮仍留本地，
       等数据基线校准完再开写通道，否则两边同时写会互相覆盖。 */
  /* 2026-12-04 加：思想集网页端的**写**通道。
     ★ 为什么现在才开：当初故意只读，注释写着「等数据基线校准完再开写通道，
       否则两边同时写会互相覆盖」。现在用户拍板要开 ——
       因为「在网页上审核修改」如果不同步回云端，审核就没有意义：
       别的 AI 读到的还是旧的。
     ★ 冲突策略（用户 2026-12-04 拍板）：后写胜出，只看 updated_at。
       推送的比云端旧 → 跳过并回报「没推上去」，不静默丢弃。
     ★ 这两条走**博客主密码登录态**，不是 AI 的写 token —— 网页和 AI 是两种使用者，
       凭证分开，跟 /thoughts/tree 与 /ai/thoughts 分开的理由一样。 */
  ['/thoughts/push',    'POST', function (e, h) {
    return authOf(h).then(function (a) {
      if (!a) return fail(401, '需要登录（博客主密码）才能写回思想集');
      let body = {};
      try { body = parseBody(e) || {}; } catch (err) { return fail(400, '请求体不是合法 JSON'); }
      return thoughtsLib().push(body, 'web');
    });
  }],
  ['/thoughts/amends',  'POST', function (e, h) {
    return authOf(h).then(function (a) {
      if (!a) return fail(401, '需要登录（博客主密码）才能裁决更正申请');
      let body = {};
      try { body = parseBody(e) || {}; } catch (err) { return fail(400, '请求体不是合法 JSON'); }
      return thoughtsLib().amends(body, 'web');
    });
  }],

  ['/thoughts/tree',    'GET',  function (e, h) {
    return authOf(h).then(function (a) {
      if (!a) return fail(401, '需要登录（博客主密码）才能读思想集');
      return thoughtsLib().tree();
    });
  }],

  /* ---- App 上传（2026-10-17 加，M4-B）----
     ★ 与 /ai/* 正相反：这是**唯一**的写通道，且只能写 tl_days / tl_meta 两个集合。
       凭证是 tl_writetoken/app —— 与只读 token 分表存放，吊销互不影响。
     ⚠️ 方法写死 'POST'：GET 打过来会被 dispatch 挡成 405，不会误触发一次空同步。 */
  ['/tl/sync',          'POST', function (e, h) { return routeTlSync(e, h); }],

  /* ---- 语音记录（voicelog，2026-11-07 加）----
     ★ 与时间记录**完全两套凭证**：vl_writetoken/app（写+花钱）、vl_readtoken/ai（只读）。
       分开的理由和时间记录内部一样：只读 token 泄漏丢的是隐私，写 token 泄漏丢的是数据，
       共用一份实现的话，将来「顺手放松一下」会同时放松两边，而两边风险不对称。
     ★ 写通道一律 POST，方法写死 → GET 会被 dispatch 挡成 405，不会误触发一次空写。
     ★ /vl/proofread 也用 POST 而不是 GET：它会消耗资源点（调模型），
       不能让一个能进浏览器历史的 GET 地址变成「点一下就花钱」的开关。
     ★ 全部走 vlLib() 惰性加载：本文件加载期出问题只影响这 6 条路由，其余 36 条照常。 */
  ['/vl/sync',          'POST', function (e, h) { return vlLib().sync(e, h); }],
  ['/vl/delete',        'POST', function (e, h) { return vlLib().remove(e, h); }],
  ['/vl/proofread',     'POST', function (e, h) { return vlLib().proofread(e, h); }],
  ['/vl/config',        'POST', function (e, h) { return vlLib().config(e, h); }],
  /* 只读通道：与 /ai/* 同一批（方法写死 GET，只读 token）。
     这是主链路 —— 用户的其它 AI 直接读这条拿对话记录。 */
  ['/ai/voicelog',      'GET',  function (e, h) { return vlLib().read(e, h); }],

  /* ---- 聊天记录（2026-11-11 从独立云函数 chatapi 并入）----
     数据来源：clawbot 云函数经微信 iLink 官方通道收下的转发聊天 / 随手笔记，
       存在 chat_messages、chat_talkers 两个集合里。
     两层读法：不带 talker = 目录（谁、哪天、几条、尾句）；带 talker = 正文。
       这是刻意的 —— 日记 AI 先要「今天和谁聊了」，才决定读哪一段，不该整份拉。
     ★ 同款惰性 require：chat.js 加载期出错只让这一条返回 500，
       博客/媒体/时间日志/学习库/事项台一概不受影响。
     ⚠️ 这一条**默认返回 Markdown**（加 &format=json 才是 JSON），
        与本目录其它「默认 JSON」的数据集相反 —— 它从一开始就只给 AI 读，md 省 40~60% token。 */
  ['/ai/chat',          'GET',  function (e, h) { return chatLib().read(e, h); }],

  /* ---- 学习库（2026-10-16 加，阶段 C）----
     ★ 全部**惰性 require**（见下方 learnLib()）。这是刻意设计的安全属性：
       学习库的代码在**加载期**出问题（缺依赖/少括号）时，只会让 /learn/* 这一条返回 500，
       **其余既有路由完全不受影响**。
       部署是整包替换，若写成模块顶层 require('./learn.js')，一个加载错误会让整个函数起不来 ——
       博客的媒体/地图/时间日志会跟着一起挂。这个代价值得用一次 require 调用去避。
     ★ 学习库**全私有**：连读接口都要求 token（与 /ai/* 的只读 token 是两套，别混）。 */
  ['/learn/boot',       'GET',  function (e, h) { return learnLib().boot(e, h); }],
  ['/learn/projects',   null,   function (e, h) { return learnLib().projects(e, h); }],
  ['/learn/items',      null,   function (e, h) { return learnLib().items(e, h); }],
  ['/learn/queue',      'GET',  function (e, h) { return learnLib().queue(e, h); }],
  ['/learn/review',     'POST', function (e, h) { return learnLib().review(e, h); }],
  ['/learn/reviews',    'GET',  function (e, h) { return learnLib().reviewsList(e, h); }],
  ['/learn/stats',      'GET',  function (e, h) { return learnLib().stats(e, h); }],
  ['/learn/goals',      null,   function (e, h) { return learnLib().goalsOps(e, h); }],
  ['/learn/weekly',     null,   function (e, h) { return learnLib().weeklyOps(e, h); }],
  ['/learn/meta',       'GET',  function (e, h) { return learnLib().metaGet(e, h); }],
  /* 日汇总层（2026-10-27 加）：长周期统计读这里，不再拉原始事件流 */
  ['/learn/daily',      'GET',  function (e, h) { return learnLib().dailyGet(e, h); }],
  ['/learn/daily/rebuild', 'POST', function (e, h) { return learnLib().dailyRebuild(e, h); }],
  ['/learn/export',     'GET',  function (e, h) { return learnLib().exportAll(e, h); }],
  ['/learn/health',     'GET',  function (e, h) { return learnLib().healthGet(e, h); }],
  ['/learn/mistakes',   'GET',  function (e, h) { return learnLib().mistakesGet(e, h); }],

  /* ---- 云中转（2026-12-01 加）----
     ★ 定位：跨设备的文字暂存 + 文件 P2P 中继。文件本体**不经过本函数**，
       只转发 WebRTC 信令（一次握手 2 条记录），所以再大的文件也不吃云函数资源。
     ★ 鉴权同上：复用 authOf（博客登录态），**不另建密码**。
       主站改密码 → 全部旧 token 失效 → 云中转跟着失效，不养第二套密码。
     ★ 同款惰性 require：relay.js 加载期出错只让 /relay/* 返回 500。
     ★ /relay/poll 是唯一的轮询入口，一个请求返回文字增量 + 待接收 offer + answer，
       把「三件事分三次问」压成一次 —— 轮询是这套系统唯一的持续成本，必须省着花。 */
  ['/relay/poll',        'GET',  function (e, h) { return relayLib().poll(e, h); }],
  ['/relay/text/send',   'POST', function (e, h) { return relayLib().textSend(e, h); }],
  ['/relay/text/list',   'GET',  function (e, h) { return relayLib().textList(e, h); }],
  ['/relay/text/del',    'POST', function (e, h) { return relayLib().textDel(e, h); }],
  ['/relay/offer',       'POST', function (e, h) { return relayLib().offerCreate(e, h); }],
  ['/relay/answer',      'POST', function (e, h) { return relayLib().offerAnswer(e, h); }],
  ['/relay/offer/close', 'POST', function (e, h) { return relayLib().offerClose(e, h); }],
  /* 云端应急中转（2026-12-01，v58）：P2P 打不通时的退路。
     文件浏览器直传对象存储，云函数只发凭证、只签下载链接 —— 不碰字节。 */
  ['/relay/cloud/prepare', 'POST', function (e, h) { return relayLib().cloudPrepare(e, h); }],
  ['/relay/claim',       'POST', function (e, h) { return relayLib().cloudClaim(e, h); }],
  ['/relay/log',         'POST', function (e, h) { return relayLib().logWrite(e, h); }],
  ['/relay/history',     'GET',  function (e, h) { return relayLib().logList(e, h); }],

  /* ------------------------------------------------------------------
     · 事项台（todo）2026-10-28 新增
     ------------------------------------------------------------------
     定位：只管「存和看」。不做周报汇总、不做智能决策 ——
       那些是 AI 把数据读走之后在 AI 侧做的事（用户定的边界）。
     口径与 learn 完全一致：**全私有**，连读都要登录态，
       复用同一套 authOf（MisakaAuth 全站登录，一次登录全站可用）。
     同款惰性 require：todo.js 加载期出错只让 /todo/* 返回 500，
       媒体/地图/时间日志/学习库一概不受影响。
     ⚠️ /todo/meta 同一个路径承载 GET(读) 与 POST(改)，
        所以 method 位写 null 自己分发 —— 与 /learn/goals 的写法一致。 */
  ['/todo/boot',        'GET',  function (e, h) { return todoLib().boot(e, h); }],
  ['/todo/items',       null,   function (e, h) { return todoLib().items(e, h); }],
  ['/todo/item',        'GET',  function (e, h) { return todoLib().itemGet(e, h); }],
  ['/todo/meta',        null,   function (e, h) {
    return String((e && e.httpMethod) || 'GET').toUpperCase() === 'GET'
      ? todoLib().metaGet(e, h) : todoLib().metaOps(e, h);
  }],
  ['/todo/stats',       'GET',  function (e, h) { return todoLib().statsGet(e, h); }],
  ['/todo/full',        'GET',  function (e, h) { return todoLib().todoFull(e, h); }],
  ['/todo/misc',        null,   function (e, h) {
    return String((e && e.httpMethod) || 'GET').toUpperCase() === 'GET'
      ? todoLib().miscList(e, h) : todoLib().miscOps(e, h);
  }],
  ['/todo/export',      'GET',  function (e, h) { return todoLib().exportAll(e, h); }],
  ['/todo/health',      'GET',  function (e, h) { return todoLib().healthGet(e, h); }],
  /* 时间账本统计（2026-11-15 加）：只读，读 tl_days 出聚合数字。
     实现留在本文件（routeTodoTimestats），因为要复用 fetchDayDocs /
     itemCat 这两个私有函数；todo.js 一行没动。 */
  ['/todo/timestats',   'GET',  function (e, h) { return routeTodoTimestats(e, h); }],
  /* 目标层（2026-10-31 加）：GET 读目标树 + 健康度，POST 增删改
     —— 与 /todo/misc 同款「一条路由按方法分发」，少挂一条就少一处漏鉴权的机会 */
  ['/todo/goals',       null,   function (e, h) {
    return String((e && e.httpMethod) || 'GET').toUpperCase() === 'GET'
      ? todoLib().goalsList(e, h) : todoLib().goalsOps(e, h);
  }],

  /* ------------------------------------------------------------------
     · 云数据 MCP 服务（2026-11-06 加事项台，2026-11-18 扩全站读层）
     ------------------------------------------------------------------
     外部地址：https://<host>/api/mcp（网关剥掉 /api 后进到本函数 → /mcp）
     给白守（BaiShou-Next）这类支持 Streamable HTTP 的 MCP 客户端直连。
     现状：4 个工具 —— read_catalog（速查卡）/ read_data（全站取数）/
       read_todo / write_todo（事项台写，唯一写工具）。
     ⚠️ method 位写 null：GET 要回 405（云函数保持不住 SSE 长连接）、
        DELETE 要回 204、POST 才是真正的 JSON-RPC，全在 mcp.js 里分派。
     ⚠️ 这条路由**不进** /ai 前缀限流（它自己按 IP 限 180/min），
        也不走 maybeGzip（见 exports.main 末尾的说明）。
     ★ 2026-11-18 起它内部会调 aiMcpInvoke 转发到 /ai/* 各条路由，
       但**只限 AI_MCP_PATHS 白名单里的 12 条 GET 读路由** —— 写不进来。 */
  ['/mcp',              null,   function (e, h) { return mcpLib().handle(e, h); }],

  /* ------------------------------------------------------------------
     · 万国编年（全球历史地图，2026-11-14 加）
     ------------------------------------------------------------------
     与 /map/*（足迹点位）完全无关：独立集合 atlas_entity，一条实体一条文档。
     ★ 读公开（访客要能看见用户新增的实体），写必须 authOf 登录态 ——
       复用 /auth/login 签发的全站主密码 token，不新造密码、不碰 auth_guard。
     ★ /atlas/list 方法写死 GET、/atlas/ops 写死 POST，由 dispatch 保证
       「不带 token 的写请求」根本进不到模块里。
     ★ 同款惰性 require：atlas.js 加载期出错只让这 3 条 500，
       其余既有路由一律不受影响。 */
  ['/atlas/list',       'GET',  function (e, h) { return atlasLib().list(e, h); }],
  ['/atlas/bootstrap',  'GET',  function (e, h) { return atlasLib().bootstrap(e, h); }],
  ['/atlas/ops',        'POST', function (e, h) { return atlasLib().ops(e, h); }],
  ['/atlas/health',     'GET',  function (e, h) { return atlasLib().health(e, h); }],

  /* 阅读 App 云同步（2026-12-24 加）：只做「路径 → JSON 文本」分片存取。
     鉴权复用 authOf（博客登录态）。完整说明见 rsync.js 文件头。 */
  ['/rsync/ping',       'GET',  function (e, h) { return rsyncLib().ping(e, h); }],
  ['/rsync/get',        'POST', function (e, h) { return rsyncLib().get(e, h); }],
  ['/rsync/put',        'POST', function (e, h) { return rsyncLib().put(e, h); }],
  ['/rsync/del',        'POST', function (e, h) { return rsyncLib().del(e, h); }],
  ['/rsync/list',       'POST', function (e, h) { return rsyncLib().list(e, h); }]
];

/* 学习库模块：**惰性加载 + 只加载一次**
   ① 惰性：加载错误只影响第一条 /learn/* 请求（routeMain 的 try/catch 会接住 → 500）
   ② 缓存：require 本身有缓存，这里再存一份避免高频走 require 的路径解析
   ③ 注入 ctx：learn.js 不 require index.js（那是循环依赖），
      而是由这里把 db / ok / fail / authOf / parseBody 传进去 —— 依赖方向单向、可测。
      （本地自检能直接 new 一个假的 ctx 去跑 learn.js，不用起函数运行时。） */
let _learnInst = null;
function learnLib() {
  if (!_learnInst) {
    _learnInst = require('./learn.js')({
      db: db, ok: ok, fail: fail, authOf: authOf, parseBody: parseBody
    });
  }
  return _learnInst;
}

/* 事项台模块：与 learnLib 完全同款（惰性 + 缓存 + 注入 ctx）。
   ⚠️ 两个模块各自持有独立的实例缓存，互不影响 ——
      一边加载失败，另一边照常工作。 */
let _todoInst = null;
function todoLib() {
  if (!_todoInst) {
    _todoInst = require('./todo.js')({
      db: db, ok: ok, fail: fail, authOf: authOf, parseBody: parseBody
    });
  }
  return _todoInst;
}

/* 万国编年 · 历史地图实体（2026-11-14 加）：与 learnLib / todoLib 同款。
   ★ 独立缓存 + 独立集合 atlas_entity，加载期出错只让 /atlas/* 返回 500。
   ★ authOf 注入函数引用（要按请求现算 token），不能提前求值。 */
let _atlasInst = null;
function atlasLib() {
  if (!_atlasInst) {
    _atlasInst = require('./atlas.js')({
      db: db, ok: ok, fail: fail, authOf: authOf, parseBody: parseBody
    });
  }
  return _atlasInst;
}

/* 云中转（2026-12-01 加）：与上面几个同款（惰性 + 缓存 + 注入 ctx）。
   ★ 独立实例缓存 + 三个独立集合（relay_text / relay_offer / relay_filelog），
     加载期出错只让 /relay/* 返回 500，其余 40+ 条路由完全不受影响。
   ★ 它**不需要**新的鉴权工具：直接用注入的 authOf 复用博客登录态。 */
let _relayInst = null;
function relayLib() {
  if (!_relayInst) {
    _relayInst = require('./relay.js')({
      db: db, ok: ok, fail: fail, authOf: authOf, parseBody: parseBody,
      /* 云存储通道：只给「应急中转」用（发直传凭证、签下载链接、过期删文件）。
         P2P 路径完全不碰它 —— 传 10GB 也一样。 */
      storage: { app: app, fileId: resFileId }
    });
  }
  return _relayInst;
}

/* 阅读 App 云同步模块（2026-12-24 加）：与 relayLib 同款（惰性 + 缓存 + 注入 ctx）。
   ★ 独立缓存 + 独立集合 rsync_blob，加载期出错只让 /rsync/* 返回 500。
   ★ 鉴权复用注入的 authOf（博客主密码登录态），不新增任何密钥。 */
let _rsyncInst = null;
function rsyncLib() {
  if (!_rsyncInst) {
    _rsyncInst = require('./rsync.js')({
      db: db, ok: ok, fail: fail, authOf: authOf, parseBody: parseBody
    });
  }
  return _rsyncInst;
}

/* 阅读数据只读摘要接口（2026-12-25 加）：/ai/reading。
   复用站点 AI 只读 token（与 /ai/* 一致），数据来自 App 同步写入的阅读摘要 blob。 */
let _readingInst = null;
function readingLib() {
  if (!_readingInst) {
    _readingInst = require('./reading.js')({
      readJson: function (p) { return rsyncLib().readJson(p); },
      aiAuthToken: aiAuthToken, ai401: ai401, aiEnabledOf: aiEnabledOf,
      readAiMeta: readAiMeta, aiQ: aiQ, mdOrJson: mdOrJson, fail: fail
    });
  }
  return _readingInst;
}

/* =========================================================
 * MCP 层的数据集转发器（2026-11-18 加，MCP 一期）
 * ---------------------------------------------------------
 * 为什么不把各数据集的读逻辑在 mcp.js 里重写一遍：
 *   那样立刻就有两份实现，而两份实现必然漂移 —— 本文件 ROUTE_TABLE
 *   顶部那段「health 的清单和真实路由对不上，有一次报少 5 条」的注释，
 *   讲的就是同一个病。MCP 的读只做三件事：
 *       翻译参数 → 调用**真实路由** → 转发响应。
 *   副作用（好的那种）：自动继承全部既有保护 —— aiDisabled 软开关、
 *   token 校验、分页上限、体积裁剪、字段脱敏、403/401 文案，一行都不用重写。
 *
 * ★ 白名单必须是**运行时**的：能过 MCP 鉴权的人，绝不该能借这条通道去敲
 *   /auth/passwd、/tl/sync、/people/ops 这类写路由。路径表写死在这里，
 *   不按前缀匹配（'/ai' 前缀放行会把将来任何 /ai/xxx 都漏进去）。
 * ★ 只发 GET。表里这几条路由的 method 位本来就是 'GET'，但这里连试的机会都不给：
 *   真要开放写，应当像 /ai/todo/write 那样**单开一条**并配独立 token，
 *   而不是让一个读通道顺手带上门。
 * ★ 刻意不传 event.body：这些路由没有一条读 body，传空对象比传 undefined 更安全
 *   （某些 route 会做 parseBody 的容错分支，空对象走的是「无参数」那条）。
 * ========================================================= */
const AI_MCP_PATHS = [
  '/ai', '/ai/brief', '/ai/timelog', '/ai/people', '/ai/footprint',
  '/ai/learn', '/ai/todo', '/ai/collections', '/ai/voicelog', '/ai/chat',
  '/ai/thoughts', '/ai/reading',
  '/photos/list', '/stat/top'
];
async function aiMcpInvoke(path, query, headers) {
  const p = String(path || '');
  if (AI_MCP_PATHS.indexOf(p) < 0) {
    return {
      statusCode: 403, headers: {}, isBase64Encoded: false,
      body: JSON.stringify({ ok: false, message: 'MCP 通道不向这个路径转发：' + p })
    };
  }
  const route = ROUTE_INDEX[p];
  if (!route) {
    return {
      statusCode: 404, headers: {}, isBase64Encoded: false,
      body: JSON.stringify({ ok: false, message: '路由不存在：' + p })
    };
  }
  /* ★ 2026-11-18 修（部署前发现）：读 token 与写 token 是**两个独立集合** ——
     aiAuthToken 只认 tl_readtoken/ai，todoWriteAuth 只认 todo_writetoken/ai，
     learnWriteAuth（2026-11-27 加）只认 learn_writetoken/ai，三者互不认。而 MCP 的 callerPerm 是「写 token 优先」，于是只配了写 token
     的客户端转发时带进来的是写 token → /ai/* 一律 401，读层对它等于全废。
     这里改用**服务端自己那份读 token** 转发：调用方已经过了 MCP 鉴权，
     目标又是白名单内的 GET 只读路由，不存在越权。
     同时必须脱敏（见下）—— 路由拼出来的 url / nextUrl 会带上这个 token，
     不抹掉就等于每个响应都给 AI 抄一份。 */
  const h = Object.assign({}, headers || {});
  const q = Object.assign({}, query || {});
  let tok = '';
  try {
    const doc = await readDoc(AI_TOKEN_COLL, AI_TOKEN_DOC);
    tok = doc && typeof doc.token === 'string' ? doc.token.trim() : '';
  } catch (e) { tok = ''; /* 读不到就按原样转发，让路由自己回 401 */ }
  if (tok) {
    q.token = tok;
    h.authorization = 'Bearer ' + tok;
  }
  const e = { path: p, httpMethod: 'GET', queryStringParameters: q, headers: h };
  const res = await route[2](e, h);
  return tok ? redactTokenInRes(res, tok) : res;
}

/** 把响应体里的真 token 换成 ***（编码形式与原样各抹一遍）。
    只抹 token，不动别的字节 —— 响应仍是合法 JSON/markdown。 */
function redactTokenInRes(res, tok) {
  if (!res || typeof res.body !== 'string' || !tok) return res;
  let body = res.body;
  if (res.isBase64Encoded) return res; /* 目前没有这类响应，留着不动更安全 */
  try { body = body.split(encodeURIComponent(tok)).join('***'); } catch (e) { /* token 含非法字符 */ }
  body = body.split(tok).join('***');
  if (body === res.body) return res;
  return { statusCode: res.statusCode, headers: res.headers, isBase64Encoded: false, body: body };
}

/* AI 数据集清单的**精简投影**，注入给 mcp.js 用来生成 read_data 的
   dataset 枚举、参数白名单与一句话说明。
   ★ 为什么不硬编码一份在 mcp.js 里：那会立刻变成第二份清单，加数据集时必漏。
     现在只要往 AI_DATASETS 里补一条，MCP 侧自动多一个可读数据集、多一个 enum 值。
   ★ 只投影 MCP 需要的字段，不把 what/note/examples（几十 KB 的文案）带过去 ——
     那些是给 HTTP 目录用的，MCP 这边让 AI 走 read_catalog 现取。
   ★ 不含 endpoint 之外的可调用信息：URL / token 一律不进 MCP，
     这正是 MCP 相对「把地址塞进提示词」的核心优势（AI 抄不到、也抄不错）。 */
function aiDatasetsBrief() {
  return AI_DATASETS.map(function (d) {
    return {
      key: d.key,
      title: d.title,
      endpoint: d.endpoint,
      params: Array.isArray(d.params) ? d.params.slice() : [],
      public: !!d.public,
      card: d.card || aiCardWhat(d)
    };
  });
}

/* 用户云数据 MCP 模块（2026-11-06 加事项台，2026-11-18 扩为一期读层）。
   与上面几个模块同款（惰性 + 缓存 + 注入 ctx）。
   ★ 这里注入的是**函数引用**，不是返回值 —— mcp.js 不 require index.js（循环依赖），
     而且 aiAuthToken / todoWriteAuth 要按请求现算，不能提前求值。
   ★ 刻意不注入 db：MCP 的读写一律走既有通道（aiMcpInvoke / todoLib），不直连集合。
     多开一条能绕过 aiTodoWrite 白名单的路径，等于把「AI 只能软删、只能改白名单字段」
     那套保护作废 —— 这条边界比省一次函数调用重要得多。
   ★ invokeAi 是 2026-11-18 加的唯一新注入点。它只能 GET 白名单里的 12 条读路由，
     写不进来 —— 写要走 write_todo / 将来单开的写工具，各自带独立 token。
   ★ aiDatasets 注入的是**函数**不是结果：首次 tools/list 时才求值，
     那会儿 AI_DATASETS 早就初始化完了（本文件的常量都在路由表之前）。 */
let _mcpInst = null;
function mcpLib() {
  if (!_mcpInst) {
    _mcpInst = require('./mcp.js')({
      parseBody: parseBody,
      readAiMeta: readAiMeta,
      aiEnabledOf: aiEnabledOf,
      aiWritableOf: aiWritableOf,
      todoWriteAuth: todoWriteAuth,
      aiAuthToken: aiAuthToken,
      todoLib: todoLib,
      /* ↓ 2026-11-27 加：学习库的写通道。
         learnLib 传的是**函数引用**（与 todoLib 同款），首次用到才 require，
         所以 learn.js 加载期出错不会拖累 MCP 的读工具。
         learnWriteAuth 也是函数引用，token 按请求现算。 */
      learnLib: learnLib,
      learnWriteAuth: learnWriteAuth,
      /* ↓ 2026-12-04 加：思想集的写通道。
         thoughtsLib 是函数引用（首次用到才 require），thoughtsWriteAuth 按请求现算 token。 */
      thoughtsLib: thoughtsLib,
      thoughtsWriteAuth: thoughtsWriteAuth,
      clientIp: clientIp,
      invokeAi: aiMcpInvoke,
      aiDatasets: aiDatasetsBrief
    });
  }
  return _mcpInst;
}

/* 语音记录模块（2026-11-07 加）：与上面三个同款（惰性 + 缓存 + 注入 ctx）。
   ★ 这里注入的东西比 mcp 多，因为 vl.js 自己管两套 token（写 / 只读），
     不复用 aiAuthToken / tlWriteAuth —— 复用会让「语音记录的 token 能不能读时间记录」
     变成一个需要推理的问题，而分成独立实现后它显然不能。 */
/* 思想集模块（2026-12-04 加）：与 learnLib / todoLib / vlLib 同款惰性加载。
   ★ 2026-12-04 第五轮：数据源从函数包内的 data/thoughts.json 迁到云开发数据库
     （集合 th_nodes / th_links），与网页版 https://example.com/thoughts/ 同一份。
     静态 JSON 降级保留在 thoughts.js 内部，不在这里处理。
   ★ 写通道 /ai/thoughts/write 用独立 token（集合 th_writetoken/ai），
     与读 token 分表 —— 吊销读不影响写，反之亦然。 */
let _thoughtsInst = null;
function thoughtsLib() {
  if (!_thoughtsInst) {
    _thoughtsInst = require('./thoughts.js')({
      db: db,
      fail: fail,
      aiQ: aiQ,
      aiAuthToken: aiAuthToken,
      mdOrJson: mdOrJson,
      readAiMeta: readAiMeta,
      aiEnabledOf: aiEnabledOf
    });
  }
  return _thoughtsInst;
}

let _vlInst = null;
function vlLib() {
  if (!_vlInst) {
    _vlInst = require('./vl.js')({
      db: db,
      ok: ok,
      fail: fail,
      parseBody: parseBody,
      readDoc: readDoc,
      upsertDoc: upsertDoc,
      bearer: bearer,
      safeEqual: safeEqual,
      aiQ: aiQ,
      shiftDate: shiftDate,
      isDateStr: isDateStr,
      shDateStr: shDateStr,
      clientIp: clientIp
    });
  }
  return _vlInst;
}

/* 聊天记录模块（2026-11-11 加）：与上面四个同款（惰性 + 缓存 + 注入 ctx）。
   ★ 它原来是独立云函数 chatapi（自带一份 readToken + 一份 cloud.init），
     并入时把「自己读 token」换成注入的 aiAuthToken —— 一把站点只读 token 读全部数据集，
     否则 AI 从 /api/ai 目录里拿到的地址必然 401。
   ★ 注入日期工具而不是在本模块里重写一份：isDateStr 做了回环校验（拒 2025-02-30），
     两个函数各写一份迟早会漂。 */
let _chatInst = null;
function chatLib() {
  if (!_chatInst) {
    _chatInst = require('./chat.js')({
      db: db,
      ok: ok,
      fail: fail,
      mdResp: mdResp,
      aiAuthToken: aiAuthToken,
      ai401: ai401,
      aiQ: aiQ,
      isDateStr: isDateStr,
      shiftDate: shiftDate,
      shDateStr: shDateStr,
      daysCount: daysCount
    });
  }
  return _chatInst;
}

/* 媒体库 AI 预填（2026-11-19 加）：与上面同款惰性 + 缓存 + 注入 ctx。 */
let _mediaAiInst = null;
function mediaAiLib() {
  if (!_mediaAiInst) {
    _mediaAiInst = require('./mediaai.js')({
      db: db, ok: ok, fail: fail, authOf: authOf,
      parseBody: parseBody, clientIp: clientIp, readDoc: readDoc,
      MEDIA_TYPES: MEDIA_TYPES
    });
  }
  return _mediaAiInst;
}

/* 资源下载页 AI 补全（2026-11-21 加）：同款惰性 + 缓存 + 注入 ctx。
   数据集 key 传 RES_KEY（'res'），与 /res/* 系列读的是同一条文档。 */
let _resAiInst = null;
function resAiLib() {
  if (!_resAiInst) {
    _resAiInst = require('./resai.js')({
      db: db, ok: ok, fail: fail, authOf: authOf,
      parseBody: parseBody, clientIp: clientIp, readDoc: readDoc,
      RES_KEY: RES_KEY
    });
  }
  return _resAiInst;
}


/* path → 表项 的索引，模块加载时建一次。
   ⚠️ 故意在重复路径时**直接 throw**：重复＝静默丢路由（后写的永远匹配不到），
      是那种上线后极难查的故障，宁可让部署当场失败。部署前本地已跑过语法+查重自检。 */
const ROUTE_INDEX = (function () {
  const m = Object.create(null);
  for (let i = 0; i < ROUTE_TABLE.length; i++) {
    const r = ROUTE_TABLE[i];
    if (m[r[0]]) throw new Error('ROUTE_TABLE 路径重复：' + r[0]);
    m[r[0]] = r;
  }
  return m;
})();

/* 路由分发（原 exports.main 的**全部逻辑**）——
   ⚠️ 把入口拆成「分发 + 出口」两层，是为了给下面那个统一的 gzip 出口让位：
      resp() 有几十个调用点散在各 routeXxx 里，逐个传 Accept-Encoding 既啰嗦又必漏；
      收口到 exports.main 一处，只要一个 if。 */
async function routeMain(event) {
  const headers = lowerHeaders(event && event.headers);
  let path = String((event && event.path) || '/');
  path = ('/' + path.replace(/^\/+/, '')).replace(/\/+$/, '') || '/';
  const method = String((event && event.httpMethod) || 'GET').toUpperCase();

  if (method === 'OPTIONS') return resp(204, {});

  try {
    const route = ROUTE_INDEX[path];
    if (!route) return fail(404, '未知路由：' + path);
    if (route[1] && method !== route[1]) return fail(405, '请使用 ' + route[1]);
    /* AI 通道限流放在 405 之后：先判方法再计流量，这样 OPTIONS / 错误方法不消耗额度。
       ⚠️ 前缀判断刻意写成 path === '/ai' || path.indexOf('/ai/') === 0，
          不用 startsWith('/ai') —— 否则将来加 /air* 这类路由会被无辜卷进来。 */
    if (path === '/ai' || path.indexOf('/ai/') === 0) {
      if (!aiRlAllow(clientIp(event, headers))) {
        return fail(429, '请求过于频繁（每 IP 每分钟上限 ' + AI_RL_MAX + ' 次）。请降低轮询频率后重试。');
      }
    }
    return await route[2](event, headers);
  } catch (e) {
    return fail(500, '服务异常：' + (e && e.message ? e.message : String(e)));
  }
}

/* =========================================================
 * 出口：响应体 gzip（2026-10-03 加）
 * ---------------------------------------------------------
 * 动机：/people/list 未压缩 215 591 B（73 位人物 / 238 张签名写真），
 *   实测 gzip -9 后 61 398 B —— 省 71%。本站走阿里云 DCDN
 *   （境外加速，香港节点回源），传输段是实打实的「跨境 RTT」成本。
 * 三条纪律：
 *   ① 客户端没声明 gzip 就原样返回 —— 绝不能无条件发 content-encoding:gzip；
 *   ② <1KB 不压（短 JSON 压了更大、还白烧 CPU），压不动（gz 不比原文短）也不压；
 *   ③ 任何异常都退回原文 —— 压缩是优化，不能成为接口 500 的新来源。
 * ⚠️ 二进制靠 isBase64Encoded 回传：云接入（HTTP 访问服务）按「集成响应」处理，
 *    拿到 true 会把 body 按 base64 解码后原样发出。
 * ⚠️ 必须带 vary: Accept-Encoding，否则中间缓存可能把 gzip 版发给不支持它的客户端。
 * ========================================================= */
const GZIP_MIN = 1024;
function maybeGzip(res, headers) {
  try {
    if (!res || typeof res.body !== 'string' || res.isBase64Encoded) return res;
    const ae = String((headers && headers['accept-encoding']) || '');
    if (!/gzip/i.test(ae)) return res;
    const buf = Buffer.from(res.body, 'utf8');
    if (buf.length < GZIP_MIN) return res;
    const gz = zlib.gzipSync(buf, { level: 6 });
    if (gz.length >= buf.length) return res;
    return {
      statusCode: res.statusCode,
      headers: Object.assign({}, res.headers, {
        'content-encoding': 'gzip',
        'vary': 'Accept-Encoding'
      }),
      isBase64Encoded: true,
      body: gz.toString('base64')
    };
  } catch (e) {
    return res;
  }
}

exports.main = async function (event) {
  const res = await routeMain(event);
  /* MCP 响应不压 gzip（2026-11-06 加）。
     集成响应里「isBase64Encoded=true + content-encoding:gzip」的组合，
     各家 MCP 客户端（底层 fetch/undici 实现不同）解压行为不一致 ——
     漏解一次就是乱码，而这条链路的报错信息通常只会说「响应不是合法 JSON」，
     排查成本远高于省下的那几 KB。 */
  const p = String((event && event.path) || '/').replace(/^\/+|\/+$/g, '');
  if (p === 'mcp') return res;
  return maybeGzip(res, lowerHeaders(event && event.headers));
};
