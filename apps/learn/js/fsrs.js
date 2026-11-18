/* ============================================================
   学习库 · FSRS 桥接层（阶段 D）
   ------------------------------------------------------------
   职责边界（**单一实现**，别在别处再算一遍）：
     · 本文件是全局**唯一**做 S/D/R 计算的地方
     · 后端只负责存——它不做计算（见 cloudfunctions/api/learn.js 的注释）
     · 视图只负责显示，不碰算法

   ⚠️ 为什么不上云函数算：算两遍必然漂移。前端算的与后端算的只要差一点，
      「练习中显示的 S/D/R」与「库里存的」就永远对不上，而这种错极难发现。
      安全性上不吃亏：learn_reviews 是只追加的事件流，任何时候都能拿它把状态重算一遍。

   ⚠️ 三个必须显式处理的映射（ts-fsrs 是 snake_case，后端是 camelCase）：
        last_review  ←→ lastReviewAt / lastReview
        scheduled_days / elapsed_days → **不落库**（ts-fsrs 每次从日期现算，存了反而可能不一致）
      靠改字段名糊不过去，必须在这里写清楚。

   ⚠️ 日期粒度：后端 due 存**天**（'YYYY-MM-DD'，+08），因为队列判断是「今天该练吗」。
      但 fsrsDueAt 存**完整时间戳**——否则 ts-fsrs 的短周期步骤（10 分钟后）
      会被压成「今天」，elapsed_days 与 scheduled_days 一起失真。
      `id` 的坑：连续两次在同一时刻复习 → elapsed_days=0 → stability 纹丝不动卡住。
   ============================================================ */
(function (root) {
  'use strict';

  var TZ = '+08:00';
  var DAY_MS = 86400000;
  /* ts-fsrs 的最小稳定度（对应 vendor 里的 S_MIN）—— 低于它就不算「已学」 */
  var S_MIN = 0.01;

  var _lib = null;      // ts-fsrs 模块（UMD 注入 global.FSRS）
  var _fsrs = null;     // fsrs 实例

  /* ---------- 时间工具（全部以 +08 为准，和后端同一个口径） ---------- */

  /** Date → 'YYYY-MM-DD'（+08） */
  function dayOf(d) {
    var t = (d instanceof Date) ? d : new Date(d);
    if (!isFinite(t.getTime())) return '';
    return new Date(t.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  }
  /** 'YYYY-MM-DD' → 该天 00:00 (+08) 的 Date */
  function dateOfDay(s) {
    if (!s) return null;
    var t = new Date(String(s).slice(0, 10) + 'T00:00:00' + TZ);
    return isFinite(t.getTime()) ? t : null;
  }
  /** Date → ISO 8601 带 +08（落库用，保留完整精度） */
  function stampOf(d) {
    var t = (d instanceof Date) ? d : new Date(d);
    if (!isFinite(t.getTime())) return '';
    return new Date(t.getTime() + 8 * 3600000).toISOString().slice(0, 19) + TZ;
  }
  /** 任意字符串/日期 → Date（优先完整时间戳，退回天） */
  function anyDate(v) {
    if (!v) return null;
    var s = String(v);
    var t = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? (s + 'T00:00:00' + TZ) : s);
    return isFinite(t.getTime()) ? t : null;
  }
  function daysBetween(a, b) {
    if (!a || !b) return 0;
    return Math.max(0, Math.round((b.getTime() - a.getTime()) / DAY_MS * 10) / 10);
  }

  /* ---------- 初始化 ---------- */

  /** 注入 ts-fsrs。参数固定：request_retention=0.9、关 fuzz（保证可复现） */
  function ready(lib) {
    _lib = lib || root.FSRS;
    if (!_lib) throw new Error('ts-fsrs 未加载');
    _fsrs = _lib.fsrs(_lib.generatorParameters({
      request_retention: 0.9,
      enable_fuzz: false          /* 关掉随机化：同一份数据每次算出的结果必须一样，
                                     否则「同一道题 S 上次是 12 天这次是 13 天」没法解释 */
    }));
    return true;
  }
  function lib() {
    if (!_lib) ready();
    return _lib;
  }
  function engine() {
    if (!_fsrs) ready();
    return _fsrs;
  }

  /* ---------- 卡片构造：后端记录 → ts-fsrs Card ---------- */

  function cardOf(item) {
    var it = item || {};
    var due = anyDate(it.fsrsDueAt) || dateOfDay(it.due) || new Date();
    var last = anyDate(it.lastReviewAt) || dateOfDay(it.lastReview);
    /* ⚠️ 必须归一化再交给 ts-fsrs：它对非法记忆状态会**直接 throw**。
       实测它的 next_state() 只接受两种形态（见 vendor/ts-fsrs.umd.js）：
         ① New：difficulty === 0 且 stability === 0
         ② 已学：difficulty >= 1 且 stability >= S_MIN(0.01)
       中间态（只有一个为 0）落进 `if (d < 1 || s < S_MIN) throw new FSRSValidationError(...)`。
       实测：{difficulty:99, stability:-5} → 夹成 {10, 0} → 照样抛 "Invalid memory state"。
       所以夹完还要**配对归一化**：任一个不合法就一起归零，退回 New 重学一遍。
       库里的值理论上都由本层写入、不会越界，但「理论上」不是防线 ——
       一旦某条记录坏了，练习页会整页崩掉，而不是把这一道题的 S/D/R 显示得难看一点。 */
    var s0 = clamp(Number(it.stability), 0, 36500, 0);
    var d0 = clamp(Number(it.difficulty), 0, 10, 0);
    if (s0 < S_MIN || d0 < 1) { s0 = 0; d0 = 0; }
    return {
      due: due,
      stability: s0,
      difficulty: d0,
      elapsed_days: 0,            /* 由 ts-fsrs 从 last_review 现算，这里给 0 占位 */
      scheduled_days: 0,
      reps: Math.round(clamp(Number(it.reps), 0, 1e6, 0)),
      lapses: Math.round(clamp(Number(it.lapses), 0, 1e6, 0)),
      learning_steps: Math.round(clamp(Number(it.learningSteps), 0, 100, 0)),
      state: Math.round(clamp(Number(it.state), 0, 3, 0)),
      last_review: last || undefined
    };
  }
  function clamp(n, lo, hi, def) {
    if (!isFinite(n)) return def;
    return Math.max(lo, Math.min(hi, n));
  }

  /** 新题的初始状态（与后端 freshState() 对齐，字段名用后端的 camelCase） */
  function emptyState() {
    return {
      due: null, fsrsDueAt: '', stability: 0, difficulty: 0, state: 0,
      reps: 0, lapses: 0, learningSteps: 0, lastReview: null, lastReviewAt: ''
    };
  }

  /** ts-fsrs Card → 后端可存的字段（**只取后端认得的**，其余一律不落库） */
  function stateOf(card, now) {
    var dueD = card.due instanceof Date ? card.due : new Date(card.due);
    var lastD = card.last_review ? (card.last_review instanceof Date ? card.last_review : new Date(card.last_review)) : now;
    return {
      due: dayOf(dueD),
      fsrsDueAt: stampOf(dueD),
      stability: r2(card.stability),
      difficulty: r2(card.difficulty),
      state: Number(card.state) || 0,
      reps: Number(card.reps) || 0,
      lapses: Number(card.lapses) || 0,
      learningSteps: Number(card.learning_steps) || 0,
      lastReview: dayOf(lastD),
      lastReviewAt: stampOf(lastD)
    };
  }
  function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

  /* ---------- Rating 派生（用户 2026-10-15 已定，别自作主张改） ---------- */

  var RATING = { Again: 1, Hard: 2, Good: 3, Easy: 4 };
  var RATING_NAME = { 1: '没记住', 2: '有点印象', 3: '记住了', 4: '太简单' };

  /**
   * 从作答结果派生评分。
   *   · 记忆题：用户自评的 4 档直接用
   *   · 选择题 / 填空题：对 → Good，错 → Again，跳过 → Again（跳过 = 不会这道题）
   *   · 显式传 opt.easy=true（主动标「太简单」）→ Easy
   */
  function ratingOf(result, opt) {
    opt = opt || {};
    if (opt.rating && RATING_NAME[opt.rating]) return Number(opt.rating);
    if (opt.easy === true) return RATING.Easy;
    if (result === 'correct' || result === 'remembered') return RATING.Good;
    if (result === 'wrong' || result === 'forgot' || result === 'skipped') return RATING.Again;
    return RATING.Good;
  }

  /* ---------- 核心：算下一次状态 ---------- */

  /**
   * 用一次评分推进一张卡。
   * @param item   后端题目记录（或 undefined 表示新题）
   * @param rating 1~4
   * @param now    Date，复习发生的时刻（默认现在）
   * @returns { state, r, intervalDays, dueDay, dueAt, isNew }
   *          state 直接可 POST 到 /learn/review 的 fsrs 字段
   */
  function grade(item, rating, now) {
    var L = lib(), f = engine();
    var t = now instanceof Date ? now : new Date();
    var card = cardOf(item);
    var out = f.repeat(card, t)[rating] || f.repeat(card, t)[L.Rating.Good];
    var next = out.card;
    var st = stateOf(next, t);
    var dueAt = next.due instanceof Date ? next.due : new Date(next.due);
    return {
      state: st,
      r: retrievabilityOf(st, t),
      /* 间隔天数：从复习时刻到下次到期。用于界面上「下次 X 天后」的提示 */
      intervalDays: Math.round(daysBetween(t, dueAt) * 10) / 10,
      dueDay: st.due,
      dueAt: st.fsrsDueAt,
      isNew: !(Number(item && item.reps) > 0)
    };
  }

  /**
   * 只读地算 R（不改状态）—— 界面显示「掌握度 %」用这个。
   * S=0（没练过）时返回 0，不返回 1：没练过的题说「掌握度 100%」是骗人的。
   */
  function retrievabilityOf(state, now) {
    var f = engine();
    var st = state || {};
    var s = Number(st.stability) || 0;
    /* S=0（没练过）→ R=0。不返回 1：没练过的题说「掌握度 100%」是骗人的。 */
    if (!s) return 0;
    var t = now instanceof Date ? now : new Date();
    var due = anyDate(st.fsrsDueAt) || dateOfDay(st.due);
    var last = anyDate(st.lastReviewAt) || dateOfDay(st.lastReview);
    /* 连「上次复习时间」都没有就没法算衰减 → 返回 0，而不是让 ts-fsrs 抛 "Invalid date" */
    if (!last) return 0;
    try {
      var r = Number(f.get_retrievability({
        due: due || t, stability: s,
        difficulty: Number(st.difficulty) || 0,
        elapsed_days: 0, scheduled_days: 0,
        reps: Number(st.reps) || 0, lapses: Number(st.lapses) || 0,
        learning_steps: Number(st.learningSteps) || 0,
        /* ⚠️ ts-fsrs 对 state=0（New）的卡**一律返回 R=0**，哪怕 stability 有值。
           实测（2026-10-16）：state=0 + stability=12.5 → R=0.0000；改成 2 → R=0.9588。
           语义上「stability>0 就说明练过」，所以这里把 state=0 且 S>0 的卡按 Review 处理 ——
           否则库里只要有一个漏写 state 的记录，界面就会显示「掌握度 0%」而其实很牢。
           这是防御性归一化，不是绕过校验：真正的 New 卡 S=0，上面已经 return 了。 */
        state: (Number(st.state) || 0) === 0 ? 2 : Number(st.state),
        last_review: last
      }, t, false));
      return isFinite(r) ? Math.max(0, Math.min(1, r)) : 0;
    } catch (e) { return 0; }
  }

  /** 题目记录 → 界面要的 S/D/R 三元组 */
  function sdrOf(item, now) {
    var it = item || {};
    return {
      r: retrievabilityOf(it, now),
      s: Number(it.stability) || 0,
      d: Number(it.difficulty) || 0,
      reps: Number(it.reps) || 0,
      lapses: Number(it.lapses) || 0
    };
  }

  /** 距到期还有几天（负数＝已过期）。没练过的返回 null */
  function daysToDue(item, now) {
    var it = item || {};
    if (!Number(it.reps)) return null;
    var due = anyDate(it.fsrsDueAt) || dateOfDay(it.due);
    if (!due) return null;
    var t = now instanceof Date ? now : new Date();
    return Math.round((due.getTime() - t.getTime()) / DAY_MS * 10) / 10;
  }

  /** 四档的中文名（界面上那个「下次 X 天后」的提示要用） */
  function previewNext(item, now) {
    var L = lib(), f = engine();
    var t = now instanceof Date ? now : new Date();
    var card = cardOf(item);
    var all = f.repeat(card, t);
    var out = {};
    [1, 2, 3, 4].forEach(function (g) {
      var c = all[g] && all[g].card;
      if (!c) return;
      var due = c.due instanceof Date ? c.due : new Date(c.due);
      out[g] = {
        label: RATING_NAME[g],
        intervalDays: Math.round(daysBetween(t, due) * 10) / 10,
        text: intervalText(daysBetween(t, due))
      };
    });
    return out;
  }
  function intervalText(days) {
    if (days < 1 / 24) return Math.max(1, Math.round(days * 24 * 60)) + ' 分钟后';
    if (days < 1) return Math.round(days * 24) + ' 小时后';
    if (days < 30) return Math.round(days) + ' 天后';
    if (days < 365) return (Math.round(days / 30 * 10) / 10) + ' 个月后';
    return (Math.round(days / 365 * 10) / 10) + ' 年后';
  }

  root.LearnFSRS = {
    ready: ready,
    dayOf: dayOf, dateOfDay: dateOfDay, stampOf: stampOf, anyDate: anyDate,
    cardOf: cardOf, emptyState: emptyState, stateOf: stateOf,
    RATING: RATING, RATING_NAME: RATING_NAME, ratingOf: ratingOf,
    grade: grade, retrievabilityOf: retrievabilityOf, sdrOf: sdrOf,
    daysToDue: daysToDue, previewNext: previewNext, intervalText: intervalText
  };
})(typeof window !== 'undefined' ? window : globalThis);
