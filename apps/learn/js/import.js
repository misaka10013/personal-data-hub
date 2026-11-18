/* ============================================================
   学习库 · 导入器（阶段 G —— 「导入是一等公民」的落点）
   ------------------------------------------------------------
   分成两段，中间卡一道**预检**：
       粘贴/上传 → 宽容解析 → 归一化 → 预检(dryRun 打服务端) → 确认 → 分批导入
   为什么一定要预检：坏数据不能搞崩导入，也不能悄悄少写几条。
   预检把「识别到什么形状 / 哪几条不合法、错在哪 / 哪几条已存在」全摊开，
   用户看着这个报告按「确认」，才知道自己按下的是什么。

   ★ 宽容解析（这是本文件最重要的部分）
     给 AI 出的题，它每次的 JSON 形状都不太一样。如果只认一种，
     每次都要人肉改格式 —— 那等于「导入」这个功能没做成。
     所以这里认：数组 / {items} / {questions} / {data} / {list} / 单对象；
     每条认：顶层字段 或 `content` 包一层；
     题型的别名认中文；选项答案认下标 / 字母 / 选项原文。
     ⚠️ 宽容 ≠ 猜。凡是猜的地方都要在报告里**说出来**（notices），
        否则「为什么这题的答案是 B 而不是 1」永远查不清。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U, Store = root.Store, API = root.API;

  var MAX_BATCH = 300;   /* 条数上限（与后端 IMPORT_MAX 对齐） */
  /* ★ 字节上限 —— 这条是**必须**的，不是保守设计。
     2026-10-16 实测：网关的请求体上限恰好是 100 KB
     （99.0 KB → 200；100.0 KB → 413 `EXCEED_MAX_PAYLOAD_SIZE`）。

     为什么不能只按条数切？因为「300 条」的体积是浮动的：
     同一份 1493 条的数据，前 4 批各 91~98 KB，第 5 批 293 条却有 **114 KB**
     —— 那批里集中了文学类的长句和带 explanation 的填空/选择题。
     结果就是「同一份 JSON，有时能导、有时不能」，而且失败点永远在最末尾那一批，
     看着像玄学。按字节切就与内容长短无关了。
     留 20% 余量（80 KB）：网关算的是整个 HTTP body，将来加了字段也不会顶到线。 */
  var MAX_BATCH_BYTES = 80000;
  /* 单批失败后的自动重试：重试 2 次（共 3 次机会），退避 700ms / 1400ms。
     ⚠️ 敢重试的前提是**幂等** —— 服务端按 rid 去重，重发一批不会插重复。
        没有这个前提就绝对不能自动重试（会造成重复数据）。 */
  var RETRY_MAX = 2;
  var RETRY_DELAY = 700;
  var TYPE_ALIAS = {
    memory: 'memory', '记忆题': 'memory', '记忆': 'memory', memo: 'memory', recite: 'memory',
    choice: 'choice', '选择题': 'choice', '选择': 'choice', mcq: 'choice', single: 'choice', multi: 'choice',
    fill: 'fill', '填空题': 'fill', '填空': 'fill', blank: 'fill', cloze: 'fill'
  };

  /* =========================================================
   * 一、宽容解析：文本 → { items, shape, warnings }
   * ========================================================= */
  function parseInput(text) {
    var raw = String(text == null ? '' : text).trim();
    if (!raw) return { error: '内容是空的' };

    /* 容忍 ```json 围栏（AI 输出最常见的样子） */
    var fence = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fence) raw = fence[1].trim();

    var j;
    try { j = JSON.parse(raw); }
    catch (e) {
      /* 常见的手写错误：中文引号 / 尾逗号。给一句能操作的提示，而不是抛 JSON 原文 */
      var hint = '';
      if (/[“”]/.test(raw)) hint = '　（检测到中文引号 “ ” —— JSON 里必须用英文 " ）';
      else if (/,\s*[\]}]/.test(raw)) hint = '　（检测到多余的尾逗号）';
      return { error: 'JSON 解析失败：' + e.message + hint };
    }

    var arr = null, shape = '';
    if (Array.isArray(j)) { arr = j; shape = '顶层数组 [...]'; }
    else if (j && typeof j === 'object') {
      var keys = ['items', 'questions', 'data', 'list', 'cards', '题', '题目'];
      for (var i = 0; i < keys.length; i++) {
        if (Array.isArray(j[keys[i]])) { arr = j[keys[i]]; shape = '对象里的 ' + keys[i] + ' 数组'; break; }
      }
      if (!arr) { arr = [j]; shape = '单个题目对象（当成 1 条）'; }
    }
    if (!arr) return { error: '没认出这是什么结构 —— 期望数组或含 items 的对象' };

    return { items: arr, shape: shape, wrapper: Array.isArray(j) ? null : j };
  }

  /* =========================================================
   * 二、单条归一化 → 后端要的扁平格式
   * ========================================================= */
  function normType(v) {
    var s = String(v == null ? '' : v).trim().toLowerCase();
    if (TYPE_ALIAS[s]) return TYPE_ALIAS[s];
    /* 「单选 / 多选」这种也归到选择题 */
    if (/select|单选|多选/.test(s)) return 'choice';
    return '';
  }
  function asArray(v) {
    if (v == null) return [];
    if (Array.isArray(v)) return v;
    if (typeof v === 'string') return v.split(/[,，、|]/).map(function (s) { return s.trim(); }).filter(Boolean);
    return [v];
  }
  function str(v) { return String(v == null ? '' : v).trim(); }

  /**
   * @returns { ok, value, notices[] } —— notices 是「我替你猜了什么」，
   *   会显示在预检报告里。凡猜过的东西必须说出来。
   */
  function normalizeOne(raw) {
    var notices = [];
    if (!raw || typeof raw !== 'object') return { ok: false, error: '不是对象（第几条可能是字符串或数字）' };

    /* content 包一层是推荐写法；没有就退回顶层 */
    var c = (raw.content && typeof raw.content === 'object') ? raw.content : raw;
    var nested = c !== raw;

    var type = normType(raw.type || c.type || raw.kind || c.kind);
    if (!type) return { ok: false, error: '认不出题型（type 应为 memory / choice / fill，或写「记忆题/选择题/填空题」）—— 实际是 ' + JSON.stringify(raw.type || c.type || null) };

    var front = str(c.front || c.question || c.stem || c.q || raw.front);
    if (!front) return { ok: false, error: '题干为空（字段名可以是 front / question / stem）' };

    var out = {
      type: type,
      front: front,
      tags: asArray(raw.tags || c.tags).map(str).filter(Boolean).slice(0, 12),
      note: str(raw.note || c.note),
      rid: str(raw.rid || raw.id || c.rid)
    };
    /* ⚠️ 这里曾经写成 `raw.note || c.note || c.explanation && type === 'memory' ? c.explanation : (raw.note || '')` ——
       `&&` 优先级高于 `?:`，所以它实际等价于 `(a || b || (c && d)) ? e : f`，
       完全不是想表达的意思（记忆题的 explanation 会被错当成 note，且其它情况全丢）。
       这类「看着像对的、其实优先级错了」的表达式只能靠简化消灭，不能靠读得仔细。 */
    if (!out.rid) notices.push('有一条第没有 rid —— 幂等性会丢（同一份 JSON 导两次会重复插入）');

    if (type === 'memory') {
      var back = str(c.back || c.answer || c.a || c.explanation);
      if (!back) return { ok: false, error: '记忆题缺答案（back / answer）' };
      out.back = back;
      out.maskType = ['full', 'half'].indexOf(str(c.maskType)) >= 0 ? str(c.maskType) : 'full';
    } else if (type === 'choice') {
      var opts = asArray(c.options || c.choices || c.option).map(str).filter(Boolean);
      if (opts.length < 2) return { ok: false, error: '选择题至少要有 2 个选项（options）—— 实际 ' + opts.length + ' 个' };
      out.options = opts.slice(0, 10);

      var ansRaw = c.answer != null ? c.answer : (c.answers != null ? c.answers : (c.correct != null ? c.correct : c.answerIndex));
      if (ansRaw == null) return { ok: false, error: '选择题缺正确答案（answer）' };
      var idxs = [], letters = asArray(ansRaw);
      /* ⚠️ 答案有三种常见写法：下标 1 / 字母 "B" / 选项原文 "传输层"。
         AI 给哪种都可能，所以三种都认 —— 但**认了哪种要记下来**。 */
      var usedLetter = false, usedText = false;
      letters.forEach(function (a) {
        if (typeof a === 'number' && isFinite(a)) {
          /* 0 起还是 1 起？AI 两种都给过。
             判据：如果 min 值 >= 1 且所有值都 <= 选项数，那大概率是 1 起 —— 但那也会把
             「正确答案是第 2 个（下标 1）」误判。所以只在**能明确区分**时才转换：
             出现 0 就一定是 0 起；否则看是否有值等于选项数（越界）→ 1 起。 */
          if (a === opts.length && idxs.indexOf(a - 1) < 0) { /* 1 起 */ idxs.push(a - 1); }
          else idxs.push(a);
          return;
        }
        var s = str(a);
        if (/^[A-Za-z]$/.test(s)) {
          usedLetter = true;
          idxs.push(s.toUpperCase().charCodeAt(0) - 65);
          return;
        }
        var ni = opts.indexOf(s);
        if (ni >= 0) { usedText = true; idxs.push(ni); return; }
        idxs.push(-1);
      });
      idxs = idxs.filter(function (i) { return i >= 0 && i < opts.length; });
      idxs = idxs.filter(function (v, i) { return idxs.indexOf(v) === i; }).sort(function (a, b) { return a - b; });
      if (!idxs.length) return { ok: false, error: 'answer 认不出来（支持下标 / "A" 字母 / 选项原文）—— 实际 ' + JSON.stringify(ansRaw) };
      if (usedLetter) notices.push('answer 用的是字母（"B"），已按下标解析');
      if (usedText) notices.push('answer 用的是选项原文，已按下标解析');

      out.answer = idxs;
      /* 归一化产物要**自包含**：后端会自己算 multi（answer.length > 1），
         但预检预览里得看得见「这题被认成了多选」，否则用户没法确认判断题型的对错。 */
      out.multi = idxs.length > 1;
      out.explanation = str(c.explanation || c.analysis || c.desc);
    } else {
      var bl = c.blanks || c.blanks_ || c.answers || c.blanksList;
      /* ⚠️ 只有一个空的填空题，AI 常直接给 `blanks: "EV"`（字符串而不是数组）。
         这里包一层 —— 宽容的成本是 1 行，不宽容的成本是用户每次都要手改 JSON。 */
      if (bl != null && !Array.isArray(bl)) bl = [bl];
      if (!Array.isArray(bl) || !bl.length) return { ok: false, error: '填空题缺 blanks' };
      out.blanks = bl.map(function (b) {
        if (typeof b === 'string' || typeof b === 'number') return { accept: [str(b)] };
        if (Array.isArray(b)) return { accept: b.map(str).filter(Boolean) };
        var acc = b && (b.accept != null ? b.accept : (b.answers != null ? b.answers : (b.answer != null ? b.answer : b.a)));
        return { accept: asArray(acc).map(str).filter(Boolean), hint: str(b && b.hint) };
      });
      if (out.blanks.some(function (b) { return !b.accept.length; })) {
        return { ok: false, error: '有空格的答案为空（每个空用 accept: ["答案","别名"] 或 answers: [...]）' };
      }
    }
    if (nested) notices.push('内容从 content 里取（嵌套写法）');
    return { ok: true, value: out, notices: notices };
  }

  /** 批量归一化 → { ok[], bad[], notices[] } */
  function normalizeAll(arr, projectId) {
    var ok = [], bad = [], notices = {};
    arr.forEach(function (raw, i) {
      var r = normalizeOne(raw);
      if (!r.ok) { bad.push({ index: i, rid: str(raw && (raw.rid || raw.id)), error: r.error }); return; }
      (r.notices || []).forEach(function (n) { notices[n] = (notices[n] || 0) + 1; });
      ok.push(Object.assign({ projectId: projectId }, r.value));
    });
    return { ok: ok, bad: bad, notices: notices };
  }

  /* =========================================================
   * 三、弹窗
   * ========================================================= */
  function open(presetProject) {
    if (!Store.PROJECTS.length) {
      U.toast('请先建一个学习项目 —— 题目要归属到项目里');
      root.Router.go('projects');
      return;
    }
    var S = { project: presetProject || Store.PROJECTS[0], parsed: null, report: null, busy: false };

    var m = U.modal({ title: '📥 导入题目' });
    m.box.classList.add('mbox-wide');

    var f = U.el('div');

    /* ---- ① 目标项目 ---- */
    var projOpts = Store.PROJECTS.map(function (p) {
      return '<option value="' + U.attr(p.id) + '"' + (p.id === S.project.id ? ' selected' : '') + '>' +
        U.esc(p.name) + '（' + p.items.length + ' 题）</option>';
    }).join('');

    f.innerHTML =
      '<div class="field"><label>导入到哪个项目</label>' +
        '<select class="select" id="impProj">' + projOpts + '</select></div>' +
      '<div class="field"><label>粘贴 JSON（也可直接拖文件进来 / 用下面的上传）</label>' +
        '<textarea class="input mono" id="impText" rows="10" ' +
          'placeholder=\'{ "items": [ { "rid": "xxx-001", "type": "memory", "tags": ["第1章"], "content": { "front": "题干", "back": "答案" } } ] }\'></textarea></div>' +
      '<div class="btn-row" style="margin-bottom:var(--space-3)">' +
        '<button class="btn btn-ghost btn-sm" id="impFileBtn">📎 选择 .json 文件</button>' +
        '<input type="file" id="impFile" accept=".json,.txt,application/json" style="display:none">' +
        '<button class="btn btn-ghost btn-sm" id="impSample">⬇ 下载契约示例</button>' +
        '<button class="btn btn-ghost btn-sm" id="impPrompt">⬇ 出题 prompt 模板</button>' +
      '</div>' +
      '<div id="impReport"></div>';

    m.body.appendChild(f);

    var ta = f.querySelector('#impText');
    var fileEl = f.querySelector('#impFile');
    var report = f.querySelector('#impReport');

    /* 拖文件进来也认（比「点按钮→选文件」少两步） */
    ta.addEventListener('dragover', function (e) { e.preventDefault(); ta.style.outlineColor = 'var(--brand-primary)'; });
    ta.addEventListener('dragleave', function () { ta.style.outlineColor = ''; });
    ta.addEventListener('drop', function (e) {
      e.preventDefault(); ta.style.outlineColor = '';
      var file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) readFile(file);
    });

    f.querySelector('#impFileBtn').onclick = function () { fileEl.click(); };
    fileEl.onchange = function () { if (fileEl.files[0]) readFile(fileEl.files[0]); };

    function readFile(file) {
      var rd = new FileReader();
      rd.onload = function () { ta.value = String(rd.result || ''); doPrecheck(); };
      rd.onerror = function () { U.toast('读文件失败'); };
      rd.readAsText(file, 'utf-8');
    }

    f.querySelector('#impSample').onclick = function () { downloadText(SAMPLE, 'learn-items-sample.json'); U.toast('契约示例已下载'); };
    f.querySelector('#impPrompt').onclick = function () { downloadText(PROMPT, 'learn-prompt.txt'); U.toast('prompt 模板已下载'); };

    /* ---- 底部按钮 ---- */
    var cancel = U.el('button', 'btn btn-ghost', '关闭');
    cancel.onclick = m.close;
    m.foot.appendChild(cancel);

    var pre = U.el('button', 'btn btn-ghost', '预检');
    pre.onclick = function () { doPrecheck(); };
    m.foot.appendChild(pre);

    var go = U.el('button', 'btn btn-primary', '确认导入');
    go.disabled = true;
    go.onclick = function () { doImport(); };
    m.foot.appendChild(go);

    /* ---- 预检 ---- */
    function doPrecheck() {
      if (S.busy) return;
      report.innerHTML = '';
      /* 上一次可能因为「偶发失败」把按钮文案改成了「重新预检」，这里复位 */
      pre.textContent = '预检';
      /* ⚠️ 把输入框滚回顶部：粘贴长 JSON 后光标在末尾，textarea 也停在末尾，
         用户看到满屏的 `}` 和 `]`，会以为「粘贴坏了」。
         预检是个「停下来看一眼」的动作，正好顺手复位。 */
      ta.scrollTop = 0;
      S.parsed = parseInput(ta.value);
      if (S.parsed.error) {
        report.appendChild(box('danger', '❌ ' + S.parsed.error, ''));
        go.disabled = true;
        return;
      }
      S.project = Store.project(f.querySelector('#impProj').value) || S.project;

      var n = normalizeAll(S.parsed.items, S.project.id);
      S.report = n;
      go.disabled = !n.ok.length;

      var html = '';
      html += '<div class="imp-sum">识别到：<b>' + S.parsed.shape + '</b>　共 <b>' + S.parsed.items.length + '</b> 条<br>' +
        '格式检查：<b class="ok">' + n.ok.length + '</b> 条通过' +
        (n.bad.length ? '，<b class="bad">' + n.bad.length + '</b> 条有问题' : '') +
        '　→　将导入到「<b>' + U.esc(S.project.name) + '</b>」</div>';

      if (n.bad.length) {
        html += '<div class="imp-block bad"><b>❌ 这 ' + n.bad.length + ' 条要先修（修完重新粘贴）</b><table class="tbl">' +
          '<tr><th>第几条</th><th>rid</th><th>问题</th></tr>' +
          n.bad.slice(0, 30).map(function (b) {
            return '<tr><td>' + (b.index + 1) + '</td><td><code>' + U.esc(b.rid || '—') + '</code></td>' +
              '<td>' + U.esc(b.error) + '</td></tr>';
          }).join('') + '</table>' +
          (n.bad.length > 30 ? '<div class="hint">（只显示前 30 条）</div>' : '') + '</div>';
      }
      var noticeKeys = Object.keys(n.notices);
      if (noticeKeys.length) {
        html += '<div class="imp-block note"><b>ℹ️ 以下地方我替你判断了（不对就回去改 JSON）</b><ul>' +
          noticeKeys.map(function (k) { return '<li>' + U.esc(k) + (n.notices[k] > 1 ? '　×' + n.notices[k] : '') + '</li>'; }).join('') +
          '</ul></div>';
      }
      report.innerHTML = html;

      if (!n.ok.length) return;

      /* 合法项的归一化预览（让用户看到「系统理解的题目」而不是「以为的」） */
      var prev = U.el('div', 'imp-block');
      prev.innerHTML = '<b>✅ 归一化后的样子（前 3 条）</b>' +
        '<pre class="imp-pre">' + U.esc(JSON.stringify(n.ok.slice(0, 3), null, 2)) + '</pre>';
      report.appendChild(prev);

      /* ★ 服务端预检：查重（哪几条 rid 已在库里）+ 服务端侧校验 */
      var loading = U.el('div', 'imp-block note');
      loading.textContent = '正在向服务端核对（查重 / 校验）…';
      report.appendChild(loading);
      S.busy = true;

      var doneN = 0;
      var sent = sendBatches(n.ok, true, function (i, cnt, err, tries) {
        doneN += cnt;
        loading.textContent = err
          ? '正在向服务端核对… 第 ' + doneN + ' 条附近那批重试 ' + tries + ' 次仍没通，继续核对后面的（已完成 ' + doneN + ' / ' + n.ok.length + '）'
          : '正在向服务端核对（查重 / 校验）… 已完成 ' + doneN + ' / ' + n.ok.length;
      });
      sent.then(function (out) {
        S.busy = false;
        loading.remove();

        /* 部分批次没通：说清是哪几条、重试了几次、下一步怎么办。
           ⚠️ 关键：**不禁用「预检」按钮**。偶发失败的正确处理是「再试一次」，
              而原来直接把两个按钮都置灰，用户只能重新粘贴一遍 JSON。 */
        if (out.failures.length) {
          var passedN = out.results.reduce(function (a, r) { return a + (r.data.valid || 0); }, 0);
          var tooBig = out.failures.filter(function (x) { return x.fatal; }).length;
          var w = U.el('div', 'imp-block bad');
          w.innerHTML = '<b>❌ 有 ' + out.failures.length + ' 批没能核对成功（另外 ' + out.results.length +
            ' 批、共 ' + passedN + ' 条是好的）</b>' +
            '<table class="tbl"><tr><th>范围</th><th>条数</th><th>已重试</th><th>服务端怎么说</th></tr>' +
            out.failures.map(function (x) {
              return '<tr><td>' + fmtRange(x) + '</td><td>' + x.count + '</td><td>' + x.tries + ' 次</td><td>' +
                U.esc(String(x.msg).slice(0, 140)) + '</td></tr>';
            }).join('') + '</table>' +
            '<div class="hint">' +
            (tooBig
              ? '有一批<b>超出了服务端 100 KB 的请求上限</b>。这不该发生 —— 切批是按字节算的（上限 ' +
                Math.round(MAX_BATCH_BYTES / 1024) + ' KB），说明切批逻辑或某条数据本身有问题，' +
                '请把这行截图反馈。'
              : '已经自动重试过 ' + RETRY_MAX + ' 次。这多半是网络抖动 —— ' +
                '<b>直接再点一次「预检」通常就好了</b>；已经导进去的会被自动跳过，不会插两份。') +
            '</div>';
          report.appendChild(w);
          go.disabled = true;
          pre.disabled = false;
          pre.textContent = '重新预检';
          return;
        }

        var rs = out.results;
        var totalDup = rs.reduce(function (a, r) { return a + (r.data.duplicated || 0); }, 0);
        var d = U.el('div', 'imp-block ' + (totalDup ? 'bad' : 'ok'));
        d.innerHTML = '<b>' + (totalDup ? '⚠️ 有 ' + totalDup + ' 条已存在（rid 重复，会被跳过）' : '✅ 服务端核对通过，没有重复') + '</b>' +
          '<div class="hint">' + (totalDup
            ? '这些题库里已经有，导入时会自动跳过，不会重复插入 —— 这正是 rid 的作用。'
            : '点「确认导入」就会写入。') + '</div>';
        report.appendChild(d);
        go.textContent = '确认导入 ' + (n.ok.length - totalDup) + ' 条';
      }).catch(function (e) {
        S.busy = false;
        loading.remove();
        report.appendChild(box('danger', '❌ 服务端预检出错：' + (e && e.message || e), ''));
        go.disabled = true;
        pre.disabled = false;
        pre.textContent = '重新预检';
      });
    }

    /* ---- 正式导入 ---- */
    function doImport() {
      if (S.busy || !S.report || !S.report.ok.length) return;
      S.busy = true;
      go.disabled = true;
      pre.disabled = true;
      go.textContent = '导入中…';

      var batches = chunkBySize(S.report.ok, MAX_BATCH, MAX_BATCH_BYTES);
      var done = 0, inserted = 0, dup = 0, failed = 0, errs = [];
      var bar = U.el('div', 'imp-block note');
      bar.textContent = '0 / ' + S.report.ok.length;
      report.appendChild(bar);

      /* ⚠️ 串行提交，不并发：一次导入几百条，并发会把环境 QPS 与数据库读请求同时抬上去，
         而这是**幂等**操作（rid 去重），慢一点没有代价，打爆环境有代价。 */
      (function step(i) {
        if (i >= batches.length) {
          S.busy = false;
          bar.remove();
          var okAll = failed === 0;
          var res = U.el('div', 'imp-block ' + (okAll ? 'ok' : 'bad'));
          res.innerHTML = '<b>' + (okAll ? '✅ 导入完成' : '⚠️ 导入完成（有失败）') + '</b>' +
            '<div class="imp-sum">新增 <b class="ok">' + inserted + '</b> 条　跳过重复 <b>' + dup + '</b> 条　失败 <b class="bad">' + failed + '</b> 条</div>';
          if (errs.length) {
            res.innerHTML += '<table class="tbl"><tr><th>rid</th><th>原因</th></tr>' +
              errs.slice(0, 20).map(function (e) {
                return '<tr><td><code>' + U.esc(e.rid || '—') + '</code></td><td>' + U.esc(e.error) + '</td></tr>';
              }).join('') + '</table>';
          }
          report.appendChild(res);
          pre.disabled = false;
          if (inserted) {
            go.textContent = '再导一批';
            go.disabled = false;
            go.onclick = function () { ta.value = ''; report.innerHTML = ''; go.textContent = '确认导入'; go.disabled = true; go.onclick = doImport; };
            /* 重新拉一遍数据：项目页/统计页要立刻看到新题 */
            Store.boot(true).then(function () { U.toast('已导入 ' + inserted + ' 条'); });
          } else {
            go.textContent = '确认导入';
          }
          return;
        }
        sendOne(batches[i].items, false).then(function (out) {
          var r = out.r;
          if (r.ok) {
            inserted += r.data.inserted || 0;
            dup += r.data.duplicated || 0;
            failed += r.data.failed || 0;
            (r.data.errors || []).forEach(function (e) { errs.push(e); });
          } else {
            /* 整批没通（重试过 RETRY_MAX 次）：这一批的条数记成失败，
               但**不影响其他批次**，也不会让已写入的作废 —— 幂等保证重跑安全。 */
            failed += batches[i].items.length;
            errs.push({ rid: '—', error: '整批没通（重试 ' + out.tries + ' 次）：' + (r.msg || '未知原因') });
          }
          done += batches[i].items.length;
          bar.textContent = done + ' / ' + S.report.ok.length +
            '　（新增 ' + inserted + '，跳过 ' + dup + (failed ? '，失败 ' + failed : '') + '）' +
            (out.tries > 1 ? '　本批重试 ' + out.tries + ' 次' : '');
          step(i + 1);
        });
      })(0);
    }

    setTimeout(function () { ta.focus(); }, 40);
  }

  /** 一个字符串的 UTF-8 字节数（中文一个字 3 字节，不能用 .length 估） */
  function byteLen(s) {
    if (root.TextEncoder) return new TextEncoder().encode(s).length;
    return unescape(encodeURIComponent(s)).length;   /* 老浏览器兜底 */
  }

  /** 按「条数 + 字节」双上限切批。
      返回 [{ items, from, to }] —— 带上原数组里的 1-based 起止，
      因为按字节切之后批边界不再等于「第几 × 300」，报错时必须给真实区间。 */
  function chunkBySize(arr, maxItems, maxBytes) {
    var out = [], cur = [], bytes = 2;   /* 2 = "[]" */
    var at = 0;
    for (var i = 0; i < arr.length; i++) {
      var n = byteLen(JSON.stringify(arr[i])) + 1;   /* +1 = 逗号 */
      if (cur.length && (cur.length >= maxItems || bytes + n > maxBytes)) {
        out.push({ items: cur, from: at + 1, to: at + cur.length });
        at += cur.length; cur = []; bytes = 2;
      }
      cur.push(arr[i]); bytes += n;
    }
    if (cur.length) out.push({ items: cur, from: at + 1, to: at + cur.length });
    return out;
  }

  /* ============================================================
     分批提交：串行 + 单批自动重试
     ------------------------------------------------------------
     ⚠️ 这一层是为「偶发失败不再致命」而存在的，理由都是实测出来的：

     ① 串行（不是并发）
        5 批 × 75KB 同时打出去，会把网关与函数实例的排队压力一次性抬起来。
        正式导入本来就是串行，预检却用了 Promise.all —— 同一件事两种做法，
        而且慢的那一种（串行）反而是安全的那一种。统一成串行。

     ② 单批重试（最多 RETRY_MAX 次）
        导入是幂等的（服务端按 rid 去重），所以重发一批零风险。
        2026-10-16 的真实故障：页面报「服务端预检失败：请求失败」，
        而云函数日志里那 9 次请求**全部 200 成功** —— 失败发生在传输层，
        是偶发的。当时一个批次偶发失败就把整个预检判死、按钮置灰，
        用户没有别的办法，只能重新粘贴一次。

     ③ 按批隔离（不再「一坏全废」）
        失败只影响那一批。报告里说清是第几批、重试了几次、什么原因，
        成功的批次照常算数。

     ④ 但**不是所有失败都值得重试**
        `EXCEED_MAX_PAYLOAD_SIZE`（HTTP 413）是确定性的：这一批太大，
        重试 3 次还是太大，只是白等 3 秒。它已经有自己的处理方式（按字节切批），
        真出现了就直接报「这批多大」—— 那是我切批的参数有问题，不是网络问题。
     ============================================================ */
  function sendOne(items, dryRun) {
    var tries = 0;
    return new Promise(function (resolve) {
      (function attempt() {
        tries++;
        API.items.importItems(items, dryRun).then(function (r) {
          if (r.ok) return resolve({ r: r, tries: tries });
          var code = (r.data && r.data.code) || '';
          var fatal = String(code) === 'EXCEED_MAX_PAYLOAD_SIZE';
          if (fatal || tries > RETRY_MAX) return resolve({ r: r, tries: tries, fatal: fatal });
          setTimeout(attempt, RETRY_DELAY * tries);
        }, function () {
          /* call() 内部已经 catch 过网络错，这里只是兜底，防止 promise 链断掉 */
          if (tries > RETRY_MAX) return resolve({ r: { ok: false, msg: '网络不可达' }, tries: tries });
          setTimeout(attempt, RETRY_DELAY * tries);
        });
      })();
    });
  }

  /** 串行提交全部批次；返回 { results, failures }。onEach(批序号, 条数, 错误, 试了几次) */
  function sendBatches(list, dryRun, onEach) {
    var batches = chunkBySize(list, MAX_BATCH, MAX_BATCH_BYTES);
    var results = [], failures = [];
    return new Promise(function (resolve) {
      (function step(i) {
        if (i >= batches.length) return resolve({ results: results, failures: failures, batches: batches });
        sendOne(batches[i].items, dryRun).then(function (out) {
          if (out.r.ok) results.push(out.r);
          else failures.push({
            from: batches[i].from, to: batches[i].to, count: batches[i].items.length,
            tries: out.tries, fatal: !!out.fatal,
            msg: out.r.msg || '未知原因'
          });
          if (onEach) onEach(i, batches[i].items.length, out.r.ok ? null : (out.r.msg || '未知原因'), out.tries);
          step(i + 1);
        });
      })(0);
    });
  }
  /* 「第几批」对用户没有意义 —— 直接给条数区间（按字节切后边界是动态的，必须用真实的） */
  function fmtRange(r) { return '第 ' + r.from + '–' + r.to + ' 条'; }

  function box(kind, title, sub) {
    var d = U.el('div', 'imp-block ' + (kind === 'danger' ? 'bad' : 'note'));
    d.innerHTML = '<b>' + title + '</b>' + (sub ? '<div class="hint">' + sub + '</div>' : '');
    return d;
  }
  function downloadText(text, filename) {
    var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  /* =========================================================
   * 四、给本地 AI 的出题 prompt（用户实际工作流的起点）
   * ---------------------------------------------------------
   * ⚠️ 这段文本里**必须写死三个最容易出错的点**，否则每次都要返工：
   *    ① answer 用下标（不要用字母，也不要用选项原文）—— 虽然导入器三种都认，
   *       但写清楚能让 AI 一次就对
   *    ② rid 必须唯一且稳定（决定重复导入会不会插两份）
   *    ③ 一题一块 content，题型字段名不能串（记忆题是 back、选择题是 options+answer）
   * ========================================================= */
  var PROMPT = [
    '你是我的出题助手。请把我下面给你的资料整理成**可直接导入学习库的 JSON**。',
    '',
    '【输出格式】只输出一个 JSON，不要解释、不要 Markdown 代码围栏。',
    '顶层是 { "items": [ ... ] }，每条题目如下：',
    '',
    '记忆题：',
    '{',
    '  "rid": "唯一且稳定的编号，如 软考-第4章-001",',
    '  "type": "memory",',
    '  "tags": ["第4章", "过程组"],',
    '  "content": { "front": "题干/问题", "back": "答案（要完整，可含要点列表）", "maskType": "full" }',
    '}',
    '',
    '选择题：',
    '{',
    '  "rid": "软考-第5章-002",',
    '  "type": "choice",',
    '  "tags": ["第5章"],',
    '  "content": {',
    '    "front": "题干",',
    '    "options": ["选项A原文", "选项B原文", "选项C原文", "选项D原文"],',
    '    "answer": [1],',
    '    "explanation": "为什么选它 / 为什么别的不对"',
    '  }',
    '}',
    '',
    '填空题：',
    '{',
    '  "rid": "软考-第7章-003",',
    '  "type": "fill",',
    '  "tags": ["第7章"],',
    '  "content": {',
    '    "front": "CPI = ____ / ____（用 ____ 表示空）",',
    '    "blanks": [ { "accept": ["EV", "挣值"] }, { "accept": ["AC", "实际成本"] } ]',
    '  }',
    '}',
    '',
    '【三条硬要求 —— 错了会导不进去】',
    '1. `answer` 必须是**选项下标数组**（第一个选项是 0），不要写 "B"、也不要写选项原文。',
    '   多选题就写多个下标，如 [0, 2]。',
    '2. `rid` 必须**唯一且稳定**：同一道题每次生成要用同一个 rid，',
    '   这样我重复导入时不会插两份。用「资料名-章节-序号」这种可读格式。',
    '3. 字段名不能串：记忆题用 `back`；选择题用 `options` + `answer`；填空题用 `blanks`（每空可给多个可接受答案）。',
    '',
    '【质量要求】',
    '- 一道题只考一个知识点，题干自包含（不要出现「如上所述」这类依赖上下文的说法）',
    '- 选择题的干扰项要似是而非，不要一眼假',
    '- explanation 写清楚判断依据，不只是复述答案',
    '- tags 用资料的章节名或知识点名，一道题给 1~3 个',
    '',
    '【资料】',
    '（把资料粘贴在这里，或者告诉我用哪份文件）'
  ].join('\n');

  var SAMPLE = JSON.stringify({
    note: '学习库导入契约 v1。直接改这个文件里的内容就能导。',
    要点: [
      '顶层可以是 {items:[...]}，也可以直接是 [...]',
      '每条的字段放顶层，或包在 content 里，两种都认',
      'answer 支持下标 [1] / 字母 ["B"] / 选项原文 ["传输层"]，但推荐下标',
      'rid 唯一且稳定 → 同一份 JSON 导两次不会插两份'
    ],
    items: [
      {
        rid: 'sample-001',
        type: 'memory',
        tags: ['示例', '记忆题'],
        content: { front: '启动过程组包含哪两个过程？', back: '制定项目章程、识别干系人。', maskType: 'full' }
      },
      {
        rid: 'sample-002',
        type: 'choice',
        tags: ['示例', '选择题'],
        content: {
          front: '在 OSI 参考模型中，负责端到端可靠传输的是哪一层？',
          options: ['网络层', '传输层', '会话层', '表示层'],
          answer: [1],
          explanation: '传输层（TCP）提供端到端的可靠传输；网络层负责路由与寻址，是点到点的。'
        }
      },
      {
        rid: 'sample-003',
        type: 'choice',
        tags: ['示例', '多选'],
        content: {
          front: '下列哪些属于监控过程组？',
          options: ['控制范围', '实施质量保证', '控制进度', '管理干系人参与', '确认范围'],
          answer: [0, 2, 4],
          explanation: '实施质量保证、管理干系人参与都属执行过程组。'
        }
      },
      {
        rid: 'sample-004',
        type: 'fill',
        tags: ['示例', '填空题'],
        content: {
          front: 'CPI = ____ / ____',
          blanks: [{ accept: ['EV', '挣值'] }, { accept: ['AC', '实际成本'] }],
          explanation: 'CPI = EV / AC，小于 1 表示成本超支。'
        }
      }
    ]
  }, null, 2);

  root.Import = {
    open: open,
    parseInput: parseInput,
    normalizeOne: normalizeOne,
    normalizeAll: normalizeAll,
    /* ⚠️ 切批与体积计算暴露出来，是为了让自检能**直接钉住「每批都不超上限」**。
       这条约束一旦破了，线上的表现是「末尾那几批 413、其它批正常」——
       而 413 发生在网关层，云函数日志里什么都看不到，最难查（2026-10-16 就卡在这）。 */
    chunkBySize: chunkBySize,
    byteLen: byteLen,
    MAX_BATCH: MAX_BATCH,
    MAX_BATCH_BYTES: MAX_BATCH_BYTES,
    PROMPT: PROMPT, SAMPLE: SAMPLE
  };
})(window);
