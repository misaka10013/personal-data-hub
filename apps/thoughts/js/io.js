/* ============================================================
   思想集 · 导入 / 导出
   ------------------------------------------------------------
   导出分三层，对应「AI 该读多少」的三种场景（这套分层是照你 misaka-cloud
   网关的 brief=1 / 完整目录 / 按 id 取正文 抄的）：

     目录 catalog.md   每条一行：标题 + 状态 + 关联数。几百 token，先读这个
     大纲 outline.md   标题 + 摘要 + 关系，够 AI 理解结构
     全量 thoughts.json 完整数据，含 layout 和修改记录，做备份 / 迁移

   ⚠️ JSON 里 layout 单独包一层：坐标和颜色是「你看它的方式」，
      不是「它在说什么」，AI 提取语义时应当整块跳过。
   ⚠️ 导入走 normalize()，未知字段保留、坏节点修好不丢弃，
      同一份文件重复导入不会产生副本（按 id 去重）。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;

  function stamp() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') +
           '-' + String(d.getDate()).padStart(2, '0') + ' ' +
           String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  }

  function fileStamp() {
    const d = new Date();
    return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
  }

  /* ---------- 第一层：目录 ---------- */
  /* 按主题分组：311 条平铺成一张清单，AI 读起来跟读电话簿一样。
     分组之后它先看到「有哪几个主题、各多少条」，再往下看是谁。
     另外把「归属 → 主题」这类入边从每条的关联里摘掉 —— 分组已经表达了，再列一遍是重复。 */
  function groupByTopic(list) {
    const rels = TS.Store.state.data.relations;
    const map = Object.create(null);
    rels.forEach(function (r) {
      if (r.type === 'abstracts') (map[r.to] = map[r.to] || []).push(r.from);
    });
    const byId = Object.create(null);
    list.forEach(function (t) { byId[t.id] = t; });

    const groups = [];
    const used = Object.create(null);
    list.filter(function (t) { return t.kind === 'topic'; }).forEach(function (tp) {
      const kids = (map[tp.id] || []).map(function (id) { return byId[id]; }).filter(Boolean);
      kids.forEach(function (k) { used[k.id] = true; });
      groups.push({ topic: tp, items: kids });
    });
    groups.sort(function (a, b) { return b.items.length - a.items.length; });
    const loose = list.filter(function (t) { return t.kind !== 'topic' && !used[t.id]; });
    return { groups: groups, loose: loose };
  }

  /* ---------- 第 0 层：概览 ----------
     几百条数据时，AI 第一口该吃的是「有什么」而不是「每一条是什么」。
     这份几百字符，够它判断该往哪个主题下钻。 */
  function buildOverview() {
    const list = TS.Store.alive();
    const data = TS.Store.state.data;
    const g = groupByTopic(list);

    const lines = [];
    lines.push('# 思想集 · 概览');
    lines.push('');
    lines.push(stamp() + ' · ' + list.length + ' 条思想 / ' + data.relations.length + ' 条关联 / ' + g.groups.length + ' 个主题');
    lines.push('');
    lines.push('> 这是最小的一层，只告诉你「有什么」。要细节就按主题名或 id 往下取，别让我一次吐全部。');
    lines.push('');

    const st = TS.Store.stats();
    lines.push('## 状态分布');
    lines.push('');
    lines.push('- 已定 ' + st.settled + ' · 存疑 ' + st.doubting + ' · 已弃 ' + st.dropped +
      (st.pending ? ' · **待审 ' + st.pending + '**（AI 写的，还没人看过）' : ''));
    lines.push('');

    const kinds = {};
    list.forEach(function (t) { kinds[t.kind] = (kinds[t.kind] || 0) + 1; });
    const kindTxt = S.KIND_ORDER.filter(function (k) { return kinds[k]; })
      .map(function (k) { return S.KIND[k].label + ' ' + kinds[k]; }).join(' · ');
    lines.push('- 类型：' + kindTxt);
    lines.push('');

    lines.push('## 主题');
    lines.push('');
    g.groups.forEach(function (gr) {
      const doubting = gr.items.filter(function (t) { return t.status === 'doubting'; }).length;
      const extra = doubting ? '（' + doubting + ' 条存疑）' : '';
      lines.push('- **' + (gr.topic.title || '未命名') + '** `' + gr.topic.id + '` — ' + gr.items.length + ' 条' + extra);
    });
    if (g.loose.length) {
      lines.push('- （未归入主题）— ' + g.loose.length + ' 条');
    }
    lines.push('');
    return lines.join('\n');
  }

  /* ---------- 第一层：目录 ---------- */
  function buildCatalog() {
    const list = TS.Store.alive();
    const data = TS.Store.state.data;
    const g = groupByTopic(list);

    const lines = [];
    lines.push('# 思想集 · 目录');
    lines.push('');
    lines.push(stamp() + ' · 共 **' + list.length + '** 条思想 · **' + data.relations.length + '** 条关联');
    lines.push('');
    lines.push('> 每条一行：标题 + id + 非「已定」的状态。要正文就按 id 取。');
    lines.push('');

    if (!list.length) {
      lines.push('（空）');
      return lines.join('\n');
    }

    function row(t) {
      const mark = t.status === 'settled' ? '' : ' · ' + (S.STATUS[t.status] || S.STATUS.settled).label;
      const kind = (t.kind && t.kind !== 'view') ? ' · ' + S.KIND[t.kind].label : '';
      const scene = (t.scene && S.SCENE[t.scene]) ? ' · ' + S.SCENE[t.scene].label : '';
      return '- ' + (t.title || '未命名') + ' `' + t.id + '`' + mark + kind + scene;
    }

    g.groups.forEach(function (gr) {
      lines.push('## ' + (gr.topic.title || '未命名') + ' · ' + gr.items.length + ' 条');
      lines.push('');
      gr.items.forEach(function (t) { lines.push(row(t)); });
      lines.push('');
    });

    if (g.loose.length) {
      lines.push('## 未归入主题 · ' + g.loose.length + ' 条');
      lines.push('');
      g.loose.forEach(function (t) { lines.push(row(t)); });
      lines.push('');
    }

    const iso = list.filter(function (t) { return TS.Store.degree(t.id) === 0; });
    if (iso.length) {
      lines.push('## 完全孤立的 · ' + iso.length + ' 条');
      lines.push('');
      iso.forEach(function (t) { lines.push(row(t)); });
      lines.push('');
    }

    return lines.join('\n');
  }

  /* ---------- 第二层：大纲 ---------- */
  function buildOutline() {
    const list = TS.Store.alive();
    const data = TS.Store.state.data;
    const g = groupByTopic(list);
    const lines = [];

    lines.push('# 思想集 · 大纲');
    lines.push('');
    lines.push(stamp() + ' · 共 ' + list.length + ' 条思想 · ' + data.relations.length + ' 条关联');
    lines.push('');
    lines.push('> 按主题分组。每条给标题、id、状态、摘要；只有跨主题的关系才列出来（归属关系已由分组表达）。');
    lines.push('');

    function block(t) {
      const mark = t.status === 'settled' ? '' : ' · ' + (S.STATUS[t.status] || S.STATUS.settled).label;
      lines.push('### ' + (t.title || '未命名') + '  `' + t.id + '`' + mark);
      lines.push('');
      if (t.summary) lines.push(oneLine(t.summary, 160));
      if (t.summary) lines.push('');

      /* 只列跨主题的关系：归属边是分组本身，列出来每条都重复一次 */
      const rels = TS.Store.relsOf(t.id).filter(function (r) { return r.type !== 'abstracts'; });
      if (rels.length) {
        rels.forEach(function (r) {
          const def = S.REL[r.type] || S.REL.relates;
          const out = r.from === t.id;
          const other = TS.Store.get(out ? r.to : r.from);
          if (!other) return;
          lines.push('- `[' + def.label + ']` ' + (out ? '→' : '←') + ' ' + (other.title || '未命名') + ' `' + other.id + '`');
        });
        lines.push('');
      }
    }

    g.groups.forEach(function (gr) {
      lines.push('## ' + (gr.topic.title || '未命名') + ' · ' + gr.items.length + ' 条');
      lines.push('');
      if (gr.topic.summary) { lines.push('> ' + oneLine(gr.topic.summary, 120)); lines.push(''); }
      gr.items.forEach(block);
    });

    if (g.loose.length) {
      lines.push('## 未归入主题 · ' + g.loose.length + ' 条');
      lines.push('');
      g.loose.forEach(block);
    }

    if (!list.length) lines.push('（空）');
    return lines.join('\n');
  }

  /* ---------- 第三层：全量 ---------- */
  function buildJSON() {
    const data = TS.Store.exportData();
    const out = {
      schema: S.SCHEMA_ID,
      generated_at: S.nowISO(),
      note: 'layout 是画布位置与配色，属于视图数据，不是思想内容；提取语义时可整块跳过。',
      thoughts: data.thoughts,
      relations: data.relations,
      settings: data.settings
    };
    return JSON.stringify(out, null, 2);
  }

  /* 单条导出（面板里那条） */
  function buildOne(id) {
    const t = TS.Store.get(id);
    if (!t) return '';
    const rels = TS.Store.relsOf(id);
    const lines = [];
    lines.push('# ' + (t.title || '未命名'));
    lines.push('');
    lines.push('- **id**：`' + t.id + '`');
    lines.push('- **状态**：' + (S.STATUS[t.status] || S.STATUS.settled).label);
    if (t.summary) { lines.push(''); lines.push('> ' + t.summary); }
    if (t.content && t.content.trim()) { lines.push(''); lines.push(t.content.trim()); }
    if (rels.length) {
      lines.push('');
      lines.push('## 关联');
      lines.push('');
      rels.forEach(function (r) {
        const def = S.REL[r.type] || S.REL.relates;
        const out = r.from === id;
        const other = TS.Store.get(out ? r.to : r.from);
        if (!other) return;
        lines.push('- `[' + def.label + ']` ' + (out ? '→' : '←') + ' ' + (other.title || '未命名'));
      });
    }
    lines.push('');
    lines.push('---');
    lines.push('');
    lines.push('创建 ' + S.fmtTime(t.created_at) + ' · 更新 ' + S.fmtTime(t.updated_at));
    return lines.join('\n');
  }

  function oneLine(s, max) {
    const v = String(s || '').replace(/\s+/g, ' ').trim();
    return v.length > max ? v.slice(0, max) + '…' : v;
  }

  /* ---------- 下载 / 复制 ---------- */
  function download(name, text, mime) {
    const blob = new Blob([text], { type: (mime || 'text/plain') + ';charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 400);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; }).catch(function () {
        return fallbackCopy(text);
      });
    }
    return Promise.resolve(fallbackCopy(text));
  }

  function fallbackCopy(text) {
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch (e) {
      return false;
    }
  }

  /* ---------- 对外动作 ---------- */
  function exportCatalog(mode) {
    const text = buildCatalog();
    if (mode === 'copy') {
      copyText(text).then(function (ok) {
        TS.Toast.show(ok ? '目录已复制（约 ' + Math.round(text.length / 2) + ' 字）' : '复制失败，改用下载');
        if (!ok) download('思想集-目录-' + fileStamp() + '.md', text, 'text/markdown');
      });
    } else {
      download('思想集-目录-' + fileStamp() + '.md', text, 'text/markdown');
    }
  }

  function exportOverview(mode) {
    const text = buildOverview();
    if (mode === 'copy') {
      copyText(text).then(function (ok) {
        TS.Toast.show(ok ? '概览已复制（' + text.length + ' 字符，几百 token）' : '复制失败，改用下载');
        if (!ok) download('思想集-概览-' + fileStamp() + '.md', text, 'text/markdown');
      });
    } else {
      download('思想集-概览-' + fileStamp() + '.md', text, 'text/markdown');
    }
  }

  function exportOutline(mode) {
    const text = buildOutline();
    if (mode === 'copy') {
      copyText(text).then(function (ok) {
        TS.Toast.show(ok ? '大纲已复制（约 ' + Math.round(text.length / 2) + ' 字）' : '复制失败，改用下载');
        if (!ok) download('思想集-大纲-' + fileStamp() + '.md', text, 'text/markdown');
      });
    } else {
      download('思想集-大纲-' + fileStamp() + '.md', text, 'text/markdown');
    }
  }

  function exportJSON(mode) {
    const text = buildJSON();
    if (mode === 'copy') {
      copyText(text).then(function (ok) {
        TS.Toast.show(ok ? '已复制完整 JSON，可粘到别的设备导入' : '复制失败，改用下载');
        if (!ok) download('思想集-' + fileStamp() + '.json', text, 'application/json');
      });
    } else {
      download('思想集-' + fileStamp() + '.json', text, 'application/json');
    }
  }

  function exportOne(id) {
    const t = TS.Store.get(id);
    if (!t) return;
    download((t.title || '未命名').replace(/[\\/:*?"<>|]/g, '_') + '.md', buildOne(id), 'text/markdown');
  }

  /* ---------- 导入 ---------- */
  function importText(text, opts) {
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (e) {
      TS.Toast.show('不是合法的 JSON');
      return false;
    }

    /* 支持两种形态：完整对象，或者只贴了 thoughts 数组 */
    if (Array.isArray(parsed)) parsed = { thoughts: parsed };

    if (!parsed || !Array.isArray(parsed.thoughts)) {
      TS.Toast.show('文件里没有 thoughts 数组');
      return false;
    }

    const before = TS.Store.stats();
    const warnings = (opts && opts.mode === 'merge')
      ? TS.Store.mergeAll(parsed)
      : TS.Store.replaceAll(parsed);
    const after = TS.Store.stats();

    const msg = (opts && opts.mode === 'merge')
      ? '已合并：现在 ' + after.thoughts + ' 条 / ' + after.relations + ' 条关联'
      : '导入完成：' + after.thoughts + ' 条思想 / ' + after.relations + ' 条关联';
    TS.Toast.show(msg, 2600);
    if (warnings.length) {
      console.warn('[导入] 修正与跳过：', warnings);
    }
    TS.Render.recenterPositions();
    if (opts && opts.mode === 'merge') {
      /* 合并时别把视图拽走，用户还在看原来的地方 */
      if (window.TS.App) TS.App.redrawAll();
    } else {
      TS.Camera.fit(TS.Render.bounds(false), 100);
      TS.Render.requestDraw();
      TS.Minimap.requestDraw();
      if (window.TS.App) TS.App.refreshChrome();
    }
    return true;
  }

  /* 载入随站点发布的初始数据（data/seed.json）。
     它由 Obsidian 01-指令区 一次性导出来的，不是用户数据的一部分：
     用户手上那份在 localStorage 里，这个文件只是「冷启动的种子」。 */
  function loadSeed(opts) {
    opts = opts || {};
    return fetch('data/seed.json', { cache: 'no-store' })
      .then(function (r) {
        if (!r.ok) throw new Error('HTTP ' + r.status);
        return r.json();
      })
      .then(function (d) {
        return importText(JSON.stringify(d), { mode: opts.mode || 'merge' });
      })
      .catch(function (err) {
        TS.Toast.show('载入失败：' + err.message + '（file:// 直开取不到本地文件，得走线上地址或本地服务）', 3600);
        return false;
      });
  }

  function pickFile() {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.style.display = 'none';
    document.body.appendChild(input);
    input.addEventListener('change', function () {
      const f = input.files && input.files[0];
      if (!f) { document.body.removeChild(input); return; }
      const reader = new FileReader();
      reader.onload = function () {
        importText(String(reader.result || ''), { fromFile: true });
        document.body.removeChild(input);
      };
      reader.onerror = function () {
        TS.Toast.show('读文件失败');
        document.body.removeChild(input);
      };
      reader.readAsText(f, 'utf-8');
    });
    input.click();
  }

  function importFromClipboard() {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      TS.Toast.show('这个浏览器不支持读剪贴板，请改用「导入文件」');
      return;
    }
    navigator.clipboard.readText().then(function (text) {
      if (!text || !text.trim()) { TS.Toast.show('剪贴板是空的'); return; }
      importText(text, { fromClipboard: true });
    }).catch(function () {
      TS.Toast.show('读剪贴板被拒绝，请改用「导入文件」');
    });
  }

  TS.IO = {
    buildOverview: buildOverview,
    buildCatalog: buildCatalog,
    buildOutline: buildOutline,
    buildJSON: buildJSON,
    buildOne: buildOne,
    exportOverview: exportOverview,
    exportCatalog: exportCatalog,
    exportOutline: exportOutline,
    exportJSON: exportJSON,
    exportOne: exportOne,
    download: download,
    copyText: copyText,
    importText: importText,
    pickFile: pickFile,
    loadSeed: loadSeed,
    importFromClipboard: importFromClipboard
  };
})();
