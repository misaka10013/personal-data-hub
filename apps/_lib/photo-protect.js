/**
 * MisakaPhotoProtect —— 写真图隐私保护公共件
 * =========================================================
 * 分两种手段（用户 2026-10-01 定）：
 *   公开写真：加头混淆（低成本防审核，访客前端切头即看）
 *   私密写真：AES-256-GCM 真加密（复用 MisakaSecrets，解锁才解）
 *
 * 为什么不是统一加头、也不是统一加密：
 *   - 加头是「障眼法」，去掉头就是原图，防不了人、只防审核机器人；
 *     但公开图本来就不防人，用它正合适（快、访客免密钥即可看）。
 *   - 真加密是密码学保证，密文是均匀随机字节，审核系统物理上无法识别；
 *     私密图既防审核又防人，必须用它。
 *
 * 为什么不用云厂商数据万象缩略：
 *   万象要「解析图片」才能缩略，能解析 = 审核系统也能解析 → 与防审核互斥。
 *   所以缩略改由本文件 makeThumb() 在浏览器本地用 canvas 预生成。
 *
 * 依赖：WebCrypto（secrets.js 同源要求：https / localhost）
 * 用法：<script src="secrets.js"></script>
 *       <script src="photo-protect.js"></script>
 *       window.MisakaPhotoProtect.processUpload(file, key, isPriv).then(...)
 * =========================================================
 */
(function (root) {
  'use strict';

  var OB_HEAD_BYTES = 16;        // 混淆头长度（顶掉图片魔数）
  var THUMB_W = 400;             // 缩略图目标宽度
  var THUMB_QUALITY = 0.82;      // 缩略图 JPEG 质量

  /* ---------------- 纯字节工具（可 Node 单测） ---------------- */

  /** 加头混淆：前 16 字节随机，顶掉 JPEG/PNG 魔数，审核系统无法识别 */
  function obfuscate(buf) {
    var u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
    var head = root.crypto.getRandomValues(new Uint8Array(OB_HEAD_BYTES));
    var out = new Uint8Array(OB_HEAD_BYTES + u8.length);
    out.set(head, 0);
    out.set(u8, OB_HEAD_BYTES);
    return out;
  }

  /** 切头还原（公开写真查看用） */
  function deobfuscate(buf) {
    var u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
    if (u8.length <= OB_HEAD_BYTES) throw new Error('bad-obfuscated');
    return u8.slice(OB_HEAD_BYTES);
  }

  /** 从字节嗅探真实 mime（还原后给 Blob 用） */
  function sniffType(buf) {
    var u8 = (buf instanceof Uint8Array) ? buf : new Uint8Array(buf);
    if (u8[0] === 0xFF && u8[1] === 0xD8) return 'image/jpeg';
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4E && u8[3] === 0x47) return 'image/png';
    if (u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46) return 'image/webp';
    if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46) return 'image/gif';
    return 'application/octet-stream';
  }

  /* ---------------- DOM 依赖（浏览器里用） ---------------- */

  /** Blob → 加载进 Image（读尺寸 / 上 canvas 用） */
  function loadImage(blob) {
    return new Promise(function (res, rej) {
      var url = URL.createObjectURL(blob);
      var img = new Image();
      img.onload = function () { URL.revokeObjectURL(url); res(img); };
      img.onerror = function () { URL.revokeObjectURL(url); rej(new Error('img-load-failed')); };
      img.src = url;
    });
  }

  /** 读图片真实尺寸 */
  function probeSize(blob) {
    return loadImage(blob).then(function (img) {
      return { w: img.naturalWidth, h: img.naturalHeight };
    });
  }

  /** canvas 生成缩略图（≤THUMB_W 宽）。原图更小时原样返回，避免放大 */
  function makeThumb(blob, maxW, quality) {
    var mw = Number(maxW) || THUMB_W;
    var q = quality == null ? THUMB_QUALITY : quality;
    return loadImage(blob).then(function (img) {
      var w = img.naturalWidth, h = img.naturalHeight;
      if (w <= mw) return blob;
      var cw = mw, ch = Math.max(1, Math.round(h * (mw / w)));
      var canvas = document.createElement('canvas');
      canvas.width = cw; canvas.height = ch;
      var ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, cw, ch);
      return new Promise(function (res, rej) {
        canvas.toBlob(function (b) { b ? res(b) : rej(new Error('toBlob-failed')); }, 'image/jpeg', q);
      });
    });
  }

  /**
   * 统一查看入口：fetch 受保护的图 → 还原 → Blob → objectURL。
   * @param url   签名 URL（由 /people/list 或 /people/sign 拿到）
   * @param key   CryptoKey（私密图才需要；公开图传 null）
   * @param isPriv 是否私密（真加密）
   * @returns Promise<{ url, blob, type }>，url 可直接赋给 img.src
   */
  function load(url, key, isPriv) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error('fetch-failed:' + r.status);
      return r.arrayBuffer();
    }).then(function (ab) {
      if (isPriv) {
        if (!key) return Promise.reject(new Error('no-key-for-private-photo'));
        return root.MisakaSecrets.decryptBytes(key, ab);
      }
      return deobfuscate(ab);
    }).then(function (buf) {
      var type = sniffType(buf);
      var blob = new Blob([buf], { type: type });
      return { url: URL.createObjectURL(blob), blob: blob, type: type };
    });
  }

  /**
   * 处理一次上传：File → 受保护的「原图字节 + 缩略图字节 + 尺寸」。
   * @param file  用户选的图片 File
   * @param key    CryptoKey（私密图才需要；公开图传 null）
   * @param isPriv 是否私密（真加密）
   * @returns Promise<{ main: Uint8Array, thumb: Uint8Array, w, h }>
   */
  function processUpload(file, key, isPriv) {
    return Promise.all([
      file.arrayBuffer(),
      probeSize(file),
      makeThumb(file)
    ]).then(function (r) {
      var ab = r[0], sz = r[1], thumbBlob = r[2];
      return thumbBlob.arrayBuffer().then(function (thumbAb) {
        var mainP = isPriv ? root.MisakaSecrets.encryptBytes(key, ab) : Promise.resolve(obfuscate(ab));
        var thumbP = isPriv ? root.MisakaSecrets.encryptBytes(key, thumbAb) : Promise.resolve(obfuscate(thumbAb));
        return Promise.all([mainP, thumbP]).then(function (rr) {
          return { main: rr[0], thumb: rr[1], w: sz.w, h: sz.h };
        });
      });
    });
  }

  root.MisakaPhotoProtect = {
    OB_HEAD_BYTES: OB_HEAD_BYTES,
    THUMB_W: THUMB_W,
    obfuscate: obfuscate,
    deobfuscate: deobfuscate,
    sniffType: sniffType,
    loadImage: loadImage,
    probeSize: probeSize,
    makeThumb: makeThumb,
    load: load,
    processUpload: processUpload
  };
})(window);
