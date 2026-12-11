/*
 * Activity log: who changed what on this canvas, newest at the bottom. Sits next to the "who's online" box.
 * Click a line to select and show that item.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  const el = $('#activity');
  let entries = [], open = localStorage.getItem('sc-activity-open') === '1', unseen = 0, loaded = false;

  const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function line(e) {
    const exists = e.itemId && SC.byId(e.itemId);
    return `<div class="act-line${exists ? ' link' : ''}" data-item="${exists ? esc(e.itemId) : ''}" title="${exists ? 'Click to show it' : ''}">
      <span class="act-t">${time(e.at)}</span><b style="color:${esc(e.color || '#a970ff')}">${esc(e.name)}</b> ${esc(e.verb)} ${esc(e.target)}</div>`;
  }
  function render() {
    const last = entries[entries.length - 1];
    el.classList.toggle('open', open);
    el.innerHTML = `<button class="act-head" data-act="toggle" title="${open ? 'Collapse' : 'Show what everyone changed'}">
        ${I('list', 13)}<span>Activity</span>${!open && unseen ? `<em>${unseen > 99 ? '99+' : unseen}</em>` : ''}
        ${!open && last ? `<small>${esc(last.name)} ${esc(last.verb)} ${esc(last.target)}</small>` : ''}
        <i class="chev">${I(open ? 'chevronDown' : 'chevronUp', 13)}</i></button>
      ${open ? `<div class="act-list">${entries.length ? entries.map(line).join('') : '<p class="act-empty">Changes by you and your moderators show up here.</p>'}</div>` : ''}`;
    const list = $('.act-list', el);
    if (list) list.scrollTop = list.scrollHeight;
  }
  function load() {
    if (!SC.S.canvas) return;
    fetch(SC.apiBase() + '/activity').then((r) => r.json()).then((j) => {
      entries = j.entries || [];
      loaded = true;
      render();
    }).catch(() => {});
  }
  el.addEventListener('click', (e) => {
    if (e.target.closest('[data-act=toggle]')) {
      open = !open;
      unseen = 0;
      localStorage.setItem('sc-activity-open', open ? '1' : '0');
      render();
      return;
    }
    const l = e.target.closest('.act-line.link');
    if (l && l.dataset.item) SC.showItem(l.dataset.item);
  });
  // Scrolling the list must not zoom the canvas underneath.
  el.addEventListener('wheel', (e) => e.stopPropagation(), { passive: true });
  el.addEventListener('pointerdown', (e) => e.stopPropagation());

  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'activity') {
      const i = entries.findIndex((x) => x.id === msg.entry.id);
      if (i >= 0) entries[i] = msg.entry;
      else {
        entries.push(msg.entry);
        if (entries.length > 150) entries.shift();
        if (!open && msg.entry.uid !== (SC.S.me && SC.S.me.id)) unseen++;
      }
      // Only redraw what changed while open, so scrolling up to read stays put.
      const list = open && $('.act-list', el);
      if (list) {
        const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
        const old = i >= 0 && list.children[list.children.length - (entries.length - i)];
        const html = line(msg.entry);
        if (old && old.classList.contains('act-line')) old.outerHTML = html;
        else { $('.act-empty', list)?.remove(); list.insertAdjacentHTML('beforeend', html); while (list.children.length > 150) list.firstElementChild.remove(); }
        if (atBottom) list.scrollTop = list.scrollHeight;
      } else render();
      return;
    }
    if (msg.type === 'twitch-status' && !loaded) load(); // first message after connecting
    if (prevEvent) prevEvent(msg);
  };
})();
