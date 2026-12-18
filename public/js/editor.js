/* Horizyx editor: infinite canvas with a 1:1 stream stage. */
(() => {
  'use strict';

  // ------------------------------------------------------------------ helpers
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rid = () => Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const CLIENT_ID = rid();
  const MIN_ZOOM = 0.0005, MAX_ZOOM = 64;
  const CLIP_MARK = 'streamcanvas:items';
  const VIDEO_EXT = /\.(mp4|m4v|webm|mov|ogv)(\?|#|$)/i;
  const FONTS = ['Segoe UI', 'Arial', 'Arial Black', 'Impact', 'Verdana', 'Georgia', 'Consolas', 'Comic Sans MS', 'Bahnschrift',
    'Montserrat', 'Poppins', 'Inter', 'Roboto', 'Oswald', 'Anton', 'Bebas Neue', 'Bangers', 'Luckiest Guy', 'Permanent Marker',
    'Press Start 2P', 'Orbitron', 'Rubik', 'Lilita One', 'Fredoka', 'Russo One', 'Righteous', 'Pacifico', 'Silkscreen'];

  const viewport = $('#viewport'), world = $('#world'), stageEl = $('#stage'), previewEl = $('#preview');
  const itemsEl = $('#items'), ui = $('#ui'), gridEl = $('#grid');

  const S = {
    me: null, scene: null, sel: [], zoom: 1, panX: 0, panY: 0,
    history: [], future: [], drag: null, hover: null, space: false,
    capture: null, keepAspect: true, propBefore: null,
    enteredGroup: null, // group whose members can be clicked one by one (double-click to enter)
    audio: localStorage.getItem('sc-editor-audio') === '1',
    account: null,  // /api/me: who you are, your access, which canvases you can open
    canvas: null,   // the canvas open right now: { id, role: 'owner' | 'mod', displayName, overlayKey? }
    peers: new Map(), // other people in this canvas: cid -> { name, color, x, y, sel }
  };
  let renderer;

  const byId = (id) => S.scene.items.find((i) => i.id === id);
  const selItems = () => S.sel.map(byId).filter(Boolean);
  const stageW = () => S.scene.stage.width;
  const stageH = () => S.scene.stage.height;
  const groupById = (gid) => (S.scene.groups || []).find((g) => g.id === gid);
  const groupMembers = (gid) => S.scene.items.filter((i) => i.groupId === gid);

  // Clicking one member of a group selects the whole group (unless you double-clicked into it).
  function expandGroups(ids) {
    const out = new Set(ids);
    for (const id of ids) {
      const it = byId(id);
      if (it && it.groupId && it.groupId !== S.enteredGroup) for (const m of groupMembers(it.groupId)) out.add(m.id);
    }
    return [...out];
  }
  // The group whose members are exactly the current selection, if any.
  function selectedGroup() {
    const sel = selItems();
    if (!sel.length || !sel[0].groupId) return null;
    const gid = sel[0].groupId;
    if (!sel.every((i) => i.groupId === gid)) return null;
    return groupMembers(gid).length === sel.length ? groupById(gid) : null;
  }
  // Keep group members next to each other in the layer order and drop empty groups.
  function normalizeGroups() {
    const sc = S.scene;
    sc.groups = sc.groups || [];
    const known = new Set(sc.groups.map((g) => g.id));
    for (const it of sc.items) if (it.groupId && !known.has(it.groupId)) delete it.groupId;
    const out = [], done = new Set();
    for (let i = sc.items.length - 1; i >= 0; i--) {
      const it = sc.items[i];
      if (!it.groupId) { out.push(it); continue; }
      if (done.has(it.groupId)) continue;
      done.add(it.groupId);
      const mem = sc.items.filter((x) => x.groupId === it.groupId);
      for (let j = mem.length - 1; j >= 0; j--) out.push(mem[j]);
    }
    // Pinned to top: above everything else, also above whatever is added later. A group is pinned as a whole.
    const pinnedGroups = new Set(out.filter((i) => i.pinned && i.groupId).map((i) => i.groupId));
    for (const it of out) if (it.groupId && pinnedGroups.has(it.groupId)) it.pinned = true;
    out.reverse();
    sc.items = [...out.filter((i) => !i.pinned), ...out.filter((i) => i.pinned)];
    sc.groups = sc.groups.filter((g) => done.has(g.id));
    if (S.enteredGroup && !done.has(S.enteredGroup)) S.enteredGroup = null;
  }

  // ------------------------------------------------------------------ boot
  async function boot() {
    hydrateIcons();
    const meRes = await fetch(SC_BASE + '/api/me');
    if (meRes.status === 401) { location.href = SC_BASE + '/login'; return; }
    S.account = await meRes.json();
    S.me = S.account.user;
    // Which canvas? ?c=<id> if you may open it, else your own, else the first one you moderate.
    const want = new URLSearchParams(location.search).get('c');
    const list = S.account.canvases;
    S.canvas = list.find((c) => c.id === want) || list.find((c) => c.role === 'owner') || list[0];
    if (!S.canvas) { location.href = SC_BASE + '/apply'; return; }
    const res = await fetch(`${SC_BASE}/api/c/${encodeURIComponent(S.canvas.id)}/scene`);
    if (!res.ok) { location.href = SC_BASE + '/apply'; return; }
    S.scene = (await res.json()).scene;
    S.scene.groups = S.scene.groups || [];
    const bv = localStorage.getItem('sc-browser-volume');
    renderer = new SceneRenderer(itemsEl, { mode: 'editor', previewFx: localStorage.getItem('sc-preview-fx') !== '0', // effects move here too, unless switched off
      audio: S.audio, volumeScale: bv === null || !Number.isFinite(Number(bv)) ? 1 : Math.min(1, Math.max(0, Number(bv))) });
    // Selection frames go along with bouncing items.
    renderer.frameOf = (it) => SceneRenderer.zoneOf(S.scene, it); // in a zone with its own overlay, bounces and slides stay inside it
    renderer.onFrame = (ids) => {
      if (S.drag && S.drag.kind !== 'marquee') return;
      const watch = new Set([...S.sel, S.hover, ...[...S.peers.values()].flatMap((p) => p.sel || [])]);
      for (const g of S.scene.groups || []) if (ids.some((id) => (byId(id) || {}).groupId === g.id)) { renderUI(); return; } // group outlines
      if (ids.some((id) => watch.has(id))) renderUI();
    };
    setupUser();
    setupFontList();
    if (!loadView()) fitStage();
    renderAll();
    connectLive();
    new ResizeObserver(() => renderUI()).observe(viewport);
    new ResizeObserver(() => $('#canvas-wrap').style.setProperty('--hk-h', hotkeyBarHeight() + 'px')).observe($('#hotkeys'));
  }
  const isOwner = () => S.canvas.role === 'owner';
  // Can't be moved right now: locked, or you may only run the show on this canvas.
  const held = (x) => x.locked || S.perm === 'run';
  const apiBase = () => `${SC_BASE}/api/c/${encodeURIComponent(S.canvas.id)}`;

  // Your own mouse pointer: an arrow in your assigned colour with your name next to it (what others see of you).
  // It's a real CSS cursor (SVG), so it moves without any lag. Max cursor size is 128 px, so long names are cut.
  function setMyCursor() {
    const color = /^#[0-9a-f]{6}$/i.test(S.me.color || '') ? S.me.color : '#9146ff';
    const font = '700 11px "Segoe UI", system-ui, sans-serif';
    const ctx = document.createElement('canvas').getContext('2d');
    ctx.font = font;
    let name = S.me.displayName || 'You';
    while (name.length > 1 && ctx.measureText(name).width > 92) name = name.slice(0, -1);
    if (name !== (S.me.displayName || 'You')) name = name.slice(0, -1) + '…';
    const tw = Math.ceil(ctx.measureText(name).width), pw = tw + 12, w = Math.min(128, 16 + pw + 2), h = 36;
    const xml = (t) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`
      + `<path d="M2 2l6.2 17 2.4-7.1L18 9.4z" fill="${color}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/>`
      + `<rect x="16" y="17" width="${pw}" height="17" rx="5" fill="${color}"/>`
      + `<text x="${16 + 6}" y="29.5" font-family="Segoe UI, system-ui, sans-serif" font-size="11" font-weight="700" fill="#0b0b10">${xml(name)}</text></svg>`;
    document.documentElement.style.setProperty('--my-cursor', `url("data:image/svg+xml,${encodeURIComponent(svg)}") 2 2, auto`);
  }

  function setupUser() {
    setMyCursor();
    $('#user-name').textContent = S.me.displayName;
    // Your role on the canvas you're looking at.
    const roleText = S.canvas ? (S.canvas.role === 'owner' ? 'Owner' : 'Moderator') : '';
    $('#user-role').textContent = roleText;
    $('#user-role').className = 'role-badge ' + (S.canvas && S.canvas.role === 'mod' ? 'mod' : 'owner');
    $('#user-role').title = (S.canvas && S.canvas.role === 'mod' ? 'You are a moderator on this canvas' : 'This is your canvas') + (S.account.isAdmin ? ' · you are also an admin' : '');
    if (S.me.avatar) $('#user-avatar').src = S.me.avatar;
    const a = S.account;
    const ownsOne = a.canvases.some((c) => c.role === 'owner');
    $('#usermenu-head').innerHTML = `<b>${esc(S.me.displayName)}</b><small>${S.me.provider === 'twitch' ? 'Twitch · ' + esc(S.me.login) : 'Local account'}</small>`;
    // No canvas of your own (e.g. a moderator): link to the request form, or show how the request is doing.
    const requestLink = ownsOne ? '' : a.status === 'pending'
      ? `<a href="${SC_BASE}/apply" class="req-pending">${icon('reload', 15)}Your canvas request is waiting<kbd>pending</kbd></a>`
      : `<a href="${SC_BASE}/apply">${icon('plus', 15)}${a.status === 'denied' ? 'Request your own canvas again' : 'Request your own canvas'}</a>`;
    $('#usermenu-extra').innerHTML =
      (a.isAdmin ? `<a href="${SC_BASE}/admin">${icon('check', 15)}Canvas requests${a.pendingRequests ? `<span class="badge">${a.pendingRequests}</span>` : ''}</a>${SC_BASE ? `<a href="${SC_BASE}/admin#landing">${icon('star', 15)}Front page</a>` : ''}` : '') + requestLink;
    if (a.isAdmin && a.pendingRequests) $('#btn-user').classList.add('has-badge');

    // Canvas switcher: shows whose canvas this is, and lets you jump to the others you can edit.
    const c = S.canvas;
    $('#canvas-switch').innerHTML = `${c.avatar ? `<img src="${esc(c.avatar)}" alt="">` : ''}<span>${c.role === 'owner' ? 'My canvas' : esc(c.displayName) + "'s canvas"}</span>
      ${c.role === 'mod' ? '<em>moderator</em>' : ''}${a.canvases.length > 1 || !ownsOne ? icon('chevronDown', 14) : ''}`;
    $('#canvas-menu').innerHTML = `<div class="menu-head"><b>Canvases you can edit</b><small>Switch to work on another streamer's canvas</small></div>` +
      a.canvases.map((x) => `<a href="${SC_BASE}/editor?c=${encodeURIComponent(x.id)}" class="${x.id === c.id ? 'current' : ''}">
        ${x.avatar ? `<img src="${esc(x.avatar)}" alt="">` : icon('monitor', 15)}${x.role === 'owner' ? 'My canvas' : esc(x.displayName)}
        <kbd>${x.role === 'owner' ? 'owner' : 'moderator'}</kbd></a>`).join('') +
      (requestLink ? `<div class="menu-sep"></div>${requestLink}` : '');
    // Moderators can edit everything, but the OBS link and moderator list belong to the owner.
    document.title = `Horizyx — ${c.role === 'owner' ? 'My canvas' : c.displayName + "'s canvas"}`;
    // Which code the server runs (on Render: the deployed commit). Compare with the latest commit on GitHub.
    const v = a.server || {};
    $('#status-version').textContent = `server ${v.version || '?'}`;
    $('#status-version').title = `Code version running on the server (git commit ${v.version || 'unknown'}), started ${v.started ? new Date(v.started).toLocaleString() : 'unknown'}. If this isn't the latest commit on GitHub, the server hasn't been updated yet.`;
  }
  function setupFontList() {
    const dl = document.createElement('datalist');
    dl.id = 'font-list';
    dl.innerHTML = FONTS.map((f) => `<option value="${esc(f)}">`).join('');
    document.body.appendChild(dl);
  }

  // ------------------------------------------------------------------ view (pan / zoom)
  function toWorld(clientX, clientY) {
    const r = viewport.getBoundingClientRect();
    return { x: (clientX - r.left - S.panX) / S.zoom, y: (clientY - r.top - S.panY) / S.zoom };
  }
  function applyView() {
    world.style.transform = `translate(${S.panX}px, ${S.panY}px) scale(${S.zoom})`;
    world.style.setProperty('--z', S.zoom);
    // Adaptive dot grid: spacing is a power of ten in world units, never denser than ~14px on screen.
    const step = Math.pow(10, Math.ceil(Math.log10(14 / S.zoom)));
    const s = step * S.zoom, big = s * 10;
    gridEl.style.backgroundSize = `${s}px ${s}px, ${big}px ${big}px`;
    gridEl.style.backgroundPosition = `${S.panX % s}px ${S.panY % s}px, ${S.panX % big}px ${S.panY % big}px`;
    const p = S.zoom * 100;
    $('#zoom-label').textContent = (p >= 10 ? Math.round(p) : p >= 1 ? p.toFixed(1) : p.toPrecision(2)) + '%';
    renderUI();
    for (const p of S.peers.values()) placeCursor(p);
    saveViewSoon();
  }
  function zoomAt(sx, sy, factor) {
    const nz = clamp(S.zoom * factor, MIN_ZOOM, MAX_ZOOM);
    const wx = (sx - S.panX) / S.zoom, wy = (sy - S.panY) / S.zoom;
    S.zoom = nz;
    S.panX = sx - wx * nz;
    S.panY = sy - wy * nz;
    applyView();
  }
  function zoomCenter(factor) {
    const r = viewport.getBoundingClientRect();
    zoomAt(r.width / 2, r.height / 2, factor);
  }
  // Height of the hotkey bar at the bottom of the canvas (kept clear when fitting things into view).
  const hotkeyBarHeight = () => $('#hotkeys').offsetHeight || 0;
  function fitRect(l, t, r, b, margin = 70) {
    const full = viewport.getBoundingClientRect();
    const vr = { width: full.width, height: Math.max(100, full.height - hotkeyBarHeight()) };
    const w = Math.max(1, r - l), h = Math.max(1, b - t);
    S.zoom = clamp(Math.min((vr.width - margin * 2) / w, (vr.height - margin * 2) / h), MIN_ZOOM, MAX_ZOOM);
    S.panX = (vr.width - w * S.zoom) / 2 - l * S.zoom;
    S.panY = (vr.height - h * S.zoom) / 2 - t * S.zoom;
    applyView();
  }
  const fitStage = () => fitRect(0, 0, stageW(), stageH());
  function fitAll() {
    let l = 0, t = 0, r = stageW(), b = stageH();
    for (const it of S.scene.items) {
      if (!it.visible) continue;
      const a = aabb(it);
      l = Math.min(l, a.l); t = Math.min(t, a.t); r = Math.max(r, a.r); b = Math.max(b, a.b);
    }
    fitRect(l, t, r, b);
  }
  function viewCenterWorld() {
    const r = viewport.getBoundingClientRect();
    return toWorld(r.left + r.width / 2, r.top + r.height / 2);
  }
  let viewTimer;
  function saveViewSoon() {
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => localStorage.setItem('sc-view-' + S.canvas.id, JSON.stringify({ z: S.zoom, x: S.panX, y: S.panY })), 300);
  }
  function loadView() {
    try {
      const v = JSON.parse(localStorage.getItem('sc-view-' + S.canvas.id));
      if (!v || !Number.isFinite(v.z)) return false;
      S.zoom = v.z; S.panX = v.x; S.panY = v.y;
      applyView();
      return true;
    } catch { return false; }
  }

  // ------------------------------------------------------------------ geometry
  function aabb(it) {
    const rad = (it.rotation * Math.PI) / 180;
    if (!rad) return { l: it.x, t: it.y, r: it.x + it.w, b: it.y + it.h };
    const c = Math.abs(Math.cos(rad)), s = Math.abs(Math.sin(rad));
    const hw = (it.w * c + it.h * s) / 2, hh = (it.w * s + it.h * c) / 2;
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    return { l: cx - hw, t: cy - hh, r: cx + hw, b: cy + hh };
  }
  // Where an item is right now: DVD bounce moves it away from where it is placed.
  function V(it) {
    const o = renderer && renderer.dvdOffset(it.id);
    return o ? { ...it, x: it.x + o.dx, y: it.y + o.dy } : it;
  }
  const vbounds = (items) => bounds(items.map(V));
  // Grabbing a bouncing item stops the bounce right where it is (its whole group, if it bounces as one).
  function stopBounce(items) {
    const ids = new Set();
    for (const it of items) {
      if (!/^dvd/.test(it.fx || '') || !renderer.dvdOffset(it.id)) continue;
      const mates = it.groupId && !it.fxSolo ? S.scene.items.filter((i) => i.groupId === it.groupId && !i.fxSolo && /^dvd/.test(i.fx || '')) : [it];
      for (const m of mates) ids.add(m.id);
    }
    if (!ids.size) return false;
    for (const id of ids) {
      const it = byId(id), o = renderer.dvdOffset(id) || { dx: 0, dy: 0 };
      it.x = Math.round(it.x + o.dx); it.y = Math.round(it.y + o.dy); it.fx = 'none';
    }
    renderer.render(S.scene.items);
    renderProps();
    return true;
  }
  function pointInItem(it, p) {
    const rad = (-it.rotation * Math.PI) / 180;
    const dx = p.x - (it.x + it.w / 2), dy = p.y - (it.y + it.h / 2);
    const lx = dx * Math.cos(rad) - dy * Math.sin(rad), ly = dx * Math.sin(rad) + dy * Math.cos(rad);
    return Math.abs(lx) <= it.w / 2 && Math.abs(ly) <= it.h / 2;
  }
  // Topmost item under the pointer. Locked items are clicked through (so you can reach what's
  // behind them) but can still be picked when nothing else is there — that's how you unlock them.
  function hitTest(clientX, clientY) {
    let locked = null;
    for (const el of document.elementsFromPoint(clientX, clientY)) {
      const w = el.closest && el.closest('.sc-item');
      if (!w || !itemsEl.contains(w)) continue;
      const it = byId(w.dataset.id);
      if (!it) continue;
      if (!it.locked) return it;
      if (!locked) locked = it;
    }
    return locked;
  }
  function bounds(items) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const it of items) { const a = aabb(it); l = Math.min(l, a.l); t = Math.min(t, a.t); r = Math.max(r, a.r); b = Math.max(b, a.b); }
    if (l === Infinity) return { l: 0, t: 0, r: 0, b: 0 };
    return { l, t, r, b };
  }
  const offStage = (it) => { const a = aabb(it); return (a.r <= 0 || a.b <= 0 || a.l >= stageW() || a.t >= stageH()) && !SceneRenderer.zoneOf(S.scene, it); };

  // ------------------------------------------------------------------ rendering
  function renderAll() {
    renderer.setStage(stageW(), stageH());
    stageEl.style.width = stageW() + 'px';
    stageEl.style.height = stageH() + 'px';
    renderer.render(S.scene.items);
    updatePreview();
    updatePreviewPanel();
    renderZones();
    renderProps();
    renderUI();
    updateUndoButtons();
    $('#empty-hint').classList.toggle('hidden', S.scene.items.length > 0);
    if (window.SC && SC.onRender) SC.onRender();
  }
  // Cheap refresh used while dragging or typing in the properties panel.
  function liveRefresh() {
    renderer.render(S.scene.items);
    renderUI();
    updatePropValues();
  }

  const HANDLES = { nw: [0, 0], n: [50, 0], ne: [100, 0], e: [100, 50], se: [100, 100], s: [50, 100], sw: [0, 100], w: [0, 50] };
  const HANDLE_ANGLE = { e: 0, se: 45, s: 90, sw: 135, w: 180, nw: 225, n: 270, ne: 315 };
  const CURSORS = ['ew-resize', 'nwse-resize', 'ns-resize', 'nesw-resize'];

  const groupBgEl = $('#group-bg');
  function renderUI() {
    if (!S.scene) return;
    if (window.SC && SC.onRenderUI) SC.onRenderUI(); // tree.js: the spot editor follows pan and zoom
    const z = S.zoom, px = S.panX, py = S.panY;
    const box = (o) => { const it = V(o); return `left:${it.x * z + px}px;top:${it.y * z + py}px;width:${it.w * z}px;height:${it.h * z}px;transform:rotate(${it.rotation}deg)`; };
    let html = `<div class="stage-outline" style="left:${px}px;top:${py}px;width:${stageW() * z}px;height:${stageH() * z}px">` +
      `<span class="stage-label">${stageW()} × ${stageH()} · ${S.offair ? 'not on stream' : 'stream'}</span></div>`;

    // Every group gets a faint dashed outline, so grouped items are easy to spot (no name plates: too cluttered).
    const selGroup = selectedGroup();
    // The selected group (or the one you are editing inside) also gets a soft panel behind its items,
    // a bit bigger than the group, so it is obvious what belongs together.
    const bgGroup = selGroup || (S.enteredGroup && groupById(S.enteredGroup));
    const bgMembers = bgGroup ? groupMembers(bgGroup.id) : [];
    if (bgMembers.length) {
      const b = vbounds(bgMembers), pad = 18 / z;
      groupBgEl.innerHTML = `<div class="group-bg ${selGroup ? '' : 'entered'}" style="left:${b.l - pad}px;top:${b.t - pad}px;width:${b.r - b.l + pad * 2}px;height:${b.b - b.t + pad * 2}px;border-radius:${14 / z}px;border-width:${2 / z}px"></div>`;
    } else if (groupBgEl.firstChild) groupBgEl.innerHTML = '';
    const hovGroup = S.hover && byId(S.hover) ? byId(S.hover).groupId : null;
    for (const g of S.scene.groups || []) {
      if (selGroup && selGroup.id === g.id) continue;
      const members = groupMembers(g.id);
      if (!members.length) continue;
      const b = vbounds(members), pad = 6;
      const gx = b.l * z + px - pad, gy = b.t * z + py - pad, gw = (b.r - b.l) * z + pad * 2, gh = (b.b - b.t) * z + pad * 2;
      const hot = hovGroup === g.id || S.enteredGroup === g.id;
      html += `<div class="group-outline ${hot ? 'hot' : ''} ${S.enteredGroup === g.id ? 'entered' : ''}" style="left:${gx}px;top:${gy}px;width:${gw}px;height:${gh}px"></div>`;
    }
    const hov = S.hover && !S.drag && !S.sel.includes(S.hover) && byId(S.hover);
    if (hov && hov.visible) {
      if (hov.groupId && hov.groupId !== S.enteredGroup) {
        const b = vbounds(groupMembers(hov.groupId).filter((i) => i.visible));
        html += `<div class="hover-frame group-hover" style="left:${b.l * z + px}px;top:${b.t * z + py}px;width:${(b.r - b.l) * z}px;height:${(b.b - b.t) * z}px"></div>`;
      }
      html += `<div class="hover-frame" style="${box(hov)}"></div>`;
    }

    const sel = selItems();
    for (const it of sel) {
      html += `<div class="frame ${sel.length > 1 ? 'multi' : ''} ${it.locked ? 'locked' : ''}" style="${box(it)}">`;
      if (sel.length === 1 && !held(it) && !(S.drag && S.drag.kind === 'move')) {
        for (const [h, [lx, ly]] of Object.entries(HANDLES)) {
          const ang = ((((HANDLE_ANGLE[h] + it.rotation) % 180) + 180) % 180);
          const cur = CURSORS[Math.round(ang / 45) % 4];
          html += `<div class="handle" data-h="${h}" style="left:${lx}%;top:${ly}%;cursor:${cur}"></div>`;
        }
        html += '<div class="rot-stem"></div><div class="handle rot" data-h="rot" title="Rotate (Shift = 15° steps)"></div>';
      }
      html += '</div>';
    }
    if (sel.length > 1) {
      // Multi-selection / group: one box around everything, with its own resize + rotate handles.
      const { l, t, r, b } = vbounds(sel);
      const g = selectedGroup();
      html += `<div class="frame group ${g ? 'is-group' : ''}" style="left:${l * z + px}px;top:${t * z + py}px;width:${(r - l) * z}px;height:${(b - t) * z}px">`;
      if (!(S.drag && S.drag.kind === 'move') && sel.some((i) => !held(i))) {
        for (const [h, [lx, ly]] of Object.entries(HANDLES)) {
          html += `<div class="handle" data-h="${h}" style="left:${lx}%;top:${ly}%;cursor:${CURSORS[(HANDLE_ANGLE[h] % 180) / 45]}"></div>`;
        }
        html += '<div class="rot-stem"></div><div class="handle rot" data-h="rot" title="Rotate (Shift = 15° steps)"></div>';
      }
      html += '</div>';
    }
    const d = S.drag;
    if (d && d.guides) {
      for (const g of d.guides) {
        html += g.axis === 'x'
          ? `<div class="guide v" style="left:${g.v * z + px}px"></div>`
          : `<div class="guide h" style="top:${g.v * z + py}px"></div>`;
      }
    }
    if (d && d.kind === 'marquee') {
      const l = Math.min(d.x0, d.x1), t = Math.min(d.y0, d.y1);
      html += `<div class="marquee" style="left:${l * z + px}px;top:${t * z + py}px;width:${Math.abs(d.x1 - d.x0) * z}px;height:${Math.abs(d.y1 - d.y0) * z}px"></div>`;
    }
    if (d && d.label) html += `<div class="drag-label" style="left:${d.lx}px;top:${d.ly}px">${esc(d.label)}</div>`;
    for (const p of S.peers.values()) {
      const theirs = (p.sel || []).map(byId).filter(Boolean);
      theirs.forEach((it, n) => {
        html += `<div class="peer-frame" style="${box(it)};--c:${p.color}">${n === 0 ? `<span>${esc(p.name)}</span>` : ''}</div>`;
      });
    }
    html += zoneOverlay();
    if (sel.length && !d) html += selectionToolbar(sel);
    ui.innerHTML = html;
    sendSelection();
  }

  // ------------------------------------------------------------------ selection
  function setSel(ids) {
    S.sel = ids.filter((id) => byId(id));
    S.zoneSel = null;
    if (S.enteredGroup && !S.sel.some((id) => byId(id).groupId === S.enteredGroup)) S.enteredGroup = null;
   
    renderProps();
    renderUI();
    if (window.SC && SC.onSelect) SC.onSelect();
  }
  function toggleSel(id) {
    setSel(S.sel.includes(id) ? S.sel.filter((x) => x !== id) : [...S.sel, id]);
  }

  // ------------------------------------------------------------------ history (your own steps only)
  // Each step remembers the canvas before and after it. Undo re-applies only what that step changed,
  // so it never throws away what someone else did on the shared canvas in the meantime.
  const snap = () => JSON.stringify({ items: S.scene.items, stage: S.scene.stage, groups: S.scene.groups, zones: S.scene.zones });
  function pushHistory(before) {
    S.history.push({ before, after: snap(), scene: shownScene() });
    if (S.history.length > 200) S.history.shift();
    S.future = [];
    updateUndoButtons();
  }
  function mutate(fn) {
    const before = snap();
    fn();
    normalizeGroups();
    if (snap() !== before) { pushHistory(before); save(); }
    renderAll();
  }
  // The scene on your canvas: the one on stream, or the one you are editing off air.
  const shownScene = () => S.offair || S.scene.activeScene;
  // What each scene keeps for itself (same list as lib/scenes.js).
  const SCENE_FIELDS = ['visible', 'x', 'y', 'w', 'h', 'rotation', 'opacity', 'flipX', 'flipY',
    'fontSize', 'strokeWidth', 'padding', 'radius', 'shadowBlur', 'letterSpacing', 'borderWidth', 'natW', 'natH'];
  function replay(fromStr, toStr, inScene) {
    const had = snap();
    const from = JSON.parse(fromStr), to = JSON.parse(toStr);
    const change = ScenePatch.diff(from, to);
    if (change && inScene && inScene !== shownScene()) {
      // The step was made in another scene: don't drag that scene's layout into this one.
      for (const it of change.upsert || []) {
        const cur = byId(it.id);
        if (cur && it.type !== 'draw') for (const k of SCENE_FIELDS) if (cur[k] !== undefined) it[k] = cur[k];
      }
    }
    if (change) {
      // Groups are merged, not replaced: groups other people made or removed meanwhile stay as they are.
      delete change.groups;
      ScenePatch.apply(S.scene, change);
      S.scene.groups = mergeGroups(S.scene.groups || [], from.groups || [], to.groups || []);
    }
    // Items this step brings back (perhaps deleted by someone else since) get their group back too.
    const have = new Set(S.scene.groups.map((g) => g.id));
    for (const g of to.groups || []) {
      if (!have.has(g.id) && S.scene.items.some((i) => i.groupId === g.id)) { S.scene.groups.push(ScenePatch.clone(g)); have.add(g.id); }
    }
    normalizeGroups();
    S.sel = S.sel.filter((id) => byId(id));
    renderAll();
    save();
    return snap() !== had;
  }
  // Apply only the group changes of one step (from -> to) to the current group list.
  function mergeGroups(cur, from, to) {
    const before = new Map(from.map((g) => [g.id, JSON.stringify(g)]));
    const after = new Map(to.map((g) => [g.id, g]));
    const out = cur.filter((g) => !(before.has(g.id) && !after.has(g.id)));
    for (const g of to) {
      if (before.get(g.id) === JSON.stringify(g)) continue;
      const n = out.findIndex((x) => x.id === g.id);
      if (n >= 0) out[n] = ScenePatch.clone(g); else out.push(ScenePatch.clone(g));
    }
    return out;
  }
  // A step that only moved things around in another scene has nothing to do here: keep it for when you are back.
  function elsewhere(e) {
    const sc = e.scene !== shownScene() && (S.scene.scenes || []).find((x) => x.id === e.scene);
    if (sc) toast(`Your last step was in the scene “${sc.name}”. Switch there to undo or redo it.`, 'info', 4500);
    return !!sc;
  }
  function undo() {
    const e = S.history.pop();
    if (!e) return;
    if (!replay(e.after, e.before, e.scene) && elsewhere(e)) S.history.push(e); else S.future.push(e);
    updateUndoButtons();
  }
  function redo() {
    const e = S.future.pop();
    if (!e) return;
    if (!replay(e.before, e.after, e.scene) && elsewhere(e)) S.future.push(e); else S.history.push(e);
    updateUndoButtons();
  }
  function updateUndoButtons() {
    $('#btn-undo').disabled = !S.history.length;
    $('#btn-redo').disabled = !S.future.length;
  }

  // ------------------------------------------------------------------ live connection (WebSocket)
  // Edits go out as small patches; other people's edits, cursors and selections come in.
  let ws = null, wsReady = false, synced = null, kicked = false, retryMs = 1000;
  let sendTimer = null, lastSend = 0, changingView = false;
  function setSaveState(state) {
    const el = $('#status-save');
    el.className = 'save-state ' + state;
    el.textContent = { saved: `Saved · live${S.latency != null ? ` · ${S.latency} ms` : ''}`, pending: 'Saving…', offline: 'Offline: reconnecting… (your changes are kept)' }[state];
    el.title = S.latency != null ? `Round trip to the server: ${S.latency} ms. Edits reach OBS in about half of that.` : '';
  }
  function save(delay = 0) {
    setSaveState('pending');
    clearTimeout(sendTimer);
    sendTimer = setTimeout(flushSave, delay);
  }
  // During drags: push updates ~20x per second so OBS and the other editors follow live.
  function sendLive() {
    if (performance.now() - lastSend > 33) flushSave(); else save(34);
  }
  function flushSave() {
    clearTimeout(sendTimer);
    if (!wsReady || !synced) { setSaveState('offline'); return; }
    if (changingView) return; // waiting for another scene: what is on screen is about to be replaced
    lastSend = performance.now();
    const change = ScenePatch.diff(synced, S.scene);
    if (change) {
      ws.send(JSON.stringify({ type: 'patch', patch: change, offair: S.offair || undefined }));
      ScenePatch.apply(synced, change);
    }
    setSaveState('saved');
  }
  const wsSend = (obj) => { if (wsReady) ws.send(JSON.stringify(obj)); };
  window.addEventListener('beforeunload', (e) => {
    if (synced && ScenePatch.diff(synced, S.scene)) { flushSave(); if (!wsReady) e.preventDefault(); }
  });

  setInterval(() => wsSend({ type: 'ping', t: performance.now() }), 5000);
  function connectLive() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}${SC_BASE}/ws?c=${encodeURIComponent(S.canvas.id)}&client=${CLIENT_ID}${S.offair ? '&offair=' + encodeURIComponent(S.offair) : ''}`);
    ws.onmessage = (ev) => { let m; try { m = JSON.parse(ev.data); } catch { return; } onLive(m); };
    ws.onclose = () => {
      wsReady = false;
      S.peers.clear();
      renderPresence();
      renderOnline();
      renderCursors();
      if (kicked) return;
      setSaveState('offline');
      setTimeout(connectLive, retryMs);
      retryMs = Math.min(retryMs * 2, 15000);
    };
  }
  function onLive(m) {
    switch (m.type) {
      case 'hello': {
        // (Re)connected: take the server's canvas, then put back anything we changed while offline.
        changingView = false;
        const sameView = (m.offair || null) === (S.offair || null);
        // Changes made off air only fit that scene: if it went live or was deleted while you were away, they are not carried over.
        const pending = synced && (sameView || !S.offair) ? ScenePatch.diff(synced, S.scene) : null;
        if (synced && !sameView) toast('Your stream changed scenes while you were disconnected. You are back on the scene on stream.', 'warn', 6000);
        S.perm = document.body.dataset.perm = m.perm || 'all';
        S.offair = m.offair || null;
        S.onAir = new Set(m.onAir || []);
        synced = ScenePatch.clone(m.scene);
        S.scene = ScenePatch.clone(m.scene);
        if (pending) ScenePatch.apply(S.scene, pending);
        S.scene.groups = S.scene.groups || [];
        S.me.cid = m.you.cid;
        S.me.color = m.you.color;
        setMyCursor();
        retryMs = 1000;
        wsReady = true;
        normalizeGroups();
        S.sel = S.sel.filter((id) => byId(id));
        renderAll();
        flushSave();
        lastSelSent = null;
        if (SC.onEvent) {
          SC.onEvent({ type: 'sounds', states: m.sounds });
          SC.onEvent({ type: 'overlays', count: m.overlays, outdated: m.overlaysOutdated, details: m.overlayDetails || [] });
          if (m.twitch) SC.onEvent({ type: 'twitch-status', ...m.twitch });
        }
        break;
      }
      case 'patch': applyRemote(m.patch); break;
      case 'offair': { // a different scene on this canvas (or back to the one on stream)
        changingView = false;
        S.offair = m.id;
        S.onAir = new Set(m.onAir || []);
        S.drag = null;
        synced = ScenePatch.clone(m.scene);
        S.scene = ScenePatch.clone(m.scene);
        S.propBefore = null;
        normalizeGroups();
        S.sel = S.sel.filter((id) => byId(id));
        renderAll();
        setSaveState('saved');
        if (m.reason === 'live') toast('This scene is on stream now. From here on your changes show right away.', 'warn', 5000);
        if (m.reason === 'deleted') toast('Someone deleted the scene you were editing. You are back on the scene on stream.', 'warn', 5000);
        break;
      }
      case 'onair': S.onAir = new Set(m.ids); if (!inspector.contains(document.activeElement)) renderProps(); break;
      case 'offair-blocked': offairBlocked(m); break;
      case 'perm': setPerm(m.level); toast({ all: 'You may do everything on this canvas now.', nodelete: 'You may change everything on this canvas, but only delete what you added yourself.', run: 'You can run the show on this canvas now: scenes, sounds, triggers, show and hide, and timers.' }[m.level], 'info', 6000); break;
      case 'denied':
        if (Date.now() - deniedAt > 2500) { deniedAt = Date.now(); toast(m.level === 'run' ? "On this canvas you can run the show, but not change the design." : "On this canvas you can only delete what you added yourself.", 'warn', 4500); }
        break;
      case 'pong': S.latency = Math.round(performance.now() - m.t); setSaveState($('#status-save').className.includes('pending') ? 'pending' : 'saved'); break;
      case 'peers': setPeers(m.peers); break;
      case 'cursor': peerCursor(m); break;
      case 'sel': { const p = S.peers.get(m.cid); if (p) { p.sel = m.ids; renderUI(); } break; }
      case 'kicked':
        kicked = true;
        modal({ title: 'Canvas closed', body: `<p>${esc(m.reason || 'You no longer have access to this canvas.')}</p>`, buttons: [{ label: 'OK', primary: true, value: () => 1 }] })
          .then(() => { location.href = SC_BASE + '/editor'; });
        break;
      default: if (SC.onEvent) SC.onEvent(m); // Studio: sound, overlays
    }
  }
  // The server kept something back because it would have changed the stream. Say so, once per moment.
  let blockedAt = 0, deniedAt = 0;
  // What the streamer lets you do here: 'all', 'nodelete' or 'run' (the server enforces it; this keeps the editor in line).
  function setPerm(level) {
    S.perm = level || 'all';
    document.body.dataset.perm = S.perm;
    if (S.perm === 'run' && S.drawMode) setDrawMode(false);
    renderUI();
    renderProps();
  }
  function offairBlocked(m) {
    if (Date.now() - blockedAt < 2500) return;
    blockedAt = Date.now();
    const list = (a) => a.slice(0, 2).map((n) => `“${n}”`).join(' and ') + (a.length > 2 ? ' and more' : '');
    if (m.kept.length) toast(`${list(m.kept.map((k) => k.name))} ${m.kept.length === 1 ? 'is' : 'are'} also used in ${m.kept[0].where === 'live' ? 'the scene on stream' : `“${m.kept[0].where}”`}, so it is only hidden in this scene.`, 'info', 5000);
    else if (m.shared.length) toast(`${list(m.shared)} ${m.shared.length === 1 ? 'is' : 'are'} on stream right now. Off air you can only move, resize or hide it. Make a copy for this scene to change the rest.`, 'warn', 6000);
    else if (m.order) toast('That would change what covers what on stream, so the layer order stays as it is.', 'warn', 5000);
  }
  // A copy of an on-stream item that only this scene shows, in the same place and layer.
  function copyForScene() {
    const sel = selItems().filter((i) => S.onAir.has(i.id));
    if (!sel.length) return;
    const ids = [];
    mutate(() => {
      for (const it of sel) {
        const copy = { ...structuredClone(it), id: rid() };
        delete copy.groupId;
        S.scene.items.splice(S.scene.items.indexOf(it) + 1, 0, copy);
        it.visible = false;
        ids.push(copy.id);
      }
    });
    setSel(ids);
    toast(`This scene now has its own ${ids.length === 1 ? 'copy' : 'copies'}. Change ${ids.length === 1 ? 'it' : 'them'} as you like.`, 'info', 3500);
  }
  // Someone else changed the canvas. Items you're changing right now keep your version.
  function applyRemote(change) {
    if (!synced) return;
    const keep = new Set();
    const was = new Map(synced.items.map((i) => [i.id, JSON.stringify(i)]));
    for (const it of S.scene.items) if (was.get(it.id) !== JSON.stringify(it)) keep.add(it.id);
    const d = S.drag;
    if (d) for (const o of d.orig || []) keep.add(o.id);
    if (d && d.id) keep.add(d.id);
    ScenePatch.apply(synced, change);
    ScenePatch.apply(S.scene, change, keep);
    S.scene.groups = S.scene.groups || [];
    normalizeGroups();
    S.sel = S.sel.filter((id) => byId(id));
    // Light refresh: don't rebuild the inspector while you're typing in it.
    stageEl.style.width = stageW() + 'px';
    stageEl.style.height = stageH() + 'px';
    renderer.render(S.scene.items);
    updatePreview();
    updatePreviewPanel();
    renderZones();
    if (inspector.contains(document.activeElement)) updatePropValues(); else renderProps();
    renderUI();
    $('#empty-hint').classList.toggle('hidden', S.scene.items.length > 0);
    if (SC.onRender) SC.onRender();
  }

  // ------------------------------------------------------------------ presence: who's here, cursors, selections
  let lastSelSent = null, lastCursorAt = 0;
  function setPeers(list) {
    const next = new Map();
    for (const p of list) {
      if (p.cid === CLIENT_ID) continue;
      const old = S.peers.get(p.cid);
      const c = p.cursor || (old && old.x != null ? { x: old.x, y: old.y, idle: old.idle } : null);
      next.set(p.cid, { ...p, x: c ? c.x : null, y: c ? c.y : null, idle: c ? !!c.idle : false, sel: old ? old.sel : [] });
    }
    S.peers = next;
    renderPresence();
    renderOnline();
    renderCursors();
    renderUI();
    if (SC.onPeers) SC.onPeers();
  }
  function peerCursor(m) {
    const p = S.peers.get(m.cid);
    if (!p) return;
    p.x = m.x; p.y = m.y; p.idle = !!m.idle;
    placeCursor(p);
  }
  function sendCursor(w) {
    const now = performance.now();
    if (now - lastCursorAt < 33) return;
    lastCursorAt = now;
    wsSend({ type: 'cursor', x: Math.round(w.x * 10) / 10, y: Math.round(w.y * 10) / 10 });
  }
  function sendSelection() {
    const key = S.sel.join(',');
    if (!wsReady || key === lastSelSent) return;
    lastSelSent = key;
    wsSend({ type: 'sel', ids: S.sel });
  }
  const cursorsEl = $('#cursors');
  function renderCursors() {
    cursorsEl.innerHTML = [...S.peers.values()].map((p) => `
      <div class="peer-cursor" data-cid="${esc(p.cid)}" style="--c:${p.color}">
        <svg width="18" height="20" viewBox="0 0 18 20"><path d="M1 1l6.2 17 2.4-7.1L17 8.4z" fill="${p.color}" stroke="#fff" stroke-width="1.4" stroke-linejoin="round"/></svg>
        <span><i></i>${esc(p.name)}</span></div>`).join('');
    for (const p of S.peers.values()) placeCursor(p);
  }
  function placeCursor(p) {
    const el = cursorsEl.querySelector(`[data-cid="${CSS.escape(p.cid)}"]`);
    if (!el) return;
    if (p.x == null) { el.style.display = 'none'; return; }
    el.style.display = '';
    const vw = viewport.clientWidth, vh = viewport.clientHeight - hotkeyBarHeight();
    const sx = p.x * S.zoom + S.panX, sy = p.y * S.zoom + S.panY;
    const m = 10, off = sx < m || sy < m || sx > vw - 90 || sy > vh - 34;
    const cx = clamp(sx, m, vw - 90), cy = clamp(sy, m, vh - 34);
    el.classList.toggle('offscreen', off);
    el.classList.toggle('idle', !!p.idle);
    el.title = off ? `${p.name} is outside your view` : '';
    if (off) el.querySelector('i').textContent = (sy < m ? '↑' : sy > vh - 34 ? '↓' : '') + (sx < m ? '←' : sx > vw - 90 ? '→' : '');
    el.style.transform = `translate(${cx}px, ${cy}px)`;
  }
  // Small box on the canvas: who's here right now. Click someone to jump to their cursor.
  function renderOnline() {
    const el = $('#online');
    const people = [...new Map([...S.peers.values()].map((p) => [p.uid, p])).values()];
    // Twitch avatar in the person's colour; name and role on hover. Click someone to jump to their cursor.
    const face = (color, name, avatar, role, you, cid) => `<button class="online-face ${you ? 'you' : ''}" style="--c:${color}"
      ${cid ? `data-jump="${esc(cid)}"` : 'disabled'} title="${esc(name)}${you ? ' (you)' : role === 'owner' ? ' (owner)' : ' (moderator)'}${cid ? ': click to jump to their cursor' : ''}">
      ${avatar ? `<img src="${esc(avatar)}" alt="${esc(name)}">` : `<b>${esc((name || '?')[0].toUpperCase())}</b>`}
      ${role === 'owner' ? '<em title="Owner">★</em>' : ''}</button>`;
    el.innerHTML = `<div class="online-head"><b></b>${people.length + 1} online</div><div class="online-faces">`
      + face(S.me.color || 'var(--accent)', S.me.displayName, S.me.avatar, S.canvas.role, true, null)
      + people.map((p) => face(p.color, p.name, p.avatar, p.role, false, p.cid)).join('') + '</div>';
  }

  $('#online').addEventListener('click', (e) => {
    const b = e.target.closest('[data-jump]');
    const p = b && S.peers.get(b.dataset.jump);
    if (!p) return;
    if (p.x == null) { toast(`${p.name} hasn't moved their cursor yet`, 'info', 2000); return; }
    const vr = viewport.getBoundingClientRect();
    S.panX = vr.width / 2 - p.x * S.zoom;
    S.panY = (vr.height - hotkeyBarHeight()) / 2 - p.y * S.zoom;
    applyView();
  });
  function renderPresence() {
    const el = $('#presence');
    const peers = [...S.peers.values()];
    // One avatar per person, even with several tabs open.
    const people = [...new Map(peers.map((p) => [p.uid, p])).values()];
    el.innerHTML = people.map((p) => `<span class="peer" style="--c:${p.color}" title="${esc(p.name)}${p.role === 'owner' ? ' (owner)' : ' (moderator)'} is here">
      ${p.avatar ? `<img src="${esc(p.avatar)}" alt="">` : `<b>${esc((p.name || '?')[0].toUpperCase())}</b>`}</span>`).join('');
    el.hidden = !people.length;
  }

  // ------------------------------------------------------------------ pointer interaction
  // Small toolbar under the selection: layers are handled right here on the canvas.
  function selectionToolbar(sel) {
    const z = S.zoom, b = vbounds(sel), vr = viewport.getBoundingClientRect();
    const cx = ((b.l + b.r) / 2) * z + S.panX;
    let top = b.b * z + S.panY + 14;
    if (top > vr.height - 52) top = Math.max(8, b.t * z + S.panY - 84); // no room below: put it above
    const left = clamp(cx, 190, vr.width - 190);
    const grp = selectedGroup();
    const allLocked = sel.every((i) => i.locked), allHidden = sel.every((i) => !i.visible);
    const t = (cmd, ic, title, cls = '') => `<button data-cmd="${cmd}" class="${cls}" title="${title}">${icon(ic, 16)}</button>`;
    const vids = sel.filter((i) => i.type === 'video');
    return `<div class="seltools" style="left:${left}px;top:${top}px">
      ${t('front', 'front', 'Bring to front (Ctrl+])')}${t('forward', 'chevronUp', 'Bring forward (])')}
      ${t('backward', 'chevronDown', 'Send backward ([)')}${t('back', 'back', 'Send to back (Ctrl+[)')}<i class="sep"></i>
      ${t('duplicate', 'copy', 'Duplicate (Ctrl+D)')}
      ${sel.length > 1 && !grp ? t('group', 'group', 'Group (Ctrl+G)') : ''}${grp ? t('ungroup', 'ungroup', 'Ungroup (Ctrl+Shift+G)') : ''}
      ${vids.length ? t('vplay', 'play', `Play ${vids.length > 1 ? `all ${vids.length} videos` : 'video'} from the start (also on stream)`, vids.every((v) => v.playing === false) ? '' : 'on') : ''}
      ${vids.length ? t('vstop', 'stop', `Stop ${vids.length > 1 ? `all ${vids.length} videos` : 'video'} (also on stream)`, vids.every((v) => v.playing === false) ? 'active' : '') : ''}
      ${vids.length ? t('mute', vids.every((v) => v.muted) ? 'mute' : 'volume', 'Mute / unmute on stream', vids.every((v) => v.muted) ? '' : 'on') : ''}
      ${t('lock', allLocked ? 'lock' : 'unlock', allLocked ? 'Unlock (L)' : 'Lock (L)', allLocked ? 'active' : '')}
      ${t('hide', allHidden ? 'eyeoff' : 'eye', allHidden ? 'Show on stream' : 'Hide from stream', allHidden ? 'active' : '')}<i class="sep"></i>
      ${t('delete', 'trash', 'Delete (Del)', 'danger')}
    </div>`;
  }
  // Act on pointerdown: the overlay is redrawn on hover, which could swallow a click.
  ui.addEventListener('pointerdown', (e) => {
    if (e.button === 0 && zonePointerDown(e)) return;
    const tag = e.button === 0 && e.target.closest('.group-tag');
    if (tag) {
      e.stopPropagation();
      e.preventDefault();
      hideMenus();
      S.enteredGroup = null;
      setSel(groupMembers(tag.dataset.group).map((i) => i.id));
      startMove(toWorld(e.clientX, e.clientY), e);
      return;
    }
    if (!e.target.closest('.seltools')) return;
    e.stopPropagation();
    e.preventDefault();
    const b = e.target.closest('[data-cmd]');
    if (b && e.button === 0) runCmd(b.dataset.cmd);
  });

  viewport.addEventListener('pointerdown', (e) => {
    hideMenus();
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const w = toWorld(e.clientX, e.clientY);

    if (e.button === 1 || e.button === 2 || (e.button === 0 && S.space)) {
      S.drag = { kind: 'pan', sx: e.clientX, sy: e.clientY, panX: S.panX, panY: S.panY, button: e.button, moved: false };
      viewport.setPointerCapture(e.pointerId);
      viewport.classList.add('panning');
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;
    if (S.drawMode) { startStroke(w, e); return; }

    const handle = e.target.closest('[data-h]');
    if (handle) { const before = snap(); if (stopBounce(selItems())) S.bounceBefore = before; }
    if (handle && S.sel.length === 1) { startTransform(handle.dataset.h, selItems()[0], w, e); return; }
    if (handle && S.sel.length > 1) { startGroupTransform(handle.dataset.h, w, e); return; }

    if (!e.shiftKey && selItems().some((it) => !held(it) && pointInItem(V(it), w))) { startMove(w, e); return; }

    const hit = hitTest(e.clientX, e.clientY);
    if (hit) {
      if (e.shiftKey) {
        const ids = expandGroups([hit.id]);
        const allIn = ids.every((id) => S.sel.includes(id));
        setSel(allIn ? S.sel.filter((id) => !ids.includes(id)) : [...new Set([...S.sel, ...ids])]);
        return;
      }
      setSel(hit.groupId && hit.groupId === S.enteredGroup ? [hit.id] : (S.enteredGroup = null, expandGroups([hit.id])));
      startMove(w, e);
      return;
    }
    S.enteredGroup = null;
    S.drag = { kind: 'marquee', x0: w.x, y0: w.y, x1: w.x, y1: w.y, base: e.shiftKey ? [...S.sel] : [] };
    if (!e.shiftKey) setSel([]);
    viewport.setPointerCapture(e.pointerId);
  });

  function startMove(w, e) {
    const before = snap();
    if (e.altKey && S.perm !== 'run') duplicateSelection(0, false); // Alt-drag = drag a copy
    const items = selItems().filter((i) => !held(i));
    if (!items.length) return;
    S.drag = { kind: 'move', start: w, before, orig: items.map((i) => ({ id: i.id, x: i.x, y: i.y })), moved: false };
    viewport.setPointerCapture(e.pointerId);
  }

  function startTransform(h, it, w, e) {
    S.bounceBefore = null;
    const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
    if (h === 'rot') {
      S.drag = { kind: 'rotate', id: it.id, before: S.bounceBefore || snap(), cx, cy, a0: Math.atan2(w.y - cy, w.x - cx), rot0: it.rotation };
    } else {
      const sx = h.includes('e') ? 1 : h.includes('w') ? -1 : 0;
      const sy = h.includes('s') ? 1 : h.includes('n') ? -1 : 0;
      const rad = (it.rotation * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
      const ax = (-sx * it.w) / 2, ay = (-sy * it.h) / 2;
      S.drag = {
        kind: 'resize', id: it.id, before: S.bounceBefore || snap(), sx, sy, cos, sin, w0: it.w, h0: it.h, font0: it.fontSize,
        anchor: { x: cx + ax * cos - ay * sin, y: cy + ax * sin + ay * cos },
      };
    }
    viewport.setPointerCapture(e.pointerId);
  }

  // Resize / rotate several items (a group or multi-selection) around their shared bounding box.
  function startGroupTransform(h, w, e) {
    S.bounceBefore = null;
    const items = selItems().filter((i) => !held(i));
    if (!items.length) return;
    const b = bounds(items);
    const orig = items.map((i) => JSON.parse(JSON.stringify(i)));
    const d = { kind: 'gtransform', h, before: S.bounceBefore || snap(), orig, b, cx: (b.l + b.r) / 2, cy: (b.t + b.b) / 2 };
    if (h === 'rot') d.a0 = Math.atan2(w.y - d.cy, w.x - d.cx);
    else {
      d.sx = h.includes('e') ? 1 : h.includes('w') ? -1 : 0;
      d.sy = h.includes('s') ? 1 : h.includes('n') ? -1 : 0;
      d.ax = d.sx === 1 ? b.l : d.sx === -1 ? b.r : d.cx;
      d.ay = d.sy === 1 ? b.t : d.sy === -1 ? b.b : d.cy;
    }
    S.drag = d;
    viewport.setPointerCapture(e.pointerId);
  }
  const SCALE_KEYS = { text: ['fontSize', 'strokeWidth', 'padding', 'radius', 'shadowBlur', 'letterSpacing'], shape: ['borderWidth', 'radius'], image: ['radius'], video: ['radius'] };
  function groupTransformMove(d, w, e) {
    const byOrig = new Map(d.orig.map((o) => [o.id, o]));
    const items = selItems().filter((i) => byOrig.has(i.id));
    if (d.h === 'rot') {
      let delta = ((Math.atan2(w.y - d.cy, w.x - d.cx) - d.a0) * 180) / Math.PI;
      if (e.shiftKey) delta = Math.round(delta / 15) * 15;
      const rad = (delta * Math.PI) / 180, cos = Math.cos(rad), sin = Math.sin(rad);
      for (const it of items) {
        const o = byOrig.get(it.id);
        const ox = o.x + o.w / 2 - d.cx, oy = o.y + o.h / 2 - d.cy;
        const ncx = d.cx + ox * cos - oy * sin, ncy = d.cy + ox * sin + oy * cos;
        it.x = Math.round(ncx - o.w / 2); it.y = Math.round(ncy - o.h / 2);
        let r = o.rotation + delta;
        r = ((((r + 180) % 360) + 360) % 360) - 180;
        it.rotation = Math.round(r * 10) / 10;
      }
      d.label = `${Math.round(delta * 10) / 10}°`;
      return;
    }
    const W0 = d.b.r - d.b.l, H0 = d.b.b - d.b.t;
    let fx = d.sx ? ((w.x - d.ax) * d.sx) / W0 : 1, fy = d.sy ? ((w.y - d.ay) * d.sy) / H0 : 1;
    if (d.sx && d.sy && !e.shiftKey) { const f = (fx * W0 * W0 + fy * H0 * H0) / (W0 * W0 + H0 * H0); fx = fy = f; }
    fx = Math.max(0.01, fx); fy = Math.max(0.01, fy);
    const fs = Math.sqrt(fx * fy);
    for (const it of items) {
      const o = byOrig.get(it.id);
      const ncx = d.ax + (o.x + o.w / 2 - d.ax) * fx, ncy = d.ay + (o.y + o.h / 2 - d.ay) * fy;
      it.w = Math.max(1, Math.round(o.w * fx)); it.h = Math.max(1, Math.round(o.h * fy));
      it.x = Math.round(ncx - it.w / 2); it.y = Math.round(ncy - it.h / 2);
      for (const k of it.widget === 'timer' ? ['fontSize'] : SCALE_KEYS[it.type] || []) if (typeof o[k] === 'number') it[k] = Math.round(o[k] * fs * 10) / 10;
    }
    d.label = `${Math.round(W0 * fx)} × ${Math.round(H0 * fy)}`;
  }

  viewport.addEventListener('pointermove', (e) => {
    const w = toWorld(e.clientX, e.clientY);
    const inStage = w.x >= 0 && w.y >= 0 && w.x <= stageW() && w.y <= stageH();
    sendCursor(w);
    $('#status-pos').textContent = `${Math.round(w.x)}, ${Math.round(w.y)}${inStage ? '' : ' · outside stream'}`;
    const d = S.drag;
    if (!d && S.drawMode && (e.buttons & 1) && lastDrawEnd && lastDrawEnd.cut && performance.now() - lastDrawEnd.t < 1500) {
      // Still holding the button, but the line was ended (the browser cancelled the pointer): carry on from where it stopped.
      const from = lastDrawEnd;
      lastDrawEnd = null;
      startStroke(from, e);
      strokeMove(S.drag, w, e);
      return;
    }
    if (!d) {
      if (e.target.closest('.seltools')) return;
      const h = S.space ? null : hitTest(e.clientX, e.clientY);
      const id = h ? h.id : null;
      if (id !== S.hover) { S.hover = id; renderUI(); }
      return;
    }
    const vr = viewport.getBoundingClientRect();
    d.lx = e.clientX - vr.left;
    d.ly = e.clientY - vr.top;
    if (d.kind === 'zmove' || d.kind === 'zresize') { zoneDragMove(d, w); return; }
    if (d.kind === 'draw') { strokeMove(d, w, e); return; }

    if (d.kind === 'pan') {
      const dx = e.clientX - d.sx, dy = e.clientY - d.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) d.moved = true;
      S.panX = d.panX + dx;
      S.panY = d.panY + dy;
      applyView();
      return;
    }
    if (d.kind === 'gtransform') {
      groupTransformMove(d, w, e);
      liveRefresh();
      sendLive();
      return;
    }
    if (d.kind === 'marquee') {
      d.x1 = w.x; d.y1 = w.y;
      const l = Math.min(d.x0, d.x1), r = Math.max(d.x0, d.x1), t = Math.min(d.y0, d.y1), b = Math.max(d.y0, d.y1);
      const hits = S.scene.items.filter((it) => {
        if (it.locked) return false;
        const a = aabb(it);
        return a.r >= l && a.l <= r && a.b >= t && a.t <= b;
      }).map((i) => i.id);
      S.sel = [...new Set([...d.base, ...expandGroups(hits)])];
      renderUI();
      return;
    }
    if (d.kind === 'move') {
      let dx = w.x - d.start.x, dy = w.y - d.start.y;
      if (!d.moved && Math.hypot(dx, dy) * S.zoom < 3) return;
      if (!d.moved) {
        const mine = d.orig.map((o) => byId(o.id)).filter(Boolean);
        const was = new Map(mine.map((i) => [i.id, { x: i.x, y: i.y }]));
        if (stopBounce(mine)) for (const o of d.orig) { const it = byId(o.id), p = was.get(o.id); if (it && p) { o.x += it.x - p.x; o.y += it.y - p.y; } }
      }
      d.moved = true;
      if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
      d.guides = [];
      if (!e.ctrlKey && !e.metaKey) {
        const sn = computeSnap(d, dx, dy);
        dx += sn.dx; dy += sn.dy; d.guides = sn.guides;
      }
      for (const o of d.orig) { const it = byId(o.id); if (it) { it.x = Math.round(o.x + dx); it.y = Math.round(o.y + dy); } }
      const first = byId(d.orig[0].id);
      d.label = d.orig.length === 1 ? `X ${first.x}  Y ${first.y}` : `Δ ${Math.round(dx)}, ${Math.round(dy)}`;
      liveRefresh();
      sendLive();
      return;
    }
    if (d.kind === 'resize') {
      const it = byId(d.id);
      if (!it) return;
      const vx = w.x - d.anchor.x, vy = w.y - d.anchor.y;
      const lx = vx * d.cos + vy * d.sin, ly = -vx * d.sin + vy * d.cos;
      let nw = d.sx ? lx * d.sx : d.w0, nh = d.sy ? ly * d.sy : d.h0;
      const media = it.type === 'image' || it.type === 'video';
      if (d.sx && d.sy && media !== e.shiftKey) {
        // Project the pointer onto the box diagonal so the corner follows the mouse naturally.
        const s = (nw * d.w0 + nh * d.h0) / (d.w0 * d.w0 + d.h0 * d.h0);
        nw = d.w0 * s; nh = d.h0 * s;
      }
      nw = Math.max(2, Math.round(nw));
      nh = Math.max(2, Math.round(nh));
      const hx = (d.sx * nw) / 2, hy = (d.sy * nh) / 2;
      const cx = d.anchor.x + hx * d.cos - hy * d.sin, cy = d.anchor.y + hx * d.sin + hy * d.cos;
      it.w = nw; it.h = nh;
      // A timer is just its numbers: they grow and shrink with the box.
      if (it.widget === 'timer' && d.font0) it.fontSize = clamp(Math.round(d.font0 * (d.sy ? nh / d.h0 : nw / d.w0)), 6, 1000);
      it.x = Math.round(cx - nw / 2);
      it.y = Math.round(cy - nh / 2);
      d.label = `${nw} × ${nh}`;
      liveRefresh();
      sendLive();
      return;
    }
    if (d.kind === 'rotate') {
      const it = byId(d.id);
      if (!it) return;
      let rot = d.rot0 + ((Math.atan2(w.y - d.cy, w.x - d.cx) - d.a0) * 180) / Math.PI;
      rot = ((((rot + 180) % 360) + 360) % 360) - 180;
      if (e.shiftKey) rot = Math.round(rot / 15) * 15;
      else { const near = Math.round(rot / 90) * 90; if (Math.abs(rot - near) < 2.5) rot = near; }
      if (rot === -180) rot = 180;
      it.rotation = Math.round(rot * 10) / 10;
      d.label = `${it.rotation}°`;
      liveRefresh();
      sendLive();
    }
  });

  function endDrag(e) {
    const d = S.drag;
    if (!d) return;
    if (d.kind === 'draw') {
      if (e && e.pointerId !== d.pid) return; // another pen/touch/palm: not the hand that draws
      flushStroke(d);
      lastDrawEnd = { x: d.st.p[d.st.p.length - 2], y: d.st.p[d.st.p.length - 1], t: performance.now(), cut: !e || e.type !== 'pointerup' };
    }
    S.drag = null;
    try { viewport.releasePointerCapture(e.pointerId); } catch { /* not captured */ }
    if (d.kind === 'pan') {
      viewport.classList.remove('panning');
      if (d.button === 2 && !d.moved && e.type === 'pointerup') {
        const hit = hitTest(e.clientX, e.clientY);
        if (hit && !S.sel.includes(hit.id)) setSel([hit.id]);
        if (!hit) setSel([]);
        showContextMenu(e.clientX, e.clientY);
      }
      return;
    }
    if (d.kind === 'marquee') { setSel(S.sel); return; }
    if (snap() !== d.before) { pushHistory(d.before); save(); }
   
    renderProps();
    renderUI();
  }
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('contextmenu', (e) => e.preventDefault());
  // No browser right-click menu anywhere in the editor (it popped up over pictures, panels and the canvas edges).
  // Text fields keep theirs, for copy and paste.
  document.addEventListener('contextmenu', (e) => {
    if (!e.target.closest || !e.target.closest('input, textarea, [contenteditable="true"], [contenteditable=""]')) e.preventDefault();
  });
  viewport.addEventListener('pointerleave', () => {
    wsSend({ type: 'cursor', gone: true });
    if (S.hover && !S.drag) { S.hover = null; renderUI(); }
  });
  viewport.addEventListener('dblclick', (e) => {
    const it = hitTest(e.clientX, e.clientY);
    // Double-click a grouped item to work on it alone; the group stays "entered" until you click elsewhere.
    if (it && it.groupId && S.enteredGroup !== it.groupId) {
      S.enteredGroup = it.groupId;
      setSel([it.id]);
      return;
    }
    if (it && it.type === 'text') { setSel([it.id]); const ta = $('#props textarea'); if (ta) { ta.focus(); ta.select(); } }
    if (it && it.type === 'web') { setSel([it.id]); const u = $('#props input[data-key=url]'); if (u) u.focus(); }
  });

  // Snap moving selection to stage edges/center and to other items.
  function computeSnap(d, dx, dy) {
    const th = 7 / S.zoom;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    const moving = new Set(d.orig.map((o) => o.id));
    for (const o of d.orig) {
      const it = byId(o.id);
      const a = aabb({ ...it, x: o.x + dx, y: o.y + dy });
      l = Math.min(l, a.l); t = Math.min(t, a.t); r = Math.max(r, a.r); b = Math.max(b, a.b);
    }
    const xs = [0, stageW() / 2, stageW()], ys = [0, stageH() / 2, stageH()];
    for (const it of S.scene.items) {
      if (moving.has(it.id) || !it.visible) continue;
      const a = aabb(it);
      xs.push(a.l, (a.l + a.r) / 2, a.r);
      ys.push(a.t, (a.t + a.b) / 2, a.b);
    }
    const best = (vals, targets) => {
      let bd = Infinity, bt = null;
      for (const v of vals) for (const t2 of targets) { const dd = t2 - v; if (Math.abs(dd) < Math.abs(bd) && Math.abs(dd) <= th) { bd = dd; bt = t2; } }
      return bt === null ? null : { d: bd, v: bt };
    };
    const sx = best([l, (l + r) / 2, r], xs), sy = best([t, (t + b) / 2, b], ys);
    const guides = [];
    if (sx) guides.push({ axis: 'x', v: sx.v });
    if (sy) guides.push({ axis: 'y', v: sy.v });
    return { dx: sx ? sx.d : 0, dy: sy ? sy.d : 0, guides };
  }

  const zoomStep = () => clamp(Number(localStorage.getItem('sc-zoom-step')) || 10, 2, 50); // % per wheel notch, per person
  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const r = viewport.getBoundingClientRect();
    const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
    if (e.shiftKey && !e.ctrlKey) { S.panX -= dy; applyView(); return; }
    // A mouse wheel notch is one even step, 10% unless you set it in Settings → Mouse and zoom (browsers and Windows scaling send 100, 120, 150… per notch).
    // Touchpads send many small amounts: those zoom smoothly, and a pinch (Ctrl) faster.
    const notch = !e.ctrlKey && Math.abs(dy) >= 40 && Number.isInteger(dy);
    const factor = notch ? Math.pow(1 + zoomStep() / 100, -Math.sign(dy) * Math.max(1, Math.round(Math.abs(dy) / 120))) : Math.pow(2, -dy * (e.ctrlKey ? 0.01 : 0.0025));
    zoomAt(e.clientX - r.left, e.clientY - r.top, factor);
  }, { passive: false });

  // ------------------------------------------------------------------ commands
  function newItem(fields) {
    return { id: rid(), x: 0, y: 0, w: 100, h: 100, rotation: 0, opacity: 1, visible: true, locked: false, flipX: false, flipY: false, fx: 'none', fxSpeed: 1, fxHue: true, cornerMode: 'both', cornerLuck: 'some', showIn: 'none', showOut: 'none', showTime: 0.6, ...fields };
  }
  function addItem(it, zone) {
    mutate(() => S.scene.items.push(it));
    setSel([it.id]);
    announcePlacement([it], zone);
  }
  let lastPlacedZone = null;
  // ------------------------------------------------------------------ zones
  // Labelled areas of the canvas for organising (the frame never shows on stream). A zone can be its own OBS overlay:
  // what is in it then shows only there. The "new media" zone (inbox)
  // receives everything you import or create, so nothing lands on the stream by accident.
  const zonesEl = $('#zones');
  const ZONE_COLORS = ['#3ddc97', '#4fa3ff', '#ffb547', '#ff4fa3', '#a970ff', '#2dd4bf', '#ff7a45'];
  const zones = () => (S.scene.zones = S.scene.zones || []);
  const zoneById = (id) => zones().find((z) => z.id === id);
  const inboxZone = () => zones().find((z) => z.inbox);
  const zoneRect = (z) => ({ l: z.x, t: z.y, r: z.x + z.w, b: z.y + z.h });
  const rectsOverlap = (a, b) => a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t;
  const zoneOnStream = (z) => rectsOverlap(zoneRect(z), { l: 0, t: 0, r: stageW(), b: stageH() });

  function renderZones() {
    zonesEl.innerHTML = zones().map((z) => `<div class="zone ${z.inbox ? 'inbox' : ''} ${S.zoneSel === z.id ? 'sel' : ''} ${z.inbox && zoneOnStream(z) ? 'danger' : ''}"
      style="left:${z.x}px;top:${z.y}px;width:${z.w}px;height:${z.h}px;--zc:${z.color}"></div>`).join('');
  }
  // Screen-space parts: name tags (drag to move the zone) and resize handles of the selected zone.
  function zoneOverlay() {
    const zm = S.zoom, px = S.panX, py = S.panY;
    let html = '';
    for (const z of zones()) {
      const sx = z.x * zm + px, sy = z.y * zm + py, sw = z.w * zm, sh = z.h * zm;
      const danger = z.inbox && zoneOnStream(z);
      html += `<div class="zone-label ${S.zoneSel === z.id ? 'sel' : ''} ${danger ? 'danger' : ''}" data-zone="${z.id}" style="left:${sx}px;top:${sy}px;--zc:${z.color}"
        title="${z.locked ? 'Locked: click for its settings (unlock there or with L)' : `Drag to move this zone${z.carry ? ' and everything in it' : ''}. Click for its settings.`}">${icon(z.locked ? 'lock' : z.inbox ? 'inbox' : 'folder', 12)}<span>${esc(z.name)}</span>
        ${z.inbox ? '<em>new items</em>' : ''}${z.overlay ? '<em title="Has its own OBS overlay">OBS</em>' : z.tree && byId(z.tree) ? '<em title="What is in here shows together with the tree">goes with the tree</em>' : ''}${danger ? '<b>overlaps stream</b>' : ''}${videosInZone(z).length ? `<span class="zone-media">${zoneMediaButtons(z, true)}</span>` : ''}</div>`;
      if (S.zoneSel === z.id && !(S.drag && S.drag.kind === 'zmove')) {
        // A locked zone gets a plain frame: no handles to resize it.
        html += `<div class="zone-frame ${z.locked ? 'locked' : ''}" style="left:${sx}px;top:${sy}px;width:${sw}px;height:${sh}px">` + (held(z) ? '' :
          Object.entries(HANDLES).map(([h, [lx, ly]]) => `<div class="handle" data-zh="${h}" style="left:${lx}%;top:${ly}%;cursor:${CURSORS[(HANDLE_ANGLE[h] % 180) / 45]}"></div>`).join('')) + '</div>';
      }
    }
    return html;
  }
  function selectZone(id) {
    S.sel = [];
    S.enteredGroup = null;
    S.zoneSel = id;
    renderZones();
    renderProps();
    renderUI();
  }
  // Pointer down on a zone tag or handle (from the screen-space overlay).
  function zonePointerDown(e) {
    const mediaBtn = e.target.closest('.zone-label [data-zmedia]');
    if (mediaBtn) {
      e.stopPropagation();
      e.preventDefault();
      const zz = zoneById(mediaBtn.closest('.zone-label').dataset.zone);
      if (zz) zoneMedia(zz, mediaBtn.dataset.zmedia);
      return true;
    }
    const label = e.target.closest('.zone-label'), handle = e.target.closest('[data-zh]');
    if (!label && !handle) return false;
    e.stopPropagation();
    e.preventDefault();
    hideMenus();
    const w = toWorld(e.clientX, e.clientY);
    const z = zoneById(label ? label.dataset.zone : S.zoneSel);
    if (!z) return true;
    const wasSelected = S.zoneSel === z.id;
    if (!wasSelected) selectZone(z.id);
    if (held(z)) {
      // Locked: clicking selects it (to unlock in its settings), but it never moves or resizes.
      if (wasSelected && z.locked) toast('This zone is locked. Unlock it in its settings or press L.', 'info', 2500);
      return true;
    }
    const before = snap();
    if (handle) {
      S.drag = { kind: 'zresize', id: z.id, h: handle.dataset.zh, z0: { ...z }, before };
    } else {
      // Carry along everything whose centre sits inside the zone.
      const carried = z.carry ? S.scene.items.filter((it) => !it.locked && it.x + it.w / 2 >= z.x && it.x + it.w / 2 <= z.x + z.w
        && it.y + it.h / 2 >= z.y && it.y + it.h / 2 <= z.y + z.h).map((it) => ({ id: it.id, x: it.x, y: it.y })) : [];
      S.drag = { kind: 'zmove', id: z.id, start: w, z0: { ...z }, carried, before, moved: false };
    }
    viewport.setPointerCapture(e.pointerId);
    return true;
  }
  function zoneDragMove(d, w) {
    const z = zoneById(d.id);
    if (!z) return;
    if (d.kind === 'zmove') {
      const dx = Math.round(w.x - d.start.x), dy = Math.round(w.y - d.start.y);
      if (!d.moved && Math.hypot(dx, dy) * S.zoom < 3) return;
      d.moved = true;
      z.x = d.z0.x + dx; z.y = d.z0.y + dy;
      for (const o of d.carried) { const it = byId(o.id); if (it) { it.x = o.x + dx; it.y = o.y + dy; } }
      d.label = `${z.name}  X ${z.x}  Y ${z.y}${d.carried.length ? `  · ${d.carried.length} item${d.carried.length > 1 ? 's' : ''}` : ''}`;
      renderer.render(S.scene.items);
    } else {
      let { x: l, y: t } = d.z0, r = d.z0.x + d.z0.w, b = d.z0.y + d.z0.h;
      const min = 50;
      if (d.h.includes('e')) r = Math.max(l + min, Math.round(w.x));
      if (d.h.includes('w')) l = Math.min(r - min, Math.round(w.x));
      if (d.h.includes('s')) b = Math.max(t + min, Math.round(w.y));
      if (d.h.includes('n')) t = Math.min(b - min, Math.round(w.y));
      Object.assign(z, { x: l, y: t, w: r - l, h: b - t });
      d.label = `${z.w} × ${z.h}`;
    }
    renderZones();
    renderUI();
    updatePropValues();
    sendLive();
  }
  function addZone(at) {
    const vr = viewport.getBoundingClientRect();
    const w = Math.round(Math.max(300, (vr.width / S.zoom) * 0.3)), h = Math.round(w * 0.6);
    const c = at || viewCenterWorld();
    const n = zones().length + 1;
    const z = { id: rid(), name: `Zone ${n}`, x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2), w, h,
      color: ZONE_COLORS[n % ZONE_COLORS.length], inbox: false, catchDrops: true, carry: true };
    mutate(() => zones().push(z));
    selectZone(z.id);
  }
  // A zone around a bauble tree: your own things in it show together with the tree. Once there, the button selects it.
  function treeZone(it) {
    let z = zones().find((q) => q.tree === it.id);
    if (!z) {
      const a = aabb(it), m = Math.round(Math.max(40, Math.max(it.w, it.h) * 0.1));
      z = { id: rid(), name: `${it.name} zone`.slice(0, 60), x: Math.round(a.l - m), y: Math.round(a.t - m), w: Math.round(a.r - a.l + 2 * m), h: Math.round(a.b - a.t + 2 * m),
        color: '#3ddc97', inbox: false, catchDrops: true, carry: true, overlay: false, tree: it.id };
      mutate(() => zones().push(z));
    }
    selectZone(z.id);
  }
  // ---- media in a zone: everything whose centre sits inside it
  const itemsInZone = (z) => S.scene.items.filter((it) => it.x + it.w / 2 >= z.x && it.x + it.w / 2 <= z.x + z.w
    && it.y + it.h / 2 >= z.y && it.y + it.h / 2 <= z.y + z.h);
  const videosInZone = (z) => itemsInZone(z).filter((it) => it.type === 'video');
  // Play: start every video from the beginning. Stop: pause them at the start. Mute: toggle sound on stream.
  function zoneMedia(z, action) {
    const vids = videosInZone(z);
    if (!vids.length) { toast(`There are no videos in “${z.name}”.`, 'info', 2500); return; }
    const allMuted = vids.every((v) => v.muted);
    mutate(() => {
      for (const v of vids) {
        if (action === 'play') { v.playing = true; v.playToken = Date.now(); }
        if (action === 'stop') v.playing = false;
        if (action === 'mute') { v.muted = !allMuted; if (!v.muted && !v.volume) v.volume = 1; }
      }
    });
    const n = `${vids.length} video${vids.length > 1 ? 's' : ''}`;
    const msg = { play: `Started ${n} in “${z.name}”`, stop: `Stopped ${n} in “${z.name}”`,
      mute: allMuted ? `Unmuted ${n} in “${z.name}” on stream` : `Muted ${n} in “${z.name}” on stream` }[action];
    toast(msg, 'ok', 2000);
  }
  function zoneMediaButtons(z, small) {
    const vids = videosInZone(z);
    if (!vids.length) return '';
    const allMuted = vids.every((v) => v.muted), allStopped = vids.every((v) => v.playing === false);
    const b = (act, ic, title, cls = '') => `<button type="button" data-zmedia="${act}" class="${cls}" title="${title}">${icon(ic, small ? 11 : 15)}${small ? '' : `<span>${title.split(' (')[0]}</span>`}</button>`;
    return b('play', 'play', `Play all ${vids.length} video${vids.length > 1 ? 's' : ''} from the start`, allStopped ? '' : 'on')
      + b('stop', 'stop', 'Stop all (rewind to the start)', allStopped ? 'on' : '')
      + b('mute', allMuted ? 'mute' : 'volume', allMuted ? 'Unmute all on stream' : 'Mute all on stream', allMuted ? 'off' : '');
  }

  function deleteZone(id) {
    mutate(() => { S.scene.zones = zones().filter((z) => z.id !== id); });
    if (S.zoneSel === id) S.zoneSel = null;
    renderProps();
    renderUI();
    toast('Zone removed. Everything that was in it is still on the canvas.', 'info', 3000);
  }
  function setInbox(id) {
    mutate(() => { for (const z of zones()) { z.inbox = z.id === id ? !z.inbox : false; if (z.inbox) z.overlay = false; } });
  }

  // Where does a new w × h thing go? Into the new-media zone, packed next to what's already there.
  // Returns { x, y, w, h, zone } (w/h shrink to fit the zone if needed).
  function placeNew(w, h, at) {
    const z = inboxZone();
    if (!z || (at && !z.catchDrops)) return { ...placeAt(w, h, at), w, h, zone: null };
    const pad = Math.round(Math.max(16, Math.min(z.w, z.h) * 0.03));
    const s = Math.min(1, (z.w - 2 * pad) / w, (z.h - 2 * pad) / h);
    w = Math.max(2, Math.round(w * s)); h = Math.max(2, Math.round(h * s));
    const zr = zoneRect(z);
    const taken = S.scene.items.map(aabb).filter((a) => rectsOverlap(a, zr));
    const spots = [{ x: z.x + pad, y: z.y + pad }];
    for (const a of taken) spots.push({ x: a.r + pad, y: a.t }, { x: a.l, y: a.b + pad }, { x: z.x + pad, y: a.b + pad });
    spots.sort((p, q) => p.y - q.y || p.x - q.x);
    for (const p of spots) {
      const r = { l: p.x, t: p.y, r: p.x + w, b: p.y + h };
      if (r.l < z.x + pad - 0.5 || r.t < z.y + pad - 0.5 || r.r > zr.r - pad + 0.5 || r.b > zr.b - pad + 0.5) continue;
      if (taken.some((a) => rectsOverlap(a, r))) continue;
      return { x: Math.round(p.x), y: Math.round(p.y), w, h, zone: z };
    }
    // Zone is full: stack them slightly offset in its corner.
    const k = taken.length % 12;
    return { x: Math.round(z.x + pad + k * 24), y: Math.round(z.y + pad + k * 24), w, h, zone: z };
  }
  // New items that landed in a zone overlapping the stream are hidden from stream, never shown by accident.
  const placedVisible = (p) => !(p.zone && zoneOnStream(p.zone));
  // Tell people where new things went (and offer to look) if that spot isn't on screen.
  function announcePlacement(items, zone) {
    if (!zone || !items.length) return;
    if (items.some((it) => !it.visible)) {
      toast(`“${zone.name}” overlaps the stream, so the new item${items.length > 1 ? 's were' : ' was'} added hidden from stream. Move the zone off the stream frame to avoid this.`, 'warn', 7000);
    }
    const vr = viewport.getBoundingClientRect();
    const tl = toWorld(vr.left, vr.top), br = toWorld(vr.right, vr.bottom);
    const b = bounds(items);
    if (b.l >= tl.x && b.r <= br.x && b.t >= tl.y && b.b <= br.y) return; // already in view
    const el = document.createElement('div');
    el.className = 'toast ok';
    el.innerHTML = `<div class="msg" style="display:flex;align-items:center;gap:10px"><span>Added to “${esc(zone.name)}”</span><button class="btn small" style="margin-left:auto">Show</button></div>`;
    $('#toasts').appendChild(el);
    const timer = setTimeout(() => el.remove(), 6000);
    el.querySelector('button').addEventListener('click', () => {
      clearTimeout(timer);
      el.remove();
      const r = zoneRect(zone);
      fitRect(r.l, r.t, r.r, r.b);
    });
  }

  // Zone settings in the inspector.
  function renderZoneProps(el) {
    const z = zoneById(S.zoneSel);
    if (!z) { S.zoneSel = null; return false; }
    $('#props-title').textContent = z.name;
    const zt = z.tree && byId(z.tree); // the zone of a bauble tree
    const danger = z.inbox && zoneOnStream(z);
    el.innerHTML = `
      ${danger ? `<p class="note-chip warn">${icon('eyeoff', 13)}<span>This zone overlaps the stream frame. New items still land here, but hidden from stream until you show them.</span></p>` : ''}
      ${z.locked ? `<p class="note-chip warn">${icon('lock', 13)}<span>Locked: can't be moved or resized.</span><button class="btn" data-zcmd="lock">${icon('unlock', 13)}<span>Unlock</span></button></p>` : ''}
      <label class="row"><span>Name</span><input type="text" data-zkey="name" maxlength="60"></label>
      <label class="row"><span>Colour</span><input type="color" data-zkey="color"></label>
      <div class="subhead" data-sec="place">Position and size</div>
      <div class="grid2">${['x', 'y', 'w', 'h'].map((k) => `<label class="num"><b>${k.toUpperCase()}</b><input type="number" data-zkey="${k}" ${z.locked ? 'disabled' : ''}></label>`).join('')}</div>
      <div class="subhead" data-sec="zone">What it does</div>
      ${zt ? '' : '<label class="row check"><input type="checkbox" data-zkey="inbox"> <span><b>New media zone</b>: everything imported or created goes here</span></label>'}
      ${z.inbox ? '<label class="row check"><input type="checkbox" data-zkey="catchDrops"> Also catch files dropped anywhere on the canvas</label>' : ''}
      <label class="row check"><input type="checkbox" data-zkey="carry"> Moving the zone moves what's inside it</label>
      <p class="tip">The zone's frame and name are only visible here in the editor, never on stream. Drag the name tag to move a zone.</p>
      ${z.inbox ? '' : zt ? `<div class="subhead" data-sec="zobs">In OBS</div>
      <p class="pp-sum">What's in this zone shows together with “${esc(zt.name)}”: ${zt.ownLayer !== false ? 'on the tree layer, behind you' : 'in your normal overlay'}. To have it on top of the tree, bring it to the front.</p>`
      : `<div class="subhead" data-sec="zobs">In OBS</div>
      <label class="row check"><input type="checkbox" data-zkey="overlay"> Its own overlay</label>
      ${z.overlay ? `${isOwner() ? `<div class="btnrow"><a class="btn small primary zone-obs" draggable="true" href="#" title="Drag me into OBS">${icon('obs', 14)}<span>Drag zone into OBS</span></a><button class="btn small" data-zcmd="link">Copy link</button></div>` : ''}
      <p class="pp-sum"><span class="zone-size">${Math.round(z.w)} × ${Math.round(z.h)}</span> browser source. ${isOwner() ? 'What\'s in this zone shows there instead of in your normal overlay.' : 'Only the canvas owner can add it to OBS: they find the button and link here.'}</p>
      <p class="tip">What's in this zone shows in its own browser source and no longer in your normal overlay. If you resize the zone, set the new size in OBS too.</p>`
    : '<p class="tip">Gives this zone its own browser source in OBS, so you can place it anywhere, like behind your camera.</p>'}`}
      ${(() => { const vids = videosInZone(z); return vids.length ? `<div class="subhead">Media in this zone</div>
        <p class="tip" style="margin-top:2px">${vids.length} video${vids.length > 1 ? 's' : ''}. Mute changes the sound on stream.</p>
        <div class="btnrow zone-media-row">${zoneMediaButtons(z, false)}</div>` : ''; })()}
      <div class="btnrow pp-foot">
        <button class="btn" data-zcmd="show">${icon('fit', 15)}<span>Zoom to it</span></button>
        <button class="btn" data-zcmd="lock" title="Lock / unlock (L)">${icon(z.locked ? 'unlock' : 'lock', 15)}<span>${z.locked ? 'Unlock' : 'Lock'}</span></button>
        <span class="spacer"></span>
        <button class="btn danger" data-zcmd="delete" title="Delete this zone (what is in it stays)">${icon('trash', 15)}<span>Delete</span></button>
      </div>`;
    foldSections(el);
    updateZoneValues();
    return true;
  }
  function updateZoneValues() {
    const z = zoneById(S.zoneSel);
    if (!z) return;
    for (const inp of $$('#props [data-zkey]')) {
      if (inp === document.activeElement) continue;
      const k = inp.dataset.zkey;
      if (inp.type === 'checkbox') inp.checked = !!z[k]; else inp.value = z[k];
    }
    const size = $('#props .zone-size');
    if (size) size.textContent = `${Math.round(z.w)} × ${Math.round(z.h)}`;
  }
  $('#props').addEventListener('input', (e) => {
    const inp = e.target.closest('[data-zkey]');
    const z = inp && zoneById(S.zoneSel);
    if (!z || inp.type === 'checkbox') return;
    if (S.propBefore === null) S.propBefore = snap();
    const k = inp.dataset.zkey;
    if (k === 'name' || k === 'color') z[k] = inp.value;
    else { const n = Math.round(Number(inp.value)); if (!Number.isFinite(n)) return; z[k] = k === 'w' || k === 'h' ? Math.max(50, n) : n; }
    if (k === 'name') $('#props-title').textContent = z.name;
    renderZones();
    renderUI();
    sendLive();
  });
  $('#props').addEventListener('change', (e) => {
    const inp = e.target.closest('[data-zkey]');
    const z = inp && zoneById(S.zoneSel);
    if (!z) return;
    if (inp.type === 'checkbox') {
      const k = inp.dataset.zkey;
      if (k === 'inbox') setInbox(z.id);
      else mutate(() => { z[k] = inp.checked; });
      return;
    }
    commitProps();
    renderProps();
  });
  // A zone's own overlay: the overlay link with ?zone=<id> (plus name and size hints for dropping into OBS).
  function zoneLink(z, hints) {
    const u = new URL(overlayUrl());
    u.searchParams.set('zone', z.id);
    if (hints) { u.searchParams.set('layer-name', `Horizyx ${z.name}`); u.searchParams.set('layer-width', Math.round(z.w)); u.searchParams.set('layer-height', Math.round(z.h)); }
    return u.toString();
  }
  $('#props').addEventListener('dragstart', (e) => {
    const z = e.target.closest && e.target.closest('.zone-obs') && zoneById(S.zoneSel);
    if (!z) return;
    e.dataTransfer.setData('text/uri-list', zoneLink(z, true));
    e.dataTransfer.setData('text/plain', zoneLink(z, true));
    e.dataTransfer.effectAllowed = 'copyLink';
  });
  $('#props').addEventListener('click', (e) => {
    if (e.target.closest('.zone-obs')) { e.preventDefault(); toast('Drag this button into your OBS scene', 'info', 3500); return; }
    const m = e.target.closest('[data-zmedia]');
    if (m && zoneById(S.zoneSel)) { zoneMedia(zoneById(S.zoneSel), m.dataset.zmedia); return; }
    const b = e.target.closest('[data-zcmd]');
    const z = b && zoneById(S.zoneSel);
    if (!z) return;
    if (b.dataset.zcmd === 'delete') deleteZone(z.id);
    if (b.dataset.zcmd === 'lock') toggleZoneLock(z);
    if (b.dataset.zcmd === 'link') {
      navigator.clipboard.writeText(zoneLink(z)).then(() => toast(`Link copied. Add it in OBS as a browser source, ${Math.round(z.w)} × ${Math.round(z.h)}.`, 'ok', 3500), () => toast(zoneLink(z), 'info', 8000));
    }
    if (b.dataset.zcmd === 'show') { const r = zoneRect(z); fitRect(r.l, r.t, r.r, r.b); }
  });

  function placeAt(w, h, at) {
    const c = at || viewCenterWorld();
    return { x: Math.round(c.x - w / 2), y: Math.round(c.y - h / 2) };
  }
  function deleteSel() {
    if (!S.sel.length) return;
    const ids = new Set(S.sel);
    mutate(() => { S.scene.items = S.scene.items.filter((i) => !ids.has(i.id)); });
    setSel([]);
  }
  function duplicateSelection(offset = 24, record = true) {
    const sel = selItems();
    if (!sel.length) return;
    const run = () => {
      const ids = [];
      const newGid = groupCopier(sel);
      for (const it of sel) {
        const copy = { ...JSON.parse(JSON.stringify(it)), id: rid(), x: it.x + offset, y: it.y + offset, locked: false };
        if (it.groupId) copy.groupId = newGid(it.groupId);
        const idx = S.scene.items.indexOf(it);
        S.scene.items.splice(idx + 1 + ids.length, 0, copy);
        ids.push(copy.id);
      }
      S.sel = ids;
    };
    if (record) { mutate(run); setSel(S.sel); } else { run(); normalizeGroups(); renderer.render(S.scene.items); }
  }
  // "Group 1" → "Group 1 (2)", "Group 1 (3)"… so copies are easy to tell apart in Layers.
  function uniqueGroupName(name) {
    const base = String(name).replace(/ \(\d+\)$/, '');
    const taken = new Set(S.scene.groups.map((g) => g.name));
    if (!taken.has(base)) return base;
    let n = 2;
    while (taken.has(`${base} (${n})`)) n++;
    return `${base} (${n})`;
  }
  // Copying a whole group makes a new group; copying one member keeps the copy in the same group.
  function groupCopier(sel, groupsSource = S.scene.groups) {
    const map = new Map();
    return (gid) => {
      if (map.has(gid)) return map.get(gid);
      const whole = sel.filter((i) => i.groupId === gid).length >= groupMembers(gid).length || !groupById(gid);
      let out = gid;
      if (whole) {
        const src = groupsSource.find((g) => g.id === gid);
        out = rid();
        S.scene.groups.push({ id: out, name: uniqueGroupName(src ? src.name : 'Group'), collapsed: false });
      }
      map.set(gid, out);
      return out;
    };
  }
  function groupSel() {
    const sel = selItems();
    if (sel.length < 2) { toast('Select at least two items to group them', 'warn', 2500); return; }
    const gid = rid();
    const names = new Set(S.scene.groups.map((g) => g.name));
    let n = S.scene.groups.length + 1;
    while (names.has('Group ' + n)) n++;
    mutate(() => {
      S.scene.groups.push({ id: gid, name: 'Group ' + n, collapsed: false });
      for (const it of sel) it.groupId = gid;
    });
    S.enteredGroup = null;
    setSel(sel.map((i) => i.id));
  }
  function ungroupSel() {
    const gids = new Set(selItems().map((i) => i.groupId).filter(Boolean));
    if (!gids.size) return;
    mutate(() => { for (const it of S.scene.items) if (gids.has(it.groupId)) delete it.groupId; });
    setSel(S.sel);
  }
  // Pull items out of their group but keep them selected.
  function removeFromGroup() {
    const sel = selItems().filter((i) => i.groupId);
    if (!sel.length) return;
    mutate(() => sel.forEach((it) => { delete it.groupId; }));
    setSel(S.sel);
  }

  function reorder(mode) {
    const ids = new Set(S.sel);
    if (!ids.size) return;
    mutate(() => {
      const arr = S.scene.items;
      const picked = arr.filter((i) => ids.has(i.id)), rest = arr.filter((i) => !ids.has(i.id));
      if (mode === 'front') S.scene.items = [...rest, ...picked];
      else if (mode === 'back') S.scene.items = [...picked, ...rest];
      else if (mode === 'forward') {
        for (let i = arr.length - 2; i >= 0; i--) if (ids.has(arr[i].id) && !ids.has(arr[i + 1].id)) [arr[i], arr[i + 1]] = [arr[i + 1], arr[i]];
      } else if (mode === 'backward') {
        for (let i = 1; i < arr.length; i++) if (ids.has(arr[i].id) && !ids.has(arr[i - 1].id)) [arr[i], arr[i - 1]] = [arr[i - 1], arr[i]];
      }
    });
  }
  // Align selection: to the stage when one item is selected, to the selection bounds otherwise.
  function align(how) {
    const sel = selItems().filter((i) => !held(i));
    if (!sel.length) return;
    let L = 0, T = 0, R = stageW(), B = stageH();
    if (sel.length > 1) {
      L = Infinity; T = Infinity; R = -Infinity; B = -Infinity;
      for (const it of sel) { const a = aabb(it); L = Math.min(L, a.l); T = Math.min(T, a.t); R = Math.max(R, a.r); B = Math.max(B, a.b); }
    }
    mutate(() => {
      for (const it of sel) {
        const a = aabb(it), ox = it.x - a.l, oy = it.y - a.t, aw = a.r - a.l, ah = a.b - a.t;
        if (how === 'left') it.x = Math.round(L + ox);
        if (how === 'hcenter') it.x = Math.round((L + R) / 2 - aw / 2 + ox);
        if (how === 'right') it.x = Math.round(R - aw + ox);
        if (how === 'top') it.y = Math.round(T + oy);
        if (how === 'vmiddle') it.y = Math.round((T + B) / 2 - ah / 2 + oy);
        if (how === 'bottom') it.y = Math.round(B - ah + oy);
      }
    });
  }
  function centerOnStage() {
    mutate(() => { for (const it of selItems()) { it.x = Math.round((stageW() - it.w) / 2); it.y = Math.round((stageH() - it.h) / 2); } });
  }
  function fitToStage(fill) {
    mutate(() => {
      for (const it of selItems()) {
        if (fill) { it.x = 0; it.y = 0; it.w = stageW(); it.h = stageH(); it.rotation = 0; continue; }
        const s = Math.min(stageW() / it.w, stageH() / it.h);
        it.w = Math.round(it.w * s); it.h = Math.round(it.h * s);
        it.x = Math.round((stageW() - it.w) / 2); it.y = Math.round((stageH() - it.h) / 2);
        it.rotation = 0;
      }
    });
  }
  function naturalSize() {
    mutate(() => {
      for (const it of selItems()) {
        if (!it.natW || !it.natH) continue;
        const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
        it.w = it.natW; it.h = it.natH;
        it.x = Math.round(cx - it.w / 2); it.y = Math.round(cy - it.h / 2);
      }
    });
  }
  function toggleZoneLock(z) {
    mutate(() => { z.locked = !z.locked; });
    renderZones();
    renderProps();
    renderUI();
  }
  // Pin to top (or take it off): the whole group of anything selected.
  function togglePin() {
    const sel = selItems();
    if (!sel.length) return;
    const val = !sel.every((i) => i.pinned), gids = new Set(sel.map((i) => i.groupId).filter(Boolean));
    mutate(() => S.scene.items.forEach((it) => { if (S.sel.includes(it.id) || (it.groupId && gids.has(it.groupId))) it.pinned = val; }));
    toast(val ? 'Pinned to top: stays above everything, also what you add later.' : 'Unpinned: it is a normal layer again.');
  }
  function toggleFlag(key) {
    const sel = selItems();
    // L with a zone selected locks or unlocks the zone.
    if (!sel.length && key === 'locked' && S.zoneSel && zoneById(S.zoneSel)) { toggleZoneLock(zoneById(S.zoneSel)); return; }
    if (!sel.length) return;
    const val = !sel[0][key];
    mutate(() => sel.forEach((it) => { it[key] = val; }));
  }
  function nudge(dx, dy) {
    const sel = selItems().filter((i) => !held(i));
    if (!sel.length) return;
    mutate(() => sel.forEach((it) => { it.x += dx; it.y += dy; }));
  }

  // Clipboard for canvas items. It lives in localStorage, so it also works between editor tabs.
  // A marker also goes to the system clipboard, so pasting knows the items are what you copied last.
  let lastBlurAt = 0;
  window.addEventListener('blur', () => { lastBlurAt = Date.now(); });
  const readJsonLS = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) || d; } catch { return d; } };
  // Items copied since you last left this window beat whatever else is on the system clipboard.
  const itemClipFresh = () => Number(localStorage.getItem('sc-clipboard-time') || 0) > lastBlurAt && readJsonLS('sc-clipboard', []).length > 0;

  function copySel() {
    const sel = selItems();
    if (!sel.length) return false;
    localStorage.setItem('sc-clipboard', JSON.stringify(sel));
    localStorage.setItem('sc-clipboard-groups', JSON.stringify(S.scene.groups.filter((g) => sel.some((i) => i.groupId === g.id))));
    localStorage.setItem('sc-clipboard-time', String(Date.now()));
    localStorage.setItem('sc-clipboard-pastes', '0');
    if (navigator.clipboard) navigator.clipboard.writeText(CLIP_MARK).catch(() => {});
    toast(`Copied ${sel.length} item${sel.length > 1 ? 's' : ''}. Ctrl+V to paste.`, 'ok', 1500);
    return true;
  }
  // at: world point to centre the pasted items on (right-click → Paste). Otherwise they land
  // slightly offset from the originals, stepping further with each paste, and are pulled into view if needed.
  function pasteItems(at) {
    const items = readJsonLS('sc-clipboard', []);
    if (!Array.isArray(items) || !items.length) { toast('Nothing to paste yet: select something and press Ctrl+C', 'warn', 2500); return; }
    const ids = [];
    const srcGroups = readJsonLS('sc-clipboard-groups', []);
    const n = Number(localStorage.getItem('sc-clipboard-pastes') || 0) + 1;
    localStorage.setItem('sc-clipboard-pastes', String(n));
    const b = bounds(items);
    let dx = 24 * n, dy = 24 * n;
    const vr = viewport.getBoundingClientRect();
    const tl = toWorld(vr.left, vr.top), br = toWorld(vr.right, vr.bottom);
    const visible = b.r + dx > tl.x && b.l + dx < br.x && b.b + dy > tl.y && b.t + dy < br.y;
    const target = at || (visible ? null : viewCenterWorld());
    if (target) { dx = target.x - (b.l + b.r) / 2; dy = target.y - (b.t + b.b) / 2; }
    mutate(() => {
      // Pasted groups always become new groups.
      const map = new Map();
      for (const g of srcGroups) {
        const id = rid();
        map.set(g.id, id);
        S.scene.groups.push({ id, name: uniqueGroupName(g.name), collapsed: false });
      }
      for (const it of items) {
        const copy = { ...it, id: rid(), x: Math.round(it.x + dx), y: Math.round(it.y + dy), locked: false };
        if (copy.groupId) { if (map.has(copy.groupId)) copy.groupId = map.get(copy.groupId); else delete copy.groupId; }
        S.scene.items.push(copy);
        ids.push(copy.id);
      }
    });
    S.enteredGroup = null;
    setSel(ids);
  }

  // Ctrl+V. Browsers often don't send a "paste" event while the canvas (not a text field) has focus,
  // so read the clipboard ourselves if no event shows up.
  let pasteEventSeen = false;
  function onPasteKey() {
    pasteEventSeen = false;
    setTimeout(async () => {
      if (pasteEventSeen) return;
      if (itemClipFresh()) { pasteItems(); return; }
      try {
        for (const entry of await navigator.clipboard.read()) {
          const type = entry.types.find((t) => t.startsWith('image/'));
          if (type) {
            const blob = await entry.getType(type);
            importFiles([new File([blob], 'pasted.' + (type.split('/')[1] || 'png'), { type })], null);
            return;
          }
          if (entry.types.includes('text/plain')) {
            const text = (await (await entry.getType('text/plain')).text()).trim();
            if (/^https?:\/\/\S+$/i.test(text)) { addFromUrl(text, null); return; }
          }
        }
      } catch { /* clipboard access denied: fall back to copied items */ }
      pasteItems();
    }, 60);
  }
  function cutSel() { if (copySel()) deleteSel(); }

  // ------------------------------------------------------------------ adding content
  function mediaSize(src, kind, ms = 20000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timeout')), ms);
      if (kind === 'video') {
        const v = document.createElement('video');
        v.preload = 'metadata';
        v.muted = true;
        v.onloadedmetadata = () => { clearTimeout(timer); resolve({ w: v.videoWidth || 640, h: v.videoHeight || 360 }); v.removeAttribute('src'); v.load(); };
        v.onerror = () => { clearTimeout(timer); reject(new Error('Could not read video')); };
        v.src = src;
      } else {
        const img = new Image();
        img.onload = () => { clearTimeout(timer); resolve({ w: img.naturalWidth || 512, h: img.naturalHeight || 512 }); };
        img.onerror = () => { clearTimeout(timer); reject(new Error('Could not read image')); };
        img.src = src;
      }
    });
  }
  function addMedia(kind, src, name, dims, at) {
    const s = Math.min(1, stageW() / dims.w, stageH() / dims.h);
    const p = placeNew(Math.max(2, Math.round(dims.w * s)), Math.max(2, Math.round(dims.h * s)), at);
    lastPlacedZone = p.zone;
    const it = newItem({
      type: kind, src, name: name.replace(/\.[^.]+$/, '').slice(0, 120) || kind,
      x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p), natW: dims.w, natH: dims.h, fit: 'fill', radius: 0,
    });
    if (kind === 'video') Object.assign(it, { muted: true, loop: true, volume: 1 });
    S.scene.items.push(it);
    return it;
  }
  function upload(file, onProgress = () => {}) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', apiBase() + '/media');
      xhr.setRequestHeader('X-Filename', encodeURIComponent(file.name || 'pasted.png'));
      xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => {
        let body = {};
        try { body = JSON.parse(xhr.responseText); } catch { /* ignore */ }
        if (xhr.status === 200) resolve(body); else reject(new Error(body.error || 'HTTP ' + xhr.status));
      };
      xhr.onerror = () => reject(new Error('Network error'));
      xhr.send(file);
    });
  }
  async function importFiles(files, at) {
    // Sound files go to the Studio soundboard, not onto the canvas.
    const isAudio = (f) => (f.type || '').startsWith('audio/') || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)$/i.test(f.name || '');
    const audio = files.filter(isAudio);
    if (audio.length && SC.addSoundFiles) SC.addSoundFiles(audio);
    files = files.filter((f) => !isAudio(f));
    if (!files.length) return;
    const added = [];
    const before = snap();
    let n = 0;
    for (const f of files) {
      const t = toast(`Uploading ${f.name || 'file'}…`, 'info', 0, true);
      try {
        const res = await upload(f, (p) => t.progress(p));
        const dims = await mediaSize(res.src, res.kind).catch(() => ({ w: 640, h: 360 }));
        const pos = at ? { x: at.x + n * 30, y: at.y + n * 30 } : null;
        added.push(addMedia(res.kind, res.src, f.name || 'pasted', dims, pos).id);
        n++;
        t.close();
      } catch (err) {
        t.close();
        toast(`${f.name || 'File'}: ${err.message}`, 'error', 6000);
      }
    }
    if (added.length) {
      pushHistory(before);
      save();
      S.sel = added;
      S.zoneSel = null;
      renderAll();
      announcePlacement(added.map(byId).filter(Boolean), lastPlacedZone);
    }
  }
  // alternatives: other sizes/formats of the same picture (emotes), tried in order when the first one won't load.
  async function addFromUrl(url, at, nameHint, alternatives = []) {
    if (!/^https?:\/\//i.test(url)) { toast('That is not a web address (it must start with http:// or https://)', 'error'); return; }
    const kind = VIDEO_EXT.test(url) ? 'video' : 'image';
    let dims = null;
    for (const u of [url, ...alternatives]) {
      try { dims = await mediaSize(u, kind, alternatives.length ? 8000 : 20000); url = u; break; } catch { /* try the next one */ }
    }
    if (!dims) { toast(`Could not load ${nameHint ? '“' + nameHint + '”' : 'that address'} as an image or video`, 'error'); return; }
    const before = snap();
    const name = nameHint || decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || kind);
    const it = addMedia(kind, url, name, dims, at);
    pushHistory(before);
    save();
    S.sel = [it.id];
    S.zoneSel = null;
    renderAll();
    announcePlacement([it], lastPlacedZone);
  }
  // Put an existing file (from the Library) on the canvas: at a spot, or in the New media zone.
  async function placeMedia(src, kind, name, at) {
    let dims;
    try { dims = await mediaSize(src, kind); } catch { toast('Could not load that file', 'error'); return; }
    const before = snap();
    const it = addMedia(kind, src, name, dims, at || null);
    pushHistory(before);
    save();
    S.sel = [it.id];
    S.zoneSel = null;
    renderAll();
    announcePlacement([it], lastPlacedZone);
  }
  async function addClip(at) {
    const url = await promptModal({ title: 'Add a Twitch clip', label: 'Clip link', placeholder: 'https://clips.twitch.tv/…  or  twitch.tv/channel/clip/…',
      note: "Shown with Twitch's clip player: silent in the editor, with sound on stream. To use the clip as a normal video file, download it from your Twitch Creator Dashboard (Content → Clips) and import it." });
    if (!url || !url.trim()) return;
    const r = await fetch(apiBase() + '/clip', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: url.trim() }) }).catch(() => null);
    const j = r ? await r.json().catch(() => ({})) : { error: 'Could not reach the server' };
    if (!r || !r.ok) { toast(j.error || 'Could not add that clip', 'error', 5000); return; }
    const p = placeNew(960, 540, at);
    addItem(newItem({ type: 'web', name: j.name || 'Twitch clip', url: j.url, nonce: 0, x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p) }), p.zone);
  }
  function addText() {
    const p = placeNew(700, 140);
    addItem(newItem({
      type: 'text', name: 'Text', text: 'Your text', x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p),
      fontFamily: 'Segoe UI', fontSize: 80, color: '#ffffff', fontWeight: '800', italic: false, align: 'center', valign: 'middle',
      lineHeight: 1.15, letterSpacing: 0, strokeColor: '#000000', strokeWidth: 0, shadow: true, shadowColor: '#000000', shadowBlur: 12,
      bgColor: '#000000', bgAlpha: 0, padding: 0, radius: 0,
    }), p.zone);
    const ta = $('#props textarea');
    if (ta) { ta.focus(); ta.select(); }
  }
  function addShape() {
    const p = placeNew(480, 270);
    addItem(newItem({
      type: 'shape', name: 'Shape', x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p),
      shape: 'rect', fill: '#9146ff', fillAlpha: 0.35, borderColor: '#ffffff', borderWidth: 6, radius: 18,
    }), p.zone);
  }
  async function addWeb() {
    const url = await promptModal({
      title: 'Add browser source',
      label: 'Page address',
      placeholder: 'https://streamelements.com/overlay/…',
      note: 'Alert boxes, chat widgets, goal bars… any web page. Transparent pages show through on stream, just like an OBS browser source.',
    });
    if (url === null) return;
    const clean = url.trim();
    if (clean && !/^https?:\/\//i.test(clean)) { toast('The address must start with http:// or https://', 'error'); return; }
    let name = 'Browser source';
    try { if (clean) name = new URL(clean).hostname; } catch { /* keep default */ }
    const p = placeNew(800, 600);
    addItem(newItem({ type: 'web', name, url: clean, nonce: 0, x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p) }), p.zone);
  }

  // ------------------------------------------------------------------ pick from the canvas
  // Other panels (Triggers) ask "click what you mean": an item, its whole group, or a zone.
  let picking = null; // { kind: 'target' | 'zone', onPick, label }
  const pickBanner = document.createElement('div');
  pickBanner.id = 'pick-banner';
  pickBanner.hidden = true;
  $('#canvas-wrap').appendChild(pickBanner);
  function pickFromCanvas(opts) {
    picking = opts;
    viewport.classList.add('picking');
    pickBanner.hidden = false;
    pickBanner.innerHTML = `${icon('target', 15)}<span>${opts.kind === 'zone' ? 'Click a zone on the canvas' : 'Click something on the canvas. A grouped item picks its whole group; hold <kbd>Alt</kbd> for just that item'}</span><button class="btn small" data-pick="cancel">Cancel (Esc)</button>`;
  }
  function endPick() {
    picking = null;
    viewport.classList.remove('picking');
    pickBanner.hidden = true;
  }
  function zoneAt(e) {
    const tag = e.target.closest && e.target.closest('.zone-label');
    if (tag) return zoneById(tag.dataset.zone);
    const w = toWorld(e.clientX, e.clientY);
    // The smallest zone under the pointer (zones can sit inside bigger ones).
    return zones().filter((z) => w.x >= z.x && w.x <= z.x + z.w && w.y >= z.y && w.y <= z.y + z.h).sort((a, b) => a.w * a.h - b.w * b.h)[0] || null;
  }
  $('#canvas-wrap').addEventListener('pointerdown', (e) => {
    if (!picking) return;
    if (e.target.closest('#pick-banner')) { if (e.target.closest('[data-pick=cancel]')) endPick(); return; }
    if (e.button !== 0 || !e.target.closest('#viewport')) return;
    e.preventDefault();
    e.stopPropagation();
    let value = null, name = '';
    if (picking.kind === 'zone') {
      const z = zoneAt(e);
      if (z) { value = z.id; name = z.name; }
    } else {
      const it = hitTest(e.clientX, e.clientY);
      const g = it && it.groupId && !e.altKey ? groupById(it.groupId) : null;
      if (g) { value = 'group:' + g.id; name = g.name; } else if (it) { value = 'item:' + it.id; name = it.name; }
    }
    if (!value) { toast(picking.kind === 'zone' ? 'No zone there. Click inside a zone or on its name tag.' : 'Nothing there. Click an image, video, text, widget…', 'info', 2200); return; }
    const done = picking.onPick;
    endPick();
    done(value);
    toast(`Picked “${name}”`, 'info', 1600);
  }, true);
  document.addEventListener('keydown', (e) => { if (picking && e.key === 'Escape') { e.stopPropagation(); endPick(); } }, true);

  // ------------------------------------------------------------------ draw
  // Freehand strokes. Everything drawn in one go (until Done or New drawing) is one drawing item,
  // which grows to fit. Strokes go out live, so OBS shows the line while you draw it.
  const PEN_COLORS = ['#ff4fa3', '#ff5c6c', '#ffb547', '#facc15', '#3ddc97', '#4fa3ff', '#a970ff', '#ffffff', '#111111'];
  S.pen = Object.assign({ c: '#ff4fa3', w: 8, o: 1 }, readJsonLS('sc-pen', {}));
  S.drawMode = false;
  let lastDrawEnd = null; // where the last line ended, to join a line the browser interrupted
  let drawSession = null; // { id, abs: strokes in canvas coordinates, geo: the item's box when we last set it }
  const drawbar = $('#drawbar');
  function renderDrawbar() {
    $('.db-colors', drawbar).innerHTML = PEN_COLORS.map((c) => `<button class="db-swatch ${c === S.pen.c ? 'on' : ''}" data-c="${c}" style="--c:${c}" title="${c}"></button>`).join('');
    $('#pen-color').value = S.pen.c;
    $('#pen-width').value = S.pen.w;
    $('#pen-width-out').textContent = S.pen.w + 'px';
    $('#pen-opacity').value = Math.round(S.pen.o * 100);
    $('#pen-opacity-out').textContent = Math.round(S.pen.o * 100) + '%';
  }
  const savePen = () => { localStorage.setItem('sc-pen', JSON.stringify(S.pen)); renderDrawbar(); };
  // Limits that keep each live update small: a long line continues as a new segment, a big drawing
  // continues as a new drawing item grouped with the first one. Both are seamless while you draw.
  const STROKE_MAX = 3000;   // numbers (x,y pairs) per line segment
  const ITEM_MAX = 12000;    // numbers per drawing item
  function setDrawMode(on, continueId) {
    S.drawMode = on;
    drawbar.hidden = !on;
    viewport.classList.toggle('drawing', on);
    $('#btn-draw').classList.toggle('on', on);
    drawSession = null;
    if (on && continueId) {
      const it = byId(continueId);
      if (it && it.type === 'draw') drawSession = { id: it.id, groupId: it.groupId || null, abs: absStrokes(it), geo: geoOf(it) };
    }
    if (on) { setSel([]); renderDrawbar(); }
  }
  const absStrokes = (it) => it.strokes.map((st) => ({ ...st, p: st.p.map((v, i) => v * (i % 2 ? it.h / it.natH : it.w / it.natW) + (i % 2 ? it.y : it.x)) }));
  const geoOf = (it) => [it.x, it.y, it.w, it.h, it.rotation, it.flipX, it.flipY, it.strokes.length].join();
  const r1 = (v) => Math.round(v * 10) / 10;
  const sizeOf = (abs) => abs.reduce((n, st) => n + st.p.length, 0);
  function rebuildDrawing(it, abs) {
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const st of abs) {
      const pad = st.w / 2 + 2;
      for (let i = 0; i < st.p.length; i += 2) {
        l = Math.min(l, st.p[i] - pad); r = Math.max(r, st.p[i] + pad);
        t = Math.min(t, st.p[i + 1] - pad); b = Math.max(b, st.p[i + 1] + pad);
      }
    }
    it.x = r1(l); it.y = r1(t); it.w = Math.max(1, r1(r - l)); it.h = Math.max(1, r1(b - t));
    it.natW = it.w; it.natH = it.h;
    it.strokes = abs.map((st) => ({ c: st.c, w: st.w, o: st.o, p: st.p.map((v, i) => r1(v - (i % 2 ? it.y : it.x))) }));
  }
  // Another drawing item for the same session; the session's items share a group so they move as one.
  function nextDrawingItem(x, y) {
    const it = newItem({ type: 'draw', name: 'Drawing', x, y, w: 1, h: 1, natW: 1, natH: 1, strokes: [] });
    const prev = drawSession && byId(drawSession.id);
    if (prev) {
      if (!drawSession.groupId) {
        drawSession.groupId = prev.groupId || rid();
        if (!prev.groupId) { S.scene.groups.push({ id: drawSession.groupId, name: 'Drawing', collapsed: false }); prev.groupId = drawSession.groupId; }
      }
      it.groupId = drawSession.groupId;
    }
    S.scene.items.push(it);
    drawSession = { id: it.id, groupId: drawSession ? drawSession.groupId : null, abs: [], geo: '' };
    return it;
  }
  // The drawing being drawn into right now (looked up fresh: a live update may have replaced the object).
  const currentDrawing = () => drawSession && byId(drawSession.id);
  function startStroke(w, e) {
    e.preventDefault(); // never let the browser start a native drag or text selection instead
    const before = snap();
    let it = currentDrawing();
    // Keep adding to the same drawing unless it was moved, resized or changed in the meantime (then start a new one).
    if (!it || geoOf(it) !== drawSession.geo) { drawSession = null; it = nextDrawingItem(w.x, w.y); }
    else if (sizeOf(drawSession.abs) > ITEM_MAX) it = nextDrawingItem(w.x, w.y);
    const st = { c: S.pen.c, w: S.pen.w, o: S.pen.o, p: [r1(w.x), r1(w.y)] };
    drawSession.abs.push(st);
    rebuildDrawing(it, drawSession.abs);
    drawSession.geo = geoOf(it);
    S.drag = { kind: 'draw', before, st, pid: e.pointerId, pending: [] };
    try { viewport.setPointerCapture(e.pointerId); } catch { /* pointer already gone */ }
    liveRefresh();
    sendLive();
  }
  // Points are collected as they come and drawn once per frame, so a slow frame never makes the line lag or drop.
  function strokeMove(d, w, e) {
    if (e.pointerId !== d.pid) return;
    const pts = e.getCoalescedEvents ? e.getCoalescedEvents().map((ce) => toWorld(ce.clientX, ce.clientY)) : [];
    d.pending.push(...(pts.length ? pts : [w]));
    if (!d.raf) {
      d.raf = requestAnimationFrame(() => flushStroke(d));
      d.timer = setTimeout(() => flushStroke(d), 50); // in case frames are held back
    }
  }
  function flushStroke(d) {
    if (d.raf) cancelAnimationFrame(d.raf);
    clearTimeout(d.timer);
    d.raf = 0;
    const pts = d.pending.splice(0);
    const min = 2 / S.zoom; // skip points closer than ~2 screen pixels
    let it = currentDrawing(), added = false;
    if (!it || !pts.length) return;
    for (const p of pts) {
      const lx = d.st.p[d.st.p.length - 2], ly = d.st.p[d.st.p.length - 1];
      if (Math.hypot(p.x - lx, p.y - ly) < min) continue;
      if (d.st.p.length >= STROKE_MAX || sizeOf(drawSession.abs) >= ITEM_MAX) {
        // Continue seamlessly: a new segment starting where this one ends (in a new item if this one is full).
        if (sizeOf(drawSession.abs) >= ITEM_MAX) {
          rebuildDrawing(it, drawSession.abs);
          it = nextDrawingItem(lx, ly);
        }
        d.st = { c: d.st.c, w: d.st.w, o: d.st.o, p: [lx, ly] };
        drawSession.abs.push(d.st);
      }
      d.st.p.push(r1(p.x), r1(p.y));
      added = true;
    }
    if (!added) return;
    rebuildDrawing(it, drawSession.abs);
    drawSession.geo = geoOf(it);
    liveRefresh();
    sendLive();
  }
  viewport.addEventListener('dragstart', (e) => { if (S.drawMode) e.preventDefault(); });
  drawbar.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-c]');
    if (sw) { S.pen.c = sw.dataset.c; savePen(); return; }
    if (e.target.closest('#pen-new')) { drawSession = null; toast('The next line starts a new drawing', 'info', 1800); }
    if (e.target.closest('#pen-done')) setDrawMode(false);
  });
  drawbar.addEventListener('input', (e) => {
    if (e.target.id === 'pen-color') S.pen.c = e.target.value;
    if (e.target.id === 'pen-width') S.pen.w = Number(e.target.value);
    if (e.target.id === 'pen-opacity') S.pen.o = Number(e.target.value) / 100;
    savePen();
  });
  drawbar.addEventListener('pointerdown', (e) => e.stopPropagation());

  // Built-in widgets (fed live from Twitch by the server). Defaults match the server's.
  const WIDGET_DEFAULTS = {
    chat: { name: 'Chat', w: 460, h: 620, fontSize: 26, bgAlpha: 0.45, maxLines: 12, fadeAfter: 0, hideCommands: true, showEmotes: true,
      hideUsers: 'nightbot, streamelements, streamlabs, moobot, fossabot, wizebot' },
    alerts: { name: 'Alerts', w: 960, h: 240, fontSize: 44, bgAlpha: 0.85, duration: 6,
      aFollow: true, aSub: true, aGift: true, aRaid: true, aCheer: true, aRedeem: false,
      tFollow: '{name} just followed!', tSub: '{name} just subscribed!', tGift: '{name} gifted {amount} subs!',
      tRaid: '{name} is raiding with {amount} viewers!', tCheer: '{name} cheered {amount} bits!', tRedeem: '{name} redeemed {reward}',
      picPos: 'above', picSize: 240, anim: 'pop', looks: [] },
    shoutout: { name: 'Shoutouts', w: 900, h: 220, fontSize: 40, bgAlpha: 0.85, command: '!so', duration: 12,
      soTitle: 'Go follow {name}!', soText: 'Last seen playing {game}' },
    goal: { name: 'Goal', w: 820, h: 120, fontSize: 34, bgAlpha: 0.85, goalKind: 'follows', goalLabel: 'Follower goal', current: 0, target: 50 },
    timer: { name: 'Timer', w: 560, h: 220, fontSize: 96, bgAlpha: 0.6, timerMode: 'countdown', label: 'Starting in', doneText: 'Starting now!',
      durationSec: 300, remainingSec: 300, running: false, endsAt: 0, startedAt: 0, elapsedSec: 0, untilTime: '20:00', hideWhenDone: false,
      addSub: 60, addGift: 60, addBits: 10, addFollow: 0, maxSec: 0 },
    music: { name: 'Now playing', w: 640, h: 150, fontSize: 38, bgAlpha: 0.85, showArt: true, showArtist: true, hidePaused: true, browser: false },
    // Bauble tree: starts empty. The streamer uploads their tree and baubles and places the spots.
    tree: { name: 'Bauble tree', w: 640, h: 800, fontSize: 30, bgAlpha: 0, treeSrc: '', spots: [],
      baubles: [],
      baubleSize: 0.1, bitsPerToken: 500, giftsPerToken: 5, open: true, ownLayer: true, command: '!tree',
      msgToken: '@{name} you got {tokens} bauble token! Hang it on the tree: {link}', msgPlaced: '{name} hung a bauble on the tree!' },
    poll: { name: 'Polls', w: 640, h: 420, fontSize: 36, bgAlpha: 0.85, showPolls: true, showPredictions: true, showCounts: true, duration: 15, keepLocked: false },
  };
  // "1:30:00", "5:00", "90" (seconds) or "10m" → seconds
  function parseDuration(text) {
    const t = String(text).trim().toLowerCase();
    let m;
    if ((m = /^(\d+(?:\.\d+)?)\s*(h|m|s)$/.exec(t))) return Math.round(Number(m[1]) * { h: 3600, m: 60, s: 1 }[m[2]]);
    if (/^\d+(:\d{1,2}){0,2}$/.test(t)) return t.split(':').map(Number).reduce((a, n) => a * 60 + n, 0);
    return NaN;
  }
  const fmtDur = (sec) => window.SceneRendererTimer.fmtTime(sec);
  function timerCmd(kind, arg, id) {
    const it = id ? byId(id) : selItems()[0];
    if (!it || it.widget !== 'timer') return;
    const now = Date.now();
    mutate(() => {
      const count = it.timerMode === 'countup';
      if (kind === 'start') {
        if (count) it.startedAt = now; else { if (it.remainingSec <= 0) it.remainingSec = it.durationSec; it.endsAt = now + it.remainingSec * 1000; }
        it.running = true;
      } else if (kind === 'pause') {
        if (count) it.elapsedSec += Math.max(0, (now - it.startedAt) / 1000); else it.remainingSec = Math.max(0, (it.endsAt - now) / 1000);
        it.running = false;
      } else if (kind === 'reset') {
        it.running = false; it.remainingSec = it.durationSec; it.elapsedSec = 0; it.endsAt = 0; it.startedAt = 0;
      } else if (kind === 'set') { // a new length: starts over from it, and keeps running if it was
        it.durationSec = arg; it.remainingSec = arg; it.elapsedSec = 0;
        if (it.running) { if (count) it.startedAt = now; else it.endsAt = now + arg * 1000; }
      } else if (kind === 'add') {
        if (count) { if (it.running) it.startedAt -= arg * 1000; else it.elapsedSec = Math.max(0, it.elapsedSec + arg); }
        else if (it.running) it.endsAt = Math.max(now, it.endsAt + arg * 1000);
        else it.remainingSec = Math.max(0, it.remainingSec + arg);
      }
    });
  }
  function addWidget(kind) {
    const d = WIDGET_DEFAULTS[kind];
    if (!d) return null;
    const p = placeNew(d.w, d.h);
    const it = newItem({
      type: 'widget', widget: kind, fontFamily: 'Segoe UI', color: '#ffffff', accent: '#9146ff', bgColor: '#0e0e14', radius: 16,
      ...d, x: p.x, y: p.y, w: p.w, h: p.h, visible: placedVisible(p),
    });
    addItem(it, p.zone);
    return it;
  }
  function showItem(id) {
    const it = byId(id);
    if (!it) return;
    setSel([id]);
    fitRect(it.x, it.y, it.x + it.w, it.y + it.h, 160);
  }
  function widgetProps(it) {
    const tpl = (key, label, ph) => `<label class="row"><span>${label}</span><input type="text" data-key="${key}" data-kind="text" maxlength="200" placeholder="${ph || ''}" spellcheck="false"></label>`;
    let h = `<div class="subhead">${{ chat: 'Chat box', alerts: 'Alerts', shoutout: 'Shoutouts', goal: 'Goal bar', timer: 'Timer', poll: 'Polls and predictions', music: 'Now playing', tree: 'Bauble tree' }[it.widget]}</div>`;
    if (it.widget === 'tree') {
      // Spots, baubles and the picture are edited with the buttons; tree.js fills in the link, tokens and chat.
      // Set up in three steps: your tree, the spots on it, your baubles.
      const step = (done, n, text) => `<li class="${done ? 'done' : ''}">${done ? icon('check', 13) : `<b>${n}</b>`}<span>${text}</span></li>`;
      const ready = it.treeSrc && it.spots.length && it.baubles.length;
      return h + (ready ? '' : `<ol class="tree-steps">${step(it.treeSrc, 1, 'Upload your tree picture')}${step(it.spots.length, 2, 'Place the spots where baubles go')}${step(it.baubles.length, 3, 'Upload your baubles')}</ol>`)
        + `<div class="btnrow pp-main">${btn('treePicture', 'image', 'Upload your own picture of a tree', it.treeSrc ? 'Change tree…' : 'Upload tree…')}${btn('treeSpots', 'target', 'Add, move and remove the spots where baubles can go', S.spotEdit === it.id ? 'Done' : 'Edit spots')}</div>
        <div class="btnrow">${btn('treeBaubles', 'star', 'Upload the baubles viewers can pick from', 'Baubles…')}${btn('treeLink', 'link', 'Copy the link for your viewers', 'Viewer link')}</div>
        <div class="btnrow">${btn('treeZone', 'zone', 'A zone around the tree: your own pictures, text and more in it show together with the tree', zones().some((q) => q.tree === it.id) ? 'Show tree zone' : 'Add a zone around it')}</div>
        <p class="pp-sum">${it.spots.length} spot${it.spots.length === 1 ? '' : 's'}${it.spots.some((s) => s.mod) ? ` (${it.spots.filter((s) => s.mod).length} for moderators)` : ''} · ${it.baubles.length} bauble${it.baubles.length === 1 ? '' : 's'} to pick from</p>`
        + rangeField('baubleSize', 'Bauble size', 2, 40, 1, 'pct', '%')
        + `<label class="row" title="Bits for one token"><span>Bits / token</span><input type="number" data-key="bitsPerToken" data-kind="int" min="1" step="50"></label>`
        + `<label class="row" title="Gifted subs for one token. 0: gifted subs don't count"><span>Gifts / token</span><input type="number" data-key="giftsPerToken" data-kind="int" min="0" step="1"></label>`
        + checkField('open', 'Viewers can hang baubles')
        + `<div class="subhead">In OBS</div>` + checkField('ownLayer', 'Own layer, behind me')
        + (SceneRenderer.zoneOf(S.scene, it) ? `<p class="tip">The tree is in the zone “${esc(SceneRenderer.zoneOf(S.scene, it).name)}”, so it shows in that zone's own overlay.</p>`
          : it.ownLayer ? `<div class="btnrow"><a class="btn small primary tree-obs" draggable="true" href="#" title="Drag me into OBS">${icon('obs', 14)}<span>Drag tree layer into OBS</span></a><button class="btn small" data-cmd="treeLayerCopy">Copy link</button></div>
          <p class="tip">The tree gets its own browser source: put it below your camera or avatar in OBS. Your normal overlay leaves the tree out. Studio sounds stay in the normal overlay.</p>`
          : `<p class="tip">The tree is part of your normal overlay, in front of you like everything else.</p>`)
        + `<p class="tip">Every ${it.bitsPerToken} bits a viewer cheers${it.giftsPerToken ? `, and every ${it.giftsPerToken} sub${it.giftsPerToken === 1 ? '' : 's'} they gift,` : ''} is one bauble token; smaller amounts add up.${it.giftsPerToken ? '' : ' Gifts per token 0: gifted subs don’t count.'} With a token they open the viewer link, log in with Twitch and pick a free spot and a bauble.</p>`
        + `<div id="tree-info" data-item="${esc(it.id)}"></div>`
        + `<div class="subhead">Chat messages</div>
        <label class="row"><span>Command</span><input type="text" data-key="command" data-kind="text" maxlength="30" spellcheck="false"></label>
        <label class="row"><span>Token</span><input type="text" data-key="msgToken" data-kind="text" maxlength="300" placeholder="empty: no message" spellcheck="false"></label>
        <label class="row"><span>Hung</span><input type="text" data-key="msgPlaced" data-kind="text" maxlength="300" placeholder="empty: no message" spellcheck="false"></label>
        <p class="tip">Sent in your chat once you allow it below. {name} is the viewer, {tokens} the tokens they just got, {total} all they have, {link} the viewer link. The command answers with their tokens and the link.</p>`;
    }
    if (it.widget !== 'goal' && it.widget !== 'timer') h += `<div class="btnrow pp-main">${it.widget === 'alerts' ? btn('alertLooks', 'star', 'Texts, pictures, sounds and special alerts for big moments', 'Set up alerts…') : ''}${btn('wtest', 'play', 'Show sample content here and on stream', 'Test')}</div>`;
    if (it.widget === 'chat') {
      h += rangeField('maxLines', 'Lines', 1, 60, 1, 'int', '')
        + rangeField('fadeAfter', 'Fade after', 0, 120, 1, 'int', 's')
        + checkField('hideCommands', 'Hide !commands')
        + checkField('showEmotes', 'Show emotes as images')
        + `<label class="row"><span>Hide</span><input type="text" data-key="hideUsers" data-kind="text" maxlength="500" placeholder="bots, comma separated" spellcheck="false"></label>`
        + `<p class="tip">Fade after 0 = lines stay. Deleted messages and timed-out viewers disappear automatically.</p>`;
    } else if (it.widget === 'alerts') {
      h += rangeField('duration', 'Show for', 1, 30, 0.5, 'num', 's')
        + `<label class="row"><span>Entrance</span><select data-key="anim" data-kind="text">${[['pop', 'Pop in'], ['slide', 'Slide in'], ['bounce', 'Drop and bounce'], ['fade', 'Fade in']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`
        + `<label class="row"><span>Picture is</span>${seg('picPos', [['above', 'Above text'], ['left', 'Left of text']])}</label>`
        + rangeField('picSize', 'Picture size', 40, 800, 10, 'int', 'px');
      const on = [['Follow', 'Follows'], ['Sub', 'Subs'], ['Gift', 'Gift subs'], ['Raid', 'Raids'], ['Cheer', 'Cheers'], ['Redeem', 'Channel points']].filter(([k]) => it['a' + k]).map(([, l]) => l);
      h += `<p class="pp-sum">Shows: <b>${on.length === 6 ? 'everything' : on.join(', ') || 'nothing yet'}</b></p><p class="tip">Choose which alerts show, with their texts, pictures and sounds, under Set up alerts. Follows and channel points need Connect in Studio → Triggers.</p>`;
    } else if (it.widget === 'shoutout') {
      h += `<label class="row"><span>Command</span><input type="text" data-key="command" data-kind="text" maxlength="30" spellcheck="false"></label>`
        + rangeField('duration', 'Show for', 2, 60, 1, 'int', 's')
        + tpl('soTitle', 'Title', '{name}') + tpl('soText', 'Line', '{game}')
        + `<p class="tip">A mod or you types “${esc(it.command)} name” in chat. {name}, {game} (last game streamed), {title} and {login} are filled in.</p>`;
    } else if (it.widget === 'timer') {
      const m = it.timerMode;
      h += `<label class="row"><span>Type</span><select data-key="timerMode" data-kind="text">${[['countdown', 'Countdown'], ['until', 'Until a time'], ['countup', 'Stopwatch'], ['uptime', 'Stream uptime'], ['subathon', 'Subathon']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`
        + `<label class="row"><span>Label</span><input type="text" data-key="label" data-kind="text" maxlength="80" placeholder="Starting in"></label>`;
      if (m === 'countdown' || m === 'subathon') {
        h += `<label class="row"><span>Length</span><input type="text" id="timer-dur" value="${fmtDur(it.durationSec)}" title="For example 5:00, 1:30:00, 90s or 10m" spellcheck="false"></label>`;
      }
      if (m === 'until') h += `<label class="row"><span>Until</span><input type="time" data-key="untilTime" data-kind="text"></label><p class="tip">Counts down to that time of day on the computer running OBS.</p>`;
      if (m !== 'countup' && m !== 'uptime') h += `<label class="row"><span>When done</span><input type="text" data-key="doneText" data-kind="text" maxlength="80" placeholder="Starting now!"></label>` + checkField('hideWhenDone', 'Hide from stream when done');
      if (m === 'countdown' || m === 'subathon' || m === 'countup') {
        h += `<div class="btnrow">${it.running ? btn('timerPause', 'pause', 'Pause', 'Pause') : btn('timerStart', 'play', 'Start (also on stream)', 'Start')}${btn('timerReset', 'reload', 'Back to the start', 'Reset')}${btn('timerMinus', 'minus', 'One minute less', '1 min')}${btn('timerPlus', 'plus', 'One minute more', '1 min')}</div>`;
      }
      if (m === 'uptime') h += `<p class="tip">Starts by itself when you go live and shows “Offline” otherwise (needs the Twitch app keys, as on Render).</p>`;
      if (m === 'subathon') {
        h += `<div class="subhead">Time added</div><div class="grid2">${numField('addSub', 'Sub s')}${numField('addGift', 'Gift s')}${numField('addBits', '100 bits s', 'num')}${numField('addFollow', 'Follow s')}</div>`
          + `<label class="row"><span>Max</span><input type="text" id="timer-max" value="${it.maxSec ? fmtDur(it.maxSec) : ''}" placeholder="no limit" title="The timer never goes above this, for example 12:00:00" spellcheck="false"></label>`
          + `<p class="tip">Seconds added per sub, per gifted sub, per 100 bits and per follow while chat is read (follows need Connect in Triggers).</p>`;
      }
    } else if (it.widget === 'music') {
      const src = { none: 'Your Stream Deck plugin is not connected. It tells Horizyx what you are playing: open <b>Stream Deck</b> in your account menu.', old: 'Your Stream Deck plugin is too old for this. Download the new one under <b>Stream Deck</b> in your account menu.', system: 'This only works on Windows for now.' }[SC.songSource];
      if (src) h += `<p class="note-chip warn">${icon('music', 13)}<span>${src}</span></p>`;
      h += checkField('showArt', 'Show the cover') + checkField('showArtist', 'Show the artist') + checkField('hidePaused', 'Hide while paused')
        + checkField('browser', 'Also show what plays in my web browser')
        + `<p class="tip">Works with Spotify, Apple Music and most other players, no login needed.</p><p class="tip keep">Think before you turn on the browser: the title of <b>any</b> video in any tab can then appear on stream.</p>`;
    } else if (it.widget === 'poll') {
      const ev = SC.twitchStatus && SC.twitchStatus() && SC.twitchStatus().events;
      h += checkField('showPolls', 'Show polls') + checkField('showPredictions', 'Show predictions') + checkField('showCounts', 'Show votes and points')
        + rangeField('duration', 'Keep result', 2, 120, 1, 'int', 's')
        + checkField('keepLocked', 'Stay on stream while a prediction waits for its result')
        + `<p class="tip">Start them on Twitch as usual, for example with /poll or /prediction in your chat. They show up here by themselves.${ev && ev.possible && !ev.votes ? ' <b>First press Connect in Studio → Triggers once.</b>' : ''}</p>`;
    } else if (it.widget === 'goal') {
      h += `<label class="row"><span>Counts</span>${seg('goalKind', [['follows', 'Follows'], ['subs', 'Subs'], ['bits', 'Bits'], ['manual', 'Manual']])}</label>`
        + `<label class="row"><span>Label</span><input type="text" data-key="goalLabel" data-kind="text" maxlength="80"></label>`
        + `<div class="grid2">${numField('current', 'Now')}${numField('target', 'Goal')}</div>`
        + `<div class="btnrow">${btn('goalMinus', 'minus', 'One less')}${btn('goalPlus', 'plus', 'One more')}${btn('goalReset', 'reload', 'Back to 0', 'Reset')}</div>`
        + `<p class="tip">Follows, subs (gift subs count too) and bits add up automatically while chat is read.</p>`;
    }
    h += `<div class="subhead" data-sec="look">Look</div>
      <label class="row"><span>Font</span><input type="text" data-key="fontFamily" data-kind="text" list="font-list" spellcheck="false"></label>
      ${rangeField('fontSize', 'Size', 10, it.widget === 'timer' ? 500 : 120, 1, 'int', 'px')}
      ${colorField('color', 'Text')}${colorField('accent', 'Accent')}
      <label class="row"><span>Background</span><input type="color" data-key="bgColor" data-kind="text"><input type="range" data-key="bgAlpha" data-kind="pct" min="0" max="100" step="1"><output data-out="bgAlpha" data-unit="%"></output></label>
      ${rangeField('radius', 'Corners', 0, 100, 1, 'int', 'px')}`;
    return h;
  }

  // drag & drop / paste
  let dragDepth = 0;
  const hasDropData = (e) => [...(e.dataTransfer?.types || [])].some((t) => t === 'Files' || t === 'text/uri-list' || t === 'application/x-sc-media');
  viewport.addEventListener('dragenter', (e) => { if (hasDropData(e)) { dragDepth++; viewport.classList.add('dropping'); } });
  viewport.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; viewport.classList.remove('dropping'); } });
  viewport.addEventListener('dragover', (e) => { if (hasDropData(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  viewport.addEventListener('drop', (e) => {
    e.preventDefault();
    dragDepth = 0;
    viewport.classList.remove('dropping');
    const at = toWorld(e.clientX, e.clientY);
    const lib = e.dataTransfer.getData('application/x-sc-media');
    if (lib) {
      try {
        const m = JSON.parse(lib);
        if (m.kind === 'audio') { if (SC.addSoundSrc) SC.addSoundSrc(m.src, m.name); }
        else placeMedia(m.src, m.kind, m.name, at);
      } catch { /* not ours */ }
      return;
    }
    const files = [...e.dataTransfer.files];
    if (files.length) { importFiles(files, at); return; }
    const url = (e.dataTransfer.getData('text/uri-list') || '').split('\n').find((l) => l && !l.startsWith('#'));
    if (url) addFromUrl(url.trim(), at);
  });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  const isTyping = (el) => el && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));
  document.addEventListener('paste', (e) => {
    if (isTyping(e.target)) return;
    pasteEventSeen = true;
    e.preventDefault();
    if (itemClipFresh()) { pasteItems(); return; }
    const files = [...(e.clipboardData?.files || [])];
    if (files.length) { e.preventDefault(); importFiles(files, null); return; }
    const text = (e.clipboardData?.getData('text') || '').trim();
    if (text === CLIP_MARK || !text) { pasteItems(); return; }
    if (/^https?:\/\/\S+$/i.test(text)) { addFromUrl(text, null); return; }
    pasteItems();
  });

  // ------------------------------------------------------------------ keyboard
  document.addEventListener('keydown', (e) => {
    if (isTyping(e.target)) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if ($('.modal-back')) return;
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase();
    let handled = true;
    if ((e.code === 'Space' || e.key === 'Enter') && e.target.closest && e.target.closest('button, summary')) return; // presses that button
    if (e.code === 'Space') { if (!S.space) { S.space = true; viewport.classList.add('space'); } }
    else if (mod && k === 'z' && !e.shiftKey) undo();
    else if (mod && (k === 'y' || (k === 'z' && e.shiftKey))) redo();
    else if (mod && k === 'd') duplicateSelection();
    else if (mod && k === 'g' && e.shiftKey) ungroupSel();
    else if (mod && k === 'g') groupSel();
    else if (mod && k === 'a') setSel(S.scene.items.filter((i) => i.visible && !i.locked).map((i) => i.id));
    else if (mod && k === 'c') copySel();
    else if (mod && k === 'x') cutSel();
    else if (mod && k === 'v') { onPasteKey(); handled = false; } // let the browser's paste event through too
    else if (mod && e.key === ']') reorder('front');
    else if (mod && e.key === '[') reorder('back');
    else if (mod) handled = false;
    else if ((k === 'delete' || k === 'backspace') && S.zoneSel) deleteZone(S.zoneSel);
    else if (k === 'delete' || k === 'backspace') deleteSel();
    else if (k === 'escape' && S.drawMode) setDrawMode(false);
    else if (k === 'escape') { hideMenus(); setSel([]); renderZones(); }
    else if (k === 'p') setDrawMode(!S.drawMode);
    else if (k.startsWith('arrow')) {
      const step = e.shiftKey ? 10 : 1;
      nudge(k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0, k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0);
    }
    else if (e.key === ']') reorder('forward');
    else if (e.key === '[') reorder('backward');
    else if (k === 'f' && e.shiftKey) fitAll();
    else if (k === 'f' || k === '0') fitStage();
    else if (k === '1') zoomCenter(1 / S.zoom);
    else if (k === '+' || k === '=') zoomCenter(1.25);
    else if (k === '-' || k === '_') zoomCenter(0.8);
    else if (k === 'h') setPreview({ visible: !S.scene.preview.visible });
    else if (k === 't') addText();
    else if (k === 'l') toggleFlag('locked');
    else handled = false;
    if (handled) e.preventDefault();
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space') { S.space = false; viewport.classList.remove('space'); }
  });
  window.addEventListener('blur', () => { S.space = false; viewport.classList.remove('space'); });

  // ------------------------------------------------------------------ properties panel
  const numField = (key, label, kind = 'int', step = 1) =>
    `<label class="num"><b data-scrub="${key}" data-step="${step}" title="Drag to change">${label}</b><input type="number" data-key="${key}" data-kind="${kind}" step="${step}"></label>`;
  const rangeField = (key, label, min, max, step, kind = 'num', unit = '') =>
    `<label class="row"><span>${label}</span><input type="range" data-key="${key}" data-kind="${kind}" min="${min}" max="${max}" step="${step}"><output data-out="${key}" data-unit="${unit}"></output></label>`;
  const colorField = (key, label) => `<label class="row"><span>${label}</span><input type="color" data-key="${key}" data-kind="text"></label>`;
  const checkField = (key, label) => `<label class="row check"><input type="checkbox" data-key="${key}" data-kind="check"> ${label}</label>`;
  const seg = (key, opts) => `<div class="seg" data-seg="${key}">${opts.map(([v, l]) => `<button type="button" data-set="${key}" data-val="${v}">${l}</button>`).join('')}</div>`;
  const btn = (cmd, ic, title, text = '') => `<button class="btn ${text ? '' : 'icon'}" data-cmd="${cmd}" title="${title}">${icon(ic, 15)}${text ? `<span>${text}</span>` : ''}</button>`;

  const soundRow = (muted) => `<label class="row"><span>Volume</span>
      <button type="button" class="btn icon small snd-btn ${muted ? '' : 'on'}" data-cmd="mute" title="${muted ? 'Muted on stream: click to unmute' : 'Click to mute on stream'}">${icon(muted ? 'mute' : 'volume', 15)}</button>
      <input type="range" data-key="volume" data-kind="pct" min="0" max="100" step="1"><output data-out="volume" data-unit="%"></output></label>`;

  // The panel is written as one list with a .subhead per topic. This folds it up: name and notes on top, then a
  // section per topic (what the item is about first), and the buttons for the whole item at the bottom.
  // Which sections are open is remembered, across items.
  const FOLDS = 'sc-props-open';
  function foldSections(el) {
    const open = readJsonLS(FOLDS, {}), top = [], secs = [], foot = $('.pp-foot', el);
    let cur = null;
    for (const n of [...el.childNodes]) {
      if (n === foot) continue;
      if (n.nodeType === 1 && n.classList.contains('subhead')) { cur = { id: n.dataset.sec || n.textContent.toLowerCase().replace(/[^a-z]+/g, '-').replace(/-$/, ''), title: n.textContent, hint: n.dataset.hint || '', nodes: [] }; secs.push(cur); } else (cur ? cur.nodes : top).push(n);
    }
    const rank = { place: 8, effect: 9, show: 10 };
    secs.sort((a, b) => (rank[a.id] || 0) - (rank[b.id] || 0));
    el.replaceChildren(...top, ...secs.map((x, n) => {
      const d = document.createElement('details');
      d.className = 'pp';
      d.dataset.sec = x.id;
      d.open = open[x.id] ?? (n === 0 || x.id === 'place' || x.id === 'zobs');
      d.innerHTML = `<summary>${icon('chevronDown', 14)}<span>${esc(x.title)}</span>${x.hint ? `<em>${esc(x.hint)}</em>` : ''}</summary><div class="pp-in"></div>`;
      d.lastElementChild.append(...x.nodes);
      return d;
    }), ...(foot ? [foot] : []));
  }
  $('#props').addEventListener('click', (e) => {
    const d = e.target.closest('summary') && e.target.closest('details.pp');
    if (d) localStorage.setItem(FOLDS, JSON.stringify({ ...readJsonLS(FOLDS, {}), [d.dataset.sec]: !d.open }));
  });
  // Explanations are off until you want them.
  function showTips(on) {
    $('#inspector').classList.toggle('tips', on);
    $('#inspector-tips').classList.toggle('on', on);
    $('#inspector-tips').setAttribute('aria-pressed', String(on));
  }
  showTips(localStorage.getItem('sc-props-tips') === '1');
  $('#inspector-tips').addEventListener('click', () => {
    const on = !$('#inspector').classList.contains('tips');
    localStorage.setItem('sc-props-tips', on ? '1' : '0');
    showTips(on);
  });
  function renderProps() {
    const el = $('#props');
    const sel = selItems();
    if (S.zoneSel && !sel.length && renderZoneProps(el)) { $('#inspector').hidden = false; return; }
    $('#inspector').hidden = !sel.length;
    if (!sel.length) { el.innerHTML = ''; return; }
    const it = sel[0];
    const multi = sel.length > 1;
    const grp = multi ? selectedGroup() : null;
    $('#props-title').textContent = grp ? grp.name : multi ? `${sel.length} items selected` : it.name;
    let h = '';
    const stored = sel.every(offStage), hidden = sel.every((i) => !i.visible);
    if (hidden) h += `<p class="note-chip warn">${icon('eyeoff', 13)}<span>${S.offair ? 'Hidden in this scene.' : 'Hidden: not shown on stream.'}</span>${btn('hide', 'eye', S.offair ? 'Show in this scene' : 'Show on stream', 'Show')}</p>`;
    else if (stored) h += `<p class="note-chip">${icon('folder', 13)}<span>In storage (outside the stream frame): not on stream.</span></p>`;
    const aired = S.offair ? sel.filter((i) => S.onAir.has(i.id)) : [];
    if (aired.length) h += `<p class="note-chip warn stack">${icon('live', 13)}<span>Also on stream right now, so here you can only move, resize and hide it.</span>${btn('sceneCopy', 'copy', 'Make a copy that only this scene shows', 'Copy for this scene')}</p>`;
    if (sel.some((i) => i.locked)) h += `<p class="note-chip warn">${icon('lock', 13)}<span>Locked: can't be moved.</span>${btn('lock', 'unlock', 'Unlock (L)', 'Unlock')}</p>`;
    if (grp) {
      h += `<label class="row"><span>Group</span><input type="text" id="group-name" value="${esc(grp.name)}" maxlength="120"></label>
        <div class="btnrow">${btn('ungroup', 'ungroup', 'Ungroup (Ctrl+Shift+G)', 'Ungroup')}</div>
        <p class="tip">Double-click an item in the group to edit it on its own.</p>`;
    } else if (multi) {
      h += `<div class="btnrow">${btn('group', 'group', 'Group these items (Ctrl+G)', 'Group')}</div>`;
    } else if (it.groupId && groupById(it.groupId)) {
      h += `<div class="btnrow">${btn('leaveGroup', 'ungroup', 'Take this item out of its group', 'Remove from “' + esc(groupById(it.groupId).name) + '”')}</div>`;
    }
    if (!multi) {
      h += `<label class="row"><span>Name</span><input type="text" data-key="name" data-kind="text" maxlength="120"></label>`;
    }
    h += `<div class="subhead" data-sec="place">Position and size</div>`;
    if (!multi) {
      h += `<div class="grid2">${numField('x', 'X')}${numField('y', 'Y')}${numField('w', 'W')}${numField('h', 'H')}${numField('rotation', '°', 'num', 1)}
        <button class="btn small ${S.keepAspect ? 'on' : ''}" data-cmd="aspect" title="Keep aspect ratio when typing W / H">${icon('link', 14)} Ratio</button></div>`;
    }
    h += rangeField('opacity', 'Opacity', 0, 100, 1, 'pct', '%');
    h += `<div class="btnrow">
      ${btn('alignL', 'alignL', multi ? 'Align left edges' : 'Stick to left edge of stream')}
      ${btn('alignC', 'alignC', multi ? 'Align horizontal centers' : 'Center horizontally on stream')}
      ${btn('alignR', 'alignR', multi ? 'Align right edges' : 'Stick to right edge of stream')}
      ${btn('alignT', 'alignT', multi ? 'Align top edges' : 'Stick to top of stream')}
      ${btn('alignM', 'alignM', multi ? 'Align vertical centers' : 'Center vertically on stream')}
      ${btn('alignB', 'alignB', multi ? 'Align bottom edges' : 'Stick to bottom of stream')}
      ${btn('flipX', 'flipH', 'Flip horizontally')}${btn('flipY', 'flipV', 'Flip vertically')}
    </div><div class="btnrow">
      ${btn('center', 'center', 'Center on the stream', 'Center')}
      ${btn('fit', 'fit', 'Scale to fit inside the stream', 'Fit')}
      ${btn('fill', 'expand', 'Stretch to cover the whole stream', 'Fill')}
      ${!multi && it.natW ? btn('natural', 'image', 'Original pixel size', '1:1') : ''}
    </div>`;

    if (!multi && (it.type === 'image' || it.type === 'video')) {
      h += `<div class="subhead">${it.type === 'video' ? 'Video' : 'Image'}</div>`;
      h += `<label class="row"><span>Fit</span>${seg('fit', [['fill', 'Stretch'], ['contain', 'Contain'], ['cover', 'Cover']])}</label>`;
      h += rangeField('radius', 'Corners', 0, Math.round(Math.min(it.w, it.h) / 2), 1, 'int', 'px');
      if (it.type === 'video') {
        const stopped = it.playing === false;
        h += `<div class="btnrow">${btn('vplay', 'play', 'Play from the start (also on stream)', 'Play')}${btn('vstop', 'stop', 'Stop and rewind (also on stream)', 'Stop')}<span class="muted" style="align-self:center;font-size:12px">${stopped ? 'Stopped' : 'Playing'}</span></div>`;
        h += checkField('loop', 'Loop');
        h += soundRow(it.muted);
        h += `<p class="tip">Sound plays in the OBS overlay. Press the headphones in Studio → Sounds to hear it here too. In OBS, tick “Control audio via OBS” to mix it.</p>`;
      }
      if (/^https?:/.test(it.src)) h += `<p class="tip">Linked from the web: if that site removes the file it disappears.</p>`;
    }
    if (!multi && it.type === 'text') {
      h += `<div class="subhead">Text</div>
        <label class="row"><textarea data-key="text" data-kind="text" rows="3" spellcheck="false"></textarea></label>
        <label class="row"><span>Font</span><input type="text" data-key="fontFamily" data-kind="text" list="font-list" spellcheck="false"></label>
        <p class="tip">Any Google Font name works (e.g. “Bangers”), installed fonts too.</p>
        <div class="grid2">${numField('fontSize', 'Px')}
          <select data-key="fontWeight" data-kind="text" class="num" style="padding:0 6px">
            ${[['300', 'Light'], ['400', 'Regular'], ['600', 'Semibold'], ['700', 'Bold'], ['800', 'Extra bold'], ['900', 'Black']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}
          </select></div>
        ${colorField('color', 'Color')}
        <label class="row"><span>Align</span>${seg('align', [['left', 'Left'], ['center', 'Center'], ['right', 'Right']])}</label>
        <label class="row"><span>Vertical</span>${seg('valign', [['top', 'Top'], ['middle', 'Middle'], ['bottom', 'Bottom']])}</label>
        ${checkField('italic', 'Italic')}
        ${rangeField('lineHeight', 'Line height', 0.6, 3, 0.05, 'num', '')}
        ${rangeField('letterSpacing', 'Spacing', -10, 40, 0.5, 'num', 'px')}
        <div class="subhead" data-sec="outline">Outline and shadow</div>
        <label class="row"><span>Outline</span><input type="color" data-key="strokeColor" data-kind="text"><input type="range" data-key="strokeWidth" data-kind="num" min="0" max="30" step="0.5"><output data-out="strokeWidth" data-unit="px"></output></label>
        ${checkField('shadow', 'Drop shadow')}
        <label class="row"><span>Shadow</span><input type="color" data-key="shadowColor" data-kind="text"><input type="range" data-key="shadowBlur" data-kind="num" min="0" max="80" step="1"><output data-out="shadowBlur" data-unit="px"></output></label>
        <div class="subhead" data-sec="back">Background</div>
        <label class="row"><span>Fill</span><input type="color" data-key="bgColor" data-kind="text"><input type="range" data-key="bgAlpha" data-kind="pct" min="0" max="100" step="1"><output data-out="bgAlpha" data-unit="%"></output></label>
        ${rangeField('padding', 'Padding', 0, 200, 1, 'int', 'px')}
        ${rangeField('radius', 'Corners', 0, 200, 1, 'int', 'px')}
`;
    }
    if (!multi && it.type === 'shape') {
      h += `<div class="subhead">Shape</div>
        <label class="row"><span>Type</span>${seg('shape', [['rect', 'Rectangle'], ['ellipse', 'Ellipse']])}</label>
        <label class="row"><span>Fill</span><input type="color" data-key="fill" data-kind="text"><input type="range" data-key="fillAlpha" data-kind="pct" min="0" max="100" step="1"><output data-out="fillAlpha" data-unit="%"></output></label>
        <label class="row"><span>Border</span><input type="color" data-key="borderColor" data-kind="text"><input type="range" data-key="borderWidth" data-kind="int" min="0" max="60" step="1"><output data-out="borderWidth" data-unit="px"></output></label>
        ${it.shape === 'rect' ? rangeField('radius', 'Corners', 0, Math.round(Math.min(it.w, it.h) / 2), 1, 'int', 'px') : ''}`;
    }
    if (!multi && it.type === 'web') {
      h += `<div class="subhead">Browser source</div>
        <label class="row"><input type="url" data-key="url" data-kind="url" placeholder="https://…" spellcheck="false"></label>
        <div class="btnrow">${/clips\.twitch\.tv\/embed/.test(it.url || '') ? btn('reload', 'play', 'Play the clip from the start (also on stream)', 'Play from start') : btn('reload', 'reload', 'Reload the page in the editor and in OBS', 'Reload')}</div>
        <p class="tip">${/clips\.twitch\.tv\/embed/.test(it.url || '') ? "Twitch's clip player: silent here, with sound on stream. A trigger's Show plays it from the start." : 'Alert boxes, chat, goals… The page is shown here as a preview and runs live in the OBS overlay.'}</p>`;
    }
    if (!multi && it.type === 'widget') h += widgetProps(it);
    if (!multi && it.type === 'draw') {
      h += `<div class="subhead">Drawing</div>
        <p class="muted" style="font-size:12px;margin:4px 0">${it.strokes.length} line${it.strokes.length === 1 ? '' : 's'}</p>
        <label class="row"><span>Colour</span><input type="color" id="draw-recolor" value="${esc(it.strokes.length ? it.strokes[it.strokes.length - 1].c : '#ffffff')}" title="Give every line this colour"></label>
        <div class="btnrow">${btn('drawContinue', 'pencil', 'Draw more on this drawing', 'Draw more')}${btn('drawUndo', 'undo', 'Remove the last line', 'Remove last line')}</div>`;
    }
    {
      const fxv = it.fx || 'none';
      const FX = { none: 'None', dvd: 'DVD bounce', dvdrainbow: 'Rainbow DVD bounce', spin: 'Spin', pulse: 'Pulse', float: 'Float', wiggle: 'Wiggle', rainbow: 'Rainbow', blink: 'Blink' };
      h += `<div class="subhead" data-sec="effect" data-hint="${FX[fxv]}">Effect</div>
        <label class="row"><span>Motion</span><select data-key="fx" data-kind="text">${Object.entries(FX).map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`;
      if (fxv !== 'none') {
        h += rangeField('fxSpeed', 'Speed', 0.25, 4, 0.05, 'num', '×');
        if (fxv === 'dvd') h += checkField('fxHue', 'New colour on every bounce');
        if (fxv.startsWith('dvd')) {
          const cm = it.cornerMode || 'both', mine = (S.scene.triggers || []).some((t) => t.on === 'corner' && (!t.match || t.match === 'item:' + it.id || (it.groupId && t.match === 'group:' + it.groupId)));
          h += `<label class="row"><span>Corner hit</span><select data-key="cornerMode" data-kind="text">${[['both', 'Sparks and my triggers'], ['sparks', 'Sparks only'], ['trigger', 'My triggers only'], ['none', 'Nothing']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`;
          h += `<label class="row"><span>Corners</span><select data-key="cornerLuck" data-kind="text">${[['real', 'As rare as on TV'], ['some', 'Now and then'], ['often', 'Often']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></label>`;
          if (cm !== 'sparks' && cm !== 'none') h += mine ? '<p class="tip">Your “DVD corner hit” triggers run on a corner hit. Change them in Studio → Triggers.</p>'
            : `<p class="tip">No trigger reacts to this yet.</p><div class="btnrow">${btn('cornerTrigger', 'plus', 'Make a trigger in Studio → Triggers for when this hits a corner', 'Make a corner trigger')}</div>`;
          if (cm === 'both' || cm === 'sparks') h += `<div class="btnrow">${btn('cornerDemo', 'play', 'Show the sparks here once', 'Try the sparks')}</div>`;
        }
        if (it.groupId) h += checkField('fxSolo', grp ? 'Each item on its own, not as one group' : 'On its own, not with the group');
        h += `<label class="row check"><input type="checkbox" id="fx-preview" ${renderer.previewFx ? 'checked' : ''}> Play effects in the editor</label>
          <p class="tip">${fxv.startsWith('dvd') ? (it.groupId && !it.fxSolo ? 'The whole group bounces around the stream frame together.' : 'Bounces around the stream frame, starting where you placed it.') + ' ' : ''}Effects always run on stream, whatever you choose here. The selection frame stays where the item is placed.</p>`;
      }
    }
    {
      const IN = { none: 'None', fade: 'Fade in', pop: 'Pop', left: 'Slide in from the left', right: 'Slide in from the right', top: 'Slide in from the top', bottom: 'Slide in from the bottom', drop: 'Drop in and bounce', spin: 'Spin in' };
      const OUT = { none: 'None', fade: 'Fade out', pop: 'Shrink', left: 'Slide out to the left', right: 'Slide out to the right', top: 'Slide out at the top', bottom: 'Slide out at the bottom', drop: 'Fall down', spin: 'Spin out' };
      const a = it.showIn || 'none', b = it.showOut || 'none', opts = (o) => Object.entries(o).map(([v, l]) => `<option value="${v}">${l}</option>`).join('');
      h += `<div class="subhead" data-sec="show" data-hint="${a === 'none' && b === 'none' ? 'None' : a !== 'none' ? IN[a] : OUT[b]}">Show and hide</div>
        <label class="row"><span>Comes in</span><select data-key="showIn" data-kind="text">${opts(IN)}</select></label>
        <label class="row"><span>Goes out</span><select data-key="showOut" data-kind="text">${opts(OUT)}</select></label>`;
      if (a !== 'none' || b !== 'none') {
        h += rangeField('showTime', 'Time', 0.1, 3, 0.1, 'num', ' s')
          + `<div class="btnrow">${btn('showDemo', 'play', 'Play it here once. Nothing changes on stream', 'Try it')}</div>`;
      }
      h += `<p class="tip">Plays whenever this is shown or hidden: by a trigger, a scene, the Stream Deck or the eye button.${grp ? ' The group moves as one piece.' : ''}</p>`;
    }
    const vids = sel.filter((i) => i.type === 'video');
    if (multi && vids.length) {
      const allStopped = vids.every((v) => v.playing === false);
      h += `<div class="subhead">Videos (${vids.length})</div>`
        + `<div class="btnrow">${btn('vplay', 'play', 'Play all from the start (also on stream)', 'Play all')}${btn('vstop', 'stop', 'Stop all and rewind (also on stream)', 'Stop all')}`
        + `<span class="muted" style="align-self:center;font-size:12px">${allStopped ? 'Stopped' : vids.some((v) => v.playing === false) ? 'Some stopped' : 'Playing'}</span></div>`
        + soundRow(vids.every((v) => v.muted));
    }
    h += `<div class="btnrow pp-foot">
      ${btn('duplicate', 'copy', 'Duplicate (Ctrl+D)', 'Duplicate')}
      ${btn('lock', it.locked ? 'unlock' : 'lock', 'Lock / unlock (L)', it.locked ? 'Unlock' : 'Lock')}
      <span class="spacer"></span>
      <button class="btn danger" data-cmd="delete" title="Delete (Del)">${icon('trash', 15)}<span>Delete</span></button></div>`;
    el.innerHTML = h;
    foldSections(el);
    if (aired.length) { // what would change the stream is switched off (the server refuses it as well)
      const ok = ['name', 'locked', ...SCENE_FIELDS], cmds = ['hide', 'lock', 'delete', 'duplicate', 'sceneCopy', 'aspect', 'center', 'fit', 'fill', 'natural', 'flipX', 'flipY', 'group', 'ungroup', 'leaveGroup'];
      for (const f of el.querySelectorAll('input, select, textarea')) if (f.id !== 'group-name' && !ok.includes(f.dataset.key)) f.disabled = true;
      for (const b of el.querySelectorAll('[data-set], [data-cmd]')) if (b.dataset.set || !(cmds.includes(b.dataset.cmd) || /^align/.test(b.dataset.cmd))) b.disabled = true;
    }
    if (S.perm === 'run') { // the design is off limits, running it is not
      const cmds = /^(hide|vplay|vstop|timer\w+|goal\w+)$/;
      for (const f of el.querySelectorAll('input, select, textarea')) f.disabled = true;
      for (const b of el.querySelectorAll('[data-set], [data-cmd]')) if (b.dataset.set || !cmds.test(b.dataset.cmd)) b.disabled = true;
    }
    updatePropValues(true);
  }

  // Fill inputs from the first selected item without touching the field being typed in.
  function updatePropValues(force) {
    if (S.zoneSel) { updateZoneValues(); return; }
    const sel = selItems(), it = sel[0];
    if (!it) return;
    for (const inp of $$('#props [data-key]')) {
      const key = inp.dataset.key, kind = inp.dataset.kind;
      const src = sel.find((i) => i[key] !== undefined) || it; // e.g. volume comes from the first video
      const v = src[key];
      if (v === undefined) continue;
      // The number next to a slider, also while you drag it. As many decimals as the slider's steps have.
      const out = inp.type === 'range' && $(`#props output[data-out="${key}"]`);
      if (out) out.textContent = (kind === 'pct' ? Math.round(v * 100) : Number(Number(v).toFixed((inp.step.split('.')[1] || '').length))) + (out.dataset.unit || '');
      if (!force && inp === document.activeElement) continue; // never change what you are typing or dragging
      if (kind === 'check') inp.checked = !!v;
      else if (kind === 'pct') inp.value = Math.round(v * 100);
      else if (kind === 'num' && inp.type === 'number') inp.value = Math.round(v * 10) / 10;
      else inp.value = v;
    }
    for (const sg of $$('#props [data-seg]')) {
      const v = it[sg.dataset.seg];
      for (const b of $$('button', sg)) b.classList.toggle('on', b.dataset.val === v);
    }
    for (const k of ['flipX', 'flipY']) { const b = $(`#props [data-cmd="${k}"]`); if (b) b.classList.toggle('on', !!it[k]); }
  }

  function parseInput(inp) {
    const kind = inp.dataset.kind;
    if (kind === 'check') return inp.checked;
    if (kind === 'text') return inp.value;
    if (kind === 'url') return inp.value.trim();
    const n = Number(inp.value);
    if (!Number.isFinite(n) || inp.value === '') return undefined;
    if (kind === 'pct') return clamp(n / 100, 0, 1);
    if (kind === 'int') return Math.round(n);
    return n;
  }
  function applyProp(key, value) {
    if (value === undefined) return;
    for (const it of selItems()) {
      // Turning the volume up means you want to hear it: unmute.
      if (key === 'volume' && it.type === 'video' && value > 0) it.muted = false;
      if (key === 'url' && value && !/^https?:\/\//i.test(value)) continue;
      if (!(key in it) && key !== 'opacity' && !/^(show|fx)/.test(key)) continue;
      if ((key === 'w' || key === 'h')) {
        value = Math.max(1, value);
        if (S.keepAspect) {
          const ratio = it.w / it.h;
          const cx = it.x + it.w / 2, cy = it.y + it.h / 2;
          if (key === 'w') { it.w = value; it.h = Math.max(1, Math.round(value / ratio)); }
          else { it.h = value; it.w = Math.max(1, Math.round(value * ratio)); }
          it.x = Math.round(cx - it.w / 2); it.y = Math.round(cy - it.h / 2);
          continue;
        }
      }
      it[key] = value;
    }
    liveRefresh();
    if (key === 'name') { $('#props-title').textContent = value; }
  }
  const propsEl = $('#props');
  propsEl.addEventListener('focusin', () => { S.propBefore = snap(); });
  propsEl.addEventListener('input', (e) => {
    const inp = e.target.closest('[data-key]');
    if (!inp) return;
    if (S.propBefore === null) S.propBefore = snap();
    applyProp(inp.dataset.key, parseInput(inp));
    sendLive();
  });
  propsEl.addEventListener('change', (e) => {
    const inp = e.target.closest('[data-key]');
    if (!inp) return;
    if (inp.dataset.key === 'fx' && inp.value !== 'none') renderer.previewFx = true; // picked one: you want to see it
    applyProp(inp.dataset.key, parseInput(inp));
    if (inp.dataset.key === 'fx' && inp.value === 'dvd') applyProp('fxHue', false); // plain, until you tick the new colours
    commitProps();
    if (['url', 'shape', 'w', 'h', 'volume', 'fx', 'timerMode', 'showIn', 'showOut', 'cornerMode'].includes(inp.dataset.key)) renderProps();
    if (/^show/.test(inp.dataset.key)) renderer.demoShow([...S.sel], { showIn: 'in', showOut: 'out' }[inp.dataset.key] || 'both'); // a look at what you picked
  });
  // Drawing colour and effect preview (not plain item properties).
  propsEl.addEventListener('change', (e) => {
    if (e.target.id === 'timer-dur' || e.target.id === 'timer-max') {
      const it = selItems()[0];
      const sec = e.target.value.trim() === '' && e.target.id === 'timer-max' ? 0 : parseDuration(e.target.value);
      if (!it || !Number.isFinite(sec) || (e.target.id === 'timer-dur' && sec < 1)) { toast('Write a time like 5:00, 1:30:00, 90s or 10m', 'warn'); renderProps(); return; }
      mutate(() => {
        if (e.target.id === 'timer-max') it.maxSec = sec;
        else { it.durationSec = sec; if (!it.running) it.remainingSec = sec; }
      });
      return;
    }
    if (e.target.id === 'draw-recolor') {
      const c = e.target.value;
      mutate(() => selItems().forEach((it) => { if (it.type === 'draw') it.strokes.forEach((st) => { st.c = c; }); }));
    } else if (e.target.id === 'fx-preview') {
      renderer.previewFx = e.target.checked;
      localStorage.setItem('sc-preview-fx', renderer.previewFx ? '1' : '0');
      renderer.render(S.scene.items);
    }
  });
  // Group name field (not an item property).
  propsEl.addEventListener('change', (e) => {
    if (e.target.id !== 'group-name') return;
    const g = selectedGroup(), val = e.target.value.trim().slice(0, 120);
    if (g && val && val !== g.name) mutate(() => { g.name = val; });
  });
  function commitProps() {
    if (S.propBefore !== null && snap() !== S.propBefore) { pushHistory(S.propBefore); save(); }
    S.propBefore = snap();
  }
  propsEl.addEventListener('click', (e) => {
    const set = e.target.closest('[data-set]');
    if (set) {
      const key = set.dataset.set, val = set.dataset.val;
      mutate(() => selItems().forEach((it) => { it[key] = val; }));
      return;
    }
    const b = e.target.closest('[data-cmd]');
    if (b) runCmd(b.dataset.cmd);
  });
  // Drag the little X/Y/W/H labels to scrub values.
  propsEl.addEventListener('pointerdown', (e) => {
    const lab = e.target.closest('[data-scrub]');
    if (!lab) return;
    e.preventDefault();
    const key = lab.dataset.scrub, step = Number(lab.dataset.step) || 1;
    const it = selItems()[0];
    if (!it) return;
    const before = snap(), start = e.clientX, v0 = it[key];
    lab.setPointerCapture(e.pointerId);
    const move = (ev) => { applyProp(key, Math.round(v0 + (ev.clientX - start) * step * (ev.shiftKey ? 10 : 1))); sendLive(); };
    const up = () => {
      lab.removeEventListener('pointermove', move);
      lab.removeEventListener('pointerup', up);
      if (snap() !== before) { pushHistory(before); save(); }
    };
    lab.addEventListener('pointermove', move);
    lab.addEventListener('pointerup', up);
  });

  function runCmd(cmd) {
    const C = {
      delete: deleteSel, duplicate: () => duplicateSelection(), copy: copySel, cut: cutSel,
      paste: () => pasteItems(), pasteHere: () => pasteItems(S.ctxPoint),
      front: () => reorder('front'), forward: () => reorder('forward'), backward: () => reorder('backward'), back: () => reorder('back'),
      alignL: () => align('left'), alignC: () => align('hcenter'), alignR: () => align('right'),
      alignT: () => align('top'), alignM: () => align('vmiddle'), alignB: () => align('bottom'),
      center: centerOnStage, fit: () => fitToStage(false), fill: () => fitToStage(true), natural: naturalSize,
      flipX: () => toggleFlag('flipX'), flipY: () => toggleFlag('flipY'), lock: () => toggleFlag('locked'), hide: () => toggleFlag('visible'), pin: togglePin,
      aspect: () => { S.keepAspect = !S.keepAspect; renderProps(); },
      group: groupSel, ungroup: ungroupSel, leaveGroup: removeFromGroup,
      vplay: () => mutate(() => selItems().filter((i) => i.type === 'video').forEach((v) => { v.playing = true; v.playToken = Date.now(); })),
      vstop: () => mutate(() => selItems().filter((i) => i.type === 'video').forEach((v) => { v.playing = false; })),
      mute: () => {
        const vids = selItems().filter((i) => i.type === 'video');
        if (!vids.length) return;
        const mute = !vids.every((v) => v.muted);
        mutate(() => vids.forEach((v) => { v.muted = mute; if (!mute && !v.volume) v.volume = 1; }));
      },
      reload: () => mutate(() => selItems().forEach((it) => { if (it.type === 'web') it.nonce = Date.now(); })),
      sceneCopy: copyForScene,
      alertLooks: () => { const it = selItems()[0]; if (it && it.widget === 'alerts' && SC.openAlerts) SC.openAlerts(it.id); },
      wtest: () => {
        const it = selItems()[0];
        if (!it || it.type !== 'widget') return;
        fetch(apiBase() + '/widgets/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: it.id }) })
          .then((r) => r.json()).then((j) => { if (j.error) toast(j.error, 'error'); else if (!j.overlays) toast('Shown here. No OBS overlay is open right now.', 'info', 2500); })
          .catch(() => toast('Could not reach the server', 'error'));
      },
      drawContinue: () => { const it = selItems()[0]; if (it && it.type === 'draw') setDrawMode(true, it.id); },
      drawUndo: () => mutate(() => { const it = selItems()[0]; if (it && it.type === 'draw' && it.strokes.length) it.strokes.pop(); }),
      timerStart: () => timerCmd('start'), timerPause: () => timerCmd('pause'), timerReset: () => timerCmd('reset'),
      timerPlus: () => timerCmd('add', 60), timerMinus: () => timerCmd('add', -60),
      goalPlus: () => mutate(() => selItems().forEach((it) => { if (it.widget === 'goal') it.current += 1; })),
      goalMinus: () => mutate(() => selItems().forEach((it) => { if (it.widget === 'goal') it.current = Math.max(0, it.current - 1); })),
      goalReset: () => mutate(() => selItems().forEach((it) => { if (it.widget === 'goal') it.current = 0; })),
      addText, addShape, addWeb, addZone: () => addZone(S.ctxPoint), importFile: () => $('#file-input').click(),
      showDemo: () => renderer.demoShow([...S.sel], 'both'),
      cornerTrigger: () => { const it = selItems()[0]; if (it && SC.addTrigger) { SC.showTab('triggers'); SC.addTrigger({ name: 'Corner hit', on: 'corner', match: it.groupId && !it.fxSolo ? 'group:' + it.groupId : 'item:' + it.id, cooldown: 0 }); } },
      cornerDemo: () => { const b = vbounds(selItems()), x = (b.l + b.r) / 2 < stageW() / 2 ? 0 : stageW(), y = (b.t + b.b) / 2 < stageH() / 2 ? 0 : stageH(); renderer.cornerBurst(x, y); },
      fitStage, fitAll, togglePreview: () => setPreview({ visible: !S.scene.preview.visible }),
      selectAll: () => setSel(S.scene.items.filter((i) => i.visible && !i.locked).map((i) => i.id)),
      logout: async () => { await fetch(SC_BASE + '/auth/logout', { method: 'POST' }); location.href = SC_BASE + '/login'; },
    };
    if (C[cmd]) C[cmd]();
    else if (/^tree/.test(cmd) && window.SC && SC.treeCmd) SC.treeCmd(cmd);
  }

  // ------------------------------------------------------------------ stream preview
  const PREVIEW_TIPS = {
    twitch: 'The Twitch player runs a few seconds behind. If this overlay is already in OBS you will see it twice: the delayed copy is what viewers see.',
    screen: 'Pick the OBS window or a fullscreen projector for a near-zero-delay preview. The capture is fit into the frame.',
    camera: 'Start “Virtual Camera” in OBS and pick it here: you get the exact OBS output with almost no delay.',
    none: 'The checkerboard is your transparent stream area.',
  };
  let previewKey = '';
  function updatePreview() {
    const p = S.scene.preview;
    previewEl.style.opacity = p.opacity;
    let key = p.visible ? `${p.source}|${p.channel}` : 'hidden';
    if (p.visible && (p.source === 'screen' || p.source === 'camera')) key += '|' + (S.capture && S.capture.source === p.source ? S.capture.id : 'off');
    if (key === previewKey) return;
    previewKey = key;
    previewEl.innerHTML = '';
    if (!p.visible) return;
    if (p.source === 'twitch' && p.channel) {
      makeTwitchPlayer(p.channel);
    } else if ((p.source === 'screen' || p.source === 'camera') && S.capture && S.capture.source === p.source) {
      const v = document.createElement('video');
      v.muted = true; v.autoplay = true; v.playsInline = true;
      v.srcObject = S.capture.stream;
      previewEl.appendChild(v);
    } else {
      const msg = p.source === 'twitch' ? 'Enter a Twitch channel in the sidebar'
        : p.source === 'screen' ? 'Click “Choose window…” in the sidebar'
          : p.source === 'camera' ? 'Click “Start camera” in the sidebar' : '';
      previewEl.innerHTML = `<div class="pv-placeholder">${stageW()} × ${stageH()}<small>${esc(msg)}</small></div>`;
    }
  }
  // ------------------------------------------------------------------ player (Twitch preview) controls
  // The Twitch preview uses Twitch's official embeddable player, so the editor can play/pause it,
  // change its sound and quality and reload it. These settings are yours only (this browser).
  const PL = { player: null, ready: false, state: 'loading', qualities: [], channel: '', gen: 0 };
  const plPrefs = Object.assign({ muted: true, volume: 0.5, quality: 'auto' }, readJsonLS('sc-player', {}));
  const savePl = () => localStorage.setItem('sc-player', JSON.stringify(plPrefs));
  let twitchJs = null;
  function loadTwitchJs() {
    if (window.Twitch && window.Twitch.Player) return Promise.resolve();
    if (!twitchJs) {
      twitchJs = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'https://player.twitch.tv/js/embed/v1.js';
        s.onload = resolve;
        s.onerror = () => { twitchJs = null; reject(new Error('blocked')); };
        document.head.appendChild(s);
      });
    }
    return twitchJs;
  }
  function plainTwitchFrame(channel) {
    // Fallback when Twitch's player script can't load (blocked by an extension, offline): no controls.
    const f = document.createElement('iframe');
    f.src = `https://player.twitch.tv/?channel=${encodeURIComponent(channel)}&parent=${encodeURIComponent(location.hostname)}&muted=true&autoplay=true`;
    f.allow = 'autoplay; fullscreen';
    f.tabIndex = -1;
    previewEl.innerHTML = '';
    previewEl.appendChild(f);
  }
  function makeTwitchPlayer(channel) {
    const gen = ++PL.gen;
    Object.assign(PL, { player: null, ready: false, state: 'loading', qualities: [], channel });
    const box = document.createElement('div');
    box.id = 'twitch-player-' + gen;
    box.className = 'twitch-player';
    previewEl.appendChild(box);
    renderPlayerPop();
    loadTwitchJs().then(() => {
      if (gen !== PL.gen || !document.getElementById(box.id)) return; // the preview changed meanwhile
      const pl = new window.Twitch.Player(box.id, {
        channel, parent: [location.hostname], width: '100%', height: '100%', autoplay: true, muted: plPrefs.muted,
      });
      PL.player = pl;
      const E = window.Twitch.Player;
      pl.addEventListener(E.READY, () => {
        if (gen !== PL.gen) return;
        PL.ready = true;
        try { pl.setMuted(plPrefs.muted); pl.setVolume(plPrefs.volume); } catch { /* player not fully up yet */ }
        renderPlayerPop();
      });
      pl.addEventListener(E.PLAYING, () => {
        if (gen !== PL.gen) return;
        PL.state = 'playing';
        try {
          PL.qualities = pl.getQualities() || [];
          if (plPrefs.quality !== 'auto' && PL.qualities.some((q) => q.group === plPrefs.quality)) pl.setQuality(plPrefs.quality);
        } catch { /* qualities come later */ }
        renderPlayerPop();
      });
      pl.addEventListener(E.PAUSE, () => { if (gen === PL.gen) { PL.state = 'paused'; renderPlayerPop(); } });
      pl.addEventListener(E.OFFLINE, () => { if (gen === PL.gen) { PL.state = 'offline'; renderPlayerPop(); } });
      pl.addEventListener(E.ONLINE, () => { if (gen === PL.gen && PL.state === 'offline') { PL.state = 'loading'; renderPlayerPop(); } });
    }).catch(() => {
      if (gen !== PL.gen) return;
      PL.state = 'nocontrols';
      plainTwitchFrame(channel);
      renderPlayerPop();
    });
  }
  const playerPop = $('#player-pop');
  function renderPlayerPop() {
    $('#btn-player').classList.toggle('on', !playerPop.hidden);
    if (playerPop.hidden) return;
    const p = S.scene.preview;
    const twitch = p.visible && p.source === 'twitch' && p.channel;
    let h = `<h3>${icon('play', 13)}Player</h3>`;
    if (!twitch) {
      h += `<p class="tip">${!p.visible ? 'The stream preview is hidden. Show it with the Preview button (H).' : p.source === 'twitch' ? 'Enter a Twitch channel under the preview source (arrow next to Preview).' : 'Player controls are for the Twitch preview. Screen and camera previews are controlled from the preview source menu.'}</p>`;
    } else if (PL.state === 'nocontrols') {
      h += `<p class="tip">Twitch's player script couldn't load (an ad or tracker blocker may block player.twitch.tv), so the preview runs without controls.</p>
        <div class="btnrow"><button class="btn small" data-pl="reload">${icon('reload', 14)}<span>Try again</span></button></div>`;
    } else {
      const st = { loading: 'Loading…', playing: '● Live', paused: 'Paused', offline: 'Offline' }[PL.state] || '';
      const vol = Math.round(plPrefs.volume * 100);
      h += `<div class="pl-state ${PL.state}">#${esc(PL.channel)} <span>${st}</span></div>
        <div class="btnrow">
          <button class="btn small" data-pl="toggle" ${PL.ready && PL.state !== 'offline' ? '' : 'disabled'}>${icon(PL.state === 'paused' ? 'play' : 'pause', 14)}<span>${PL.state === 'paused' ? 'Play' : 'Pause'}</span></button>
          <button class="btn small" data-pl="live" ${PL.ready && PL.state !== 'offline' ? '' : 'disabled'} title="Jump back to live">${icon('live', 14)}<span>Go live</span></button>
          <button class="btn small" data-pl="reload" title="Reload the player">${icon('reload', 14)}<span>Reload</span></button>
        </div>
        <label class="row"><span>Sound</span>
          <button type="button" class="btn icon small ${plPrefs.muted ? '' : 'on'}" data-pl="mute" title="${plPrefs.muted ? 'Muted: click to hear the stream here' : 'Mute'}">${icon(plPrefs.muted ? 'mute' : 'volume', 15)}</button>
          <input type="range" id="pl-volume" min="0" max="100" step="1" value="${vol}"><output>${vol}%</output></label>
        <label class="row"><span>Quality</span><select id="pl-quality">
          <option value="auto">Auto</option>${PL.qualities.filter((q) => q.group && q.group !== 'auto').map((q) => `<option value="${esc(q.group)}" ${plPrefs.quality === q.group ? 'selected' : ''}>${esc(q.name || q.group)}</option>`).join('')}
        </select></label>
        <p class="tip">Only for you: the preview's sound and quality never reach the stream. It starts muted so it doesn't echo your stream audio.</p>`;
    }
    playerPop.innerHTML = h;
  }
  function openPlayerPop() {
    playerPop.hidden = false;
    const b = $('#btn-player').getBoundingClientRect(), wrap = $('#canvas-wrap').getBoundingClientRect();
    playerPop.style.left = clamp(b.left - wrap.left, 8, wrap.width - 300) + 'px';
    renderPlayerPop();
  }
  playerPop.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pl]');
    if (!b) return;
    const pl = PL.player;
    switch (b.dataset.pl) {
      case 'toggle': if (pl) { if (PL.state === 'paused') pl.play(); else pl.pause(); } break;
      case 'live': if (pl) { pl.setChannel(PL.channel); pl.play(); } break;
      case 'reload': previewKey = null; updatePreview(); break;
      case 'mute':
        plPrefs.muted = !plPrefs.muted;
        if (!plPrefs.muted && !plPrefs.volume) plPrefs.volume = 0.3;
        savePl();
        if (pl) { pl.setMuted(plPrefs.muted); pl.setVolume(plPrefs.volume); }
        break;
    }
    renderPlayerPop();
  });
  playerPop.addEventListener('input', (e) => {
    if (e.target.id === 'pl-volume') {
      plPrefs.volume = Number(e.target.value) / 100;
      // Turning the sound up means you want to hear it.
      if (plPrefs.volume > 0 && plPrefs.muted) { plPrefs.muted = false; if (PL.player) PL.player.setMuted(false); }
      if (PL.player) PL.player.setVolume(plPrefs.volume);
      e.target.parentElement.querySelector('output').textContent = e.target.value + '%';
      savePl();
    }
  });
  playerPop.addEventListener('change', (e) => {
    if (e.target.id === 'pl-volume') renderPlayerPop();
    if (e.target.id === 'pl-quality') {
      plPrefs.quality = e.target.value;
      savePl();
      if (PL.player) PL.player.setQuality(plPrefs.quality === 'auto' ? 'auto' : plPrefs.quality);
    }
  });
  playerPop.addEventListener('keydown', (e) => e.stopPropagation());

  function updatePreviewPanel() {
    const p = S.scene.preview;
    $('#pv-visible').checked = p.visible;
    $('#pv-source').value = p.source;
    if (document.activeElement !== $('#pv-channel')) $('#pv-channel').value = p.channel;
    $('#pv-opacity').value = p.opacity;
    $('#pv-opacity-out').textContent = Math.round(p.opacity * 100) + '%';
    $('#pv-channel-row').hidden = p.source !== 'twitch';
    $('#pv-device-row').hidden = p.source !== 'camera';
    $('#pv-capture-row').hidden = !(p.source === 'screen' || p.source === 'camera');
    const live = S.capture && S.capture.source === p.source;
    $('#pv-capture').textContent = live ? 'Stop' : p.source === 'screen' ? 'Choose window…' : 'Start camera';
    $('#pv-capture-state').textContent = live ? '● live' : '';
    $('#pv-tip').textContent = PREVIEW_TIPS[p.source] || '';
    if (document.activeElement !== $('#pv-second')) $('#pv-second').value = (S.scene.chat && S.scene.chat.second) || '';
    updateChannelSwitch();
    $('#btn-preview').classList.toggle('on', p.visible);
    renderPlayerPop();
  }
  // Second channel: one canvas for two Twitch channels. Only the active one's chat and events count.
  const chanName = (v) => String(v || '').trim().toLowerCase().replace(/^.*twitch\.tv\//, '').replace(/[^a-z0-9_]/g, '').slice(0, 25);
  function homeChannel() {
    const c = S.scene.chat || {}, p = S.scene.preview;
    return S.twitchHome || c.channel || (p.source === 'twitch' ? p.channel.toLowerCase() : '');
  }
  function setChannel(useSecond) {
    const c = S.scene.chat;
    if (!c || (useSecond && !c.second)) return;
    const home = homeChannel();
    if (!c.channel && home) c.channel = home; // so the canvas still knows its own channel while the preview shows the other one
    c.useSecond = !!useSecond;
    if (S.scene.preview.source === 'twitch') S.scene.preview.channel = useSecond ? c.second : home;
    save();
    updatePreview();
    updatePreviewPanel();
  }
  function updateChannelSwitch() {
    const c = S.scene.chat || {}, sw = $('#ch-switch');
    sw.hidden = !c.second;
    if (!c.second) return;
    const html = [[false, homeChannel() || 'Your channel'], [true, c.second]]
      .map(([v, n]) => `<button class="${!!c.useSecond === v ? 'on' : ''}" data-second="${v ? 1 : 0}">${esc(n)}</button>`).join('');
    if (sw.innerHTML !== html) sw.innerHTML = html;
  }
  $('#ch-switch').addEventListener('click', (e) => {
    const b = e.target.closest('[data-second]');
    if (b) setChannel(b.dataset.second === '1');
  });
  $('#pv-second').addEventListener('change', (e) => {
    const c = S.scene.chat || (S.scene.chat = { channel: '' });
    const v = chanName(e.target.value);
    if (v && v === homeChannel()) { e.target.value = c.second || ''; toast('That is already your channel', 'warn'); return; }
    if (c.useSecond) {
      if (v) { c.second = v; setChannel(true); } else { setChannel(false); c.second = ''; save(); }
    } else { c.second = v; save(); }
    e.target.value = v;
    updatePreviewPanel();
    if (window.SC && SC.onRender) SC.onRender();
  });
  $('#pv-second').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });

  function setPreview(patch) {
    Object.assign(S.scene.preview, patch);
    if (S.capture && S.capture.source !== S.scene.preview.source) stopCapture();
    save();
    updatePreview();
    updatePreviewPanel();
  }
  function stopCapture() {
    if (!S.capture) return;
    S.capture.stream.getTracks().forEach((t) => t.stop());
    S.capture = null;
  }
  async function startCapture() {
    const p = S.scene.preview;
    stopCapture();
    try {
      let stream;
      if (p.source === 'screen') {
        stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30 } }, audio: false });
      } else {
        const video = { width: { ideal: stageW() }, height: { ideal: stageH() } };
        if (p.deviceId) video.deviceId = { exact: p.deviceId };
        try { stream = await navigator.mediaDevices.getUserMedia({ video, audio: false }); }
        catch (err) {
          if (!p.deviceId) throw err;
          delete video.deviceId;
          stream = await navigator.mediaDevices.getUserMedia({ video, audio: false });
        }
        refreshDevices();
      }
      const cap = { stream, source: p.source, id: rid() };
      S.capture = cap;
      stream.getVideoTracks()[0].addEventListener('ended', () => {
        if (S.capture === cap) { S.capture = null; previewKey = ''; updatePreview(); updatePreviewPanel(); }
      });
    } catch (err) {
      if (err.name !== 'NotAllowedError') toast('Could not start capture: ' + err.message, 'error');
    }
    previewKey = '';
    updatePreview();
    updatePreviewPanel();
  }
  async function refreshDevices() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const sel = $('#pv-device');
    sel.innerHTML = '<option value="">Default camera</option>' + devs.map((d, i) =>
      `<option value="${esc(d.deviceId)}">${esc(d.label || 'Camera ' + (i + 1))}</option>`).join('');
    sel.value = S.scene.preview.deviceId || '';
  }
  $('#pv-visible').addEventListener('change', (e) => setPreview({ visible: e.target.checked }));
  $('#pv-source').addEventListener('change', (e) => {
    setPreview({ source: e.target.value, visible: true });
    if (e.target.value === 'camera') refreshDevices();
  });
  $('#pv-channel').addEventListener('change', (e) => setPreview({ channel: e.target.value.trim().replace(/^.*twitch\.tv\//i, '').replace(/[^a-zA-Z0-9_]/g, '') }));
  $('#pv-channel').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.target.blur(); });
  $('#pv-device').addEventListener('change', (e) => { setPreview({ deviceId: e.target.value }); if (S.capture) startCapture(); });
  $('#pv-opacity').addEventListener('input', (e) => setPreview({ opacity: Number(e.target.value) }));
  $('#pv-capture').addEventListener('click', () => {
    if (S.capture && S.capture.source === S.scene.preview.source) { stopCapture(); previewKey = ''; updatePreview(); updatePreviewPanel(); }
    else startCapture();
  });

  // ------------------------------------------------------------------ menus
  function hideMenus() { $('#ctxmenu').hidden = true; $('#usermenu').hidden = true; $('#canvas-menu').hidden = true; }
  function showMenuAt(menu, x, y) {
    menu.hidden = false;
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  }
  function showContextMenu(x, y) {
    const sel = selItems();
    const entry = (cmd, ic, label, kbd = '') => `<button data-cmd="${cmd}">${icon(ic, 15)}${label}${kbd ? `<kbd>${kbd}</kbd>` : ''}</button>`;
    const hasClip = readJsonLS('sc-clipboard', []).length > 0;
    S.ctxPoint = toWorld(x, y);
    let h;
    if (sel.length) {
      const it = sel[0];
      const grouping = sel.length > 1 && !selectedGroup() ? entry('group', 'group', 'Group', 'Ctrl+G') : '';
      const ungrouping = sel.some((i) => i.groupId)
        ? (selectedGroup() ? entry('ungroup', 'ungroup', 'Ungroup', 'Ctrl+Shift+G') : entry('leaveGroup', 'ungroup', 'Remove from group')) : '';
      const sound = sel.some((i) => i.type === 'video')
        ? entry('mute', sel.filter((i) => i.type === 'video').every((v) => v.muted) ? 'volume' : 'mute',
          sel.filter((i) => i.type === 'video').every((v) => v.muted) ? 'Unmute on stream' : 'Mute on stream') : '';
      h = entry('duplicate', 'copy', 'Duplicate', 'Ctrl+D') + entry('copy', 'copy', 'Copy', 'Ctrl+C') + entry('cut', 'copy', 'Cut', 'Ctrl+X') +
        (hasClip ? entry('pasteHere', 'copy', 'Paste here', 'Ctrl+V') : '') + '<hr>' +
        (grouping || ungrouping ? grouping + ungrouping + '<hr>' : '') + (sound ? sound + '<hr>' : '') +
        entry('front', 'front', 'Bring to front', 'Ctrl+]') + entry('forward', 'front', 'Bring forward', ']') +
        entry('backward', 'back', 'Send backward', '[') + entry('back', 'back', 'Send to back', 'Ctrl+[') +
        (sel.every((i) => i.pinned) ? entry('pin', 'pin', 'Unpin from top') : entry('pin', 'pin', 'Pin to top')) + '<hr>' +
        entry('center', 'center', 'Center on stream') + entry('fit', 'fit', 'Fit to stream') + entry('fill', 'expand', 'Fill stream') + '<hr>' +
        entry('lock', it.locked ? 'unlock' : 'lock', it.locked ? 'Unlock' : 'Lock', 'L') + (sel.every((i) => !i.visible) ? entry('hide', 'eye', 'Show on stream') : entry('hide', 'eyeoff', 'Hide from stream')) +
        entry('delete', 'trash', 'Delete', 'Del');
    } else {
      h = (hasClip ? entry('pasteHere', 'copy', 'Paste here', 'Ctrl+V') : '') + entry('importFile', 'upload', 'Import files…') + entry('addText', 'text', 'Add text', 'T') +
        entry('addShape', 'shape', 'Add shape') + entry('addWeb', 'web', 'Add browser source') + entry('addZone', 'zone', 'Add zone here') + '<hr>' +
        entry('togglePreview', S.scene.preview.visible ? 'eyeoff' : 'eye', S.scene.preview.visible ? 'Hide preview' : 'Show preview', 'H') +
        entry('fitStage', 'fit', 'Zoom to stream', 'F') + entry('fitAll', 'expand', 'Zoom to everything', 'Shift+F') +
        entry('selectAll', 'check', 'Select all', 'Ctrl+A');
    }
    const menu = $('#ctxmenu');
    menu.innerHTML = h;
    showMenuAt(menu, x, y);
  }
  for (const m of ['#ctxmenu', '#usermenu']) {
    $(m).addEventListener('click', (e) => {
      const b = e.target.closest('[data-cmd]');
      if (!b) return;
      hideMenus();
      runCmd(b.dataset.cmd);
    });
  }
  document.addEventListener('pointerdown', (e) => { if (!e.target.closest('.menu') && !e.target.closest('#btn-user') && !e.target.closest('#canvas-switch')) hideMenus(); });

  // ------------------------------------------------------------------ modals & toasts
  function modal({ title, body, buttons }) {
    return new Promise((resolve) => {
      const back = document.createElement('div');
      back.className = 'modal-back';
      back.innerHTML = `<div class="modal"><header>${esc(title)}</header><div class="body">${body}</div><footer>${buttons.map((b, i) =>
        `<button class="btn ${b.primary ? 'primary' : ''}" data-i="${i}">${esc(b.label)}</button>`).join('')}</footer></div>`;
      $('#modal-root').appendChild(back);
      const close = (val) => { back.remove(); resolve(val); };
      back.addEventListener('pointerdown', (e) => { if (e.target === back) close(null); });
      back.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') close(null);
        if (e.key === 'Enter' && e.target.tagName === 'INPUT') { const p = buttons.findIndex((b) => b.primary); if (p >= 0) close(buttons[p].value(back)); }
      });
      back.querySelector('footer').addEventListener('click', (e) => {
        const b = e.target.closest('[data-i]');
        if (b) close(buttons[b.dataset.i].value ? buttons[b.dataset.i].value(back) : null);
      });
      hydrateIcons(back);
      const first = back.querySelector('input, button.primary');
      if (first) setTimeout(() => first.focus(), 0);
      back._close = close;
    });
  }
  function promptModal({ title, label, value = '', placeholder = '', note = '' }) {
    return modal({
      title,
      body: `<label class="row"><span>${esc(label)}</span><input type="text" id="prompt-input" value="${esc(value)}" placeholder="${esc(placeholder)}" spellcheck="false"></label>${note ? `<p class="note">${esc(note)}</p>` : ''}`,
      buttons: [{ label: 'Cancel' }, { label: 'Add', primary: true, value: (root) => $('#prompt-input', root).value }],
    });
  }
  function toast(msg, kind = 'info', ms = 3500, withBar = false) {
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.innerHTML = `<div class="msg"></div>${withBar ? '<div class="bar"><i></i></div>' : ''}`;
    $('.msg', el).textContent = msg;
    $('#toasts').appendChild(el);
    const api = {
      el,
      close: () => el.remove(),
      set: (m) => { $('.msg', el).textContent = m; },
      progress: (p) => { const b = $('.bar i', el); if (b) b.style.width = Math.round(p * 100) + '%'; },
    };
    if (ms) setTimeout(api.close, ms);
    return api;
  }

  const overlayUrl = () => `${location.origin}${SC_BASE}/overlay/${S.canvas.overlayKey}`;


  const PRESETS = [[1920, 1080, '1080p (1920 × 1080)'], [2560, 1440, '1440p (2560 × 1440)'], [3840, 2160, '4K (3840 × 2160)'],
    [1280, 720, '720p (1280 × 720)'], [1080, 1920, 'Vertical (1080 × 1920)'], [1080, 1080, 'Square (1080 × 1080)']];
  const MOD_LEVELS = {
    all: ['Everything', 'Can change and delete anything on the canvas.'],
    nodelete: ['Everything except deleting', 'Can change anything, but only delete what they added themselves.'],
    run: ['Run the show', 'Scenes, sounds, triggers, show and hide, and timers. Can\'t change the design.'],
  };
  // Owner only: add / remove moderators by Twitch name.
  function setupModerators(root) {
    const list = $('#mod-list', root), input = $('#mod-input', root);
    const show = (mods, perms = {}) => {
      list.innerHTML = mods.length
        ? mods.map((m) => {
          const level = MOD_LEVELS[perms[m]] ? perms[m] : 'all';
          return `<div class="mod-row"><div><b>${esc(m)}</b><small>${MOD_LEVELS[level][1]}</small></div><select data-perm="${esc(m)}" aria-label="What ${esc(m)} may do">${Object.entries(MOD_LEVELS).map(([v, [l]]) => `<option value="${v}" ${level === v ? 'selected' : ''}>${l}</option>`).join('')}</select><button class="btn icon danger" data-remove="${esc(m)}" title="Remove ${esc(m)}" aria-label="Remove ${esc(m)}">${icon('trash', 15)}</button></div>`;
        }).join('')
        : '<p class="st-empty">No moderators yet. Add someone by their Twitch name.</p>';
    };
    const call = async (method, path, body) => {
      const r = await fetch(apiBase() + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      const j = await r.json();
      if (!r.ok) { toast(j.error || 'Something went wrong', 'error'); return; }
      show(j.mods, j.perms);
      return j;
    };
    call('GET', '/mods');
    const add = async () => {
      const login = input.value.trim();
      if (!login) return;
      if (await call('POST', '/mods', { login })) {
        input.value = '';
        toast(`${login} can now edit this canvas after logging in with Twitch.`, 'ok', 4000);
      }
    };
    $('#mod-add', root).addEventListener('click', add);
    list.addEventListener('change', (e) => {
      const s = e.target.closest('[data-perm]');
      if (s) call('POST', `/mods/${encodeURIComponent(s.dataset.perm)}/perm`, { level: s.value }).then((j) => { if (j) toast(`Saved for ${s.dataset.perm}`, 'info', 1800); });
    });
    list.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-remove]');
      if (!b) return;
      const ok = await modal({ title: `Remove ${b.dataset.remove}?`, body: '<p>They lose access to this canvas right away. What they made stays, and you can add them again any time.</p>', buttons: [{ label: 'Cancel' }, { label: 'Remove', primary: true, value: () => true }] });
      if (ok) call('DELETE', '/mods/' + encodeURIComponent(b.dataset.remove));
    });
  }

  async function openSettings(page) {
    const W = stageW(), H = stageH(), owner = isOwner(), host = esc(S.canvas.displayName || 'the streamer');
    const K = (...k) => k.map((x) => `<kbd>${x}</kbd>`).join('');
    const keys = [
      ['Looking around', [[K('Wheel'), 'Zoom in and out'], [`${K('Space')} + drag, or right drag`, 'Move the view'], [K('F'), 'Back to the stream'], [K('Shift', 'F'), 'Show everything'], [K('1'), 'Zoom to 100%'], [K('H'), 'Show or hide the stream preview']]],
      ['Moving and sizing', [[K('↑', '↓', '←', '→'), 'Nudge by 1 px'], [`${K('Shift')} + arrows`, 'Nudge by 10 px'], [`${K('Shift')} while resizing`, 'Keep or free the shape'], [`${K('Shift')} while rotating`, 'Steps of 15°'], [`${K('Ctrl')} while moving`, 'No snapping']]],
      ['Editing', [[K('Ctrl', 'Z'), 'Undo'], [K('Ctrl', 'Y'), 'Redo'], [K('Ctrl', 'C'), 'Copy'], [K('Ctrl', 'V'), 'Paste, also images'], [K('Ctrl', 'D'), 'Duplicate'], [`${K('Alt')} + drag`, 'Drag a copy'], [K('Del'), 'Delete'], [K('L'), 'Lock or unlock']]],
      ['Groups, layers, scenes', [[K('Ctrl', 'G'), 'Group'], [K('Ctrl', 'Shift', 'G'), 'Ungroup'], ['Double-click', 'Edit one item in a group'], [`${K(']')} ${K('[')}`, 'Forward, backward'], [`${K('Ctrl', ']')} ${K('Ctrl', '[')}`, 'To the front, to the back'], [`${K('Alt')} + ${K('1')} to ${K('9')}`, 'Switch scene']]],
    ];
    const pages = [
      owner && ['obs', 'obs', 'OBS overlay', `
        <h3>OBS overlay</h3>
        <p class="st-lead">This link is what OBS shows on stream. Add it in OBS as a browser source, ${W} × ${H}.</p>
        <label class="st-label" for="set-url">Overlay link</label>
        <div class="st-line"><input type="password" id="set-url" readonly value="${esc(overlayUrl())}" autocomplete="off"><button class="btn" id="set-see" aria-pressed="false">Show</button><button class="btn primary" id="set-copy">${icon('copy', 14)}<span>Copy</span></button></div>
        <div class="st-line st-gap"><button class="btn" id="set-guide">${icon('help', 14)}<span>Set up OBS step by step</span></button><a class="btn" href="${esc(overlayUrl())}" target="_blank" rel="noopener" id="set-open">${icon('web', 14)}<span>Open in a new tab</span></a></div>
        <div class="st-box"><div><b>Did someone else get the link?</b><p>Anyone who has it can see your overlay. With a new link the old one stops working, so you paste the new one into OBS.</p></div><button class="btn danger" id="set-regen">Make a new link</button></div>`],
      owner && ['mods', 'users', 'Moderators', `
        <h3>Moderators</h3>
        <p class="st-lead">They log in with Twitch and work on this canvas with you, live. They never see your OBS link.</p>
        <label class="st-label" for="mod-input">Add someone</label>
        <div class="st-line"><input type="text" id="mod-input" placeholder="Twitch name" maxlength="60" spellcheck="false" autocomplete="off"><button class="btn primary" id="mod-add">Add</button></div>
        <div id="mod-list" class="mod-list"></div>`],
      !owner && ['access', 'users', 'Your access', `
        <h3>Your access</h3>
        <p class="st-lead">You are a moderator on ${host}'s canvas.</p>
        <div class="st-box"><div><b>${MOD_LEVELS[S.perm || 'all'][0]}</b><p>${MOD_LEVELS[S.perm || 'all'][1]}</p></div></div>
        <p class="st-lead">Only ${host} can change this, see the OBS link or add moderators.</p>`],
      S.perm !== 'run' && ['size', 'monitor', 'Stream size', `
        <h3>Stream size</h3>
        <p class="st-lead">Use the same size as in OBS: Settings → Video → Base (Canvas) Resolution.</p>
        <label class="st-label" for="set-preset">Size</label>
        <select id="set-preset">${PRESETS.map(([w, h, l]) => `<option value="${w}x${h}">${l}</option>`).join('')}<option value="custom">Custom size…</option></select>
        <div id="set-custom"><div class="st-line st-gap"><label>Width <input type="number" id="set-w" min="16" max="8192"></label><label>Height <input type="number" id="set-h" min="16" max="8192"></label></div></div>
        <label class="st-check"><input type="checkbox" id="set-scale" checked><span><b>Scale everything to match</b><small>Keeps your layout. Without it, things stay where they are.</small></span></label>
        <div class="st-line"><button class="btn primary" id="set-apply">Change size</button><span class="st-hint" id="set-state"></span></div>`],
      ['mouse', 'sliders', 'Mouse and zoom', `
        <h3>Mouse and zoom</h3>
        <p class="st-lead">How far one notch of the scroll wheel zooms. Only for you, on this computer. Touchpads zoom smoothly either way.</p>
        <label class="st-label" for="set-zstep">Zoom per notch</label>
        <div class="st-line"><input type="range" id="set-zstep" min="2" max="50" step="1" value="${zoomStep()}"><output id="set-zstep-out" class="st-out">${zoomStep()}%</output><button class="btn" id="set-zstep-reset">Reset</button></div>
        <p class="st-hint">Smaller is finer, larger gets around faster. 10% is the default.</p>`],
      ['keys', 'list', 'Shortcuts', `
        <h3>Shortcuts</h3>
        <div class="st-keys">${keys.map(([t, l]) => `<section><h4>${t}</h4><dl>${l.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join('')}</dl></section>`).join('')}</div>`],
    ].filter(Boolean);
    const p = modal({
      title: 'Settings',
      body: `<nav class="st-nav" aria-label="Settings">${pages.map(([id, ic, name]) => `<button data-page="${id}">${icon(ic, 16)}<span>${name}</span></button>`).join('')}
          <hr><button data-go="menu-deck">${icon('deck', 16)}<span>Stream Deck</span></button><button data-go="menu-backups">${icon('clock', 16)}<span>Backups</span></button></nav>
        <div class="st-pages">${pages.map(([id, , , html]) => `<section data-panel="${id}" hidden>${html}</section>`).join('')}</div>`,
      buttons: [{ label: 'Done' }],
    });
    const root = $('#modal-root .modal-back:last-child'), q = (s) => $(s, root);
    root.firstElementChild.classList.add('st-modal');
    const go = (id) => {
      if (!pages.some((x) => x[0] === id)) id = pages[0][0];
      localStorage.setItem('sc-settings-page', id);
      for (const b of root.querySelectorAll('[data-page]')) { b.classList.toggle('on', b.dataset.page === id); if (b.dataset.page === id) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
      for (const s of root.querySelectorAll('[data-panel]')) s.hidden = s.dataset.panel !== id;
      q('.st-pages').scrollTop = 0;
    };
    go(typeof page === 'string' ? page : localStorage.getItem('sc-settings-page'));
    q('.st-nav').addEventListener('click', (e) => {
      const b = e.target.closest('button');
      if (!b) return;
      if (b.dataset.page) go(b.dataset.page); else { root._close(null); $('#' + b.dataset.go).click(); }
    });
    const zs = q('#set-zstep');
    const zset = (v) => { localStorage.setItem('sc-zoom-step', v); zs.value = v; q('#set-zstep-out').textContent = v + '%'; };
    zs.addEventListener('input', () => zset(zs.value));
    q('#set-zstep-reset').addEventListener('click', () => zset(10));
    // Enter in a field does that field's button, it never closes the window.
    root.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.target.tagName !== 'INPUT') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.target.id === 'mod-input') q('#mod-add').click();
      if (e.target.id === 'set-w' || e.target.id === 'set-h') { sizeState(); if (!q('#set-apply').disabled) q('#set-apply').click(); }
    }, true);

    if (q('#set-preset')) {
      const set = (w, h) => {
        q('#set-w').value = w; q('#set-h').value = h;
        q('#set-preset').value = PRESETS.some((x) => x[0] === w && x[1] === h) ? `${w}x${h}` : 'custom';
        q('#set-custom').hidden = q('#set-preset').value !== 'custom';
        sizeState();
      };
      q('#set-preset').addEventListener('change', (e) => {
        if (e.target.value !== 'custom') { set(...e.target.value.split('x').map(Number)); return; }
        q('#set-custom').hidden = false;
        q('#set-w').focus();
      });
      for (const id of ['#set-w', '#set-h']) q(id).addEventListener('input', sizeState);
      q('#set-apply').addEventListener('click', () => {
        const w = Math.round(Number(q('#set-w').value)), h = Math.round(Number(q('#set-h').value));
        setStageSize(w, h, q('#set-scale').checked);
        sizeState();
      });
      set(W, H);
    }
    function sizeState() {
      const w = Math.round(Number(q('#set-w').value)), h = Math.round(Number(q('#set-h').value)), ok = w >= 16 && h >= 16 && w <= 8192 && h <= 8192, same = w === stageW() && h === stageH();
      q('#set-apply').disabled = !ok || same;
      q('#set-state').textContent = !ok ? 'Between 16 and 8192 pixels' : same ? 'This is your size now' : `Now: ${stageW()} × ${stageH()}`;
    }
    if (owner) {
      const url = q('#set-url');
      q('#set-see').addEventListener('click', (e) => {
        const show = url.type === 'password';
        url.type = show ? 'text' : 'password';
        e.currentTarget.textContent = show ? 'Hide' : 'Show';
        e.currentTarget.setAttribute('aria-pressed', String(show));
      });
      q('#set-copy').addEventListener('click', () => {
        navigator.clipboard.writeText(overlayUrl()).then(() => toast('Overlay link copied', 'ok', 2000), () => { url.type = 'text'; url.select(); });
      });
      q('#set-guide').addEventListener('click', () => { root._close(null); SC.openObsSetup(); });
      q('#set-regen').addEventListener('click', async () => {
        const sure = await modal({ title: 'Make a new overlay link?', body: '<p>The old link stops working right away. If OBS is open, your overlay disappears there until you paste the new link.</p>', buttons: [{ label: 'Cancel' }, { label: 'Make new link', primary: true, value: () => true }] });
        if (!sure) return;
        const r = await fetch(apiBase() + '/overlay-key', { method: 'POST' });
        const j = await r.json();
        if (!r.ok) { toast(j.error || 'That did not work', 'error'); return; }
        S.canvas.overlayKey = j.overlayKey;
        url.value = overlayUrl();
        q('#set-open').href = overlayUrl();
        toast('New overlay link made. Copy it and paste it into OBS.', 'warn', 6000);
      });
      setupModerators(root);
    }
    await p;
  }
  function setStageSize(nw, nh, scale) {
    const W = stageW(), H = stageH();
    if (nw === W && nh === H) return;
    mutate(() => {
      if (scale) {
        const sx = nw / W, sy = nh / H, sm = Math.min(sx, sy);
        for (const it of S.scene.items) {
          it.x = Math.round(it.x * sx); it.y = Math.round(it.y * sy);
          it.w = Math.max(1, Math.round(it.w * sx)); it.h = Math.max(1, Math.round(it.h * sy));
          if (it.type === 'text') { it.fontSize = Math.max(1, Math.round(it.fontSize * sm)); it.strokeWidth *= sm; it.padding = Math.round(it.padding * sm); }
          if (it.type === 'shape') it.borderWidth = Math.round(it.borderWidth * sm);
        }
      }
      S.scene.stage = { width: nw, height: nh };
    });
    previewKey = '';
    updatePreview();
    fitStage();
    toast(`Stream size is now ${nw} × ${nh}. Set the same size on the OBS browser source.`, 'ok', 6000);
  }

  // ------------------------------------------------------------------ floating inspector
  const inspector = $('#inspector');
  (function setupInspector() {
    const saved = readJsonLS('sc-inspector', null);
    if (saved) { inspector.style.left = saved.x + 'px'; inspector.style.top = saved.y + 'px'; inspector.classList.toggle('collapsed', !!saved.c); }
    const persist = () => localStorage.setItem('sc-inspector', JSON.stringify({ x: inspector.offsetLeft, y: inspector.offsetTop, c: inspector.classList.contains('collapsed') }));
    const keepInside = () => {
      if (inspector.hidden || !inspector.style.left) return; // docked top-right until you drag it
      const wrap = $('#canvas-wrap').getBoundingClientRect();
      inspector.style.left = clamp(inspector.offsetLeft, 0, Math.max(0, wrap.width - inspector.offsetWidth)) + 'px';
      inspector.style.top = clamp(inspector.offsetTop, 0, Math.max(0, wrap.height - 40)) + 'px';
    };
    $('#inspector-collapse').addEventListener('click', () => { inspector.classList.toggle('collapsed'); persist(); });
    $('#inspector-head').addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const sx = e.clientX - inspector.offsetLeft, sy = e.clientY - inspector.offsetTop;
      const head = e.currentTarget;
      head.setPointerCapture(e.pointerId);
      const move = (ev) => { inspector.style.left = ev.clientX - sx + 'px'; inspector.style.top = ev.clientY - sy + 'px'; keepInside(); };
      const up = () => { head.removeEventListener('pointermove', move); head.removeEventListener('pointerup', up); persist(); };
      head.addEventListener('pointermove', move);
      head.addEventListener('pointerup', up);
    });
    new ResizeObserver(keepInside).observe($('#canvas-wrap'));
  })();

  // ------------------------------------------------------------------ preview popover
  const previewPop = $('#preview-pop');
  $('#btn-preview-menu').addEventListener('click', () => {
    previewPop.hidden = !previewPop.hidden;
    if (!previewPop.hidden) {
      const b = $('#btn-preview').getBoundingClientRect(), wrap = $('#canvas-wrap').getBoundingClientRect();
      previewPop.style.left = clamp(b.left - wrap.left, 8, wrap.width - 330) + 'px';
      if (S.scene.preview.source === 'camera') refreshDevices();
    }
    $('#btn-preview-menu').classList.toggle('on', !previewPop.hidden);
  });
  $('#btn-player').addEventListener('click', () => { if (playerPop.hidden) openPlayerPop(); else { playerPop.hidden = true; renderPlayerPop(); } });
  document.addEventListener('pointerdown', (e) => {
    if (!playerPop.hidden && !e.target.closest('#player-pop') && !e.target.closest('#btn-player')) { playerPop.hidden = true; renderPlayerPop(); }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!previewPop.hidden && !e.target.closest('#preview-pop') && !e.target.closest('#btn-preview-menu')) {
      previewPop.hidden = true;
      $('#btn-preview-menu').classList.remove('on');
    }
  });

  // ------------------------------------------------------------------ shared with studio.js
  window.SC = {
    updatePreviewPanel: () => updatePreviewPanel(),
    flush: () => flushSave(),
    refreshProps: () => renderProps(),
    clearHistory: () => { S.history = []; S.future = []; updateUndoButtons(); },
    // Send a command after every edit made so far. False when offline.
    sendNow: (obj) => { if (!wsReady) return false; flushSave(); ws.send(JSON.stringify(obj)); return true; },
    waitForView: () => { changingView = true; setTimeout(() => { changingView = false; }, 3000); },
    S, CLIENT_ID, rid, esc, toast, save, mutate, upload, modal, readJsonLS, addFromUrl, isOwner, apiBase, addWidget, showItem,
    placeMedia, addClip, setSel, timerCmd, togglePin, parseDuration, offStage, groupById, pickFromCanvas, selItems: () => selItems(), promptModal,
    treeZone: (it) => treeZone(it), renderAll: () => renderAll(), V: (it) => V(it),
    setHover: (id) => { if (S.hover !== id) { S.hover = id; renderUI(); } },
    onSelect: null, // layers.js: highlight the selection
    overlayUrl: () => overlayUrl(), stageW: () => stageW(), stageH: () => stageH(), openSettings: () => openSettings(), byId: (id) => byId(id),
    get renderer() { return renderer; },
    onRender: null,     // studio.js: redraw the sound list
    onEvent: null,      // studio.js: live sound messages
    addSoundFiles: null, // studio.js: import audio files
  };

  // ------------------------------------------------------------------ toolbar wiring
  $('#btn-import').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; if (files.length) importFiles(files, null); });
  $('#btn-url').addEventListener('click', async () => {
    const url = await promptModal({ title: 'Add from URL', label: 'Address', placeholder: 'https://…/image.gif', note: 'Direct link to an image, GIF or video (.png .jpg .gif .webp .mp4 .webm). It is linked, not copied.' });
    if (url && url.trim()) addFromUrl(url.trim(), null);
  });
  $('#btn-text').addEventListener('click', addText);
  $('#btn-draw').addEventListener('click', () => setDrawMode(!S.drawMode));
  $('#btn-clip').addEventListener('click', () => addClip(null));
  $('#btn-shape').addEventListener('click', addShape);
  $('#btn-web').addEventListener('click', addWeb);
  $('#btn-zone').addEventListener('click', () => addZone(null));
  $('#btn-undo').addEventListener('click', undo);
  $('#btn-redo').addEventListener('click', redo);
  $('#btn-preview').addEventListener('click', () => setPreview({ visible: !S.scene.preview.visible }));
  $('#btn-zoom-in').addEventListener('click', () => zoomCenter(1.25));
  $('#btn-zoom-out').addEventListener('click', () => zoomCenter(0.8));
  $('#zoom-label').addEventListener('click', fitStage);
  $('#btn-fit-all').addEventListener('click', fitAll);
  $('#btn-settings').addEventListener('click', openSettings);
  $('#canvas-switch').addEventListener('click', (e) => {
    const m = $('#canvas-menu');
    if (!m.hidden) { m.hidden = true; return; }
    if (S.account.canvases.length < 2 && S.account.canvases.some((c) => c.role === 'owner')) return;
    const r = e.currentTarget.getBoundingClientRect();
    showMenuAt(m, r.left, r.bottom + 6);
  });
  $('#btn-user').addEventListener('click', (e) => {
    const m = $('#usermenu');
    if (!m.hidden) { m.hidden = true; return; }
    const r = e.currentTarget.getBoundingClientRect();
    showMenuAt(m, r.right - 220, r.bottom + 6);
  });

  boot().catch((err) => {
    console.error(err);
    document.body.innerHTML = `<div style="padding:40px;color:#fff;font:14px system-ui">Could not load the editor: ${esc(err.message)}. Is the server running?</div>`;
  });
})();
