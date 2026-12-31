/* =========================================================
 * 万国编年 · 历史地图后端（2026-11-14 加）
 * ---------------------------------------------------------
 * 由 index.js 用**惰性 require** 加载：
 *     function atlasLib() { return require('./atlas.js')(ctx); }
 *
 * ★ 为什么独立成文件 + 惰性加载（照搬 learn.js / todo.js 的规矩）
 *   部署是整包替换，模块在加载期抛错会让整个云函数起不来 —— 博客的
 *   媒体库 / 足迹地图 / 句子库 / 时间日志会跟着一起挂。惰性 require
 *   把加载推迟到第一次访问 /atlas/* 时，出错只影响这 3 条路由。
 *
 * ★ 与 /map/* 不是一回事
 *   /map/* 是「足迹点位」，走 media 集合里 _id='map' 的单文档 rev 锁。
 *   这里是「历史实体」，一条实体一条文档：几何 + 正文可能几十 KB，
 *   塞进一个大数组里会导致每次保存都整文档读写，且 rev 冲突频繁。
 *
 * ★ 安全边界
 *   · 读公开：访客也要能看见用户新增的实体（用户定的是「编辑即时公开」）
 *   · 写必须登录态：复用全站 authOf（MisakaAuth /auth/login 签发的 token），
 *     不新造密码、不新造凭证、不碰 auth_guard
 *   · 所有入库字段按白名单重建：_id / _openid / $ 开头 / 原型链键一律不收
 *   · 几何顶点数、正文长度、数组长度、单条体积都有硬上限
 *   · 批量 ops 先整批校验、再整批写入，避免「写了一半才发现第 5 条不合法」
 * ========================================================= */
'use strict';

const crypto = require('crypto');

const COLL = 'atlas_entity';        // 独立集合，不与 media / learn 混
const SCHEMA = 1;                   // 结构版本，只升不降
const PAGE_MAX = 1000;              // CloudBase 单次查询硬上限
const LIST_MAX = 12000;             // 单次下发上限（全量 6 千条按年/按层分次取，够用）
const DEFAULT_LIMIT = 1000;         // 不传 limit 时的默认条数
const MAX_IDS = 300;                // ?ids= 批量取的上限
const MAX_OPS = 100;
const MAX_RECORD_BYTES = 200 * 1024;
const MAX_TITLE = 200;
const MAX_BODY = 20000;
const MAX_ID = 160;
const MAX_VERTS = 10000;            // 一条记录所有环的顶点总数
const MAX_RING_VERTS = 2000;
const MAX_RINGS = 64;               // 实测最大 22 环（俄罗斯/印尼这类多岛国），留一倍余量
const MAX_PATHS = 64;               // 线要素的分段数（MultiLineString）
const MAX_ARRAY = 128;              // 实测最长 related 115 条
const MAX_ITEM_LEN = 160;
const YEAR_MIN = -10000;
const YEAR_MAX = 3000;

const LAYERS = ['territory', 'culture', 'person', 'event', 'nature', 'work', 'concept', 'period', 'place'];
const KINDS = ['polygon', 'line', 'point'];
const STATUSES = ['published', 'draft'];

/* 点实体可挂的图标，与前端 js/render/icons.js 的 ICON_DEFS 一一对应。
   新增符号要两边同时改，否则前端会把它当「无图标」画成圆点。 */
const ICONS = [
  'capital', 'city', 'pass', 'harbor', 'ford', 'post',
  'tomb', 'fort', 'beacon', 'bridge', 'ruins',
  /* 2026-11-26：事件与人物专用 */
  'battle', 'person',
];

/* 线的方向箭头：end 末端 / both 两端 / each 每段，其它值一律丢掉 */
const ARROWS = ['end', 'both', 'each'];

const FIELDS = [
  'id', 'layer', 'kind', 'from', 'to', 'geometry', 'color', 'icon', 'arrow',
  'title', 'titleEn', 'body', 'related', 'tags', 'aliases',
  'source', 'importance', 'createdAt', 'updatedAt', 'status', 'origin',
  /* 2026-11-23 云端化第二批：把「画图时才知道的派生量」提前算好存进来，
     否则前端只能靠猜（下面三个字段在 seed 阶段由构建脚本填） */
  'lane',   // 是否进时间轴名录（6 千条里只有 3 千多条该上泳道）
  'main',   // 疆域：是否当期主政权（决定描边粗细、配色、透明度）
  'tint',   // 疆域：当期朝代色调，前端 warmify() 用
  'area',   // 面积量级：名录里那一档（时间轴排序按它）
  'extent'  // 疆域快照里的原始面积：决定低缩放下要不要近乎透明（渲染专用）
];

/* fields=geom：要几何、不要正文（2026-11-27）
   地图「全时段」模式要把整层点铺出来，正文一个字都用不上，却占了六成体积：
   实测事件层 221KB → 90KB、概念 56→6KB、人物 87→30KB。
   正文仍然按 id 单条取（抽屉 / 编辑器），所以这里砍掉是安全的。
   注意 META_FIELDS 不含 arrow，GEOM 是 FIELDS 减去正文类字段，别用 meta 反推。 */
const BODY_FIELDS = ['body', 'related', 'aliases'];
const GEOM_FIELDS = FIELDS.filter(function (k) { return BODY_FIELDS.indexOf(k) === -1; });

/* fields=meta：只留「画时间轴 / 列表」要用的字段，丢掉几何与正文。
   全量名录 6 千条时 full 约 5.7 MB、meta 约 0.6 MB —— 差在几何上，
   所以名录一律走 meta，用户点开某条再按 id 取 full。 */
const META_FIELDS = [
  'id', 'layer', 'kind', 'from', 'to', 'color', 'icon',
  'title', 'titleEn', 'importance', 'status', 'origin', 'updatedAt', 'area',
  // lane 要带上：编辑器改了文字再保存时得沿用它，否则会被当成「新建」重算，
  // 把一条本来上时间轴的记录悄悄踢出去
  'lane'
];

/* =========================================================
 * 校验与清洗
 * ========================================================= */

function bad(msg) { return { ok: false, msg: msg }; }

function isPlain(x) {
  return !!x && typeof x === 'object' && !Array.isArray(x);
}

/** 字符串：超长直接拒，不静默截断（悄悄截掉正文/关联 id 比报错更难查） */
function text(v, max, def) {
  if (v == null) return def;
  if (typeof v !== 'string') return bad('字段应是字符串');
  const s = v.replace(/\u0000/g, '');
  if (s.length > max) return bad('字段超长（上限 ' + max + ' 字符）');
  return s;
}

function strArray(v, label) {
  if (v == null || v === '') return [];
  if (!Array.isArray(v)) return bad(label + ' 应是数组');
  if (v.length > MAX_ARRAY) return bad(label + ' 条目过多（上限 ' + MAX_ARRAY + '）');
  const out = [];
  for (const x of v) {
    if (typeof x !== 'string') return bad(label + ' 含非字符串');
    const s = x.replace(/[\u0000$]/g, '');
    if (s.length > MAX_ITEM_LEN) return bad(label + ' 条目超长');
    out.push(s);
  }
  return out;
}

function year(v, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || !Number.isInteger(n)) return bad(label + ' 必须是整数年份');
  if (n < YEAR_MIN || n > YEAR_MAX) return bad(label + ' 超出允许范围');
  return n;
}

/** 一个坐标点：[lng, lat]，必须是有限数且在合法范围内 */
function coord(p) {
  if (!Array.isArray(p) || p.length !== 2) return null;
  const lng = Number(p[0]), lat = Number(p[1]);
  if (!Number.isFinite(lng) || !Number.isFinite(lat)) return null;
  if (lng < -180 || lng > 180 || lat < -90 || lat > 90) return null;
  return [lng, lat];
}

function geometry(kind, g) {
  /* 名称实体（cn:ming 这种）只覆盖文字，没有自己的几何：
     基线疆域是多期快照，几何仍在静态分桶里。允许 geometry=null，
     前端 hasGeometry() 会据此跳过渲染，只把标题/正文/关联盖上去。 */
  if (g == null) return { ok: true, value: null };
  if (!isPlain(g)) return bad('geometry 必须是对象');
  let total = 0;

  if (kind === 'point') {
    const at = coord(g.at);
    if (!at) return bad('点坐标不合法（应为 [经度, 纬度]）');
    return { ok: true, value: { at: at } };
  }

  if (kind === 'line') {
    /* 线有两种形态：path（单条主干，如一条河）与 paths（多段，如河网 / 多段海岸）。
       静态数据里 nature 有 46 条是 MultiLineString —— 合并成一条 path 会在
       相隔很远的两段之间拉出一条直线，所以 paths 必须原样保留、不能拍平。 */
    if (Array.isArray(g.paths)) {
      if (g.paths.length < 1 || g.paths.length > MAX_PATHS) return bad('线的段数不合法（上限 ' + MAX_PATHS + '）');
      const paths = [];
      for (const line of g.paths) {
        if (!Array.isArray(line) || line.length < 2 || line.length > MAX_RING_VERTS) return bad('线某一段的顶点数不合法');
        total += line.length;
        if (total > MAX_VERTS) return bad('顶点总数超出上限 ' + MAX_VERTS);
        const pts = [];
        for (const p of line) {
          const c = coord(p);
          if (!c) return bad('线含非法坐标');
          pts.push(c);
        }
        paths.push(pts);
      }
      return { ok: true, value: { paths: paths } };
    }
    if (!Array.isArray(g.path)) return bad('线缺少 path 或 paths');
    if (g.path.length < 2 || g.path.length > MAX_RING_VERTS) return bad('线的顶点数不合法');
    const path = [];
    for (const p of g.path) {
      const c = coord(p);
      if (!c) return bad('线含非法坐标');
      path.push(c);
    }
    return { ok: true, value: { path: path } };
  }

  if (!Array.isArray(g.rings)) return bad('面缺少 rings');
  if (g.rings.length < 1 || g.rings.length > MAX_RINGS) return bad('面的环数不合法');
  const rings = [];
  for (const ring of g.rings) {
    if (!Array.isArray(ring) || ring.length < 3 || ring.length > MAX_RING_VERTS) return bad('面某个环的顶点数不合法');
    total += ring.length;
    if (total > MAX_VERTS) return bad('顶点总数超出上限 ' + MAX_VERTS);
    const pts = [];
    for (const p of ring) {
      const c = coord(p);
      if (!c) return bad('面含非法坐标');
      pts.push(c);
    }
    rings.push(pts);
  }
  return { ok: true, value: { rings: rings } };
}

/** 时间统一成 ISO 字符串；数字按毫秒处理，认不出来就用兜底值 */
function isoOf(v, fallbackMs) {
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return new Date(v).toISOString();
  if (typeof v === 'string' && v) {
    const t = Date.parse(v);
    if (Number.isFinite(t) && t > 0) return new Date(t).toISOString();
  }
  return new Date(fallbackMs).toISOString();
}

/** 全字段白名单重建：不把前端对象直接塞进数据库 */
function sanitize(raw, now) {
  if (!isPlain(raw)) return bad('记录必须是对象');

  // 原型被改过的对象也不能收：Object.keys 看不到 __proto__，
  // 但白名单里的 raw.title 之类会沿原型链读到污染值。
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) return bad('记录原型异常');

  // 原型链污染 / Mongo 操作符：出现即拒，不静默丢弃
  const keys = Object.keys(raw);
  if (keys.some((k) => k === '__proto__' || k === 'constructor' || k === 'prototype' || k.indexOf('$') === 0 || k.indexOf('_') === 0)) {
    return bad('记录含保留字段');
  }

  const id = text(raw.id, MAX_ID, '');
  if (id.ok === false) return id;
  if (typeof id === 'string' && !id.trim()) return bad('缺少实体 id');
  if (typeof id !== 'string') return bad('实体 id 不合法');

  const layer = raw.layer;
  if (LAYERS.indexOf(layer) === -1) return bad('未知图层：' + String(layer));
  const kind = raw.kind;
  if (KINDS.indexOf(kind) === -1) return bad('未知图形类别：' + String(kind));

  const from = year(raw.from, '起始年');
  if (from.ok === false) return from;
  const to = year(raw.to, '结束年');
  if (to.ok === false) return to;
  if (from > to) return bad('起始年不能晚于结束年');

  const geo = geometry(kind, raw.geometry);
  if (geo.ok === false) return geo;

  const title = text(raw.title, MAX_TITLE, '');
  if (title.ok === false) return title;
  if (typeof title === 'string' && !title.trim()) return bad('标题不能为空');
  const body = text(raw.body, MAX_BODY, '');
  if (body.ok === false) return body;
  const titleEn = text(raw.titleEn, MAX_TITLE, '');
  if (titleEn.ok === false) return titleEn;
  const source = text(raw.source, MAX_ITEM_LEN, '');
  if (source.ok === false) return source;

  const related = strArray(raw.related, 'related');
  if (!Array.isArray(related)) return related;
  const tags = strArray(raw.tags, 'tags');
  if (!Array.isArray(tags)) return tags;
  const aliases = strArray(raw.aliases, 'aliases');
  if (!Array.isArray(aliases)) return aliases;

  const color = typeof raw.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.color)
    ? raw.color.toLowerCase() : '#8a7356';
  /* 图标只对点实体有意义：面 / 线即使前端误传也丢掉，避免存进画不出来的数据。
     未知图标同样丢弃（不报错）——图标是装饰，不该让整条保存失败。 */
  const icon = kind === 'point' && ICONS.indexOf(raw.icon) !== -1 ? raw.icon : null;
  /* 方向箭头只对线有意义：面 / 点即使前端误传也丢掉，未知值同样当「没有」 */
  const arrow = kind === 'line' && ARROWS.indexOf(raw.arrow) !== -1 ? raw.arrow : null;
  const status = STATUSES.indexOf(raw.status) !== -1 ? raw.status : 'published';
  const importance = Number.isFinite(Number(raw.importance))
    ? Math.max(1, Math.min(5, Math.round(Number(raw.importance)))) : 2;
  /* createdAt 统一存 ISO 字符串：迁移进来的老数据是 ISO，前端传的是毫秒数，
     两边格式不同会让 ?since= 增量对比时好时坏（Date.parse(数字) 是 NaN）。 */
  const createdAt = isoOf(raw.createdAt, now);

  /* 名录标记：只认布尔，别的值一律当 false（前端编辑器不会传，形同保留字段） */
  const lane = raw.lane === true;
  const main = raw.main === true;
  const tint = (typeof raw.tint === 'string' && /^#[0-9a-fA-F]{6}$/.test(raw.tint))
    ? raw.tint.toLowerCase() : null;
  /* area 与 extent 是两个不同的量，别合并：
       area   名录面积档（10000 / 1000000 这种），时间轴泳道排序靠它
       extent 快照面积（51 / 900+ 这种），映射到填充透明度的分档 */
  const area = Number.isFinite(Number(raw.area))
    ? Math.max(0, Math.min(1e7, Math.round(Number(raw.area) * 10) / 10)) : 0;
  const extent = Number.isFinite(Number(raw.extent))
    ? Math.max(0, Math.min(1e6, Math.round(Number(raw.extent) * 10) / 10)) : 0;

  const value = {
    v: SCHEMA,
    id: id,
    layer: layer,
    kind: kind,
    from: from,
    to: to,
    geometry: geo.value,
    color: color,
    icon: icon,
    arrow: arrow,
    title: title,
    titleEn: titleEn,
    body: body,
    related: related,
    tags: tags,
    aliases: aliases,
    source: source,
    importance: importance,
    createdAt: createdAt,
    updatedAt: new Date(now).toISOString(),   // 服务端生成，不接受前端伪造
    status: status,
    /* origin 只能由服务端写：迁移进来的基线是 seed，网页上存的一律 user。
       前端传什么都不认 —— 否则访客能把整批基线标成「自己改的」。 */
    origin: 'user',
    lane: lane,
    main: main,
    tint: tint,
    area: area,
    extent: extent
  };

  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_RECORD_BYTES) {
    return bad('单条记录超过 ' + Math.round(MAX_RECORD_BYTES / 1024) + ' KB');
  }
  return { ok: true, value: value };
}

/** 文档 _id 用 id 的哈希：实体 id 里有中文 / 冒号 / 括号 / @，不能当 _id 用 */
function docIdOf(id) {
  return 'a_' + crypto.createHash('sha256').update(String(id), 'utf8').digest('hex').slice(0, 28);
}

/**
 * 下发前再过一遍白名单，避免数据库里以后加了内部字段被顺手泄露。
 *
 * mode 兼容旧调用：true = meta、false = full，字符串则三选一。
 * 'geom' 是 2026-11-27 加的：地图全时段铺点时只要几何，正文一个字都不传。
 */
function publicRecord(d, mode) {
  const m = mode === true ? 'meta' : mode === false || mode == null ? 'full' : mode;
  const src = m === 'meta' ? META_FIELDS : m === 'geom' ? GEOM_FIELDS : FIELDS;
  const out = {};
  for (const k of src) if (d[k] !== undefined) out[k] = d[k];
  return out;
}

/* =========================================================
 * 模块（注入 ctx，依赖方向单向、可本地自检）
 * ========================================================= */
module.exports = function atlasModule(ctx) {
  const db = ctx.db, ok = ctx.ok, fail = ctx.fail;
  const authOf = ctx.authOf, parseBody = ctx.parseBody;

  /**
   * GET /atlas/list —— 公开
   *
   * 全部参数都可省略，省略即「不加这个限制」：
   *   id=<实体 id>         单条，永远返回全量字段（点开抽屉 / 编辑器用）
   *   ids=a,b,c            批量取，≤300 条；配合 fields=meta 做名录补全
   *   layer=territory,…    按图层过滤，可逗号分隔多个
   *   year=800             只要「覆盖这一年」的（from ≤ 800 ≤ to）—— 换年就是换一批
   *   from=…&to=…          取与这段区间有交集的（拖时间轴刷一段连续年代用）
   *   origin=user|seed     user=网页上存过的，seed=迁移进来的基线
   *   stage=1|0            只要 / 不要期次分段（id 里带 @ 的那些）
   *   lane=1               只要进时间轴名录的（3 千多条，全库 6 千条里的一半）
   *   fields=meta|full     meta 去掉 geometry 与正文，只留画时间轴要的字段
   *   since=<毫秒时间戳>    只取之后更新过的（前端增量同步）
   *   limit=<n>            本次最多返回多少条（默认 1000，上限 12000）
   *
   * 为什么要这些参数：改成「全在云端」之后集合里会有 6 千条、5.7 MB，
   * 一次全拉会让首屏卡死。按年 / 按层 / 只取名录三种问法覆盖了全部读场景。
   */
  async function list(event) {
    const q = event.queryStringParameters || {};
    const _ = db.command;
    const coll = db.collection(COLL);

    const numOrNull = function (v, label) {
      if (v == null || v === '') return null;
      const n = Number(v);
      if (!Number.isFinite(n)) throw new Error(label + ' 必须是数字');
      return Math.round(n);
    };

    let yearV, fromV, toV, sinceV, limitV;
    try {
      yearV = numOrNull(q.year, 'year');
      fromV = numOrNull(q.from, 'from');
      toV = numOrNull(q.to, 'to');
      sinceV = numOrNull(q.since, 'since');
      limitV = numOrNull(q.limit, 'limit');
    } catch (e) { return fail(400, e.message); }

    const layers = q.layer
      ? String(q.layer).split(',').map(function (s) { return s.trim(); }).filter(Boolean)
      : [];
    for (const l of layers) if (LAYERS.indexOf(l) === -1) return fail(400, '未知图层：' + l);

    const ids = q.ids
      ? String(q.ids).split(',').map(function (s) { return s.trim(); }).filter(Boolean)
      : [];
    if (ids.length > MAX_IDS) return fail(400, 'ids 过多（上限 ' + MAX_IDS + ' 条）');

    const origin = (q.origin === 'user' || q.origin === 'seed') ? q.origin : null;
    const stageWant = q.stage === '1' ? 1 : (q.stage === '0' ? 0 : null);
    const laneOnly = q.lane === '1';

    /* 单条查询永远给全量：编辑器要正文、抽屉要几何，省一次往返。
       批量 / 名录默认 meta，需要几何的调用方显式传 fields=full。 */
    const single = !!(q.id || ids.length);
    let mode;
    if (q.fields === 'full') mode = 'full';
    else if (q.fields === 'geom') mode = 'geom';
    else if (q.fields === 'meta') mode = 'meta';
    else mode = single ? 'full' : 'meta';

    /* ---- 查询条件 ---- */
    let cond = null;
    if (q.id) {
      cond = { id: String(q.id).slice(0, MAX_ID) };
    } else if (ids.length) {
      cond = { id: _.in(ids) };
    } else {
      const c = {};
      if (layers.length === 1) c.layer = layers[0];
      else if (layers.length > 1) c.layer = _.in(layers);
      if (origin) c.origin = origin;
      if (laneOnly) c.lane = true;
      if (yearV !== null) {
        c.from = _.lte(yearV);
        c.to = _.gte(yearV);
      } else {
        if (fromV !== null) c.to = _.gte(fromV);   // 记录结束不早于查询起点
        if (toV !== null) c.from = _.lte(toV);     // 记录起点不晚于查询终点
      }
      cond = Object.keys(c).length ? c : null;
    }

    const want = Math.max(1, Math.min(limitV === null ? DEFAULT_LIMIT : limitV, LIST_MAX));

    /* 服务端过滤不了的三件事，取回后在本机筛：
       draft/deleted（历史遗留的软删除）、期次、since 增量。 */
    const keep = function (d) {
      if (!d || !d.id) return false;
      if (d.status === 'draft' || d.status === 'deleted') return false;
      if (stageWant !== null) {
        const isStage = String(d.id).indexOf('@') !== -1;
        if (isStage !== !!stageWant) return false;
      }
      if (sinceV !== null && sinceV > 0) {
        const t = Date.parse(d.updatedAt || '');
        if (Number.isFinite(t) && t <= sinceV) return false;
      }
      return true;
    };

    const docs = [];
    let skip = 0, done = false;
    try {
      for (;;) {
        const base = cond ? coll.where(cond) : coll;
        const r = await base.skip(skip).limit(PAGE_MAX).get();
        const batch = r.data || [];
        skip += batch.length;
        if (batch.length < PAGE_MAX) done = true;
        for (const d of batch) {
          if (!keep(d)) continue;
          docs.push(d);
          if (docs.length >= want) break;
        }
        if (done || docs.length >= want) break;
      }
    } catch (e) {
      // 集合尚未创建时 CloudBase 会抛错，等价于「还没有任何实体」
      if (!docs.length) return ok({ records: [], count: 0, exists: false, fields: mode });
      done = true;
    }

    const records = docs.map(function (d) { return publicRecord(d, mode); });
    const newest = records.reduce(function (m, r) {
      return (r.updatedAt && r.updatedAt > m) ? r.updatedAt : m;
    }, '');
    return ok({
      records: records,
      count: records.length,
      fields: mode,
      more: !done,
      updatedAt: newest || null,
      exists: true
    });
  }

  /**
   * POST /atlas/ops —— 必须登录态
   * body: { ops: [ { op:'put', record:{...} } | { op:'remove', id:'...' } ] }
   * 先整批校验再整批写入：任何一条不合法，整批都不落库。
   */
  async function ops(event, headers) {
    const a = await authOf(headers);
    if (!a) return fail(401, '登录态无效或已过期，请重新登录');

    let body;
    try { body = parseBody(event); } catch (e) { return fail(400, '请求体解析失败：' + e.message); }
    const list = body && body.ops;
    if (!Array.isArray(list) || list.length === 0) return fail(400, 'ops 必须是非空数组');
    if (list.length > MAX_OPS) return fail(400, '单次 op 数量过多（上限 ' + MAX_OPS + '）');

    const now = Date.now();
    const nowIso = new Date(now).toISOString();
    const jobs = [];
    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (!isPlain(o)) return fail(400, '第 ' + (i + 1) + ' 条 op 不是对象');
      if (o.op === 'put') {
        const r = sanitize(o.record, now);
        if (!r.ok) return fail(400, '第 ' + (i + 1) + ' 条：' + r.msg);
        r.value.updatedAt = nowIso;
        jobs.push({ kind: 'put', docId: docIdOf(r.value.id), value: r.value, id: r.value.id });
      } else if (o.op === 'remove') {
        const id = typeof o.id === 'string' ? o.id.slice(0, MAX_ID) : '';
        if (!id) return fail(400, '第 ' + (i + 1) + ' 条：缺少 id');
        jobs.push({ kind: 'remove', docId: docIdOf(id), id: id });
      } else {
        return fail(400, '第 ' + (i + 1) + ' 条：未知 op');
      }
    }

    const coll = db.collection(COLL);
    let put = 0, removed = 0;
    try {
      for (const j of jobs) {
        if (j.kind === 'put') { await coll.doc(j.docId).set(j.value); put++; }
        else { await coll.doc(j.docId).remove().catch(function () { return null; }); removed++; }
      }
    } catch (e) {
      // 不回显堆栈（可能含集合名 / 内部路径）
      return fail(500, '写入失败，请稍后重试');
    }
    // 改/删之后名录表不能再用：这个实例立刻失效，别的实例最多等 60s TTL
    laneCache = null;
    return ok({ applied: jobs.length, put: put, removed: removed, updatedAt: nowIso });
  }

  /** GET /atlas/health —— 公开，部署后自检用；?stats=1 附带按层/按来源计数 */
  async function health(event) {
    let total = 0, exists = true;
    try {
      const r = await db.collection(COLL).count();
      total = (r && r.total) || 0;
    } catch (e) { exists = false; }
    const out = {
      collection: COLL, exists: exists, total: total, schema: SCHEMA, maxOps: MAX_OPS,
      limits: { rings: MAX_RINGS, paths: MAX_PATHS, array: MAX_ARRAY, bytes: MAX_RECORD_BYTES }
    };

    const q = (event && event.queryStringParameters) || {};
    if (q.stats === '1' && exists) {
      const byLayer = {}, byOrigin = {};
      for (const l of LAYERS) {
        try {
          const r = await db.collection(COLL).where({ layer: l }).count();
          byLayer[l] = (r && r.total) || 0;
        } catch (e) { byLayer[l] = -1; }
      }
      for (const o of ['seed', 'user']) {
        try {
          const r = await db.collection(COLL).where({ origin: o }).count();
          byOrigin[o] = (r && r.total) || 0;
        } catch (e) { byOrigin[o] = -1; }
      }
      out.byLayer = byLayer;
      out.byOrigin = byOrigin;
    }
    return ok(out);
  }

  /* =========================================================
   * bootstrap 的共用件（放在模块作用域，实例内存缓存才有意义）
   * ========================================================= */

  /* 事件层不再在服务端按年取（2026-11-27）：它跟其他点层一样整层进前端内存，
     换年 / 切时间区间都在本地筛，一次网络都不发。原来那个 ±60 年的窗口
     只服务于「当年的深色 + 邻近的淡点」，现在这件事由前端 range.js 负责。 */

  /* 名录表：全站共用，缓存在实例内存里。
     实测（2026-11-23）：一条重查询约 0.9s，可 9 条并行要 3.2s —— 多查询会
     互相拖慢，所以「合并成一次调用」本身不足以提速，得让热实例干脆不查。
     TTL 3 分钟 + 任何写操作立即失效：热实例 0ms，冷实例 3s（一次性）。
     陈旧窗口的风险已经封住：删掉的条目前端有 goneIds 过滤，改过的标题走
     overlay 本地覆盖，都不依赖这张表的最新性。 */
  const LANE_TTL_MS = 3 * 60 * 1000;
  let laneCache = null;

  /** 分页取完一个条件命中的文档（CloudBase 单次硬上限 1000 条） */
  async function grab(cond, want, meta) {
    const coll = db.collection(COLL);
    const docs = [];
    let skip = 0;
    try {
      for (;;) {
        const base = cond ? coll.where(cond) : coll;
        const r = await base.skip(skip).limit(PAGE_MAX).get();
        const batch = r.data || [];
        skip += batch.length;
        for (const d of batch) {
          if (!d || !d.id) continue;
          if (d.status === 'draft' || d.status === 'deleted') continue;
          docs.push(d);
          if (docs.length >= want) break;
        }
        if (batch.length < PAGE_MAX || docs.length >= want) break;
      }
    } catch (e) {
      // 集合还没建好：当成空，不要让整个首屏 500
      return [];
    }
    return docs.map(function (d) { return publicRecord(d, meta); });
  }

  async function laneTable() {
    if (laneCache && Date.now() - laneCache.at < LANE_TTL_MS) return laneCache.value;
    const packs = await Promise.all(LAYERS.map(function (l) {
      return grab({ layer: l, lane: true }, LIST_MAX, true);
    }));
    const lanes = {};
    for (let i = 0; i < LAYERS.length; i++) lanes[LAYERS[i]] = packs[i];
    laneCache = { at: Date.now(), value: lanes };
    return lanes;
  }

  /**
   * GET /atlas/bootstrap —— 公开
   *
   * 首屏一次要的全都给：9 层时间轴名录 + 用户增量 + 当年疆域 + 当年事件窗口
   * （外加调用方点名的整层几何，比如自然地理、历史时期）。
   *
   * 为什么要合并（2026-11-23 实测）：
   *   前端逐个问的话，开屏是 14 个云函数调用 —— 没热的实例每个都要冷启动，
   *   线上首次访问实测 28 秒、清缓存后 7.1 秒。合并成一次调用只剩 1 次冷启动。
   *
   * 参数
   *   year=800             要哪一年的疆域（省略则不带当年数据）
   *   static=nature,period 这些层的「整层几何」一并返回（只有不分桶的层该点）
   *
   * 返回
   *   { lanes:{层:[meta]}, layers:{层:[geom]}, user:[full], territory:[geom], event:[], year }
   *
   * ★ 2026-11-27：整层几何改用 fields=geom（去正文）。
   *   地图「全时段」模式要把整层点铺出来，纯画图用不到正文，而正文占六成体积。
   *   正文由抽屉 / 编辑器按 id 单条补取，所以这里砍掉不会让抽屉变空白。
   *   事件层不再按年取（year 只留疆域用）—— 它现在跟其他点层一样整层进内存，
   *   换年不再发请求。event 字段保留空数组，老前端不至于报错。
   */
  async function bootstrap(event) {
    const q = event.queryStringParameters || {};
    const _ = db.command;

    let yearV = null;
    if (q.year != null && q.year !== '') {
      const n = Number(q.year);
      if (!Number.isFinite(n)) return fail(400, 'year 必须是数字');
      yearV = Math.round(n);
    }
    const statics = q.static
      ? String(q.static).split(',').map(function (s) { return s.trim(); }).filter(Boolean)
      : [];
    for (const k of statics) if (LAYERS.indexOf(k) === -1) return fail(400, '未知图层：' + k);

    const staticsTask = statics.length
      ? Promise.all(statics.map(function (k) { return grab({ layer: k }, LIST_MAX, 'geom'); }))
      : Promise.resolve([]);
    const terrTask = yearV === null ? Promise.resolve([]) : grab({
      layer: 'territory', from: _.lte(yearV), to: _.gte(yearV)
    }, LIST_MAX, 'geom');

    const all = await Promise.all([laneTable(), grab({ origin: 'user' }, LIST_MAX, false),
      staticsTask, terrTask]);
    const lanes = all[0], user = all[1], staticsPacks = all[2], terr = all[3];
    const ev = [];

    const layers = {};
    for (let i = 0; i < statics.length; i++) layers[statics[i]] = staticsPacks[i] || [];
    let laneCount = 0;
    for (const k in lanes) laneCount += lanes[k].length;

    return ok({
      schema: SCHEMA,
      year: yearV,
      lanes: lanes,
      layers: layers,
      user: user,
      territory: terr,
      event: ev,
      count: {
        lanes: laneCount,
        user: user.length,
        territory: terr.length,
        event: ev.length
      }
    });
  }

  return { list: list, ops: ops, health: health, bootstrap: bootstrap };
};

/* 本地自检用：把校验函数挂到导出上，线上路由不会走到它。
   用法见 D:/WorkBuddyProjects/.../selftest-atlas.js —— 把 6 千条存量记录
   全过一遍 sanitize，确认「网页上改任意一条都不会因为超限被拒」。 */
module.exports.sanitize = sanitize;
module.exports.docIdOf = docIdOf;
