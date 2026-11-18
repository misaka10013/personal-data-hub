/* ==========================================================================
 * views-trash.js — 回收站
 * --------------------------------------------------------------------------
 * 为什么要有它（2026-11-01）：
 *   这套系统的「删除」一直是**软删**（把 status 改成 dropped，记录还在）。
 *   但后端从 /todo/full 里把 dropped 全过滤掉了，网页上又没有任何入口，
 *   于是删掉的东西在界面上等于真的没了 —— 想反悔只能让 AI 拿着 id 去 restore，
 *   而用户根本不知道那个 id 是什么。
 *   一边是「数据其实还在」，一边是「你再也看不到」，这是最难受的组合：
 *   既没有清干净的安全感，也没有能捞回来的退路。
 *
 * 为什么做成弹窗而不是一个视图：
 *   它是低频、短时的操作（「我刚删错了，捞回来」）。
 *   做成视图要动导航项、顶栏标题、tabbar、空状态一整套机制；
 *   弹窗只碰自己这一块，出错面小得多。
 *
 * ⚠️ 只列最近 100 条（后端截断）。dropped 只增不减，不设上限这个数组
 *    会随年头一直长，而它每次开页都要下发。
 * ========================================================================== */

/** 'YYYY-MM-DDTHH:mm:ss.sssZ' → 「11-01 15:32」；跨年补年份 */
function trsTime(v) {
  var s = String(v || '');
  var d = new Date(s);
  if (isNaN(d.getTime())) return '';
  var y = d.getFullYear();
  var tail = pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  return y === today0().getFullYear() ? tail : y + '-' + tail;
}

function trsRowHtml(it) {
  var meta = [];
  if (it.isTpl) meta.push('<span class="trs-tpl">重复规则</span>');
  else if (it.list) meta.push(esc(it.list));
  if (it.date) meta.push(rptDateLabel(it.date));
  if (it.deletedAt) meta.push('删除于 ' + esc(trsTime(it.deletedAt)));

  return '<div class="trs-row">' +
    '<div class="trs-hd">' +
    '<b class="trs-title">' + esc(it.title || '（无标题）') + '</b>' +
    '<button type="button" class="trs-restore" data-trsrestore="' + esc(it.id) + '">恢复</button>' +
    '</div>' +
    '<div class="trs-meta">' + (meta.length ? meta.join('<span class="trs-sep">·</span>') : '') + '</div>' +
    '</div>';
}

/** 重画弹窗里的列表部分（恢复一条之后就地更新，不整层重开） */
function trsPaint(root) {
  var box = root.querySelector('#trsList');
  if (!box) return;
  var arr = S.trash || [];
  if (!arr.length) {
    box.innerHTML = '<div class="trs-empty">回收站是空的。<br>' +
      '删掉的事项会先来这里，随时能恢复。</div>';
    return;
  }
  box.innerHTML = arr.map(trsRowHtml).join('');
}

function openTrashModal() {
  var arr = S.trash || [];
  var notYet = !S.trashReady;
  var html = '<div class="modal wide">' +
    '<div class="m-head"><h3>回收站</h3><button class="m-close">' + svgIcon('close') + '</button></div>' +
    '<div class="m-body">' +
    '<div class="trs-note">删除都是<b>软删</b>，这里能捞回来。' +
    '恢复后它回到原来的状态（完成时间、清单、目标都还在）。' +
    (arr.length >= 100 ? '<br>只列<b>最近 100 条</b>，更早的不再显示。' : '') +
    '<br>网页不提供「彻底删除」—— 所以这里的东西不会自己消失。' +
    '</div>' +
    '<div class="trs-list" id="trsList">' +
    (notYet ? '<div class="trs-empty">正在读取回收站…</div>' :
      (arr.length ? arr.map(trsRowHtml).join('') :
        '<div class="trs-empty">回收站是空的。<br>删掉的事项会先来这里，随时能恢复。</div>')) +
    '</div></div>' +
    '<div class="m-foot"><div class="spacer"></div>' +
    /* ⚠️ 不能也写 class="m-close"：openModal 只给**第一个** .m-close 绑关闭事件，
       第二个会变成点了没反应的死按钮。 */
    '<button class="btn btn-sec" id="trsClose">关闭</button></div></div>';

  openModal(html, {
    onMount: function (root) {
      /* 还没同步过就先显示「正在读取」，别直接说「空的」——
         页面刚打开的那一两秒点进来，会看到一句假的"回收站是空的"。 */
      if (notYet && typeof loadAll === 'function') {
        loadAll(function () { trsPaint(root); });
      }
      var cl = root.querySelector('#trsClose');
      if (cl) cl.addEventListener('click', closeModal);
      root.addEventListener('click', function (e) {
        var b = e.target.closest('[data-trsrestore]');
        if (!b) return;
        var id = b.getAttribute('data-trsrestore');
        var db = getDB();
        if (!db || !db.restoreItem) { toast('当前是离线模式，改不了'); return; }
        b.disabled = true;
        db.restoreItem(id).then(function () {
          /* 就地摘掉这一行：不这么做的话，点了「恢复」那条还在原地，
             会让人以为没生效、接着再点一次。 */
          S.trash = (S.trash || []).filter(function (x) { return x.id !== id; });
          trsPaint(root);
          /* ★ 恢复出来的是「列表里本来没有」的一条：
             只改 S.trash 不够，主列表也得知道它回来了 —— 整量重载最省事也最不会漏
             （低频操作，不值当为它写增量合并）。
             重载完成后再画一次：loadAll 会用服务端的 trash 覆盖 S.trash，
             不重画的话弹窗里可能还挂着已经恢复的那一行。 */
          if (typeof loadAll === 'function') {
            loadAll(function () { trsPaint(root); });
          } else {
            refreshAll();
            trsPaint(root);
          }
          toast('已恢复，回到列表里了');
        })['catch'](function (err) {
          b.disabled = false;
          toast('恢复失败：' + ((err && err.message) || '未知错误'));
        });
      });
    }
  });
}
