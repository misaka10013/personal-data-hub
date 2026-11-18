/* ============================================================
   学习库 · 「问 AI」—— 把一道题变成一段可以直接粘给 AI 的提问
   ------------------------------------------------------------
   为什么做这个：用户的真实工作流是「错题截图 → 发给元宝 → 元宝解释 → 手工整理笔记」。
   截图是这条链路里最差的一环 —— AI 拿不到**完整选项**、不知道**你选了哪个**、
   更不知道**这题你已经错了几次**。而这些库里全都有，只要拼成一段文字。

   ⚠️ 这个模块**刻意不调用任何大模型接口**（2026-10-16 与用户定的方向）：
      不需要买云开发的 Token 资源包、不改后端、不产生费用。
      库只负责两件事：**生产提问** 和 **回收笔记**；中间的「问」用户在元宝里完成。
      将来要自动化（库内直接调模型），也只是把中间那步接到云函数 ——
      本模块的产物（提问文本）一行都不用改。**所以先做这步没有白做的风险。**
      调研留档：云开发 AI 的真实状态与价格见 LEARN.md §九。

   ⚠️ 弹窗是**一屏装完整个闭环**，三个动作连在一起：
      ① 看一遍要发出去的内容 → ② 复制 → ③ 回答粘回来存成笔记。
      ① 是刻意加的：**不做静默发送**，数据边界由用户自己把关（他可能不想发笔记里那段）。
   ============================================================ */
(function (root) {
  'use strict';
  var U = root.U;

  var LETTERS = 'ABCDEFGHIJKLMN';

  /* 展示位次 → 字母。⚠️ 选项是**乱序展示**的（renderChoice 里 U.shuffle），
     所以「我选的是 C」必须按**展示位次**算，不能按原始下标 ——
     否则 AI 会拿到一个对不上题面的选项（这种错很难看出来）。 */
  function letterAt(vis) { return vis >= 0 && vis < LETTERS.length ? LETTERS.charAt(vis) : '?'; }
  function joinLetters(arr) { return (arr || []).map(function (i) { return letterAt(i); }).join(''); }

  var RATE_TEXT = { 1: '没记住（完全想不起来）', 2: '有点印象（想了一会儿才想起）', 3: '记住了', 4: '太简单' };

  /* ============================================================
     一、提问文本
     ------------------------------------------------------------
     ctx 里能带的东西（都可选，缺了就不写那一行）：
       meta.projectName  项目名      meta.bankName  题库名
       myPicks           我选的**原始下标**数组（选择题）
       myOrder           展示顺序（选择题，用来把下标换成字母）
       myTexts           我填的答案数组（填空题）
       rating            记忆题自评 1~4
     ============================================================ */
  function build(it, ctx) {
    it = it || {}; ctx = ctx || {};
    var meta = ctx.meta || {};
    var L = [];

    /* ⚠️ 指令必须放在**最后**：第一版把【标签】【状态】【我的笔记】这些上下文
       排在了「请按下面四段回答」**之后**，于是「怎么答」的指示夹在中间、
       而最后看到的是【我的笔记】—— 模型容易把笔记当成主体、把四段要求看漏。
       正确顺序：题目 → 上下文 → 最后才说「怎么答」。 */
    var ask2 = '正确答案为什么对';
    var ask3 = '';
    var where = [];
    if (meta.projectName) where.push('「' + meta.projectName + '」');
    if (meta.bankName) where.push(meta.bankName);
    L.push('我在' + (where.length ? where.join('的') : '') + '刷题，下面这题我没弄懂，请帮我讲清楚。');
    L.push('');

    var typeName = it.type === 'choice' ? '选择题' : it.type === 'fill' ? '填空题' : '记忆题';
    L.push('【题型】' + typeName + (it.multi ? '（多选）' : it.type === 'choice' ? '（单选）' : ''));
    L.push('【题目】' + String(it.front || '').trim());

    var ansLetters = '';
    if (it.type === 'choice') {
      var order = ctx.myOrder && ctx.myOrder.length ? ctx.myOrder : (it.options || []).map(function (_, i) { return i; });
      /* 展示顺序 → 每个原始下标在第几位（用来把答案下标翻成字母） */
      var posOf = {};
      order.forEach(function (orig, vis) { posOf[orig] = vis; });
      L.push('【选项】');
      (it.options || []).forEach(function (o, orig) {
        var vis = posOf[orig];
        L.push(letterAt(vis == null ? orig : vis) + '. ' + String(o || '').trim());
      });
      ansLetters = (it.answer || []).map(function (o) { return letterAt(posOf[o]); }).sort().join('');
      L.push('【正确答案】' + ansLetters);

      if (ctx.myPicks && ctx.myPicks.length) {
        var myVis = ctx.myPicks.map(function (o) { return posOf[o]; });
        var mine = joinLetters(myVis).split('').sort().join('');
        var ok = mine === ansLetters;
        L.push('【我选了】' + mine + (ok ? '（对的）' : '（**错的**）'));
      }
      if (it.explanation) L.push('【题目自带的解析】' + String(it.explanation).trim());
      ask3 = (ctx.myPicks && ctx.myPicks.length)
        ? '我选的那个为什么错 —— 如果我记混了两个概念，请指出是哪两个'
        : '最容易选错的那个选项，错在哪';
    } else if (it.type === 'fill') {
      L.push('【正确答案】');
      (it.blanks || []).forEach(function (b, i) {
        L.push('　空' + (i + 1) + '：' + ((b.answers || []).join(' / ') || '（空）'));
      });
      if (ctx.myTexts && ctx.myTexts.length) {
        var mineS = ctx.myTexts.map(function (t, i) {
          return '　空' + (i + 1) + '：' + (String(t || '').trim() || '（没填）');
        });
        L.push('【我填的】');
        L.push(mineS.join('\n'));
      }
      ask3 = '我填错的地方是哪一步想岔了';
    } else {
      L.push('【答案】' + String(it.back || '').trim());
      if (ctx.rating && RATE_TEXT[ctx.rating]) {
        L.push('【我自评】' + RATE_TEXT[ctx.rating]);
      }
      ask3 = '我为什么记不住 —— 给我一个能挂住记忆的联想或口诀';
      ask2 = '为什么标准答案是上面这个（如果它其实有多种合理答法，请说明）';
    }

    /* 复习状态的上下文：这是**截图给 AI 做不到**的部分（AI 看不到你的历史） */
    var st = [];
    if (it.reps) st.push('练过 ' + it.reps + ' 次');
    if (it.lapses) st.push('忘了 ' + it.lapses + ' 次');
    if (st.length) st.push('当前记忆强度 R=' + U.pct(it.r) + '%');
    if (st.length) L.push('【这题的状态】' + st.join('，'));
    /* 错题本带过来的「错过几次 / 最近错于哪天」。
       ⚠️ 为什么需要它：**历史记录里没有「我选了哪个」**（review 只存对错、不存选项），
       所以从错题本进来时【我选了】那行是空的 —— 而这恰恰是最值钱的上下文。
       用「错过 N 次 + 最近一次」补位，让 AI 知道这不是偶发、是反复错的题。 */
    if (ctx.history && ctx.history.wrong) {
      var lastTxt = ctx.history.lastWrong ? '，最近一次错于 ' + String(ctx.history.lastWrong).slice(5, 10).replace('-', '月') + '日' : '';
      L.push('【错题本记录】这题我错过 ' + ctx.history.wrong + ' 次' + lastTxt);
      if (!ask3) ask3 = '我为什么一错再错 —— 我大概率是哪个概念没吃透';
      else if (!(ctx.myPicks && ctx.myPicks.length) && ctx.history.wrong >= 2) {
        /* 没有「我选了哪个」可讲、而且错了不止一次 → 问「为什么反复错」比问「哪个选项坑」有用 */
        ask3 = '我为什么一错再错 —— 我大概率是哪个概念没吃透';
      }
    }
    if (it.tags && it.tags.length) L.push('【标签】' + it.tags.join(' / '));
    if (it.note && it.note.trim()) {
      L.push('【我之前记的笔记】');
      L.push(it.note.trim());
      L.push('（如果我上面理解错了，请一并纠正）');
    }

    /* ⚠️ 「怎么答」必须放在**最后**（上下文全给完再说要求）。
       第一版把【标签】【状态】【笔记】排在指令**之后** ——
       模型最后看到的是你的笔记，容易把它当主体、把四段要求看漏。 */
    L.push('');
    L.push('请按下面四段回答，第 4 段我要直接存成笔记，所以用 Markdown：');
    L.push('1. 这题在考什么（一句话）');
    L.push('2. ' + ask2);
    L.push('3. ' + ask3);
    L.push('4. 【笔记】3 行以内，写我能直接背的要点');

    return L.join('\n');
  }

  /* ============================================================
     二、剪贴板
     ------------------------------------------------------------
     ⚠️ 三层兜底：Clipboard API 只在**安全上下文**（https / localhost）可用，
        而这个页面用户还想能双击 file:// 直接看 —— 那里 navigator.clipboard 不存在。
        所以必须有 execCommand 的退路（虽然它已被标记废弃，但仍然是 file:// 下唯一能用的）。
     ============================================================ */
  function legacyCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;top:0;left:-9999px;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      ta.setSelectionRange(0, ta.value.length);
      var ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return !!ok;
    } catch (e) { return false; }
  }
  function copy(text) {
    if (root.navigator && navigator.clipboard && navigator.clipboard.writeText) {
      return navigator.clipboard.writeText(text).then(function () { return true; },
        function () { return legacyCopy(text); });
    }
    return Promise.resolve(legacyCopy(text));
  }

  /* ============================================================
     三、弹窗（一屏走完闭环）
     ============================================================ */
  function open(it, opts) {
    opts = opts || {};
    var text = build(it, opts);
    var hasNote = !!(it.note && String(it.note).trim());

    var m = U.modal({ title: '问 AI 讲这题' });

    /* ---- ① 提问 ---- */
    var f1 = U.el('div', 'field');
    /* 标注字数：这段比视窗长，不标的话用户以为「就这么点」，
       其实下面还有标签和四段要求（截图里就露出来过一截，看着像被截断了）。 */
    f1.appendChild(U.el('label', null, '① 先看一眼要发出去的内容（' + text.length + ' 字，可滚动）'));
    var ta = U.el('textarea', 'textarea mono');
    ta.id = 'askText';
    ta.rows = 12;
    ta.value = text;   /* ⚠️ 用 value 赋值：题干里可能有 < >，innerHTML 会被当标签 */
    f1.appendChild(ta);
    f1.appendChild(U.el('div', 'hint',
      '里面只有这道题和你的作答 —— 没有账号、没有别的题。不想发哪段，直接在框里删掉再复制。'));
    m.body.appendChild(f1);

    /* ---- ② 回收 ---- */
    var f2 = U.el('div', 'field');
    f2.appendChild(U.el('label', null, '② 把 AI 的回答粘回来，直接存成笔记'));
    var ta2 = U.el('textarea', 'textarea');
    ta2.id = 'askBack';
    ta2.rows = 6;
    ta2.placeholder = '把元宝（或任何 AI）的解释粘到这里…支持 Markdown';
    f2.appendChild(ta2);

    var modeEl = null;
    if (hasNote) {
      /* 已经有笔记才给「追加/替换」—— 没笔记时这个选择没有意义，不摆无用的选项 */
      var mrow = U.el('div', 'field');
      mrow.style.marginTop = '8px';
      mrow.appendChild(U.el('label', null, '保存方式'));
      modeEl = U.el('select', 'select');
      modeEl.id = 'askMode';
      modeEl.innerHTML = '<option value="append">追加到现有笔记后面</option>' +
        '<option value="replace">替换整条笔记</option>';
      mrow.appendChild(modeEl);
      f2.appendChild(mrow);
    }
    m.body.appendChild(f2);

    /* ---- 按钮 ---- */
    m.foot.innerHTML = '<span class="hint-inline">复制 → 问 AI → 粘回来 → 存笔记</span><span class="sp"></span>';
    var cp = U.el('button', 'btn', '📋 复制这段提问');
    cp.id = 'askCopy';
    cp.onclick = function () {
      copy(ta.value).then(function (ok) {
        if (!ok) { ta.select(); U.toast('复制失败 —— 已帮你全选，按 Ctrl+C'); return; }
        cp.textContent = '✅ 已复制，去问 AI';
        U.toast('已复制 —— 粘给元宝就行');
        ta2.focus();      /* 少一次点击：回来直接粘 */
      });
    };
    m.foot.appendChild(cp);

    var cancel = U.el('button', 'btn btn-ghost', '取消');
    cancel.onclick = m.close;
    m.foot.appendChild(cancel);

    var save = U.el('button', 'btn btn-primary', '存成笔记');
    save.id = 'askSave';
    save.onclick = function () {
      var back = ta2.value.trim();
      if (!back) { U.toast('还没粘贴 AI 的回答'); ta2.focus(); return; }
      var cur = String(it.note || '').trim();
      var append = hasNote && (!modeEl || modeEl.value === 'append');
      it.note = append && cur ? (cur + '\n\n' + back) : back;
      m.close();
      /* 笔记属于题目 → 走和「编辑题库」「记录笔记」同一个写入口，不另开一条写路径 */
      root.Store.updateItem(it);
      /* ⚠️ 这里**不能** `Router.load()`：在练习页，重渲染会把正在做的这道题变回
         「未作答」（`renderRun` 一进来就清空判分状态）。
         刷新界面交给调用方的 `onSaved` —— 练习页用它做**就地刷新**（syncNoteUI），
         错题本那种列表页用 Router.load() 也无所谓。 */
      if (opts.onSaved) opts.onSaved();
      U.toast(append ? '已追加到笔记' : '已存成笔记');
    };
    m.foot.appendChild(save);
  }

  root.AskAI = { build: build, open: open, copy: copy, letterAt: letterAt };
})(window);
