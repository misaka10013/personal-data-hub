/* ============================================================
   学习库 · 本地缓存（IndexedDB）
   ------------------------------------------------------------
   为什么需要：/learn/boot 一次要传 3.3MB。虽然比原来 16 个请求快，
   但每次开页都传这一整坨仍然要 4 秒多。缓存之后，只要题目没变
   （后端给的指纹一致），开页只需 600KB / 1.7 秒。

   ⚠️ 只用 IndexedDB，不用 localStorage：
      localStorage 上限约 5MB 且是同步字符串，3.3MB 会直接把主线程卡住
      （界面表现为「点一下卡一秒」，比慢更糟）。

   ⚠️ 所有失败都当成「没有缓存」：缓存坏了只是慢一点，
      绝不能让它把页面搞挂 —— 它是加速器，不是数据源。

   ⚠️ 存进去的必须是**后端原始数据**，不能是 shapeItem 之后的对象：
      shapeItem 会现算 R（此刻的可提取度），那个值一存就过期，
      下次读出来会是一份「昨天算的 R」，抽题排序会跟着错。
   ============================================================ */
(function (root) {
  'use strict';
  var NAME = 'learn-cache';
  var STORE = 'kv';
  var VER = 1;
  var dbp = null;

  function supported() {
    try { return !!root.indexedDB; } catch (e) { return false; }
  }

  function open() {
    if (!supported()) return Promise.reject(new Error('IndexedDB 不可用'));
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var req = root.indexedDB.open(NAME, VER);
      req.onupgradeneeded = function (e) {
        var db = e.target.result;
        if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { dbp = null; reject(req.error || new Error('打开缓存失败')); };
      /* 无痕模式 / 其他标签页占着旧版本时会走到这里 */
      req.onblocked = function () { dbp = null; reject(new Error('缓存被占用')); };
    });
    return dbp;
  }

  function get(key) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readonly');
        var r = t.objectStore(STORE).get(key);
        r.onsuccess = function () { resolve(r.result === undefined ? null : r.result); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  function set(key, val) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var r = t.objectStore(STORE).put(val, key);
        r.onsuccess = function () { resolve(true); };
        r.onerror = function () { reject(r.error); };
        /* ⚠️ 配额满时的失败落在 transaction 上而不是 request 上，
           不监听就会拿到一个永远不 resolve 的 Promise（然后 boot 卡死）。 */
        t.onabort = function () { reject(t.error || new Error('写入被中止（可能空间不足）')); };
      });
    });
  }

  function del(key) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var r = t.objectStore(STORE).delete(key);
        r.onsuccess = function () { resolve(true); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  function clear() {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(STORE, 'readwrite');
        var r = t.objectStore(STORE).clear();
        r.onsuccess = function () { resolve(true); };
        r.onerror = function () { reject(r.error); };
      });
    });
  }

  root.LearnCache = {
    supported: supported,
    get: get, set: set, del: del, clear: clear,
    /* 快照的 key。清掉它之后，下一次 boot 没有 stamp 可用 → 后端会传全量题目。 */
    KEY_SNAPSHOT: 'snapshot'
  };
})(window);
