/* ============================================================
   思想集 · 通用 UI 组件
   Toast（提示条） / Confirm（确认框） / Menu（弹出菜单）
   都做成 Promise 或全局函数，调用方不用管 DOM
   ============================================================ */
(function () {
  const TS = (window.TS = window.TS || {});

  /* ---------- Toast ----------
     action 可选：{ label: '撤销', on: fn }。
     软删这类操作不弹确认框（打断太烦），改成「先做完，再给一条退路」。 */
  let toastWrap = null;

  function showToast(msg, ms, action) {
    if (!toastWrap) {
      toastWrap = document.createElement('div');
      toastWrap.className = 'toast-wrap';
      document.body.appendChild(toastWrap);
    }
    const t = document.createElement('div');
    t.className = 'toast';

    const txt = document.createElement('span');
    txt.textContent = msg;
    t.appendChild(txt);

    let gone = false;
    function dismiss() {
      if (gone) return;
      gone = true;
      t.classList.add('out');
      setTimeout(function () {
        if (t.parentNode) t.parentNode.removeChild(t);
      }, 260);
    }

    const hasAct = !!(action && action.label);
    if (hasAct) {
      t.classList.add('act');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'tact';
      b.textContent = action.label;
      b.addEventListener('click', function () {
        dismiss();
        try { action.on(); } catch (e) { console.error('[toast] action failed', e); }
      });
      t.appendChild(b);
    }

    toastWrap.appendChild(t);
    /* 带按钮的停久一点，否则还没看清就没了 */
    setTimeout(dismiss, ms || (hasAct ? 5200 : 1900));
  }

  /* ---------- Confirm / Prompt ---------- */
  let mask = null;
  let maskResolve = null;
  let maskMode = 'confirm';

  function ensureMask() {
    if (mask) return;
    mask = document.createElement('div');
    mask.className = 'confirm-mask';
    /* 2026-12-04 加 input：拉云端数据要输主密码。
       复用同一个遮罩而不是再写一套 —— 两套浮层的层级/z-index 迟早打架。 */
    mask.innerHTML =
      '<div class="confirm">' +
        '<h3></h3>' +
        '<p></p>' +
        '<input class="confirm-inp" type="password" autocomplete="current-password" />' +
        '<div class="acts">' +
          '<button class="btn" data-act="cancel"></button>' +
          '<button class="btn primary" data-act="ok"></button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(mask);

    mask.addEventListener('click', function (e) {
      const b = e.target.closest('button[data-act]');
      if (!b) {
        if (e.target === mask) finish(false);
        return;
      }
      finish(b.dataset.act === 'ok');
    });

    document.addEventListener('keydown', function (e) {
      if (!mask.classList.contains('on')) return;
      if (e.key === 'Escape') { e.preventDefault(); finish(false); }
      if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    });
  }

  function finish(v) {
    if (!mask) return;
    mask.classList.remove('on');
    const inp = mask.querySelector('.confirm-inp');
    const mode = maskMode;
    const val = inp ? inp.value : '';
    const r = maskResolve;
    maskResolve = null;
    if (!r) return;
    /* prompt 模式：取消给 null，确定给输入值（空串也算取消，免得提交空密码） */
    if (mode === 'prompt') return r(v === false || v === null || !val ? null : val);
    r(v);
  }

  /**
   * @returns {Promise<boolean>}
   */
  function confirm(opts) {
    ensureMask();
    maskMode = 'confirm';
    const inp = mask.querySelector('.confirm-inp');
    if (inp) inp.style.display = 'none';
    const o = typeof opts === 'string' ? { text: opts } : (opts || {});
    mask.querySelector('h3').textContent = o.title || '确认';
    mask.querySelector('p').textContent = o.text || '';
    mask.querySelector('[data-act="cancel"]').textContent = o.cancelText || '取消';
    const okBtn = mask.querySelector('[data-act="ok"]');
    okBtn.textContent = o.okText || '确定';
    okBtn.className = 'btn ' + (o.danger ? 'danger' : 'primary');

    mask.classList.add('on');
    setTimeout(function () { okBtn.focus(); }, 30);

    return new Promise(function (resolve) { maskResolve = resolve; });
  }

  /* ---------- Prompt（单行输入） ----------
     2026-12-04 加：拉云端数据前要输一次主密码。
     故意不记住密码，只记登录后拿到的 token（可随时吊销）。
     @returns {Promise<string|null>} 取消 → null */
  function prompt(opts) {
    ensureMask();
    maskMode = 'prompt';
    const o = typeof opts === 'string' ? { text: opts } : (opts || {});
    mask.querySelector('h3').textContent = o.title || '输入';
    mask.querySelector('p').textContent = o.text || '';
    const inp = mask.querySelector('.confirm-inp');
    /* 必须写 'block' 而不是 ''：CSS 里 .confirm-inp 默认 display:none，
       清空内联样式只会回落成 none —— 框还在，只是永远看不见。
       （这个坑踩过一次：mask 弹出来了、标题对了，就是没有输入框。） */
    inp.style.display = 'block';
    inp.type = o.password === false ? 'text' : 'password';
    inp.value = '';
    inp.setAttribute('placeholder', o.placeholder || '');
    mask.querySelector('[data-act="cancel"]').textContent = o.cancelText || '取消';
    const okBtn = mask.querySelector('[data-act="ok"]');
    okBtn.textContent = o.okText || '确定';
    okBtn.className = 'btn primary';

    mask.classList.add('on');
    setTimeout(function () { inp.focus(); }, 30);
    return new Promise(function (resolve) { maskResolve = resolve; });
  }
  /* ---------- Menu ----------
     一个复用的弹出菜单。items: [{label, hint, kbd, danger, on, sep}] */
  let menu = null;

  function ensureMenu() {
    if (menu) return;
    menu = document.createElement('div');
    menu.className = 'menu';
    document.body.appendChild(menu);

    menu.addEventListener('click', function (e) {
      const b = e.target.closest('button[data-i]');
      if (!b) return;
      const idx = Number(b.dataset.i);
      const item = menu._items[idx];
      hideMenu();
      if (item && item.on) item.on();
    });

    document.addEventListener('pointerdown', function (e) {
      if (menu && menu.classList.contains('on') && !menu.contains(e.target)) hideMenu();
    }, true);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && menu && menu.classList.contains('on')) hideMenu();
    });
  }

  function showMenu(items, x, y) {
    ensureMenu();
    menu._items = items;
    menu.innerHTML = '';
    items.forEach(function (it, i) {
      if (it.sep) {
        const s = document.createElement('div');
        s.className = 'mi-sep';
        menu.appendChild(s);
        return;
      }
      const b = document.createElement('button');
      b.dataset.i = String(i);
      if (it.danger) b.classList.add('danger');
      if (it.on2) b.classList.add('on');

      if (it.icon) {
        const ic = document.createElement('span');
        ic.innerHTML = it.icon;
        ic.style.display = 'flex';
        b.appendChild(ic);
      }
      const lb = document.createElement('span');
      lb.textContent = it.label;
      b.appendChild(lb);

      if (it.kbd) {
        const k = document.createElement('span');
        k.className = 'mi-kbd';
        k.textContent = it.kbd;
        b.appendChild(k);
      } else if (it.hint) {
        const h = document.createElement('span');
        h.className = 'mi-kbd';
        h.textContent = it.hint;
        b.appendChild(h);
      }
      menu.appendChild(b);
    });

    menu.classList.add('on');
    /* 先显示再量尺寸，防止超出视口 */
    const rect = menu.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    let left = x;
    let top = y;
    if (left + rect.width > vw - 10) left = vw - rect.width - 10;
    if (top + rect.height > vh - 10) top = vh - rect.height - 10;
    if (left < 6) left = 6;
    if (top < 6) top = 6;
    menu.style.left = left + 'px';
    menu.style.top = top + 'px';
  }

  function hideMenu() {
    if (menu) menu.classList.remove('on');
  }

  /* ---------- 图标（内联 SVG，避免图标字体） ---------- */
  const ICON = {
    plus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
    link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M10 13a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.5-1.5"/></svg>',
    search: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>',
    undo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14 4 9l5-5"/><path d="M4 9h10a6 6 0 0 1 0 12h-3"/></svg>',
    redo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m15 14 5-5-5-5"/><path d="M20 9H10a6 6 0 0 0 0 12h3"/></svg>',
    fit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V5h4M20 9V5h-4M4 15v4h4M20 15v4h-4"/></svg>',
    more: '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="12" cy="5" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="12" cy="19" r="1.7"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M10 20H4v-6M20 4l-7 7M4 20l7-7"/></svg>',
    palette: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><circle cx="9" cy="9.5" r="1" fill="currentColor" stroke="none"/><circle cx="15" cy="9.5" r="1" fill="currentColor" stroke="none"/><circle cx="9.5" cy="15" r="1" fill="currentColor" stroke="none"/></svg>',
    copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h8"/></svg>',
    help: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="12" cy="12" r="8.5"/><path d="M9.5 9.2a2.6 2.6 0 1 1 3.6 2.3c-.7.4-1.1.9-1.1 1.6v.4"/><circle cx="12" cy="16.8" r=".9" fill="currentColor" stroke="none"/></svg>'
  };

  TS.Toast = { show: showToast };
  TS.Confirm = confirm;
  TS.Prompt = prompt;
  TS.Menu = { show: showMenu, hide: hideMenu };
  TS.ICON = ICON;
})();
