/* ============================================================
   学习库 · 核心层（零依赖）
   工具函数 / Markdown / Toast / Modal
   ============================================================ */
(function (root) {
  'use strict';

  /* ---------- DOM ---------- */
  function $(id) { return document.getElementById(id); }
  function el(tag, cls, html) {
    var d = document.createElement(tag);
    if (cls) d.className = cls;
    if (html != null) d.innerHTML = html;
    return d;
  }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }
  function attr(s) { return esc(s).replace(/"/g, '&quot;'); }
  function clear(node) { while (node.firstChild) node.removeChild(node.firstChild); }

  /* ---------- 数字/日期 ---------- */
  function pad(n) { return String(n).padStart(2, '0'); }
  function todayStr(d) {
    var t = d ? new Date(d) : new Date();
    return t.getFullYear() + '-' + pad(t.getMonth() + 1) + '-' + pad(t.getDate());
  }
  function addDays(s, n) {
    var d = new Date(s + 'T00:00:00');
    d.setDate(d.getDate() + n);
    return todayStr(d);
  }
  function diffDays(a, b) {   // b - a，单位天
    var x = new Date(a + 'T00:00:00'), y = new Date(b + 'T00:00:00');
    return Math.round((y - x) / 86400000);
  }
  function mondayOf(s) {
    var d = new Date(s + 'T00:00:00');
    var w = (d.getDay() + 6) % 7;   // 周一=0
    d.setDate(d.getDate() - w);
    return todayStr(d);
  }
  function fmtDate(s) { return String(s || '').slice(5).replace('-', '/'); }
  function pct(x) { return Math.round(Number(x || 0) * 100); }
  function trimNum(n) { return Math.round(Number(n) * 10) / 10; }
  function fmtMin(ms) { return Math.max(0, Math.round(Number(ms || 0) / 60000)); }
  /* 让 textarea 随内容长高（到 capPx 之后改成内部滚动）。
     ⚠️ 为什么必须有：编辑题库里各个框写死 `rows=3/4/2`，而题干常带 markdown 表格，
        3 行根本看不全；`resize: vertical` 那个手柄在 iPad 上压根不存在。
     ⚠️ 每次 input 都要再调一次（内容变短时也要收回去），所以调用点放在 input 监听里。 */
  function autoGrow(ta, capPx) {
    if (!ta) return;
    var cap = capPx || Math.max(180, Math.round((window.innerHeight || 800) * 0.45));
    ta.style.height = 'auto';
    var h = ta.scrollHeight;
    ta.style.height = Math.min(h, cap) + 'px';
    ta.style.overflowY = h > cap ? 'auto' : 'hidden';
  }

  /* 列表/预览用的「题干一行」。
     ⚠️ 必须**先去掉标记、再截断** —— 反过来会把配对的 `**` 切成一半，
        星号就直接露在界面上了（2026-10-20 自检的 starScan 抓到的正是这种：
        `...分别为 **…`，因为 slice(0,26) 正好切在 `**` 中间）。
     只去不会误伤正文的标记（**加粗** / ~~删除~~ / `代码` / 表格竖线），
     不动 * _ # —— 那可能是 C#、snake_case、标题号。 */
  function plain(src, max) {
    var t = String(src == null ? '' : src)
      .replace(/\*\*|~~|`/g, '')
      .replace(/\|/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!max || t.length <= max) return t;
    return t.slice(0, max) + '…';
  }

  /* 给人看的时长：**不足 60 秒就显示秒**。
     ⚠️ 为什么要单独一个：`fmtMin` 把 40 秒四舍五入成「0 分钟」或「1 分钟」，
        用户看到「每次练习平均 0 分钟」就是被这个坑到的 —— 数字对不上直觉，
        会让人怀疑整个统计页（而真正的问题是另一个 bug：耗时没记，见 practice.js 的 pickRec）。
        现在：`45 秒` / `1.5 分钟` / `23 分钟`。 */
  function dur(ms) {
    var n = Math.max(0, Number(ms || 0));
    if (!n) return '0 秒';
    var sec = n / 1000;
    if (sec < 60) return Math.round(sec) + ' 秒';
    var m = sec / 60;
    if (m >= 60) { var h1 = (m / 60).toFixed(1); if (h1.slice(-2) === '.0') h1 = h1.slice(0, -2); return h1 + ' 小时'; }
    if (m < 10) { var t1 = m.toFixed(1); if (t1.slice(-2) === '.0') t1 = t1.slice(0, -2); return t1 + ' 分钟'; }
    return String(Math.round(m)) + ' 分钟';
  }
  function mmss(ms) {
    var s = Math.floor(Math.max(0, Number(ms || 0)) / 1000);
    return Math.floor(s / 60) + ':' + pad(s % 60);
  }

  /* ---------- Markdown（极简，零依赖）----------
     安全前提：一律「先 esc() 转义 → 再做替换」，不接受任何原始 HTML。
     ⚠️ 2026-10-16 补了两件事（用户题库里 AI 生成的题干大量用这两个）：
        · **表格**（进度网络图的工期表、EAC 计算表）—— 没有它，表格会被揉成一行带 <br>
          的竖线文字，比不渲染还难看。要**严格**识别（第 2 行必须是分隔行），
          否则题干里随手一个 `|` 就会被当成表格。
        · **嵌套列表**（组织结构的层级就是靠缩进表达的）—— 原来只有单层，
          `  - 子项` 会被拍平成同级，层级信息直接丢。 */
  function mdInline(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/\*([^*]+)\*/g, '<em>$1</em>')
      .replace(/~~([^~]+)~~/g, '<del>$1</del>')
      .replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, function (m, t, u) {
        return /^(https?:\/\/|mailto:|\/|#)/i.test(u)
          ? '<a href="' + u + '" target="_blank" rel="noopener">' + t + '</a>' : m;
      });
  }

  /* 表格的一行 → 单元格数组。两边有没有竖线都认：`| a | b |` 与 `a | b` 同义 */
  function mdCells(line) {
    var t = line.trim();
    if (t.charAt(0) === '|') t = t.slice(1);
    if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
    return t.split('|').map(function (c) { return c.trim(); });
  }
  /* 分隔行：|---|:--:|---| （每格至少 2 个横线，可带对齐冒号） */
  function mdIsSep(line) {
    if (line.indexOf('-') < 0) return false;
    return mdCells(line).every(function (c) { return /^:?-{2,}:?$/.test(c); });
  }
  function mdAlign(line) {
    return mdCells(line).map(function (c) {
      if (/^:-+:$/.test(c)) return 'center';
      if (/^-+:$/.test(c)) return 'right';
      return '';
    });
  }

  function md(src) {
    if (!src || !String(src).trim()) return '<p class="hint-inline">（空）</p>';
    var lines = String(src).replace(/\r\n/g, '\n').split('\n');
    var out = [], para = [];

    /* 列表层级：每一层 { t:'ul'|'ol', indent, items:[{text, sub:[…]}] }
       ⚠️ 用「缩进比较 + 栈」而不是正则子组：markdown 的层级在缩进里，
       而缩进宽度各写各的（2 空格/4 空格/Tab 都有）。 */
    var stack = [];
    function renderList(L) {
      return '<' + L.t + '>' + L.items.map(function (it) {
        return '<li>' + it.text + it.sub.map(renderList).join('') + '</li>';
      }).join('') + '</' + L.t + '>';
    }
    /* 收掉最里面一层：有父级就挂进父级**最后一个 li** 的 sub（这才是嵌套），
       没有父级就落到最终输出里。
       ⚠️ 层级**只在 pop 时挂**，创建时不要挂 —— 两边都挂会出现整段嵌套重复两遍
       （我第一版就是这么错的，一眼看去像"列表内容翻倍"）。 */
    function popLevel() {
      var L = stack.pop();
      if (stack.length) {
        var parent = stack[stack.length - 1];
        parent.items[parent.items.length - 1].sub.push(L);
      } else out.push(renderList(L));
    }
    function flushList() { while (stack.length) popLevel(); }
    function flushPara() { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } }
    function flushAll() { flushPara(); flushList(); }

    function addItem(t, indent, text) {
      flushPara();
      /* 收掉「比当前更深」以及「同深但换了列表类型」的层 */
      while (stack.length && (indent < stack[stack.length - 1].indent ||
        (indent === stack[stack.length - 1].indent && stack[stack.length - 1].t !== t))) popLevel();
      var top = stack[stack.length - 1];
      if (!top || indent > top.indent) stack.push({ t: t, indent: indent, items: [] });
      stack[stack.length - 1].items.push({ text: text, sub: [] });
    }

    for (var i = 0; i < lines.length; i++) {
      var raw = lines[i];

      /* ---------- 表格 ---------- */
      if (/^\s{0,3}\|/.test(raw) && i + 1 < lines.length && mdIsSep(lines[i + 1])) {
        flushAll();
        var head = mdCells(raw), align = mdAlign(lines[i + 1]);
        var rows = [];
        var j = i + 2;
        while (j < lines.length && /^\s{0,3}\|/.test(lines[j])) { rows.push(mdCells(lines[j])); j++; }
        var cell = function (v, k) {
          var a = align[k] ? ' style="text-align:' + align[k] + '"' : '';
          return '<td' + a + '>' + mdInline(esc(v == null ? '' : v)) + '</td>';
        };
        var html = '<div class="md-tbl"><table><thead><tr>' +
          head.map(function (v, k) {
            var a = align[k] ? ' style="text-align:' + align[k] + '"' : '';
            return '<th' + a + '>' + mdInline(esc(v)) + '</th>';
          }).join('') + '</tr></thead><tbody>' +
          rows.map(function (r) {
            /* 列数不齐就补齐/截断到表头列数 —— 否则表格会歪 */
            var cells = [];
            for (var k = 0; k < head.length; k++) cells.push(cell(r[k], k));
            return '<tr>' + cells.join('') + '</tr>';
          }).join('') + '</tbody></table></div>';
        out.push(html);
        i = j - 1;
        continue;
      }

      var h = raw.match(/^\s{0,3}(#{1,6})\s+(.*)$/);
      if (h) { flushAll(); out.push('<h4>' + mdInline(esc(h[2])) + '</h4>'); continue; }
      var q = raw.match(/^\s{0,3}>\s?(.*)$/);
      if (q) { flushAll(); out.push('<blockquote>' + mdInline(esc(q[1])) + '</blockquote>'); continue; }
      var ul = raw.match(/^(\s*)[-*+]\s+(.*)$/);
      if (ul) { addItem('ul', ul[1].replace(/\t/g, '  ').length, mdInline(esc(ul[2]))); continue; }
      var ol = raw.match(/^(\s*)\d+\.\s+(.*)$/);
      if (ol) { addItem('ol', ol[1].replace(/\t/g, '  ').length, mdInline(esc(ol[2]))); continue; }
      if (/^\s{0,3}([-*_])\s*\1\s*\1[\s\S]*$/.test(raw)) { flushAll(); out.push('<hr>'); continue; }
      if (!raw.trim()) { flushAll(); continue; }
      flushList();      /* 段落跟在列表后面 → 先把列表收掉 */
      para.push(mdInline(esc(raw)));
    }
    flushAll();
    return out.join('');
  }

  /* ---------- Toast ---------- */
  var toastTimer = null;
  function toast(msg) {
    var t = $('appToast');
    if (!t) { t = el('div', 'app-toast'); t.id = 'appToast'; document.body.appendChild(t); }
    t.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 2600);
  }

  /* ---------- Modal ---------- */
  function modal(opts) {
    var wrap = el('div', 'modal');
    var box = el('div', 'mbox');
    var head = el('div', 'mhead');
    head.innerHTML = '<b>' + esc(opts.title || '') + '</b><span class="sp"></span>';
    if (opts.preview) {
      var pb = el('button', null, opts.previewLabel || '预览');
      pb.onclick = function () { opts.preview(pb); };
      head.appendChild(pb);
    }
    var close = el('button', null, '✕');
    head.appendChild(close);
    var body = el('div', 'mbody');
    var foot = el('div', 'mfoot');
    box.appendChild(head); box.appendChild(body); box.appendChild(foot);
    wrap.appendChild(box);
    document.body.appendChild(wrap);

    function destroy() { wrap.remove(); if (opts.onClose) opts.onClose(); }
    close.onclick = destroy;
    wrap.addEventListener('click', function (e) { if (e.target === wrap) destroy(); });
    document.addEventListener('keydown', function onKey(e) {
      if (e.key === 'Escape') { document.removeEventListener('keydown', onKey); destroy(); }
    });

    return {
      body: body, foot: foot, box: box,
      close: destroy,
      hideHead: function () { head.style.display = 'none'; }
    };
  }

  /* ---------- 其他 ---------- */
  function shuffle(a) {
    a = a.slice();
    for (var i = a.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = a[i]; a[i] = a[j]; a[j] = t;
    }
    return a;
  }
  function norm(s) {   // 答案归一化：忽略空白与常见标点
    return String(s == null ? '' : s).trim().toLowerCase()
      .replace(/[\s，。、,.；;：:！!？?？"'“”‘’（）()【】\[\]]/g, '');
  }
  function uid(prefix) { return (prefix || 'id') + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

  root.U = {
    $: $, el: el, esc: esc, attr: attr, clear: clear,
    pad: pad, todayStr: todayStr, addDays: addDays, diffDays: diffDays, mondayOf: mondayOf,
    fmtDate: fmtDate, pct: pct, trimNum: trimNum, fmtMin: fmtMin, mmss: mmss, dur: dur, plain: plain, autoGrow: autoGrow,
    md: md, mdInline: mdInline,
    toast: toast, modal: modal,
    shuffle: shuffle, norm: norm, uid: uid
  };
})(window);
