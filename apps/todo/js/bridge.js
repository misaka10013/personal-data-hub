/*!
 * 事项台 · 数据桥 (bridge.js)
 * ================================================================
 * 背景
 *   本页的界面来自「日程台」——一份 380KB 的单文件应用，功能完整
 *   （今日/7天/收集箱/日历/四象限/习惯/倒计时/番茄/统计 9 个视图，
 *    列表/卡片/看板/时间线 4 种显示模式，外加排序、筛选、搜索、提醒中心）。
 *
 *   它的数据层只依赖一个全局对象：
 *       window.__SMART_PAGE__.database
 *   全文件只有 5 个调用点：
 *       query({databaseId, pageSize, startCursor})
 *       addRecord({databaseId, properties})
 *       updateRecord({databaseId, recordId, properties})
 *       deleteRecord({databaseId, recordId})
 *       onUpdated(cb)
 *
 *   所以这里不改它一行 UI 代码 —— 只把这个对象实现一遍，指向自己的云开发。
 *
 * 字段约定的差异（这是本文件存在的全部理由）
 *   它的 properties 是「中文属性名 → {text|date|number|checkbox|select}」的
 *   Notion 式结构，落库前会摊平成扁平中文键值（见 normTask：r['标题']）。
 *   我们的后端是英文结构化 schema（title/list/important/urgent/status…），
 *   因为 AI 要按字段筛选、算优先级，中文键名没法稳定查询。
 *   于是这里做一层双向映射：写进去时英文化，读出来时中文化。
 *
 * 为什么不让后端直接存中文 props
 *   那样 AI 接口每次取数都要在服务端反解一遍，且「状态」「完成」这类判断
 *   散在字符串里，统计和重复规则都会变脆。结构化一次，省后面所有麻烦。
 * ================================================================
 */
(function (root, doc) {
  'use strict';

  var AUTH = root.MisakaAuth || null;

  /* ================================================================
   * 一、本地预置
   * ================================================================ */

  var SEED_KEY = 'wb_schedule_seeded';
  var LISTS_KEY = 'wb_schedule_custom_lists';

  /**
   * 清掉旧版遗留，两处一起清（2026-10-28 加）。
   *
   * 用户截图里侧栏凭空多了一个「work 3」清单 —— 库里根本没有 list='work' 的数据，
   * 它来自 localStorage 里的历史残留：
   *   ① `wb_schedule_custom_lists` 只追加不删，早期英文枚举 work/life/study 一直留着
   *   ② `wb_schedule_cache` 是日程台自己存的任务副本，离线/请求失败时会被 loadLocalCache 读回来
   * 两者叠加，页面上就出现一个查不到来源的清单和几条幽灵任务。
   *
   * ⚠️ 清缓存不能顺手「每次启动都清」——它是断网时的唯一兜底。
   *    所以用一次性标记 CACHE_VER 控制：只在版本变更时清一次。
   */
  var CACHE_KEY = 'wb_schedule_cache';
  var CACHE_VER_KEY = 'wb_cache_ver';
  var CACHE_VER = '2';

  function dropStaleLocal() {
    try {
      /* ① 旧任务缓存，一次性清掉 */
      if (localStorage.getItem(CACHE_VER_KEY) !== CACHE_VER) {
        localStorage.removeItem(CACHE_KEY);
        localStorage.setItem(CACHE_VER_KEY, CACHE_VER);
      }
      /* ② 英文清单名残留。任务数据不依赖它们 —— allLists() 是从任务里汇总清单的，
            删掉名字不会让任何一条任务消失；反过来，留着就会在侧栏多一个空清单。 */
      var cur = JSON.parse(localStorage.getItem(LISTS_KEY) || '[]');
      if (Object.prototype.toString.call(cur) === '[object Array]' && cur.length) {
        var stale = ['work', 'life', 'study'];
        var kept = cur.filter(function (x) { return stale.indexOf(x) < 0; });
        if (kept.length !== cur.length) localStorage.setItem(LISTS_KEY, JSON.stringify(kept));
      }
    } catch (e) { /* 隐私模式下 localStorage 会抛，忽略即可 */ }
  }

  /**
   * 预置清单。
   * 它的清单是纯本地概念（localStorage），不像任务那样进库 —— 所以这边种下去就行。
   * 只留「收集箱 + 工作/生活/学习」，不给增删口子：清单一旦能随手加，
   * 分类就会慢慢失效，这个坑在指尖时光里已经踩过一次了。
   */
  function seedLists() {
    try {
      var cur = JSON.parse(localStorage.getItem(LISTS_KEY) || '[]');
      if (Object.prototype.toString.call(cur) !== '[object Array]') cur = [];
      var want = ['收集箱', '工作', '生活', '学习'];
      var changed = false;
      for (var i = 0; i < want.length; i++) {
        if (cur.indexOf(want[i]) < 0) { cur.push(want[i]); changed = true; }
      }
      if (changed) localStorage.setItem(LISTS_KEY, JSON.stringify(cur));
    } catch (e) { /* 隐私模式下 localStorage 会抛，忽略即可 */ }
  }

  /**
   * 关掉它的示例数据。
   * 它的 loadAll 里有一句：库空 && 无 seed 标记 → seedDemo()，
   * 会往**真实库**里灌 6 条假任务 + 一堆假历史。第一次用必然触发。
   * 这里提前把标记置上，让它跳过。清单名它自己就用的「工作/生活/学习」，
   * 正好和我们一致 —— 也说明这三个清单是站得住的。
   */
  function killSeed() {
    try { localStorage.setItem(SEED_KEY, '1'); } catch (e) { }
  }

  dropStaleLocal();
  seedLists();
  killSeed();

  /* ================================================================
   * 二、登录门禁
   * ================================================================ */

  function loggedIn() {
    try { return !!localStorage.getItem('misakaToken'); } catch (e) { return false; }
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /**
   * 登录遮罩。
   * 不登录时 __SMART_PAGE__ 直接不挂，它的 getDB() 会返回 null，
   * 于是走「离线模式 + 本地缓存」分支 —— 页面照常渲染，只是没数据、被遮罩盖住。
   * 这样比对它的源码打补丁干净：不用改 getDB，也不用拦它的 boot。
   */
  function showLogin() {
    var mask = doc.createElement('div');
    mask.id = 'tdLoginMask';
    mask.innerHTML =
      '<div class="tdl-card">' +
      '  <div class="tdl-title">事项台</div>' +
      '  <div class="tdl-sub">这是私有页面，请输入口令</div>' +
      '  <input id="tdlPwd" class="tdl-input" type="password" placeholder="访问口令" autocomplete="current-password">' +
      '  <button id="tdlBtn" class="tdl-btn">进入</button>' +
      '  <div id="tdlMsg" class="tdl-msg"></div>' +
      '  <a class="tdl-back" href="/">← 返回博客</a>' +
      '</div>';
    doc.body.appendChild(mask);

    var style = doc.createElement('style');
    style.textContent =
      '#tdLoginMask{position:fixed;inset:0;z-index:99999;background:#F7F3EA;' +
      'display:flex;align-items:center;justify-content:center;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}' +
      '.tdl-card{width:320px;max-width:88vw;background:#FFFEFA;border:1px solid #E6DDCB;border-radius:14px;' +
      'padding:28px 24px;box-shadow:0 20px 48px rgba(74,60,42,.18)}' +
      '.tdl-title{font-size:20px;color:#2A2925;font-weight:600;letter-spacing:.04em}' +
      '.tdl-sub{font-size:12.5px;color:#9C9285;margin:6px 0 20px}' +
      '.tdl-input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #E6DDCB;border-radius:8px;' +
      'font-size:14px;background:#FBF7EE;color:#2A2925;outline:none}' +
      '.tdl-input:focus{border-color:#177CB0;background:#F5FAFD}' +
      '.tdl-btn{width:100%;margin-top:12px;padding:10px 0;border:none;border-radius:8px;background:#177CB0;' +
      'color:#fff;font-size:14px;cursor:pointer;letter-spacing:.06em}' +
      '.tdl-btn:disabled{opacity:.6;cursor:default}' +
      '.tdl-msg{min-height:18px;margin-top:10px;font-size:12.5px;color:#C3272B;text-align:center}' +
      /* 未登录时遮罩是全屏 z-index 99999 的，页面上任何入口都点不到 ——
         所以「返回博客」必须**也**长在遮罩里面，否则忘了口令的人就被困在这一页了 */
      '.tdl-back{display:block;margin-top:6px;text-align:center;font-size:12.5px;color:#9C9285;' +
      'text-decoration:none;letter-spacing:.02em}' +
      '.tdl-back:hover{color:#177CB0}';
    doc.head.appendChild(style);

    var pwd = doc.getElementById('tdlPwd');
    var btn = doc.getElementById('tdlBtn');
    var msg = doc.getElementById('tdlMsg');

    function submit() {
      var v = pwd.value;
      if (!v) { msg.textContent = '口令不能为空'; return; }
      btn.disabled = true; msg.style.color = '#9C9285'; msg.textContent = '验证中…';
      AUTH.login(v).then(function () {
        msg.style.color = '#5E8C6A'; msg.textContent = '验证通过，正在载入…';
        location.reload();
      }).catch(function (e) {
        btn.disabled = false;
        msg.style.color = '#C3272B';
        msg.textContent = (e && e.message) || '口令不对';
      });
    }
    btn.addEventListener('click', submit);
    pwd.addEventListener('keydown', function (e) { if (e.key === 'Enter') submit(); });
    setTimeout(function () { pwd.focus(); }, 60);
  }

  /* ================================================================
   * 三、字段映射
   * ================================================================ */

  var DB_IDS = {
    'RBTQ4jwngkyjWiZE7VqCJZ': 'tasks',
    'xaX0HSTIH0O7cXXvPnbsR2': 'habits',
    'gVxrxS4S2Zb2xddhphNdjT': 'countdowns',
    '6ny2WVjivlBujxY3ICpYGT': 'pomodoros'
  };

  /* 优先级：它的 P0~P3（字符串） ⇄ 我们的 0~3（数字） */
  var PRIO_TO_N = { P0: 0, P1: 1, P2: 2, P3: 3 };

  /* 重复：它的中文枚举 ⇄ 我们的英文枚举
     ⚠️ 「不重复」必须落到显式的 '不重复'，不能给空串。
     它源码里用 `repeat !== '不重复'` 判断是否重复，空串会被当成「重复项」，
     于是每条普通任务都被拉进重复实例计算里。 */
  var REPEAT_TO_EN = { '不重复': 'none', '每天': 'daily', '每周': 'weekly', '每月': 'monthly', '每年': 'yearly', '工作日': 'workday' };
  var REPEAT_TO_CN = { none: '不重复', daily: '每天', weekly: '每周', monthly: '每月', yearly: '每年', workday: '工作日' };

  function ymdOf(v) {
    var s = String(v == null ? '' : v).trim();
    if (!s) return '';
    var m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    return m ? m[1] + '-' + m[2] + '-' + m[3] : '';
  }

  /** 它的 properties（嵌套）→ 扁平中文键值，和后端无关，纯格式统一 */
  function flatten(props) {
    var out = {};
    if (!props || typeof props !== 'object') return out;
    for (var k in props) {
      if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
      var v = props[k] || {};
      if (typeof v !== 'object') { out[k] = v; continue; }
      if ('text' in v) out[k] = String(v.text == null ? '' : v.text);
      else if ('date' in v) out[k] = ymdOf(v.date);
      else if ('number' in v) out[k] = Number(v.number) || 0;
      else if ('checkbox' in v) out[k] = !!v.checkbox;
      else if ('select' in v) out[k] = String(v.select == null ? '' : v.select);
    }
    return out;
  }

  /** 子任务：它的 {t,m,dy,d} ⇄ 我们的 {title,min,days,done} */
  function subsFromFront(raw) {
    var arr = [];
    try { arr = JSON.parse(raw || '[]'); } catch (e) { return []; }
    if (Object.prototype.toString.call(arr) !== '[object Array]') return [];
    return arr.map(function (x) {
      return {
        title: String((x && (x.t || x.title)) || ''),
        min: Number((x && (x.m || x.min))) || 0,
        days: Number((x && (x.dy || x.days))) || 0,
        done: !!((x && (x.d || x.done)))
      };
    });
  }

  function subsToFront(subs) {
    if (!subs || !subs.length) return '';
    return JSON.stringify(subs.map(function (x) {
      return { t: x.title || '', m: Number(x.min) || 0, dy: Number(x.days) || 0, d: !!x.done };
    }));
  }

  /**
   * 前端 props（扁平中文）→ 后端 patch（英文结构化）。
   * 只映射**存在**的键 —— 它的 updateRecord 传的是 partial properties（只含改动字段），
   * 无脑补齐全部字段会把没动过的值一起写回去，并发时会互相覆盖。
   */
  function toBackTask(p) {
    var it = {};
    var has = function (k) { return Object.prototype.hasOwnProperty.call(p, k); };

    if (has('标题')) it.title = String(p['标题'] || '').slice(0, 200);
    if (has('备注')) it.note = String(p['备注'] || '');
    if (has('清单')) it.list = String(p['清单'] || '').trim() || '收集箱';
    if (has('标签')) {
      it.tags = String(p['标签'] || '').split(',').map(function (x) { return x.trim(); })
        .filter(function (x) { return !!x; });
    }
    if (has('优先级')) {
      var pk = String(p['优先级'] || '').toUpperCase();
      it.prio = (pk in PRIO_TO_N) ? PRIO_TO_N[pk] : 2;
    }
    if (has('重要')) it.important = !!p['重要'];
    if (has('紧急')) it.urgent = !!p['紧急'];
    if (has('已完成')) it.status = p['已完成'] ? 'done' : 'todo';

    if (has('提醒模式') || has('提醒设置')) {
      var cfg = null;
      try { cfg = JSON.parse(p['提醒设置'] || 'null'); } catch (e) { cfg = null; }
      if (!cfg || typeof cfg !== 'object') cfg = {};
      if (has('提醒模式')) cfg.mode = String(p['提醒模式'] || '');
      it.remind = cfg;
    }

    if (has('日期')) it.date = ymdOf(p['日期']);
    if (has('时间')) it.time = String(p['时间'] || '');
    if (has('预计时长')) it.estimate = Number(p['预计时长']) || 0;
    if (has('拆分')) it.subs = subsFromFront(p['拆分']);
    if (has('重复')) it.repeat = REPEAT_TO_EN[String(p['重复'] || '').trim()] || 'none';
    if (has('持续')) it.span = Math.max(1, Number(p['持续']) || 1);
    if (has('排序')) it.sort = Number(p['排序']) || 0;
    /* 链接：长度和后端一致（≤500）。空串是有效值（= 清掉链接），
       所以用 has() 判断而不是真值判断。 */
    if (has('链接')) it.link = String(p['链接'] || '').slice(0, 500);
    /* 目标id 必须显式带上才能清空（写空串 = 从目标上摘下来），
       所以用 has() 判断而不是真值判断 —— 空串是有效值。 */
    if (has('目标id')) it.goalId = String(p['目标id'] || '');
    /* 目标内顺序：0 也是有效值（= 没排过），同样用 has() 判断 */
    if (has('目标顺序')) it.goalSort = Number(p['目标顺序']) || 0;

    /* 新建时补两个默认值：它不传这两个键，但没有 status 后端会判成 todo 没错，
       repeat 缺省 none 也没错 —— 所以只在新建路径上补，更新路径不碰。 */
    return it;
  }

  /** 后端 item → 前端 props（扁平中文）。必须给全字段：
      normTask 读不到键就退回默认值，「不重复」缺失会被当成重复项。 */
  function toFrontTask(it) {
    var r = { _id: it._id };
    r['标题'] = it.title || '';
    r['备注'] = it.note || '';
    r['清单'] = it.list || '收集箱';
    r['标签'] = (it.tags || []).join(',');
    r['优先级'] = 'P' + (typeof it.prio === 'number' ? it.prio : 2);
    r['重要'] = !!it.important;
    r['紧急'] = !!it.urgent;
    r['已完成'] = it.status === 'done';
    r['提醒模式'] = (it.remind && it.remind.mode) || '不提醒';
    r['提醒设置'] = (it.remind && (it.remind.offsets || []).length) ? JSON.stringify(it.remind) : '';
    r['日期'] = it.date || '';
    r['时间'] = it.time || '';
    r['预计时长'] = it.estimate || 0;
    r['完成时间'] = ymdOf(it.doneAt);
    r['拆分'] = subsToFront(it.subs);
    r['重复'] = REPEAT_TO_CN[it.repeat] || '不重复';
    /* 重复来源（2026-11-01 加）：这条若是「重复规则自动生成出来的当天那份」，
       这里存母版 id；普通事项为空串。
       ★ 为什么必须传：实例自己的 repeat 恒为 'none'（后端防套娃），
         所以只靠「重复」这一栏永远认不出它是自动生成的 —— 用户就是这么
         被坑的：界面上看着是条普通任务，删了明天又冒出来，找不到原因。 */
    r['重复来源'] = it.instanceOf || '';
    r['持续'] = it.span || 1;
    r['排序'] = it.sort || 0;
    /* 外部链接（2026-11-01 加）：AI 写接口一直支持这个字段，但这里没带过来，
       于是「AI 说链接已经加到事项上了」在网页上完全看不到 —— 写得进、看不见。
       现在详情面板会把它渲染成可点的链接（只放行 http/https，见 safeHref）。 */
    r['链接'] = it.link || '';
    /* 所属目标（2026-10-31 加）：只放 id，名字去 S.goals 里查 ——
       目标改名后不用回写几十条事项。空字符串 = 没挂目标。 */
    r['目标id'] = it.goalId || '';
    /* 目标内顺序（2026-11-01 加）：0 = 没排过，前端回退按日期排 */
    r['目标顺序'] = it.goalSort || 0;
    r['创建时间'] = ymdOf(it.createdAt);
    return r;
  }

  /* ================================================================
   * 四、网络
   * ================================================================ */

  function api(method, path, body, query) {
    if (!AUTH) return Promise.reject(new Error('鉴权库未加载'));
    var opts = { method: method, query: query };
    /* ⚠️ GET/HEAD 不能带 body —— 浏览器的 fetch 会直接抛
       「Request with GET/HEAD method cannot have body」。
       auth.js 判断的是 `opts.body !== undefined`，所以传 null 也算有 body，
       必须整个不传这个键。 */
    if (String(method).toUpperCase() !== 'GET' && body !== undefined) opts.body = body;
    return AUTH.request(path, opts)
      .then(function (j) {
        if (!j || !j.ok) {
          var e = new Error((j && j.msg) || '服务返回异常');
          e.server = j;
          throw e;
        }
        return j;
      });
  }

  /* ================================================================
   * 五、database 适配
   * ================================================================ */

  function queryOpt(opt) {
    var table = DB_IDS[opt && opt.databaseId];
    if (!table) return Promise.resolve({ results: [], hasMore: false, nextCursor: null });

    if (table === 'tasks') {
      var offset = parseInt(opt.startCursor, 10) || 0;
      var limit = Math.min(parseInt(opt.pageSize, 10) || 200, 300);
      return api('GET', '/todo/full', null, { offset: offset, limit: limit })
        .then(function (j) {
          var items = (j.items || []).map(toFrontTask);
          return {
            results: items,
            hasMore: !!j.truncated,
            nextCursor: j.truncated ? String(offset + items.length) : null,
            /* 重复规则（母版）清单：只有第一页带，后端在 offset>0 时给空数组。
               母版不进 results（它不是待办），但要能回答「这条是从哪条规则来的」，
               以及提供「停止这个重复」的落点。 */
            templates: j.templates || [],
            /* 回收站（2026-11-01 加）：软删事项的精简清单，同样只有第一页带。
               不放进 results —— 它们是删掉的东西，混进待办列表就是幽灵条目。 */
            trash: j.trash || []
          };
        });
    }

    return api('GET', '/todo/misc', null, { kind: table }).then(function (j) {
      return {
        results: (j.rows || []).map(function (row) {
          var p = row.p || {};
          p._id = row._id;
          return p;
        }),
        hasMore: false,
        nextCursor: null
      };
    });
  }

  function addRecord(opt) {
    var table = DB_IDS[opt && opt.databaseId];
    if (!table) return Promise.resolve(null);

    if (table === 'tasks') {
      var it = toBackTask(flatten(opt.properties));
      if (!it.status) it.status = 'todo';
      if (!it.repeat) it.repeat = 'none';
      return api('POST', '/todo/items', Object.assign({ action: 'create' }, it))
        .then(function (j) { return { id: j.item && j.item._id }; });
    }

    return api('POST', '/todo/misc', { action: 'add', kind: table, p: flatten(opt.properties) })
      .then(function (j) { return { id: j.id }; });
  }

  function updateRecord(opt) {
    var table = DB_IDS[opt && opt.databaseId];
    if (!table) return Promise.resolve(null);

    if (table === 'tasks') {
      var it = toBackTask(flatten(opt.properties));
      return api('POST', '/todo/items', Object.assign({ action: 'update', id: opt.recordId }, it))
        .then(function () { return { id: opt.recordId }; });
    }

    /* 杂项表是整条覆盖（它的 apiSaveHabit 每次也是全量 props），所以直接整存 */
    return api('POST', '/todo/misc', { action: 'update', kind: table, id: opt.recordId, p: flatten(opt.properties) })
      .then(function () { return { id: opt.recordId }; });
  }

  function deleteRecord(opt) {
    var table = DB_IDS[opt && opt.databaseId];
    if (!table) return Promise.resolve(null);

    if (table === 'tasks') {
      /* 任务走软删（status=dropped）：误点了还能从库里捞回来，
         而 todoFull 不会下发 dropped，前端看起来就是删掉了。 */
      return api('POST', '/todo/items', { action: 'delete', id: opt.recordId });
    }
    return api('POST', '/todo/misc', { action: 'delete', kind: table, id: opt.recordId });
  }

  /**
   * 停止某条重复（2026-11-01 加）
   * ----------------------------------------------------------------
   * 传**任意一天那条实例**的 id 就行，后端顺着 instanceOf 找母版。
   * 前端手上通常只有实例 id —— 母版根本不在列表里。
   *
   * ★ 为什么单开一个函数而不复用 saveRecord：这不是改字段，是停一条规则。
   *   走 update 得先知道母版 id 和它的全部字段，而前端两样都没有。
   */
  function stopRepeat(id) {
    if (!id) return Promise.resolve(null);
    return api('POST', '/todo/items', { action: 'stopRepeat', id: id });
  }

  /**
   * 恢复软删的事项（2026-11-01 加，回收站用）
   * ----------------------------------------------------------------
   * 后端 itemsOps 的 restore 早就有（AI 一直在用），但网页侧没有出口 ——
   * 删除是软删，可网页既看不到也捞不回来，等于真删。
   * 返回 { id, status:'todo' }；这里是新增的一条写路径，没有别的调用方。
   */
  function restoreItem(id) {
    if (!id) return Promise.resolve(null);
    return api('POST', '/todo/items', { action: 'restore', id: id });
  }

  /**
   * 备注改动记录（2026-10-31 加）
   * ----------------------------------------------------------------
   * 后端每次改 note 都会留一条（谁/何时/改前改后变了哪一块），
   * 这里按需单条查，**不塞进 query()**：
   *   /todo/full 是每次打开页面都拉的 40 万字符级全量，历史是低频操作，
   *   混进去等于给所有人加体积，而九成会话根本不会点开它。
   * 返回 { rows, item }；后端没带 history 时 rows 是空数组而不是 undefined，
   * 让上层不用到处判空。
   */
  function noteHistory(id) {
    if (!id) return Promise.resolve({ rows: [], item: null });
    return api('GET', '/todo/item', null, { id: id, history: '1' }).then(function (j) {
      return { rows: (j && j.noteHistory) || [], item: (j && j.item) || null };
    });
  }

  /* ================================================================
   * 目标层（2026-10-31 加）
   * ----------------------------------------------------------------
   * 目标不是「又一张表」，而是给事项加一条向上的引用：这条事是为了什么。
   * 所以它挂在 __SMART_PAGE__ 下与 database 平级，而不是塞进 DB_IDS ——
   * 塞进去就得伪装成 record，反而要编造一堆 properties 映射，绕远路。
   *
   * ★ 这里**只做数据搬运**，健康度（休眠几天、下一步是谁）由后端算好送上来。
   *   前端算的话，日历/看板/统计三处都得再算一遍，迟早不一致。
   * ================================================================ */
  function goalsList() {
    return api('GET', '/todo/goals').then(function (j) {
      return {
        goals: (j && j.goals) || [],
        legacy: (j && j.legacy) || [],
        today: (j && j.today) || '',
        hint: (j && j.hint) || ''
      };
    });
  }

  function goalsWrite(body) {
    return api('POST', '/todo/goals', body).then(function (j) { return j || {}; });
  }

  /**
   * 实时订阅：原平台是多端推送，我们没有长连接（云函数跑不了 WebSocket），
   * 这里退化成「页面重新可见时自己拉一遍」。
   * 它只在切回标签页 / 打开时触发，不占轮询成本，对单人使用够了。
   */
  function onUpdated(cb) {
    if (typeof cb !== 'function') return;
    doc.addEventListener('visibilitychange', function () {
      if (!doc.hidden) {
        try { cb({ databaseIds: Object.keys(DB_IDS) }); } catch (e) { }
      }
    });
  }

  /* ================================================================
   * 六、挂载
   * ================================================================ */

  if (!loggedIn()) {
    /* 不挂 database：它的 getDB() 拿到 null 会走离线分支，页面结构照常起来，
       然后被遮罩盖住。登录成功后整页 reload，数据自然就通了。 */
    root.__SMART_PAGE__ = null;
    if (doc.readyState === 'loading') {
      doc.addEventListener('DOMContentLoaded', showLogin);
    } else {
      showLogin();
    }
  } else {
    root.__SMART_PAGE__ = {
      database: {
        query: queryOpt,
        addRecord: addRecord,
        updateRecord: updateRecord,
        deleteRecord: deleteRecord,
        onUpdated: onUpdated,
        /* 备注改动记录：不是原平台 database 契约的一部分，是本项目额外挂的。
           页面侧拿 getDB().noteHistory(id) 用，别指望它能被别的壳子复用。 */
        noteHistory: noteHistory,
        /* 目标层（2026-10-31 加）：读目标树 / 写目标（增删改 + 认领存量） */
        goalsList: goalsList,
        goalsWrite: goalsWrite,
        /* 停止重复（2026-11-01 加）：传实例 id 即可，后端找母版停掉 */
        stopRepeat: stopRepeat,
        /* 回收站（2026-11-01 加）：把软删的事项恢复成 todo */
        restoreItem: restoreItem
      }
    };
  }
})(window, document);
