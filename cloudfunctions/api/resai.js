'use strict';
/* 资源下载页 · AI 补全（2026-11-21 加）
 * 与媒体库 mediaai.js 同源骨架：先按名称在 res 清单里找同名复用；没找到才调
 * 云开发内置 hy4-flash。返回的是「候选字段」，由前端填进表单等人确认 —— 本模块从不写资源数据。
 *
 * 字段范围（用户 2026-11-21 确认；2026-12-04 收窄 icon）：
 *   补：cat（分类）/ cost（费用）/ platform（平台）/ site（官网）/ desc（作用说明）
 *   不补：icon（图标 —— 模型拿不到「图标直达 URL」，只会编一个看起来像的地址；
 *        宁可留空走分类 emoji，也不让错图标混进公开页）
 *   不补：status（默认"在用"）/ added（录入当天）/ rating（评分）/ files（自存包）—— 一律手动，AI 不碰。
 *
 * ⚠️ 后端自带一份枚举（与 source/res/app.js 的 CATS/COSTS/PLATFORMS 对齐），
 *    AI 返回的描述性文字（"开发工具"/"Mac"）会被折算到下拉框真正认识的值；
 *    折算不了就留空，绝不把野值写进条目污染下拉。
 */
module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;
  const parseBody = ctx.parseBody;
  const clientIp = ctx.clientIp;
  const readDoc = ctx.readDoc;
  const RES_KEY = ctx.RES_KEY || 'res';

  const MODEL = 'hy4-flash';
  const GROUP = 'cloudbase';
  const MODEL_TIMEOUT_MS = 55000;
  const RATE_WINDOW_MS = 60 * 1000;
  const RATE_MAX = 12;

  // 与前端 source/res/app.js 一一对应（顺序也一致，便于比对）。
  const CAT_KEYS = ['效率工具', '文档笔记', '语言学习', '阅读', '影音娱乐', '设计创作', '文件磁盘', '数据分析', '网络工具', '开发 AI'];
  const COSTS = ['开源', '免费', '免费增值', '付费', '试用'];
  const PLATFORMS = ['Windows', 'macOS', 'Linux', 'Android', 'iOS', 'Web', '跨平台', 'AI 助手'];
  // 平台别名：键一律小写且去掉空格（normPlatforms 里会先 s.toLowerCase().replace(/\s/g,'')）。
  const PLAT_ALIAS = {
    windows: 'Windows', win: 'Windows', win32: 'Windows', win10: 'Windows', win11: 'Windows',
    mac: 'macOS', macos: 'macOS', osx: 'macOS', macosx: 'macOS',
    linux: 'Linux', ubuntu: 'Linux', debian: 'Linux',
    android: 'Android', ios: 'iOS', iphone: 'iOS', ipad: 'iOS',
    web: 'Web', browser: 'Web', webpage: 'Web',
    crossplatform: '跨平台', multiplatform: '跨平台',
    ai: 'AI 助手', aiassistant: 'AI 助手', assistant: 'AI 助手'
  };
  const ALLOWED = ['cat', 'cost', 'platform', 'site', 'icon', 'desc'];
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

  // 枚举归一化：先精确（忽略大小写），再双向包含；只有一个候选才采用，
  // 多个候选（如"工具"同时命中"效率工具"和"网络工具"）说明太模糊，宁可留空。
  function normEnum(v, list) {
    const s = clean(v, 40);
    if (!s) return '';
    const low = s.toLowerCase();
    for (let i = 0; i < list.length; i++) if (list[i].toLowerCase() === low) return list[i];
    let found = '', n = 0;
    for (let i = 0; i < list.length; i++) {
      if (list[i].indexOf(s) >= 0 || s.indexOf(list[i]) >= 0) { found = list[i]; n++; }
    }
    return n === 1 ? found : '';
  }

  function normPlatforms(v) {
    const arr = Array.isArray(v) ? v : String(v || '').split(/[,，\/]/);
    const out = [];
    for (let i = 0; i < arr.length; i++) {
      const s = clean(arr[i], 30).toLowerCase().replace(/\s+/g, '');
      if (!s) continue;
      let mapped = PLAT_ALIAS[s] || '';
      if (!mapped) {
        for (let j = 0; j < PLATFORMS.length; j++) {
          if (PLATFORMS[j].toLowerCase().replace(/\s+/g, '') === s) { mapped = PLATFORMS[j]; break; }
        }
      }
      if (mapped && out.indexOf(mapped) < 0) out.push(mapped);
    }
    return out.slice(0, PLATFORMS.length);
  }

  function normUrl(v) {
    const s = clean(v, 500);
    return /^https?:\/\//i.test(s) ? s : '';
  }

  function fieldsFrom(item) {
    if (!item) return null;
    return {
      cat: clean(item.cat, 30),
      cost: clean(item.cost, 30),
      platform: Array.isArray(item.platform) ? item.platform.slice(0, PLATFORMS.length).map(function (p) { return clean(p, 30); }).filter(Boolean) : [],
      site: clean(item.site, 500),
      icon: clean(item.icon, 500),
      desc: clean(item.desc, 600)
    };
  }

  // 空壳判定：六个字段全空 = 没资料可复用。
  function hasUsefulInfo(f) {
    return !!(f && (f.cat || f.cost || f.platform.length || f.site || f.icon || f.desc));
  }
  // 半壳判定：库内同名条目即使"有资料"，只要对用户所缺字段一个都补不上，
  // 复用它等于啥也没填，还会堵死 AI —— 必须至少命中一个 need 才算有效。
  function coversNeed(f, need) {
    if (!Array.isArray(need) || !need.length) return true;
    for (let i = 0; i < need.length; i++) {
      const k = need[i];
      if (k === 'platform') {
        if (f && f.platform && f.platform.length) return true;
      } else if (f && f[k] && String(f[k]).trim()) {
        return true;
      }
    }
    return false;
  }

  async function findInLibrary(name, need) {
    const want = normTitle(name);
    if (!want) return null;
    let doc;
    try { doc = await readDoc('media', RES_KEY); } catch (e) { return null; }
    const items = (doc && Array.isArray(doc.items)) ? doc.items : [];
    let loose = null;
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it || it.deleted) continue;
      const has = normTitle(it.name);
      if (!has) continue;
      const fields = fieldsFrom(it);
      if (has === want) {
        if (hasUsefulInfo(fields) && coversNeed(fields, need)) return { source: 'library', fields: fields };
        continue;
      }
      if (!loose && hasUsefulInfo(fields) && coversNeed(fields, need)
          && want.length >= 3 && has.length >= 3
          && (has.indexOf(want) >= 0 || want.indexOf(has) >= 0)) {
        loose = { source: 'library', fields: fields };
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
    return {
      cat: normEnum(j.cat, CAT_KEYS),
      cost: normEnum(j.cost, COSTS),
      platform: normPlatforms(j.platform),
      site: normUrl(j.site),
      /* icon 恒定空：模型给的图标地址无法验证真伪，错的图标比没图标更糟。
         前端 fillText 遇到空串不填，页面继续用分类 emoji 兜底。 */
      icon: '',
      desc: clean(j.desc, 600)
    };
  }

  async function askAi(name) {
    const cloud = require('@cloudbase/node-sdk');
    const app = cloud.init({ env: cloud.SYMBOL_CURRENT_ENV, timeout: MODEL_TIMEOUT_MS });
    const model = app.ai().createModel(GROUP);
    const sys = '你是软件资料库助手。用户会给出一个软件名称，你的任务是识别它并给出客观资料。'
      + '【最重要的规则】以名称为准：只要能根据名称认出这个软件，就照实填写；'
      + '只有名称本身完全无法识别（乱码、不存在、无任何信息）时，才可以把字段留空。'
      + '各字段能确定多少就填多少，个别字段不确定就单独留空，不要整条放弃。'
      + '只输出一个 JSON 对象，字段固定为 cat,cost,platform,site,icon,desc：'
      + 'cat 从这些分类里选一个最贴切的：效率工具/文档笔记/语言学习/阅读/影音娱乐/设计创作/文件磁盘/数据分析/网络工具/开发 AI；'
      + 'cost 是费用模式，从这些里选一个：开源/免费/免费增值/付费/试用，不确定留空；'
      + 'platform 是支持平台的字符串数组，从这些里选：Windows/macOS/Linux/Android/iOS/Web/跨平台/AI 助手，不确定留空；'
      + 'site 是官网地址，开源项目可填官方仓库地址，只填你高度确定的 URL，不确定填空字符串；'
      + 'icon 一律返回空字符串（图标地址无法验证，必须人工粘贴，不要编造）；'
      + 'desc 是不超过 120 字的客观作用说明（这软件干什么用、典型场景），不写主观评价、不写下载方式；'
      + '不要输出评分、状态、收录日期或 Markdown。';
    const user = '软件名称：' + name;
    const stream = await model.streamText({
      model: MODEL,
      temperature: 0,
      /* 同 mediaai.js：关闭 hy4-flash 的默认深度思考，思考 token 不可见但照常计费。 */
      thinking: { type: 'disabled' },
      messages: [{ role: 'system', content: sys }, { role: 'user', content: user }]
    });
    let text = '';
    for await (const chunk of stream.textStream) text += chunk;
    return fieldsFromAi(extractJson(text));
  }

  async function run(event, headers) {
    const auth = await authOf(headers);
    if (!auth) return fail(401, '请先登录管理端再使用 AI 补全');
    const ip = clientIp(event, headers);
    if (!rateOk(ip)) return fail(429, '补全太频繁，请一分钟后再试');

    let body;
    try { body = parseBody(event) || {}; } catch (e) { return fail(400, '请求体格式不对'); }
    const name = clean(body.name, 200);
    if (!name) return fail(400, '请先填写软件名称');
    // need = 前端当前缺的字段，只有白名单内的六个算数。
    const need = Array.isArray(body.need)
      ? body.need.filter(function (k) { return ALLOWED.indexOf(k) >= 0; })
      : [];

    const hit = await findInLibrary(name, need);
    if (hit) return ok(Object.assign({ source: 'library' }, hit.fields));

    let fields = null;
    try { fields = await askAi(name); } catch (e) {
      return fail(502, 'AI 补全失败：' + clean(e && e.message, 160));
    }
    if (!fields) return fail(502, 'AI 没按格式返回资料，请重试或手动填写');
    return ok(Object.assign({ source: 'ai', model: MODEL }, fields));
  }

  return { run: run };
};
