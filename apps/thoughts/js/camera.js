/* ============================================================
   思想集 · 相机
   ------------------------------------------------------------
   坐标关系只有一条：  screen = world * k + offset
   所有绘制都在世界坐标里做（ctx.setTransform 一次到位），
   所以字号、线宽会自然随缩放变化，不需要每处手动乘 k。
   只有「视觉上必须恒定的东西」（1px 细线、手柄尺寸）才除以 k 抵回来。
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  const MIN_K = 0.08;
  const MAX_K = 2.5;

  const cam = {
    x: 0, y: 0, k: 1,
    w: 0, h: 0,          /* 视口 CSS 像素尺寸 */
    panned: false        /* 用户是否手动平移过（决定首次是否自动居中） */
  };

  function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

  function setViewport(w, h) { cam.w = w; cam.h = h; }

  function worldToScreen(wx, wy) {
    return { x: wx * cam.k + cam.x, y: wy * cam.k + cam.y };
  }

  function screenToWorld(sx, sy) {
    return { x: (sx - cam.x) / cam.k, y: (sy - cam.y) / cam.k };
  }

  /* 视口中心对应的世界坐标 */
  function center() {
    return screenToWorld(cam.w / 2, cam.h / 2);
  }

  function panBy(dx, dy) {
    cam.x += dx;
    cam.y += dy;
    cam.panned = true;
  }

  /* 以屏幕上某点为锚缩放：那个点下面的世界坐标保持不动 */
  function zoomAt(sx, sy, nextK) {
    const k = clamp(nextK, MIN_K, MAX_K);
    if (k === cam.k) return false;
    const before = screenToWorld(sx, sy);
    cam.k = k;
    cam.x = sx - before.x * k;
    cam.y = sy - before.y * k;
    return true;
  }

  function zoomBy(sx, sy, factor) {
    return zoomAt(sx, sy, cam.k * factor);
  }

  /* 以视口中心缩放（按钮 / 快捷键用） */
  function zoomCenter(factor) {
    return zoomBy(cam.w / 2, cam.h / 2, factor);
  }

  /* 立即把某世界坐标放到视口中心 */
  function centerOn(wx, wy, k) {
    if (k !== undefined) cam.k = clamp(k, MIN_K, MAX_K);
    cam.x = cam.w / 2 - wx * cam.k;
    cam.y = cam.h / 2 - wy * cam.k;
    cam.panned = true;
  }

  /* 让一组世界矩形刚好装进视口 */
  function fit(bounds, padding, minK) {
    const want = padding === undefined ? 80 : padding;
    /* 窄屏上固定 90px 的内边距会吃掉一半宽度，按短边比例收一下 */
    const pad = Math.min(want, Math.min(cam.w, cam.h) * 0.14);
    /* 下限原本是 0.34（窄屏上保住「至少能读出标题」）。
       那是 5 张卡片的时代——现在 300+ 条时按「适应视图」本来就该缩到结构级，
       硬卡 0.34 只会让右半边内容全跑到视口外。改成只防除零的绝对下限。 */
    const floor = minK === undefined ? 0.06 : minK;
    if (!bounds || !isFinite(bounds.minX) || bounds.maxX < bounds.minX) {
      cam.x = cam.w / 2;
      cam.y = cam.h / 2;
      cam.k = 1;
      return;
    }
    const bw = Math.max(bounds.maxX - bounds.minX, 40);
    const bh = Math.max(bounds.maxY - bounds.minY, 40);
    const availW = Math.max(cam.w - pad * 2, 40);
    const availH = Math.max(cam.h - pad * 2, 40);
    let k = Math.min(availW / bw, availH / bh);
    k = clamp(k, floor, 1);
    cam.k = k;
    const cx = (bounds.minX + bounds.maxX) / 2;
    const cy = (bounds.minY + bounds.maxY) / 2;
    cam.x = cam.w / 2 - cx * k;
    cam.y = cam.h / 2 - cy * k;
    cam.panned = true;
  }

  /* 平滑飞到某点（搜索定位用） */
  let flyToken = 0;
  function flyTo(wx, wy, targetK, onDone) {
    const token = ++flyToken;
    const x0 = cam.x, y0 = cam.y, k0 = cam.k;
    const k1 = clamp(targetK === undefined ? cam.k : targetK, MIN_K, MAX_K);
    const x1 = cam.w / 2 - wx * k1;
    const y1 = cam.h / 2 - wy * k1;
    const dur = 320;
    const t0 = performance.now();

    function frame(now) {
      if (token !== flyToken) return;
      const p = Math.min((now - t0) / dur, 1);
      /* easeOutCubic */
      const e = 1 - Math.pow(1 - p, 3);
      cam.x = x0 + (x1 - x0) * e;
      cam.y = y0 + (y1 - y0) * e;
      cam.k = k0 + (k1 - k0) * e;
      if (p < 1) {
        requestAnimationFrame(frame);
      } else {
        cam.panned = true;
        if (typeof onDone === 'function') onDone();
      }
    }
    requestAnimationFrame(frame);
  }

  /* 当前视口对应的世界矩形 */
  function viewRect() {
    const a = screenToWorld(0, 0);
    const b = screenToWorld(cam.w, cam.h);
    return { minX: a.x, minY: a.y, maxX: b.x, maxY: b.y };
  }

  TS.Camera = {
    cam: cam, MIN_K: MIN_K, MAX_K: MAX_K,
    setViewport: setViewport, clamp: clamp,
    worldToScreen: worldToScreen, screenToWorld: screenToWorld, center: center,
    panBy: panBy, zoomAt: zoomAt, zoomBy: zoomBy, zoomCenter: zoomCenter,
    centerOn: centerOn, fit: fit, flyTo: flyTo, viewRect: viewRect
  };
})();
