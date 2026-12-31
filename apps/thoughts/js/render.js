/* ============================================================
   思想集 · 画布渲染
   ------------------------------------------------------------
   绘制模型：主画布用 setTransform(DPR*k, 0, 0, DPR*k, DPR*x, DPR*y)
   一次性进入世界坐标，之后所有绘制都按世界单位算，字号线宽自然随缩放变化。
   只有「视觉上必须恒定」的东西（1px 细线、手柄半径、悬浮标签）才除以 k 抵回来。

   三级显示：
     full  标题 + 摘要         k >= 0.55
     title 仅标题              0.26 <= k < 0.55
     dot   圆点，悬浮出标题     k < 0.26
   用户设置 density=title 时，full 被压到 title（节点整体更小，适合想法很多时）
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;
  const Cam = TS.Camera;
  const Text = TS.Text;

  let cv = null;
  let ctx = null;
  let DPR = 1;
  let dirty = true;

  /* ---------- 性能计量（网址加 ?perf=1 才开，平时零开销） ----------
     只做两件事：量出每帧各段耗时、数出这帧画了多少东西。
     有了这两个数，才知道该优化哪儿 —— 否则只能靠猜。 */
  const PERF = (function () {
    try { return new URLSearchParams(location.search).get('perf') === '1'; }
    catch (e) { return false; }
  })();
  const perf = { clear: 0, grid: 0, links: 0, notes: 0, total: 0, visible: 0, nodes: 0 };
  let perfEl = null, perfN = 0, perfSum = 0, perfMax = 0;
  let perfC = 0, perfG = 0, perfL = 0, perfK = 0;

  /* ---------- 手势期间降级 ----------
     实测（手机 ?perf=1）：点级 2.6ms，一旦进入标题级就是 15~32ms/帧 ——
     卡在「每帧重画 61 张卡」，而 61 张卡里 80% 的开销是文字和逐卡的状态切换。
     缩放过程中文字本来就是模糊的，看不清也没人看，所以手势期间只铺色块。
     手停下来 140ms 后补一帧全质量，屏幕上不会留下降级的画面。 */
  let interacting = false;
  let settleTimer = 0;
  let guardTimer = 0;
  function setInteracting(on) {
    if (on) {
      if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; }
      /* 看门狗：手指在画布外抬起时 pointerup 可能收不到，不兜底的话
         降级会一直挂着 —— 那比卡更难受（文字全没了）。 */
      if (guardTimer) clearTimeout(guardTimer);
      guardTimer = setTimeout(function () {
        guardTimer = 0;
        setInteracting(false);
      }, 900);
      if (interacting) return;
      interacting = true;
      dirty = true;
      return;
    }
    if (!interacting) return;
    if (guardTimer) { clearTimeout(guardTimer); guardTimer = 0; }
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(function () {
      settleTimer = 0;
      interacting = false;
      dirty = true;
    }, 140);
  }

  /* 阴影开关：Canvas 的 shadowBlur 是逐像素模糊，200 张卡每帧 200 次模糊
     是这套渲染里最贵的一项。只在「放大到能读内容 + 屏幕内卡片不多」时才开。
     关掉之后卡片靠已有的描边区分边界，远看几乎无差别。 */
  const SHADOW_MAX_CARDS = 60;
  let shadowOn = true;

  /* 当前帧屏幕内的条目数（不含主题），draw 开头先数一遍，供上面的开关用 */
  function countVisibleCards() {
    const k = Cam.cam.k;
    const lv = levelOf(k);
    if (lv === 'dot') return 0;      /* 点级别没有卡片，也就没有阴影 */
    const cw = Cam.cam;
    const vx1 = -cw.x / k, vy1 = -cw.y / k;
    const vx2 = (-cw.x + cw.w) / k, vy2 = (-cw.y + cw.h) / k;
    const list = TS.Store.state.data.thoughts;
    let n = 0;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t.revoked || t.kind === 'topic') continue;
      const r = nodeRect(t, lv);
      if (r.x > vx2 || r.x + r.w < vx1 || r.y > vy2 || r.y + r.h < vy1) continue;
      n++;
      if (n > SHADOW_MAX_CARDS) return n;   /* 够多了，不用数完 */
    }
    return n;
  }

  const view = {
    hoverId: null,
    selected: null,        /* 单选 id */
    multi: [],             /* 框选/多选 id 列表 */
    flash: Object.create(null),  /* 搜索命中闪烁：id -> 到期时间戳 */
    linking: null,         /* { from, x, y } 连线拖拽中 */
    marquee: null,         /* { x0, y0, x1, y1 } 屏幕坐标框选 */
    /* 筛选：命中的 id 集合。null = 没筛。
       不隐藏、只压暗 —— 位置本身就是信息，把节点藏掉等于把这堆想法的
       空间结构一起抹了，你会立刻找不到刚才在看的那一块。 */
    filterIds: null
  };

  /* ---------- 主题色（从 CSS 变量读，跟随明暗主题） ---------- */
  const theme = {
    accent: '#e0553f',
    ink: '#23221f',
    ink2: '#5c5a55',
    ink3: '#918e88',
    panel: '#ffffff',
    canvas: '#fbfbfa',
    grid: '#eeedea',
    gridMajor: '#e3e1dc',
    line: '#e8e6e1',
    ghost: '#efeeea'
  };

  function readTheme() {
    const cs = getComputedStyle(document.body);
    function g(name, fb) {
      const v = cs.getPropertyValue(name).trim();
      return v || fb;
    }
    theme.accent = g('--accent', '#e0553f');
    theme.ink = g('--ink', '#23221f');
    theme.ink2 = g('--ink-2', '#5c5a55');
    theme.ink3 = g('--ink-3', '#918e88');
    theme.panel = g('--panel', '#ffffff');
    theme.canvas = g('--bg-canvas', '#fbfbfa');
    theme.grid = g('--grid-line', '#eeedea');
    theme.gridMajor = g('--grid-line-major', '#e3e1dc');
    theme.line = g('--panel-line', '#e8e6e1');
    theme.ghost = g('--note-ghost', '#efeeea');
  }

  /* ---------- 尺寸 ---------- */
  function resize() {
    const rect = cv.parentElement.getBoundingClientRect();
    const w = Math.max(1, Math.round(rect.width));
    const h = Math.max(1, Math.round(rect.height));
    DPR = Math.min(window.devicePixelRatio || 1, 2);

    cv.width = Math.round(w * DPR);
    cv.height = Math.round(h * DPR);
    cv.style.width = w + 'px';
    cv.style.height = h + 'px';

    Cam.setViewport(w, h);
    readTheme();
    Text.resetCache();

    if (!Cam.cam.panned && w > 0 && h > 0) {
      Cam.cam.x = w / 2;
      Cam.cam.y = h / 2;
    }
    requestDraw();
  }

  function requestDraw() { dirty = true; }

  /* ---------- 级别与几何 ---------- */
  function levelOf(k) {
    const density = TS.Store.state.data.settings.density;
    let lv;
    if (k >= S.LEVEL.TITLE_AT) lv = 'full';
    else if (k >= S.LEVEL.DOT_AT) lv = 'title';
    else lv = 'dot';
    if (density === 'title' && lv === 'full') lv = 'title';
    return lv;
  }

  /* 主题从「大卡片」降成「一枚胶囊」。
     当初它是大卡片，因为它是分组的头；现在「按主题看」交给筛选条了，
     画布上它再占 224×68 就是跟内容抢版面 —— 310 条里 18 个大块头，
     一笔账算下来能吃掉一整屏。留一枚标签，位置不变，仍然当簇心和连线落点。 */
  const TOPIC_SIZE = {
    full:  { w: 208, h: 34 },
    title: { w: 188, h: 30 },
    dot:   { w: 20,  h: 20 }
  };

  function nodeRect(t, lv) {
    lv = lv || levelOf(Cam.cam.k);
    const sz = (t.kind === 'topic' ? TOPIC_SIZE[lv] : S.NODE_SIZE[lv]);
    return {
      x: t.layout.x - sz.w / 2,
      y: t.layout.y - sz.h / 2,
      w: sz.w,
      h: sz.h
    };
  }

  function rectCenter(r) { return { x: r.x + r.w / 2, y: r.y + r.h / 2 }; }

  /* 从矩形中心朝某点方向，与矩形边的交点 */
  function edgePoint(r, tx, ty) {
    const c = rectCenter(r);
    const dx = tx - c.x;
    const dy = ty - c.y;
    if (dx === 0 && dy === 0) return c;
    const hw = r.w / 2;
    const hh = r.h / 2;
    const sx = dx === 0 ? Infinity : hw / Math.abs(dx);
    const sy = dy === 0 ? Infinity : hh / Math.abs(dy);
    const s = Math.min(sx, sy);
    return { x: c.x + dx * s, y: c.y + dy * s };
  }

  /* 节点的可交互矩形（dot 级别也要有足够大的命中区，否则点不中） */
  function hitRect(t, lv) {
    const r = nodeRect(t, lv);
    if (lv === 'dot') {
      const pad = 10 / Cam.cam.k;
      return { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
    }
    return r;
  }

  /* ---------- 命中测试 ---------- */
  function hitTest(sx, sy) {
    const w = Cam.screenToWorld(sx, sy);
    const lv = levelOf(Cam.cam.k);
    const list = TS.Store.state.data.thoughts;
    /* 倒序：后画的在上，优先命中 */
    for (let i = list.length - 1; i >= 0; i--) {
      const t = list[i];
      if (t.revoked) continue;
      const r = hitRect(t, lv);
      if (w.x >= r.x && w.x <= r.x + r.w && w.y >= r.y && w.y <= r.y + r.h) {
        return t;
      }
    }
    return null;
  }

  /* 选中节点的四个连线手柄（世界坐标） */
  function handlesOf(t) {
    if (!t) return [];
    const r = nodeRect(t);
    const c = rectCenter(r);
    const off = 9 / Cam.cam.k;
    return [
      { side: 'n', x: c.x, y: r.y - off },
      { side: 'e', x: r.x + r.w + off, y: c.y },
      { side: 's', x: c.x, y: r.y + r.h + off },
      { side: 'w', x: r.x - off, y: c.y }
    ];
  }

  function hitHandle(sx, sy) {
    const t = TS.Store.get(view.selected);
    if (!t || t.revoked) return null;
    const w = Cam.screenToWorld(sx, sy);
    const hh = 10 / Cam.cam.k;
    const hs = handlesOf(t);
    for (let i = 0; i < hs.length; i++) {
      const d = Math.hypot(hs[i].x - w.x, hs[i].y - w.y);
      if (d <= hh) return hs[i];
    }
    return null;
  }

  /* ---------- 网格 ---------- */
  function drawGrid() {
    const k = Cam.cam.k;
    const vr = Cam.viewRect();

    let step = 22;
    while (step * k < 15) step *= 2;
    while (step * k > 46) step /= 2;

    const major = step * 5;

    function lines(sp, color, width) {
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = width / k;

      const x0 = Math.floor(vr.minX / sp) * sp;
      const x1 = Math.ceil(vr.maxX / sp) * sp;
      for (let x = x0; x <= x1; x += sp) {
        ctx.moveTo(x, vr.minY);
        ctx.lineTo(x, vr.maxY);
      }
      const y0 = Math.floor(vr.minY / sp) * sp;
      const y1 = Math.ceil(vr.maxY / sp) * sp;
      for (let y = y0; y <= y1; y += sp) {
        ctx.moveTo(vr.minX, y);
        ctx.lineTo(vr.maxX, y);
      }
      ctx.stroke();
    }

    lines(step, theme.grid, 1);
    lines(major, theme.gridMajor, 1);

    /* 原点十字：长时间没用之后有个绝对参照，不然会迷路 */
    ctx.beginPath();
    ctx.strokeStyle = theme.gridMajor;
    ctx.lineWidth = 1.5 / k;
    ctx.moveTo(-14 / k, 0);
    ctx.lineTo(14 / k, 0);
    ctx.moveTo(0, -14 / k);
    ctx.lineTo(0, 14 / k);
    ctx.stroke();
  }

  /* ---------- 连线 ----------
     ★ 2026-12-05 改成「同样式分组，一次描边」。
     以前每条线都 beginPath + stroke 一次，300 条线 = 300 次描边调用，
     而且屏幕外的线也照画。现在按「颜色 + 线宽 + 虚线 + 透明度」分组，
     一组只调一次样式、一次 stroke；再按线段包围盒裁掉视口外的。 */
  function drawLinks() {
    const k = Cam.cam.k;
    const lv = levelOf(k);
    const rels = TS.Store.state.data.relations;
    const Store = TS.Store;

    /* dot 级别只画极简的线，不画箭头和标签，否则一团糊 */
    const bare = (lv === 'dot');
    /* 筛选时：只要有一端被筛掉，这条线也淡下去 —— 否则被压暗的节点
       靠 300 根线还连着，画面看着像没筛 */
    const fd = view.filterIds;
    const vr = Cam.viewRect();
    const pad = 60 / k;   /* 曲线外扩 5.5%，留点余量免得边缘线被误裁 */

    const lineGroups = Object.create(null);
    const arrowGroups = Object.create(null);
    const labels = [];

    rels.forEach((r) => {
      /* thoughts/3：领域已经是属性（scene），「归属」线不再表达任何东西 —— 不画。
         存量数据里还有 292 条，等迁移清掉；这里先挡住，免得主题节点删了以后
         线连到空气上。 */
      if (r.type === 'abstracts') return;
      const a = Store.get(r.from);
      const b = Store.get(r.to);
      if (!a || !b || a.revoked || b.revoked) return;

      const ra = nodeRect(a, lv);
      const rb = nodeRect(b, lv);
      const ca = rectCenter(ra);
      const cb = rectCenter(rb);

      const p1 = edgePoint(ra, cb.x, cb.y);
      const p2 = edgePoint(rb, ca.x, ca.y);

      /* 视口裁剪：两端都在同一侧外面就跳过 */
      if ((p1.x < vr.minX - pad && p2.x < vr.minX - pad) ||
          (p1.x > vr.maxX + pad && p2.x > vr.maxX + pad) ||
          (p1.y < vr.minY - pad && p2.y < vr.minY - pad) ||
          (p1.y > vr.maxY + pad && p2.y > vr.maxY + pad)) return;

      const def = S.REL[r.type] || S.REL.relates;
      const emphasized = (view.selected === r.from || view.selected === r.to ||
                          view.hoverId === r.from || view.hoverId === r.to);

      /* 「归属」到主题的连线有几百条，按关系类型原样画会把画面糊成一片。
         它们只是表示从属，不是需要读的信息：细、实、淡，只在强调时亮起来。
         注意这里不能跟着 emphasized 换虚线 —— 选中一个主题会让几十条入边同时变虚线。 */
      const toTopic = (r.type === 'abstracts');

      const width = (emphasized ? def.width
        : (toTopic ? 0.9 : (bare ? 1.2 : def.width * 0.82))) / k;
      const dashArr = (def.dash.length && !toTopic)
        ? def.dash.map((v) => v / Math.max(k, 0.6))
        : null;

      /* 放大到能读内容时，归属线就是干扰——分组已经靠位置和同色表达了；
         缩到看结构时反而需要它，才留一点。 */
      const cut = fd && (!fd.has(r.from) || !fd.has(r.to)) ? 0.18 : 1;
      const alpha = (toTopic
        ? (emphasized ? 0.5 : (k > 0.5 ? 0.1 : 0.19))
        : (emphasized ? 0.95 : (bare ? 0.28 : 0.42))) * cut;

      /* 轻微弯曲，避免多条线重合时完全叠在一起 */
      const mx = (p1.x + p2.x) / 2;
      const my = (p1.y + p2.y) / 2;
      const cx = mx + (p2.y - p1.y) * 0.055;
      const cy = my - (p2.x - p1.x) * 0.055;

      /* 分组键：同样的样式才放一组。alpha 保留两位小数，避免浮点把组切碎 */
      const gk = def.color + '|' + width.toFixed(2) + '|' +
        (dashArr ? dashArr.join(',') : '') + '|' + alpha.toFixed(2);
      let g = lineGroups[gk];
      if (!g) {
        g = lineGroups[gk] = {
          color: def.color, width: width, dash: dashArr, alpha: alpha, segs: []
        };
      }
      g.segs.push(p1.x, p1.y, cx, cy, p2.x, p2.y);

      /* 箭头 */
      if (def.arrow && !bare) {
        const ang = Math.atan2(p2.y - cy, p2.x - cx);
        const size = 7 / k;
        const aAlpha = (emphasized ? 0.95 : 0.55) * cut;
        const ak = def.color + '|' + width.toFixed(2) + '|' + aAlpha.toFixed(2);
        let ag = arrowGroups[ak];
        if (!ag) {
          ag = arrowGroups[ak] = {
            color: def.color, width: width, alpha: aAlpha, segs: []
          };
        }
        ag.segs.push(p2.x, p2.y, ang, size);
      }

      /* 关系标签：只在放大且强调时出现，数量很少，单独收集 */
      if (lv === 'full' && k > 0.72 && cut === 1 && (emphasized || view.hoverId)) {
        const len = Math.hypot(p2.x - p1.x, p2.y - p1.y);
        if (len > 66 / k) labels.push({ p1, p2, cx, cy, def });
      }
    });

    /* ---- 画线：一组一次 stroke ---- */
    ctx.setLineDash([]);
    Object.keys(lineGroups).forEach((gk) => {
      const g = lineGroups[gk];
      ctx.beginPath();
      ctx.strokeStyle = g.color;
      ctx.lineWidth = g.width;
      if (g.dash) ctx.setLineDash(g.dash);
      else ctx.setLineDash([]);
      ctx.globalAlpha = g.alpha;
      const s = g.segs;
      for (let i = 0; i < s.length; i += 6) {
        ctx.moveTo(s[i], s[i + 1]);
        ctx.quadraticCurveTo(s[i + 2], s[i + 3], s[i + 4], s[i + 5]);
      }
      ctx.stroke();
    });

    /* ---- 画箭头：同样一组一次 ---- */
    ctx.setLineDash([]);
    Object.keys(arrowGroups).forEach((ak) => {
      const g = arrowGroups[ak];
      ctx.beginPath();
      ctx.strokeStyle = g.color;
      ctx.lineWidth = g.width;
      ctx.globalAlpha = g.alpha;
      const s = g.segs;
      for (let i = 0; i < s.length; i += 4) {
        const px = s[i], py = s[i + 1], ang = s[i + 2], size = s[i + 3];
        ctx.moveTo(px, py);
        ctx.lineTo(px - Math.cos(ang - 0.42) * size, py - Math.sin(ang - 0.42) * size);
        ctx.moveTo(px, py);
        ctx.lineTo(px - Math.cos(ang + 0.42) * size, py - Math.sin(ang + 0.42) * size);
      }
      ctx.stroke();
    });

    /* ---- 关系标签 ---- */
    labels.forEach((L) => {
      const { p1, p2, cx, cy, def } = L;
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      ctx.font = (10 / k) + 'px -apple-system,"PingFang SC",sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const t = 0.5;
      const lx = (1 - t) * (1 - t) * p1.x + 2 * (1 - t) * t * cx + t * t * p2.x;
      const ly = (1 - t) * (1 - t) * p1.y + 2 * (1 - t) * t * cy + t * t * p2.y;
      const label = def.label;
      const tw = ctx.measureText(label).width;
      /* 白色底衬，防止压住网格 */
      ctx.fillStyle = theme.canvas;
      ctx.globalAlpha = 0.92;
      const padx = 3 / k;
      const pady = 2 / k;
      const bh = 14 / k;
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(lx - tw / 2 - padx, ly - bh / 2 + 1 / k, tw + padx * 2, bh, 3 / k);
      } else {
        ctx.rect(lx - tw / 2 - padx, ly - bh / 2 + 1 / k, tw + padx * 2, bh);
      }
      ctx.fill();
      ctx.globalAlpha = 0.9;
      ctx.fillStyle = def.color;
      ctx.fillText(label, lx, ly + 1 / k);
    });

    ctx.globalAlpha = 1;
    ctx.setLineDash([]);
  }

  /* ---------- 节点 ----------
     onlyTopic=true 时只画主题节点（画在条目下层），否则只画普通条目。
     分两层是为了让主题当簇心：条目的连线指向它，它不能被条目盖住。 */
  function topicCounts() {
    const rels = TS.Store.state.data.relations;
    const m = Object.create(null);
    for (let i = 0; i < rels.length; i++) {
      if (rels[i].type === 'abstracts') m[rels[i].to] = (m[rels[i].to] || 0) + 1;
    }
    return m;
  }

  /* 手势期间的低质量绘制：只铺色块。
     把「逐卡 save/restore + 设字体 + 量文字 + fillText」换成「按颜色分组，
     一组一次 fill」—— 61 张卡从 61 次绘制塌成不到 18 次。
     缩放手势里文字本来就在抖，看不清，省掉它换帧率是划算的。 */
  function drawNotesFast(onlyTopic, lv) {
    const k = Cam.cam.k;
    const cw = Cam.cam;
    const vx1 = -cw.x / k, vy1 = -cw.y / k;
    const vx2 = (-cw.x + cw.w) / k, vy2 = (-cw.y + cw.h) / k;
    const list = TS.Store.state.data.thoughts;
    const normal = new Map();      /* fill 色 -> [rect] */
    const dimmed = new Map();
    const rings = [];

    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t.revoked) continue;
      if (onlyTopic ? t.kind !== 'topic' : t.kind === 'topic') continue;

      const r = nodeRect(t, lv);
      if (r.x > vx2 || r.x + r.w < vx1 || r.y > vy2 || r.y + r.h < vy1) continue;

      const col = S.COLORS[t.layout.color] || S.COLORS.amber;
      const isTopic = t.kind === 'topic';
      const fill = isTopic ? col.line
        : (t.status === 'dropped' ? theme.ghost : col.bg);
      const isDim = !!view.filterIds && !view.filterIds.has(t.id);
      const box = isDim ? dimmed : normal;
      let arr = box.get(fill);
      if (!arr) { arr = []; box.set(fill, arr); }
      arr.push(r);

      if (view.selected === t.id || view.hoverId === t.id) rings.push(r);
    }

    const rad = 5;
    ctx.setLineDash([]);
    normal.forEach(function (arr, fill) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = fill;
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const r = arr[i];
        if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, rad);
        else roundRectPath(r.x, r.y, r.w, r.h, rad);
      }
      ctx.fill();
    });
    dimmed.forEach(function (arr, fill) {
      ctx.globalAlpha = 0.15;
      ctx.fillStyle = fill;
      ctx.beginPath();
      for (let i = 0; i < arr.length; i++) {
        const r = arr[i];
        if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, rad);
        else roundRectPath(r.x, r.y, r.w, r.h, rad);
      }
      ctx.fill();
    });

    if (rings.length) {
      ctx.globalAlpha = 1;
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2 / k;
      ctx.beginPath();
      for (let i = 0; i < rings.length; i++) {
        const r = rings[i];
        const p = 2.5 / k;
        if (ctx.roundRect) ctx.roundRect(r.x - p, r.y - p, r.w + p * 2, r.h + p * 2, rad + 2 / k);
        else roundRectPath(r.x - p, r.y - p, r.w + p * 2, r.h + p * 2, rad + 2 / k);
      }
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
  }

  function drawNotes(onlyTopic) {
    const k = Cam.cam.k;
    const lv = levelOf(k);
    /* 手势中：点级本来就便宜（只画圆），不动；标题/全文级走降级路径 */
    if (interacting && lv !== 'dot') { drawNotesFast(onlyTopic, lv); return; }
    const list = TS.Store.state.data.thoughts;
    const tcount = onlyTopic ? topicCounts() : null;

    /* 视口裁剪：300+ 个带阴影的卡片每帧全画会掉帧。
       屏幕外的节点连 nodeRect 都不该白算 —— 但 dot 级别只画圆点，很便宜，不裁 */
    const cw = Cam.cam;
    const vx1 = -cw.x / k, vy1 = -cw.y / k;
    const vx2 = (-cw.x + cw.w) / k, vy2 = (-cw.y + cw.h) / k;
    const clip = lv !== 'dot';

    list.forEach((t) => {
      if (t.revoked) return;
      if (onlyTopic ? t.kind !== 'topic' : t.kind === 'topic') return;

      const r = nodeRect(t, lv);
      if (clip && (r.x > vx2 || r.x + r.w < vx1 || r.y > vy2 || r.y + r.h < vy1)) return;
      const inMulti = view.multi.indexOf(t.id) >= 0;
      const isSel = (view.selected === t.id) || inMulti;
      const isHover = view.hoverId === t.id;
      const dim = !!view.filterIds && !view.filterIds.has(t.id);

      if (lv === 'dot') {
        drawDot(t, r, isSel, isHover, dim);
        return;
      }

      const isTopic = t.kind === 'topic';
      const col = S.COLORS[t.layout.color] || S.COLORS.amber;

      if (isTopic) {
        const flashT = view.flash[t.id];
        drawTopicPill(t, r, col, isSel, isHover, dim,
          (tcount && tcount[t.id]) || 0, !!(flashT && flashT > Date.now()));
        return;
      }

      const st = S.STATUS[t.status] ? t.status : 'settled';
      const isDropped = st === 'dropped';
      /* 待审复用「存疑」那套虚线视觉，只换颜色 —— 两者都是「还不能拿来用」，
         但原因不同：一个是我想不明白，一个是还没被我看过。
         用同一套形状、不同颜色，比再造一种视觉语言省眼睛。 */
      const isPending = st === 'pending';
      const isDoubting = st === 'doubting' || isPending;
      const dashColor = S.STATUS[st] ? S.STATUS[st].color : S.STATUS.doubting.color;

      /* 已弃：整卡压暗 + 底色换成中性灰（等于去饱和）。
         留着原色会让人误以为这条还是有效内容。
         被筛掉：再压一层，但保持形状 —— 你要能看出「那边还有一片东西」 */
      const baseAlpha = dim ? (isHover ? 0.55 : 0.15) : 1;
      ctx.globalAlpha = baseAlpha * (isDropped ? 0.55 : 1);

      /* 卡片 */
      ctx.save();
      if (!isDropped && shadowOn) {
        ctx.shadowColor = 'rgba(35,34,31,.13)';
        ctx.shadowBlur = 14 / k;
        ctx.shadowOffsetY = 3 / k;
      }

      ctx.beginPath();
      const rad = 5;
      if (ctx.roundRect) {
        ctx.roundRect(r.x, r.y, r.w, r.h, rad);
      } else {
        /* 兜底：手绘圆角矩形 */
        roundRectPath(r.x, r.y, r.w, r.h, rad);
      }
      ctx.fillStyle = isDropped ? theme.ghost : col.bg;
      ctx.fill();
      ctx.restore();

      /* 边框：三态各有样子
         已定=实线、存疑=琥珀虚线、已弃=灰细线 */
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(r.x, r.y, r.w, r.h, rad);
      } else {
        roundRectPath(r.x, r.y, r.w, r.h, rad);
      }
      if (isDropped) {
        ctx.setLineDash([]);
        ctx.strokeStyle = 'rgba(35,34,31,.16)';
        ctx.lineWidth = 1 / k;
      } else if (isDoubting) {
        ctx.setLineDash([5 / k, 3.5 / k]);
        ctx.strokeStyle = dashColor;
        ctx.lineWidth = 1.3 / k;
      } else {
        ctx.setLineDash([]);
        ctx.strokeStyle = col.line;
        ctx.lineWidth = 1 / k;
      }
      ctx.stroke();
      ctx.setLineDash([]);

      /* 存疑：左侧竖条。虚线边框缩小时最先糊掉，实心色块远看还留得住 */
      if (isDoubting) {
        ctx.beginPath();
        if (ctx.roundRect) ctx.roundRect(r.x + 1, r.y + 10, 3.2, r.h - 20, 1.6);
        else ctx.rect(r.x + 1, r.y + 10, 3.2, r.h - 20);
        ctx.fillStyle = dashColor;
        ctx.fill();
      }

      /* 选中 / 悬停 / 搜索闪烁。多选用虚线，跟单选区分开 */
      const flash = view.flash[t.id];
      const flashing = flash && flash > Date.now();

      if (isSel || isHover || flashing) {
        ctx.beginPath();
        if (ctx.roundRect) {
          ctx.roundRect(r.x - 2.5 / k, r.y - 2.5 / k, r.w + 5 / k, r.h + 5 / k, rad + 2 / k);
        } else {
          roundRectPath(r.x - 2.5 / k, r.y - 2.5 / k, r.w + 5 / k, r.h + 5 / k, rad + 2 / k);
        }
        if (inMulti && view.selected !== t.id) ctx.setLineDash([5 / k, 3.5 / k]);
        ctx.strokeStyle = flashing ? theme.accent : (isSel ? theme.accent : 'rgba(35,34,31,.28)');
        ctx.lineWidth = (isSel || flashing ? 2 : 1.4) / k;
        ctx.stroke();
        ctx.setLineDash([]);
      }

      /* 状态角标 */
      if (st !== 'settled') {
        drawBadge(r, S.STATUS[st].mark, S.STATUS[st].color);
      }

      /* 文字 */
      const padX = isDoubting ? 17 : 13;
      const innerW = r.w - padX * 2;

      if (lv === 'full') {
        /* 标题 */
        ctx.font = '600 13.5px -apple-system,"PingFang SC",sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'top';
        ctx.fillStyle = isDropped ? theme.ink3 : theme.ink;

        const titleSrc = t.title || '未命名';
        const titleLines = Text.wrap(ctx, titleSrc, innerW, 2);
        let ty = r.y + 12;
        titleLines.lines.forEach((line) => {
          ctx.fillText(line, r.x + padX, ty);
          ty += 18;
        });

        /* 摘要 */
        const sumSrc = t.summary || (t.content ? S.plain(t.content).slice(0, 90) : '');
        if (sumSrc) {
          ctx.font = '12px -apple-system,"PingFang SC",sans-serif';
          ctx.fillStyle = (isDropped || !t.summary) ? theme.ink3 : theme.ink2;
          const avail = Math.floor((r.y + r.h - 9 - ty) / 15.2);
          if (avail > 0) {
            const sumLines = Text.wrap(ctx, sumSrc, innerW, Math.min(avail, 3));
            let sy = ty + 3;
            sumLines.lines.forEach((line) => {
              ctx.fillText(line, r.x + padX, sy);
              sy += 15.2;
            });
          }
        }
      } else {
        /* title 级：单行标题 */
        ctx.font = '600 12px -apple-system,"PingFang SC",sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillStyle = isDropped ? theme.ink3 : theme.ink;
        const label = Text.ellipsis(ctx, t.title || '未命名', innerW);
        ctx.fillText(label, r.x + r.w / 2, r.y + r.h / 2 + 0.5);
      }

      ctx.globalAlpha = 1;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    });
  }

  /* 主题胶囊：一枚标签，不抢版面。
     它是簇心，缩到点级别仍然比普通点大；放大时读作「这块属于哪个主题」。 */
  function drawTopicPill(t, r, col, isSel, isHover, dim, n, flashing) {
    const k = Cam.cam.k;
    const rad = r.h / 2;
    const cy = r.y + r.h / 2;

    ctx.globalAlpha = dim ? (isHover ? 0.6 : 0.18) : 1;

    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(r.x, r.y, r.w, r.h, rad);
    else roundRectPath(r.x, r.y, r.w, r.h, rad);

    ctx.save();
    if (shadowOn) {
      ctx.shadowColor = 'rgba(35,34,31,.10)';
      ctx.shadowBlur = 12 / k;
      ctx.shadowOffsetY = 2 / k;
    }
    ctx.fillStyle = col.line;
    ctx.fill();
    ctx.restore();

    ctx.strokeStyle = 'rgba(35,34,31,.10)';
    ctx.lineWidth = 1 / k;
    ctx.stroke();

    /* 文字：一个色点 + 主题名 + 条数，整体居中。
       先在 12px 下量标题，再在 11px 下量条数，避免两次字号互相污染 */
    const dotD = 6;
    const gap = 7;
    const cntTxt = n ? String(n) : '';
    ctx.font = '11px -apple-system,"PingFang SC",sans-serif';
    const cntW = n ? ctx.measureText(cntTxt).width + 7 : 0;
    ctx.font = '600 12px -apple-system,"PingFang SC",sans-serif';
    const avail = Math.max(28, r.w - dotD - gap - cntW - 20);
    const label = Text.ellipsis(ctx, t.title || '未命名', avail);
    const lw = ctx.measureText(label).width;

    const totalW = dotD + gap + lw + cntW;
    const sx = r.x + Math.max(10, (r.w - totalW) / 2);

    ctx.beginPath();
    ctx.arc(sx + dotD / 2, cy, dotD / 2, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(35,34,31,.30)';
    ctx.fill();

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = '600 12px -apple-system,"PingFang SC",sans-serif';
    ctx.fillStyle = theme.ink;
    ctx.fillText(label, sx + dotD + gap, cy + 0.5);

    if (n) {
      ctx.font = '11px -apple-system,"PingFang SC",sans-serif';
      ctx.fillStyle = theme.ink3;
      ctx.fillText(cntTxt, sx + dotD + gap + lw + 7, cy + 0.5);
    }

    if (isSel || isHover || flashing) {
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(r.x - 2 / k, r.y - 2 / k, r.w + 4 / k, r.h + 4 / k, rad + 2 / k);
      } else {
        roundRectPath(r.x - 2 / k, r.y - 2 / k, r.w + 4 / k, r.h + 4 / k, rad + 2 / k);
      }
      ctx.strokeStyle = (isSel || flashing) ? theme.accent : 'rgba(35,34,31,.28)';
      ctx.lineWidth = (isSel || flashing ? 2 : 1.4) / k;
      ctx.stroke();
    }

    ctx.globalAlpha = 1;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  function drawDot(t, r, isSel, isHover, dim) {
    const k = Cam.cam.k;
    const col = S.COLORS[t.layout.color] || S.COLORS.amber;
    const cx = r.x + r.w / 2;
    const cy = r.y + r.h / 2;
    /* 半径按屏幕像素恒定 —— 用世界单位的话，缩到 15% 时只剩不到 1px，等于没画 */
    const isTopic = t.kind === 'topic';
    const st = S.STATUS[t.status] ? t.status : 'settled';
    const rad = (isTopic ? 9 : 5.5) / k;
    /* 看不清字的时候，状态只能靠形状表达：
       实心=已定、空心+琥珀环=存疑、空心+斜杠=已弃 */
    const hollow = st !== 'settled';

    const baseAlpha = dim ? (isHover ? 0.55 : 0.17) : 1;
    ctx.globalAlpha = baseAlpha * (st === 'dropped' ? 0.6 : 1);

    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    if (hollow) {
      ctx.fillStyle = theme.canvas;
      ctx.fill();
      ctx.strokeStyle = S.STATUS[st].color;
      ctx.lineWidth = 1.6 / k;
    } else {
      ctx.fillStyle = col.bg;
      ctx.fill();
      ctx.strokeStyle = isTopic ? col.line : 'rgba(35,34,31,.22)';
      ctx.lineWidth = (isTopic ? 2 : 1.2) / k;
    }
    ctx.stroke();

    if (st === 'dropped') {
      const d = rad * 0.66;
      ctx.beginPath();
      ctx.moveTo(cx - d, cy + d);
      ctx.lineTo(cx + d, cy - d);
      ctx.strokeStyle = S.STATUS.dropped.color;
      ctx.lineWidth = 1.4 / k;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    if (isSel || isHover) {
      ctx.beginPath();
      ctx.arc(cx, cy, rad + 3 / k, 0, Math.PI * 2);
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.6 / k;
      ctx.stroke();
    }

    /* 悬浮标签：固定像素大小，否则缩到 8% 时字全糊了 */
    if (isHover) {
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1 / k, 1 / k);
      ctx.font = '600 11px -apple-system,"PingFang SC",sans-serif';
      const label = Text.ellipsis(ctx, t.title || '未命名', 200);
      const tw = ctx.measureText(label).width;
      const bw = tw + 16;
      const bh = 24;
      const by = -rad * k - bh - 6;

      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(-bw / 2, by, bw, bh, 6);
      } else {
        roundRectPath(-bw / 2, by, bw, bh, 6);
      }
      ctx.fillStyle = theme.ink;
      ctx.shadowColor = 'rgba(0,0,0,.18)';
      ctx.shadowBlur = 10;
      ctx.shadowOffsetY = 2;
      ctx.fill();
      ctx.shadowColor = 'transparent';
      ctx.shadowBlur = 0;
      ctx.shadowOffsetY = 0;

      ctx.fillStyle = '#fff';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, 0, by + bh / 2 + 0.5);
      ctx.restore();
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
  }

  /* 状态角标：右上角一个小圆。
     缩到 title 级时边框那点虚线已经看不出来了，这个角标是最后一道可读信号。 */
  function drawBadge(r, mark, color) {
    const rad = 7.5;
    const cx = r.x + r.w - rad - 4;
    const cy = r.y + rad + 4;

    ctx.beginPath();
    ctx.arc(cx, cy, rad, 0, Math.PI * 2);
    ctx.fillStyle = color;
    ctx.fill();

    ctx.fillStyle = '#fff';
    ctx.font = '700 10px -apple-system,"PingFang SC",sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(mark, cx, cy + 0.4);
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
  }

  /* 框选矩形：屏幕坐标，不受相机影响 */
  function drawMarquee() {
    const m = view.marquee;
    if (!m) return;
    const x = Math.min(m.x0, m.x1);
    const y = Math.min(m.y0, m.y1);
    const w = Math.abs(m.x1 - m.x0);
    const h = Math.abs(m.y1 - m.y0);

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    ctx.fillStyle = 'rgba(224,85,63,.07)';
    ctx.fillRect(x, y, w, h);
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 4]);
    ctx.strokeRect(x + 0.5, y + 0.5, w, h);
    ctx.setLineDash([]);
  }

  function roundRectPath(x, y, w, h, r) {
    const rr = Math.min(r, w / 2, h / 2);
    ctx.moveTo(x + rr, y);
    ctx.lineTo(x + w - rr, y);
    ctx.arcTo(x + w, y, x + w, y + rr, rr);
    ctx.lineTo(x + w, y + h - rr);
    ctx.arcTo(x + w, y + h, x + w - rr, y + h, rr);
    ctx.lineTo(x + rr, y + h);
    ctx.arcTo(x, y + h, x, y + h - rr, rr);
    ctx.lineTo(x, y + rr);
    ctx.arcTo(x, y, x + rr, y, rr);
    ctx.closePath();
  }

  /* ---------- 选中手柄 ---------- */
  function drawHandles() {
    const k = Cam.cam.k;
    const t = TS.Store.get(view.selected);
    if (!t || t.revoked) return;

    const r = nodeRect(t);
    const hs = handlesOf(t);

    /* 从节点边缘到手柄的连接短杆 */
    ctx.strokeStyle = 'rgba(224,85,63,.5)';
    ctx.lineWidth = 1 / k;
    hs.forEach((h) => {
      const c = rectCenter(r);
      const p = edgePoint(r, h.x, h.y);
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(h.x, h.y);
      ctx.stroke();
    });

    /* 手柄本体：半径按屏幕像素恒定 */
    hs.forEach((h) => {
      ctx.beginPath();
      ctx.arc(h.x, h.y, 4.5 / k, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 1.6 / k;
      ctx.stroke();
    });
  }

  /* ---------- 连线拖拽预览 ---------- */
  function drawLinking() {
    const lk = view.linking;
    if (!lk) return;
    const k = Cam.cam.k;
    const t = TS.Store.get(lk.from);
    if (!t) return;

    const r = nodeRect(t);
    const p = edgePoint(r, lk.x, lk.y);

    ctx.beginPath();
    ctx.moveTo(p.x, p.y);
    ctx.lineTo(lk.x, lk.y);
    ctx.strokeStyle = theme.accent;
    ctx.lineWidth = 1.8 / k;
    ctx.setLineDash([6 / k, 4 / k]);
    ctx.globalAlpha = 0.85;
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;

    /* 落点提示 */
    const target = hitTest(lk.sx, lk.sy);
    if (target && target.id !== lk.from) {
      const tr = nodeRect(target);
      ctx.beginPath();
      if (ctx.roundRect) {
        ctx.roundRect(tr.x - 3 / k, tr.y - 3 / k, tr.w + 6 / k, tr.h + 6 / k, 7);
      } else {
        roundRectPath(tr.x - 3 / k, tr.y - 3 / k, tr.w + 6 / k, tr.h + 6 / k, 7);
      }
      ctx.strokeStyle = theme.accent;
      ctx.lineWidth = 2.2 / k;
      ctx.stroke();
    }

    ctx.beginPath();
    ctx.arc(lk.x, lk.y, 3.5 / k, 0, Math.PI * 2);
    ctx.fillStyle = theme.accent;
    ctx.fill();
  }

  /* ---------- 主绘制 ---------- */
  /* ---------- 领域带名 ----------
     重排后八个领域是八条横带，光靠八种颜色记不住哪条是什么。
     用屏幕坐标画、字号固定 12px：世界坐标里的字缩到点级就没了，
     而带名恰恰在最缩小的时候最需要。位置由包围盒实时算，拖动卡片自动跟着走。 */
  function drawSceneBands() {
    const k = Cam.cam.k;
    if (k > 0.55) return;

    const all = TS.Store.state.data.thoughts;
    const box = {};
    for (let i = 0; i < all.length; i++) {
      const t = all[i];
      if (t.revoked || t.kind === 'topic') continue;
      const key = S.SCENE[t.scene] ? t.scene : '';
      let b = box[key];
      if (!b) b = box[key] = { x: Infinity, y: Infinity, n: 0 };
      if (t.layout.x < b.x) b.x = t.layout.x;
      if (t.layout.y < b.y) b.y = t.layout.y;
      b.n++;
    }

    const cam = Cam.cam;
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';

    Object.keys(box).forEach(function (key) {
      const b = box[key];
      if (!isFinite(b.x) || !isFinite(b.y)) return;

      const sx = b.x * k + cam.x;
      const sy = b.y * k + cam.y - 11;
      if (sx > cam.w || sy > cam.h || sx < -120 || sy < -16) return;

      const sc = S.SCENE[key];
      const label = sc ? sc.label : '未归领域';

      ctx.fillStyle = sc ? S.COLORS[sc.color].line : theme.ink3;
      ctx.beginPath();
      ctx.arc(sx + 4, sy, 3.6, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = theme.ink2;
      ctx.font = '600 12px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(label, sx + 13, sy);
      const w = ctx.measureText(label).width;

      ctx.fillStyle = theme.ink3;
      ctx.font = '11px -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.fillText(b.n + ' 条', sx + 17 + w, sy);
    });
  }

  function draw() {
    if (!ctx) return;
    const k = Cam.cam.k;
    const t0 = PERF ? performance.now() : 0;
    let mark = t0;

    /* 阴影开关：卡片太多就关掉，靠描边区分边界。
       手势期间一律关 —— 阴影是逐像素模糊，缩放时最不值这个钱。 */
    const vis = countVisibleCards();
    shadowOn = !interacting && vis <= SHADOW_MAX_CARDS;
    if (PERF) {
      perf.visible = vis;
      const all = TS.Store.state.data.thoughts;
      let total = 0;
      for (let i = 0; i < all.length; i++) {
        if (!all[i].revoked && all[i].kind !== 'topic') total++;
      }
      perf.nodes = total;
    }

    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    /* 不再 clearRect：下面这次 fillRect 铺满整块画布，清一遍等于白写 5MB 像素 */
    ctx.fillStyle = theme.canvas;
    ctx.fillRect(0, 0, Cam.cam.w, Cam.cam.h);
    if (PERF) { perf.clear = performance.now() - mark; mark = performance.now(); }

    /* 进入世界坐标 */
    ctx.setTransform(DPR * k, 0, 0, DPR * k, DPR * Cam.cam.x, DPR * Cam.cam.y);

    drawGrid();
    if (PERF) { perf.grid = performance.now() - mark; mark = performance.now(); }

    /* 先画线，再画节点 —— 主题现在是薄薄一枚胶囊，线画在上头会把它糊掉。
       节点之间仍然是「主题垫底、条目在上」，簇心不会被条目盖住。 */
    drawLinks();
    if (PERF) { perf.links = performance.now() - mark; mark = performance.now(); }

    drawNotes(true);    /* 主题标签 */
    drawNotes(false);   /* 条目 */
    if (PERF) { perf.notes = performance.now() - mark; mark = performance.now(); }

    drawHandles();
    drawLinking();
    drawMarquee();

    /* 回到屏幕坐标：带名用固定字号画，缩到点级也读得出来 */
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
    drawSceneBands();

    if (PERF) {
      perf.total = performance.now() - t0;
      perfTick();
    }
  }

  /* ---------- 性能面板 ---------- */
  function perfTick() {
    perfN++;
    perfSum += perf.total;
    if (perf.total > perfMax) perfMax = perf.total;
    /* 分段也要取平均：只显示最后一帧的话，恰好那帧快就会把「为什么慢」藏起来 */
    perfC += perf.clear; perfG += perf.grid; perfL += perf.links; perfK += perf.notes;
    if (perfN < 10) return;

    if (!perfEl) {
      perfEl = document.createElement('div');
      perfEl.style.cssText = 'position:fixed;right:8px;top:8px;z-index:9999;' +
        'font:11px/1.5 ui-monospace,Menlo,Consolas,monospace;padding:6px 8px;' +
        'border-radius:6px;background:rgba(20,20,20,.82);color:#eaeaea;' +
        'pointer-events:none;white-space:pre;letter-spacing:.2px';
      document.body.appendChild(perfEl);
    }
    const avg = perfSum / perfN;
    perfEl.textContent =
      '帧 ' + avg.toFixed(1) + 'ms  峰 ' + perfMax.toFixed(0) + 'ms\n' +
      '底 ' + (perfC / perfN).toFixed(1) + '  格 ' + (perfG / perfN).toFixed(1) +
      '  线 ' + (perfL / perfN).toFixed(1) + '  卡 ' + (perfK / perfN).toFixed(1) + '\n' +
      '可见 ' + perf.visible + '/' + perf.nodes +
      '  阴影 ' + (shadowOn ? '开' : '关') +
      (interacting ? '  降级' : '') + '  k=' + Cam.cam.k.toFixed(2);

    perfN = 0; perfSum = 0; perfMax = 0;
    perfC = 0; perfG = 0; perfL = 0; perfK = 0;
  }

  /* ---------- 帧循环 ---------- */
  function loop() {
    /* 搜索闪烁需要持续重绘到期 */
    if (hasLiveFlash()) dirty = true;
    if (dirty) {
      dirty = false;
      draw();
    }
    requestAnimationFrame(loop);
  }

  function hasLiveFlash() {
    const now = Date.now();
    let any = false;
    Object.keys(view.flash).forEach((id) => {
      if (view.flash[id] > now) any = true;
      else delete view.flash[id];
    });
    return any;
  }

  /* ---------- 内容包围盒 ---------- */
  function bounds(includeAll, ids) {
    const lv = levelOf(Cam.cam.k);
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    let any = false;
    const all = TS.Store.state.data.thoughts;
    const list = ids ? all.filter((t) => ids.indexOf(t.id) >= 0) : all;
    list.forEach((t) => {
      if (t.revoked && !includeAll) return;
      const r = nodeRect(t, lv);
      minX = Math.min(minX, r.x);
      minY = Math.min(minY, r.y);
      maxX = Math.max(maxX, r.x + r.w);
      maxY = Math.max(maxY, r.y + r.h);
      any = true;
    });
    if (!any) return null;
    return { minX: minX, minY: minY, maxX: maxX, maxY: maxY };
  }

  /* 把所有节点挪到以原点为中心（首次整理用） */
  function recenterPositions() {
    const b = bounds(true);
    if (!b) return;
    const cx = (b.minX + b.maxX) / 2;
    const cy = (b.minY + b.maxY) / 2;
    TS.Store.state.data.thoughts.forEach((t) => {
      t.layout.x -= cx;
      t.layout.y -= cy;
    });
    requestDraw();
  }

  /* ---------- 对外接口 ---------- */
  function init(canvas) {
    cv = canvas;
    ctx = cv.getContext('2d');
    resize();
    window.addEventListener('resize', resize);
    if (window.matchMedia) {
      const mq = window.matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', function () { readTheme(); Text.resetCache(); requestDraw(); });
    }
    requestAnimationFrame(loop);
  }

  function setHover(id) {
    if (view.hoverId === id) return;
    view.hoverId = id;
    requestDraw();
  }

  function setSelected(id) {
    if (view.selected === id && !view.multi.length) return;
    view.selected = id;
    view.multi = [];
    requestDraw();
  }

  function setMulti(ids) {
    view.multi = ids || [];
    requestDraw();
  }

  /* 多选收口：ids 是高亮集合，primary 是「主选中」（浮条、详情面板认它） */
  function setSelection(ids, primary) {
    view.multi = ids || [];
    view.selected = primary || null;
    requestDraw();
  }

  function setMarquee(m) {
    view.marquee = m;
    requestDraw();
  }

  /* 筛选：传 id 数组 = 只亮这些，传 null = 取消筛选。
     存成 Set，命中判断是 O(1)，否则每帧 300 个节点各扫一遍数组会掉帧。 */
  function setFilter(ids) {
    view.filterIds = ids ? new Set(ids) : null;
    requestDraw();
  }

  /* 屏幕矩形 -> 命中节点 id。框选走这个，不逐个跑 hitTest */
  function idsInRect(x0, y0, x1, y1) {
    const lv = levelOf(Cam.cam.k);
    const ax = Math.min(x0, x1), bx = Math.max(x0, x1);
    const ay = Math.min(y0, y1), by = Math.max(y0, y1);
    const out = [];
    const a = Cam.screenToWorld(ax, ay);
    const b = Cam.screenToWorld(bx, by);
    TS.Store.state.data.thoughts.forEach((t) => {
      if (t.revoked) return;
      const r = nodeRect(t, lv);
      const cx = r.x + r.w / 2;
      const cy = r.y + r.h / 2;
      if (cx >= a.x && cx <= b.x && cy >= a.y && cy <= b.y) out.push(t.id);
    });
    return out;
  }

  function setLinking(lk) {
    view.linking = lk;
    requestDraw();
  }

  function flash(ids, ms) {
    const until = Date.now() + (ms || 2200);
    (ids || []).forEach((id) => { view.flash[id] = until; });
    requestDraw();
  }

  TS.Render = {
    init: init, resize: resize, requestDraw: requestDraw, draw: draw,
    levelOf: levelOf, nodeRect: nodeRect, rectCenter: rectCenter, edgePoint: edgePoint,
    hitRect: hitRect, hitTest: hitTest, handlesOf: handlesOf, hitHandle: hitHandle,
    setHover: setHover, setSelected: setSelected, setMulti: setMulti,
    setSelection: setSelection, setMarquee: setMarquee, idsInRect: idsInRect,
    setLinking: setLinking, setFilter: setFilter,
    setInteracting: setInteracting,
    flash: flash, bounds: bounds, recenterPositions: recenterPositions,
    view: view, theme: theme, readTheme: readTheme
  };
})();
