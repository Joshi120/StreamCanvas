/*
 * Library: every file uploaded to this canvas (images, GIFs, videos, sounds), whether it is on the canvas or not.
 * Click to place it in the New media zone (sounds go to the Studio), or drag it onto the canvas.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 16) => window.icon(n, s);

  const panel = document.createElement('div');
  panel.id = 'library';
  panel.hidden = true;
  document.body.appendChild(panel);
  let data = null, filter = 'all', query = '', loading = null;

  const isGif = (f) => /\.(gif|apng)$/i.test(f.file);
  const KIND = { image: 'Image', video: 'Video', audio: 'Sound' };
  const fmtSize = (b) => (b >= 1024 * 1024 ? (b / 1024 / 1024).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1024)) + ' KB');
  const api = (p, opts = {}) => fetch(SC.apiBase() + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }).then(async (r) => ({ ok: r.ok, status: r.status, json: await r.json().catch(() => ({})) }));

  function load() {
    loading = api('/library').then((r) => { if (r.ok) data = r.json; loading = null; if (!panel.hidden) render(); });
    return loading;
  }

  function open() {
    panel.hidden = false;
    const b = $('#btn-library').getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(b.left, innerWidth - 568)) + 'px';
    panel.style.top = b.bottom + 6 + 'px';
    $('#btn-library').classList.add('on');
    panel.innerHTML = `<div class="lib-head"><b>Library</b><span class="lib-store"></span><button class="ibtn" data-act="close" title="Close (Esc)">✕</button></div>
      <label class="sound-search"><i data-icon="search"></i><input type="search" id="lib-search" placeholder="Search your media…" autocomplete="off" spellcheck="false"></label>
      <div class="ep-filters">${[['all', 'All'], ['image', 'Images'], ['gif', 'GIFs'], ['video', 'Videos'], ['audio', 'Sounds'], ['unused', 'Not used']]
        .map(([v, l]) => `<button class="chip ${filter === v ? 'on' : ''}" data-f="${v}">${l}</button>`).join('')}</div>
      <div class="lib-grid"><p class="tw-note">Loading…</p></div>
      <div class="ep-foot">Click to put it in <b>New media</b> (sounds go to the Studio), or drag it onto the canvas.</div>`;
    window.hydrateIcons(panel);
    const s = $('#lib-search', panel);
    s.value = query;
    s.focus();
    if (data) render();
    load();
  }
  function close() { panel.hidden = true; $('#btn-library').classList.remove('on'); }

  function render() {
    const grid = $('.lib-grid', panel);
    if (!grid || !data) return;
    const store = $('.lib-store', panel);
    const pct = Math.min(100, Math.round((data.usedMB / data.maxMB) * 100));
    store.innerHTML = `<span class="bar"><i style="width:${pct}%" class="${pct > 90 ? 'full' : ''}"></i></span>${data.usedMB} of ${data.maxMB} MB`;
    const q = query.toLowerCase();
    const list = data.files.filter((f) => (filter === 'all' || (filter === 'gif' ? isGif(f) : filter === 'unused' ? !f.uses : filter === 'image' ? f.kind === 'image' && !isGif(f) : f.kind === filter))
      && (!q || f.name.toLowerCase().includes(q)));
    if (!data.files.length) { grid.innerHTML = '<p class="tw-note">Nothing uploaded yet. Everything you import lands here and stays until you delete it here.</p>'; return; }
    if (!list.length) { grid.innerHTML = '<p class="tw-note">Nothing matches.</p>'; return; }
    grid.innerHTML = list.slice(0, 300).map((f) => {
      const thumb = f.kind === 'image' ? `<img loading="lazy" src="${esc(f.src)}" alt="">`
        : f.kind === 'video' ? `<video muted preload="metadata" src="${esc(f.src)}#t=0.5"></video><span class="lib-play">${I('play', 14)}</span>`
        : `<span class="lib-sound">${I('music', 28)}</span>`;
      return `<div class="lib-card" draggable="true" data-file="${esc(f.file)}" title="${esc(f.name)}">
        <div class="lib-thumb">${thumb}</div>
        <div class="lib-meta"><b>${esc(f.name)}</b><small>${isGif(f) ? 'GIF' : KIND[f.kind]} · ${fmtSize(f.size || 0)} · ${f.uses ? `<span class="used">in use${f.uses > 1 ? ` ×${f.uses}` : ''}</span>` : 'not used'}</small></div>
        <div class="lib-acts"><button class="ibtn" data-act="rename" title="Rename">${I('pencil', 13)}</button><button class="ibtn del" data-act="delete" title="Delete from the library">${I('trash', 13)}</button></div>
      </div>`;
    }).join('');
  }

  const byFile = (file) => data && data.files.find((f) => f.file === file);
  function place(f) {
    if (f.kind === 'audio') SC.addSoundSrc(f.src, f.name);
    else SC.placeMedia(f.src, f.kind, f.name, null);
  }
  async function rename(f) {
    const name = await SC.modal({
      title: 'Rename',
      body: `<label class="row"><span>Name</span><input type="text" id="lib-name" value="${esc(f.name)}" maxlength="120" spellcheck="false"></label>`,
      buttons: [{ label: 'Cancel' }, { label: 'Rename', primary: true, value: (root) => $('#lib-name', root).value.trim() }],
    });
    if (!name || name === f.name) return;
    const r = await api('/library/' + f.file, { method: 'POST', body: { name } });
    if (!r.ok) SC.toast(r.json.error || 'Could not rename', 'error');
    load();
  }
  async function remove(f) {
    let r = await api('/library/' + f.file, { method: 'DELETE' });
    if (r.status === 409) {
      const ok = await SC.modal({
        title: `Delete “${f.name}”?`,
        body: `<p>It is still used ${r.json.uses === 1 ? 'once' : r.json.uses + ' times'} ${f.kind === 'audio' ? 'in the Studio' : 'on the canvas'}. Deleting it removes ${r.json.uses === 1 ? 'that' : 'those'} too. This can't be undone.</p>`,
        buttons: [{ label: 'Cancel' }, { label: 'Delete everywhere', primary: true, value: () => true }],
      });
      if (!ok) return;
      r = await api('/library/' + f.file + '?force=1', { method: 'DELETE' });
    } else if (r.ok) {
      SC.toast(`Deleted “${f.name}”`, 'info', 2500);
    }
    if (!r.ok && r.status !== 409) SC.toast(r.json.error || 'Could not delete', 'error');
    load();
  }

  panel.addEventListener('click', (e) => {
    const chip = e.target.closest('[data-f]');
    if (chip) { filter = chip.dataset.f; for (const c of panel.querySelectorAll('.chip')) c.classList.toggle('on', c === chip); render(); return; }
    const b = e.target.closest('[data-act]');
    if (b && b.dataset.act === 'close') { close(); return; }
    const card = e.target.closest('.lib-card');
    if (!card) return;
    const f = byFile(card.dataset.file);
    if (!f) return;
    if (b && b.dataset.act === 'rename') rename(f);
    else if (b && b.dataset.act === 'delete') remove(f);
    else place(f);
  });
  panel.addEventListener('input', (e) => { if (e.target.id === 'lib-search') { query = e.target.value.trim(); render(); } });
  panel.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') close(); });
  panel.addEventListener('dragstart', (e) => {
    const card = e.target.closest('.lib-card'), f = card && byFile(card.dataset.file);
    if (!f) return;
    e.dataTransfer.setData('application/x-sc-media', JSON.stringify({ src: f.src, kind: f.kind, name: f.name }));
    e.dataTransfer.effectAllowed = 'copy';
    // Let the canvas underneath take the drop.
    setTimeout(() => panel.classList.add('dragging'), 0);
  });
  panel.addEventListener('dragend', () => panel.classList.remove('dragging'));
  document.addEventListener('pointerdown', (e) => {
    if (!panel.hidden && !e.target.closest('#library') && !e.target.closest('#btn-library') && !e.target.closest('.modal-back')) close();
  });
  $('#btn-library').addEventListener('click', () => (panel.hidden ? open() : close()));

  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'library') { if (!panel.hidden) load(); else data = null; return; }
    if (prevEvent) prevEvent(msg);
  };
  // What is in use changes with the canvas.
  let t = null;
  const prevRender = SC.onRender;
  SC.onRender = () => {
    if (prevRender) prevRender();
    if (!panel.hidden && !loading) { clearTimeout(t); t = setTimeout(load, 600); }
  };
})();
