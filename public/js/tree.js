/* Horizyx — bauble tree in the editor: edit the spots, pick the baubles and the picture, see tokens, connect chat. */
(() => {
  'use strict';
  const SC = window.SC;
  const { S, esc, toast, mutate, modal, apiBase } = SC;
  const $ = (sel, root = document) => root.querySelector(sel);
  const BUILTIN = ['red', 'gold', 'blue', 'green', 'purple', 'pink', 'silver', 'teal'].map((c) => ({ id: c, src: '/img/tree/bauble-' + c + '.svg' }));
  const base = window.SC_BASE || '';
  const pic = (src) => (src.startsWith('/') ? base + src : src); // built-in and uploaded pictures live under the app's path
  const newId = () => Math.random().toString(36).slice(2, 10);
  const tree = () => { const it = SC.byId(S.spotEdit); return it && it.type === 'widget' && it.widget === 'tree' ? it : null; };
  const selTree = () => { const s = SC.selItems(); return s.length === 1 && s[0].widget === 'tree' ? s[0] : null; };
  const api = (path, body) => fetch(apiBase() + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
    .then(async (r) => { const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.error || 'Something went wrong'); return j; });

  // ------------------------------------------------------------ spot editor
  // A layer over the selected tree: click to add a spot, drag one to move it, right-click one to remove it.
  const viewport = $('#viewport');
  const layer = document.createElement('div');
  layer.id = 'spot-layer';
  layer.hidden = true;
  viewport.appendChild(layer);
  const bar = document.createElement('div');
  bar.id = 'spot-bar';
  bar.hidden = true;
  bar.innerHTML = '<span>Click the tree to add a spot · drag a spot to move it · right-click one to remove it or its bauble</span><button class="btn small" data-x="reset" title="Put back the spots of the built-in tree">Default spots</button><button class="btn small" data-x="none">Remove all</button><button class="btn small primary" data-x="done">Done</button>';
  viewport.appendChild(bar);

  function setSpotEdit(id) {
    S.spotEdit = id || null;
    layer.hidden = bar.hidden = !S.spotEdit;
    drawLayer();
    SC.refreshProps();
  }
  // Screen position and size of the tree (as drawn, so it follows a bounce too).
  function box(it) {
    const v = SC.V(it), z = S.zoom;
    return { left: v.x * z + S.panX, top: v.y * z + S.panY, w: v.w * z, h: v.h * z, rot: v.rotation || 0 };
  }
  // A pointer position as 0..1 inside the (possibly rotated) tree.
  function local(it, e) {
    const b = box(it), r = viewport.getBoundingClientRect();
    const cx = b.left + b.w / 2, cy = b.top + b.h / 2, a = -b.rot * Math.PI / 180;
    const dx = e.clientX - r.left - cx, dy = e.clientY - r.top - cy;
    const x = dx * Math.cos(a) - dy * Math.sin(a), y = dx * Math.sin(a) + dy * Math.cos(a);
    return { x: Math.min(1, Math.max(0, (x + b.w / 2) / b.w)), y: Math.min(1, Math.max(0, (y + b.h / 2) / b.h)) };
  }
  function drawLayer() {
    const it = tree();
    if (!it) { if (S.spotEdit) { S.spotEdit = null; layer.hidden = bar.hidden = true; } return; }
    const b = box(it), d = Math.max(14, it.baubleSize * b.w);
    layer.style.cssText = `left:${b.left}px;top:${b.top}px;width:${b.w}px;height:${b.h}px;transform:rotate(${b.rot}deg)`;
    const on = (SC.renderer.trees || {})[it.id] || {};
    const html = it.spots.map((sp, n) => `<i data-spot="${esc(sp.id)}"${on[sp.id] ? ' class="has" title="A bauble hangs here: right-click to take it off"' : ''} style="left:${sp.x * 100}%;top:${sp.y * 100}%;width:${d}px;height:${d}px"><b>${n + 1}</b></i>`).join('');
    if (layer.innerHTML !== html) layer.innerHTML = html;
  }
  SC.onRenderUI = drawLayer;

  let drag = null;
  layer.addEventListener('pointerdown', (e) => {
    const it = tree();
    if (!it) return;
    const dot = e.target.closest('[data-spot]');
    if (e.button === 2 && dot) { // remove the spot, or the bauble on it
      e.stopPropagation();
      const id = dot.dataset.spot, has = ((SC.renderer.trees || {})[it.id] || {})[id];
      if (!has) { mutate(() => { it.spots = it.spots.filter((s) => s.id !== id); }); return; }
      modal({ title: 'A bauble hangs here', body: '<p>Take the bauble off (the spot is free again), or remove the spot with its bauble? The token that was spent is not given back.</p>',
        buttons: [{ label: 'Cancel' }, { label: 'Remove the spot', value: () => 'spot' }, { label: 'Take the bauble off', primary: true, value: () => 'bauble' }] })
        .then(async (v) => {
          if (!v) return;
          try { await api('/tree/remove', { item: it.id, spot: id }); } catch (err) { toast(err.message, 'error'); return; }
          if (v === 'spot') mutate(() => { it.spots = it.spots.filter((s) => s.id !== id); });
        });
      return;
    }
    if (e.button !== 0 || S.space) return; // right/middle drag and Space+drag still pan
    e.stopPropagation();
    e.preventDefault();
    if (dot) {
      drag = { id: dot.dataset.spot, el: dot, moved: false };
      layer.setPointerCapture(e.pointerId);
      return;
    }
    const p = local(it, e);
    mutate(() => { it.spots.push({ id: 's' + newId(), x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 }); });
  });
  layer.addEventListener('pointermove', (e) => {
    const it = tree();
    if (!drag || !it) return;
    const p = local(it, e);
    drag.moved = true;
    drag.p = p;
    drag.el.style.left = p.x * 100 + '%';
    drag.el.style.top = p.y * 100 + '%';
  });
  const endDrag = () => {
    const it = tree(), d = drag;
    drag = null;
    if (!it || !d || !d.moved) return;
    mutate(() => { const sp = it.spots.find((s) => s.id === d.id); if (sp) { sp.x = Math.round(d.p.x * 10000) / 10000; sp.y = Math.round(d.p.y * 10000) / 10000; } });
  };
  layer.addEventListener('pointerup', endDrag);
  layer.addEventListener('pointercancel', endDrag);
  layer.addEventListener('contextmenu', (e) => e.preventDefault());
  bar.addEventListener('pointerdown', (e) => e.stopPropagation());
  bar.addEventListener('click', async (e) => {
    const x = e.target.closest('[data-x]');
    const it = tree();
    if (!x) return;
    if (x.dataset.x === 'done' || !it) { setSpotEdit(null); return; }
    if (x.dataset.x === 'none') mutate(() => { it.spots = []; });
    if (x.dataset.x === 'reset') mutate(() => { it.spots = JSON.parse(JSON.stringify(DEFAULT_SPOTS)); });
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.spotEdit) setSpotEdit(null); });
  // Selecting something else ends it.
  const prevSelect = SC.onSelect;
  SC.onSelect = () => { if (prevSelect) prevSelect(); if (S.spotEdit && !SC.selItems().some((i) => i.id === S.spotEdit)) setSpotEdit(null); };
  let DEFAULT_SPOTS = [];

  // ------------------------------------------------------------ baubles and picture
  function baubleModal(it) {
    const row = (b) => `<div class="tb-b" data-id="${esc(b.id)}"><img src="${esc(pic(b.src))}" alt=""><button class="ibtn" data-rm="${esc(b.id)}" title="Remove">×</button></div>`;
    const draw = (root) => {
      $('#tb-list', root).innerHTML = it.baubles.map(row).join('') || '<p class="tip">None yet: add some below.</p>';
      $('#tb-builtin', root).innerHTML = BUILTIN.map((b) => `<button class="tb-add${it.baubles.some((x) => x.src === b.src) ? ' on' : ''}" data-src="${esc(b.src)}" title="Add"><img src="${esc(pic(b.src))}" alt=""></button>`).join('');
    };
    const body = `<p class="tip">Viewers pick one of these when they hang a bauble. Transparent PNGs, GIFs or emotes work best.</p>
      <div id="tb-list" class="tb-list"></div>
      <div class="subhead">Built in</div><div id="tb-builtin" class="tb-builtin"></div>
      <div class="btnrow"><button class="btn" data-up="1">Upload a picture…</button><button class="btn" data-emote="1">Add an emote…</button></div>
      <input type="file" id="tb-file" accept="image/*" multiple hidden>`;
    const p = modal({ title: 'Baubles', body, buttons: [{ label: 'Done', primary: true, value: () => 1 }] });
    const root = $('#modal-root .modal-back:last-child');
    draw(root);
    const add = (src) => { if (it.baubles.some((b) => b.src === src)) return; mutate(() => { it.baubles.push({ id: 'b' + newId(), src }); }); draw(root); };
    root.addEventListener('click', async (e) => {
      const rm = e.target.closest('[data-rm]'), bi = e.target.closest('[data-src]');
      if (rm) { mutate(() => { it.baubles = it.baubles.filter((b) => b.id !== rm.dataset.rm); }); draw(root); }
      else if (bi) add(bi.dataset.src);
      else if (e.target.closest('[data-up]')) $('#tb-file', root).click();
      else if (e.target.closest('[data-emote]')) {
        const name = await SC.promptModal({ title: 'Add an emote', label: 'Emote name', placeholder: 'for example catJAM', note: 'Any emote of your channel or a global one (Twitch, 7TV, BetterTTV, FrankerFaceZ).' });
        if (!name || !name.trim()) return;
        const list = await fetch(apiBase() + '/emotes').then((r) => r.json()).catch(() => ({ emotes: [] }));
        const em = (list.emotes || []).find((x) => x.code === name.trim()) || (list.emotes || []).find((x) => x.code.toLowerCase() === name.trim().toLowerCase());
        if (!em) { toast(`No emote called “${name.trim()}” found`, 'warn'); return; }
        add(em.url);
      }
    });
    $('#tb-file', root).addEventListener('change', async (e) => {
      const files = [...e.target.files];
      e.target.value = '';
      for (const f of files) {
        try { const r = await SC.upload(f); if (r && r.src) add(r.src); } catch (err) { toast(err.message || 'Upload failed', 'error'); }
      }
    });
    return p;
  }
  function pictureModal(it) {
    const body = `<p class="tip">The built-in tree, or your own picture (a PNG with a see-through background works best). The spots stay where they are, so check them after changing it.</p>
      <div class="btnrow"><button class="btn" data-up="1">Upload a picture…</button><button class="btn" data-def="1">Built-in tree</button></div>
      <input type="file" id="tp-file" accept="image/*" hidden>`;
    const p = modal({ title: 'Tree picture', body, buttons: [{ label: 'Close', value: () => 1 }] });
    const root = $('#modal-root .modal-back:last-child');
    root.addEventListener('click', (e) => {
      if (e.target.closest('[data-up]')) $('#tp-file', root).click();
      if (e.target.closest('[data-def]')) { mutate(() => { it.treeSrc = ''; }); toast('Back to the built-in tree', 'info', 1500); }
    });
    $('#tp-file', root).addEventListener('change', async (e) => {
      const f = e.target.files[0];
      e.target.value = '';
      if (!f) return;
      try { const r = await SC.upload(f); if (r && r.src) { mutate(() => { it.treeSrc = r.src; }); toast('Tree picture changed', 'info', 1500); } } catch (err) { toast(err.message || 'Upload failed', 'error'); }
    });
    return p;
  }

  // ------------------------------------------------------------ link, tokens, chat (in the properties panel)
  let info = null, infoAt = 0;
  async function loadInfo(force) {
    if (!force && info && Date.now() - infoAt < 15000) return info;
    info = await api('/tree').catch(() => null);
    infoAt = Date.now();
    return info;
  }
  async function fillInfo() {
    const el = $('#tree-info');
    if (!el) return;
    const j = await loadInfo();
    if (!j || !$('#tree-info')) return;
    const owner = j.role === 'owner';
    const v = j.viewers.slice(0, 12);
    const chat = !j.chat.possible ? '<p class="tip">Chat messages need Twitch login (as on Render).</p>'
      : j.chat.connected ? `<p class="pp-sum">Chat messages: <b>on</b></p>${owner ? '<div class="btnrow"><button class="btn small" data-t="chat-test">Send a test message</button><button class="btn small" data-t="chat-off">Turn off</button></div>' : ''}`
        : `<p class="pp-sum">Chat messages: <b>off</b>${j.chat.revoked ? ' (Twitch took the permission back)' : ''}</p>${owner ? '<div class="btnrow"><button class="btn small primary" data-t="chat-on">Allow posting in my chat</button></div><p class="tip">Messages go out as your account, only into your own channel.</p>' : ''}`;
    el.innerHTML = `<div class="subhead">Viewers</div>
      <div class="tree-link"><input type="text" readonly value="${esc(j.link)}"><button class="btn small" data-t="copy">Copy</button></div>
      <p class="pp-sum">${j.placed} bauble${j.placed === 1 ? '' : 's'} hung</p>
      ${v.length ? `<div class="tree-viewers">${v.map((x) => `<div><span>${esc(x.name)}</span><b>${x.tokens} token${x.tokens === 1 ? '' : 's'}</b>${x.bits ? `<small>+${x.bits} bits</small>` : ''}</div>`).join('')}</div>` : '<p class="tip">Nobody has a token yet.</p>'}
      <div class="btnrow"><button class="btn small" data-t="give">Give tokens…</button><button class="btn small" data-t="clear">Take all baubles off…</button>${owner ? '<button class="btn small" data-t="newlink" title="The old link stops working">New link</button>' : ''}</div>
      ${chat}`;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#tree-info [data-t]');
    if (!b) return;
    const it = selTree(), t = b.dataset.t;
    try {
      if (t === 'copy') { await navigator.clipboard.writeText(info.link); toast('Link copied', 'info', 1200); return; }
      if (t === 'give') {
        const who = await SC.promptModal({ title: 'Give bauble tokens', label: 'Twitch name', placeholder: 'viewer_name', note: 'Gives one token. Type “name 3” for three, or “name -1” to take one away.' });
        if (!who || !who.trim()) return;
        const [login, n] = who.trim().split(/\s+/);
        const r = await api('/tree/give', { login, tokens: n ? Number(n) : 1 });
        toast(`${login} has ${r.tokens} token${r.tokens === 1 ? '' : 's'} now`, 'info', 2000);
      }
      if (t === 'clear' && it) {
        const ok = await modal({ title: 'Take all baubles off?', body: '<p>Every bauble on this tree comes off, also on stream. Tokens that were spent are not given back.</p>', buttons: [{ label: 'Cancel' }, { label: 'Take them off', primary: true, value: () => 1 }] });
        if (ok) await api('/tree/clear', { item: it.id });
      }
      if (t === 'newlink') {
        const ok = await modal({ title: 'Make a new link?', body: '<p>The old viewer link stops working. Viewers keep their tokens.</p>', buttons: [{ label: 'Cancel' }, { label: 'New link', primary: true, value: () => 1 }] });
        if (ok) await api('/tree/link', {});
      }
      if (t === 'chat-on') { location.href = base + '/auth/twitch/chat'; return; }
      if (t === 'chat-off') await api('/tree/chat-off', {});
      if (t === 'chat-test') { await api('/tree/chat-test', {}); toast('Sent: check your chat', 'info', 2000); }
      await loadInfo(true);
      fillInfo();
    } catch (err) { toast(err.message, 'error'); }
  });

  // Commands from the properties panel (editor.js passes on anything starting with "tree").
  SC.treeCmd = async (cmd) => {
    const it = selTree();
    if (!it) return;
    if (cmd === 'treeSpots') setSpotEdit(S.spotEdit === it.id ? null : it.id);
    if (cmd === 'treeBaubles') baubleModal(it);
    if (cmd === 'treePicture') pictureModal(it);
    if (cmd === 'treeLink') {
      const j = await loadInfo();
      if (!j) { toast('Could not reach the server', 'error'); return; }
      try { await navigator.clipboard.writeText(j.link); toast('Viewer link copied', 'info', 1500); } catch { toast(j.link, 'info', 6000); }
    }
  };

  // Redraw the panel when it appears, and when tokens change.
  new MutationObserver(() => { const el = $('#tree-info'); if (el && !el.dataset.filled) { el.dataset.filled = '1'; fillInfo(); } }).observe($('#props'), { childList: true, subtree: true });
  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'tree-viewers') { loadInfo(true).then(fillInfo); return; }
    if (msg.type === 'widget' && msg.widget === 'tree') setTimeout(drawLayer, 0); // a bauble went on or off: mark its spot
    if (prevEvent) prevEvent(msg);
  };

  // The built-in tree's spots, for "Default spots".
  DEFAULT_SPOTS = [[0.372, 0.3], [0.628, 0.3], [0.369, 0.4], [0.631, 0.4], [0.299, 0.49], [0.5, 0.49], [0.701, 0.49], [0.325, 0.59], [0.5, 0.59], [0.676, 0.59],
    [0.227, 0.69], [0.409, 0.69], [0.591, 0.69], [0.773, 0.69], [0.272, 0.785], [0.424, 0.785], [0.576, 0.785], [0.728, 0.785],
    [0.167, 0.87], [0.333, 0.87], [0.5, 0.87], [0.667, 0.87], [0.833, 0.87]].map(([x, y], n) => ({ id: 's' + (n + 1), x, y }));
})();
