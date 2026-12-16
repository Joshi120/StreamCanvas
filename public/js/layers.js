/*
 * Layers: an optional list of everything on the canvas, top layer first. Hidden until you open it
 * (the canvas itself stays the main way to work). Search, show/hide on stream, lock, rename,
 * groups (fold open/closed) and drag to change the order.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const S = SC.S;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  const panel = $('#layers');
  const btn = $('#btn-layers');
  let open = localStorage.getItem('sc-layers-open') === '1';
  let query = '', lastSig = '', anchor = null, renaming = null;

  const TYPE_ICON = { image: 'image', video: 'video', text: 'text', shape: 'shape', web: 'web', widget: 'widget', draw: 'pencil' };
  const typeIcon = (it) => (it.type === 'image' && /\.(gif|apng)(\?|$)/i.test(it.src || '') ? 'gif' : it.type === 'web' && /clips\.twitch\.tv/.test(it.url || '') ? 'clip' : TYPE_ICON[it.type] || 'image');

  // Display units, top first: a group (all its members together) or a single item.
  function units() {
    const items = S.scene.items, out = [], seen = new Set();
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.groupId && SC.groupById(it.groupId)) {
        if (seen.has(it.groupId)) continue;
        seen.add(it.groupId);
        const members = items.filter((x) => x.groupId === it.groupId).reverse();
        out.push({ group: SC.groupById(it.groupId), members });
      } else out.push({ item: it });
    }
    return out;
  }
  const matches = (it) => !query || (it.name || '').toLowerCase().includes(query);

  function row(it, member) {
    const sel = S.sel.includes(it.id);
    const stored = SC.offStage(it);
    return `<div class="ly-row ${member ? 'member' : ''} ${sel ? 'sel' : ''} ${it.visible ? '' : 'hidden-item'}" data-id="${it.id}" ${member ? '' : 'data-unit="1"'}>
      <span class="ly-ic">${I(typeIcon(it), 13)}</span>
      ${renaming === it.id ? `<input class="ly-rename" value="${esc(it.name)}" maxlength="120" spellcheck="false">` : `<span class="ly-name" title="${esc(it.name)}">${esc(it.name || it.type)}</span>`}
      ${stored ? `<span class="ly-tag" title="In storage: outside the stream frame">${I('folder', 11)}</span>` : ''}
      ${member ? '' : `<button class="ly-btn pin ${it.pinned ? 'on' : ''}" data-act="pin" title="${it.pinned ? 'Pinned to top: click to unpin' : 'Pin to top: stays above everything'}">${I('pin', 13)}</button>`}
      <button class="ly-btn ${it.locked ? 'on' : ''}" data-act="lock" title="${it.locked ? 'Locked: click to unlock' : 'Lock'}">${I(it.locked ? 'lock' : 'unlock', 13)}</button>
      <button class="ly-btn eye ${it.visible ? '' : 'off'}" data-act="eye" title="${it.visible ? 'On stream: click to hide' : 'Hidden: click to show on stream'}">${I(it.visible ? 'eye' : 'eyeoff', 14)}</button>
    </div>`;
  }
  function render(force) {
    btn.classList.toggle('on', open);
    panel.hidden = !open;
    if (!open || !S.scene) return; // the canvas is still loading
    const sig = JSON.stringify([S.scene.items.map((i) => [i.id, i.name, i.visible, i.locked, i.groupId, i.type, SC.offStage(i), i.pinned]), S.scene.groups, S.sel, query, renaming]);
    if (!force && sig === lastSig) return;
    lastSig = sig;
    const list = $('.ly-list', panel);
    const scroll = list ? list.scrollTop : 0;
    const u = units();
    let html = '';
    for (const x of u) {
      if (x.item) { if (matches(x.item)) html += row(x.item, false); continue; }
      const g = x.group, shown = x.members.filter(matches);
      if (!shown.length && !(query && g.name.toLowerCase().includes(query))) continue;
      const allVis = x.members.every((m) => m.visible), anySel = x.members.some((m) => S.sel.includes(m.id));
      const folded = g.collapsed && !query;
      html += `<div class="ly-row group ${anySel ? 'sel' : ''} ${allVis ? '' : 'hidden-item'}" data-group="${g.id}" data-unit="1">
        <button class="ly-caret" data-act="fold" title="${folded ? 'Open' : 'Close'}">${I(folded ? 'chevron' : 'chevronDown', 12)}</button>
        <span class="ly-ic">${I('group', 13)}</span>
        ${renaming === g.id ? `<input class="ly-rename" value="${esc(g.name)}" maxlength="120" spellcheck="false">` : `<span class="ly-name" title="${esc(g.name)}">${esc(g.name)}</span>`}
        <span class="ly-count">${x.members.length}</span>
        <button class="ly-btn pin ${x.members[0].pinned ? 'on' : ''}" data-act="pin" title="${x.members[0].pinned ? 'Pinned to top: click to unpin' : 'Pin to top: stays above everything'}">${I('pin', 13)}</button>
        <button class="ly-btn eye ${allVis ? '' : 'off'}" data-act="eye" title="${allVis ? 'Hide the whole group' : 'Show the whole group'}">${I(allVis ? 'eye' : 'eyeoff', 14)}</button>
      </div>`;
      if (!folded) html += (query ? shown : x.members).map((m) => row(m, true)).join('');
    }
    panel.innerHTML = `<div class="ly-head"><b>Layers</b><span class="ly-total">${S.scene.items.length}</span><button class="ly-btn" data-act="close" title="Close">✕</button></div>
      <label class="sound-search ly-search"><i data-icon="search"></i><input type="search" id="ly-search" placeholder="Search layers…" autocomplete="off" spellcheck="false"></label>
      <div class="ly-list">${html || `<p class="ly-empty">${S.scene.items.length ? 'Nothing matches.' : 'Nothing on the canvas yet.'}</p>`}</div>
      <div class="ly-foot">Top layer first · drag to reorder · double-click to rename</div>`;
    window.hydrateIcons(panel);
    const s = $('#ly-search', panel);
    s.value = query;
    if (document.activeElement === document.body && s.dataset.focus) s.focus();
    $('.ly-list', panel).scrollTop = scroll;
    const ren = $('.ly-rename', panel);
    if (ren) { ren.focus(); ren.select(); }
  }
  function setOpen(v) {
    open = v;
    localStorage.setItem('sc-layers-open', open ? '1' : '0');
    render(true);
  }

  // ------------------------------------------------------------ actions
  const membersOf = (gid) => S.scene.items.filter((i) => i.groupId === gid);
  const membersTopFirst = (gid) => membersOf(gid).reverse();
  const orderedIds = () => [...new Set([...panel.querySelectorAll('.ly-row')].flatMap((r) => (r.dataset.group ? membersTopFirst(r.dataset.group).map((m) => m.id) : [r.dataset.id])))];
  function selectRow(r, e) {
    const ids = r.dataset.group ? membersOf(r.dataset.group).map((m) => m.id) : [r.dataset.id];
    const it = r.dataset.id && SC.byId(r.dataset.id);
    if (e.shiftKey && anchor) {
      // Range in the order shown.
      const all = orderedIds(), a = all.indexOf(anchor), b = all.indexOf(ids[0]);
      if (a >= 0 && b >= 0) { SC.setSel(all.slice(Math.min(a, b), Math.max(a, b) + 1)); return; }
    }
    if (e.ctrlKey || e.metaKey) {
      const has = ids.every((id) => S.sel.includes(id));
      SC.setSel(has ? S.sel.filter((id) => !ids.includes(id)) : [...S.sel, ...ids.filter((id) => !S.sel.includes(id))]);
    } else {
      // A member row picks just that item (like double-clicking into the group on the canvas).
      if (it && it.groupId && r.classList.contains('member')) S.enteredGroup = it.groupId;
      SC.setSel(ids);
    }
    anchor = ids[0];
  }
  function toggle(r, key) {
    const ids = r.dataset.group ? membersOf(r.dataset.group).map((m) => m.id) : [r.dataset.id];
    const items = ids.map(SC.byId).filter(Boolean);
    const val = key === 'visible' ? !items.every((i) => i.visible) : !items.every((i) => i.locked);
    SC.mutate(() => items.forEach((i) => { i[key] = val; }));
  }
  function commitRename(input) {
    const val = input.value.trim().slice(0, 120);
    const target = renaming;
    renaming = null;
    if (val) {
      const g = SC.groupById(target), it = SC.byId(target);
      if (g && g.name !== val) SC.mutate(() => { g.name = val; });
      else if (it && it.name !== val) SC.mutate(() => { it.name = val; });
    }
    render(true);
  }

  panel.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const r = e.target.closest('.ly-row');
    if (b && b.dataset.act === 'close') { setOpen(false); return; }
    if (!r || justDragged) return;
    if (b && b.dataset.act === 'eye') { toggle(r, 'visible'); return; }
    if (b && b.dataset.act === 'lock') { toggle(r, 'locked'); return; }
    if (b && b.dataset.act === 'pin') {
      const items = (r.dataset.group ? membersOf(r.dataset.group) : [SC.byId(r.dataset.id)]).filter(Boolean), val = !items.every((i) => i.pinned);
      SC.mutate(() => items.forEach((i) => { i.pinned = val; }));
      return;
    }
    if (b && b.dataset.act === 'fold') { const g = SC.groupById(r.dataset.group); if (g) SC.mutate(() => { g.collapsed = !g.collapsed; }); return; }
    if (e.target.closest('.ly-rename')) return;
    selectRow(r, e);
  });
  panel.addEventListener('dblclick', (e) => {
    const r = e.target.closest('.ly-row');
    if (!r || e.target.closest('button')) return;
    renaming = r.dataset.group || r.dataset.id;
    render(true);
  });
  panel.addEventListener('keydown', (e) => {
    e.stopPropagation(); // typing here never triggers canvas shortcuts
    if (e.target.classList.contains('ly-rename')) {
      if (e.key === 'Enter') commitRename(e.target);
      if (e.key === 'Escape') { renaming = null; render(true); }
    }
    if (e.target.id === 'ly-search' && e.key === 'Escape') { query = ''; e.target.value = ''; render(true); }
  });
  panel.addEventListener('focusout', (e) => { if (e.target.classList.contains('ly-rename') && renaming) commitRename(e.target); });
  panel.addEventListener('input', (e) => { if (e.target.id === 'ly-search') { query = e.target.value.trim().toLowerCase(); e.target.dataset.focus = '1'; render(true); $('#ly-search', panel).focus(); } });
  panel.addEventListener('pointerover', (e) => { const r = e.target.closest('.ly-row[data-id]'); SC.setHover(r ? r.dataset.id : null); });
  panel.addEventListener('pointerleave', () => SC.setHover(null));
  panel.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });

  // ------------------------------------------------------------ drag to reorder (whole rows: items and groups)
  let drag = null, justDragged = false;
  panel.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    const r = e.target.closest('.ly-row[data-unit]');
    if (!r || e.button !== 0 || e.target.closest('button, input') || query) return;
    drag = { r, y: e.clientY, on: false, target: null, after: false };
  });
  window.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.on) {
      if (Math.abs(e.clientY - drag.y) < 5) return;
      drag.on = true;
      drag.r.classList.add('dragging');
      panel.classList.add('reordering');
    }
    const rows = [...panel.querySelectorAll('.ly-row[data-unit]')].filter((x) => x !== drag.r);
    let target = null, after = false;
    for (const x of rows) {
      const b = x.getBoundingClientRect();
      if (e.clientY < b.top + b.height / 2) { target = x; break; }
    }
    if (!target && rows.length) { target = rows[rows.length - 1]; after = true; }
    for (const x of panel.querySelectorAll('.drop-before, .drop-after')) x.classList.remove('drop-before', 'drop-after');
    if (target) target.classList.add(after ? 'drop-after' : 'drop-before');
    drag.target = target;
    drag.after = after;
    // Scroll near the edges.
    const list = $('.ly-list', panel), lb = list.getBoundingClientRect();
    if (e.clientY < lb.top + 24) list.scrollTop -= 10; else if (e.clientY > lb.bottom - 24) list.scrollTop += 10;
  });
  window.addEventListener('pointerup', () => {
    const d = drag;
    drag = null;
    if (!d || !d.on) return;
    justDragged = true;
    setTimeout(() => { justDragged = false; }, 0);
    panel.classList.remove('reordering');
    if (!d.target) { render(true); return; }
    // New order shown top-first: move the unit, then turn it back into the canvas order (bottom-first).
    const unitIds = (r) => (r.dataset.group ? membersTopFirst(r.dataset.group).map((m) => m.id) : [r.dataset.id]);
    const all = [...panel.querySelectorAll('.ly-row[data-unit]')];
    const moving = unitIds(d.r);
    let shown = all.filter((x) => x !== d.r).map(unitIds);
    const at = all.filter((x) => x !== d.r).indexOf(d.target) + (d.after ? 1 : 0);
    shown.splice(at, 0, moving);
    // Units hidden by search/folding keep their place: units() already includes every item.
    const top = shown.flatMap((ids) => [...ids]); // top-first, members top-first
    const byId = new Map(S.scene.items.map((i) => [i.id, i]));
    const next = top.reverse().map((id) => byId.get(id)).filter(Boolean);
    for (const i of S.scene.items) if (!next.includes(i)) next.unshift(i);
    if (next.map((i) => i.id).join() !== S.scene.items.map((i) => i.id).join()) SC.mutate(() => { S.scene.items = next; });
    else render(true);
  });

  btn.addEventListener('click', () => setOpen(!open));
  const prevRender = SC.onRender;
  SC.onRender = () => { if (prevRender) prevRender(); render(false); };
  SC.onSelect = () => render(false);
  render(true);
})();
