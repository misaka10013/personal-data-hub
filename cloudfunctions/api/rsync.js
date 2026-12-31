/* =========================================================
 * ReadAny 阅读数据云同步 · 后端（/rsync/*）
 * ---------------------------------------------------------
 * 挂在 api 云函数上，由 index.js 用惰性 require 加载（与 learn/todo/relay 同款）：
 *     function rsyncLib() { return require('./rsync.js')(ctx); }
 *
 * 职责：只做「路径 → JSON 文本」的分片存取（blob store），不懂业务字段。
 *   GET  /rsync/ping          登录态 · 探活
 *   POST /rsync/get           {path}                          → {exists, data, updatedAt}
 *   POST /rsync/put           {path, rev, i, n, data, size}   → 第 i 片；i===n-1 时提交
 *   POST /rsync/del           {path}                          → 墓碑（exists=false）
 *   POST /rsync/list          {prefix}                        → [{path, size, updatedAt}]
 *
 * 鉴权：复用博客登录态 authOf（POST /api/auth/login 签发的主密码 token）。
 *   不另建密码、不另发 token；改博客密码即全部失效。
 *
 * ⚠️ 为什么分片：CloudBase HTTP 访问服务的请求体上限实测约 100KB
 *   （96KB 通过、100KB 返回 413），而词书这类整份 JSON 可能到几百 KB。
 *   客户端按 ≤48KB 一片顺序上传；每片单独一个文档（不可变 _id 含 rev），
 *   最后一片落库时再写 meta（提交点），读取时只认 meta.rev 对应的那些片。
 *
 * 集合 rsync_blob：
 *   meta : _id = 'm_' + sha1(path)                 { k:'meta', path, rev, n, size, updatedAt, deleted }
 *   chunk: _id = 'c_' + sha1(path) + '_' + rev + '_' + i   { k:'chunk', path, rev, i, data }
 *   提交时尽力清理该 path 下旧 rev 的片（断点残留也一并清掉）。
 * ========================================================= */
'use strict';

const crypto = require('crypto');

module.exports = function (ctx) {
  const db = ctx.db;
  const ok = ctx.ok;
  const fail = ctx.fail;
  const authOf = ctx.authOf;
  const parseBody = ctx.parseBody;

  const COLL = 'rsync_blob';
  const MAX_CHUNK_BYTES = 64 * 1024;
  const MAX_CHUNKS = 96;
  const MAX_PATH = 512;
  const MAX_LIST = 1000;
  const REV_RE = /^[a-z0-9-]{8,48}$/;

  function sha1(text) {
    return crypto.createHash('sha1').update(text).digest('hex');
  }
  function metaId(p) {
    return 'm_' + sha1(p);
  }
  function chunkId(p, rev, i) {
    return 'c_' + sha1(p) + '_' + rev + '_' + i;
  }
  function isPath(p) {
    return typeof p === 'string' && p.length > 0 && p.length <= MAX_PATH && p.charAt(0) === '/';
  }
  function validRev(rev) {
    return typeof rev === 'string' && REV_RE.test(rev);
  }
  function escapeRegExp(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  function newRev() {
    return 'd-' + Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex');
  }

  async function readDoc(coll, id) {
    const r = await db.collection(coll).doc(id).get();
    const list = Array.isArray(r.data) ? r.data : r.data ? [r.data] : [];
    return list[0] || null;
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
  async function requireLogin(headers) {
    const a = await authOf(headers);
    if (!a) return fail(401, '登录已过期或无效，请重新输入密码登录');
    return null;
  }
  function bodyOf(event, headers) {
    /* 云函数 HTTP 访问服务把请求体放在 event.body；调用侧统一走 parseBody（含大小/JSON 校验）。 */
    if (headers && headers['content-type'] && String(headers['content-type']).indexOf('application/json') === -1) {
      /* 客户端一直带 application/json；这里不强制，交给 parseBody。 */
    }
    return parseBody(event);
  }

  /* GET /rsync/ping —— 登录态探活（测试连接） */
  async function ping(event, headers) {
    const denied = await requireLogin(headers);
    if (denied) return denied;
    return ok({ service: 'readany-rsync', serverTime: Date.now() });
  }

  /* POST /rsync/get —— {path} → {exists, data, updatedAt} */
  async function get(event, headers) {
    const denied = await requireLogin(headers);
    if (denied) return denied;
    let body;
    try {
      body = bodyOf(event, headers);
    } catch (e) {
      return fail(400, '请求体不合法');
    }
    const p = body && body.path;
    if (!isPath(p)) return fail(400, 'path 不合法');

    const meta = await readDoc(COLL, metaId(p));
    if (!meta || meta.deleted) return ok({ exists: false });
    if (body.metaOnly) {
      return ok({ exists: true, updatedAt: meta.updatedAt || 0, size: meta.size || 0 });
    }
    const n = Number(meta.n) || 0;
    if (n <= 0 || n > MAX_CHUNKS) return fail(500, '元数据损坏');
    const docs = await Promise.all(
      Array.from({ length: n }, function (_, i) {
        return readDoc(COLL, chunkId(p, meta.rev, i));
      }),
    );
    let data = '';
    for (let i = 0; i < n; i++) {
      const d = docs[i];
      if (!d || typeof d.data !== 'string' || d.rev !== meta.rev) {
        return fail(409, '数据分片不完整，请稍后重试');
      }
      data += d.data;
    }
    return ok({
      exists: true,
      data: data,
      updatedAt: meta.updatedAt || 0,
      size: meta.size || 0,
    });
  }

  /* POST /rsync/put —— {path, rev, i, n, data, size}；i === n-1 时提交 meta */
  async function put(event, headers) {
    const denied = await requireLogin(headers);
    if (denied) return denied;
    let body;
    try {
      body = bodyOf(event, headers);
    } catch (e) {
      return fail(400, '请求体不合法');
    }
    const p = body && body.path;
    const rev = body && body.rev;
    const i = Number(body && body.i);
    const n = Number(body && body.n);
    const data = body && body.data;
    if (!isPath(p)) return fail(400, 'path 不合法');
    if (!validRev(rev)) return fail(400, 'rev 不合法');
    if (!Number.isInteger(n) || n < 1 || n > MAX_CHUNKS) return fail(400, 'n 不合法');
    if (!Number.isInteger(i) || i < 0 || i >= n) return fail(400, 'i 不合法');
    if (typeof data !== 'string') return fail(400, 'data 不合法');
    if (Buffer.byteLength(data, 'utf8') > MAX_CHUNK_BYTES) return fail(413, '单片刻过大');

    await upsertDoc(COLL, chunkId(p, rev, i), {
      k: 'chunk',
      path: p,
      rev: rev,
      i: i,
      data: data,
      updatedAt: Date.now(),
    });

    let committed = false;
    if (i === n - 1) {
      const size = Number(body && body.size);
      await upsertDoc(COLL, metaId(p), {
        k: 'meta',
        path: p,
        rev: rev,
        n: n,
        size: Number.isFinite(size) && size >= 0 ? size : 0,
        updatedAt: Date.now(),
        deleted: false,
      });
      committed = true;
      /* 尽力清理旧 rev 的分片（提交失败不回滚，只是多占一点空间）。 */
      try {
        await db
          .collection(COLL)
          .where({ k: 'chunk', path: p, rev: db.command.neq(rev) })
          .remove();
      } catch (e) {
        /* best-effort */
      }
    }
    return ok({ committed: committed });
  }

  /* POST /rsync/del —— {path} → 墓碑；数据分片一并清理 */
  async function del(event, headers) {
    const denied = await requireLogin(headers);
    if (denied) return denied;
    let body;
    try {
      body = bodyOf(event, headers);
    } catch (e) {
      return fail(400, '请求体不合法');
    }
    const p = body && body.path;
    if (!isPath(p)) return fail(400, 'path 不合法');
    await upsertDoc(COLL, metaId(p), {
      k: 'meta',
      path: p,
      rev: newRev(),
      n: 0,
      size: 0,
      updatedAt: Date.now(),
      deleted: true,
    });
    try {
      await db.collection(COLL).where({ k: 'chunk', path: p }).remove();
    } catch (e) {
      /* best-effort */
    }
    return ok({ deleted: true });
  }

  /* POST /rsync/list —— {prefix} → {files:[{path,size,updatedAt}]} */
  async function list(event, headers) {
    const denied = await requireLogin(headers);
    if (denied) return denied;
    let body;
    try {
      body = bodyOf(event, headers);
    } catch (e) {
      return fail(400, '请求体不合法');
    }
    const prefix = body && body.prefix;
    if (!isPath(prefix)) return fail(400, 'prefix 不合法');
    const regexp = '^' + escapeRegExp(prefix);
    const r = await db
      .collection(COLL)
      .where({
        k: 'meta',
        deleted: db.command.neq(true),
        path: db.RegExp({ regexp: regexp }),
      })
      .limit(MAX_LIST)
      .get();
    const rows = Array.isArray(r.data) ? r.data : r.data ? [r.data] : [];
    const files = [];
    for (const d of rows) {
      if (!d || d.deleted === true || typeof d.path !== 'string') continue;
      files.push({
        path: d.path,
        size: Number(d.size) || 0,
        updatedAt: Number(d.updatedAt) || 0,
      });
    }
    return ok({ files: files });
  }

  /* 内部读取：返回解析后的 JSON；不存在/损坏返回 null（供 /ai/reading 等只读接口用） */
  async function readJson(p) {
    try {
      if (!isPath(p)) return null;
      const meta = await readDoc(COLL, metaId(p));
      if (!meta || meta.deleted) return null;
      const n = Number(meta.n) || 0;
      if (n <= 0 || n > MAX_CHUNKS) return null;
      const docs = await Promise.all(
        Array.from({ length: n }, function (_, i) {
          return readDoc(COLL, chunkId(p, meta.rev, i));
        }),
      );
      let data = '';
      for (let i = 0; i < n; i++) {
        const d = docs[i];
        if (!d || typeof d.data !== 'string' || d.rev !== meta.rev) return null;
        data += d.data;
      }
      return JSON.parse(data);
    } catch (e) {
      return null;
    }
  }

  return { ping: ping, get: get, put: put, del: del, list: list, readJson: readJson };
};
