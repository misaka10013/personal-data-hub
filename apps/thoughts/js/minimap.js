/* ============================================================
   思想集 · 迷你地图
   ------------------------------------------------------------
   自适应：按「内容包围盒 ∪ 当前视口」求范围，所以既能看到全部内容，
   也能看到你现在站在哪。内容很少时不会把视口框画成一个小点。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});
  const S = TS.Schema;
  const Cam = TS.Camera;

  let cv = null;
  let ctx = null;
  let DPR = 1;
  let dirty = true;
  let dragging = false;
  let last = { minX: 0, minY: 0, k: 1 };

  function init(host) {
    /* 传进来的可能是外层 div，也可能是 canvas 本身，两种都认 */
    cv = (host && host.tagName === 'CANVAS') ? host : host.querySelector('canvas');
    if (!cv) return;
    ctx = cv.getContext('2d');
    resize();
    window.addEventListener('resize', resize);

    cv.addEventListener('pointerdown', onDown);
    cv.addEventListener('pointermove', onMove);
    cv.addEventListener('pointerup', onUp);
    cv.addEventListener('pointercancel', onUp);

    requestAnimationFrame(loop);
  }

  function resize() {
    if (!cv) return;
    const r = cv.parentElement.getBoundingClientRect();
    DPR = Math.min(window.devicePixelRatio || 1, 2);
    cv.width = Math.max(1, Math.round(r.width * DPR));
    cv.height = Math.max(1, Math.round(r.height * DPR));
    requestDraw();
  }

  function requestDraw() { dirty = true; }

  /* ★ 2026-12-05 节流：主画布每重绘一次它也跟着全量重画一遍（200+ 节点 + 300+ 线），
     等于每帧画两遍。小地图只是导航缩略，没必要 60fps —— 平时 8fps 足够，
     手指在小地图上拖的时候不节流（那是要看实时反馈的）。 */
  const IDLE_MS = 120;
  let lastDrawAt = 0;

  function loop() {
    if (dirty) {
      const now = performance.now();
      if (dragging || now - lastDrawAt >= IDLE_MS) {
        dirty = false;
        lastDrawAt = now;
        draw();
      }
    }
    requestAnimationFrame(loop);
  }

  function computeRange() {
    const b = TS.Render.bounds(false);
    const vr = Cam.viewRect();

    let minX, minY, maxX, maxY;
    if (b) {
      minX = Math.min(b.minX, vr.minX);
      minY = Math.min(b.minY, vr.minY);
      maxX = Math.max(b.maxX, vr.maxX);
      maxY = Math.max(b.maxY, vr.maxY);
    } else {
      minX = vr.minX; minY = vr.minY; maxX = vr.maxX; maxY = vr.maxY;
    }

    /* 留 8% 余量 */
    const padX = (maxX - minX) * 0.08 + 20;
    const padY = (maxY - minY) * 0.08 + 20;
    minX -= padX; maxX += padX;
    minY -= padY; maxY += padY;

    const w = cv.width / DPR;
    const h = cv.height / DPR;
    const k = Math.min(w / (maxX - minX), h / (maxY - minY));

    return {
      minX: minX, minY: minY, k: k,
      offX: (w - (maxX - minX) * k) / 2,
      offY: (h - (maxY - minY) * k) / 2,
      w: w, h: h
    };
  }

  function toMini(wx, wy, rg) {
    return { x: (wx - rg.minX) * rg.k + rg.offX, y: (wy - rg.minY) * rg.k + rg.offY };
  }

  function toWorld(mx, my, rg) {
    return { x: (mx - rg.offX) / rg.k + rg.minX, y: (my - rg.offY) / rg.k + rg.minY };
  }

  function draw() {
    if (!ctx) return;
    ctx.setTransform(DPR, 0, 0, DPR, 0, 0);

    const w = cv.width / DPR;
    const h = cv.height / DPR;
    ctx.clearRect(0, 0, w, h);

    const cs = getComputedStyle(document.body);
    const bg = cs.getPropertyValue('--panel').trim() || '#fff';
    const line = cs.getPropertyValue('--panel-line').trim() || '#e8e6e1';

    ctx.fillStyle = bg;
    ctx.fillRect(0, 0, w, h);

    const rg = computeRange();
    last = rg;
    const lv = TS.Render.levelOf(Cam.cam.k);
    const list = TS.Store.state.data.thoughts;

    /* 关系：极淡的线，只为看结构 */
    ctx.strokeStyle = 'rgba(35,34,31,.09)';
    ctx.lineWidth = 0.8;
    TS.Store.state.data.relations.forEach((r) => {
      const a = TS.Store.get(r.from);
      const b = TS.Store.get(r.to);
      if (!a || !b || a.revoked || b.revoked) return;
      const pa = toMini(a.layout.x, a.layout.y, rg);
      const pb = toMini(b.layout.x, b.layout.y, rg);
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y);
      ctx.lineTo(pb.x, pb.y);
      ctx.stroke();
    });

    /* 节点 */
    list.forEach((t) => {
      if (t.revoked) return;
      const r = TS.Render.nodeRect(t, lv);
      const p = toMini(r.x, r.y, rg);
      const col = S.COLORS[t.layout.color] || S.COLORS.amber;
      const nw = Math.max(r.w * rg.k, 2.5);
      const nh = Math.max(r.h * rg.k, 2.5);

      ctx.fillStyle = col.bg;
      ctx.fillRect(p.x, p.y, nw, nh);

      const isSel = TS.Render.view.selected === t.id;
      if (isSel) {
        ctx.strokeStyle = cs.getPropertyValue('--accent').trim() || '#e0553f';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(p.x - 0.75, p.y - 0.75, nw + 1.5, nh + 1.5);
      }
    });

    /* 视口框 */
    const vr = Cam.viewRect();
    const p1 = toMini(vr.minX, vr.minY, rg);
    const p2 = toMini(vr.maxX, vr.maxY, rg);
    const accent = cs.getPropertyValue('--accent').trim() || '#e0553f';

    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = 0.85;
    ctx.strokeRect(p1.x, p1.y, p2.x - p1.x, p2.y - p1.y);
    ctx.globalAlpha = 0.06;
    ctx.fillStyle = accent;
    ctx.fillRect(p1.x, p1.y, p2.x - p1.x, p2.y - p1.y);
    ctx.globalAlpha = 1;

    /* 边框 */
    ctx.strokeStyle = line;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
  }

  function jumpTo(e) {
    const r = cv.getBoundingClientRect();
    const mx = e.clientX - r.left;
    const my = e.clientY - r.top;
    const p = toWorld(mx, my, last);
    Cam.centerOn(p.x, p.y);
    TS.Render.requestDraw();
    requestDraw();
  }

  function onDown(e) {
    dragging = true;
    cv.setPointerCapture(e.pointerId);
    jumpTo(e);
  }

  function onMove(e) {
    if (!dragging) return;
    jumpTo(e);
  }

  function onUp(e) {
    if (!dragging) return;
    dragging = false;
    try { cv.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
  }

  TS.Minimap = {
    init: init, requestDraw: requestDraw, resize: resize
  };
})();
