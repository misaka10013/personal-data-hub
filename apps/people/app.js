/* 追星档案 · 业务逻辑（/people/）
 * =========================================================
 * ⚠️ 本文件由 _tools/_split-people.cjs 从预览单文件自动抽出。
 * 依赖（见 index.html 的引入顺序）：
 *   vendor/marked        Markdown 渲染（自托管）
 *   ../_lib/secrets.js      加解密（全站统一）
 *   ../_lib/auth.js         登录 / token / 请求
 *   ../_lib/photo-protect.js 图片混淆与真加密
 *
 * 数据：云端 /people/* 是**唯一副本** —— 刻意不再发布「降级快照」（原因见下方 SNAPSHOT_FILES 注释）。
 * 后端路由：GET /people/list · POST /people/ops · POST /people/sign · POST /people/uploadurl · POST /people/hit
 * 接口细节见 cloudfunctions/api/index.js 里 routePeopleXxx 那一节。
 * ========================================================= */

/* 首屏①大图轮播 + 首屏②随机滚动窗 + 列表卡片（文字压图上）+ 详情
   全部用 DOM 构建，避免字符串拼 HTML 的转义/语法风险 */
(async function(){
  var API = 'https://YOUR-ENV-ID.ap-shanghai.app.tcloudbase.com/api';
  var PHW = window.__PHOTO_W__ || {};   // 静态降级时才用：url → [w,h]

  /* ---- 数据加载：云端 /people/list 优先，静态 mock 降级 ----
     photo 对象统一结构：{ url, w, h, priv?, raw? }
       · 云端：url=混淆 .bin 的签名 URL（fetch 后要切头还原）
       · 静态降级：url=明文 COS 直链，raw=true（直接 img.src，不用切头） */
  /* 解密密钥的 KDF 参数：全站统一固定 salt（其 base64 解码即 'misaka-main-v1'）+ 槽位 'main'。
     ⚠️ 绝不能改成「从 /people/list 的 kdf.salt 取」—— people 数据集不写 kdf（实测恒为 null），
        取不到就退化成空串，deriveKey 直接抛「salt 不能为空」，表现就是「一解锁就失败」。
        这两个值必须与 source/res/app.js、source/media/app.js、source/map/app.js 完全一致，
        否则同标签页跨模块的密钥缓存（sessionStorage.misakaKey:main）对不上、每次换页都要重输密码。 */
  var SALT = 'bWlzYWthLW1haW4tdjE=';
  var ITER = 600000;
  var CLOUD = { items: [], priv: [], privCount: 0, kdf: null, rev: 0, degraded: true };
  var privItems = [];             // 私密人物（解锁后解密得到）
  var key = null;                 // 解密密钥（解锁后）
  var curPerson = null;           // 详情页当前打开的人物（锁定时要靠它决定「退回列表」还是「就地重渲染」）
  /* ---- 清单缓存（sessionStorage，2026-10-03 加）----
     ⚠️ 只缓存**匿名**那份响应（authed=false）。带 token 的那份含私密人物密文块与
        更全的热度计数，缓存它等于把「已解锁」的状态写进本地存储，也容易旧。
     ⚠️ TTL 取 5 分钟：写真的签名链接本身 24h 有效，5 分钟远在其内、不会链接过期；
        而任何写操作成功后都会立刻清缓存（见 opsCommit），所以不会出现
        「自己刚改完、一刷新还是旧数据」。
     ⚠️ 命中就**直接返回、完全不打网络** —— 收益正来自这里（省掉一次 0.3~3.7s 的函数
        冷启动）。代价是 5 分钟内卡片上的热度角标可能偏旧（指的是**别人**新增的计数）；
        而**自己**产生的增量会被就地补进这份缓存（见 bumpCachedCount），所以不会出现
        「我刚点的赞、刷新一下就不见了」—— 那是 2026-10-04 修掉的 bug。
     🔴 缓存里带着写入时的 rev —— 留着旧 rev 会让编辑面板被后端 409 拦下
        （表现成「保存失败：云端数据已变化」，其实只是自己的旧缓存），所以写成功必须清。 */
  var LIST_CACHE = 'misaka:peopleList:v1';
  var LIST_CACHE_TTL = 5 * 60 * 1000;
  function readListCache(){
    try{
      var raw = sessionStorage.getItem(LIST_CACHE);
      if(!raw) return null;
      var o = JSON.parse(raw);
      if(o && o.data && Array.isArray(o.data.items) && o.data.items.length) return o;
    }catch(e){}
    return null;
  }
  function dropListCache(){ try{ sessionStorage.removeItem(LIST_CACHE); }catch(e){} }
  /* ---- 自己互动后，把增量补进本地缓存（2026-10-04 加）----
     🔴 为什么必须有：/people/hit 是免 token 的**访客**写路径，它不清缓存；而缓存命中时
        loadPeople 一次网络都不发 → 访客看完/点赞后离开页面再回来（5 分钟内）命中的是
        「首访那一刻」的旧快照，自己刚产生的 view/like 被整片盖掉，表现为「我的点赞丢了」。
        复现脚本：_tools/_people-preview/_diag-counter-vanish.js（改前 10/10 断言的是这个 bug）。
     ✅ 这是**纯显示层**补丁：只改本地缓存里那份计数，**永不回写云端** → 不可能把服务端计数改坏；
        TTL 一到重拉就与服务端对齐，偏差只可能「偏低」不可能「虚高」。
     ⚠️ 两条不能写错：
        ① 必须原样保留 `at`（直接 stringify 整个 c）。把 at 刷成 now = 缓存无限续期，
           别人的新计数就永远看不到了。
        ② 必须先 readListCache() 判空再写。缓存已被 opsCommit 清掉时不能把它写回去，
           否则会把过期的 rev 复活 → 编辑面板被后端 409 拦（既有铁律）。 */
  function bumpCachedCount(field, id){
    try{
      var c = readListCache(); if(!c) return;
      var d = c.data; if(!d) return;
      if(!d[field] || typeof d[field] !== 'object') d[field] = {};
      d[field][id] = (Number(d[field][id]) || 0) + 1;
      sessionStorage.setItem(LIST_CACHE, JSON.stringify(c));
    }catch(e){}
  }

  async function loadPeople(authed){
    var cached = authed ? null : readListCache();
    if(cached && (Date.now() - Number(cached.at || 0)) < LIST_CACHE_TTL){
      return cached.data;                     // 命中：本次访问一次网络请求都不发
    }
    var headers = authed && MisakaAuth.isLoggedIn()
      ? { 'Authorization': 'Bearer ' + MisakaAuth.token() } : {};
    try {
      var r = await fetch(API + '/people/list', { headers: headers });
      var j = await r.json();
      if (j && j.ok && Array.isArray(j.items) && j.items.length) {
        j.items = validItems(j.items);        // 边界净化（见 validItems）
        if(!authed){
          // 存的是「净化后、ensureTaglines 之前」的原始响应 ——
          // 别把 _taglineAuto 这类纯内存标记写进缓存（ensureTaglines 跑在更后面）
          try{ sessionStorage.setItem(LIST_CACHE, JSON.stringify({ at: Date.now(), data: j })); }catch(e){}
        }
        return j;   // { items, priv, privCount, kdf, rev, views, likes, ... }
      }
    } catch(e) {}
    if(cached) return cached.data;             // 网络挂了但有旧缓存 → 用旧的（好过一片空白）
    var PH = window.__PHOTOS__ || {};
    /* ⚠️ 两个 window 全局都必须带空值兜底。
       正式页**刻意不再发布降级快照** `data/*.js`（那份快照含全部 74 人的姓名，
       包括已转私密的人 —— 而它是公开可下载的，等于把「私密人物是谁」直接告诉访客；
       且云端不可达时页面还会把私密人物当公开卡片渲染）。
       所以正式页上 `window.__PEOPLE__` / `__PHOTO_W__` **恒为 undefined** ——
       这里不兜底就是 TypeError，整个脚本挂掉、连错误提示都出不来。 */
    var items = (((window.__PEOPLE__ || {}).items) || []).map(function(p){
      var urls = PH[p.name] || [];
      var photos = urls.map(function(u){
        var d = PHW[u] || [0, 0];
        return { url: u, w: d[0], h: d[1], raw: true };
      });
      return Object.assign({}, p, { photos: photos });
    });
    return { items: items, priv: [], privCount: 0, kdf: null, rev: 0, degraded: true };
  }
  CLOUD = await loadPeople(false);
  var PD = CLOUD.items;

  /* ---- 三次元 / 二次元 双面切换（2026-12-31）----
     二次元角色在条目里带 kind:"acg"；缺省 kind = 三次元（老数据零迁移）。
     SIDE 记在 localStorage（切面不动 URL —— hash 是详情深链 #p2 / #a2 的地盘）。 */
  var SIDE = 'real';
  try{ if(localStorage.getItem('peopleSide')==='acg') SIDE='acg'; }catch(e){}
  function isAcg(p){ return !!(p && p.kind==='acg'); }
  function sideOf(p){ return isAcg(p) ? 'acg' : 'real'; }
  function sideItems(){ var acg = SIDE==='acg'; return PD.filter(function(p){ return (sideOf(p)==='acg')===acg; }); }
  function L(realWord, acgWord){ return SIDE==='acg' ? acgWord : realWord; }
  /* 评分 → 层级：与导入脚本（_tools/_people-preview/_build-acg-import.cjs）同一套映射 */
  function tierOfScore(n){ n=Number(n); if(n===5) return 'S'; if(n===4) return 'A'; if(n===3) return 'B'; return 'watch'; }

  /* ---- 写真灯的 viewer 状态 ---- */
  var CAP_TOL = 1.02;        // 显示宽超过像素宽这个比例就封顶（再放只是拉虚）
  var viewer = null;         // 每次都重建，别跨人物复用
  var vItems = [];           // 当前这个人物的写真列表（photo 对象），给 title/反查用
  var vUrls = [];            // 与 vItems 对齐：每张写真还原后的实际显示 URL（blob 或明文 COS）
  var vName = '';

  /* ---- 图片工具 ----
     写真全走「混淆/加密」保护（防云审核），不能用数据万象缩略，
     所以不再有 thumb/cover 多档 —— 只有「原图」一档，photo 对象自带 w/h。
     photo 对象：{ url, w, h, priv?, raw? }；raw=true 表示明文直链（静态降级）。 */
  function seed(s){ var h=0; for(var k=0;k<s.length;k++) h=(h*31+s.charCodeAt(k))>>>0; return h; }
  function phOf(p){ return (p.photos||[]).slice(); }
  /* 公开写真（首屏/列表/卡片用，访客可见，绝不能混入私密写真） */
  function pubOf(p){ return phOf(p).filter(function(x){ return !x.priv; }); }
  /* 该人物「最撑得起大图」的那张（仅公开）：按宽度降序 */
  function bestPic(p){
    var a=pubOf(p); if(!a.length) return null;
    var bi=0, bw=-1;
    for(var i=0;i<a.length;i++){ var w=a[i].w||0; if(w>bw){ bw=w; bi=i; } }
    return a[bi];
  }
  function bestW(p){ var b=bestPic(p); return b ? (b.w||0) : 0; }
  /* ---- 列表封面：**按位置取**，不是按宽度 ----
     公开写真的第 1 张 = 详情页大图（hero），第 2 张 = 列表卡片 / 随机窗头像的封面；只有 1 张时都用它。
     ⚠️ 以前列表卡片和头像也用 `bestPic`（公开写真里最宽的那张）→ 编辑面板里「列表封面」那个拖拽
        **完全没效果**（用户拖完会发现卡片封面根本没变，以为功能坏了）。
     ⚠️ **首页轮播故意不用这个** —— 轮播主图要铺满 ~1100px，必须挑最宽的，否则会糊
        （见 poolAt 的 heroW 过滤）。所以轮播继续用 bestPic，角标文案里也不再声称管轮播。 */
  function coverOf(p){
    var a=pubOf(p);
    return a.length ? (a[1]||a[0]) : null;
  }
  /* ---- 按用途取图地址（缩略图分级的关键）----
     · wantThumb=true → **列表卡片 / 随机窗头像 / 轮播缩略轨 / 详情写真网格**：
       用 400px 缩略图（实测平均 30KB，是原图的 1/6）
     · wantThumb=false → **首页轮播主图 / 详情 hero / 灯箱**：用原图
       （实测原图本身大多只有 400~600px，没有「更清晰的档」可缩 —— 这一档就是最好的）
     ⚠️ 老图没有 thumbUrl，自动回退到原图，不会破图。 */
  function picUrl(ph, wantThumb){
    if(!ph) return '';
    if(wantThumb && ph.thumbUrl) return ph.thumbUrl;
    return ph.url || '';
  }
  function hasPic(p){ return phOf(p).length>0; }          // 有写真（含私密，详情页要显示张数）
  function hasPub(p){ return pubOf(p).length>0; }         // 有公开写真（首屏/列表才显示）
  function pic(p,k){ var a=pubOf(p); if(!a.length) return null; return a[((k%a.length)+a.length)%a.length]; }
  /* 给 img 挂上真实地址。
     ⚠️ 数据万象对**请求密度**敏感：同页短时间连拉十几张会零星返回 514
        （实测：curl 慢速串行 100% 成功；浏览器内快速连拉必挂一批；静置即恢复）。
        这是一条真实存在的服务端限流，线上同样会遇到。
        解法＝全局队列（2 路并发）+ 相邻请求最小间隔 + 指数退避重试（最多 3 次）。 */
  /* 图片请求队列。
     历史：当年图片走**数据万象**，浏览器内并发 4 会触发风控返回 514，所以压到 max:2 + 每张隔 120ms。
     现在图片是**云存储直连**（`/people/list` 签好名的 URL 直达桶），没有那层风控 ——
     那个保守设置反而成了瓶颈（用户反馈「加载图片慢」）→ 放开到 6 路、不再人为间隔。
     ⚠️ 单张原图实测 200–560KB，首屏视口十几张就是好几 MB，带宽才是真正的天花板
        （要根治得靠缩略图，见 README 的「性能」一节）。 */
  var Q = { max: 6, gap: 0, run: 0, wait: [], last: 0 };
  function pump(){
    if(Q.run >= Q.max || !Q.wait.length) return;
    var now = Date.now();
    var wait = Math.max(0, Q.last + Q.gap - now);   // 相邻请求至少隔 gap 毫秒
    if(wait > 0){ setTimeout(pump, wait); return; }
    var job = Q.wait.shift();
    Q.run++; Q.last = Date.now();
    job();
  }
  function schedule(fn){ Q.wait.push(fn); pump(); }
  function done(){ Q.run--; setTimeout(pump, 0); }

  /* 混淆图的还原缓存：同一签名 URL 只 fetch+切头 一次，之后复用 blob URL。
     ⚠️ 缓存必须**封顶回收**。key 是完整签名 URL，而 `refreshAll` 每次都会重新签名
        （签名字符串带时间戳 → 与上次不同）→ 命中不了旧键 → 每刷新一轮就多几百个
        **永远不会释放**的 blob（blob URL 只在 revoke 或页面卸载时才释放）。
        回收时**跳过仍挂在 DOM 上的那些**，否则会把正在显示的照片撤成破图。 */
  var BLOB_CACHE_MAX = 160;
  function trimBlobCache(cache){
    var keys=Object.keys(cache);
    if(keys.length<=BLOB_CACHE_MAX) return 0;
    var alive={};
    for(var i=0;i<document.images.length;i++){ alive[document.images[i].src]=1; }
    var n=0;
    for(var j=0;j<keys.length && Object.keys(cache).length>BLOB_CACHE_MAX;j++){
      var k=keys[j];
      if(alive[cache[k]]) continue;
      try{ URL.revokeObjectURL(cache[k]); }catch(e){}
      delete cache[k]; n++;
    }
    return n;
  }
  var blobCache = {};
  function loadBlobUrl(u){
    if(blobCache[u]) return Promise.resolve(blobCache[u]);
    return MisakaPhotoProtect.load(u, null, false).then(function(r){
      blobCache[u] = r.url; trimBlobCache(blobCache); return r.url;
    });
  }
  /* 私密写真（真加密）的还原缓存：用解密密钥，其余同 loadBlobUrl */
  var privBlobCache = {};
  function loadPrivUrl(u){
    if(privBlobCache[u]) return Promise.resolve(privBlobCache[u]);
    return MisakaPhotoProtect.load(u, key, true).then(function(r){
      privBlobCache[u] = r.url; return r.url;
    });
  }
  /* 判断一个 URL 是「明文直链」还是「混淆 .bin」：
     .bin 结尾 = 云端混淆图（要 fetch 切头）；否则 = 明文直链（静态降级，直接 img.src）。 */
  function isRawUrl(u){
    return !/\.bin($|\?)/.test(u);
  }

  /* ---- 私密写真的签名链接（解锁后按需换，10 分钟过期） ----
     后端 peopleAttachPhotos 的规则：私密写真 **只给 {path, priv:true}，不给 url**
     （公开写真才在 /people/list 里顺带签好一天有效期的裸 URL）。
     私密图必须解锁后另调 POST /people/sign 换临时链接，否则 loadPrivUrl(u.url)
     拿到的就是 undefined → fetch(undefined) → 破图。这是「私密图上传后看不见」的真因。
     ⚠️ 三个细节：
       1) /people/sign 单次最多 50 个路径（后端 PEOPLE_SIGN_BATCH），超了必须分批
       2) 返回体是 [{path, url}] **数组**，不是以 path 为键的对象
       3) 链接只有 10 分钟（PEOPLE_PRIV_TTL=600s）→ 按 8 成时间做「过期重签」阈值，
          不然用户开着页面十几分钟再点详情，私密图会 403。 */
  var PRIV_TTL_MS = 10 * 60 * 1000;
  var PRIV_SIGN_BATCH = 50;
  var privSignAt = 0;                 // 上次签名成功的时间戳
  function privPhotoList(){
    var out=[];
    PD.forEach(function(p){
      var isPrivPerson=!!(p && p._priv);
      ((p && p.photos) || []).forEach(function(ph){
        if(!ph || !ph.path) return;
        // ① 私密写真（不管在谁身上，后端都要求单独签）
        // ② **私密人物的全部写真** —— 后端批量签名只扫 doc.items，而私密人物在密文块里、
        //    后端根本看不见它有哪些写真 → 连它的公开写真也不会签 → 管理员解锁后满屏破图。
        if(ph.priv || isPrivPerson) out.push(ph);
      });
    });
    return out;
  }
  /** 给所有私密写真补/续签名 url。force=true 跳过缓存强制重签。返回成功补上的张数。 */
  async function signPrivatePhotos(force){
    if(!key) return 0;                       // 没解锁就没有密钥，签了也解不开
    var list=privPhotoList();
    if(!list.length) return 0;
    if(!force && privSignAt && (Date.now()-privSignAt) < PRIV_TTL_MS*0.8
       && list.every(function(ph){ return ph.url; })) return 0;   // 还新鲜，不用重签
    var paths=list.map(function(ph){ return ph.path; });
    var map={};
    for(var i=0;i<paths.length;i+=PRIV_SIGN_BATCH){
      try{
        var r=await MisakaAuth.request('/people/sign', {
          method:'POST', body:{ paths: paths.slice(i, i+PRIV_SIGN_BATCH) }
        });
        var arr=(r && r.ok && Array.isArray(r.urls)) ? r.urls : [];
        arr.forEach(function(o){ if(o && o.path && o.url) map[o.path]=o.url; });
      }catch(e){ /* 单批失败不致命，继续下一批 */ }
    }
    var got=0;
    list.forEach(function(ph){ if(map[ph.path]){ ph.url=map[ph.path]; got++; } });
    privSignAt=Date.now();
    return got;
  }

  /* setSrc 吃的是 URL 字符串（photo 对象的 url，或静态降级的明文直链）：
       · isRawUrl(u)=true  → 明文直链，直接 img.src
       · 否则（.bin 混淆）  → fetch 签名 URL → 切头 → blob URL → img.src */
  function setSrc(im, u){
    if(!im || !u) return;
    if(typeof u !== 'string') u = u.url || '';
    if(!u) return;
    var key = u;
    if(im.dataset.q === key) return;      // 已在队列/已加载，不重复排
    im.dataset.q = key;
    var raw = isRawUrl(u);                // 明文直链 vs 混淆签名 URL
    var tries = 0;
    function attempt(){
      schedule(function(){
        var settled = false;
        function fin(ok){
          if(settled) return; settled = true;
          im.onload = im.onerror = null;
          done();
          if(!ok && tries < 3){
            tries++;
            setTimeout(attempt, 500 * Math.pow(2, tries - 1));  // 500 / 1000 / 2000
          }
        }
        if(raw){
          im.onload = function(){ fin(true); };
          im.onerror = function(){ fin(false); };
          // 重试时加无害查询串（不改路径，不影响资源识别）
          im.src = u + (tries ? (u.indexOf('?')<0?'?':'&') + '_t=' + tries : '');
        } else {
          loadBlobUrl(u).then(function(blobUrl){
            if(settled) return;
            im.onload = function(){ fin(true); };
            im.onerror = function(){ fin(false); };
            im.src = blobUrl;
          }).catch(function(){ fin(false); });
        }
        setTimeout(function(){ fin(im.naturalWidth > 0); }, 10000);  // 兜底释放队列位
      });
    }
    attempt();
  }

  /* 真·惰性 + 受控速：元素接近视口时才把请求排进队列。
     替代原生 loading=lazy（原生 lazy 会绕过队列，把密度打爆触发限流）。 */
  var picIO = (typeof IntersectionObserver !== 'undefined')
    ? new IntersectionObserver(function(ents){
        ents.forEach(function(en){
          if(!en.isIntersecting) return;
          var im=en.target; picIO.unobserve(im);
          if(im.dataset.img) setSrc(im, im.dataset.img);
        });
      }, { rootMargin: '400px 0px' })     // 提前 400px 预取
    : null;
  var picPending = [];                    // 待观察队列（用于兜底扫描）
  function queuePic(im, url){
    // dataset 只能存字符串：photo 对象要取 .url，否则会被 stringify 成 "[object Object]"
    im.dataset.img = (typeof url === 'string') ? url : (url && url.url) || '';
    if(picIO){ picIO.observe(im); picPending.push(im); }
    else setSrc(im, url);
  }
  /* 兜底扫描：IO 在部分环境（headless / 打印 / 特殊滚动容器）可能不回调，
     每 600ms 扫一次待观察列表，凡进入 500px 范围内的直接补加载。 */
  if(picIO){
    setInterval(function(){
      if(!picPending.length) return;
      var vh = window.innerHeight || 800;
      for(var i = picPending.length - 1; i >= 0; i--){
        var im = picPending[i];
        if(!im.isConnected){ picPending.splice(i,1); continue; }
        var r = im.getBoundingClientRect();
        if(r.bottom > -500 && r.top < vh + 500){
          picPending.splice(i,1);
          try{ picIO.unobserve(im); }catch(e){}
          if(!im.getAttribute('src') && im.dataset.img) setSrc(im, im.dataset.img);
        }
      }
    }, 600);
  }

  /* ---- 无图兜底（25 人无图）：低调浅底 + 淡字，不与真图抢视觉焦点 ---- */
  function fbChar(p){ return (p.name||'?').slice(0,1); }
  function fbBg(p){ return 'var(--fb-bg)'; }   // 低调底，深浅色由 CSS 变量控制

  function avEl(p,sz,now){
    if(hasPub(p)){
      var im=document.createElement('img');
      im.alt=p.name;
      if(now) setSrc(im, picUrl(coverOf(p)||bestPic(p), true));   // 首屏滚动窗：用缩略图，立即入队（不等 IO）
      else queuePic(im, picUrl(coverOf(p)||bestPic(p), true));
      return im;
    }
    var d=document.createElement('div'); d.className='fb';
    d.style.background=fbBg(p); d.textContent=fbChar(p); return d;
  }

  var TIERN={S:'S 级',A:'A 级',B:'B 级',watch:'观察中'};
  /* 🔴 显示层的**兜底**。2026-10-02 实测：只要数据里混进一条缺 `tier` 的记录，
     `TIERN[undefined].replace(...)` 就抛异常、把渲染循环整个中断 ——
     如果那条记录还带图、能进首屏轮播池，**整个页面会全白（0 张卡、0 张轮播）**。
     实测的 4 种形态：无照片→卡片 73（只崩最后一次）；带大图→**卡片 0**；排第一位+带大图→**卡片 0**。
     为什么选「兜底显示」而不是「过滤掉脏记录」：
       过滤会让真实人物**静默消失**，那比白屏更难排查（用户只会觉得"我的数据丢了"）。
       兜底后脏记录照常显示，用户看得见、能去编辑面板修或删。 */
  var _badFieldWarned={};
  function tierName(t){
    if(TIERN[t]) return TIERN[t];
    if(!_badFieldWarned.tier){ _badFieldWarned.tier=1;
      console.warn('[people] 有条目缺少 tier（或值不在枚举内），已用占位显示 —— 建议去编辑面板补上'); }
    return t ? String(t) : '未分级';
  }
  function tierShort(t){ return tierName(t).replace(' 级',''); }
  function regionOf(p){ return (p && p.region) ? String(p.region) : '—'; }
  /* 边界净化：**只丢掉「连 id 都没有」的条目**。
     没有 id 的条目在列表里既打不开详情、也编辑不了，留着只会引发 personById(undefined) 之类的问题。
     ⚠️ **只过滤这一种**，别的缺失字段（tier/region/name）一律靠上面的兜底显示 ——
        把「字段不全」的人直接藏掉，用户会以为数据丢了，那比白屏更难排查。 */
  function validItems(list){
    return (Array.isArray(list) ? list : []).filter(function(p){
      if(p && typeof p==='object' && p.id) return true;
      console.warn('[people] 丢掉一条没有 id 的条目（无法打开也无法编辑）', p);
      return false;
    });
  }
  var TAG=['笑起来的样子很像夏天','第一次在电影里注意到她','唱歌时的声音很有辨识度',
    '老片子里的常客','从配角一路看过来','演技很有层次','写真集拍得很好看','童年记忆里的面孔'];
  /* 二次元面的占位简介池（原来那池是写给真人的：「老片子里的常客」放角色身上很怪） */
  var TAG_ACG=['补番时最舍不得快进的那几集','第一眼就记住了','是那种会反复喜欢上的类型',
    '名场面看几遍都不腻','一提起这部作品就会先想到这个角色','手机里还留着这张图',
    '多年之后依然记得的那个瞬间','看完了还在想后续'];
  /* ⚠️ tagline 是**前端按 id 哈希编出来的占位文案**，云端 74 条一条都没有。
     打 _taglineAuto 标记，编辑面板回填时才能区分「真值」与「编的」——
     否则用户一进面板就带着假文案、一保存就把它写进库里永固化了。
     _taglineAuto 已进 DERIVED_FIELDS，不会被提交。 */
  /* 🔴 这个"补编简介"必须在**每一次 PD 被替换之后**都跑，不能只跑初始化那一次。
     原因：`mergePrivate` 会拿服务端对象**整批替换** PD，而云端 74 条里一条 tagline 都没有
     （实测 0/73）→ 解锁、保存、上传、拖拽排序、隐藏人物……任何一次刷新之后，
     所有人的简介都会**静默变空白**（textContent=undefined 不报错，只是空）。
     更隐蔽的连带：搜索串是 `名字 + 标签 + tagline`，拼出来是字面量 "undefined"
     → 在搜索框里输入 undefined 会**命中所有人**。 */
  function ensureTaglines(list){
    (list||PD).forEach(function(p){
      if(!p.tagline){ var pool=isAcg(p)?TAG_ACG:TAG; p.tagline=pool[seed(p.id)%pool.length]; p._taglineAuto=true; }
    });
  }
  ensureTaglines(PD);

  /* ---- 关注度排序：S > A > B > watch，同级按 id 哈希 ---- */
  var RANKV={S:0,A:1,B:2,watch:3};
  /* ⚠️ `RANKV[p.tier]` 在 tier 缺失时是 undefined → `undefined*10000 = NaN` →
     sort 比较器返回 NaN（V8 当 0 处理）→ **轮播池顺序不稳定**（同一个人每次刷新可能排在不同位置）。
     不崩，但结果是随机的。这里兜到 9（和 TIER_RANK 的兜底值保持一致）。 */
  function fame(p){ var r=RANKV[p.tier]; return (r===undefined?9:r)*10000+(seed(p.id)%9999); }

  /* ============ 排位系统（层内按热度） ============
     层级是**硬边界**（S 永远在 A 前面，热度再高也不越层）；层内按热度降序。
     热度 = max(0, W_VIEW*lg2(1+访问) + W_LIKE*lg2(1+点赞) - HOT_SOFT)

     · 用 lg2 而非线性：边际递减 —— 越往后越难提升，**这本身就是最好的防刷**
       （刷 1000 次也只有 10 分，正常积累 30 次就有 5 分）
     · HOT_SOFT 是「软门槛」：前 3 分热度被吸收，即「点一两次看不出变化」。
       写成 `max(0, x - SOFT)` 在门槛处是**连续**的（两边都取到 0），不会跳变。
       换算：8 次访问 或 1 次点赞 才开始真正影响排位。
     · 权重 4:1 —— 0 附近「1 次点赞 ≈ 15 次访问」
     · 零热度时全部退化成 PD 顺序 tie-break → 新系统上线瞬间列表和上线前一模一样，
       也顺手保住了「隐藏人物插回原位」那套 mergeByOrder（它就是靠 PD 顺序工作的）。
     · 计数值是后端 /people/list 下发的 views / likes（顶层扁平映射，只含访客可见的人）。
     ⚠️ 参数调完记得同步更新 source/people/README.md 里的换算表。 */
  var TIER_RANK={S:0,A:1,B:2,watch:3};
  var HOT_SOFT=3, W_VIEW=1.0, W_LIKE=4.0;
  function lg2(x){ return Math.log(x)/Math.LN2; }
  function viewOf(p){ return Number((CLOUD.views||{})[p.id])||0; }
  function likeOf(p){ return Number((CLOUD.likes||{})[p.id])||0; }
  function hotOf(p){
    return Math.max(0, W_VIEW*lg2(1+viewOf(p)) + W_LIKE*lg2(1+likeOf(p)) - HOT_SOFT);
  }
  /** 层内热度排序。返回新数组（不改调用者的 list）。
      第三键用「当前 PD 下标」保证**稳定**：同分时每次刷新顺序一致，不会抖。 */
  function rankSort(list){
    var idx={};
    for(var i=0;i<PD.length;i++) idx[PD[i].id]=i;
    return list.slice().sort(function(a,b){
      var ta=TIER_RANK[a.tier]===undefined?9:TIER_RANK[a.tier];
      var tb=TIER_RANK[b.tier]===undefined?9:TIER_RANK[b.tier];
      if(ta!==tb) return ta-tb;
      var ha=hotOf(a), hb=hotOf(b);
      if(hb!==ha) return hb-ha;
      var ia=idx[a.id]===undefined?1e9:idx[a.id];
      var ib=idx[b.id]===undefined?1e9:idx[b.id];
      return ia-ib;
    });
  }

  /* ---- 热度上报（访客可调，无需 token）----
     后端按 IP+kind+id+photo 做 60 秒窗口去重，前端不用管重复。
     成功且非去重时更新内存里的 CLOUD.views / CLOUD.likes —— 乐观更新，
     这样当前页面立刻能反映变化，不必重拉列表。
     返回 'ok' | 'dup'（窗口内已计过）| 'err'。计数失败绝不影响任何交互（fire-and-forget）。 */
  function hitCount(id, kind, photo){
    try{
      return fetch(API+'/people/hit',{
        method:'POST',
        headers:{'content-type':'application/json'},
        body: JSON.stringify({ id:id, kind:kind, photo:photo||'' })
      }).then(function(r){ return r.json(); }).then(function(j){
        if(!(j && j.ok) || j.ignored) return 'err';
        if(j.deduped) return 'dup';
        var m = (kind==='view') ? 'views' : 'likes';
        if(!CLOUD[m]) CLOUD[m]={};
        CLOUD[m][id]=(Number(CLOUD[m][id])||0)+1;
        bumpCachedCount(m, id);   // 同步进本地清单缓存，免得 5 分钟内重进页面看不到自己这次
        return 'ok';
      }).catch(function(){ return 'err'; });
    }catch(e){ return Promise.resolve('err'); }
  }
  var vNeedRerank=false;   // 期间热度变过 → 回列表时重排一次
  /* 轮播池：主图区在桌面要铺 ~1100px 宽，源图小于这个数就会被 CSS 放大发虚。
     实测 216 张里 ≥1100px 的只有 32 张，够撑 8 张轮播；不够时逐级降到 900/720。 */
  var BIGW = 1100;
  function heroW(p){ return bestW(p); }   // 该人物最宽那张的源图宽度
  /* ⚠️ 首屏是「公开展示窗口」，私密人物必须排除 —— 不能让访客从轮播里看出「还有这么个人」
     2026-12-31：轮播池 / 随机窗改成「按当前一面重建」（buildHero / buildRoll），切三次元↔二次元时整块重来 */
  function poolAt(minW, src){
    return src.filter(function(p){ return !p._priv; }).filter(hasPub)
             .filter(function(p){ return heroW(p) >= minW; })
             .sort(function(a,b){ return fame(a)-fame(b); });
  }
  var pool=[], N=0, CUR=0, hTimer=null, slides=[], thumbs=[];
  var hmain=document.getElementById('hmain');
  var hdots=document.getElementById('hdots');
  var hrail=document.getElementById('hrail');
  var RAILN=3;   // 缩略轨可见张数（当前±1）。必须在 syncRail 首次调用前赋值

  /* 按需唤醒：把某个 idx 的主图真正请求回来（已请求过则跳过） */
  function wake(k){
    if(!N) return;
    var s=slides[k];
    if(s){ var si=s.querySelector('img'); if(si && si.dataset.img && !si.getAttribute('src')) setSrc(si, si.dataset.img); }
    // 顺带预热下一张，保证切换时已就绪（每次只多预热 1 张，控制并发）
    var nx=(k+1)%N, s2=slides[nx];
    if(s2){ var i2=s2.querySelector('img'); if(i2 && i2.dataset.img && !i2.getAttribute('src')) setSrc(i2, i2.dataset.img); }
  }
  function goTo(i,manual){
    if(N<2) return;
    CUR=((i%N)+N)%N;
    slides.forEach(function(s,k){ s.className='sl'+(k===CUR?' on':''); });
    [].forEach.call(hdots.children,function(d,k){ d.className=(k===CUR?'on':''); });
    if(manual) wake(CUR);
    syncRail(CUR);
    if(manual) restartHero();
  }
  /* 缩略轨 = 当前±1 的滑动窗口（RAILN 张），避免整组挤成细长条看不清 */
  function syncRail(k){
    /* ⚠️ 必须先挡住空数据。N=0（云端不可达、PD 为空、或切到「还没有人的那一面」）时
       下面那句 `((k+d)%N+N)%N` 会算出 NaN → `pool[NaN]` 是 undefined → `r.className` 直接
       TypeError —— 整个脚本当场挂掉（实测踩到）。 */
    if(!N || !pool.length){ hrail.innerHTML=''; return; }
    var half=Math.floor(RAILN/2);
    var order=[];
    for(var d=-half; d<=RAILN-1-half; d++) order.push(((k+d)%N+N)%N);
    hrail.innerHTML='';
    order.forEach(function(idx){
      var p=pool[idx];
      var r=thumbs[idx];
      r.className='rt'+(idx===k?' on':'');
      r.innerHTML='';
      if(hasPub(p)){
        var im=document.createElement('img');
        im.alt=p.name; im.dataset.img=(bestPic(p)||{}).thumbUrl || (bestPic(p)||{}).url || '';   // 缩略轨用缩略图
        setSrc(im, im.dataset.img);
        r.appendChild(im);
      } else {
        r.style.background=fbBg(p);
        var fb=document.createElement('div'); fb.className='rfb';
        fb.textContent=fbChar(p); r.appendChild(fb);
      }
      var nm=document.createElement('div'); nm.className='rnm';
      nm.textContent=p.name; r.appendChild(nm);
      r.onclick=function(e){ e.stopPropagation(); goTo(idx,true); };
      hrail.appendChild(r);
    });
    syncH();
  }
  function tick(){ wake(CUR); goTo(CUR+1); }
  function restartHero(){ clearInterval(hTimer); hTimer=null;
    if(N>=2) hTimer=setInterval(tick,5000); }
  /* 让缩略轨高度严格等于主图高度（CSS 的 height:100% 在 grid 里不稳） */
  function syncH(){
    if(window.innerWidth < 760){ hrail.style.height=''; return; }
    hrail.style.height = hmain.offsetHeight + 'px';
  }
  /* 重建首屏轮播（初始化 / 切面时调用）：清掉上一面的 slides 与计时器
     ⚠️ #hdots 是 #hmain 的子节点，hmain.innerHTML='' 会把它一起摘掉 —— 必须重新挂回 */
  function buildHero(){
    clearInterval(hTimer); hTimer=null; CUR=0; slides=[]; thumbs=[];
    hmain.innerHTML=''; hmain.appendChild(hdots); hdots.innerHTML=''; hrail.innerHTML='';
    var src=sideItems();
    pool=poolAt(BIGW, src);
    [900, 720, 520, 0].some(function(w){
      if(pool.length >= 6) return true;
      pool = poolAt(w, src);
      return pool.length >= 6;
    });
    if(pool.length<6) pool=src.slice().sort(function(a,b){ return fame(a)-fame(b); });
    N=Math.min(8,pool.length);
    document.getElementById('hTotal').textContent=N;
    document.getElementById('hPool').textContent=pool.length;
    if(!N){
      var em=document.createElement('div'); em.className='hempty';
      em.textContent = L('还没有人物数据','二次元面还没有角色');
      hmain.appendChild(em);
      return;
    }
    for(var i=0;i<N;i++){
      (function(idx){
        var p=pool[idx];
        // 主图（只有第 0 张立即取图，其余留空，切入时才加载 —— 规避万象并发限流）
        var sl=document.createElement('div'); sl.className='sl'+(idx===0?' on':'');
        if(hasPub(p)){
          var im=document.createElement('img');
          im.alt=p.name; im.dataset.img = (bestPic(p)||{}).url || '';
          if(idx===0){ im.loading='eager'; setSrc(im, im.dataset.img); }
          sl.appendChild(im);
        } else {
          var bg=document.createElement('div');
          bg.style.cssText='width:100%;height:100%;background:'+fbBg(p);
          sl.appendChild(bg);
        }
        var gv=document.createElement('div'); gv.className='gv'; sl.appendChild(gv);
        // 文字直接压在图上（无白框）
        var cpt=document.createElement('div'); cpt.className='cpt';
        var kk=document.createElement('span'); kk.className='k';
        kk.textContent = isAcg(p)
          ? ((p.stype||'ACG')+' · '+(p.series||''))
          : (tierShort(p.tier)+' · '+regionOf(p));
        var h3=document.createElement('h3'); h3.textContent=p.name;
        var en=document.createElement('div'); en.className='en';
        en.textContent = isAcg(p)
          ? [p.cv ? 'CV '+p.cv : '', p.keyword || ''].filter(Boolean).join(' · ')
          : ((p.birth||'').slice(0,4)+' · '+(p.tags||[]).slice(0,3).join(' / '));
        var tg=document.createElement('div'); tg.className='tg';
        var heroTg = isAcg(p)
          ? [p.series].concat(p.tags||[]).filter(Boolean).slice(0,3)
          : (p.tags||[]).slice(0,3);
        heroTg.forEach(function(t){
          var s=document.createElement('span'); s.textContent=t; tg.appendChild(s);
        });
        var go=document.createElement('div'); go.className='go';
        go.textContent=L('查看写真与记录 →','查看立绘与记录 →');
        cpt.appendChild(kk); cpt.appendChild(h3); cpt.appendChild(en);
        cpt.appendChild(tg); cpt.appendChild(go);
        sl.appendChild(cpt);
        sl.addEventListener('click',function(){ openDetail(p, true, true); });
        hmain.appendChild(sl);
        slides.push(sl);

        // 右侧缩略轨（滑动窗口，只在 syncRail 里渲染）
        var rt=document.createElement('div'); rt.className='rt';
        thumbs.push(rt);
        rt.addEventListener('click',function(e){ e.stopPropagation(); goTo(idx,true); });

        // 圆点
        var dot=document.createElement('i'); if(idx===0) dot.className='on';
        dot.addEventListener('click',function(e){ e.stopPropagation(); goTo(idx,true); });
        hdots.appendChild(dot);
      })(i);
    }
    // 左右箭头（在 hmain 里，每次重建都要重挂）
    var bp=document.createElement('button'); bp.className='hnav pv'; bp.setAttribute('aria-label','上一位');
    bp.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M15 5 L8 12 L15 19"/></svg>';
    bp.addEventListener('click',function(e){ e.stopPropagation(); goTo(CUR-1,true); });
    var bn=document.createElement('button'); bn.className='hnav nx'; bn.setAttribute('aria-label','下一位');
    bn.innerHTML='<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M9 5 L16 12 L9 19"/></svg>';
    bn.addEventListener('click',function(e){ e.stopPropagation(); goTo(CUR+1,true); });
    hmain.appendChild(bp); hmain.appendChild(bn);
    syncRail(CUR);
    syncH();
    restartHero();
  }
  window.addEventListener('resize', function(){ syncH(); setTimeout(syncRail.bind(null,CUR), 60); });
  hmain.addEventListener('mouseenter',function(){ clearInterval(hTimer); });
  hmain.addEventListener('mouseleave',restartHero);
  document.addEventListener('visibilitychange',function(){
    if(document.hidden){ clearInterval(hTimer); clearInterval(rTimer); }
    else { restartHero(); restartRoll(); }
  });

  /* ============ 首屏 ②：随机人物滚动窗（双层交替，无空窗） ============ */
  var rA=document.getElementById('rtrackA'), rB=document.getElementById('rtrackB');
  var PER=8;
  var GROUPS=[];
  var GR=0,rTimer=null,rolling=false;
  var cur=rA, nxt=rB;            // cur=当前可见层，nxt=待入场层

  /* 只负责往某个 track 里填一组人 */
  function fill(track,gi){
    track.innerHTML='';
    (GROUPS[gi]||[]).forEach(function(p){
      var c=document.createElement('div'); c.className='rcell';
      c.title=p.name+' · '+(phOf(p).length||0)+L(' 张写真',' 张立绘');
      var wrap=document.createElement('div'); wrap.className='avwrap';
      var av=document.createElement('div'); av.className='av';
      av.appendChild(avEl(p,140,true));
      wrap.appendChild(av);
      var n=phOf(p).length;
      if(n){ var rv=document.createElement('span'); rv.className='rv'; rv.textContent=n+'张'; wrap.appendChild(rv); }
      var rn=document.createElement('div'); rn.className='rn'; rn.textContent=p.name;
      c.appendChild(wrap); c.appendChild(rn);
      c.addEventListener('click',function(){ openDetail(p, true, true); });
      track.appendChild(c);
    });
  }
  function drawRoll(){
    fill(cur,GR);
    nxt.innerHTML='';            // 保证 A 层撑高（B 层绝对定位）
    document.getElementById('rPage').textContent = GROUPS.length ? GR+1 : 0;
  }
  function rollNext(){
    if(GROUPS.length<2||rolling) return;
    rolling=true;
    var ngi=(GR+1)%GROUPS.length;
    fill(nxt,ngi);                                   // ① 待入层备好内容（此刻 off，不可见）
    nxt.style.transition='none';                     // ② 瞬移到右侧起点，不走过渡
    nxt.className='rtrack in';
    void nxt.offsetWidth;                            // ③ 强制回流，锁定起始态
    nxt.style.transition='';
    cur.className='rtrack out';                      // ④ 当前层左滑淡出
    nxt.className='rtrack';                          // ⑤ 待入层滑入，变可见、恢复点击
    setTimeout(function(){
      cur.className='rtrack off';                    // ⑥ 旧层彻底休眠
      var t=cur; cur=nxt; nxt=t;                     // ⑦ 交换角色
      GR=ngi;
      fill(nxt,GR);                                  // 隐藏层内容跟上，下次入场即正确
      document.getElementById('rPage').textContent=GR+1;
      rolling=false;
    },740);
  }
  function restartRoll(){ clearInterval(rTimer); rTimer=null;
    if(GROUPS.length>1) rTimer=setInterval(rollNext,6000); }
  /* 重建随机滚动窗（初始化 / 切面时调用） */
  function buildRoll(){
    clearInterval(rTimer); rTimer=null; rolling=false; GR=0;
    rA.innerHTML=''; rB.innerHTML='';
    rA.className='rtrack'; rB.className='rtrack off';
    cur=rA; nxt=rB;
    var rpool=sideItems().filter(function(p){ return !p._priv; });   // 同轮播：随机窗也不放私密人物
    (function shuffle(a,sd){
      for(var i=a.length-1;i>0;i--){ var j=sd%(i+1); var t=a[i]; a[i]=a[j]; a[j]=t; sd=(sd*1103515245+12345)>>>0; }
    })(rpool,seed('roll-'+new Date().getDate()));
    GROUPS=[];
    for(var g=0; g*PER<rpool.length; g++) GROUPS.push(rpool.slice(g*PER,(g+1)*PER));
    document.getElementById('rTotal').textContent=GROUPS.length;
    drawRoll();
    restartRoll();
  }
  buildHero();
  buildRoll();

  /* ============ 筛选 ============ */
  var TIERS=[['all','全部'],['S','S 级'],['A','A 级'],['B','B 级'],['watch','观察中']];
  var REGIONS=[['all','不限地区'],['日本','日本'],['中国','中国'],['美国','美国']];
  /* 二次元面：「地区」换成「类型」，值在条目的 stype 里（动画/游戏/轻小说/漫画） */
  var STYPES=[['all','不限类型'],['动画','动画'],['游戏','游戏'],['轻小说','轻小说'],['漫画','漫画']];
  var st={tier:'all',region:'all',q:''};   // st.region 在二次元面装的是 stype，切面时重置
  function mkChips(el,list,key){
    el.innerHTML='';
    list.forEach(function(x){
      var s=document.createElement('button');
      s.className='chip'+(st[key]===x[0]?' on':''); s.textContent=x[1];
      s.onclick=function(){ st[key]=x[0]; render(); };
      el.appendChild(s);
    });
  }
  document.getElementById('q').addEventListener('input',function(e){
    st.q=e.target.value.trim().toLowerCase(); render();
  });

  /* ============ 列表网格（文字悬浮在照片上） ============ */
  var grid=document.getElementById('grid');
  function render(){
    // 数据源 = 当前这一面（三次元 / 二次元），两边共用同一套卡片 / 排位 / 热度
    var src = sideItems();
    mkChips(document.getElementById('tiers'),TIERS,'tier');
    mkChips(document.getElementById('regions'), SIDE==='acg' ? STYPES : REGIONS, 'region');
    var list=rankSort(src.filter(function(p){
      if(st.tier!=='all'&&p.tier!==st.tier) return false;
      if(st.region!=='all'){
        if(SIDE==='acg'){ if(p.stype!==st.region) return false; }
        else if(p.region!==st.region) return false;
      }
      // ⚠️ tagline 要给空值兜底：万一它没被补上，`+undefined` 会拼出字面量 "undefined"，
      //    于是搜 "undefined" 命中所有人（踩过）。二次元面顺带把别名/作品/声优也纳入搜索
      if(st.q&&(p.name+(p.alias||'')+(p.series||'')+(p.cv||'')+(p.tags||[]).join('')+(p.tagline||'')).toLowerCase().indexOf(st.q)<0) return false;
      return true;
    }));
    // 私密人物目前只有三次元面会用到（私密计数也是三次元面的口径），二次元面不显示
    var privCnt = SIDE==='real' ? (CLOUD.privCount||0) : 0;
    document.getElementById('cnt').textContent =
      '共 ' + list.length + ' 位' + (privCnt ? ' · 另有 ' + privCnt + ' 位私密' : '');
    // 品牌行的统计数字（原来在 HTML 里写死 74/481，上线不能写死 —— 这里按当前可见数据算）
    var bc=document.getElementById('brandCount'), bs=document.getElementById('brandShots');
    if(bc) bc.textContent = list.length;
    // 与卡片角标口径一致：只数**公开**写真（这是给访客看的统计，私密张数不该算进去）
    if(bs) bs.textContent = list.reduce(function(a,p){ return a + pubOf(p).length; }, 0);
    // 未解锁 + 确实存在私密人物 → 显示解锁引导；解锁后自动隐藏（私密人物已并入列表）
    var pill=document.getElementById('unlockPill');
    if(pill) pill.hidden = !(privCnt > 0 && !key);
    grid.innerHTML='';
    list.forEach(function(p){
      var a=document.createElement('div'); a.className='card'+(hasPub(p)?'':' nopic');
      a.dataset.pid=p.id;          // 调试/测试用：卡片上挂人物 id（DOM 里一眼能看出这是谁）
      a.onclick=function(){ openDetail(p, true, true); };

      var ph=document.createElement('div'); ph.className='ph';
      if(hasPub(p)){
        var im=document.createElement('img');
        im.alt=p.name;                       // 不用 loading=lazy：由队列统一控速
        ph.appendChild(im);
        queuePic(im, picUrl(coverOf(p)||bestPic(p), true));   // 列表卡片封面 = 公开写真第 2 张（见 coverOf）；进入视口附近才真正请求
      } else {
        var fb=document.createElement('div'); fb.className='fbwrap';
        fb.style.background=fbBg(p); fb.textContent=fbChar(p);
        var nt=document.createElement('div'); nt.className='fbnote'; nt.textContent=L('暂无写真','暂无立绘');
        fb.appendChild(nt); ph.appendChild(fb);
      }
      // 角标
      var tier=document.createElement('span');
      tier.className='tier'+(p.tier==='S'?' s':'');
      tier.textContent=tierShort(p.tier);
      ph.appendChild(tier);
      // ⚠️ 用 pubOf 而不是 phOf —— 卡片是**访客视角**，把私密写真算进来会出现
      //    「左边写暂无写真、右边写 N 张」的自相矛盾（而且等于把私密张数亮在公开角标上）
      var n=pubOf(p).length, nv=viewOf(p), nl=likeOf(p);
      // 右上角竖排角标：写真数 / 访问 / 点赞。热度为 0 的项不渲染，免得上线初期 74 张卡全是 0 很吵。
      if(n || nv || nl){
        var rs=document.createElement('div'); rs.className='rstack';
        if(n){ var cnt=document.createElement('span'); cnt.className='cnt'; cnt.textContent=n+' 张'; rs.appendChild(cnt); }
        if(nv){ var vb=document.createElement('span'); vb.className='heat';
          vb.textContent='👁 '+nv; vb.title='详情页被打开 '+nv+' 次'; rs.appendChild(vb); }
        if(nl){ var lb=document.createElement('span'); lb.className='heat like';
          lb.textContent='♥ '+nl; lb.title='写真被点赞 '+nl+' 次'; rs.appendChild(lb); }
        ph.appendChild(rs);
      }
      // 渐变遮罩 + 悬浮文字
      var gv=document.createElement('div'); gv.className='gv'; ph.appendChild(gv);
      var ov=document.createElement('div'); ov.className='ov';
      var nm=document.createElement('div'); nm.className='nm'; nm.textContent=p.name;
      var tl=document.createElement('div'); tl.className='tagline'; tl.textContent=p.tagline;
      var tg=document.createElement('div'); tg.className='tg';
      // 二次元面：作品名当第一个标签（最要紧的识别信息），其余照旧
      var cardTags = isAcg(p)
        ? [p.series].concat(p.tags||[]).filter(Boolean).slice(0,2)
        : (p.tags||[]).slice(0,2);
      cardTags.forEach(function(t){
        var s=document.createElement('span'); s.textContent=t; tg.appendChild(s);
      });
      ov.appendChild(nm); ov.appendChild(tl); ov.appendChild(tg);
      ph.appendChild(ov);

      a.appendChild(ph);
      grid.appendChild(a);
    });
    var hintEl=document.getElementById('hint');
    // degraded = 云端接口没拿到数据（且已无本地快照可退）
    // → 必须说清楚是「暂时拿不到」，不能说「没有匹配的人物」（那会让访客以为你只关注了 0 个人）
    hintEl.textContent = list.length ? '' : (CLOUD.degraded
      ? '云端数据暂时不可达 —— 请稍后刷新重试'
      : (!src.length ? L('这里还没有人物','二次元面还没有角色') : L('没有匹配的人物','没有匹配的角色')));
  }

  /* ============ 详情 ============ */
  var detail=document.getElementById('detail'), dwrap=document.getElementById('dwrap');
  var page=document.getElementById('page');
  function showPage(v){
    page.style.display=v?'':'none';
    window.scrollTo({top:0,behavior:'instant'});
  }
  /* ==================================================================
     写真灯箱（viewer.js）—— 配方与踩坑修法整段照抄照片墙 source/photos/app.js
     与照片墙的唯一差别：那边一个实例管全站 VIEW，这边「一个人物一个实例」，
     因为详情页打开时才确定图集、关闭时必须连图一起销毁。
     ================================================================== */

  /* 混淆图只有「原图」一档（防审核 → 不能用万象多档），没有升档空间。
     详情页写真网格直接显示「还原后的 blob URL」，viewer 灯箱也显示它。
     所以不再需要 vInitW/vSharpW/vHasSharper 三档逻辑，title 反查改用 vUrls（实际显示 URL 数组）。 */
  function vBySrc(src){
    return vUrls.indexOf(src);
  }

  function makeViewer(grid){
    if(typeof Viewer==='undefined') return null;
    return new Viewer(grid, {
      inline:false, button:true,
      // ⚠️ 画布左右两侧的大箭头（.viewer-navigation > .viewer-prev/.viewer-next）
      //    由这个顶层选项控制，viewer 默认是 !1（false）—— 不开的话元素虽在 DOM 里，
      //    却被 aria-hidden 且尺寸恒为 0×0，完全点不到。
      //    照片墙就因为这个 bug 被投诉过「没法切换照片」。它和 toolbar.prev/next 是两套东西。
      navigation:true,
      navbar:3,                              // 底部：序号 + 前后张 + 缩略图条
      toolbar:{                              // 顶部工具条：只留看细节真用得上的
        zoomIn:1, zoomOut:1, oneToOne:1, reset:1,
        rotateLeft:0, rotateRight:0, flipHorizontal:0, flipVertical:0,
        prev:1, play:0, next:1
      },
      title:function(image){
        // image 是 viewer 造的副本，带不上 data-*；用 src 反查最稳
        var i=vBySrc(image.getAttribute('src'));
        if(i<0) return vName;
        return vName+' · '+String(i+1).padStart(2,'0');
      },
      tooltip:true,
      movable:true,          // 放大后可拖动
      zoomable:true,
      zoomOnTouch:true,      // 双指捏合
      zoomOnWheel:true,
      zoomRatio:0.1,
      minZoomRatio:0.15,
      maxZoomRatio:4,        // 另有 zoom 事件里的「不超原图 1:1」封顶
      rotatable:false, scalable:false,
      slideOnTouch:true,     // 手机左右滑动换图
      toggleOnDblclick:true,
      fullscreen:true, keyboard:true, backdrop:true, loading:true,
      // ⚠️ 必须 loop:true（viewer 自己的默认值）。
      //    viewer 的 preload 分支写的是：
      //      e = i + (i < n ? -1 : 1);
      //      e = (e < 0 || e >= length) ? (loop ? 环绕 : -1) : e;
      //      if (e !== i) { zt(img, images[e], ...) }   ← 这里没做 undefined 保护
      //    loop:false 且 e 越界时 e 被置成 -1，而 -1 !== i 恒成立，
      //    于是去读 images[-1] → undefined → 在 zt 里 .getAttribute 直接抛 TypeError。
      //    照片墙 loop:false 之所以没事，是因为它有几十张图、几乎不会踩到边界；
      //    而详情页人物常只有 1~3 张写真，翻到末张（或图少时）立刻踩中。
      //    loop:true 让 e 环绕回合法下标，从根上绕开这个越界分支。
      //    副作用：末张再点「下一张」会绕回第一张 —— 对单人物小图集来说反而更顺手。
      loop:true,
      transition:true,
      // ⚠️ 不设 url 选项：卡片 img.src 直接是「还原后的 blob URL / 明文 COS」（原图），
      //    viewer 灯箱沿用这个 src 即可，没有「小图/大图」之分（混淆图只有原图一档）。
      //    之前照片墙那套 url:'data-original-url' 是为了「卡片小图 + 灯箱大图」的多档，
      //    这里不存在多档，反而会因 data-original-url 指向签名 .bin 而让灯箱显示混淆字节。
      // ⚠️ viewer 默认白名单里含 srcset/sizes，会把卡片的 srcset 继承进副本，
      //    浏览器就按 sizes 挑小图、把高清档整个盖掉（症状：灯箱恒糊）。
      //    三保险之一：白名单只留这几个，等于宣布「srcset/sizes 不继承」。
      inheritedAttributes:['crossOrigin','decoding','isMap','loading','referrerPolicy','useMap'],
      filter:function(image){
        // 三保险之二：就算 HTML 里手滑写了 srcset，进灯箱前一并摘掉
        image.removeAttribute('srcset');
        image.removeAttribute('sizes');
        return true;
      },
      zIndex:2100
    });
  }

  /* 事件监听。
     ⚠️ viewer 把事件 dispatch 在「它自己创建、挂在 body 下」的容器上，
        而 pgrid 是另一棵子树 → 挂 viewer.element / grid 永远收不到，必须挂 document。
     ⚠️ 全局只绑一次（bindVOnce），不能每次 openDetail 都绑 —— 否则事件会按开关次数翻倍。 */
  var vBound=false;
  function bindVOnce(){
    if(vBound) return;
    vBound=true;

    /* 缩放：只做「封顶到原图 1:1」（再放只是插值拉虚）。
       混淆图只有原图一档、没有升档空间，所以这里比照片墙少一整段「按需升档」逻辑。
       ⚠️ 不要在 zoom 回调里直接 zoomTo —— 会立刻再触发一次 zoom，形成递归。
          做法：只记「该封顶到的目标比率」，等缩放停下来（静默 160ms）再一次性缩回去。
       ⚠️ 也不能写成「一次节流只判一回」：连续滚轮时后续事件全被 if(capTimer) return 吞掉，
          停下来那一瞬已经放到 4.75 倍，永远封不住。所以每次事件都要刷新落点。 */
    var capRatio=0, capTimer=null;
    function capTo(target){

      // 目标比率比当前小才需要缩（放大时 target 会越来越小于 ratio）
      if(!(target>0) || !viewer || target>=viewer.ratio*0.999){ capRatio=0; return; }
      capRatio=target;
      if(capTimer) clearTimeout(capTimer);
      capTimer=setTimeout(function(){
        capTimer=null;
        var want=capRatio; capRatio=0;
        if(!viewer || !want || want>=viewer.ratio*0.999) return;
        try{ viewer.zoomTo(want); }catch(e){}
      },160);
    }

    document.addEventListener('zoom',function(e){
      var img=viewer && viewer.image;
      if(!img) return;
      // 封顶：显示宽的「目标比率」= 当前比率 × 图像像素宽 / 实际显示宽
      //    显示宽 ≤ 像素宽时目标 ≥ 当前，capTo 会自行忽略
      if(!img.naturalWidth) return;
      var shownW=img.getBoundingClientRect().width;
      if(shownW > img.naturalWidth*CAP_TOL){
        capTo((e.detail.ratio||1)*(img.naturalWidth/shownW));
      }
    });

    /* 灯箱工具栏里的「点赞」按钮：viewer 每次 open 都重建工具栏 DOM，
       所以必须挂在 viewed 上反复确保它还在（renderLikeBtn 内部是幂等的）。 */
    document.addEventListener('viewed', renderLikeBtn);
  }

  /* ---- 灯箱里的「点赞」按钮 ----
     viewer.js 没有「自定义 toolbar 项」的接口，只能往它自己的 `<ul>` 里塞一个 `<li>`。
     必须挂在 `viewed` 事件里**每次重建**：viewer 每次 open 都会重建工具栏 DOM，
     只在初始化时插一次的话第二次打开就没了。
     ⚠️ 这个 li 没有 `data-viewer-action`，viewer 的事件委托不会认它；
        再加 stopPropagation 做双保险，免得翻页/关闭被误触发。 */
  var likeBusy=false;
  function likeKeyOf(i){
    var ph=vItems[i]||{};
    return ph.path || ph.url || ('#'+i);   // 兜底用下标：至少保证「不同张」是不同的去重 key
  }
  function renderLikeBtn(){
    if(!viewer || !curPerson) return;
    var ul=document.querySelector('.viewer-toolbar>ul');
    if(!ul) return;                        // 工具栏还没建好 → 等下一次 viewed
    var li=ul.querySelector('.viewer-like');
    if(!li){
      li=document.createElement('li');
      li.className='viewer-like';
      li.setAttribute('role','button');
      li.setAttribute('tabindex','0');
      li.setAttribute('aria-label','点赞这张写真');
      li.addEventListener('click',function(e){ e.preventDefault(); e.stopPropagation(); doLike(); });
      li.addEventListener('keydown',function(e){
        if(e.key==='Enter'||e.key===' '){ e.preventDefault(); e.stopPropagation(); doLike(); }
      });
      ul.appendChild(li);
    }
    li.textContent = likeBusy ? '…' : ('♥ '+likeOf(curPerson));
    li.title='给这张写真点赞（同一张 60 秒内只计一次）';
  }
  function doLike(){
    if(!viewer || !curPerson || likeBusy) return;
    var pid=curPerson.id, k=likeKeyOf(viewer.index);
    likeBusy=true; renderLikeBtn();
    hitCount(pid,'like',k).then(function(r){
      likeBusy=false;
      if(r==='ok'){
        vNeedRerank=true;                  // 排位可能变了 → 回列表时重排（在这儿重排会白建 74 张卡）
        refreshHeat(pid);
        notify('已点赞 ♥ '+likeOf(curPerson));
      }else if(r==='dup'){
        notify('这张赞过了 —— 同一张 60 秒内只计一次');
      }
      renderLikeBtn();
    });
  }

  /* ---- 就地刷新热度数字（不整表重排）----
     访问/点赞都会改计数。重排整张列表要重建 74 张卡、重新触发一轮图片请求，
     代价远大于收益 —— 所以这里只改数字，顺序留给下次 render()（回列表时按需触发）。 */
  function refreshHeat(id){
    var p=personById(id);
    var card=document.querySelector('.card[data-pid="'+id+'"]');
    if(p && card){
      var ph=card.querySelector('.ph');
      var v=viewOf(p), l=likeOf(p);
      if(ph && (v||l)){
        var rs=ph.querySelector('.rstack');
        if(!rs){ rs=document.createElement('div'); rs.className='rstack'; ph.appendChild(rs); }
        var vb=rs.querySelector('.heat:not(.like)'), lb=rs.querySelector('.heat.like');
        if(v){ if(!vb){ vb=document.createElement('span'); vb.className='heat'; rs.appendChild(vb); } vb.textContent='👁 '+v; }
        if(l){ if(!lb){ lb=document.createElement('span'); lb.className='heat like'; rs.appendChild(lb); } lb.textContent='♥ '+l; }
      }
    }
    var hl=document.querySelector('.dhero .heatline');
    if(hl && curPerson && curPerson.id===id){
      hl.textContent='🔥 热度 '+hotOf(curPerson).toFixed(2)+' · 👁 访问 '+viewOf(curPerson)+' · ♥ 点赞 '+likeOf(curPerson);
    }
  }

  function destroyViewer(){
    if(!viewer) return;
    try{ viewer.destroy(); }catch(e){}
    viewer=null; vItems=[]; vUrls=[]; vName='';
  }

  /* ============================================================
     详情页「记录」双区（公开 / 私密）—— 见 _tools/_people-interaction-design.md 需求 B
     公开记录在前、私密记录在后；未解锁时私密块渲染成上锁占位框（整块可点＝触发解锁）。
     ============================================================ */
  var SVG_LOCK='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" '+
    'stroke-linecap="round" stroke-linejoin="round"><rect x="4.5" y="10.5" width="15" height="10" rx="2.4"/>'+
    '<path d="M8 10.5V7.6a4 4 0 0 1 8 0v2.9"/></svg>';
  var SVG_LOCK_BIG='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" '+
    'stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10.2" width="16" height="10.4" rx="2.6"/>'+
    '<path d="M7.8 10.2V7.4a4.2 4.2 0 0 1 8.4 0v2.8"/>'+
    '<circle cx="12" cy="15.4" r="1.25" fill="currentColor" stroke="none"/></svg>';

  /** 构建一个记录块。kind='pub' 公开记录 / 'priv' 私密记录 */
  /* ============================================================
     Markdown 渲染（记录正文 + 编辑面板预览共用）
     ⚠️ marked 从 v5 起移除了 sanitize 选项，**默认原样保留 HTML** ——
        直接把用户输入丢给 marked.parse() 等于敞开 XSS 门。
        这里先把 HTML 元字符转义再交给 marked：Markdown 语法（# / * / - / > / `）
        完全不受影响，但 <script> 之类会变成纯文本显示。代价是不能写内联 HTML（也不需要）。
     另：breaks:true 让单个回车就换行 —— 普通用户写记录时习惯直接回车，不开这个会"看起来没换行"。
     ============================================================ */
  function escapeHtmlText(s){
    // 只挡这两样：
    //   `&` 必须最先转 —— 否则用户可以伪造 `&lt;` 这类实体现绕开后面的转义
    //   `<` 是唯一能开启标签的字符，转掉它就没有真正的 HTML 元素能生成
    // ⚠️ 不转 `>`：Markdown 的引用语法 `> xxx` 依赖它，而孤立的 `>` 在文本里无害
    //    （踩过：转 `>` 会让所有引用块失效，测出来就是「> 引用」不渲染）
    // ⚠️ 不转引号：内容只进文本节点，不进属性，转了没意义
    return String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;');
  }
  function mdToHtml(src){
    var s=String(src||'');
    if(!window.marked) return escapeHtmlText(s);        // 没加载到 marked 就退化成纯文本
    try{
      var r=window.marked.parse(escapeHtmlText(s), { breaks:true, gfm:true });
      return (typeof r==='string') ? r : escapeHtmlText(s);
    }catch(e){ return escapeHtmlText(s); }
  }

  function buildRecBlock(person, kind){
    var isPriv = kind==='priv';
    var box=document.createElement('div');
    box.className='rec-block '+(isPriv?'is-private':'is-public');
    if(isPriv && !key) box.classList.add('is-locked');

    var head=document.createElement('div'); head.className='rec-head';
    var title=document.createElement('span'); title.className='rec-title';
    if(isPriv) title.innerHTML=SVG_LOCK+'私密记录';
    else       title.textContent='公开记录';
    head.appendChild(title);
    if(isPriv){
      var tag=document.createElement('span'); tag.className='rec-tag'; tag.textContent='仅自己可见';
      head.appendChild(tag);
    }
    // 未解锁的私密块没有编辑按钮 —— 整块点击就是「去解锁」
    if(!(isPriv && !key)){
      var eb=document.createElement('button'); eb.type='button';
      eb.className='chip rec-edit'; eb.textContent='✏️ 编辑';
      eb.onclick=function(){ openEditor(person, kind); };
      head.appendChild(eb);
    }
    box.appendChild(head);

    if(isPriv && !key){
      var lock=document.createElement('div'); lock.className='rec-lock';
      lock.innerHTML=SVG_LOCK_BIG+'<div class="rl-title">私密记录</div>'+
        '<div class="rl-sub">解锁后可查看与编辑</div>';
      lock.onclick=openUnlock;
      box.appendChild(lock);
      return box;
    }

    var body=document.createElement('div'); body.className='rec-body';
    var text = isPriv ? (person.privNote||'') : (person.note||'');
    if(isPriv && person.privNoteErr){
      var er=document.createElement('div'); er.className='rec-empty';
      er.textContent='这条私密记录解密失败（密文损坏或密钥不符）';
      body.appendChild(er);
    }else if(!String(text).trim()){
      var em=document.createElement('div'); em.className='rec-empty';
      em.textContent = isPriv ? '还没有私密记录 —— 点「编辑」写点只给自己看的话' : '还没有公开记录';
      body.appendChild(em);
    }else{
      var tx=document.createElement('div'); tx.className='rec-text md';
      tx.innerHTML=mdToHtml(text);          // 已在 mdToHtml 里转义过，安全
      body.appendChild(tx);
    }
    box.appendChild(body);
    return box;
  }

  /* ============================================================
     长文本编辑面板（需求 C）
     模态 + 可拉伸 textarea + 按**字节**计预算（写请求体上限 100 KB，留足余量）
     ============================================================ */
  var ED_SOFT = 32 * 1024;    // 软提醒线
  var ED_HARD = 48 * 1024;    // 硬上限（超了禁止保存）
  var edEl=null, edCtx=null;
  var TIER_OPTS = [['S','S 级'],['A','A 级'],['B','B 级'],['watch','观察中']];
  var REGION_OPTS = ['中国','日本','美国'];
  /* 标签解析：同时兼容英文逗号 / 中文逗号 / 顿号 / 空格，去空去重。
     ⚠️ 中文逗号必须处理 —— 不处理的话用户习惯性打「，」会变成一个超长标签 */
  function parseTags(s){
    var out=[], seen={};
    String(s||'').split(/[,，、\s]+/).forEach(function(t){
      t=t.trim();
      if(!t || seen[t]) return;
      seen[t]=1; out.push(t);
    });
    return out;
  }
  function edBytes(s){ return new TextEncoder().encode(String(s||'')).length; }
  function fmtBytes(n){
    if(n < 1024) return n + ' B';
    if(n < 1048576) return (n/1024).toFixed(1) + ' KB';
    return (n/1048576).toFixed(2) + ' MB';
  }
  function buildEditor(){
    if(edEl) return edEl;
    edEl=document.createElement('div');
    edEl.className='ed-modal'; edEl.hidden=true;
    edEl.innerHTML=
      '<div class="ed-card" role="dialog" aria-modal="true">'+
        '<div class="ed-head"><h3 class="ed-title"></h3><span class="ed-tag"></span>'+
          '<button type="button" class="chip ed-privacy"></button></div>'+
        '<div class="ed-body">'+
          /* ① 基本资料 —— 只有「公开」面板才有。
             ⚠️ 刻意不给 id 输入框：写真路径里嵌着 id（people/pub/p2/001.bin），改 id 会让所有照片失联 */
          '<div class="ed-sec" data-sec="profile">'+
            '<div class="ed-sechd"><span class="ed-num"></span>基本资料</div>'+
            '<div class="ed-grid">'+
              '<label class="ed-f"><span>姓名</span><input class="ed-in" data-f="name"></label>'+
              /* 归类：三次元人物 / 二次元角色。选「二次元角色」后切换下面的字段组（data-kind 控制显隐） */
              '<label class="ed-f"><span>归类</span><select class="ed-in" data-f="kind">'+
                '<option value="real">三次元人物</option><option value="acg">二次元角色</option></select></label>'+
              '<label class="ed-f" data-kind="real"><span>层级</span><select class="ed-in" data-f="tier"></select></label>'+
              '<label class="ed-f" data-kind="acg"><span>评分</span><select class="ed-in" data-f="score">'+
                '<option value="">未评分</option><option value="5">5 分 · 本命</option><option value="4">4 分 · 喜欢</option>'+
                '<option value="3">3 分 · 还行</option><option value="2">2 分 · 无感</option><option value="1">1 分</option></select></label>'+
              '<label class="ed-f" data-kind="real"><span>地区</span><input class="ed-in" data-f="region" list="edRegionList">'+
                '<datalist id="edRegionList"></datalist></label>'+
              '<label class="ed-f" data-kind="acg"><span>作品</span><input class="ed-in" data-f="series" placeholder="如 某科学的超电磁炮"></label>'+
              '<label class="ed-f" data-kind="acg"><span>类型</span><select class="ed-in" data-f="stype">'+
                '<option value="">未分类</option><option value="动画">动画</option><option value="游戏">游戏</option>'+
                '<option value="轻小说">轻小说</option><option value="漫画">漫画</option></select></label>'+
              '<label class="ed-f" data-kind="acg"><span>声优</span><input class="ed-in" data-f="cv" placeholder="如 佐藤利奈"></label>'+
              '<label class="ed-f"><span>生日</span><input class="ed-in" data-f="birth" placeholder="1971-02-11"></label>'+
              '<label class="ed-f" data-kind="real"><span>身高</span><input class="ed-in" data-f="height" type="number" placeholder="cm"></label>'+
              '<label class="ed-f" data-kind="real"><span>血型</span><input class="ed-in" data-f="blood" placeholder="如 B"></label>'+
              '<label class="ed-f" data-kind="acg"><span>别名</span><input class="ed-in" data-f="alias" placeholder="别名 / 称号"></label>'+
              '<label class="ed-f" data-kind="acg"><span>外文名</span><input class="ed-in" data-f="foreign" placeholder="日文原名 / 英文名"></label>'+
              '<label class="ed-f" data-kind="acg"><span>关键词</span><input class="ed-in" data-f="keyword" placeholder="如 坚韧 / 温柔"></label>'+
            '</div>'+
            '<label class="ed-f"><span>标签</span><input class="ed-in" data-f="tags" placeholder="用逗号或空格分隔"></label>'+
            '<div class="ed-chips" hidden></div>'+
            '<label class="ed-f"><span>一句话简介</span><input class="ed-in" data-f="tagline" '+
              'placeholder="留空则用页面自动生成的文案"></label>'+
          '</div>'+
          // ② 记录
          '<div class="ed-sec" data-sec="note">'+
            '<div class="ed-sechd"><span class="ed-num"></span><span class="ed-notehd">公开记录</span></div>'+
            '<textarea class="ed-ta" spellcheck="false"></textarea>'+
            '<div class="ed-preview md" hidden></div>'+
          '</div>'+
          // ③ 照片（改动即时生效，不受「保存」按钮管）
          '<div class="ed-sec" data-sec="photos">'+
            '<div class="ed-sechd"><span class="ed-num"></span><span class="ed-photohd">公开照片</span>'+
              '<span class="ed-live">⚡ 改动即时生效</span></div>'+
            '<div class="ed-photos"></div>'+
          '</div>'+
        '</div>'+
        '<div class="ed-foot">'+
          '<button type="button" class="chip ed-toggle">👁 预览</button>'+
          '<span class="ed-meta"></span><span class="ed-sp"></span>'+
          '<button type="button" class="chip ed-cancel">取消</button>'+
          '<button type="button" class="chip ed-save">保存</button>'+
        '</div>'+
      '</div>';
    document.body.appendChild(edEl);

    var sel=edEl.querySelector('select[data-f="tier"]');
    TIER_OPTS.forEach(function(o){
      var op=document.createElement('option'); op.value=o[0]; op.textContent=o[1]; sel.appendChild(op);
    });
    var dl=edEl.querySelector('#edRegionList');
    REGION_OPTS.forEach(function(r){
      var op=document.createElement('option'); op.value=r; dl.appendChild(op);
    });
    // 归类切换 → 资料字段组跟着切（三次元：层级/地区/身高/血型；二次元：评分/作品/类型/声优/别名/外文名/关键词）
    edEl.querySelector('select[data-f="kind"]').addEventListener('change', function(){ syncEdKind(edEl); });

    edEl.querySelector('.ed-cancel').onclick=tryCloseEditor;
    edEl.querySelector('.ed-save').onclick=submitEditor;
    // 人物级：隐藏此人（转私密）/ 恢复显示 —— 破坏性操作，点即执行 + 强确认
    edEl.querySelector('.ed-privacy').onclick=function(){
      if(edCtx) togglePersonPrivacy(edCtx.person);
    };
    edEl.querySelector('.ed-ta').addEventListener('input',updateEdMeta);
    edEl.querySelector('input[data-f="tags"]').addEventListener('input',renderEdChips);
    // Markdown 预览开关：只切预览区的显隐，textarea 保持可见（边写边看）
    edEl.querySelector('.ed-toggle').onclick=function(){
      var pv=edEl.querySelector('.ed-preview');
      pv.hidden=!pv.hidden;
      this.classList.toggle('on', !pv.hidden);
      this.textContent = pv.hidden ? '👁 预览' : '✏️ 收起预览';
      if(!pv.hidden) renderEdPreview();
    };
    edEl.addEventListener('click',function(e){ if(e.target===edEl) tryCloseEditor(); });
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape' && edEl && !edEl.hidden){ e.stopPropagation(); tryCloseEditor(); }
    },true);
    return edEl;
  }
  /** 标签实时预览（只读小胶囊，配合输入框用；不做点删 —— 改标签是极低频操作，不值得为它加复杂度） */
  function renderEdChips(){
    if(!edEl) return;
    var box=edEl.querySelector('.ed-chips');
    if(!box) return;
    var list=parseTags(edEl.querySelector('input[data-f="tags"]').value);
    box.innerHTML='';
    box.hidden = list.length===0;
    list.forEach(function(t){
      var c=document.createElement('span'); c.className='ed-chip'; c.textContent=t;
      box.appendChild(c);
    });
  }
  function syncEdKind(el){
    if(!el) return;
    var k=el.querySelector('.ed-in[data-f="kind"]').value || 'real';
    Array.prototype.forEach.call(el.querySelectorAll('.ed-f[data-kind]'), function(l){
      l.hidden = l.getAttribute('data-kind') !== k;
    });
  }
  function fillProfile(el, p){
    function set(f,v){ var i=el.querySelector('.ed-in[data-f="'+f+'"]'); if(i) i.value=(v==null?'':String(v)); }
    set('kind', p.kind==='acg' ? 'acg' : 'real');
    set('name',p.name);
    set('tier',p.tier); set('region',p.region);
    set('score', p.score ? String(p.score) : '');
    set('series',p.series); set('stype',p.stype); set('cv',p.cv);
    set('alias',p.alias); set('foreign',p.foreign); set('keyword',p.keyword);
    set('birth',p.birth); set('height',p.height); set('blood',p.blood);
    set('tags',(p.tags||[]).join('，'));
    // ⚠️ 前端哈希编出来的假 tagline 不能回填，否则用户一进面板就带着它、一保存就永久写进库
    set('tagline', p._taglineAuto ? '' : (p.tagline||''));
    syncEdKind(el);
    renderEdChips();
  }
  /** 照片区：显示现有照片（异步还原缩略图）+ 单张移除 + 添加 */
  function renderEdPhotos(el, person, isPriv){
    var box=el.querySelector('.ed-photos');
    if(!box) return;
    box.innerHTML='';
    var list=phOf(person).filter(function(x){ return isPriv ? !!x.priv : !x.priv; });
    if(!list.length){
      var em=document.createElement('div'); em.className='ed-phempty';
      em.textContent = isPriv ? L('还没有私密照片','还没有私密立绘') : L('还没有公开照片','还没有公开立绘');
      box.appendChild(em);
    }
    list.forEach(function(ph, pi){
      var cell=document.createElement('div'); cell.className='ed-ph';
      cell.dataset.path = ph.path || '';
      var im=document.createElement('img'); im.alt=''; im.draggable=false;
      cell.appendChild(im);
      // 前两张有特殊用途：靠**位置**约定（拖到第 1/第 2 位即改封面/列表图），零额外 UI
      if(!isPriv && (pi===0 || pi===1)){
        var bd=document.createElement('span');
        bd.className='ed-phb'+(pi===1?' is-list':'');
        bd.textContent = pi===0 ? '封面' : '列表';
        bd.title = pi===0 ? '详情页大图用这张'
             : (pi===1 ? '列表卡片封面 / 随机窗头像用这张（建议竖图）' : '首页轮播用最宽的那张，不受这里控制');
        cell.appendChild(bd);
      }
      var x=document.createElement('button');
      x.type='button'; x.className='ed-phx'; x.textContent='🗑';
      x.title='从清单移除（云存储文件不会被删除）';
      x.onclick=function(){ removePhoto(el, person, ph, isPriv); };
      cell.appendChild(x);
      box.appendChild(cell);
      bindPhotoDrag(cell, box, el, person, isPriv);
      var pr = ph.raw ? Promise.resolve(ph.url)
             : ph.priv ? loadPrivUrl(ph.url)
             : loadBlobUrl(ph.url);
      pr.then(function(u){ if(u) im.src=u; }).catch(function(){});
    });
    var add=document.createElement('button');
    add.type='button'; add.className='ed-phadd';
    add.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" '+
      'stroke-linecap="round"><path d="M12 6v12"/><path d="M6 12h12"/></svg><span>添加照片</span>';
    add.onclick=function(){ pickAndUpload(person); };
    box.appendChild(add);
  }
  /* ---- 照片拖拽排序（封面 / 列表图靠位置决定）----
     约定：第 1 张 = 封面大图（详情页 hero + 首页轮播）；第 2 张 = 竖图（首页人物卡片）。
     用 **Pointer Events** 而不是 HTML5 DnD —— 后者在移动端完全不支持触摸拖拽。
     ⚠️ `.ed-ph` 必须配 `touch-action:none`，否则触摸时浏览器先接管去滚页面、收不到 pointermove。 */
  var phDrag=null;
  function bindPhotoDrag(cell, box, el, person, isPriv){
    cell.addEventListener('pointerdown', function(e){
      if(e.button) return;                                          // 只响应主键
      if(e.target.closest && e.target.closest('.ed-phx')) return;   // 点删除按钮不算拖拽
      phDrag = { cell:cell, x:e.clientX, y:e.clientY, moved:false, over:null };
      try{ cell.setPointerCapture(e.pointerId); }catch(e2){}
    });
    cell.addEventListener('pointermove', function(e){
      if(!phDrag || phDrag.cell!==cell) return;
      var dx=e.clientX-phDrag.x, dy=e.clientY-phDrag.y;
      if(!phDrag.moved && Math.abs(dx)+Math.abs(dy) < 6) return;    // 抖动阈值，避免误拖
      phDrag.moved=true;
      cell.classList.add('dragging');
      cell.style.transform='translate('+dx+'px,'+dy+'px)';
      // ⚠️ 落点判断**不能用 elementFromPoint**：被拖的 cell 跟着指针走、就压在指针下面，
      //    命中的永远是它自己 → over 恒为 null → 松手什么都不会发生（用户实测反馈）。
      //    改用几何判断 —— getBoundingClientRect 会反映 transform，但显式排除自己即可。
      var t=null;
      Array.prototype.forEach.call(box.querySelectorAll('.ed-ph'), function(c){
        c.classList.remove('drop-target');
        if(c===cell) return;
        var r=c.getBoundingClientRect();
        if(e.clientX>=r.left && e.clientX<=r.right && e.clientY>=r.top && e.clientY<=r.bottom) t=c;
      });
      if(t){ t.classList.add('drop-target'); phDrag.over=t; } else phDrag.over=null;
    });
    function endDrag(){
      if(!phDrag || phDrag.cell!==cell) return;
      var st=phDrag; phDrag=null;
      cell.classList.remove('dragging'); cell.style.transform='';
      Array.prototype.forEach.call(box.querySelectorAll('.ed-ph'), function(c){ c.classList.remove('drop-target'); });
      if(st.moved && st.over) reorderPhotos(el, person, st.cell, st.over, isPriv);
    }
    cell.addEventListener('pointerup', endDrag);
    cell.addEventListener('pointercancel', function(){
      if(phDrag && phDrag.cell===cell) phDrag=null;
      cell.classList.remove('dragging'); cell.style.transform='';
    });
  }
  /** 把 from 这张挪到 to 的位置。只重排「同一类（公开/私密）」内部的顺序，
      另一类元素在 person.photos 里的位置保持不变。松手即保存（与删除一样即时生效）。 */
  async function reorderPhotos(el, person, fromCell, toCell, isPriv){
    var cells=Array.prototype.slice.call(el.querySelectorAll('.ed-ph'));
    var from=cells.indexOf(fromCell), to=cells.indexOf(toCell);
    if(from<0 || to<0 || from===to) return;
    /* ⚠️ 先判解锁，再动内存。
       原来是把 `person.photos` 换完新顺序之后才检查 key / 才提交，
       于是「未解锁拖一下」和「提交失败」两种情况都会留下内存与云端不一致，
       而且**之后任何一次保存都会把这个没保存成功的顺序顺带写上去**。
       同一个文件里的 removePhoto 做了回滚，这里也要对齐。 */
    if(!key){ notify('请先解锁再调整顺序'); return; }
    var mine=phOf(person).filter(function(x){ return isPriv ? !!x.priv : !x.priv; });
    if(from>=mine.length || to>=mine.length) return;
    var before=phOf(person);                       // 备份，失败要还原
    var moved=mine.splice(from,1)[0];
    mine.splice(to,0,moved);
    var mi=0;
    person.photos = before.map(function(x){
      var isMine = isPriv ? !!x.priv : !x.priv;
      return isMine ? mine[mi++] : x;
    });
    try{
      await savePerson(person);
      var tip = !isPriv && to===0 ? '：这张现在是详情页大图'
              : (!isPriv && to===1 ? '：这张现在是列表封面' : '');
      notify('顺序已保存'+tip);
      renderEdPhotos(el, person, isPriv);
      refreshAll();
    }catch(e){
      person.photos = before;                      // 🔴 回滚，别让内存与云端不一致
      renderEdPhotos(el, person, isPriv);
      notify('顺序保存失败（已还原）：'+((e&&e.message)||e));
    }
  }

  /** 从清单移除一张照片。⚠️ 云存储对象**删不掉**（云函数刻意没有删除路由），只能摘清单 */
  /* 删除一张写真 —— **真正删掉云存储里的文件**（2026-10-01 改）。
     以前是「只摘清单、文件永远留着」，靠一个「桶里有、清单没引用就删」的批处理脚本定期清；
     但那个判据有**消除不掉的盲区**（私密人物的写真路径在密文里，脚本读不到，
     会把还在用的文件判成孤儿 —— 实测误报过一次），所以改成：管理员在页面上主动删就真删。

     ⚠️ 顺序不能反：**先摘清单（走 rev 乐观锁）→ 成功之后再删对象**。
        反过来的话，删对象成功但摘清单失败 → 清单指向不存在的文件 → 破图。
        现在这个顺序下，最坏结果只是留个孤儿（无害）。 */
  async function removePhoto(el, person, ph, isPriv){
    if(!key){ openUnlock(); return; }
    var label = isPriv ? L('私密照片','私密立绘') : L('公开照片','公开立绘');
    if(!window.confirm('真正删除这张'+label+'？\n\n'+
      '· 文件会从云存储里**永久删除**，缩略图一起删，**不可恢复**\n'+
      '· 访客手里的旧链接立即失效\n\n'+
      '（如果你只是想让它不再显示、但想留着文件，请点「取消」）')) return;
    if(!ph.path){ notify('这张照片没有路径信息，无法定位'); return; }
    var idx=-1;
    (person.photos||[]).forEach(function(x,i){ if(x.path && x.path===ph.path) idx=i; });
    if(idx<0){ notify('没在清单里找到这张照片'); return; }

    // ① 先摘清单
    person.photos.splice(idx,1);
    try{
      await savePerson(person);                 // 即时生效，不走「保存」按钮
    }catch(e){
      person.photos.splice(idx,0,ph);           // 失败要放回去，别让内存和云端不一致
      notify('移除失败（云存储未动）：'+((e&&e.message)||e));
      return;
    }
    renderEdPhotos(el, person, isPriv);         // 只重绘照片区，不动用户正在写的文字
    refreshAll();                               // 后台刷新列表/详情

    // ② 再删云存储对象。失败**不回滚** —— 最坏是留个孤儿（无害），不会破图
    try{
      var r=await MisakaAuth.request('/people/photodel',{ method:'POST',
        body:{ personId: person.id, paths:[ph.path] } });
      if(r && r.ok){
        if(r.deleted) notify(label+'已永久删除（含缩略图）');
        else if(r.skipped && r.skipped.length) notify('清单已更新；文件**保留**了 —— 它还被同一人的另一条记录引用（避免连环破图）');
        else if(r.rejected && r.rejected.length) notify('清单已更新；文件未删：'+r.rejected[0].why);
        else notify('清单已更新（云存储里没有对应文件）');
      }else{
        notify('清单已更新，但云存储文件删除失败：'+((r&&r.msg)||'未知'));
      }
    }catch(e){
      notify('清单已更新，但云存储文件删除失败（留了个孤儿，无害）：'+((e&&e.message)||e));
    }
  }
  function renumberEdSecs(el){
    var n=0, marks='①②③④⑤';
    Array.prototype.forEach.call(el.querySelectorAll('.ed-sec'),function(s){
      if(s.hidden) return;
      var num=s.querySelector('.ed-num'); if(!num) return;
      num.textContent = marks.charAt(n++) + ' ';
    });
  }
  function updateEdMeta(){
    if(!edEl) return;
    var n=edBytes(edEl.querySelector('.ed-ta').value);
    var meta=edEl.querySelector('.ed-meta');
    meta.textContent=fmtBytes(n)+' / 上限 '+fmtBytes(ED_HARD);
    meta.className='ed-meta'+(n>ED_HARD?' over':(n>ED_SOFT?' warn':''));
    edEl.querySelector('.ed-save').disabled = n>ED_HARD;
    renderEdPreview();
  }
  /** Markdown 预览：只在预览区可见时渲染（隐藏时白跑一次没必要） */
  function renderEdPreview(){
    if(!edEl) return;
    var pv=edEl.querySelector('.ed-preview');
    if(pv.hidden) return;
    var v=edEl.querySelector('.ed-ta').value;
    pv.innerHTML = String(v).trim() ? mdToHtml(v) : '<span class="ed-pv-empty">（还没写内容）</span>';
  }
  /** 同步「人物级」隐私按钮的文案（看 person._priv）
      语义就是「隐藏 / 恢复」—— 不需要记录级的公私转换：
      真想把公开记录挪进私密，手动复制粘贴比"一键转换"更可控（而且访客那边不会出现记录凭空消失）。 */
  function syncPrivacyBtn(el, person){
    var b=el.querySelector('.ed-privacy');
    if(!b) return;
    var isPriv=!!person._priv;
    b.textContent = isPriv ? '👁 恢复显示' : '🔒 隐藏此人';
    b.title = isPriv
      ? '把这个人恢复为公开（访客重新能看到、能点进详情）'
      : '把这个人隐藏起来：从访客列表里彻底消失，只有解锁后才看得到';
    b.classList.toggle('is-priv', !isPriv);
  }
  /** 打开编辑器。⚠️ 未解锁时一律先走解锁 —— 保存需要密钥，且未解锁看不到完整 photos */
  function openEditor(person, kind){
    if(!key){ openUnlock(); return; }
    var isPriv = kind==='priv';
    var el=buildEditor();
    // rev = 打开面板那一刻云端的数据版本，保存时用它做乐观并发检查（见 saveEditor）
    edCtx={ person:person, kind:kind, rev: Number(CLOUD.rev)||0 };
    el.querySelector('.ed-title').textContent = isPriv ? '编辑 · 私密内容' : '编辑 · 公开资料';
    var tg=el.querySelector('.ed-tag');
    tg.textContent = isPriv ? '仅自己可见' : '公开可见';
    tg.className = 'ed-tag' + (isPriv ? ' is-private' : '');
    // 段落显隐 + 文案随面板类型切换
    el.querySelector('[data-sec="profile"]').hidden = isPriv;
    el.querySelector('.ed-notehd').textContent  = isPriv ? '私密记录' : '公开记录';
    syncPrivacyBtn(el, person); // 人物级「隐藏此人 / 恢复显示」
    el.querySelector('.ed-photohd').textContent = isPriv ? L('私密照片','私密立绘') : L('公开照片','公开立绘');
    el.querySelector('.ed-save').textContent = isPriv ? '保存私密记录' : '保存资料与记录';
    if(!isPriv) fillProfile(el, person);
    var ta=el.querySelector('.ed-ta');
    ta.value = isPriv ? (person.privNote||'') : (person.note||'');
    var pv=el.querySelector('.ed-preview'); pv.hidden=true; pv.innerHTML='';
    var tg2=el.querySelector('.ed-toggle');
    tg2.classList.remove('on'); tg2.textContent='👁 预览';
    renderEdPhotos(el, person, isPriv);
    /* 私密写真的签名链接只有 10 分钟。在详情页停留久了再点「编辑」，
       照片区会整片空白（403 被 catch 吞掉），用户以为照片丢了。
       这里按需补签一次后重绘（signPrivatePhotos 内有 8 分钟阈值，没过期就是空操作）。 */
    if(key) signPrivatePhotos(false).then(function(){ renderEdPhotos(el, person, isPriv); }).catch(function(){});
    renumberEdSecs(el);
    var sb=el.querySelector('.ed-save'); sb.disabled=false;
    updateEdMeta();
    el.hidden=false;
    setTimeout(function(){ ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); },60);
  }
  function closeEditor(){ if(edEl) edEl.hidden=true; edCtx=null; }
  /** 有没有「未保存的文字/字段改动」（照片的即时改动不算 —— 它已经落库了） */
  function edDirty(){
    if(!edEl || !edCtx) return false;
    var ta=edEl.querySelector('.ed-ta');
    var orig = edCtx.kind==='priv' ? (edCtx.person.privNote||'') : (edCtx.person.note||'');
    if(ta.value !== orig) return true;
    if(edCtx.kind!=='priv'){
      var p=edCtx.person, changed=false;
      Array.prototype.forEach.call(edEl.querySelectorAll('.ed-in[data-f]'),function(inp){
        var f=inp.getAttribute('data-f'), v=String(inp.value||'').trim(), cur;
        if(f==='tags') cur=(p.tags||[]).join('，');
        else if(f==='tagline') cur=(p._taglineAuto?'':(p.tagline||''));
        else if(f==='kind') cur=(p.kind==='acg'?'acg':'real');
        else cur=(p[f]==null?'':String(p[f]));
        if(v!==cur) changed=true;
      });
      if(changed) return true;
    }
    return false;
  }
  function tryCloseEditor(){
    if(edDirty() && !window.confirm('有改动还没保存，确定关闭？')) return;
    closeEditor();
  }
  async function submitEditor(){
    if(!edEl || !edCtx) return;
    if(edBytes(edEl.querySelector('.ed-ta').value)>ED_HARD){ notify('正文超长，请精简后再保存'); return; }
    var btn=edEl.querySelector('.ed-save');
    btn.disabled=true; var old=btn.textContent; btn.textContent='保存中…';
    var ctx=edCtx;
    try{
      await saveEditor();
      closeEditor();
      await refreshAll();
      var fresh=PD.filter(function(x){ return x.id===ctx.person.id; })[0];
      if(fresh) openDetail(fresh);
      notify(ctx.kind==='priv' ? '私密记录已保存' : '资料与记录已保存');
    }catch(e){
      btn.disabled=false; btn.textContent=old;
      notify('保存失败：'+(e&&e.message?e.message:e));
    }
  }
  /** 保存一条记录。公开写 `note`；私密加密后写 `noteCipher`（字符串形式），清空则删除该字段 */
  /** 保存面板内容。
      公开面板 → 资料字段 + 记录；私密面板 → 只写记录。
      记录写 note 还是 noteCipher 由 `ctx.targetKind` 决定（面板里的「设为私密 / 改回公开」按钮会改它），
      所以「把公开记录转私密」和「把私密记录转公开」都只是同一次保存 —— 转私密切换时会顺便删掉旧字段。
      ⚠️ 照片不在这里 —— 它是即时生效的（见 removePhoto / reorderPhotos / flushUpload）。
      ⚠️ 留空语义统一为「清空该字段」：tagline 清空回到页面自动生成，记录清空即删除对应字段。 */
  async function saveEditor(){
    if(!key) throw new Error('请先解锁再保存');
    var ctx=edCtx, el=edEl;
    if(!ctx || !el) throw new Error('面板状态丢失，请重开');
    var item=cleanItem(ctx.person);
    // ① 资料字段（只有「公开面板」有这一段；私密面板不碰它们，原样保留）
    if(ctx.kind!=='priv'){
      var inputs=el.querySelectorAll('.ed-in[data-f]');
      for(var i=0;i<inputs.length;i++){
        var f=inputs[i].getAttribute('data-f');
        var v=String(inputs[i].value||'').trim();
        if(f==='name'){
          if(!v) throw new Error('姓名不能为空');
          item.name=v;
        }else if(f==='tags'){
          var tags=parseTags(v);
          if(tags.length) item.tags=tags; else delete item.tags;
        }else if(f==='height'){
          var hh=parseInt(v,10);
          if(hh>0) item.height=hh; else delete item.height;
        }else if(f==='kind'){
          if(v==='acg') item.kind='acg'; else delete item.kind;
        }else if(f==='score'){
          var sn=parseInt(v,10);
          if(sn>=1&&sn<=5){ item.score=sn; item.tier=tierOfScore(sn); }   // 评分是二次元面的真值，层级由它推
          else delete item.score;
        }else if(f==='series'||f==='stype'||f==='cv'||f==='keyword'||f==='alias'||f==='foreign'){
          if(v) item[f]=v; else delete item[f];
        }else if(f==='tier'||f==='region'||f==='birth'||f==='blood'||f==='tagline'){
          if(v) item[f]=v; else delete item[f];
        }
        // 其余未列出的 data-f 一律不动 —— 避免误删将来新加的字段
      }
    }
    // ② 记录：面板是哪种就写哪个字段，**绝不碰另一个** ——
    //    公开记录与私密记录是两段独立内容，编辑其中一个不该影响另一个
    var txt=String(el.querySelector('.ed-ta').value||'');
    if(ctx.kind==='priv'){
      var t=txt.trim();
      if(t) item.noteCipher=await sealToStr(key,t);
      else delete item.noteCipher;            // 清空 = 撤掉私密记录
    }else{
      item.note=txt;
    }
    /* 🔴 用「打开面板那一刻的 rev」提交，而不是写前重拉。
       区别：重拉的话，两条时间线**永远撞不到锁** → 另一个标签页/设备的修改会被静默覆盖
       （实测：两个标签页先后保存，两边都提示「保存成功」，先写的那份无声消失）。
       用打开时的 rev，云端若已变 → 后端 409 → 用户看到「已被其他会话修改」，
       而**编辑框里的文字还在**（编辑器不关），可以复制出来再合并。
       ⚠️ 自己在面板里上传/删图/拖拽不会误拦 —— 那些会走 refreshAll → repoint 同步刷新 edCtx.rev。 */
    await commitItem(ctx.person, item, ctx.rev);
  }

  /* ============================================================
     详情页深链（需求 5）—— URL 形如 `#p2`（人物 id），可分享 / 可前进后退
     ⚠️ 核心坑（照片墙 viewer 上踩过）：**不要用「replaceState 开 + history.back() 关」**，
        实测会把整个页面退掉（URL 变成 about:blank）。
        正确姿势：打开时 pushState 并记住「这条是我 push 的」，关闭只退自己那条。
     ============================================================ */
  var HASH_RE = /^#([A-Za-z0-9_\-]{1,32})$/;

  function personById(id){
    for(var i=0;i<PD.length;i++){ if(PD[i] && PD[i].id===id) return PD[i]; }
    return null;
  }
  function bareUrl(){ return location.pathname + location.search; }
  /** 用户主动进入详情（点卡片/头像）：新增一条历史 + 打 state 标记，浏览器后退能回列表。
      ⚠️ 标记写进 `history.state` 而不是闭包变量 —— 之前用闭包 `hashPushed` 会被中途重置，
         导致「点返回」时判不出该不该 back，hash 清不掉（实测踩到）。state 由浏览器维护，刷新后仍在。 */
  function pushDetailHash(id){
    if(location.hash === '#'+id) return;
    try{ history.pushState({ peopleId:id }, '', '#'+id); }
    catch(e){ try{ location.hash=id; }catch(e2){} }
  }
  /** 非用户操作（重渲染 / 深链初始化 / 刷新后复开）：只替换 URL，**不写 state 标记**
      —— 这样 closeDetail 才能区分「能回退的自建历史」与「外部深链进来的」 */
  function replaceDetailHash(id){
    if(location.hash === '#'+id) return;
    try{ history.replaceState(null, '', '#'+id); }catch(e){}
  }
  /** 当前这条历史是不是我们自己 push 的（= 后退能回到列表） */
  function hashIsOurs(){ return !!(history.state && history.state.peopleId); }

  /** 顶栏最左的返回入口：列表页 → 返回博客；详情页 → 返回人物列表。
      用户反馈：详情页点它跑回博客去了（它一直指向 `/`）。 */
  function syncDbBack(){
    var a=document.getElementById('dbBack');
    if(!a) return;
    if(curPerson){
      a.title='返回人物列表'; a.setAttribute('aria-label','返回人物列表');
      a.setAttribute('href','#'+curPerson.id);   // 形式上指当前页；实际点击由下面拦截
    }else{
      a.title='返回博客'; a.setAttribute('aria-label','返回博客');
      a.setAttribute('href','/');
    }
  }
  (function bindDbBack(){
    var a=document.getElementById('dbBack');
    if(!a) return;
    a.addEventListener('click',function(e){
      if(!curPerson) return;        // 列表页：走默认 href="/" 回博客
      e.preventDefault();           // 详情页：回列表（交给 closeDetail 处理历史，不直接改 hash）
      closeDetail();
    });
  })();
  /** hash 里的 id 打不开时给个说法。两种情况：
      · 链接指向「私密人物」而当前未解锁 —— 后端根本没下发这条，前端无从分辨，只能提示可能未公开
      · id 压根不存在 */
  function notifyHashMiss(id){
    if((CLOUD.privCount||0) > 0) notify('这个链接指向的人物未公开 —— 解锁后才能查看');
    else notify('没找到这个人物：'+id);
  }
  /** 启动时解析 URL 里的 #id 并打开（数据就绪后调用） */
  var pendingHashId='';   // 深链指向"当前看不到的人"时先记下来，解锁后再试一次
  function openFromHash(){
    var m=HASH_RE.exec(location.hash||'');
    if(!m) return false;
    var p=personById(m[1]);
    if(p){
      // 深链指向另一面的角色（如三次元状态下打开 #a2）→ 先切到那一面再开详情
      setSide(sideOf(p), { noScroll:true });
      openDetail(p, false, true); return true;   // 深链初始化：只 replace，不新增历史；但算一次真实访问
    }
    /* ⚠️ 找不到人时**先别抹掉 hash**。
       `personById` 只在当前 PD 里找 —— 私密人物未解锁时根本不在 PD 里，所以她的链接会"找不到"。
       以前这里直接 replaceState 把 `#p2` 擦掉（不擦会死循环），于是**解锁后也不会自动打开**，
       别人手里那条分享链接等于失效。现在先记下来，解锁成功后再试一次。
       只有"解锁后仍然找不到"才真抹 hash（那种情况重试也没用）。 */
    if((CLOUD.privCount||0) > 0){
      pendingHashId=m[1];
      /* 这里**故意不清 hash**（坏链接的 hash 也就一起留着了），文案必须把这个不确定性说清楚 ——
         未解锁时 `priv` 数组后端根本不发，前端拿不到任何 id，所以「私密人物」与「真的不存在」
         在锁定态下**无法区分**。宁可留一条可能是死链的 hash，也不要让分享出去的私密链接失效：
         解锁后 retryPendingHash 会再试一次，那时仍找不到才抹 hash 并给出「没找到」。
         （代价：一个真·死链的 hash 会留在地址栏，纯观感问题） */
      notify('这个链接打不开：可能指向未公开的私密人物（解锁后会自动打开），也可能链接本身写错了');
      return false;
    }
    notifyHashMiss(m[1]);
    try{ history.replaceState(null,'',bareUrl()); }catch(e){}
    return false;
  }
  /** 解锁成功后再试一次深链（见 openFromHash 的注释） */
  function retryPendingHash(){
    if(!pendingHashId) return;
    var id=pendingHashId; pendingHashId='';
    var p=personById(id);
    if(p){
      // 解锁后才知道这人属于哪一面（隐藏的可能是二次元角色）→ 先切面再开，和 openFromHash 一致
      setSide(sideOf(p), { noScroll:true });
      openDetail(p, false, true);
    }
    else { notifyHashMiss(id); try{ history.replaceState(null,'',bareUrl()); }catch(e){} }
  }

  /** 打开详情。
      ⚠️ hitView 必须由**调用点显式传 true**（默认 false）——
      因为 openDetail 这个函数会被 popstate / refreshDetailIfOpen / 解锁后重渲染
      反复调用，如果在这里无条件打点，「后退再进」「解锁一次」都会重复计数（实测最容易踩的一处）。 */
  var openSeq=0;   // 打开详情的递增序号，用来作废「正在 await 但已被后来者取代」的那次调用
  async function openDetail(p, pushHash, hitView){
    var my=++openSeq;
    // 热度埋点：只统计「真正新进入一次这个人的详情页」
    if(hitView){
      hitCount(p.id,'view','').then(function(r){
        if(r==='ok'){ vNeedRerank=true; refreshHeat(p.id); }
      });
    }
    // 私密写真的签名链接 10 分钟就过期 → 进详情前先按需补签。
    // 不做这件事的话，「开着页面过一会儿再点开某人」会看到私密图 403 破图。
    try{ await signPrivatePhotos(false); }catch(e){}
    /* ⚠️ 可重入守卫。`signPrivatePhotos` 在签名过期时会**真的发网络请求**，
       这段 await 期间用户完全可能又点开另一个人 —— 两次调用各自往下跑，
       恢复顺序由网络决定，最终 `curPerson` / 详情内容 / 地址栏 hash 三者可能指向不同的人
       （表现：看到的详情和 `#id` 对不上、后退要按两次）。
       序号变过就说明有更新的调用在跑，本次直接作废。 */
    if(my!==openSeq) return;
    // 还原上一位的 viewer，免得灯箱里残留上一个人的图
    destroyViewer();
    curPerson=p;                // 记住当前人物：点「锁定」时要靠它决定退回列表还是就地重渲染
    vName=p.name||'';
    // 同步 URL：pushHash=true = 用户主动进入（新增一条历史，浏览器后退能回列表）；
    //          否则只替换 URL（重渲染 / 深链初始化 / 刷新后复开）
    if(pushHash) pushDetailHash(p.id); else replaceDetailHash(p.id);
    syncDbBack();               // 顶栏返回入口改为「返回人物列表」
    showPage(false);
    detail.className='detail show';
    dwrap.innerHTML='';

    var ims=phOf(p);
    /* hero 用**公开写真的第 1 张** —— 与编辑面板里「详情页大图用这张」的角标保持一致。
       ⚠️ 不能直接用 phOf(p)[0]：那是"含私密"的顺序，某人先只传私密图、之后才传公开图时，
       photos[0] 会是私密图 —— 未解锁的访客拿不到它的 url → hero 直接空白/破图。
       只有在"一张能用的公开图都没有"时才退化用 phOf[0]。 */
    var heroPh = pubOf(p)[0] || ims[0] || null;
    if(heroPh && !(heroPh.url || heroPh.raw)) heroPh=null;   // 拿不到可用地址（未解锁的私密图）→ 当作没有
    var dh=document.createElement('div'); dh.className='dhero';
    if(heroPh){
      var hi=document.createElement('img');
      setSrc(hi, heroPh); hi.alt=''; dh.appendChild(hi);
    } else {
      dh.style.background=fbBg(p);
      var fbd=document.createElement('div'); fbd.className='dglyph';
      fbd.style.cssText='position:absolute;inset:0;display:grid;place-items:center;'+
        'font-family:var(--kai);font-size:96px;color:rgba(255,255,255,.9)';
      fbd.textContent=fbChar(p); dh.appendChild(fbd);
    }
    var ov=document.createElement('div'); ov.className='ov'; dh.appendChild(ov);
    var cap=document.createElement('div'); cap.className='cap';
    var ck=document.createElement('div'); ck.className='k';
    ck.textContent = isAcg(p)
      ? (p.stype||'ACG')
      : (p.region==='日本'?'Japan':p.region==='美国'?'USA':'China');
    var ch=document.createElement('h2'); ch.textContent=p.name;
    var ce=document.createElement('div'); ce.className='en';
    ce.textContent = isAcg(p)
      ? [tierName(p.tier), p.series||'', p.score ? ('我的评分 '+p.score+' 分') : ''].filter(Boolean).join(' · ')
      : (tierName(p.tier)+' · '+regionOf(p)+' · '+(p.birth||'').slice(0,4));
    // 热度读数：详情页**永远显示**（哪怕是 0）。列表卡片的角标在 0 时会隐藏，
    // 这里给一个恒定锚点，让你随时能看出「这个人为什么排在这个位置」。
    var cht=document.createElement('div'); cht.className='heatline';
    cht.textContent='🔥 热度 '+hotOf(p).toFixed(2)+' · 👁 访问 '+viewOf(p)+' · ♥ 点赞 '+likeOf(p);
    cap.appendChild(ck); cap.appendChild(ch); cap.appendChild(ce); cap.appendChild(cht); dh.appendChild(cap);
    dwrap.appendChild(dh);

    // 两栏
    var cols=document.createElement('div'); cols.className='dcols';
    var p1=document.createElement('div'); p1.className='panel';
    /* 基本资料：三次元面沿用原 6 行；二次元面换作品/类型/声优/评分等（age/birth/school 数据不准，不展示） */
    var infoRows=[];
    if(isAcg(p)){
      infoRows.push(['作品', p.series||'—'], ['类型', p.stype||'—'], ['声优', p.cv||'—'],
                    ['我的评分', p.score ? (p.score+' 分') : '—']);
      if(p.alias) infoRows.push(['别名', p.alias]);
      if(p.foreign) infoRows.push(['外文名', p.foreign]);
      if(p.keyword) infoRows.push(['关键词', p.keyword]);
      infoRows.push([L('写真','立绘'), ims.length+' 张']);
    }else{
      infoRows.push(['生日', p.birth||'—'], ['身高', (p.height||'—')+' cm'], ['血型', (p.blood||'—')+' 型'],
                    ['地区', p.region], ['层级', tierName(p.tier)], ['写真', ims.length+' 张']);
    }
    var infoHtml = infoRows.map(function(r){ return '<dt>'+escapeHtmlText(r[0])+'</dt><dd>'+escapeHtmlText(r[1])+'</dd>'; }).join('');
    p1.innerHTML='<h3><svg viewBox="0 0 24 24" fill="#5bbee4"><path d="M12 2 L14.6 9.4 L22 12 L14.6 14.6 L12 22 L9.4 14.6 L2 12 L9.4 9.4 Z"/></svg>基本资料</h3>'+
      '<dl class="info">'+infoHtml+'</dl>';
    var tags=document.createElement('div'); tags.className='tags';
    (p.tags||[]).forEach(function(t){ var s=document.createElement('span'); s.textContent=t; tags.appendChild(s); });
    p1.appendChild(tags);

    var p2=document.createElement('div'); p2.className='panel';
    var h3_2=document.createElement('h3');
    h3_2.innerHTML='<svg viewBox="0 0 24 24" fill="#f2a7b8"><path d="M12 21 C5 16 2 12.5 2 9 C2 6 4.2 4 6.8 4 C8.5 4 10.2 5 12 7.2 C13.8 5 15.5 4 17.2 4 C19.8 4 22 6 22 9 C22 12.5 19 16 12 21 Z"/></svg>我的记录';
    p2.appendChild(h3_2);
    p2.appendChild(buildRecBlock(p, 'pub'));    // 公开记录：访客可见
    p2.appendChild(buildRecBlock(p, 'priv'));   // 私密记录：未解锁时是上锁占位框
    cols.appendChild(p1); cols.appendChild(p2);
    dwrap.appendChild(cols);

    /* ---------- 写真集：公开在前、私密在后（设计稿 B.5）----------
       两块共用一个 viewer（挂在 pWrap 上），翻图时能跨公开/私密连续翻。 */
    var pubList=pubOf(p);
    var privList=ims.filter(function(x){ return x.priv; });
    var privCount=Number(p.privPhotoCount)||0;
    var showPriv = privCount>0 || privList.length>0;   // 未解锁时只能靠 privPhotoCount 判断有没有

    var stl=document.createElement('div'); stl.className='stitle';
    stl.innerHTML='<svg width="17" height="17" viewBox="0 0 24 24" fill="#ffd873"><path d="M12 2 L14.6 9.4 L22 12 L14.6 14.6 L12 22 L9.4 14.6 L2 12 L9.4 9.4 Z"/></svg>'+
      '<span class="t">'+L('写真','立绘')+'</span><span class="n">'+pubList.length+' 张</span><span class="ln"></span>';
    var ub=document.createElement('button'); ub.className='chip'; ub.textContent=L('＋ 上传写真','＋ 上传立绘');
    ub.style.cssText='font-size:11.5px;padding:3px 10px;margin-left:8px';
    ub.onclick=function(){ pickAndUpload(p); };
    stl.appendChild(ub);
    dwrap.appendChild(stl);

    var pWrap=document.createElement('div'); dwrap.appendChild(pWrap);
    var mkGrid=function(parent, isPriv){
      var g=document.createElement('div'); g.className='pgrid'+(isPriv?' is-private':'');
      parent.appendChild(g); return g;
    };
    var renderJobs=[];
    if(pubList.length){
      renderJobs.push({ list: pubList, grid: mkGrid(pWrap, false) });
    }else{
      var emP=document.createElement('div'); emP.className='hint';
      emP.textContent = L('这位人物暂无公开写真','这个角色还没有立绘');
      pWrap.appendChild(emP);
    }
    if(showPriv){
      var stl2=document.createElement('div'); stl2.className='stitle is-private';
      stl2.innerHTML='<svg width="17" height="17" viewBox="0 0 24 24" fill="#f2a7b8"><path d="M12 2 L14.6 9.4 L22 12 L14.6 14.6 L12 22 L9.4 14.6 L2 12 L9.4 9.4 Z"/></svg>'+
        '<span class="t">'+L('私密写真','私密立绘')+'</span><span class="n">'+(key? privList.length+' 张' : '')+'</span><span class="ln"></span>';
      pWrap.appendChild(stl2);
      if(!key){
        // 未解锁：上锁占位框，整块可点 = 去解锁
        var lk=document.createElement('div'); lk.className='pgrid is-locked';
        lk.innerHTML=SVG_LOCK_BIG+'<div class="rl-title">私密写真</div><div class="rl-sub">解锁后可查看</div>';
        lk.onclick=openUnlock;
        pWrap.appendChild(lk);
      }else if(privList.length){
        renderJobs.push({ list: privList, grid: mkGrid(pWrap, true) });
      }else{
        var emV=document.createElement('div'); emV.className='hint';
        emV.textContent='还没有私密写真';
        pWrap.appendChild(emV);
      }
    }

    // 统一还原：各网格并行还原自己的图，全部完成后按 DOM 顺序铺卡片 + 只挂一次 viewer
    var TRANSPARENT='data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
    renderJobs.forEach(function(job){
      job.proms = job.list.map(function(u){
        var pr;
        if(u.raw) pr = Promise.resolve(u.url);
        else if(u.priv) pr = loadPrivUrl(u.url);
        // 网格格子约 260px 宽 → 先用缩略图（省流量）；**点开灯箱时会换成原图**（见下面的 openByCard）
        else pr = loadBlobUrl(u.thumbUrl || u.url);
        // ⚠️ 单张失败（签不到链接 / 403 / 解码失败）不能拖垮整格：
        //    曾经 Promise.all 一 reject 就整块写真区都不渲染，看起来像「页面坏了」。
        return pr.catch(function(){ return ''; });
      });
    });
    Promise.all(renderJobs.map(function(job){ return Promise.all(job.proms); })).then(function(gridUrls){
      var allPhotos=[], allUrls=[];
      renderJobs.forEach(function(job, gi){
        var urls=gridUrls[gi];
        job.list.forEach(function(u,i){
          var n=allPhotos.length;                 // 全局序号：跨公开/私密两块连续
          var okImg=!!urls[i];
          var cell=document.createElement('div'); cell.className='p'+(okImg?'':' bad');
          // 键盘可达：Enter / 空格 与点击等价
          cell.tabIndex=0; cell.setAttribute('role','button');
          cell.setAttribute('aria-label','查看第 '+(n+1)+' 张写真');
          var im=document.createElement('img');
          im.loading=(n<4?'eager':'lazy'); im.decoding='async';
          // 直接显示「还原后的原图」；混淆图只有原图一档，无小图/大图之分。
          // ⚠️ 失败时绝不能留空 src —— 浏览器把空 src 解析成当前页地址，会白白多一次 404；
          //    改用 1×1 透明 GIF 占位，并**保留 <img>**，否则 viewer 的下标会和 allUrls 错位。
          im.src = okImg ? urls[i] : TRANSPARENT;
          im.alt='';
          if(!okImg) cell.style.background='repeating-linear-gradient(45deg,#f3eded,#f3eded 6px,#eae2e2 6px,#eae2e2 12px)';
          cell.appendChild(im);
          var zb=document.createElement('span'); zb.className='zoom';
          zb.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" '+
            'stroke-width="2.4" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.5"/>'+
            '<path d="M15.4 15.4 L21 21"/></svg>';
          cell.appendChild(zb);
          var t2=document.createElement('span'); t2.className='tag';
          t2.textContent=String(n+1).padStart(2,'0');
          cell.appendChild(t2);
          job.grid.appendChild(cell);
          allPhotos.push(u); allUrls.push(urls[i]);
        });
      });

      /* 挂 viewer：img.src 已是还原后的原图（blob/明文），灯箱直接沿用，
         不再需要 data-original-url / viewer.update()（那是多档升档时代的产物）。
         容器传 pWrap（含公开+私密两块），翻图可跨块连续。 */
      vItems=allPhotos.slice();
      vUrls=allUrls.slice();
      bindVOnce();
      viewer=makeViewer(pWrap);
      if(viewer){
        /* 点格子开灯箱：**先确保这张的原图已还原**再开 ——
           网格里放的是 400px 缩略图（省流量），而灯箱允许放大，必须给原图。
           loadBlobUrl 有缓存，所以第二次点同一张是秒开。
           ⚠️ 私密写真 / 明文直链 / 本来就没有缩略图的，本身就是原图，直接用。 */
        var openByCard=function(i){
          if(!viewer) return;
          var u=allPhotos[i];
          var imgs=pWrap.querySelectorAll('.p img');
          var im=imgs[i];
          if(!u || !im || u.raw || u.priv || im.dataset.hd){ viewer.view(i); return; }
          loadBlobUrl(u.url).then(function(hd){
            if(hd){ im.src=hd; vUrls[i]=hd; }
            im.dataset.hd='1';
            viewer.view(i);
          }).catch(function(){ viewer.view(i); });
        };
        var cards=pWrap.querySelectorAll('.p');
        for(var ci=0;ci<cards.length;ci++){
          (function(i){
            cards[i].addEventListener('click',function(){ openByCard(i); });
            cards[i].addEventListener('keydown',function(e){
              if(e.key==='Enter'||e.key===' '){ e.preventDefault(); openByCard(i); }
            });
          })(ci);
        }
      }
    });
    var back=document.createElement('div');
    back.style.cssText='text-align:center;margin-top:34px';
    var bb=document.createElement('button'); bb.className='chip'; bb.style.padding='9px 22px';
    // ⚠️ 必须包一层：`onclick=closeDetail` 会把 **event 对象**当第一个参数传进去，
    //    而 closeDetail(fromPop) 正是靠第一个参数判断「是不是浏览器历史引起的关闭」——
    //    直接赋值会让 fromPop 变成 truthy，于是整个关闭逻辑被跳过（hash 清不掉）。踩过。
    bb.textContent='← 返回人物列表'; bb.onclick=function(){ closeDetail(); };
    back.appendChild(bb); dwrap.appendChild(back);
  }
  /** 关闭详情。
      ⚠️ fromPop=true 表示「这次关闭是浏览器历史变化引起的」—— 此时绝不能再动 history，否则递归。
      非 pop 场景：这条历史是我们 push 的 → history.back()（浏览器自己回列表，前进历史也正确）；
      否则（外部深链直接进来）→ replaceState 抹掉 hash，**绝不 back**（会退出本站）。 */
  function closeDetail(fromPop){
    curPerson=null;
    syncDbBack();                         // 顶栏返回入口恢复为「返回博客」
    destroyViewer();                      // 详情页关了，灯箱实例一并拆掉
    /* 🔴 必须把详情 DOM 也清掉，不能只 display:none。
       锁定时走的就是这条路（私密人物被剔除 → refreshDetailIfOpen → closeDetail）——
       只隐藏的话，**解密出来的私密记录明文、姓名、写真 <img> 节点全都还留在页面里**，
       控制台一句 `document.getElementById('dwrap').innerText` 就能读出来，
       「锁定 = 把私密内容收回去」这个语义就没有兑现。
       顺带也把那些监听器闭包引用的 person 对象一起释放掉。 */
    dwrap.innerHTML='';
    detail.className='detail'; showPage(true);
    // 期间访问/点赞改过热度 → 回列表时重排一次。
    // 不放在 doLike 里立刻重排：那会白建 74 张卡（列表此刻还看不见），
    // 也不放在 refreshHeat 里：那每点一次都要整表重建，代价远大于收益。
    if(vNeedRerank){ vNeedRerank=false; render(); }
    if(fromPop) return;
    if(!location.hash) return;
    if(hashIsOurs()){
      try{ history.back(); }catch(e){}
      return;
    }
    try{ history.replaceState(null,'',bareUrl()); }
    catch(e){ try{ location.hash=''; }catch(e2){} }
  }
  /* 浏览器前进/后退：按 URL 里的 hash 决定开哪个详情 / 回列表。
     ⚠️ 原来这里挂的是 `hashchange` + 判断 `location.hash!=='#d'` 的**死代码** ——
        全站没有任何地方设置 `#d`，那段监听永远不会生效。已删除，统一走 popstate。 */
  window.addEventListener('popstate', function(){
    var m=HASH_RE.exec(location.hash||'');
    if(m){
      var p=personById(m[1]);
      if(p){ openDetail(p); }                            // 从历史回来 → 不 push
      else {
        // ⚠️ 这里必须也提示：用户手动把地址栏 hash 改成无效 id，浏览器**不会重新加载页面**，
        //    只会触发 popstate —— 若这里静默清掉 hash，用户看到的就是「什么都没发生」。
        try{ history.replaceState(null,'',bareUrl()); }catch(e){}
        closeDetail(true);
        notifyHashMiss(m[1]);
      }
    }else{
      closeDetail(true);
    }
  });
  document.addEventListener('keydown',function(e){
    if(e.key!=='Escape') return;
    // ⚠️ 交互冲突守卫：灯箱开着时按 Esc，viewer 自己已经先一步关掉灯箱了；
    //    这里若再往下走就会把整个详情页也一起关掉（用户会以为「一按 Esc 全没了」）。
    //    所以只要 viewer 还处于展示态就直接 return，把这次 Esc 让给灯箱。
    if(viewer && viewer.isShown) return;
    closeDetail();
  });

  /* ============ 解锁 / 登录 ============ */
  var unlockBtn=document.getElementById('unlockBtn');
  var pwModal=document.getElementById('pwModal');
  var pwInput=document.getElementById('pwInput');
  var pwErr=document.getElementById('pwErr');

  /* ---- 轻量 toast（右下角浮出，替代 alert；后续阶段会全面替换掉原生弹窗）---- */
  var toastEl=null, toastTimer=null;
  function notify(msg){
    if(!toastEl){
      toastEl=document.createElement('div');
      toastEl.className='toast';
      document.body.appendChild(toastEl);
    }
    toastEl.textContent=msg;
    toastEl.classList.add('show');
    if(toastTimer) clearTimeout(toastTimer);
    toastTimer=setTimeout(function(){ toastEl.classList.remove('show'); },2800);
  }

  function updateUnlockBtn(){
    if(key){
      unlockBtn.textContent='🔓 已解锁';
      unlockBtn.classList.add('on');
      unlockBtn.title='点击即「锁定」：隐藏全部私密内容（登录态保留；关掉标签页便彻底退出）';
    }else{
      unlockBtn.textContent='🔒 解锁';
      unlockBtn.classList.remove('on');
      unlockBtn.title='输入主密码，解锁私密内容';
    }
  }
  function closePw(){ pwModal.hidden=true; }

  /* ---- 锁定：把已解锁的内容全部收回去（不刷新页面、也不真登出）----
     语义由用户 2026-10-01 拍板：**只做「锁定」，不做「退出登录」**——
     「重新登录由关闭标签页就行」：密钥放在 sessionStorage，标签页一关自然失效。
     ⚠️ 执行顺序不能乱：必须先销毁灯箱 → 再 revoke blob URL。
        反过来会让还挂在页面上的 <img> 指向已释放的 blob，显示成破图。 */
  /** 解锁/锁定后刷新「当前打开的详情页」（若有）。
      ⚠️ 少了这一步就会出现：点私密块的上锁占位 → 输密码 → 解锁成功但**详情页纹丝不动**，
         私密块还挂在上锁占位上，用户以为解锁没生效（阶段 2 实测踩到）。
      · 解锁后：PD 里已并入私密内容 → 重渲染，上锁占位就地展开成正文/网格
      · 锁定后：私密人物已从 PD 剔除 → 找不到 → 关闭详情退回列表 */
  function refreshDetailIfOpen(){
    if(!curPerson) return;
    var np=PD.filter(function(x){ return x.id===curPerson.id; })[0];
    if(np) openDetail(np); else closeDetail();
  }

  function lockPrivate(){
    key=null;                                         // ① 内存里的解密密钥
    try{ MisakaAuth.forgetKey('main'); }catch(e){}    // ② sessionStorage 的密钥缓存（刷新也不会自动解锁）
    privItems=[];                                     // ③ 剔除内存里的私密人物
    PD=PD.filter(function(p){ return !p._priv; });
    destroyViewer();                                  // ④ 灯箱先拆（它可能正显示私密写真）
    Object.keys(privBlobCache).forEach(function(u){   // ⑤ 释放私密写真的 blob URL，不然一直占内存
      try{ URL.revokeObjectURL(privBlobCache[u]); }catch(e){}
    });
    privBlobCache={};
    privSignAt=0;                                     // ⑥ 签名时间戳失效：下次解锁必须重新签
    /* ⑦ 把**已解密到内存里**的私密记录明文也收回。
       `mergePrivate` 会把 noteCipher 解得的结果写在 item.privNote 上（纯内存），
       上面只剔除了 `_priv` 人物，**公开人物身上的 privNote 一直留着**。
       锁定的语义是「把私密内容收回去」，所以这里要一起清。 */
    PD.forEach(function(p){ delete p.privNote; delete p.privNoteErr; });
    privItems.forEach(function(p){ delete p.privNote; delete p.privNoteErr; });
    updateUnlockBtn();
    render();
    // ⑧ 视图收尾交给 refreshDetailIfOpen：看私密人物 → 已被剔除 → 退回列表；看公开人物 → 就地重渲染
    refreshDetailIfOpen();
    notify('已锁定：私密内容已隐藏（关掉标签页即彻底退出）');
  }

  /* 打开解锁弹窗 —— 工具条按钮、列表引导胶囊、详情页的上锁占位框都用它 */
  function openUnlock(){
    if(key) return;
    pwModal.hidden=false; pwErr.textContent=''; pwInput.value='';
    setTimeout(function(){ pwInput.focus(); },50);
  }
  unlockBtn.onclick=function(){
    if(key){ lockPrivate(); return; }                 // 已解锁 → 点它就是「锁定」
    openUnlock();
  };
  document.getElementById('unlockPill').onclick=openUnlock;
  document.getElementById('pwCancel').onclick=closePw;

  /* ---- noteCipher 的存取格式（踩过的坑）----
     ⚠️ 后端用 `typeof person.noteCipher === 'string'` 判断「要不要脱敏」，
        所以云端必须存**字符串**；但 MisakaSecrets.seal() 产出的是**对象**。
        写用 JSON.stringify、读用 JSON.parse，两边必须成对 —— 只改一边就是「永远解不开」。 */
  function sealToStr(k, text, kdfMeta){
    return MisakaSecrets.seal(k, text, kdfMeta).then(function(b){ return JSON.stringify(b); });
  }
  function openFromStr(k, s){
    var b=s;
    if(typeof b==='string'){
      try{ b=JSON.parse(b); }catch(e){ return Promise.reject(new Error('noteCipher 不是合法 JSON')); }
    }
    return MisakaSecrets.open(k, b);
  }

  /* ---- 私密人物插回列表的正确位置 ----
     后端 `priv` 块只存 `{id, blob}`，**没有位置信息** —— 而 `items.concat(priv)` 会把人丢到列表最末，
     用户实测反馈「隐藏后她跑到最底端去了」。这里靠两个线索还原：
       ① `_ord`：转私密那一刻的 index（跟着整条一起加密，后端不用改）
       ② 老数据没有 `_ord`：退化成「按 id 里的数字」猜（本模块 id 就是 p1…p74） */
  function orderKey(p){
    var n=Number(p && p._ord);
    if(Number.isFinite(n) && n>=0) return n;
    var d=parseInt(String((p&&p.id)||'').replace(/[^0-9]/g,''),10);
    return Number.isFinite(d) ? d-1 : 1e9;      // p2 → 1（0-based）
  }
  /** 把私密人物按 orderKey 插回公开列表（公开项用它们当前的 index 当键）。
      ⚠️ key 相同时**私密项要排前面**：隐藏 p2 后 items 变成 [p1,p3,p4…]，
         p2 的 key=1 会和 p3 的 key=1 撞上；p2 原本占的就是 index 1 这个位，必须先于 p3。
         少了这个 tie-break 会稳定地偏后一位（实测：期望 1、实际 2）。
         ⚠️ tie 是「小的排前面」—— 私密项 tie=0、公开项 tie=1，直接 `a.tie - b.tie` 就行。 */
  function mergeByOrder(items, privs){
    var tagged=items.map(function(p,i){ return { p:p, k:i, tie:1 }; })
      .concat(privs.map(function(p){ return { p:p, k:orderKey(p), tie:0 }; }));
    tagged.sort(function(a,b){
      if(a.k !== b.k) return a.k - b.k;
      return a.tie - b.tie;
    });
    return tagged.map(function(x){ return x.p; });
  }

  /** 解密并合并私密内容：priv 密文块 → 私密人物；noteCipher → 私密记录（存 privNote，绝不碰 note） */
  async function mergePrivate(full){
    var items=(full && Array.isArray(full.items)) ? full.items : [];
    var out=[];
    if(full && Array.isArray(full.priv)){
      for(var i=0;i<full.priv.length;i++){
        try{
          // ⚠️ 必须走 openFromStr：后端 `priv` 的 blob 存的是**字符串**（applyOps 校验 typeof==='string'），
          //    而 MisakaSecrets.open() 只吃对象 → 直接传字符串会 isBlob() 失败、**私密人物永远解不开**
          //    （和 noteCipher 同一个坑，只是历史上 priv 一直是空的所以没暴露）
          var it=await openFromStr(key, full.priv[i].blob);
          // 打内存标记：点「锁定」时要靠它把私密人物从 PD 里整体剔除。
          // ⚠️ 纯内存用，savePerson 提交前会 delete 掉，绝不写进云端。
          if(it){ it._priv=true; out.push(it); }
        }catch(e){}
      }
    }
    for(var j=0;j<items.length;j++){
      // ⚠️ 私密记录必须单独存进 privNote，**绝不能覆盖 note** ——
      //    以前这里写的是 `items[j].note = await open(...)`，把公开记录直接顶掉了（复盘问题 4）。
      if(items[j].noteCipher){
        try{ items[j].privNote=await openFromStr(key, items[j].noteCipher); }
        catch(e){ items[j].privNoteErr=true; }   // 解密失败单独标记，不拖垮其它块
      }
    }
    privItems=out;
    PD=mergeByOrder(validItems(items), out);   // 按原位置插回，别一律 append 到末尾（顺手边界净化）
    ensureTaglines(PD);               // 🔴 PD 刚被服务端对象整批替换 → 必须重编占位简介（见 ensureTaglines 注释）
    // 热度计数也要跟着换：匿名响应的 views/likes 里**不含私密人物**（后端刻意过滤，
    // 否则光看 key 就能推断出「藏着某个人还被点了 37 次」）；解锁后这份才包含他们。
    // 少了这一步，解锁后私密人物的热度恒为 0，会沉到同层最末 —— 与用户「私密人物照常参与排位」的要求冲突。
    if(full){
      CLOUD.views = (full.views && typeof full.views==='object') ? full.views : {};
      CLOUD.likes = (full.likes && typeof full.likes==='object') ? full.likes : {};
      // 顺手把 rev 也同步过来 —— 编辑面板保存时要拿「打开那一刻的 rev」做乐观并发检查（见 saveEditor）
      CLOUD.rev = (full.rev !== undefined && full.rev !== null) ? Number(full.rev) : CLOUD.rev;
    }
  }

  async function doUnlock(){
    var pwd=pwInput.value;
    if(!pwd){ pwErr.textContent='请输入密码'; return; }
    pwErr.textContent='正在解锁…';
    try{
      await MisakaAuth.login(pwd);                       // ① 校验主密码 → token（存 localStorage）
      key=await MisakaAuth.unlock('main', pwd, SALT, ITER); // ② 派生密钥（存 sessionStorage，刷新免密）
      var full=await MisakaAuth.request('/people/list'); // ③ 带 token 重拉：这时才拿得到 priv 密文块
      await mergePrivate(full);
      await signPrivatePhotos(true);                     // ④ 私密写真换签名链接（/people/list 只给 path，不给 url）
      closePw(); updateUnlockBtn(); render();
      refreshDetailIfOpen();                             // ⑤ 正停在详情页就地展开私密块，否则上锁占位不会消失
      retryPendingHash();                                // ⑥ 之前打不开的深链（多半是私密人物）再试一次
    }catch(e){ pwErr.textContent='解锁失败：'+(e&&e.message?e.message:e); }
  }
  document.getElementById('pwOk').onclick=doUnlock;
  pwInput.addEventListener('keydown',function(e){ if(e.key==='Enter') doUnlock(); });
  /* ⚠️ 必须用 capture + stopPropagation。
     全局那个 Escape（关详情页）注册得**更早**、走冒泡阶段 —— 不加这一步，
     在详情页点私密占位框弹出解锁框、按 Esc 时，两个监听器都会跑：
     弹窗关了，**整个详情页也被一起关掉**（用户以为只是关了个弹窗）。
     编辑面板 / 上传面板都是这么挡的，只有这里漏了。 */
  document.addEventListener('keydown',function(e){
    if(e.key!=='Escape' || pwModal.hidden) return;
    e.stopPropagation();
    closePw();
  }, true);

  /* 已有 token 且密钥还在缓存 → 自动免密解锁（刷新页面 / 同标签页二次打开） */
  (async function autoUnlock(){
    if(!MisakaAuth.isLoggedIn()){ updateUnlockBtn(); return; }
    try{
      var cached=await MisakaAuth.cachedKey('main', SALT, ITER);
      if(!cached){ updateUnlockBtn(); return; }
      key=cached;
      var full=await MisakaAuth.request('/people/list');
      await mergePrivate(full);
      await signPrivatePhotos(true);                     // 私密写真签名链接必须重签（10 分钟过期）
      updateUnlockBtn(); render();
      refreshDetailIfOpen();                             // 刷新后自动免密解锁时，同样要把详情页的私密块展开
      retryPendingHash();                                // 免密解锁场景同样要补开深链
    }catch(e){ updateUnlockBtn(); }
  })();

  /* ============ 上传 / 编辑 / 写回 ============ */
  function randomId(){ return Math.random().toString(36).slice(2,10); }
  function putBytes(cred, bytes){
    return new Promise(function(resolve, reject){
      var xhr=new XMLHttpRequest();
      xhr.open('PUT', cred.uploadUrl, true);
      xhr.setRequestHeader('Signature', cred.authorization);
      if(cred.token) xhr.setRequestHeader('x-cos-security-token', cred.token);
      if(cred.cosFileId) xhr.setRequestHeader('x-cos-meta-fileid', cred.cosFileId);
      xhr.setRequestHeader('authorization', cred.authorization);
      xhr.setRequestHeader('key', encodeURIComponent(cred.cloudPath));
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.onload=function(){ if(xhr.status>=200 && xhr.status<300) resolve(); else reject(new Error('HTTP '+xhr.status)); };
      xhr.onerror=function(){ reject(new Error('网络错误（可能是跨域被拒）')); };
      xhr.send(bytes);
    });
  }
  /* ============ 写回前的字段清洗（2026-10-01 数据事故修复，别删） ============
     ⚠️ `pub` op 是「整条覆盖、不合并字段」——服务端发什么就存什么。
     而后端下发的公开写真只有 url（带签名的临时链接）、没有 path；把内存对象原样回传，
     就会把 path 抹掉，下次读取时后端 `if(!ph.path) return` 静默丢弃 → 照片「消失」。
     2026-10-01 有位人物上传后原有 3 张照片消失就是这么来的（详见 _tools/_people-review.md，那里才写具体是谁）。
     所以提交前必须：
       ① 只留持久化字段（path / w / h / label / priv）——**绝不把临时签名 url 写进库**
       ② 老数据兜底：没有 path 时，从签名 url 里把桶内对象键剥出来（pathFromUrl）
       ③ 两样都拿不到 → 整条丢弃；宁可少一张，也不要往库里写垃圾 */
  function pathFromUrl(u){
    var s=String(u||'');
    var q=s.indexOf('?');       if(q>=0) s=s.slice(0,q);            // 去掉 ?sign=…&t=…
    var p=s.indexOf('://');     if(p>=0) s=s.slice(p+3);            // 去掉协议
    var slash=s.indexOf('/');   if(slash>=0) s=s.slice(slash+1);    // 去掉域名 → people/pub/…
    return (s.indexOf('people/')===0) ? s : '';                     // 只认本模块前缀，防误判
  }
  function cleanPhotos(list){
    var out=[];
    (Array.isArray(list)?list:[]).forEach(function(ph){
      if(!ph) return;
      var src=(typeof ph==='string') ? { path:ph } : ph;   // 兼容老的单字符串写法
      var c={};
      c.path = src.path ? String(src.path) : pathFromUrl(src.url);
      if(!c.path) return;                                  // ③ 拿不到路径就不写
      if(Number(src.w)) c.w=Number(src.w);
      if(Number(src.h)) c.h=Number(src.h);
      if(src.label) c.label=src.label;
      if(src.priv) c.priv=true;
      // ⚠️ 缩略图路径必须保留 —— 少这一行，保存一次就把 thumbPath 抹掉了，
      //    缩略图白传（和当年 `path` 被抹掉是同一类事故）
      if(src.thumbPath) c.thumbPath=String(src.thumbPath);
      out.push(c);
    });
    return out;
  }
  /* ---- 提交前的统一清洗：剥掉所有「派生 / 内存」字段，只留真正的持久化字段 ----
     🔴🔴 漏一个就是真事故，务必逐个核对：
        · `privNote`      = 解密出来的**私密记录明文**
        · `privNoteErr`   = 解密失败标记
        · `hasPrivNote`   = 后端下发的脱敏标记
        · `privPhotoCount`= 后端下发的私密写真计数
        · `_priv`         = 私密人物的内存标记
        · `type`          = 后端写入时自动补的数据集 key
     2026-10-01 真实事故：`saveNote` 只在「编辑私密记录」分支里 delete privNote，
     于是「先看私密记录、再编辑公开记录」就把 privNote 明文带进了云端，
     后端不认识这个字段 → 当作普通字段下发给所有访客 → **私密记录公开泄漏**。
     教训：清洗必须**无条件、全覆盖**，绝不能依赖调用方记得删。 */
  /* 提交前必须剥掉的「派生/内存」字段。
     ⚠️ `_ord` 一定要在里面：它是「隐藏某人那一刻的列表下标」，只在内存里有意义。
        少了它，「👁 恢复显示」时 cleanItem 会把它**原样写进公开条目**，
        后端又原样下发给访客（内部字段外泄 + 数据污染），
        而且下次再隐藏时 orderKey 会优先读到这个陈旧值 → 插回错误位置。
     ⚠️ commitItem 的 priv 分支是在 cleanItem **之后**才补 `_ord` 的，所以剥掉不影响它。 */
  var DERIVED_FIELDS = ['privNote','privNoteErr','hasPrivNote','privPhotoCount','_priv','type','_taglineAuto','_ord'];
  function cleanItem(person){
    var item=Object.assign({}, person);
    DERIVED_FIELDS.forEach(function(k){ delete item[k]; });
    item.photos=cleanPhotos(person.photos);
    return item;
  }

  /** 统一提交一组 op（带 rev 乐观锁）。所有写路径都走它，避免各写一份 rev 拉取逻辑。 */
  /* 提交一组 op。
     baseRev 省略 → 写前重新拉一次 rev（**顺序操作**走这条，永远撞不到锁，单用户无感）
     baseRev 传入 → 用调用方持有的 rev（**编辑面板**走这条：它代表"用户打开面板时看到的那份数据"，
                    期间若别的标签页/设备改过，云端 rev 会变 → 这里就会被后端 409 拦下，
                    而不是像以前那样静默把人家的修改覆盖掉）
     ⚠️ 注意「自己的操作」不算别人改过：编辑面板里上传/删图/拖拽都会 refreshAll，
        而 refreshAll 的 repoint() 会把 edCtx.rev 一起刷新（见那里），所以不会误拦。 */
  async function opsCommit(ops, baseRev){
    var rev;
    if(baseRev === undefined || baseRev === null){
      var cur=await MisakaAuth.request('/people/list');
      rev = cur.rev||0;
      CLOUD.rev = Number(rev);
    }else{
      rev = Number(baseRev);
    }
    var r=await MisakaAuth.request('/people/ops', { method:'POST',
      body:{ type:'people', ops:ops, rev: rev } });
    if(!r || !r.ok) throw new Error((r && r.msg) || '保存失败');
    if(r.rev !== undefined) CLOUD.rev = Number(r.rev);   // 写成功后自己的 rev 也推进了
    // 🔴 必须清清单缓存：缓存里存着**写之前**的 rev 与数据。留着它 → 下次进页面读到的
    //    是旧 rev，编辑面板拿它提交会被后端 409 拦下（用户看到「保存失败：云端数据已变化」，
    //    实际只是自己的旧缓存）。清掉最干脆，代价只是下次访问多一次请求。
    dropListCache();
    return r;
  }

  /* 保存「一个人的整条数据」—— **必须区分公开人物与私密人物**：
       · 公开人物 → `pub` op（整条覆盖 items 里那一条）
       · 私密人物 → `priv` op（**重新密封进 priv 密文块**）
     🔴 这里踩过一个真实的隐私 bug：原来 savePerson / saveEditor 都写死走 `pub`，
        而 cleanItem 会把 `_priv` 这个内存标记剥掉 → 后端 applyOps 遇到 items 里没有的 id 就 push
        → **解锁后编辑一个私密人物再保存，她会被加回公开列表、重新对访客可见**
        （而且 priv 里还留着一份，变成两份重复数据）。
     顺手带一个 `pubdel`：万一 items 里已经存在同名残留（旧 bug 造成的），一并清掉，等于自愈。
     ⚠️ 以后凡是保存人物的地方，一律走这个函数，别再各写各的 `{k:'pub'}`。 */
  async function commitItem(person, item, baseRev){
    if(person && person._priv){
      var toSeal=Object.assign({}, item);
      toSeal._ord = orderKey(person);        // 保住「解锁后插回原位置」用的下标
      var blob=await MisakaSecrets.seal(key, toSeal);
      await opsCommit([
        { k:'priv', id: person.id, blob: JSON.stringify(blob) },
        { k:'pubdel', id: person.id }
      ], baseRev);
    }else{
      await opsCommit([{ k:'pub', item: item }], baseRev);
    }
  }

  async function savePerson(person){
    // ⚠️ 必须已解锁（有密钥），不能只看 isLoggedIn()：
    //    未解锁时后端不下发私密写真的路径，内存里的 photos 只有公开那几张，
    //    而 `pub` 是整条覆盖 → 一旦保存就把私密写真条目抹掉（文件还在，清单没了）。
    //    这条与媒体库的既定约定一致：「未解锁禁止提交上云」。
    if(!key) throw new Error('请先点右上角「🔒 解锁」再保存（未解锁时看不到私密写真，整条覆盖会把它们弄丢）');
    await commitItem(person, cleanItem(person));
  }

  /** 人物级「一键转私密 / 转回公开」。
      ⚠️ 必须**成对发两个 op** —— 后端 applyOps 里 priv / pubdel 是彼此独立的动作：
        · 转私密：`priv(id, 加密整条)` + `pubdel(id)`  → 从公开列表消失
        · 转公开：`pub(整条)` + `privdel(id)`          → 回到公开列表
      转私密时是**整条加密**（含 photos），所以必须已解锁拿得到密钥。 */
  async function togglePersonPrivacy(person){
    if(!key){ openUnlock(); return; }
    var isPriv=!!person._priv;
    if(isPriv){
      if(!window.confirm('把「'+person.name+'」恢复显示？\n\n恢复后访客重新能看到这个人、能点进详情。')) return;
    }else{
      if(!window.confirm('把「'+person.name+'」隐藏起来？\n\n'+
        '· 这个人会从访客列表里彻底消失（连名字都不露出）\n'+
        '· 只有你解锁后才看得到，能正常点进详情\n'+
        '· 已上传的公开写真文件仍在云存储里（后端没有删除路由），只是入口不再公开\n\n'+
        '（随时可以再点「恢复显示」放出来）')) return;
    }
    try{
      /* ⚠️ 按 id 去**当前的 PD** 里重新定位。
         `person` 可能是编辑面板打开那一刻的旧对象引用；面板里做过任何照片操作
         （删 / 拖 / 传）都会 refreshAll 重建整个 PD —— 此时 `PD.indexOf(旧对象)` = -1，
         `_ord` 会退化成 PD.length（最大），隐藏的人解锁后就被插到列表最末。
         （refreshAll 现在也会重指 edCtx.person，这里是第二道保险：直接按 id 找。） */
      var cur=PD.filter(function(x){ return x.id===person.id; })[0] || person;
      if(isPriv){
        await opsCommit([
          { k:'pub', item: cleanItem(cur) },
          { k:'privdel', id: cur.id }
        ]);
        notify('「'+cur.name+'」已转回公开');
      }else{
        // 记下「转私密那一刻的位置」，解锁后合并时才能插回原处（跟着整条一起加密，后端不用改）
        var at=PD.indexOf(cur);
        var toSeal=cleanItem(cur);
        toSeal._ord = at>=0 ? at : PD.length;
        var blob=await MisakaSecrets.seal(key, toSeal);
        await opsCommit([
          { k:'priv', id: cur.id, blob: JSON.stringify(blob) },
          { k:'pubdel', id: cur.id }
        ]);
        notify('「'+cur.name+'」已隐藏（访客看不到；解锁后一切照常）');
      }
      closeEditor();
      await refreshAll();
      var np=PD.filter(function(x){ return x.id===person.id; })[0];
      if(np) openDetail(np); else closeDetail();     // 转私密后如果在未锁定状态仍能看到（内存里有）
      syncDbBack();
    }catch(e){ notify('转换失败：'+((e&&e.message)||e)); }
  }

  /** 重拉云端并整页刷新。
      保存后用一次是必须的：新写的写真内存里只有 path，界面要显示得靠服务端签名的 url。 */
  async function refreshAll(){
    var full=await MisakaAuth.request('/people/list');
    await mergePrivate(full);
    if(key) await signPrivatePhotos(true);
    /* 🔴 重建 PD 之后，必须把「还持有旧对象引用」的地方重新指向新对象。
       `mergePrivate` 拿服务端对象**整批替换** PD，旧引用就此脱钩 ——
       编辑面板的 `edCtx.person`、上传面板的 `upCtx.person` 都会变成"幽灵"：
         · 对它们再 savePerson 会写回一份过期数据
         · `PD.indexOf(旧对象)` 恒为 -1 → 隐藏人物时算出的 `_ord` 退化成"最大" → 插回列表最末
       面板里的**未保存文字在 DOM 里**，所以换掉模型引用不会丢用户输入。 */
    function repoint(ctx, key){
      if(!ctx || !ctx.person) return;
      var fresh=PD.filter(function(x){ return x.id===ctx.person.id; })[0];
      if(fresh){
        // 保住只存在于内存里的派生值，别被服务端对象冲掉
        if(ctx.person.privNote!==undefined && fresh.privNote===undefined) fresh.privNote=ctx.person.privNote;
        if(ctx.person._priv) fresh._priv=ctx.person._priv;
        ctx.person=fresh;
      }
      /* 把自己的操作造成的 rev 变化同步进来（上传照片 / 删图 / 拖拽排序都会 refreshAll）。
         否则「在面板里传了张图再保存」会被自己的旧 rev 拦成 409 —— 那是最容易误伤用户的一条。 */
      if(ctx.rev !== undefined) ctx.rev = Number(CLOUD.rev) || ctx.rev;
    }
    repoint(edCtx);
    repoint(upCtx);
    render();
    if(curPerson){                                  // 详情页开着 → 也换成新对象，别抱着旧的
      var f2=PD.filter(function(x){ return x.id===curPerson.id; })[0];
      if(f2) curPerson=f2;
    }
  }

  /** 上传一张写真到当前人物：isPriv=true 真加密进 priv/，false 混淆进 pub/
      同时存一张 **400px 缩略图**（`<name>.t.bin`）—— 列表/头像/写真网格只用它，体积约为原图的 1/6。
      ⚠️ 图片是混淆/加密字节，**不能在服务端缩**（会破坏头），所以缩略图必须在上传时由浏览器生成。
      ⚠️ 原图本身 ≤400px 时 processUpload 会原样返回同一份，此时不重复上传（photo 里也就没有 thumbPath）。 */
  /* 公开写真的序号：取「现有路径里出现过的最大序号 + 1」，**只增不减**。
     ⚠️ 原来用的是 `person.photos.length + 1`，它会**静默丢照片**，两个原因：
       ① 上传是 2 个 worker 并发的（UP_CONC），两个 worker 同时读到同一个 length
          → 算出**同一个文件名** → 后传的覆盖先传的；但两条结果都还被 push 进 photos
          → 清单里两条记录指向同一个文件。（实测：某人物 43 条清单只指向 34 个文件，丢了 9 张）
       ② 删掉**中间**某张后 length 会变小 → 下次算出的序号会**覆盖一个还在用的文件**。
     所以起点改成「最大序号 + 1」：只增不减，删中间也不会追上去撞。 */
  function nextPubSeq(person){
    var max=0;
    ((person&&person.photos)||[]).forEach(function(ph){
      var m=/^(\d+)/.exec(String((ph&&ph.path)||'').split('/').pop()||'');
      if(m){ var n=parseInt(m[1],10); if(n>max) max=n; }
    });
    return max+1;
  }
  /* 一次上传会话里的序号分配器。序号本身在批次内自增（这样人工看存储桶仍是有序的），
     但**还要再加 4 位随机后缀** —— 因为两个 worker 完全可能在同一微秒取到同一个序号，
     有了后缀它们落到存储上就是两个不同文件，**永远不会互相覆盖**。 */
  function nextPubBase(){
    var n = (upCtx && typeof upCtx.seq==='number') ? upCtx.seq++
                                                  : nextPubSeq(upCtx && upCtx.person);
    return String(n).padStart(3,'0')+'-'+randomId().slice(0,4);
  }

  async function uploadOne(person, file, isPriv){
    var pk = isPriv ? key : null;
    if(isPriv && !pk) throw new Error('私密写真需要先解锁');
    var p = await MisakaPhotoProtect.processUpload(file, pk, isPriv);
    var base = isPriv ? randomId() : nextPubBase();
    var scope = isPriv ? 'priv' : 'pub';

    var cred = await MisakaAuth.request('/people/uploadurl', { method:'POST', body:{ name: person.id+'/'+base+'.bin', scope:scope, size:p.main.length } });
    if(!cred || !cred.ok) throw new Error((cred && cred.msg) || '上传凭证失败');
    await putBytes(cred, p.main);
    var ph = { path: cred.cloudPath, w: p.w, h: p.h };
    if(isPriv) ph.priv=true;

    if(p.thumb && p.thumb.length !== p.main.length){
      try{
        var tc = await MisakaAuth.request('/people/uploadurl', { method:'POST', body:{ name: person.id+'/'+base+'.t.bin', scope:scope, size:p.thumb.length } });
        if(tc && tc.ok){ await putBytes(tc, p.thumb); ph.thumbPath = tc.cloudPath; }
      }catch(e){ /* 缩略图失败不影响主图：显示时会自动回退到原图 */ }
    }
    return ph;
  }

  /* ============================================================
     上传面板（需求 D）—— 替代原来的「隐式原生 input + confirm 二选一」
     · 拖拽 / 点选多文件 → 本地缩略图预览 → 整批选公私 → 2 路并发 → 逐张状态可重试
     · 🔴 关面板前必须把「已成功」的落库：文件已经进桶了，清单里没有 = 孤儿文件
     ============================================================ */
  var UP_MAX_BATCH=20;                        // 单批张数上限
  var UP_MAX_BYTES=20*1024*1024;              // 单张上限（与后端 PEOPLE_MAX_UPLOAD 一致）
  var UP_CONC=2;                              // 并发路数（对存储限流友好）
  var upEl=null, upCtx=null, upBusy=false;
  var upQueue=[];                             // [{file,objUrl,status,err}]  status: wait|doing|ok|fail
  var upPriv=false;                           // 整批的公开/私密选择

  function fmtSize(n){
    if(n<1024) return n+' B';
    if(n<1048576) return (n/1024).toFixed(0)+' KB';
    return (n/1048576).toFixed(1)+' MB';
  }
  function buildUploader(){
    if(upEl) return upEl;
    upEl=document.createElement('div');
    upEl.className='up-modal'; upEl.hidden=true;
    upEl.innerHTML=
      '<div class="up-card" role="dialog" aria-modal="true">'+
        '<div class="up-head"><h3 class="up-title">上传写真</h3><span class="up-who"></span></div>'+
        '<div class="up-seg">'+
          '<button type="button" class="up-tab" data-priv="0">🌐 公开</button>'+
          '<button type="button" class="up-tab" data-priv="1">🔒 私密</button>'+
          '<span class="up-segnote"></span>'+
        '</div>'+
        '<p class="up-desc"></p>'+
        '<div class="up-drop">'+
          '<input type="file" class="up-file" accept="image/*" multiple hidden>'+
          '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" '+
            'stroke-linecap="round" stroke-linejoin="round"><path d="M12 16V4"/><path d="M7 9l5-5 5 5"/>'+
            '<path d="M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16"/></svg>'+
          '<div class="up-droptxt">拖拽图片到这里，或 <button type="button" class="up-pick">点击选择</button></div>'+
          '<div class="up-limit">单批最多 '+UP_MAX_BATCH+' 张 · 单张不超过 20 MB</div>'+
        '</div>'+
        '<div class="up-list"></div>'+
        '<div class="up-foot"><span class="up-stat"></span><span class="up-sp"></span>'+
          '<button type="button" class="chip up-close">关闭</button>'+
          '<button type="button" class="chip up-go">开始上传</button></div>'+
      '</div>';
    document.body.appendChild(upEl);

    var file=upEl.querySelector('.up-file');
    var drop=upEl.querySelector('.up-drop');
    upEl.querySelector('.up-pick').onclick=function(e){ e.stopPropagation(); file.click(); };
    drop.onclick=function(){ file.click(); };
    file.onchange=function(){ addUpFiles(file.files); file.value=''; };
    ['dragenter','dragover'].forEach(function(ev){
      drop.addEventListener(ev,function(e){ e.preventDefault(); drop.classList.add('over'); });
    });
    ['dragleave','drop'].forEach(function(ev){
      drop.addEventListener(ev,function(e){ e.preventDefault(); drop.classList.remove('over'); });
    });
    drop.addEventListener('drop',function(e){
      if(e.dataTransfer && e.dataTransfer.files) addUpFiles(e.dataTransfer.files);
    });
    Array.prototype.forEach.call(upEl.querySelectorAll('.up-tab'),function(b){
      b.onclick=function(){
        /* 🔴 上传进行中禁止切换公开/私密。
           否则同一批会被拆成两种 scope —— 最危险的是「私密 → 公开」这个方向：
           本该 AES 加密的图会被当成公开图（只加头混淆）写进 people/pub/，
           photos 里也不带 priv 标记，**访客能直接看到**。 */
        if(upBusy){ notify('正在上传中，不能切换公开 / 私密（否则同一批会混进两种类型）'); return; }
        if(b.getAttribute('data-priv')==='1' && !key){ openUnlock(); return; }
        upPriv = b.getAttribute('data-priv')==='1';
        syncUpSeg();
      };
    });
    upEl.querySelector('.up-go').onclick=startUpload;
    upEl.querySelector('.up-close').onclick=closeUploader;
    upEl.addEventListener('click',function(e){ if(e.target===upEl) closeUploader(); });
    document.addEventListener('keydown',function(e){
      if(e.key==='Escape' && upEl && !upEl.hidden){ e.stopPropagation(); closeUploader(); }
    },true);
    return upEl;
  }
  function syncUpSeg(){
    if(!upEl) return;
    Array.prototype.forEach.call(upEl.querySelectorAll('.up-tab'),function(b){
      b.classList.toggle('on', (b.getAttribute('data-priv')==='1')===upPriv);
      b.disabled = !!upBusy;     // 上传中禁止切换（真正防线是 startUpload 里的 batchPriv）
    });
    var ptab=upEl.querySelector('.up-tab[data-priv="1"]');
    ptab.classList.toggle('dis', !key);
    upEl.querySelector('.up-segnote').textContent = key ? '' : '（私密需先解锁）';
    upEl.querySelector('.up-desc').textContent = upPriv
      ? '这批图片会 AES 加密后上传，只有解锁后才看得到。'
      : '这批图片访客都能看到（加了头混淆，防图床审核）。';
  }
  function addUpFiles(fileList){
    if(!upCtx) return;
    var files=Array.prototype.slice.call(fileList||[]);
    var bad=[];
    files.forEach(function(f){
      if(upQueue.length>=UP_MAX_BATCH){ bad.push('超过单批 '+UP_MAX_BATCH+' 张，已忽略多余的'); return; }
      if(!/^image\//.test(f.type||'')){ bad.push(f.name+' 不是图片'); return; }
      if(f.size>UP_MAX_BYTES){ bad.push(f.name+' 有 '+fmtSize(f.size)+'，超过 20 MB'); return; }
      upQueue.push({ file:f, objUrl:URL.createObjectURL(f), status:'wait', err:'' });
    });
    renderUpList();
    if(bad.length) notify(bad.slice(0,2).join('；')+(bad.length>2?(' 等 '+bad.length+' 项'):''));
  }
  function renderUpList(){
    if(!upEl) return;
    var box=upEl.querySelector('.up-list');
    box.innerHTML='';
    box.hidden = upQueue.length===0;
    upQueue.forEach(function(it,i){
      var row=document.createElement('div'); row.className='up-item is-'+it.status;
      var im=document.createElement('img'); im.src=it.objUrl; im.alt='';
      row.appendChild(im);
      var meta=document.createElement('div'); meta.className='up-meta';
      var nm=document.createElement('div'); nm.className='up-name'; nm.textContent=it.file.name;
      var sz=document.createElement('div'); sz.className='up-size'; sz.textContent=fmtSize(it.file.size);
      meta.appendChild(nm); meta.appendChild(sz);
      if(it.err){ var er=document.createElement('div'); er.className='up-err'; er.textContent=it.err; meta.appendChild(er); }
      row.appendChild(meta);
      var st=document.createElement('span'); st.className='up-st';
      st.textContent = it.status==='wait' ? '待上传' : it.status==='doing' ? '上传中…'
                     : it.status==='ok' ? '✓ 完成' : '✗ 失败';
      row.appendChild(st);
      var acts=document.createElement('div'); acts.className='up-acts';
      if(it.status==='fail'){
        var rb=document.createElement('button'); rb.type='button'; rb.className='chip'; rb.textContent='重试';
        rb.onclick=function(){
          it.status='wait'; it.err=''; renderUpList();
          /* ⚠️ 上传中调 startUpload 会被 `upBusy` 直接挡回去，但状态已经被改成 wait 了，
             而本轮 worker 的共享 cursor 很可能已越过这一项 → 它会永远卡在「待上传」。
             所以上传中先挂标记，等本轮结束自动补跑（见 startUpload 末尾）。 */
          if(upBusy){ if(upCtx) upCtx.needRestart=true; }
          else startUpload();
        };
        acts.appendChild(rb);
      }
      if(it.status!=='doing'){
        var db=document.createElement('button'); db.type='button'; db.className='chip'; db.textContent='移除';
        db.onclick=function(){
          if(it.objUrl) try{ URL.revokeObjectURL(it.objUrl); }catch(e){}
          upQueue.splice(i,1); renderUpList();
        };
        acts.appendChild(db);
      }
      row.appendChild(acts);
      box.appendChild(row);
    });
    updateUpStat();
  }
  function updateUpStat(){
    if(!upEl) return;
    var ok=0,fail=0,pend=0;
    upQueue.forEach(function(x){
      if(x.status==='ok') ok++; else if(x.status==='fail') fail++; else pend++;
    });
    upEl.querySelector('.up-stat').textContent = upQueue.length
      ? ('共 '+upQueue.length+' 张 · 完成 '+ok+(fail?(' · 失败 '+fail):'')+(pend?(' · 待传 '+pend):'')) : '';
    var go=upEl.querySelector('.up-go');
    go.disabled = upBusy || pend===0;
    go.textContent = upBusy ? '上传中…' : (fail && !pend ? '重试失败项' : '开始上传');
    upEl.querySelector('.up-close').textContent = upBusy ? '上传中…' : '关闭';
    /* 🔴 必须在这里重算 tab 的 disabled。
       `b.disabled = !!upBusy` 原来只写在 syncUpSeg() 里，而 syncUpSeg() 只在
       「建面板 / 切 tab / 打开面板」时被调 —— 上传开始与结束时**都没人再算一次**，
       于是那个 disabled 从建面板那一刻起就再没更新过：**上传中按钮看起来仍然可点**。
       真正防线是 batchPriv + 点击时的 upBusy 早返回，所以功能是安全的；
       但这层"禁用"是给用户的**可见约束**，失效会让人以为能切、点了才被拒（2026-10-02 由 `_c10` 断言发现）。
       renderUpList() 末尾必走这里，所以放这儿能覆盖 upBusy 的每一次翻转。 */
    syncUpSeg();
  }
  async function startUpload(){
    if(!upCtx || upBusy) return;
    var todo=upQueue.filter(function(x){ return x.status==='wait'; });
    if(!todo.length) return;
    if(upPriv && !key){ openUnlock(); return; }
    /* 🔴 批次一开始就把「公开还是私密」定死，worker 全程用这个副本。
       原来每张都去读全局 `upPriv` —— 只要上传途中有任何路径改了它（比如切 tab），
       同一批就会被拆成两种 scope；「私密 → 公开」那个方向还会把该加密的图变成公开明文。
       tab 那边虽然也加了守卫，但**这里是真正的防线**：不改 `upPriv` 就影响不到这一批。 */
    var batchPriv = upPriv;
    upBusy=true; renderUpList();
    var cursor=0;
    // 序号分配器：开 worker **之前**定一次起点（现有最大序号 + 1），之后批次内自增。
    // ⚠️ 必须在 spawn 之前算好 —— 放进去算就又是「几个 worker 各算各的」，等于没修。
    if(typeof upCtx.seq!=='number') upCtx.seq = nextPubSeq(upCtx.person);
    async function worker(){
      for(;;){
        var it=null;
        while(cursor<upQueue.length){
          if(upQueue[cursor].status==='wait'){ it=upQueue[cursor]; break; }
          cursor++;
        }
        if(!it) return;
        it.status='doing'; renderUpList();
        try{
          var ph=await uploadOne(upCtx.person, it.file, batchPriv);
          upCtx.person.photos = upCtx.person.photos || [];
          upCtx.person.photos.push(ph);
          upCtx.dirty=true;
          it.status='ok';
        }catch(e){ it.status='fail'; it.err=(e&&e.message)||'上传失败'; }
        renderUpList();
      }
    }
    var n=Math.min(UP_CONC, todo.length);
    var ws=[]; for(var i=0;i<n;i++) ws.push(worker());
    await Promise.all(ws);
    upBusy=false;
    renderUpList();
    // 上传期间有人点了「重试」→ 那次请求被 upBusy 挡回去了，这里补跑（先清标记，避免递归）
    if(upCtx && upCtx.needRestart){ upCtx.needRestart=false; setTimeout(function(){ startUpload(); },0); }
    if(upCtx && upCtx.dirty) await flushUpload();
  }
  /** 把已成功的写真落库。失败必须明确告知 —— 静默吞掉就是「传了但看不到」 */
  async function flushUpload(){
    if(!upCtx || !upCtx.dirty) return true;
    try{
      await savePerson(upCtx.person);
      upCtx.dirty=false;
      return true;
    }catch(e){
      notify('图片已传到云存储，但清单保存失败：'+((e&&e.message)||e)+'（未保存的照片不会显示，请重试）');
      return false;
    }
  }
  async function closeUploader(){
    if(upBusy){ notify('正在上传，等这批传完再关'); return; }
    if(upCtx && upCtx.dirty){
      var okFlush=await flushUpload();
      if(!okFlush && !window.confirm('有照片还没写进清单，现在关掉会看不到它们。仍要关闭？')) return;
    }
    var p=upCtx && upCtx.person;
    upQueue.forEach(function(it){ if(it.objUrl) try{ URL.revokeObjectURL(it.objUrl); }catch(e){} });
    upQueue=[]; upCtx=null; upBusy=false;
    if(upEl) upEl.hidden=true;
    if(p && p.id){
      // 重拉再刷新详情：新图写回的是 path，要服务端重新签的 url 才显示得出来
      await refreshAll();
      var fresh=PD.filter(function(x){ return x.id===p.id; })[0];
      if(fresh && curPerson) openDetail(fresh);
    }
  }
  /** 打开上传面板。⚠️ 要求已解锁：未解锁时 photos 视图不完整，保存会把私密写真条目抹掉 */
  function pickAndUpload(person){
    if(!key){ openUnlock(); return; }
    var el=buildUploader();
    upCtx={ person:person, dirty:false };
    upQueue=[]; upPriv=false; upBusy=false;
    el.querySelector('.up-who').textContent = person.name || '';
    syncUpSeg();
    renderUpList();
    el.hidden=false;
  }

  /* editNote 已废弃 —— 记录编辑统一走 openEditor()（大编辑面板）。
     原实现用原生 prompt()，单行小框写不了长文，是用户反馈的问题 3。 */

  /* ============ 主题 ============ */
  var root=document.documentElement, tb=document.getElementById('tb');
  function setT(t){ root.dataset.theme=t; tb.textContent=t==='dark'?'切换浅色':'切换深色'; }
  try{ var s=localStorage.getItem('peopleTheme'); if(s) setT(s); }catch(e){}
  tb.onclick=function(){ var t=root.dataset.theme==='dark'?'light':'dark'; setT(t);
    try{localStorage.setItem('peopleTheme',t)}catch(e){} };

  /* ============ 宽窄视图切换 ============
     窄：一排 6 个 + 3:4 竖框（适合竖图）；宽：一排 3 个 + 4:3 横框（适合横图）。
     动机是站内横图/竖图混排 —— 同一个框比例必然委屈一半的图，索性给两套比例让用户自己挑。
     偏好存 localStorage。 */
  (function initViewToggle(){
    var g=document.getElementById('grid'), btn=document.getElementById('viewBtn');
    if(!g || !btn) return;
    var wide=false;
    try{ wide = localStorage.getItem('peopleView')==='wide'; }catch(e){}
    /* 只给「视口内 + 前后各一屏」的卡片挂过渡类。
       74 个卡片全挂会把切换帧率从 145 打到 28（实测），而这些屏幕外的卡片本来也看不到过渡。
       ⚠️ 不要用 content-visibility:auto 来省这个 —— 它会让视口外卡片的内容跳过渲染，
          里面的 <img> 对 IntersectionObserver 不可见 → 懒加载整个失效（实测只剩 3 张图会加载）。 */
    function markAnim(){
      var vh=window.innerHeight;
      Array.prototype.forEach.call(g.querySelectorAll('.card'), function(c){
        var r=c.getBoundingClientRect();
        c.classList.toggle('anim', r.bottom > -vh && r.top < vh*2);
      });
    }
    function clearAnim(){
      Array.prototype.forEach.call(g.querySelectorAll('.card.anim'), function(c){ c.classList.remove('anim'); });
    }
    function apply(){
      markAnim();
      g.classList.toggle('is-wide', wide);
      btn.textContent = wide ? '▥ 宽' : '▤ 窄';
      btn.title = wide ? '切回窄视图（一排更多、竖图框）' : '切到宽视图（一排更少、横图框）';
      setTimeout(clearAnim, 380);   // 过渡跑完就摘掉，别让它们一直带着
    }
    btn.onclick=function(){
      wide=!wide;
      try{ localStorage.setItem('peopleView', wide?'wide':'narrow'); }catch(e){}
      apply();
    };
    apply();
  })();

  /* ============ 三次元 / 二次元 双面切换 ============ */
  function updateChrome(){
    var acg = SIDE==='acg';
    if(root) root.dataset.side = SIDE;
    var t=document.getElementById('dbTitle'); if(t) t.textContent = acg?'角色档案':'追星档案';
    var bt=document.getElementById('brandTitle'); if(bt) bt.textContent = acg?'角色档案':'追星档案';
    var be=document.getElementById('brandEn'); if(be) be.textContent = acg?'YOUR-NAME · CHARACTER ARCHIVE':'YOUR-NAME · PERSON ARCHIVE';
    var sl=document.getElementById('shotsLab'); if(sl) sl.textContent = acg?'立绘':'写真';
    var hk=document.getElementById('heroK'); if(hk) hk.textContent = acg?'Featured Characters':'Featured Now';
    var ht=document.getElementById('heroTitle'); if(ht) ht.textContent = acg?'最 近 在 推 的 角 色':'最 近 在 看 的 人';
    var hs=document.getElementById('heroSub'); if(hs) hs.textContent = acg?'按热度排序 · 自动轮播 · 点击进入角色档案':'按关注度排序 · 自动轮播 · 点击进入人物档案';
    var hf=document.getElementById('heroFootTxt'); if(hf) hf.textContent = acg?'角色优先展出':'人物优先展出';
    var fl=document.getElementById('filterLab'); if(fl) fl.textContent = acg?'类型':'地区';
    var stt=document.getElementById('secTitle'); if(stt) stt.textContent = acg?'全 部 角 色':'全 部 人 物';
    var pwt=document.getElementById('pwTitle'); if(pwt) pwt.textContent = acg?'🔓 解锁角色档案':'🔓 解锁追星档案';
    document.title = (acg?'角色档案':'追星档案') + ' | YOUR-NAME';
    var sw=document.getElementById('sideSwitch');
    if(sw){
      sw.dataset.active = SIDE;
      Array.prototype.forEach.call(sw.querySelectorAll('button[data-side]'), function(b){
        var on = b.getAttribute('data-side')===SIDE;
        b.classList.toggle('on', on);
        b.setAttribute('aria-selected', on?'true':'false');
      });
    }
  }
  function setSide(side, opts){
    side = side==='acg' ? 'acg' : 'real';
    if(SIDE===side) return;
    SIDE=side;
    try{ localStorage.setItem('peopleSide', side); }catch(e){}
    st.tier='all'; st.region='all'; st.q='';        // 切面重置筛选（地区/类型共用一个槽位）
    var q=document.getElementById('q'); if(q) q.value='';
    updateChrome();
    buildHero();
    buildRoll();
    render();
    if(!(opts && opts.noScroll)) window.scrollTo({top:0,behavior:'instant'});
  }
  (function bindSideSwitch(){
    var sw=document.getElementById('sideSwitch');
    if(!sw) return;
    Array.prototype.forEach.call(sw.querySelectorAll('button[data-side]'), function(b){
      b.addEventListener('click', function(){
        var to=b.getAttribute('data-side');
        if(to===SIDE) return;
        if(curPerson) closeDetail();                // 详情开着时先退回列表，别让三次元人物挂在二次元皮肤里
        setSide(to);
      });
    });
  })();
  updateChrome();

  render();
  // 深链：URL 带 #<id> 就直接打开该人物（此时数据已就绪，PD 已填充）
  openFromHash();
})();
