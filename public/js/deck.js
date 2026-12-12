/*
 * Stream Deck window (account menu): download the plugin, connect it, see whether it is connected.
 * Everyone who can edit the canvas has their own key for it.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  async function api(p = '', method = 'GET') {
    const r = await fetch(SC.apiBase() + '/deck' + p, { method });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'That did not work');
    return j;
  }
  async function open() {
    $('#usermenu').hidden = true;
    let d;
    try { d = await api(); } catch (e) { SC.toast(e.message, 'error'); return; }
    SC.modal({
      title: 'Stream Deck',
      body: `<div class="sdk">
        <p class="note">Put scenes, sounds, triggers, items and timers on real buttons. They work while you play, with the editor closed. Keys light up when a scene is live or a sound plays.</p>
        <div class="sdk-state"><i></i><span></span></div>
        <section><b class="sdk-n">1</b><div><h4>Install the plugin</h4><p class="note">Open the downloaded file and let Stream Deck install it. Needs Stream Deck 7.1 or newer.</p>
          <a class="btn small" href="${SC_BASE}/streamdeck/Horizyx.streamDeckPlugin" download>${I('download', 14)}<span>Download plugin</span></a></div></section>
        <section><b class="sdk-n">2</b><div><h4>Connect it to this canvas</h4><p class="note">Press this on the computer with your Stream Deck. Your browser may ask to open Stream Deck: allow it.</p>
          <button class="btn small primary" data-sd="connect">${I('link', 14)}<span>Connect</span></button></div></section>
        <section><b class="sdk-n">3</b><div><h4>Add buttons</h4><p class="note">In the Stream Deck app, find <b>Horizyx</b> in the list on the right and drag an action onto a key. Then choose the scene, sound or item below it.</p></div></section>
        <details><summary>Connect by hand, or reset</summary>
          <p class="note">If Connect does nothing, copy your private link and paste it into the settings of any Horizyx key. It works like a password for these buttons, so don't show it on stream.</p>
          <div class="btnrow"><button class="btn small" data-sd="copy">${I('copy', 14)}<span>Copy private link</span></button><button class="btn small" data-sd="reset">${I('reload', 14)}<span>Make a new link…</span></button></div></details>
      </div>`,
      buttons: [{ label: 'Close' }],
    });
    const back = [...document.querySelectorAll('.modal-back')].pop();
    const show = () => {
      $('.sdk-state', back).className = 'sdk-state' + (d.connected ? d.outdated ? ' old' : ' on' : '');
      $('.sdk-state span', back).textContent = !d.connected ? 'Not connected yet' : d.outdated ? `Connected. A newer plugin is available (${d.version}): download and open it again.` : 'Connected. Your buttons are live.';
    };
    show();
    const timer = setInterval(async () => {
      if (!document.contains(back)) { clearInterval(timer); return; }
      try { d = await api(); show(); } catch { /* try again in a moment */ }
    }, 2000);
    back.addEventListener('click', async (e) => {
      const b = e.target.closest('[data-sd]');
      if (!b) return;
      if (b.dataset.sd === 'connect') {
        const a = document.createElement('a');
        a.href = 'streamdeck://plugins/message/com.lykai.horizyx/connect?streamdeck=hidden&link=' + encodeURIComponent(d.link);
        a.click();
      } else if (b.dataset.sd === 'copy') {
        try { await navigator.clipboard.writeText(d.link); SC.toast('Private link copied', 'info', 2000); } catch { SC.toast('Your browser did not allow copying', 'error'); }
      } else if (b.dataset.sd === 'reset') {
        const ok = await SC.modal({ title: 'Make a new link?', body: '<p>Your Stream Deck stops working with this canvas until you connect it again. Other people\'s Stream Decks are not affected.</p>', buttons: [{ label: 'Cancel' }, { label: 'Make new link', primary: true, value: () => true }] });
        if (ok) try { d = await api('/reset', 'POST'); show(); SC.toast('New link made. Press Connect again.', 'info', 4000); } catch (err) { SC.toast(err.message, 'error'); }
      }
    });
  }
  $('#menu-deck').addEventListener('click', open);
})();
