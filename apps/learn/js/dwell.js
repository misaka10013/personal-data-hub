/* ============================================================
   停留计时（沉浸时长）
   ------------------------------------------------------------
   和「每题作答耗时」是两个**不同口径**，必须分开记：
     · 作答耗时 = 每道题从渲染到判定的时间累加（不含读笔记、想事情、翻题库）
     · 停留时长 = 页面可见且人在动的挂钟时间
   两个一起看才有意义：坐了 40 分钟、真正答题 5 分钟，说明时间花在翻/想/挑题上。

   ⚠️ 只存本机（localStorage），**不进云库**，理由写清楚免得以后被当成缺陷：
     · 事件流是 FSRS 重建的唯一事实源。塞一条「不是答题」的事件进去会污染
       derive.js 的全部统计（服务端 reviewSanitize 也只认 RESULT_SET 里的作答结果）
     · 云端另开一张表要改云函数 + 重新部署，为一条计时指标不值得
   代价：换设备 / 清缓存会归零 —— 所以统计页那张卡必须写明「本机统计」。

   ⚠️ 三个必须防的坑（都是这种心跳计时的经典错法）：
     1. 切后台还计时 → 看 `visibilityState`
     2. 人走了还计时 → 超过 IDLE_MS 无操作停表
     3. 电脑睡眠醒来后被算成学习 → 单跳增量封顶（见 tick 里的 Math.min）
   ============================================================ */
(function (root) {
  'use strict';

  var KEY = 'learn.dwell.v1';
  var TICK = 10000;        /* 每 10 秒结算一次 */
  var IDLE_MS = 180000;    /* 3 分钟没有鼠标/键盘/滚动 = 人不在，停表 */
  var KEEP_DAYS = 400;

  var days = {};           /* { 'YYYY-MM-DD': 秒（浮点） } */
  var lastTs = 0;          /* 上一跳的时间戳 */
  var lastActive = 0;      /* 最后一次人机交互的时间戳 */
  var timer = null;
  var started = false;

  function pad(n) { return n < 10 ? '0' + n : '' + n; }
  function dayKey(d) {
    var t = d ? new Date(d) : new Date();
    return t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate());
  }

  function load() {
    days = {};
    try {
      var raw = root.localStorage && root.localStorage.getItem(KEY);
      if (!raw) return;
      var o = JSON.parse(raw);
      var d = (o && o.days) || {};
      Object.keys(d).forEach(function (k) {
        var v = Number(d[k]);
        /* 脏数据（NaN / 负数 / 离谱的大数）直接丢，不让它污染统计 */
        if (isFinite(v) && v > 0 && v < 86400) days[k] = v;
      });
    } catch (e) { days = {}; }
  }

  function save() {
    try {
      root.localStorage.setItem(KEY, JSON.stringify({ v: 1, days: days }));
    } catch (e) { /* 隐私模式 / 容量满：计时功能降级，不影响其它任何东西 */ }
  }

  /* 只留最近 KEEP_DAYS 天，按字符串比较就够了（YYYY-MM-DD 天然可比） */
  function prune() {
    var keys = Object.keys(days);
    if (keys.length <= KEEP_DAYS) return;
    keys.sort();
    keys.slice(0, keys.length - KEEP_DAYS).forEach(function (k) { delete days[k]; });
  }

  function markActive() { lastActive = Date.now(); }

  function tick(forced) {
    /* forced 只给自检用（真实调用由 setInterval 无参触发）：
       「电脑睡了 3 小时」这种状态在测试里没法等出来，只能把时间戳塞进来。 */
    var now = (typeof forced === 'number') ? forced : Date.now();
    var gap = now - lastTs;
    lastTs = now;
    if (document.visibilityState && document.visibilityState !== 'visible') return;
    if (now - lastActive >= IDLE_MS) return;
    if (gap <= 0) return;
    /* 单跳封顶：定时器在后台/睡眠时会被节流甚至不跑，醒来第一跳的 gap 可能是几小时。
       不封顶就会把「睡了一晚」记成学习时长。 */
    var add = Math.min(gap, TICK * 2) / 1000;
    if (add <= 0) return;
    var k = dayKey();
    days[k] = (days[k] || 0) + add;
    save();
  }

  function start() {
    if (started) return;
    started = true;
    load();
    var now = Date.now();
    lastTs = now;
    lastActive = now;

    var opts = { passive: true };
    document.addEventListener('pointermove', markActive, opts);
    document.addEventListener('pointerdown', markActive, opts);
    document.addEventListener('keydown', markActive, opts);
    document.addEventListener('scroll', markActive, opts);
    document.addEventListener('touchstart', markActive, opts);

    /* 切回来时把 lastTs 归零，否则「隐藏的那段时间」会被算进下一跳 */
    document.addEventListener('visibilitychange', function () {
      lastTs = Date.now();
      if (document.visibilityState === 'visible') markActive();
    });
    /* 关页面前把内存里的零头落盘（tick 每 10 秒也会存，这里只是别丢最后 10 秒） */
    root.addEventListener('pagehide', save);
    root.addEventListener('beforeunload', save);

    timer = setInterval(tick, TICK);
  }

  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    started = false;
    save();
  }

  /* ---------- 读取 ---------- */
  function secOn(day) { return Math.round(days[day] || 0); }

  /** 近 n 天合计（含今天），返回秒 */
  function lastNDaysSec(n) {
    var total = 0;
    var t = new Date();
    for (var i = 0; i < n; i++) {
      var d = new Date(t.getFullYear(), t.getMonth(), t.getDate() - i);
      total += days[dayKey(d)] || 0;
    }
    return Math.round(total);
  }

  function totalSec() {
    var total = 0;
    Object.keys(days).forEach(function (k) { total += days[k]; });
    return Math.round(total);
  }

  /** 近 n 天逐日明细：[{ day, sec }]，从早到晚 */
  function series(n) {
    var out = [];
    var t = new Date();
    for (var i = n - 1; i >= 0; i--) {
      var d = new Date(t.getFullYear(), t.getMonth(), t.getDate() - i);
      var k = dayKey(d);
      out.push({ day: k, sec: Math.round(days[k] || 0) });
    }
    return out;
  }

  /* 供自检用：直接灌数据进去（不启动定时器） */
  function _seed(map) { load(); Object.keys(map || {}).forEach(function (k) { days[k] = map[k]; }); save(); }
  /* 供自检用：摆出「睡眠 / 挂机」这类真实里很难等到的状态 */
  function _set(s) {
    if (s && s.lastTs != null) lastTs = s.lastTs;
    if (s && s.lastActive != null) lastActive = s.lastActive;
  }
  function _dump() { return { lastTs: lastTs, lastActive: lastActive, days: JSON.parse(JSON.stringify(days)) }; }

  root.Dwell = {
    start: start, stop: stop, tick: tick,
    today: function () { return secOn(dayKey()); },
    secOn: secOn, lastNDaysSec: lastNDaysSec, totalSec: totalSec, series: series,
    dayKey: dayKey,
    IDLE_MS: IDLE_MS, TICK: TICK,
    _seed: _seed,
    _set: _set,
    _dump: _dump,
    _reset: function () { days = {}; save(); }
  };
})(window);
