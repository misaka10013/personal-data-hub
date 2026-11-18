/* ============================================================
   学习库 · 朗读（TTS）
   ------------------------------------------------------------
   借鉴自「印尼语学习_v3」的三件事（都是踩出来的，不是设计感）：
     ① 多音源 + 失败自动换源 + 坏源冷却
        单一音源在安卓 WebView / 国内网络下经常整段没声音，而**本机 TTS 不会报错**：
        Windows 上没有印尼语音色时它照样"读"，只是读得像英语。
        所以要先探「有没有这门语言的音色」，没有就别拿本机兜底。
     ② 连读队列
        一串词挨着读，不用点十几次 —— 跟读/磨耳朵的实际用法。
     ③ 语速可调
        慢速跟读是语言学习的刚需。

   职责边界：本模块**不认识**题目、项目、题库。
   调用方给「文字 + 语言」，这里只负责选源、降级、排队、停止。
   ============================================================ */
(function (root) {
  'use strict';

  var LS_RATE = 'learn.speech.rate';
  var LS_SRC = 'learn.speech.src';
  var BAD_MS = 90 * 1000;      /* 坏源冷却：一次失败就先冷 90 秒，期间排到最后 */

  /* 音源表。顺序 = 默认优先级；实际顺序会按「健康度」重排。
     ⚠️ 在线音源只用于「本机没这语言音色」时的兜底，不做主力：
        它们依赖外部域名，随时可能被墙/改接口，属于**可用则用**。 */
  var SOURCES = [
    { id: 'local', name: '本机音色', kind: 'local' },
    { id: 'youdao', name: '有道', kind: 'url', build: function (t, sl) {
      return 'https://dict.youdao.com/dictvoice?type=2&le=' + sl + '&audio=' + encodeURIComponent(t);
    } },
    { id: 'gtts', name: 'Google', kind: 'url', build: function (t, sl) {
      return 'https://translate.googleapis.com/translate_tts?ie=UTF-8&client=gtx&tl=' + sl + '&q=' + encodeURIComponent(t);
    } }
  ];

  var badUntil = {};       /* id → 时间戳，未到点则排到最后 */
  var voices = [];         /* 缓存的本机音色 */
  var curAudio = null;
  var curUtter = null;
  var queue = null;        /* { list, i, stop } */
  var playingBtn = null;

  /* ---------- 语言 ---------- */

  /** 文字里有没有汉字 —— 有就按中文读，没有则用调用方给的语言 */
  function hasCJK(t) { return /[\u4e00-\u9fff]/.test(t); }

  /** 汉字数 / 拉丁字母数：用来判断这段文字"主要是哪种语言" */
  function countCJK(t) { var m = String(t).match(/[\u4e00-\u9fff]/g); return m ? m.length : 0; }
  function countLatin(t) { var m = String(t).match(/[A-Za-z\u00c0-\u024f]/g); return m ? m.length : 0; }

  /**
   * 这段文字该用哪种语言读。
   * ⚠️ 不能只按「有没有汉字」判：`字母 A 怎么读` 有一个汉字也算外语，
   *    会拿印尼语/英语音色去读一句中文。按**字数占优**判才稳。
   */
  function langOf(t, projectName) {
    var cjk = countCJK(t), latin = countLatin(t);
    if (cjk && cjk >= latin) return 'zh-CN';
    return guessLang(projectName);
  }

  /** 印尼语 / 英语 / 中文：按项目猜一次，猜不到给英语（用户的主力是英语） */
  function guessLang(projectName) {
    var n = String(projectName || '');
    if (/印尼|indonesia/i.test(n)) return 'id-ID';
    if (/日语|東京|日本語/.test(n)) return 'ja-JP';
    if (/英语|英文|句子|雅思|托福/.test(n)) return 'en-US';
    return 'en-US';
  }

  /** 完整语言码 → 音源要的两字母 */
  function short(lang) { return String(lang || 'en-US').slice(0, 2).toLowerCase(); }

  /** lang 的「主语言」是否等于某个音色的 lang（zh-CN 与 zh-TW 都算 zh） */
  function voicesFor(lang) {
    var s = short(lang);
    return voices.filter(function (v) { return short(v.lang) === s; });
  }
  function hasVoice(lang) { return voicesFor(lang).length > 0; }

  function loadVoices() {
    try {
      if (!root.speechSynthesis) return;
      voices = root.speechSynthesis.getVoices() || [];
    } catch (e) { voices = []; }
  }
  loadVoices();
  try {
    if (root.speechSynthesis) {
      root.speechSynthesis.addEventListener
        ? root.speechSynthesis.addEventListener('voiceschanged', loadVoices)
        : (root.speechSynthesis.onvoiceschanged = loadVoices);
    }
  } catch (e) { /* 有些 WebView 没有这个事件，忽略 */ }

  /* ---------- 语速 / 手动音源（都可持久化，跨会话记住） ---------- */

  function rate() {
    var v = parseFloat(safeGet(LS_RATE));
    return (v > 0.3 && v < 2) ? v : 1;
  }
  function setRate(v) {
    var n = Math.min(1.5, Math.max(0.5, parseFloat(v) || 1));
    safeSet(LS_RATE, String(n));
    return n;
  }
  function sourceId() { return safeGet(LS_SRC) || ''; }
  function setSource(id) { safeSet(LS_SRC, id || ''); }

  function safeGet(k) { try { return localStorage.getItem(k); } catch (e) { return ''; } }
  function safeSet(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* file:// 下可能禁用 */ } }

  /* ---------- 单次播放 ---------- */

  function speakLocal(text, lang, r) {
    return new Promise(function (resolve, reject) {
      if (!root.speechSynthesis || !root.SpeechSynthesisUtterance) {
        return reject(new Error('本机没有语音合成'));
      }
      var u = new root.SpeechSynthesisUtterance(text);
      u.lang = lang;
      u.rate = r;
      var cand = voicesFor(lang);
      if (cand.length) u.voice = cand[0];

      var settled = false;
      /* 兜底超时：有的 WebView 既不 onend 也不 onerror，不给超时会永远卡在"读"状态 */
      var timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        resolve({ ok: true, src: 'local', soft: true });
      }, Math.max(4000, text.length * 300));

      u.onend = function () {
        if (settled) return;
        settled = true; clearTimeout(timer);
        resolve({ ok: true, src: 'local' });
      };
      u.onerror = function (e) {
        if (settled) return;
        settled = true; clearTimeout(timer);
        var code = (e && e.error) || '';
        /* interrupted / canceled 是「我按了停止」造成的，不算音源坏了 */
        if (/interrupt|cancel/i.test(code)) return resolve({ ok: true, src: 'local', aborted: true });
        reject(new Error('本机朗读失败：' + code));
      };
      curUtter = u;
      try { root.speechSynthesis.speak(u); }
      catch (err) { settled = true; clearTimeout(timer); reject(err); }
    });
  }

  function speakUrl(url, r) {
    return new Promise(function (resolve, reject) {
      var a = new Audio();
      a.preload = 'auto';
      a.src = url;
      try { a.playbackRate = r; } catch (e) { /* 个别浏览器只读 */ }

      var settled = false;
      function ok() { if (settled) return; settled = true; clearTimeout(to); resolve({ ok: true }); }
      function fail(m) { if (settled) return; settled = true; clearTimeout(to); reject(new Error(m)); }

      var to = setTimeout(function () { try { a.pause(); } catch (e) { /* ignore */ } fail('在线音源超时'); }, 8000);
      a.onended = ok;
      a.onerror = function () { fail('在线音源不可用'); };
      curAudio = a;
      var p = a.play();
      if (p && p.catch) p.catch(function (e) { fail('无法播放：' + ((e && e.name) || '未知')); });
    });
  }

  /** 按健康度排序：坏源排最后；手动指定过的源优先（但坏了也照样降级） */
  function order() {
    var now = Date.now();
    var pick = sourceId();
    var arr = SOURCES.slice().sort(function (a, b) {
      var ba = (badUntil[a.id] || 0) > now ? 1 : 0;
      var bb = (badUntil[b.id] || 0) > now ? 1 : 0;
      if (ba !== bb) return ba - bb;
      if (a.id === pick) return -1;
      if (b.id === pick) return 1;
      return 0;
    });
    return arr;
  }

  /**
   * 读一段文字。逐个音源试，失败换下一个；全部失败则 reject。
   * @param {string} text
   * @param {object} [opt] { lang, projectName, rate }
   * @returns {Promise<{ok:boolean, src?:string}>}
   */
  function speak(text, opt) {
    var t = clean(text);
    if (!t) return Promise.resolve({ ok: false, empty: true });
    var o = opt || {};
    var lang = langOf(t, o.projectName);
    var r = o.rate ? o.rate : rate();

    stopQueue();   /* 新的单次朗读打断连读，避免两条声音叠在一起 */

    var list = order();
    var i = 0;

    function next() {
      if (i >= list.length) {
        return Promise.reject(new Error('所有音源都没能发出声音'));
      }
      var s = list[i++];
      var run;
      if (s.kind === 'local') {
        /* ⚠️ 没有这门语言的音色就**不能**用本机兜底 —— 它不会报错，只会读错 */
        if (!hasVoice(lang)) return next();
        run = speakLocal(t, lang, r);
      } else {
        run = speakUrl(s.build(t, short(lang)), r);
      }
      return run.then(function (res) {
        badUntil[s.id] = 0;
        return { ok: true, src: s.id, aborted: !!(res && res.aborted) };
      }, function (err) {
        badUntil[s.id] = Date.now() + BAD_MS;
        return next();
      });
    }
    return next();
  }

  function stop() {
    stopQueue();
    try { if (root.speechSynthesis) root.speechSynthesis.cancel(); } catch (e) { /* ignore */ }
    try { if (curAudio) { curAudio.pause(); curAudio = null; } } catch (e) { /* ignore */ }
    curUtter = null;
    markBtn(null);
  }

  /* ---------- 连读队列 ---------- */

  function stopQueue() {
    if (queue) { queue.stop = true; queue = null; }
  }

  /**
   * 依次朗读一组文字。
   * @param {Array<string|{text:string, projectName?:string}>} texts
   *        每条可以是纯文字，也可以是 { text, projectName } ——
   *        错题本这种「跨项目一屏」的场景必须逐条带语言，
   *        否则印尼语词会被当成英语（默认）读出来。
   * @param {object} [opt] 同 speak，另加 onStep(i, total) / onDone()
   */
  function readAll(texts, opt) {
    stop();
    var list = (texts || []).map(function (x) {
      if (x && typeof x === 'object') return { t: clean(x.text), p: x.projectName || '' };
      return { t: clean(x), p: '' };
    }).filter(function (x) { return !!x.t; });
    if (!list.length) return Promise.resolve({ ok: false, empty: true });
    var o = opt || {};
    var q = { stop: false };
    queue = q;
    var i = 0, played = 0;
    return new Promise(function (resolve) {
      (function step() {
        if (q.stop || i >= list.length) {
          if (queue === q) queue = null;
          /* 一条都没读出来时要说一句 —— 否则按钮闪一下就还原，
             看起来像"点了没反应"，用户会以为按钮坏了（实际是音源全挂了）。 */
          if (!played && !q.stop && root.U && root.U.toast) {
            root.U.toast('一个都没读出来 —— 音源都不可用（可换网络或改用本机音色）');
          }
          if (o.onDone) o.onDone();
          return resolve({ ok: true, done: i, played: played, aborted: q.stop });
        }
        if (o.onStep) o.onStep(i, list.length);
        speak(list[i].t, { lang: o.lang, projectName: list[i].p || o.projectName, rate: o.rate })
          .then(function () {
            played++;
            i++;
            /* 词与词之间留一口气，连读才像"一串"而不是"一串爆音" */
            setTimeout(step, 260);
          }, function () {
            i++;                      /* 单条失败跳过，不整串中断 */
            setTimeout(step, 120);
          });
      })();
    });
  }

  /* ---------- 文字清洗 ---------- */

  /** 去掉 Markdown 记号与音标斜杠 —— 读 "**buku**" 会读出星号 */
  function clean(v) {
    var s = String(v == null ? '' : v);
    s = s.replace(/<[^>]*>/g, ' ');
    s = s.replace(/```[\s\S]*?```/g, ' ');
    s = s.replace(/[*_`#>|~^]/g, ' ');
    s = s.replace(/\s*\/[^\s/]{1,12}\//g, ' ');   /* /tʃe/ 这类音标直接跳过 */
    s = s.replace(/[（(][^）)]{0,40}[）)]/g, function (m) { return /[\u4e00-\u9fff]/.test(m) ? ' ' : m; });
    return s.replace(/\s+/g, ' ').trim().slice(0, 400);
  }

  /* ---------- 按钮 ---------- */

  function markBtn(btn) {
    if (playingBtn && playingBtn !== btn) {
      playingBtn.classList.remove('spk-on');
      playingBtn.setAttribute('aria-pressed', 'false');
    }
    playingBtn = btn || null;
    if (btn) {
      btn.classList.add('spk-on');
      btn.setAttribute('aria-pressed', 'true');
    }
  }

  /**
   * 生成一个朗读按钮。点第二次 = 停止。
   * @param {string|Function} text  文字，或返回文字的函数（答案会变时用函数）
   * @param {Function} [opt]        { lang, projectName } 或直接给 projectName 字符串
   */
  function button(text, opt) {
    var o = (typeof opt === 'string') ? { projectName: opt } : (opt || {});
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'spk';
    b.title = '朗读（再点一次停止）';
    b.setAttribute('aria-label', '朗读');
    b.innerHTML = '<span aria-hidden="true">🔊</span>';
    b.onclick = function (ev) {
      ev.preventDefault();
      ev.stopPropagation();
      if (b.classList.contains('spk-on')) { stop(); return; }
      var t = (typeof text === 'function') ? text() : text;
      markBtn(b);
      speak(t, o).then(function () {
        markBtn(null);
      }, function (e) {
        markBtn(null);
        if (root.U && root.U.toast) root.U.toast('读不出来：' + ((e && e.message) || '音源都不可用'));
      });
    };
    return b;
  }

  /**
   * 该不该给这段文字配朗读按钮。
   * 判据：**拉丁字母占优**才配 —— 用户的软考题库是 1493 道中文题，
   * 按「有字母就配」会让每一道题干旁边都长出一个小喇叭，那是噪声不是功能。
   * 印尼语词、英语句子自然满足；`字母 A 怎么读` 这种中文提示不满足。
   */
  function worth(text) {
    var t = clean(text);
    var latin = countLatin(t), cjk = countCJK(t);
    return latin >= 2 && latin >= cjk;
  }

  root.Speech = {
    speak: speak, stop: stop, readAll: readAll,
    button: button, worth: worth, clean: clean,
    lang: guessLang, langOf: langOf, hasVoice: hasVoice,
    rate: rate, setRate: setRate,
    source: sourceId, setSource: setSource,
    supported: function () { return !!(root.speechSynthesis || root.Audio); }
  };
})(window);
