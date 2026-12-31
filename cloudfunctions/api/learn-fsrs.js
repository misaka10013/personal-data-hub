'use strict';

/**
 * 学习库 · 服务端 FSRS 桥（2026-11-27 加）
 * =========================================================
 * 为什么云函数里也要有一份 FSRS
 * ---------------------------------------------------------
 *   学习库原来的前提是「S/D/R 只在 source/learn/js/fsrs.js 里算一次，
 *   后端只负责存」。这在**人在网页上刷题**时成立：前端本来就拿着 ts-fsrs，
 *   算完把 fsrs 状态一起 POST 上来，learn.js 的 stateSanitize 只做范围校验。
 *   但它不成立在「AI 通过 MCP 回写」这条路上 —— AI 手里没有 ts-fsrs，也不会算。
 *
 *   ⚠️ 若放任 AI 只传 result 不传 fsrs：learn.js 里 stateSanitize 会返回空对象，
 *      于是**事件记上了、items 的 due 不推进**。那道题明天还在队列里，永远逃不掉，
 *      而且接口还返回 200。这正是本项目注释里反复骂过的那种「数据看着都有值，
 *      只是每一件事都卡在原地」的静默失败。所以服务端必须自己会算。
 *
 * 三条纪律
 * ---------------------------------------------------------
 *   ① **算法参数与前端逐字相同**（request_retention 0.9 / enable_fuzz false）。
 *      否则同一个单词「从网页刷」和「从对话刷」会走出两条不同的遗忘曲线，
 *      而这种分叉要几个月后看统计图才会发现；
 *   ② **只算 state，不做业务判断** —— 排序、筛选、查重仍在 learn.js 里；
 *   ③ **不引 npm 包**，直接 require 打包进来的 ts-fsrs.umd.js。
 *      它与前端 source/learn/vendor/ts-fsrs.umd.js 是**同一份文件**（72 KB，MIT）。
 *      这一点是刻意的：只要文件相同，两边就不可能因为版本差异算出差值。
 *
 * ⚠️ 改这里的任何算法参数或日期口径，必须同步改 source/learn/js/fsrs.js，
 *    并跑 `node _tools/learn-fsrs-parity.cjs` 对拍（逐字段比对两份输出）。
 * =========================================================
 */

const lib = require('./ts-fsrs.umd.js');

const TZ = '+08:00';
const DAY_MS = 86400000;
/* ts-fsrs 的最小稳定度（对应 vendor 里的 S_MIN）—— 低于它就不算「已学」 */
const S_MIN = 0.01;

/* ---------------- 引擎（单例，参数固定） ---------------- */

let _fsrs = null;
function engine() {
  if (!_fsrs) {
    _fsrs = lib.fsrs(lib.generatorParameters({
      request_retention: 0.9,
      /* 关掉随机化：同一份数据每次算出的结果必须一样。
         否则「同一个词 S 上次是 12 天这次是 13 天」没法对任何人解释。 */
      enable_fuzz: false
    }));
  }
  return _fsrs;
}

/* ---------------- 日期口径（全部 +08，与前端同一套） ---------------- */

/** Date → 'YYYY-MM-DD'（+08） */
function dayOf(d) {
  const t = (d instanceof Date) ? d : new Date(d);
  if (!isFinite(t.getTime())) return '';
  return new Date(t.getTime() + 8 * 3600000).toISOString().slice(0, 10);
}

/** 'YYYY-MM-DD' → 该天 00:00 (+08) 的 Date */
function dateOfDay(s) {
  if (!s) return null;
  const t = new Date(String(s).slice(0, 10) + 'T00:00:00' + TZ);
  return isFinite(t.getTime()) ? t : null;
}

/** Date → ISO 8601 带 +08（落库用，保留完整精度） */
function stampOf(d) {
  const t = (d instanceof Date) ? d : new Date(d);
  if (!isFinite(t.getTime())) return '';
  return new Date(t.getTime() + 8 * 3600000).toISOString().slice(0, 19) + TZ;
}

/** 任意字符串/日期 → Date（优先完整时间戳，退回天） */
function anyDate(v) {
  if (!v) return null;
  const s = String(v);
  const t = new Date(/^\d{4}-\d{2}-\d{2}$/.test(s) ? (s + 'T00:00:00' + TZ) : s);
  return isFinite(t.getTime()) ? t : null;
}

function clamp(n, lo, hi, def) {
  if (!isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, n));
}
function r2(n) { return Math.round((Number(n) || 0) * 100) / 100; }

/* ---------------- 卡片构造：后端记录 → ts-fsrs Card ---------------- */

function cardOf(item) {
  const it = item || {};
  const due = anyDate(it.fsrsDueAt) || dateOfDay(it.due) || new Date();
  const last = anyDate(it.lastReviewAt) || dateOfDay(it.lastReview);
  /* ⚠️ 必须归一化再交给 ts-fsrs：它对非法记忆状态会**直接 throw**。
     实测它的 next_state() 只接受两种形态：
       ① New：difficulty === 0 且 stability === 0
       ② 已学：difficulty >= 1 且 stability >= S_MIN(0.01)
     中间态（只有一个为 0）会落进 `if (d < 1 || s < S_MIN) throw`。
     所以夹完还要**配对归一化**：任一个不合法就一起归零，退回 New 重学一遍。 */
  let s0 = clamp(Number(it.stability), 0, 36500, 0);
  let d0 = clamp(Number(it.difficulty), 0, 10, 0);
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

/** ts-fsrs Card → 后端可存的字段（**只取后端认得的**，其余一律不落库） */
function stateOf(card, now) {
  const dueD = card.due instanceof Date ? card.due : new Date(card.due);
  const lastD = card.last_review
    ? (card.last_review instanceof Date ? card.last_review : new Date(card.last_review))
    : now;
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

/* ---------------- Rating 派生 ----------------
   与前端 fsrs.js 的 ratingOf 完全一致（用户 2026-10-15 已定的口径）：
     · 记忆题：用户自评的 4 档直接用
     · 选择/填空：对 → Good，错 → Again，跳过 → Again（跳过 = 不会这道题）
   ⚠️ 注意 wrong 与 forgot 都是 Again —— 「选错了」和「想不起来」在调度上
      是同一件事：没记住。区别只体现在 review 事件的 result 字段里，供事后分析。 */

const RATING = { Again: 1, Hard: 2, Good: 3, Easy: 4 };
const RATING_NAME = { 1: '没记住', 2: '有点印象', 3: '记住了', 4: '太简单' };

function ratingOf(result, opt) {
  const o = opt || {};
  if (o.rating && RATING_NAME[o.rating]) return Number(o.rating);
  if (o.easy === true) return RATING.Easy;
  if (result === 'correct' || result === 'remembered') return RATING.Good;
  if (result === 'wrong' || result === 'forgot' || result === 'skipped') return RATING.Again;
  return RATING.Good;
}

/* ---------------- 核心：用一次评分推进一张卡 ---------------- */

/**
 * @param item   后端题目记录（或 undefined 表示新题）
 * @param rating 1~4
 * @param now    Date，复习发生的时刻
 * @returns { state, rating, intervalDays, dueDay, dueAt, isNew }
 *          state 可直接作为 /learn/reviews 的 fsrs 字段落库
 */
function grade(item, rating, now) {
  const f = engine();
  const t = now instanceof Date ? now : new Date();
  const card = cardOf(item);
  const all = f.repeat(card, t);
  const out = all[rating] || all[lib.Rating.Good];
  const next = out.card;
  const st = stateOf(next, t);
  const dueAt = next.due instanceof Date ? next.due : new Date(next.due);
  return {
    state: st,
    rating: rating,
    intervalDays: Math.round((Math.max(0, (dueAt.getTime() - t.getTime()) / DAY_MS)) * 10) / 10,
    dueDay: st.due,
    dueAt: st.fsrsDueAt,
    isNew: !(Number(item && item.reps) > 0)
  };
}

/**
 * 只读地算 R（不改状态）。AI 读队列时用它判断「这个词他大概忘到什么程度」——
 * 这比「在不在生词库里」这个布尔值有用得多。
 * S=0（没练过）返回 0，不返回 1：没练过的词说「掌握度 100%」是骗人的。
 */
function retrievabilityOf(item, now) {
  const f = engine();
  const it = item || {};
  const s = Number(it.stability) || 0;
  if (!s) return 0;
  const t = now instanceof Date ? now : new Date();
  const due = anyDate(it.fsrsDueAt) || dateOfDay(it.due);
  const last = anyDate(it.lastReviewAt) || dateOfDay(it.lastReview);
  if (!last) return 0;
  try {
    const r = Number(f.get_retrievability({
      due: due || t, stability: s,
      difficulty: Number(it.difficulty) || 0,
      elapsed_days: 0, scheduled_days: 0,
      reps: Number(it.reps) || 0, lapses: Number(it.lapses) || 0,
      learning_steps: Number(it.learningSteps) || 0,
      /* ts-fsrs 对 state=0（New）的卡一律返回 R=0，哪怕 stability 有值。
         语义上「stability>0 就说明练过」，所以这里把 state=0 且 S>0 的卡按 Review 处理。 */
      state: (Number(it.state) || 0) === 0 ? 2 : Number(it.state),
      last_review: last
    }, t, false));
    return isFinite(r) ? Math.max(0, Math.min(1, r)) : 0;
  } catch (e) { return 0; }
}

/** 新题的初始状态（与前端 emptyState / learn.js 的 freshState 对齐） */
function emptyState() {
  return {
    due: null, fsrsDueAt: '', stability: 0, difficulty: 0, state: 0,
    reps: 0, lapses: 0, learningSteps: 0, lastReview: null, lastReviewAt: ''
  };
}

module.exports = {
  TZ: TZ,
  RATING: RATING,
  RATING_NAME: RATING_NAME,
  dayOf: dayOf, dateOfDay: dateOfDay, stampOf: stampOf, anyDate: anyDate,
  cardOf: cardOf, stateOf: stateOf, emptyState: emptyState,
  ratingOf: ratingOf, grade: grade, retrievabilityOf: retrievabilityOf
};
