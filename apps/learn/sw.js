/* ============================================================
   学习库 · Service Worker
   ------------------------------------------------------------
   ⚠️ 先说清楚它**不负责什么**，免得以后被误解成「离线也能用」：
      学习库的数据全在云函数里（跨域 API），离线时没有数据可看。
      所以这里**绝不缓存 API 响应** —— 缓存了会同时带来两个坏结果：
        · 数据陈旧（复习进度、错题本显示的是昨天的）
        · 更糟的是把带认证信息的响应留在缓存里
      跨域请求在下面的 fetch 里第一道就被放行，压根不进缓存逻辑。

   那它的价值是什么：
      1. **安装条件**：Android Chrome 要求站点有带 fetch 处理器的 SW，
         才肯显示「安装应用 / 添加到主屏幕」，才给 standalone 全屏窗口。
      2. **重复启动更快**：学习库有 20 多个 js/css，第二次打开全从本地拿，
         省掉 20 多次往返（首屏那 3 秒主要花在题目数据上，不是这些文件）。

   缓存策略（按请求类型分三档）：
      · 导航（HTML）  → network-first。必须先问网络，否则永远看不到新版本。
      · 带 ?v= 的静态资源 → cache-first。网址里的 v 是内容哈希，
                         内容一变网址就变，所以命中缓存一定是同内容，安全。
      · 其它同源资源  → stale-while-revalidate（先给旧的，后台更新）。

   ⚠️ 更新这个文件时**必须同时改 index.html 里注册用的 ?v=**：
      DCDN 对 .js 有 30 天边缘缓存，URL 不变的话新 SW 永远发不出去。
      （详见 index.html 底部注册那段注释）
   ============================================================ */
(function () {
  'use strict';

  var VERSION = 'learn-v1';
  var SHELL = VERSION + '-shell';     /* HTML / manifest / 图标 */
  var STATIC = VERSION + '-static';   /* js / css / 字体 */
  /* 只管自己所在目录，**从脚本 URL 推导**而不是写死 '/learn/'：
     站点哪天搬到子路径（或换个目录名），这里不用改也不会突然「拦截范围变成 0」。 */
  var SCOPE_PATH = (function () {
    try { return new URL('./', self.location.href).pathname; }
    catch (e) { return '/learn/'; }
  })();

  /* 预缓存只放「必备且小」的东西。
     ⚠️ 不预缓存那 20 多个 js：安装时下载一堆文件会让首次安装明显变慢，
        而它们第一次访问后就会被运行时缓存接住，收益一样。 */
  var PRECACHE = [
    './index.html',
    './manifest.json',
    './icons/icon-192.png',
    './icons/icon-512.png',
    './icons/apple-touch-icon.png'
  ];

  self.addEventListener('install', function (e) {
    e.waitUntil(
      caches.open(SHELL).then(function (c) {
        /* 逐个 add：某一个 404 不该让整个安装失败（addAll 是全有或全无） */
        return Promise.all(PRECACHE.map(function (u) {
          return c.add(u).catch(function () { /* 单个失败忽略 */ });
        }));
      }).then(function () { return self.skipWaiting(); })
    );
  });

  self.addEventListener('activate', function (e) {
    e.waitUntil(
      caches.keys().then(function (keys) {
        return Promise.all(keys.map(function (k) {
          /* 名字里不认得的缓存不要动：同一个域下可能还有别的模块（地图、图片）
             用各自的 SW / 缓存，删了会让它们莫名变慢。 */
          if (k.indexOf('learn-') === 0 && k.indexOf(VERSION) !== 0) {
            return caches.delete(k);
          }
        }));
      }).then(function () { return self.clients.claim(); })
    );
  });

  function isCacheable(res) {
    /* 只缓存「网站自己的」完整响应。
       ⚠️ opaque（跨域 no-cors）响应状态码是 0 且读不到内容，缓存下来是废物；
          partial（206）本来就不该整体缓存。 */
    return res && res.status === 200 && res.type === 'basic';
  }

  function put(cacheName, req, res) {
    if (!isCacheable(res)) return;
    caches.open(cacheName).then(function (c) {
      /* 用 req 作为 key 时，同 URL 不同 query 会各存一份 —— 正是我们要的
         （?v=abc 与 ?v=def 内容不同，不能互相顶掉） */
      c.put(req, res).catch(function () { /* 存不进就算了，不能因为存不了而报错 */ });
    });
  }

  function networkFirst(req) {
    return fetch(req).then(function (res) {
      put(SHELL, req, res.clone());
      return res;
    }).catch(function () {
      /* 离线 / 断网：回缓存里的壳，至少能显示登录界面和骨架。
         ignoreSearch：PWA 启动是 ?src=pwa，直接刷新是裸 index.html，
         两者是不同缓存键，不忽略 query 就会「离线时明明有缓存却打不开」。 */
      return caches.match(req, { ignoreSearch: true }).then(function (hit) {
        return hit || caches.match('./index.html', { ignoreSearch: true }).then(function (h2) {
          return h2 || Response.error();
        });
      });
    });
  }

  function cacheFirst(req, cacheName) {
    return caches.match(req).then(function (hit) {
      if (hit) return hit;
      return fetch(req).then(function (res) {
        put(cacheName, req, res.clone());
        return res;
      });
    });
  }

  function staleWhileRevalidate(req, cacheName) {
    return caches.match(req).then(function (hit) {
      var net = fetch(req).then(function (res) {
        put(cacheName, req, res.clone());
        return res;
      }).catch(function () { return null; });
      /* ⚠️ 兜底：缓存没有 + 网络也失败时必须给一个合法的 Response，
         respondWith 拿到 null 会直接抛错，浏览器控制台一片红。 */
      return hit || net.then(function (r) { return r || Response.error(); });
    });
  }

  self.addEventListener('fetch', function (event) {
    var req = event.request;

    /* ① 写操作一律直接走网络。缓存写请求既没意义也会出错。 */
    if (req.method !== 'GET') return;

    var url;
    try { url = new URL(req.url); } catch (e) { return; }

    /* ② 跨域一律放行 —— 云函数 API 就走这一条。
           **这是「绝不缓存 API」的落实点**，删了这行后面的规则就会把
           同源的 /api 代理（如果有）缓存起来。 */
    if (url.origin !== self.location.origin) return;

    /* ③ 只管 /learn/ 自己的东西。博客其它页面有自己的玩法，不插手。 */
    if (url.pathname.indexOf(SCOPE_PATH) !== 0) return;

    /* ④ 按类型分档 */
    if (req.mode === 'navigate') {
      event.respondWith(networkFirst(req));
      return;
    }
    /* 带版本号的静态资源：内容哈希在 URL 里，cache-first 最快也最安全 */
    if (/[?&]v=/.test(url.search)) {
      event.respondWith(cacheFirst(req, STATIC));
      return;
    }
    /* manifest.json / 图标之类：先给缓存，同时后台更新 */
    event.respondWith(staleWhileRevalidate(req, SHELL));
  });
})();
