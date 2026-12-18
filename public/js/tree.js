/* Horizyx — bauble tree in the editor: edit the spots, pick the baubles and the picture, see tokens, connect chat. */
(() => {
  'use strict';
  const SC = window.SC;
  const { S, esc, toast, mutate, modal, apiBase } = SC;
  const $ = (sel, root = document) => root.querySelector(sel);
  const base = window.SC_BASE || '';
  const pic = (src) => (src.startsWith('/') ? base + src : src); // uploaded pictures live under the app's path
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
  const HINT = { add: 'Click the tree to add a spot · drag a spot to move it · right-click one to remove it or its bauble',
    mod: 'Click a spot to reserve it for moderators, or to free it again' };
  let modMode = false;
  bar.innerHTML = '<span id="spot-hint"></span><button class="btn small" data-x="mod" title="Reserved spots: each moderator may hang one bauble there, without a token">Reserve for mods</button><button class="btn small" data-x="none">Remove all</button><button class="btn small primary" data-x="done">Done</button>';
  viewport.appendChild(bar);

  function setModMode(on) {
    modMode = on;
    $('#spot-hint', bar).textContent = on ? HINT.mod : HINT.add;
    $('[data-x=mod]', bar).classList.toggle('on', on);
    $('[data-x=mod]', bar).setAttribute('aria-pressed', String(on));
    layer.classList.toggle('mods', on);
  }
  function setSpotEdit(id) {
    S.spotEdit = id || null;
    setModMode(false);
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
    const html = it.spots.map((sp, n) => `<i data-spot="${esc(sp.id)}"${on[sp.id] || sp.mod ? ` class="${on[sp.id] ? 'has' : ''}${sp.mod ? ' mod' : ''}" title="${sp.mod ? 'Reserved for moderators. ' : ''}${on[sp.id] ? 'A bauble hangs here: right-click to take it off' : ''}"` : ''} style="left:${sp.x * 100}%;top:${sp.y * 100}%;width:${d}px;height:${d}px"><b>${n + 1}</b></i>`).join('');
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
      drag = { id: dot.dataset.spot, el: dot, moved: false, x: e.clientX, y: e.clientY };
      layer.setPointerCapture(e.pointerId);
      return;
    }
    if (modMode) return;
    const p = local(it, e);
    mutate(() => { it.spots.push({ id: 's' + newId(), x: Math.round(p.x * 10000) / 10000, y: Math.round(p.y * 10000) / 10000 }); });
  });
  layer.addEventListener('pointermove', (e) => {
    const it = tree();
    if (!drag || !it) return;
    if (modMode || (!drag.moved && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 3)) return;
    const p = local(it, e);
    drag.moved = true;
    drag.p = p;
    drag.el.style.left = p.x * 100 + '%';
    drag.el.style.top = p.y * 100 + '%';
  });
  const endDrag = (e) => {
    const it = tree(), d = drag;
    drag = null;
    if (it && d && modMode && e.type === 'pointerup') {
      mutate(() => { const sp = it.spots.find((s) => s.id === d.id); if (sp) { if (sp.mod) delete sp.mod; else sp.mod = true; } });
      return;
    }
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
    if (x.dataset.x === 'mod') setModMode(!modMode);
    if (x.dataset.x === 'none') mutate(() => { it.spots = []; });
  });
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && S.spotEdit) setSpotEdit(null); });
  // Selecting something else ends it.
  const prevSelect = SC.onSelect;
  SC.onSelect = () => { if (prevSelect) prevSelect(); if (S.spotEdit && !SC.selItems().some((i) => i.id === S.spotEdit)) setSpotEdit(null); };

  // ------------------------------------------------------------ baubles and picture
  // A group on the canvas as a bauble: a copy of its pictures, shapes, text and drawings, placed as they are in the group.
  // Videos, browser sources and widgets are left out. Later changes to the group don't change the bauble.
  const KINDS = { image: 1, shape: 1, text: 1, draw: 1 };
  function groupArt(g) {
    const all = S.scene.items.filter((i) => i.groupId === g.id);
    const items = all.filter((i) => KINDS[i.type] && (i.type !== 'image' || !/^http:/i.test(i.src || '')));
    if (!items.length) return { art: null, skipped: all.length };
    const corners = (it) => {
      const cx = it.x + it.w / 2, cy = it.y + it.h / 2, a = (it.rotation || 0) * Math.PI / 180, c = Math.cos(a), s = Math.sin(a);
      return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([dx, dy]) => [cx + (dx * it.w / 2) * c - (dy * it.h / 2) * s, cy + (dx * it.w / 2) * s + (dy * it.h / 2) * c]);
    };
    const pts = items.flatMap(corners);
    const l = Math.min(...pts.map((p) => p[0])), t = Math.min(...pts.map((p) => p[1]));
    const r = Math.max(...pts.map((p) => p[0])), b = Math.max(...pts.map((p) => p[1]));
    const layers = items.map((it) => {
      const o = { t: it.type, x: it.x - l, y: it.y - t, w: it.w, h: it.h, rot: it.rotation || 0, o: it.opacity == null ? 1 : it.opacity, fx: !!it.flipX, fy: !!it.flipY };
      if (it.type === 'image') Object.assign(o, { src: it.src, fit: it.fit || 'fill', r: it.radius || 0 });
      else if (it.type === 'shape') Object.assign(o, { shape: it.shape, fill: it.fill, fa: it.fillAlpha, bc: it.borderColor, bw: it.borderWidth, r: it.radius });
      else if (it.type === 'text') Object.assign(o, { text: it.text, font: it.fontFamily, fs: it.fontSize, color: it.color, fw: it.fontWeight, it: it.italic, al: it.align, va: it.valign,
        lh: it.lineHeight, ls: it.letterSpacing, sc: it.strokeColor, sw: it.strokeWidth, sh: it.shadow, shc: it.shadowColor, sb: it.shadowBlur, bg: it.bgColor, ba: it.bgAlpha, pad: it.padding, r: it.radius });
      else Object.assign(o, { nw: it.natW, nh: it.natH, strokes: it.strokes });
      return o;
    });
    return { art: { w: Math.max(1, r - l), h: Math.max(1, b - t), layers }, skipped: all.length - items.length };
  }
  const thumb = (b) => SceneRenderer.baubleHtml(b.art || b.src, base);
  function baubleModal(start) {
    const T = () => SC.byId(start.id) || start; // the tree as it is now (edits from others replace the object)
    const row = (b) => `<div class="tb-b" data-id="${esc(b.id)}" title="${esc(b.name || '')}">${thumb(b)}<button class="ibtn" data-rm="${esc(b.id)}" title="Remove">×</button></div>`;
    const draw = (root) => {
      $('#tb-list', root).innerHTML = T().baubles.map(row).join('') || '<p class="tip">None yet: upload your own below.</p>';
    };
    const body = `<p class="tip">Viewers pick one of these when they hang a bauble. Upload your own (PNGs with a see-through background or GIFs work best; you can pick several at once), or use an emote.</p>
      <div id="tb-list" class="tb-list"></div>
      <div class="btnrow"><button class="btn primary" data-up="1">Upload baubles…</button><button class="btn" data-groups="1">From a group…</button><button class="btn" data-emote="1">Add an emote…</button></div>
      <div id="tb-groups" class="tb-groups" hidden></div>
      <input type="file" id="tb-file" accept="image/*" multiple hidden>`;
    const p = modal({ title: 'Baubles', body, buttons: [{ label: 'Done', primary: true, value: () => 1 }] });
    const root = $('#modal-root .modal-back:last-child');
    draw(root);
    const add = (src) => { if (T().baubles.some((b) => b.src === src)) return; mutate(() => { T().baubles.push({ id: 'b' + newId(), src }); }); draw(root); };
    root.addEventListener('click', async (e) => {
      const rm = e.target.closest('[data-rm]'), pickG = e.target.closest('[data-group]');
      if (e.target.closest('[data-groups]')) {
        // Every group on the canvas, with a preview of how it looks as a bauble.
        const box = $('#tb-groups', root), groups = S.scene.groups || [];
        box.hidden = false;
        box.innerHTML = groups.length ? `<p class="tip">Click a group to add it. It is copied as it looks now: pictures, GIFs, shapes, text and drawings.</p><div class="tb-glist">${groups.map((g) => {
          const { art } = groupArt(g);
          return `<button class="tb-g" data-group="${esc(g.id)}" ${art ? '' : 'disabled title="Nothing in this group can be a bauble"'}><span class="tb-gp">${art ? SceneRenderer.baubleHtml(art, base) : ''}</span><span>${esc(g.name || 'Group')}</span></button>`;
        }).join('')}</div>` : '<p class="tip">You have no groups yet. Build your bauble on the canvas, select its parts and press Ctrl+G, then come back here.</p>';
        return;
      }
      if (pickG) {
        const g = (S.scene.groups || []).find((x) => x.id === pickG.dataset.group);
        const { art, skipped } = g ? groupArt(g) : {};
        if (!art) return;
        mutate(() => { T().baubles.push({ id: 'b' + newId(), art, name: g.name || 'Group' }); });
        draw(root);
        toast(skipped ? `Added. ${skipped} part${skipped === 1 ? '' : 's'} (videos, browser sources, widgets) left out.` : `“${g.name || 'Group'}” is a bauble now`, 'info', 2500);
        return;
      }
      if (rm) { mutate(() => { T().baubles = T().baubles.filter((b) => b.id !== rm.dataset.rm); }); draw(root); }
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
  // Your own tree: upload it, and the widget takes the picture's shape (same width, matching height).
  const treeFile = document.createElement('input');
  treeFile.type = 'file';
  treeFile.accept = 'image/*';
  treeFile.hidden = true;
  document.body.appendChild(treeFile);
  let pictureFor = null;
  function pictureUpload(it) { pictureFor = it.id; treeFile.click(); }
  treeFile.addEventListener('change', async () => {
    const f = treeFile.files[0];
    treeFile.value = '';
    const it = SC.byId(pictureFor);
    if (!f || !it) return;
    try {
      const r = await SC.upload(f);
      if (!r || !r.src) return;
      const size = await new Promise((res) => { const im = new Image(); im.onload = () => res([im.naturalWidth, im.naturalHeight]); im.onerror = () => res(null); im.src = pic(r.src); });
      mutate(() => {
        it.treeSrc = r.src;
        if (size && size[0] && size[1]) { const cy = it.y + it.h / 2; it.h = Math.max(1, Math.round(it.w * size[1] / size[0])); it.y = Math.round(cy - it.h / 2); }
      });
      toast(it.spots.length ? 'Tree picture changed. Check that the spots still sit right.' : 'Now add the spots: press Edit spots and click on the tree.', 'info', 4000);
    } catch (err) { toast(err.message || 'Upload failed', 'error'); }
  });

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
    const v = j.viewers.filter((x) => x.tokens).slice(0, 5);
    const holders = j.viewers.filter((x) => x.tokens), total = holders.reduce((n, x) => n + x.tokens, 0);
    const chat = !j.chat.possible ? '<p class="tip">Chat messages need Twitch login (as on Render).</p>'
      : j.chat.connected ? `<p class="pp-sum">Chat messages: <b>on</b></p>${owner ? '<div class="btnrow"><button class="btn small" data-t="chat-test">Send a test message</button><button class="btn small" data-t="chat-off">Turn off</button></div>' : ''}`
        : `<p class="pp-sum">Chat messages: <b>off</b>${j.chat.revoked ? ' (Twitch took the permission back)' : ''}</p>${owner ? '<div class="btnrow"><button class="btn small primary" data-t="chat-on">Allow posting in my chat</button></div><p class="tip">Messages go out as your account, only into your own channel.</p>' : ''}`;
    el.innerHTML = `<div class="subhead">Viewers</div>
      <div class="tree-link"><input type="text" readonly value="${esc(j.link)}"><button class="btn small" data-t="copy">Copy</button></div>
      <p class="pp-sum">${j.placed} bauble${j.placed === 1 ? '' : 's'} hung</p>
      <p class="pp-sum">${holders.length ? `<b>${holders.length}</b> viewer${holders.length === 1 ? ' has' : 's have'} <b>${total}</b> token${total === 1 ? '' : 's'} to spend` : 'Nobody has a token right now'}</p>
      ${v.length ? `<div class="tree-viewers">${v.map((x) => `<div><span>${esc(x.name)}</span><b>${x.tokens} token${x.tokens === 1 ? '' : 's'}</b></div>`).join('')}</div>` : ''}
      <div class="btnrow"><button class="btn small primary" data-t="who">Who has tokens…</button><button class="btn small" data-t="give">Give tokens…</button><button class="btn small" data-t="clear">Take all baubles off…</button>${owner ? '<button class="btn small" data-t="newlink" title="The old link stops working">New link</button>' : ''}</div>
      ${chat}`;
  }
  document.addEventListener('click', async (e) => {
    const b = e.target.closest('#tree-info [data-t]');
    if (!b) return;
    const it = selTree(), t = b.dataset.t;
    try {
      if (t === 'copy') { await navigator.clipboard.writeText(info.link); toast('Link copied', 'info', 1200); return; }
      if (t === 'who') { tokensModal(); return; }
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

  // Everyone with tokens (or bits and gifts towards one, or baubles on the tree), with a search and +/− per viewer.
  async function tokensModal() {
    const j = await loadInfo(true);
    if (!j) { toast('Could not reach the server', 'error'); return; }
    let list = j.viewers, q = '';
    const toward = (x) => [x.bits ? `${x.bits} bits` : '', x.gifts ? `${x.gifts} gift${x.gifts === 1 ? '' : 's'}` : ''].filter(Boolean).join(' + ');
    const rows = () => {
      const shown = list.filter((x) => !q || x.login.includes(q) || x.name.toLowerCase().includes(q));
      return shown.length ? shown.map((x) => `<tr data-login="${esc(x.login)}"><td class="tt-name" title="${esc(x.login)}">${esc(x.name)}</td>
        <td class="tt-n"><button class="ibtn" data-d="-1" title="One token less" ${x.tokens ? '' : 'disabled'}>−</button><b>${x.tokens}</b><button class="ibtn" data-d="1" title="One token more">+</button></td>
        <td class="tt-m">${esc(toward(x)) || '–'}</td><td class="tt-m">${x.hung || '–'}</td></tr>`).join('')
        : `<tr><td colspan="4" class="tt-m">${list.length ? 'Nobody with that name.' : 'Nobody has tokens yet. They come from cheers and gifted subs while chat is read.'}</td></tr>`;
    };
    const sum = () => { const h = list.filter((x) => x.tokens); const t = h.reduce((n, x) => n + x.tokens, 0); return `${h.length} viewer${h.length === 1 ? '' : 's'} with ${t} token${t === 1 ? '' : 's'} to spend · ${list.reduce((n, x) => n + x.hung, 0)} baubles hung`; };
    const p = modal({ title: 'Who has tokens', body: `<p class="pp-sum" id="tt-sum">${sum()}</p>
      <input type="search" id="tt-q" placeholder="Search a name" spellcheck="false" class="tt-q">
      <div class="tt-wrap"><table class="tt"><thead><tr><th>Viewer</th><th>Tokens</th><th>Towards the next</th><th>Hung</th></tr></thead><tbody id="tt-rows">${rows()}</tbody></table></div>`,
    buttons: [{ label: 'Close', primary: true, value: () => 1 }] });
    const root = $('#modal-root .modal-back:last-child');
    $('#tt-q', root).addEventListener('input', (e) => { q = e.target.value.trim().toLowerCase().replace(/^@/, ''); $('#tt-rows', root).innerHTML = rows(); });
    root.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-d]'), tr = b && b.closest('[data-login]');
      if (!tr) return;
      b.disabled = true;
      try {
        const r = await api('/tree/give', { login: tr.dataset.login, tokens: Number(b.dataset.d) });
        const x = list.find((v) => v.login === tr.dataset.login);
        if (x) x.tokens = r.tokens;
        $('#tt-rows', root).innerHTML = rows();
        $('#tt-sum', root).textContent = sum();
      } catch (err) { toast(err.message, 'error'); b.disabled = false; }
    });
    $('#tt-q', root).focus();
    return p;
  }

  // The tree's own OBS layer: the overlay link with ?layer=tree (plus name and size hints for dropping into OBS).
  function layerLink(hints) {
    const u = new URL(SC.overlayUrl());
    u.searchParams.set('layer', 'tree');
    if (hints) { u.searchParams.set('layer-name', 'Horizyx tree'); u.searchParams.set('layer-width', SC.stageW()); u.searchParams.set('layer-height', SC.stageH()); }
    return u.toString();
  }
  document.addEventListener('dragstart', (e) => {
    if (!e.target.closest || !e.target.closest('.tree-obs')) return;
    e.dataTransfer.setData('text/uri-list', layerLink(true));
    e.dataTransfer.setData('text/plain', layerLink(true));
    e.dataTransfer.effectAllowed = 'copyLink';
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.tree-obs')) return;
    e.preventDefault();
    toast('Drag this button into OBS, below your camera or avatar', 'info', 3500);
  });

  // Commands from the properties panel (editor.js passes on anything starting with "tree").
  SC.treeCmd = async (cmd) => {
    const it = selTree();
    if (!it) return;
    if (cmd === 'treeSpots') setSpotEdit(S.spotEdit === it.id ? null : it.id);
    if (cmd === 'treeBaubles') baubleModal(it);
    if (cmd === 'treeZone') SC.treeZone(it);
    if (cmd === 'treePicture') pictureUpload(it);
    if (cmd === 'treeLayerCopy') {
      try { await navigator.clipboard.writeText(layerLink(false)); toast('Tree layer link copied. Add it in OBS as a browser source below your camera.', 'info', 3500); }
      catch { toast(layerLink(false), 'info', 8000); }
    }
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

})();
