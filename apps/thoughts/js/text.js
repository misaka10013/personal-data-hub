/* ============================================================
   思想集 · 文字排版
   ------------------------------------------------------------
   canvas 没有自动换行，中文换行还有两个额外坑：
     1. 不能把「，。、」这类标点甩到行首（避头标点）
     2. 不能把「（《」这类留在行尾（避尾标点）
   这两条不做，文字看起来就像是从翻译软件里抠出来的。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  /* 不能出现在行首 */
  const NO_HEAD = '，。、；：？！）》」』】〉〕｝”’%‰℃…—～·,.;:?!)]}>"\'';

  /* 不能出现在行尾 */
  const NO_TAIL = '（《「『【〈〔｛“‘([{<';

  /* 测量缓存：canvas measureText 是按字形现算的，几百个节点重绘时会明显卡 */
  let wcache = Object.create(null);
  let cacheFont = '';

  /* 换行结果缓存 ★ 2026-12-05：拖动/缩放时每帧重排全部节点文字，
     内容一个字都没变却每次逐字算一遍。按「字体+宽度+行数+原文」缓存整份结果。
     上限 3000 条，超了整表清空（比做 LRU 便宜，而且清空后重建也就几帧的事）。 */
  const wrapCache = new Map();
  const WRAP_MAX = 3000;
  const ellCache = new Map();

  function measure(ctx, ch) {
    if (cacheFont !== ctx.font) {
      wcache = Object.create(null);
      cacheFont = ctx.font;
    }
    const key = ch;
    let w = wcache[key];
    if (w === undefined) {
      w = ctx.measureText(ch).width;
      wcache[key] = w;
    }
    return w;
  }

  function resetCache() {
    wcache = Object.create(null);
    cacheFont = '';
    wrapCache.clear();
    ellCache.clear();
  }

  /* 按宽度把一段无换行文字切成若干行 */
  function breakLine(ctx, text, maxWidth) {
    const out = [];
    let cur = '';
    let curW = 0;
    const n = text.length;

    for (let i = 0; i < n; i++) {
      const ch = text[i];
      const w = measure(ctx, ch);

      if (curW + w <= maxWidth || cur === '') {
        cur += ch;
        curW += w;
        continue;
      }

      /* 超宽要断行 —— 先看行尾是不是避尾标点，是就把它一起带到下一行 */
      let carry = '';
      if (cur.length > 1 && NO_TAIL.indexOf(cur[cur.length - 1]) >= 0) {
        carry = cur[cur.length - 1];
        cur = cur.slice(0, -1);
      }

      /* 再看新行首是不是避头标点，是就再多挤一个字过来 */
      if (NO_HEAD.indexOf(ch) >= 0 && cur.length > 1) {
        const last = cur[cur.length - 1];
        cur = cur.slice(0, -1);
        out.push(cur);
        cur = last + carry + ch;
        curW = measure(ctx, last) + measure(ctx, carry) + w;
        continue;
      }

      out.push(cur);
      cur = carry + ch;
      curW = measure(ctx, carry) + w;
    }
    if (cur) out.push(cur);
    return out;
  }

  /**
   * 把多行文本排进 maxWidth，最多 maxLines 行
   * 结果带缓存：同样的文字 + 字体 + 宽度，直接返回上次那份。
   * @returns {{lines: string[], truncated: boolean}}
   */
  function wrap(ctx, text, maxWidth, maxLines) {
    const src = String(text || '');
    if (!src) return { lines: [], truncated: false };

    const limit = maxLines || 3;
    const key = ctx.font + '|' + Math.round(maxWidth) + '|' + limit + '|' + src;
    const hit = wrapCache.get(key);
    if (hit) return hit;

    const res = wrapRaw(ctx, src, maxWidth, limit);
    if (wrapCache.size >= WRAP_MAX) wrapCache.clear();
    wrapCache.set(key, res);
    return res;
  }

  function wrapRaw(ctx, src, maxWidth, limit) {
    const paras = src.split('\n');
    const lines = [];
    let truncated = false;

    for (let p = 0; p < paras.length; p++) {
      const para = paras[p];
      if (para === '') {
        lines.push('');
        if (lines.length >= limit) { truncated = p < paras.length - 1; break; }
        continue;
      }
      const segs = breakLine(ctx, para, maxWidth);
      for (let i = 0; i < segs.length; i++) {
        if (lines.length >= limit) { truncated = true; break; }
        lines.push(segs[i]);
      }
      if (lines.length >= limit) {
        if (p < paras.length - 1 || breakLine(ctx, para, maxWidth).length > segs.length) truncated = true;
        break;
      }
    }

    if (lines.length > limit) {
      lines.length = limit;
      truncated = true;
    }

    if (truncated && lines.length) {
      /* 末行加省略号，超宽就砍字 */
      let last = lines[lines.length - 1];
      const ell = '…';
      while (last.length > 1 && measure(ctx, last) + measure(ctx, ell) > maxWidth) {
        last = last.slice(0, -1);
      }
      lines[lines.length - 1] = last + ell;
    }

    return { lines: lines, truncated: truncated };
  }

  /* 单行截断（标题用） */
  /* 单行省略也要缓存：标题级一屏 61 张卡，每张都从第一个字开始量到超宽为止。
     文字没变，量出来的结果也不会变 —— 没必要每帧重算一遍。 */
  function ellipsis(ctx, text, maxWidth) {
    const s = String(text || '');
    if (!s) return '';
    const key = ctx.font + '|' + maxWidth + '|' + s;
    const hit = ellCache.get(key);
    if (hit !== undefined) return hit;

    let out;
    if (measure(ctx, s) <= maxWidth) {
      out = s;
    } else {
      let cur = '';
      let w = 0;
      const ellW = measure(ctx, '…');
      for (let i = 0; i < s.length; i++) {
        const cw = measure(ctx, s[i]);
        if (w + cw > maxWidth - ellW) break;
        cur += s[i];
        w += cw;
      }
      out = cur + '…';
    }

    if (ellCache.size >= WRAP_MAX) ellCache.clear();
    ellCache.set(key, out);
    return out;
  }

  TS.Text = {
    wrap: wrap,
    ellipsis: ellipsis,
    measure: measure,
    resetCache: resetCache
  };
})();
