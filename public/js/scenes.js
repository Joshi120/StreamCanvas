/*
 * Scenes bar (top of the canvas): switch, add, rename, reorder and delete scenes.
 * The server keeps each scene's layout and does the switching; this only shows the list and sends commands.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  const bar = $('#scenebar'), menu = $('#scene-menu');
  const list = () => (SC.S.scene && SC.S.scene.scenes) || [];
  const active = () => SC.S.scene.activeScene;
  let lastSig = '', menuFor = null;

  function send(cmd, extra = {}) {
    if (!SC.sendNow({ type: 'scene-cmd', cmd, ...extra })) SC.toast('Not connected right now. Try again in a moment.', 'warn');
  }
  function render() {
    if (!SC.S.scene) return;
    const all = list();
    const sig = JSON.stringify([all, active()]);
    if (sig === lastSig) return;
    lastSig = sig;
    bar.hidden = false;
    bar.innerHTML = all.length
      ? `<div class="sb-tabs" role="tablist" aria-label="Scenes">${all.map((x, n) => {
        const on = x.id === active();
        return `<button class="sb-tab${on ? ' on' : ''}" role="tab" aria-selected="${on}" data-id="${esc(x.id)}" title="${on ? 'On stream now. Click for options' : 'Switch to this scene (also on stream)'}${n < 9 ? ` · Alt+${n + 1}` : ''}">${on ? '<i class="sb-dot"></i>' : ''}<span>${esc(x.name)}</span>${on ? I('chevronDown', 12) : ''}</button>`;
      }).join('')}</div><button class="sb-add" data-add title="New scene" aria-label="New scene">${I('plus', 14)}</button>`
      : `<button class="sb-tab" data-add title="Save layouts like Starting soon, Gameplay and BRB, and switch between them">${I('layers', 13)}<span>Add scenes</span></button>`;
    const cur = $('.sb-tab.on', bar);
    if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    if (menuFor && !all.some((x) => x.id === menuFor)) closeMenu();
  }
  function switchTo(id) {
    if (id !== active()) send('switch', { id });
  }
  async function addScene() {
    const first = !list().length;
    const r = await SC.modal({
      title: first ? 'Your first scene' : 'New scene',
      body: `<label class="row"><span>Name</span><input type="text" id="sc-name" maxlength="40" value="${first ? 'Gameplay' : ''}" placeholder="${first ? '' : 'Starting soon, BRB, Ending…'}" spellcheck="false"></label>
        ${first ? '<p class="note">What is on your canvas now becomes this scene. Nothing changes on stream.</p>'
    : `<label class="row check"><input type="radio" name="sc-start" value="copy" checked> Start with what is on stream now</label>
        <label class="row check"><input type="radio" name="sc-start" value="empty"> Start empty (hides everything on stream)</label>
        <p class="note">You switch to the new scene right away, on stream too. Your current scene is saved.</p>`}`,
      buttons: [{ label: 'Cancel' }, { label: 'Add scene', primary: true, value: (root) => ({ name: $('#sc-name', root).value, empty: !first && $('input[name=sc-start]:checked', root).value === 'empty' }) }],
    });
    if (r) send('add', r);
  }
  function closeMenu() { menu.hidden = true; menuFor = null; }
  function openMenu(id, anchor) {
    const all = list(), n = all.findIndex((x) => x.id === id), x = all[n];
    if (!x) return;
    menuFor = id;
    menu.innerHTML = `${id === active() ? '' : `<button data-m="switch">${I('play', 15)}Switch to it</button>`}
      <button data-m="rename">${I('pencil', 15)}Rename…</button>
      <button data-m="slide" title="Things in both scenes slide to their new place instead of jumping">${I(x.slide ? 'check' : 'minus', 15)}Slide things into place: ${x.slide ? 'on' : 'off'}</button>
      ${n > 0 ? `<button data-m="left">${I('undo', 15)}Move left</button>` : ''}${n < all.length - 1 ? `<button data-m="right">${I('redo', 15)}Move right</button>` : ''}
      <hr><button data-m="delete">${I('trash', 15)}Delete scene…</button>`;
    menu.hidden = false;
    const a = anchor.getBoundingClientRect(), r = menu.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(a.left, innerWidth - r.width - 8)) + 'px';
    menu.style.top = a.bottom + 6 + 'px';
  }
  menu.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-m]');
    if (!b) return;
    const all = list(), n = all.findIndex((x) => x.id === menuFor), x = all[n];
    closeMenu();
    if (!x) return;
    const act = b.dataset.m;
    if (act === 'switch') switchTo(x.id);
    else if (act === 'slide') send('edit', { id: x.id, slide: !x.slide });
    else if (act === 'left' || act === 'right') {
      const ids = all.map((s) => s.id), to = n + (act === 'left' ? -1 : 1);
      [ids[n], ids[to]] = [ids[to], ids[n]];
      send('order', { ids });
    } else if (act === 'rename') {
      const name = await SC.modal({ title: 'Rename scene', body: `<label class="row"><span>Name</span><input type="text" id="sc-name" maxlength="40" value="${esc(x.name)}" spellcheck="false"></label>`,
        buttons: [{ label: 'Cancel' }, { label: 'Rename', primary: true, value: (root) => $('#sc-name', root).value }] });
      if (name && name.trim()) send('edit', { id: x.id, name });
    } else if (act === 'delete') {
      const next = all[n + 1] || all[n - 1];
      const ok = await SC.modal({ title: `Delete “${x.name}”?`, body: `<p>Its layout is gone for good. The images, videos and texts themselves stay on your canvas.${x.id === active() && next ? ` Your stream switches to “${esc(next.name)}”.` : ''}</p>`,
        buttons: [{ label: 'Cancel' }, { label: 'Delete scene', primary: true, value: () => true }] });
      if (ok) send('delete', { id: x.id });
    }
  });
  bar.addEventListener('click', (e) => {
    if (e.target.closest('[data-add]')) { closeMenu(); addScene(); return; }
    const t = e.target.closest('[data-id]');
    if (!t) return;
    if (t.dataset.id !== active()) { closeMenu(); switchTo(t.dataset.id); } else if (menuFor === t.dataset.id) closeMenu(); else openMenu(t.dataset.id, t);
  });
  bar.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const t = e.target.closest('[data-id]');
    if (t) openMenu(t.dataset.id, t);
  });
  bar.addEventListener('wheel', (e) => { const t = $('.sb-tabs', bar); if (t) { t.scrollLeft += e.deltaY || e.deltaX; e.preventDefault(); } }, { passive: false });
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !e.target.closest('#scene-menu, #scenebar')) closeMenu(); });
  // Alt+1…9. By key position, so it works on every keyboard layout; AltGr (Ctrl+Alt) still types its characters.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !menu.hidden) { closeMenu(); return; }
    const d = /^(?:Digit|Numpad)([1-9])$/.exec(e.code);
    if (!d || !e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.repeat || document.querySelector('.modal-back')) return;
    const x = list()[d[1] - 1];
    if (!x) return;
    e.preventDefault();
    e.stopPropagation();
    switchTo(x.id);
  }, true);

  const prevRender = SC.onRender;
  SC.onRender = () => { if (prevRender) prevRender(); render(); };
  render();
})();
