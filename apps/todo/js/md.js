/*!
 * 事项台 · 备注 markdown 增强 (md.js)
 * ================================================================
 * 为什么需要这一层
 *   「日程台」的备注就是一句 `esc(t.note)` 直出：单行、超出省略、
 *   `## 标题` 和 `| 表格 |` 原样显示。而需求明确要「markdown 大文本框，
 *   按情况自己定模板」—— 输入 side 能满足（textarea），显示 side 不满足。
 *
 * 做法
 *   1. 自带一个零依赖 markdown 渲染器（不引第三方库：这页是静态部署，
 *      多一个 CDN 就多一个被墙/被改的可能性）。
 *   2. 用 MutationObserver 盯着它的渲染 —— 它的视图每次都是整段 innerHTML
 *      重建，没法 hook 单个函数，只能事后增强。
 *   3. **只对「看起来像 markdown」的内容动手**。纯文本保持它原本的单行省略样式，
 *      不改它的排版节奏；这是「最小侵入」的底线。
 * ================================================================
 */
(function (root, doc) {
  'use strict';

  /* ================================================================
   * 一、markdown 渲染
   * ================================================================ */

  var ESC_MAP = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return ESC_MAP[c]; });
  }

  /* s 进来时**已经转义过**，这里只处理记号，不碰原始尖括号 */
  function inline(s) {
    var codes = [];
    s = s.replace(/`([^`]+)`/g, function (m, c) {
      codes.push(c);
      return '\u0000C' + (codes.length - 1) + '\u0000';
    });
    /* 链接只放行 http/https/mailto/相对路径，挡掉 javascript: */
    s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, function (m, text, url) {
      var safe = /^(https?:\/\/|mailto:|\/|#)/i.test(url) ? url : '#';
      return '<a href="' + safe + '" target="_blank" rel="noopener noreferrer">' + text + '</a>';
    });
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
    s = s.replace(/\u0000C(\d+)\u0000/g, function (m, i) { return '<code>' + codes[+i] + '</code>'; });
    return s;
  }

  function splitRow(line) {
    var s = String(line).trim();
    if (s.charAt(0) === '|') s = s.slice(1);
    if (s.charAt(s.length - 1) === '|') s = s.slice(0, -1);
    return s.split('|').map(function (x) { return x.trim(); });
  }

  function md(src) {
    if (!src) return '';
    var text = String(src).replace(/\r\n?/g, '\n');

    /* ① 围栏代码块先抽成占位符，里面的内容一个字都不能被后续规则碰 */
    var blocks = [];
    text = text.replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, function (m, lang, code) {
      blocks.push('<pre><code>' + esc(code.replace(/\n$/, '')) + '</code></pre>');
      return '\u0000B' + (blocks.length - 1) + '\u0000';
    });

    /* ② 整体转义。⚠️ 顺序是安全的关键：先转义再做记号替换，
          反过来用户写的 <script> 会先被当 HTML 解析出来。 */
    text = esc(text);

    var lines = text.split('\n');
    var out = [];
    var listType = null;
    var inQuote = false;

    function closeList() { if (listType) { out.push('</' + listType + '>'); listType = null; } }
    function closeQuote() { if (inQuote) { out.push('</blockquote>'); inQuote = false; } }

    for (var i = 0; i < lines.length; i++) {
      var t = lines[i].trim();

      if (!t) { closeList(); closeQuote(); continue; }

      var bm = t.match(/^\u0000B(\d+)\u0000$/);
      if (bm) { closeList(); closeQuote(); out.push(blocks[+bm[1]]); continue; }

      if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { closeList(); closeQuote(); out.push('<hr>'); continue; }

      var hm = t.match(/^(#{1,4})\s+(.*)$/);
      if (hm) {
        closeList(); closeQuote();
        out.push('<h' + hm[1].length + '>' + inline(hm[2]) + '</h' + hm[1].length + '>');
        continue;
      }

      var qm = t.match(/^&gt;\s?(.*)$/);       // 已转义，> 变成 &gt;
      if (qm) {
        closeList();
        if (!inQuote) { out.push('<blockquote>'); inQuote = true; }
        out.push('<p>' + inline(qm[1]) + '</p>');
        continue;
      } else { closeQuote(); }

      /* 表格：本行是 |...| 且下一行是 |---|---|
         ⚠️ 必须排在普通段落之前，否则表头先被吃掉，只剩一堆竖线 */
      if (/^\|.*\|$/.test(t) && i + 1 < lines.length &&
          /^\|[\s:|-]+\|$/.test(lines[i + 1].trim()) && /-/.test(lines[i + 1])) {
        closeList(); closeQuote();
        var headCells = splitRow(t);
        i += 2;                                  // 跳过表头与分隔行
        var bodyRows = [];
        while (i < lines.length && /^\|.*\|$/.test(String(lines[i]).trim())) {
          bodyRows.push(splitRow(String(lines[i]).trim()));
          i++;
        }
        i--;                                     // 外层 for 还会 +1
        var tb = ['<table><thead><tr>'];
        headCells.forEach(function (c) { tb.push('<th>' + inline(c) + '</th>'); });
        tb.push('</tr></thead><tbody>');
        bodyRows.forEach(function (r) {
          tb.push('<tr>');
          for (var ci = 0; ci < headCells.length; ci++) {
            tb.push('<td>' + inline(r[ci] == null ? '' : r[ci]) + '</td>');
          }
          tb.push('</tr>');
        });
        tb.push('</tbody></table>');
        out.push(tb.join(''));
        continue;
      }

      /* 任务列表 - [ ] / - [x] */
      var tm = t.match(/^[-*+]\s+\[([ xX])\]\s*(.*)$/);
      if (tm) {
        closeList();
        var checked = tm[1].toLowerCase() === 'x';
        out.push('<div class="md-task"><span class="md-box' + (checked ? ' on' : '') + '">' +
          (checked ? '✓' : '') + '</span>' + inline(tm[2]) + '</div>');
        continue;
      }

      var um = t.match(/^[-*+]\s+(.*)$/);
      if (um) {
        if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
        out.push('<li>' + inline(um[1]) + '</li>');
        continue;
      }

      var om = t.match(/^\d+[.)]\s+(.*)$/);
      if (om) {
        if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; }
        out.push('<li>' + inline(om[1]) + '</li>');
        continue;
      }

      closeList();
      out.push('<p>' + inline(t) + '</p>');
    }
    closeList(); closeQuote();

    return '<div class="md-body">' + out.join('\n') + '</div>';
  }

  /* ================================================================
   * 二、判断要不要渲染
   * ================================================================ */

  /**
   * 只有含块级结构的才渲染。
   * 纯文本（比如「等委办局回话」）原样保留 —— 多一层包裹没有收益。
   */
  function looksLikeMd(s) {
    var v = String(s || '');
    if (!v) return false;
    if (/(^|\n)\s*(#{1,4}\s|[-*+]\s|\d+[.)]\s|\||&gt;\s|```)/.test(v)) return true;
    if (/(\*\*|__|~~|`[^`\n]+`)/.test(v)) return true;
    return false;
  }

  /**
   * 把 markdown 压成一行纯文字摘要 —— 给**列表卡片**用。
   *
   * 为什么列表里不渲染整块富文本：
   * 试过直接 clamp 4 行，但 `-webkit-line-clamp` 管不了 table/pre 这类块级元素，
   * 一张表格能把卡片撑成半屏，列表就彻底没法扫读了。
   * 列表的职责是「一眼扫完今天有哪些事」，细节该展开的时候再展开。
   */
  function plain(s) {
    return String(s || '')
      .replace(/```[\s\S]*?```/g, ' ［代码］')          /* 代码块整体折叠 */
      .replace(/^#{1,4}\s+/gm, '')                     /* 标题记号 */
      .replace(/^\s*[-*+]\s+\[[ xX]\]\s*/gm, '')       /* 任务框 */
      .replace(/^\s*[-*+]\s+/gm, '')                   /* 无序列表点 */
      .replace(/^\s*\d+[.)]\s+/gm, '')                 /* 有序列表号 */
      .replace(/^\s*&gt;\s?/gm, '')                    /* 引用符（已转义形态） */
      .replace(/^\s*>\s?/gm, '')
      .replace(/^\s*\|?[\s:|-]{5,}\|?\s*$/gm, '')      /* 表格分隔行整行丢掉 */
      .replace(/\|/g, ' ')                             /* 表格竖线 */
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')            /* 图片 */
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')         /* 链接只留文字 */
      .replace(/[*_~`]/g, '')                          /* 强调记号 */
      .replace(/\s+/g, ' ')                            /* 换行/多空格统一压成单空格 */
      .trim();
  }

  /* ================================================================
   * 三、样式（集中注入，方便日后它升级时只改这一个文件）
   * ================================================================ */

  var CSS = [
    /* 详情块：从「原样文本」放开成可滚动的富文本区 */
    '.dt-note.md-on{white-space:normal;max-height:340px;overflow:auto}',

    /* 渲染后的通用排版 */
    '.md-body{font-size:12.5px;line-height:1.65;color:var(--text-2)}',
    '.md-body>:first-child{margin-top:0}',
    '.md-body>:last-child{margin-bottom:0}',
    '.md-body p{margin:3px 0}',
    '.md-body h1,.md-body h2,.md-body h3,.md-body h4{margin:8px 0 4px;font-size:13px;',
    'font-weight:700;color:var(--text);line-height:1.4}',
    '.md-body h1{font-size:14.5px}.md-body h2{font-size:13.5px}',
    '.md-body ul,.md-body ol{margin:3px 0;padding-left:17px}',
    '.md-body li{margin:1.5px 0}',
    '.md-body code{background:rgba(0,0,0,.055);padding:1px 4px;border-radius:3px;',
    'font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:.92em}',
    '.md-body pre{background:rgba(0,0,0,.045);padding:8px 10px;border-radius:6px;',
    'overflow:auto;margin:5px 0}',
    '.md-body pre code{background:none;padding:0}',
    '.md-body blockquote{margin:4px 0;padding:2px 0 2px 9px;border-left:2px solid var(--line-strong,rgba(0,0,0,.15));',
    'color:var(--text-3)}',
    '.md-body blockquote p{margin:1px 0}',
    '.md-body table{border-collapse:collapse;margin:5px 0;font-size:12px;width:100%}',
    '.md-body th,.md-body td{border:1px solid rgba(0,0,0,.11);padding:3px 7px;text-align:left}',
    '.md-body th{background:rgba(0,0,0,.035);font-weight:600;color:var(--text)}',
    '.md-body hr{border:none;border-top:1px solid rgba(0,0,0,.1);margin:7px 0}',
    '.md-body a{color:var(--brand,#177CB0);text-decoration:none}',
    '.md-body a:hover{text-decoration:underline}',
    '.md-body .md-task{display:flex;gap:6px;align-items:flex-start;margin:2px 0}',
    '.md-body .md-box{flex:none;width:13px;height:13px;border:1.5px solid rgba(0,0,0,.22);',
    'border-radius:3px;margin-top:2px;display:flex;align-items:center;justify-content:center;',
    'font-size:9px;line-height:1;color:#fff}',
    '.md-body .md-box.on{background:var(--brand,#177CB0);border-color:var(--brand,#177CB0)}',

    /* 编辑器里的备注：真正做成「大文本框」 */
    '#edNote{min-height:168px;line-height:1.7;resize:vertical;font-family:inherit}',

    /* 编辑器预览区 */
    '.td-md-bar{display:flex;align-items:center;gap:6px;margin:-2px 0 5px}',
    '.td-md-tab{font-size:11.5px;padding:2px 9px;border-radius:6px;cursor:pointer;',
    'border:1px solid var(--line,#E6DDCB);background:transparent;color:var(--text-3);',
    'font-family:inherit}',
    '.td-md-tab.on{background:var(--brand-soft,#E7F2F8);border-color:var(--brand,#177CB0);',
    'color:var(--brand,#177CB0)}',
    '.td-md-pv{display:none;min-height:168px;max-height:420px;overflow:auto;padding:10px 12px;',
    'border:1px solid var(--line,#E6DDCB);border-radius:8px;background:var(--panel-2,#FBF7EE)}',
    '.td-md-pv.on{display:block}',
    '.td-md-pv .md-body{font-size:13px}'
  ].join('');

  function injectCss() {
    if (doc.getElementById('tdMdCss')) return;
    var s = doc.createElement('style');
    s.id = 'tdMdCss';
    s.textContent = CSS;
    doc.head.appendChild(s);
  }

  /* ================================================================
   * 四、增强
   * ================================================================ */

  /**
   * 备注增强，分两种处理：
   *   列表卡片（.task-note / .tcard-note）→ 压成一行纯文字摘要，保持它的单行省略样式
   *   详情块（.dt-note）                  → 渲染完整 markdown
   */
  function enhanceNotes() {
    /* ---- 列表卡片：只换文字，不动布局 ---- */
    var cards = doc.querySelectorAll('.task-note:not([data-md]), .tcard-note:not([data-md])');
    for (var i = 0; i < cards.length; i++) {
      var el = cards[i];
      el.setAttribute('data-md', '1');
      var raw = el.textContent || '';
      if (!looksLikeMd(raw)) continue;
      el.textContent = plain(raw);   /* textContent 赋值天然安全，不会注入 HTML */
    }

    /* ---- 详情块：完整渲染 ---- */
    var details = doc.querySelectorAll('.dt-note:not([data-md])');
    for (var j = 0; j < details.length; j++) {
      var d = details[j];
      d.setAttribute('data-md', '1');
      var r2 = d.textContent || '';
      if (!looksLikeMd(r2)) continue;
      d.classList.add('md-on');
      d.innerHTML = md(r2);
    }
  }

  /**
   * 编辑器的备注框 → 加「编辑 / 预览」切换。
   * ⚠️ 它的编辑器每次打开都是新节点，所以必须每次重新挂（用 data-md 标记防重复）。
   */
  function enhanceEditor() {
    var ta = doc.getElementById('edNote');
    if (!ta || ta.getAttribute('data-md')) return;
    ta.setAttribute('data-md', '1');

    var wrap = ta.parentNode;
    if (!wrap) return;

    var bar = doc.createElement('div');
    bar.className = 'td-md-bar';
    bar.innerHTML =
      '<button type="button" class="td-md-tab on" data-mode="edit">编辑</button>' +
      '<button type="button" class="td-md-tab" data-mode="preview">预览</button>' +
      '<span style="font-size:11px;color:var(--text-3);margin-left:auto">支持 markdown</span>';

    var pv = doc.createElement('div');
    pv.className = 'td-md-pv';

    ta.parentNode.insertBefore(bar, ta);
    ta.parentNode.insertBefore(pv, ta.nextSibling);

    function render() {
      var v = ta.value;
      pv.innerHTML = v.trim() ? md(v) : '<div style="color:var(--text-3);font-size:12.5px">还没有内容</div>';
    }

    bar.addEventListener('click', function (e) {
      var btn = e.target.closest('.td-md-tab');
      if (!btn) return;
      var mode = btn.getAttribute('data-mode');
      bar.querySelectorAll('.td-md-tab').forEach(function (b) { b.classList.toggle('on', b === btn); });
      if (mode === 'preview') {
        render();
        pv.classList.add('on');
        ta.style.display = 'none';
      } else {
        pv.classList.remove('on');
        ta.style.display = '';
        ta.focus();
      }
    });

    /* 打字时如果停在预览态，实时跟着更新 */
    ta.addEventListener('input', function () {
      if (pv.classList.contains('on')) render();
    });
  }

  /* ================================================================
   * 五、监听
   * ================================================================ */

  var timer = null;
  function schedule() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      try { enhanceNotes(); enhanceEditor(); } catch (e) { /* 增强失败不能影响主应用 */ }
    }, 60);
  }

  function start() {
    injectCss();
    schedule();
    var mo = new MutationObserver(schedule);
    mo.observe(doc.body, { childList: true, subtree: true });
  }

  /* 对外暴露 md，供将来别的模块复用 */
  root.TDMd = { render: md, plain: plain, looksLike: looksLikeMd, esc: esc };

  if (doc.readyState === 'loading') {
    doc.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})(window, document);
