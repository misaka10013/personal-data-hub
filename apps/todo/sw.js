/* 事项台 Service Worker
 *
 * 目标只有两个：手机端秒开、断网能看见上次的数据。
 * 刻意不做的事：不做后台推送（Android Web 推送依赖 Google 服务，国内基本废；
 * iOS 16.4 才开始支持且不稳）。真正能"叫醒人"的只有安卓壳里的 AlarmManager，
 * 那是以后的事，不是这个文件的事。
 *
 * 策略（按请求类型分流，别一刀切）：
 *  1. 页面导航  → 缓存优先，但最多等网络 1.5s。
 *     这是整个文件最关键的取舍：无脑网络优先的话，装了 App 还是要等
 *     3~9 秒的跨境回源，"秒开"就是空话；无脑缓存优先又可能让人对着旧版报 bug。
 *     所以赛跑：网络 1.5s 内回来就用新的，超时就先给缓存，
 *     网络请求继续在后台跑，回来后写进缓存，下次打开即最新。
 *  2. 同源静态  → 缓存优先 + 后台回源更新（stale-while-revalidate）。
 *     图标/JS 很少变，先给最省的响应，顺手把新版本写进缓存，下次刷新即生效。
 *  3. 跨域      → 完全不拦。字体走 jsdelivr、数据走云函数 tcloudbase.com，
 *     拦了只会多一层转发，还会把接口响应（可能含隐私）写进 Cache Storage。
 *
 * ⚠️ 改这个文件之后必须做两件事，少一件都会让老用户吃旧缓存：
 *    1. 把下面的 VERSION 加一（换缓存桶，旧的整桶删掉）
 *    2. 把 index.html 里注册地址的 ?v= 加一
 *    第 2 条不是洁癖：本站跑在阿里云 DCDN 上，sw.js 这类静态资源命中
 *    「静态资源 30 天」那条缓存规则，edge 上留着的旧 sw.js 可能一个月不被刷新。
 *    换查询串等于换 URL，直接绕过 edge 缓存。
 *    顺带一提，浏览器自身对 SW 脚本的更新检查是绕过 HTTP 缓存的，所以
 *    真正会卡住的只有 CDN 这一层。
 */
const VERSION = 'v28';
const CACHE = 'todo-shell-' + VERSION;
const OFFLINE_URL = '/todo/';

/* 预缓存：都是小文件。'/' 也放进来，但走默认 cache 模式
 * （此刻页面刚加载完，多半命中 HTTP 缓存，不会真的多下一次 101KB）
 *
 * ⚠️ 2026-11-01 起 index.html 拆成了 css/ + js/ 工程结构（原来是一个内联单文件）。
 * 只要这里漏一个文件，离线打开就是「页面在、但没样式」或「有样式、但没逻辑」，
 * 而且**在线时看不出来**（在线直接从网络取），只有断网才暴露。
 * 所以新增 css/js 文件时必须同步加到这里。 */
const SHELL = [
  OFFLINE_URL,
  '/todo/manifest.json',
  /* 样式：顺序与 index.html 一致（tokens 变量 → layout 骨架 → views 视图
     → panels 组件 → drag-theme 拖拽与主题） */
  '/todo/css/tokens.css',
  '/todo/css/layout.css',
  '/todo/css/views.css',
  '/todo/css/panels.css',
  '/todo/css/drag-theme.css',
  /* 应用脚本：顺序与 index.html 一致，core 最先、boot 最后 */
  '/todo/js/core.js',
  '/todo/js/item-model.js',
  '/todo/js/ui-base.js',
  '/todo/js/compute.js',
  '/todo/js/views-list.js',
  '/todo/js/drag-list.js',
  '/todo/js/drag-card.js',
  '/todo/js/drag-timeline.js',
  '/todo/js/views-misc.js',
  '/todo/js/views-goal.js',
  '/todo/js/views-repeat.js',
  '/todo/js/views-trash.js',
  '/todo/js/panels-stats.js',
  '/todo/js/panels-timestats.js',
  '/todo/js/detail.js',
  '/todo/js/quickadd.js',
  '/todo/js/filters.js',
  '/todo/js/editors.js',
  '/todo/js/backup.js',
  '/todo/js/boot.js',
  /* 前置依赖：auth 在站点根、bridge/md 在 todo 下，都在 body 之前加载 */
  '../_lib/auth.js',
  '/todo/js/bridge.js',
  '/todo/js/md.js',
  '/todo/icons/icon-192.png',
  '/todo/icons/icon-512.png',
  '/todo/icons/apple-touch-icon.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    /* 逐个加，单个 404 不该让整次安装失败（addAll 是全有或全无） */
    await Promise.all(SHELL.map((u) => c.add(u).catch(() => {})));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    const names = await caches.keys();
    await Promise.all(
      names.filter((n) => n.indexOf('todo-shell-') === 0 && n !== CACHE)
        .map((n) => caches.delete(n))
    );
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;

  let url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;      // 规则 3
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  /* ---------- 规则 1：页面导航 ---------- */
  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cached = await caches.match(OFFLINE_URL);
      const netPromise = fetch(req).then(async (r) => {
        if (r && r.ok) {
          const c = await caches.open(CACHE);
          c.put(OFFLINE_URL, r.clone()).catch(() => {});
        }
        return r;
      });

      /* 没缓存过（第一次来 / 刚清过数据）→ 只能等网络 */
      if (!cached) {
        try { return await netPromise; }
        catch (err) { return offlinePage(); }
      }

      /* 有缓存 → 网络与 1.5s 计时赛跑 */
      const timer = new Promise((r) => setTimeout(() => r(null), 1500));
      const first = await Promise.race([netPromise.catch(() => null), timer]);
      if (first && first.ok) return first;
      netPromise.catch(() => {});       // 别留下未处理的 rejection
      if (first) return first;          // 网络回来了但状态异常，也照实给
      return cached;
    })());
    return;
  }

  /* ---------- 规则 2：同源静态 ---------- */
  e.respondWith((async () => {
    /* ★ ignoreSearch（2026-11-01 修）：index.html 里所有 css/js 都带 ?v=N，
       而 SHELL 预缓存的是不带查询串的路径。默认 match 会把查询串算进
       cache key，于是 `/todo/js/core.js?v=14` 永远匹配不上预缓存的
       `/todo/js/core.js` —— 预缓存等于白做，第一次在线打开后就断网的场景
       会拿到 504（页面在、但没样式也没逻辑）。
       ★ 只对「同源静态」放这个口子：跨域请求在上面已经 return 了，
         不会把接口响应（可能含隐私）按路径混在一起。 */
    const hit = await caches.match(req, { ignoreSearch: true });
    const net = fetch(req, { cache: 'no-cache' }).then((r) => {
      if (r && r.status === 200 && r.type === 'basic') {
        caches.open(CACHE).then((c) => c.put(req, r.clone())).catch(() => {});
      }
      return r;
    }).catch(() => null);
    if (hit) { net; return hit; }              // 命中就先给，回源在后台跑
    const r = await net;
    return r || new Response('', { status: 504, statusText: 'Offline' });
  })());
});

/* 连缓存都没有时的兜底页（只会在第一次就断网的情况下出现） */
function offlinePage() {
  const html = '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>离线</title><style>' +
    'html,body{height:100%;margin:0}body{display:flex;align-items:center;justify-content:center;' +
    'background:#F7F3EA;color:#2A2925;font:15px/1.7 -apple-system,"PingFang SC","Microsoft YaHei",sans-serif}' +
    '.b{text-align:center;padding:24px}.t{font-size:17px;font-weight:600;margin-bottom:6px}' +
    '.s{color:#6B6156;font-size:13px}a{color:#177CB0;text-decoration:none;font-size:13px}' +
    '</style></head><body><div class="b"><div class="t">现在没有网络</div>' +
    '<div class="s">事项台还没缓存过这一页，连上网络再打开一次即可。</div>' +
    '<p><a href="' + OFFLINE_URL + '">重试</a></p></div></body></html>';
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}
