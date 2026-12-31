/* ============================================================
   思想集 · Markdown 渲染
   ------------------------------------------------------------
   零依赖的轻量实现，只覆盖个人笔记里真正会用到的语法：
     标题 / 粗体 / 斜体 / 删除线 / 行内代码 / 代码块 /
     有序无序列表 / 引用 / 分隔线 / 链接 / 表格 / 段落

   ⚠️ 安全：先整体转义再放行白名单语法，绝不把原文直接塞进 innerHTML。
      链接只允许 http(s) 和站内相对路径，挡掉 javascript: 这类。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  function esc(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function safeUrl(u) {
    const s = String(u || '').trim();
    if (/^(https?:|mailto:|\/|\.\/|\.\.\/|#)/i.test(s)) return s;
    return '';
  }

  /* 行内语法。输入必须是已经转义过的文本 */
  function inline(s) {
    let out = s;

    /* 行内代码先占位，避免里面的星号被当成强调 */
    const codes = [];
    out = out.replace(/`([^`]+)`/g, function (_, code) {
      codes.push(code);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });

    /* 链接 [文字](地址) */
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (m, text, url) {
      const u = safeUrl(url);
      if (!u) return text;
      const ext = /^https?:/i.test(u);
      return '<a href="' + esc(u) + '"' + (ext ? ' target="_blank" rel="noopener noreferrer"' : '') + '>' + text + '</a>';
    });

    /* 裸链接 */
    out = out.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, function (m, pre, url) {
      return pre + '<a href="' + esc(url) + '" target="_blank" rel="noopener noreferrer">' + url + '</a>';
    });

    /* 粗体 / 斜体 / 删除线 —— 顺序：先粗后斜，避免三个星号打架 */
    out = out.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
    out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    out = out.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    out = out.replace(/(^|[^_])__([^_]+)__/g, '$1<strong>$2</strong>');

    /* 换行符还原 */
    out = out.replace(/\u0000C(\d+)\u0000/g, function (_, i) {
      return '<code>' + codes[Number(i)] + '</code>';
    });

    return out;
  }

  function isTableSep(line) {
    return /^\s*\|?[\s:-]*-[-\s:|]*\|?\s*$/.test(line) && line.indexOf('-') >= 0 && line.indexOf('|') >= 0;
  }

  function splitRow(line) {
    let s = line.trim();
    if (s.startsWith('|')) s = s.slice(1);
    if (s.endsWith('|')) s = s.slice(0, -1);
    return s.split('|').map((c) => c.trim());
  }

  function render(src) {
    if (!src) return '';

    const text = String(src).replace(/\r\n?/g, '\n');

    /* 代码块先整体抽出来，占位保护 */
    const blocks = [];
    const staged = text.replace(/```([a-zA-Z0-9_+-]*)\n?([\s\S]*?)```/g, function (_, lang, code) {
      blocks.push({ lang: lang || '', code: code.replace(/\n$/, '') });
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    });

    const lines = staged.split('\n');
    const html = [];
    let i = 0;

    function flushPara(buf) {
      if (!buf.length) return;
      const joined = buf.join('\n').replace(/\n/g, '<br>');
      html.push('<p>' + inline(esc(joined)) + '</p>');
      buf.length = 0;
    }

    const para = [];

    while (i < lines.length) {
      const line = lines[i];

      /* 代码块占位 */
      const bm = line.match(/^\u0000B(\d+)\u0000$/);
      if (bm) {
        flushPara(para);
        const b = blocks[Number(bm[1])];
        html.push('<pre><code' + (b.lang ? ' class="lang-' + esc(b.lang) + '"' : '') + '>' + esc(b.code) + '</code></pre>');
        i++;
        continue;
      }

      /* 空行 */
      if (/^\s*$/.test(line)) {
        flushPara(para);
        i++;
        continue;
      }

      /* 分隔线 */
      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
        flushPara(para);
        html.push('<hr>');
        i++;
        continue;
      }

      /* 标题 */
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        flushPara(para);
        const lv = Math.min(h[1].length, 4);
        html.push('<h' + lv + '>' + inline(esc(h[2].trim())) + '</h' + lv + '>');
        i++;
        continue;
      }

      /* 表格 */
      if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        flushPara(para);
        const head = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].indexOf('|') >= 0 && !/^\s*$/.test(lines[i])) {
          rows.push(splitRow(lines[i]));
          i++;
        }
        let t = '<table><thead><tr>';
        head.forEach((c) => { t += '<th>' + inline(esc(c)) + '</th>'; });
        t += '</tr></thead><tbody>';
        rows.forEach((r) => {
          t += '<tr>';
          for (let c = 0; c < head.length; c++) {
            t += '<td>' + inline(esc(r[c] === undefined ? '' : r[c])) + '</td>';
          }
          t += '</tr>';
        });
        t += '</tbody></table>';
        html.push(t);
        continue;
      }

      /* 引用 */
      if (/^\s*>\s?/.test(line)) {
        flushPara(para);
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          buf.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        html.push('<blockquote>' + renderInlineBlock(buf) + '</blockquote>');
        continue;
      }

      /* 列表 */
      const ulm = line.match(/^\s*[-*+]\s+(.*)$/);
      const olm = line.match(/^\s*(\d+)[.)]\s+(.*)$/);
      if (ulm || olm) {
        flushPara(para);
        const ordered = !!olm;
        const items = [];
        while (i < lines.length) {
          const l = lines[i];
          const m = ordered ? l.match(/^\s*(\d+)[.)]\s+(.*)$/) : l.match(/^\s*[-*+]\s+(.*)$/);
          if (!m) break;
          /* 缩进 2 格以上当作子内容继续同一个 li */
          items.push(ordered ? m[2] : m[1]);
          i++;
          while (i < lines.length && /^\s{2,}\S/.test(lines[i])) {
            items[items.length - 1] += ' ' + lines[i].trim();
            i++;
          }
        }
        const tag = ordered ? 'ol' : 'ul';
        let t = '<' + tag + '>';
        items.forEach((it) => { t += '<li>' + inline(esc(it)) + '</li>'; });
        t += '</' + tag + '>';
        html.push(t);
        continue;
      }

      para.push(line);
      i++;
    }

    flushPara(para);
    return html.join('\n');
  }

  function renderInlineBlock(buf) {
    const parts = [];
    let para = [];
    buf.forEach((l) => {
      if (/^\s*$/.test(l)) {
        if (para.length) { parts.push('<p>' + inline(esc(para.join(' '))) + '</p>'); para = []; }
      } else {
        para.push(l);
      }
    });
    if (para.length) parts.push('<p>' + inline(esc(para.join(' '))) + '</p>');
    return parts.join('');
  }

  /* 摘要预览：把 Markdown 压成一行纯文本 */
  function toPlain(src) {
    return TS.Schema.plain(src);
  }

  TS.Markdown = { render: render, toPlain: toPlain, esc: esc };
})();
