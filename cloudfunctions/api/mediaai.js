'use strict';
/* 媒体库 · AI 预填（2026-11-19 加）
 * 只做两件事：先按标题在现有 2400 条里找，找到就复用；没找到才调云开发内置 hy4。
 * 返回的是「候选字段」，由前端填进表单等人确认 —— 本模块从不写媒体数据。
 * 封面刻意不返回：模型编不出可靠图片 URL，库内已有封面也不在本次预填范围内。
 */
module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;
  const parseBody = ctx.parseBody;
  const clientIp = ctx.clientIp;
  const readDoc = ctx.readDoc;
  const MEDIA_TYPES = ctx.MEDIA_TYPES;

  const MODEL = 'hy4-flash';
  const GROUP = 'cloudbase';
  const MODEL_TIMEOUT_MS = 55000;
  const RATE_WINDOW_MS = 60 * 1000;
  const RATE_MAX = 12;
  const TYPE_NAME = { anime: '番剧', movie: '电影', book: '书籍', game: '游戏' };
  const hits = new Map();

  function rateOk(ip) {
    const now = Date.now();
    if (hits.size > 500) {
      for (const k of hits.keys()) if (now - hits.get(k).t > RATE_WINDOW_MS) hits.delete(k);
    }
    let r = hits.get(ip);
    if (!r || now - r.t > RATE_WINDOW_MS) { r = { t: now, n: 0 }; hits.set(ip, r); }
    if (r.n >= RATE_MAX) return false;
    r.n++;
    return true;
  }

  function normTitle(s) {
    return String(s || '').toLowerCase().replace(/[\s\u3000·:：・\-—_()（）\[\]【】《》「」!！?？.,，]/g, '');
  }
  function clean(v, max) { return String(v == null ? '' : v).trim().slice(0, max); }

  function fieldsFrom(item) {
    if (!item) return null;
    return {
      year: clean(item.year, 20),
      creator: clean(item.creator, 200),
      region: clean(item.region, 50),
      tags: Array.isArray(item.tags) ? item.tags.slice(0, 5).map(function (t) { return clean(t, 20); }).filter(Boolean) : [],
      summary: clean(item.summary, 600),
      link: clean(item.link, 500)
    };
  }

  // 空壳判定：核心资料字段（年份/主创/地区/简介）全空 = 没资料可复用。
  // tags 不算——老条目常只随手填了标签；link 单独也不算。
  // 命中空壳不能算数，否则会堵死 AI 补全的路（2026-11-20 修复）。
  function hasUsefulInfo(f) {
    return !!(f && (f.year || f.creator || f.region || f.summary));
  }

  // 半壳判定（2026-11-20 二次修复）：前端会带 need=当前缺的字段。
  // 库内同名条目即使"有资料"（如只有 year/creator），只要对用户所缺的字段
  // 一个都补不上，就是"半壳"——复用它等于啥也没填，还会堵死 AI。
  // 因此：need 存在时，库内必须至少能补上 need 中的一个字段才算有效命中。
  // need 缺省时保持旧行为（hasUsefulInfo 即可），兼容老前端与手动预填。
  function coversNeed(f, need) {
    if (!Array.isArray(need) || !need.length) return true;
    for (let i = 0; i < need.length; i++) {
      const k = need[i];
      if (k === 'tags') {
        if (f && Array.isArray(f.tags) && f.tags.length) return true;
      } else if (f && f[k] && String(f[k]).trim()) {
        return true;
      }
    }
    return false;
  }

  async function findInLibrary(title, type, need) {
    const want = normTitle(title);
    if (!want) return null;
    const keys = [type].concat(MEDIA_TYPES.filter(function (k) { return k !== type; }));
    let docs;
    try {
      docs = await Promise.all(keys.map(function (k) { return readDoc('media', k).catch(function () { return null; }); }));
    } catch (e) { return null; }
    let loose = null;
    for (let d = 0; d < docs.length; d++) {
      const items = (docs[d] && Array.isArray(docs[d].items)) ? docs[d].items : [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (!it || it.deleted || it.private) continue;
        const has = normTitle(it.title);
        if (!has) continue;
        const fields = fieldsFrom(it);
        if (has === want) {
          // 精确命中但对方是空壳/半壳（补不上用户所缺字段）：不算有效资料，继续找；找不到就走 AI
          if (hasUsefulInfo(fields) && coversNeed(fields, need)) return { source: 'library', type: keys[d], fields: fields };
          continue;
        }
        if (!loose && hasUsefulInfo(fields) && coversNeed(fields, need) && want.length >= 4 && has.length >= 4 && (has.indexOf(want) >= 0 || want.indexOf(has) >= 0)) {
          loose = { source: 'library', type: keys[d], fields: fields };
        }
      }
    }
    return loose;
  }

  function extractJson(text) {
    let s = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    const a = s.indexOf('{');
    const b = s.lastIndexOf('}');
    if (a < 0 || b <= a) return null;
    try { return JSON.parse(s.slice(a, b + 1)); } catch (e) { return null; }
  }

  function fieldsFromAi(j) {
    if (!j || typeof j !== 'object') return null;
    let tags = j.tags;
    if (!Array.isArray(tags)) tags = String(tags || '').split(/[,，]/);
    tags = tags.map(function (t) { return clean(t, 20); }).filter(Boolean).slice(0, 5);
    let link = clean(j.link, 500);
    if (link && !/^https?:\/\//i.test(link)) link = '';
    return {
      year: clean(j.year, 20),
      creator: clean(j.creator, 200),
      region: clean(j.region, 50),
      tags: tags,
      summary: clean(j.summary, 600),
      link: link
    };
  }

  async function askAi(title, type) {
    const cloud = require('@cloudbase/node-sdk');
    const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV, timeout: MODEL_TIMEOUT_MS });
    const model = app.ai().createModel(GROUP);
    const sys = '你是媒体资料库助手。用户会给出作品名称和一个媒体类型（番剧/电影/书籍/游戏）。'
      + '你的任务是识别这部作品并给出客观资料。'
      + '【最重要的规则】以名称为准：只要能根据名称认出这部作品，就照实填写资料；'
      + '即使作品的实际形式与给定类型不符（例如名称是一部国产剧、类型却标成「番剧」），'
      + '也绝不能因此把字段全部留空——类型只是用户建条目时的粗略分类，填错很常见。'
      + '只有当名称本身完全无法识别（乱码、不存在、无任何信息）时，才可以填空。'
      + '各字段能确定多少就填多少，个别字段不确定就单独留空，不要整条放弃。'
      + '只输出一个 JSON 对象，字段固定为 year,creator,region,tags,summary,link；'
      + 'year 填年份数字字符串，creator 填导演/作者/主创，region 填国家或地区；'
      + 'tags 是最多 5 个短标签的字符串数组，summary 是不超过 120 字的客观简介（不写主观评价）；'
      + 'link 只填你高度确定的官方或百科条目 URL，不确定就填空字符串；'
      + '不要输出封面、评分、感想或 Markdown。';
    const user = '类型：' + (TYPE_NAME[type] || '作品') + '\n名称：' + title;
    const stream = await model.streamText({
      model: MODEL,
      temperature: 0,
      /* hy4-flash 默认走深度思考，思考 token 全部计入 completion 且不进 textStream。
         实测同一条目：默认 3037 token / 27.6s，关思考后 72 token / 3.5s，正文长度不变。 */
      thinking: { type: 'disabled' },
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }]
    });
    let text = '';
    for await (const chunk of stream.textStream) text += chunk;
    return fieldsFromAi(extractJson(text));
  }

  async function run(event, headers) {
    const auth = await authOf(headers);
    if (!auth) return fail(401, '请先登录管理端再使用 AI 预填');
    const ip = clientIp(event, headers);
    if (!rateOk(ip)) return fail(429, '预填太频繁，请一分钟后再试');

    let body;
    try { body = parseBody(event) || {}; } catch (e) { return fail(400, '请求体格式不对'); }
    const title = clean(body.title, 200);
    if (!title) return fail(400, '请先填写标题 / 名称');
    const type = String(body.type || '');
    if (MEDIA_TYPES.indexOf(type) < 0) return fail(400, '作品类型不认识');
    // need = 前端当前缺的字段（year/creator/region/tags/summary/link 的子集）。
    // 库内同名条目若对这些字段一个都补不上，视为半壳、放行 AI。缺省则兼容旧行为。
    const allowedNeed = ['year', 'creator', 'region', 'tags', 'summary', 'link'];
    const need = Array.isArray(body.need)
      ? body.need.filter(function (k) { return allowedNeed.indexOf(k) >= 0; })
      : [];

    const hit = await findInLibrary(title, type, need);
    if (hit) return ok(Object.assign({ source: 'library', matchedType: hit.type }, hit.fields));

    let fields = null;
    try { fields = await askAi(title, type); } catch (e) {
      return fail(502, 'AI 预填失败：' + clean(e && e.message, 160));
    }
    if (!fields) return fail(502, 'AI 没按格式返回资料，请重试或手动填写');
    return ok(Object.assign({ source: 'ai', model: MODEL }, fields));
  }

  return { run: run };
};
