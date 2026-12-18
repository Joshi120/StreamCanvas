/*
 * Help (a quick tour) and What's new (shown once after an update, also in the account menu).
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 16) => window.icon(n, s);
  const SEEN = 'sc-whatsnew-seen';

  // ------------------------------------------------------------ what's new
  let changelog = null;
  const loadChangelog = () => (changelog ? Promise.resolve(changelog)
    : fetch(SC_BASE + '/changelog.json', { cache: 'no-cache' }).then((r) => r.json()).then((j) => (changelog = Array.isArray(j) ? j : [])));
  function showWhatsNew() {
    loadChangelog().then((list) => {
      if (!list.length) return;
      localStorage.setItem(SEEN, list[0].id);
      const body = list.map((e, i) => `<section class="wn-entry ${i ? 'old' : ''}">
        <h4>${i ? '' : '<span class="wn-new">New</span>'}${esc(e.title)}</h4>
        <ul>${e.items.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></section>`).join('');
      SC.modal({ title: "What's new in Horizyx", body: `<div class="wn">${body}</div>`, buttons: [{ label: 'Nice', primary: true, value: () => 1 }] });
    }).catch(() => SC.toast("Couldn't load what's new", 'error'));
  }
  // Once after an update: when the newest entry is one you haven't seen.
  setTimeout(() => {
    loadChangelog().then((list) => {
      if (list.length && localStorage.getItem(SEEN) !== list[0].id && !document.querySelector('.modal-back')) showWhatsNew();
    }).catch(() => {});
  }, 1500);

  // ------------------------------------------------------------ help: a quick tour
  const kbd = (k) => `<kbd>${esc(k)}</kbd>`;
  const STEPS = [
    ['monitor', 'The canvas', `The whole middle is an endless canvas. The <b>purple frame</b> is your stream: whatever is inside it shows up at exactly that spot in OBS. Everything outside is storage, never on stream. Zoom with the mouse wheel, pan with right-drag or ${kbd('Space')}+drag, ${kbd('F')} jumps back to the stream.`],
    ['upload', 'Adding things', `<b>Import</b>, drag &amp; drop or paste (${kbd('Ctrl')}+${kbd('V')}) images, GIFs and videos. New things land in the green <b>New media</b> zone, so nothing appears on stream by accident; drag them into the frame when you're ready. The toolbar also has <b>Library</b>, <b>Twitch clip</b>, <b>Emotes</b>, <b>Draw</b> (${kbd('P')}), text, shapes, zones and browser sources.`],
    ['layers', 'Scenes', `Press <b>Add scenes</b> above the canvas to keep layouts like Starting soon, Gameplay and BRB. Click one (or ${kbd('Alt')}+${kbd('1')} to ${kbd('9')}) and the stream switches. The <b>pencil</b> opens a scene off air: change it in peace, your stream stays where it is until you press Put on stream. Every scene uses the same items but remembers which are showing and where. So <b>hide</b> what you don't want in a scene; deleting it removes it from all of them.`],
    ['sliders', 'Changing things', 'Click to select, drag to move, pull the handles to resize or rotate. The panel on the right shows every setting of the selection, including effects like DVD bounce, and how it comes in and goes out when something shows or hides it. Right-click for more. <b>Layers</b> in the toolbar lists everything if you prefer a list.'],
    ['music', 'Studio (right side)', '<b>Sounds</b> is your soundboard (Preview just for you, Play on overlay for stream). <b>Widgets</b> adds chat, alerts, shoutouts, goals, timers, polls and predictions, and a bauble tree viewers decorate with bits. <b>Triggers</b> lets chat commands, channel points, subs and raids play sounds or show things. <b>Live</b> shows your stream and chat. Got a Stream Deck? <b>Stream Deck</b> in the account menu puts all of this on real buttons. <b>Emotes</b> makes chat emotes fly across the stream or slide along the bottom, with combined (zero-width) emotes stacked as one. Streaming with a partner? Add their channel under <b>2nd channel</b> in the Preview menu: you get their emotes too, and a switch next to Preview picks whose chat and stream count.'],
    ['obs', 'Into OBS', '<b>OBS setup</b> walks you through it: drag the button into OBS and you are done. <b>Stream check</b> shows a number when something needs a look, like an overlay that is not connected. A <b>zone</b> can also be its own overlay in OBS: select it and tick <b>Its own overlay</b>.'],
    ['users', 'Together', 'Moderators you add in Settings edit the same canvas live: you see their cursors, and the Activity box shows who changed what. Ctrl+Z only undoes your own changes. If something went really wrong, <b>Backups</b> in the account menu brings back an earlier version.'],
  ];
  function showHelp() {
    const body = `<div class="help-tour">${STEPS.map(([ic, t, x], n) => `<section class="ht-step"><span class="ht-ic">${I(ic, 18)}</span><div><h4>${n + 1}. ${t}</h4><p>${x}</p></div></section>`).join('')}
      <p class="ht-foot">All keyboard shortcuts are listed in the bar at the bottom of the canvas.</p></div>`;
    SC.modal({
      title: 'Quick tour',
      body,
      buttons: [{ label: "What's new", value: () => 'new' }, { label: 'Got it', primary: true, value: () => 1 }],
    }).then((v) => { if (v === 'new') showWhatsNew(); });
  }

  $('#btn-help').addEventListener('click', showHelp);
  $('#menu-help').addEventListener('click', () => { $('#usermenu').hidden = true; showHelp(); });
  $('#menu-whatsnew').addEventListener('click', () => { $('#usermenu').hidden = true; showWhatsNew(); });
  SC.showHelp = showHelp;
  SC.showWhatsNew = showWhatsNew;
})();
