/*
 * OBS setup (step-by-step, with a link you can drag straight into OBS) and Stream check
 * (looks for things that would go wrong on stream: no overlay, old overlay code, wrong size,
 * blocked sound, media that doesn't load, chat not connected, triggers with missing parts…).
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 16) => window.icon(n, s);

  let overlays = { count: 0, outdated: 0, details: [] };
  let storage = null;
  const scene = () => SC.S.scene;
  const tw = () => (SC.twitchStatus ? SC.twitchStatus() : null);
  let chatConnectingSince = 0;

  // A zone or the tree can have its own overlay. Each one has its own name and size.
  const zoneName = (id) => ((scene().zones || []).find((z) => z.id === id && z.overlay) || {}).name;
  const isMain = (o) => !o.layer && !o.zone;
  function sizeOf(o) {
    const z = o.zone && (scene().zones || []).find((x) => x.id === o.zone && x.overlay);
    return z ? { w: Math.round(z.w), h: Math.round(z.h) } : { w: SC.stageW(), h: SC.stageH() };
  }
  const badSize = (o) => { const s = sizeOf(o); return o.obs && o.w && (o.w !== s.w || o.h !== s.h) && !(o.zone && !zoneName(o.zone)); };

  // ------------------------------------------------------------ OBS setup
  let setupEl = null;
  function obsLink() {
    const u = new URL(SC.overlayUrl());
    // OBS reads these when a link is dropped into it: the new Browser source gets this name and size.
    u.searchParams.set('layer-name', 'Horizyx');
    u.searchParams.set('layer-width', SC.stageW());
    u.searchParams.set('layer-height', SC.stageH());
    return u.toString();
  }
  function statusBox() {
    const d = overlays.details || [];
    if (!overlays.count) return `<div class="obs-live wait"><span class="dot"></span><div><b>Waiting for OBS…</b><small>As soon as the browser source loads, it shows up here.</small></div></div>`;
    const rows = d.map((o, n) => {
      const where = (o.sse ? 'Overlay (fallback connection)' : o.obs ? 'OBS browser source' : 'Browser tab (not OBS)') + (o.layer === 'tree' ? ' · bauble tree layer' : o.zone ? ` · zone “${zoneName(o.zone) || 'removed'}”` : '');
      const size = o.w ? `${o.w} × ${o.h}` : '';
      const bad = !o.current ? 'Old version: right-click it in OBS → Refresh'
        : o.zone && !zoneName(o.zone) ? 'This zone has no overlay of its own any more: remove this source in OBS'
          : badSize(o) ? `Size is ${size}, set it to ${sizeOf(o).w} × ${sizeOf(o).h}` : '';
      return `<li class="${bad ? 'bad' : 'ok'}">${I(bad ? 'eyeoff' : 'check', 14)}<span><b>${esc(where)}</b>${size ? ` · ${size}` : ''}${bad ? `<small>${esc(bad)}</small>` : ''}</span></li>`;
    }).join('');
    return `<div class="obs-live ok"><span class="dot"></span><div><b>Connected${overlays.count > 1 ? ` (${overlays.count})` : ''}</b><ul>${rows}</ul></div></div>`;
  }
  function openSetup() {
    closePanel();
    const owner = SC.isOwner();
    const W = SC.stageW(), H = SC.stageH();
    const back = document.createElement('div');
    back.className = 'modal-back';
    back.innerHTML = `<div class="modal obs-setup"><header>OBS setup<button class="ibtn x" data-act="close" title="Close">✕</button></header><div class="body">
      ${owner ? `
      <div class="step"><span class="num">1</span><div>
        <b>Add the overlay to OBS</b>
        <p>Drag this button into your OBS scene. OBS creates the browser source with the right size by itself.</p>
        <a class="btn primary obs-drag" draggable="true" href="${esc(obsLink())}" title="Drag me into OBS">${I('obs', 16)}<span>Drag into OBS</span></a>
        <p class="muted">Or by hand: in OBS, <b>Sources → + → Browser</b>, and paste this URL:</p>
        <div class="obs-url"><input type="password" readonly value="${esc(SC.overlayUrl())}" spellcheck="false"><button class="btn small" data-act="show" title="Show the URL">${I('eye', 14)}</button><button class="btn small primary" data-act="copy">${I('copy', 14)}<span>Copy</span></button></div>
        <p class="muted">Keep this link private: anyone with it can see your overlay. You can make a new one in Settings.</p>
      </div></div>` : `
      <div class="step"><span class="num">1</span><div><b>The streamer adds the overlay</b><p>Only the canvas owner sees the overlay link. These steps are what they do in OBS.</p></div></div>`}
      <div class="step"><span class="num">2</span><div>
        <b>Browser source settings</b>
        <ul class="obs-list">
          <li>${I('check', 14)}<span>Width <b>${W}</b>, Height <b>${H}</b> (your stream size)</span></li>
          <li>${I('check', 14)}<span><b>Control audio via OBS</b>: on, so Studio sounds, videos and alerts go through the OBS mixer</span></li>
          <li>${I('check', 14)}<span><b>Shutdown source when not visible</b>: off</span></li>
          <li>${I('check', 14)}<span><b>Refresh browser when scene becomes active</b>: off</span></li>
          <li>${I('check', 14)}<span><b>Custom CSS</b>: leave it as it is</span></li>
        </ul>
      </div></div>
      <div class="step"><span class="num">3</span><div>
        <b>Put it on top and fit it</b>
        <p>Move the source to the top of the list (above game and camera). Right-click it → <b>Transform → Fit to screen</b> (Ctrl+F).</p>
      </div></div>
      <div class="step"><span class="num">4</span><div>
        <b>Hear the sounds yourself (optional)</b>
        <p>In OBS: <b>Edit → Advanced Audio Properties</b>, find the browser source and set <b>Audio Monitoring</b> to <b>Monitor and Output</b>.</p>
      </div></div>
      <div class="obs-status-box">${statusBox()}</div>
    </div><footer><button class="btn" data-act="check">${I('check', 14)}<span>Run stream check</span></button><span class="spacer"></span><button class="btn primary" data-act="close">Done</button></footer></div>`;
    $('#modal-root').appendChild(back);
    setupEl = back;
    const close = () => { back.remove(); setupEl = null; };
    back.addEventListener('pointerdown', (e) => { if (e.target === back) close(); });
    back.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(); });
    back.addEventListener('click', async (e) => {
      const drag = e.target.closest('.obs-drag');
      if (drag) { e.preventDefault(); SC.toast('Drag this button into OBS (clicking would open the overlay here, with sound)', 'info', 4000); return; }
      const b = e.target.closest('[data-act]');
      if (!b) return;
      const act = b.dataset.act;
      if (act === 'close') close();
      if (act === 'check') { close(); openPanel(); }
      if (act === 'show') { const i = $('.obs-url input', back); i.type = i.type === 'password' ? 'text' : 'password'; }
      if (act === 'copy') {
        try { await navigator.clipboard.writeText(SC.overlayUrl()); SC.toast('Overlay URL copied', 'ok', 2500); }
        catch { const i = $('.obs-url input', back); i.type = 'text'; i.select(); SC.toast('Press Ctrl+C to copy', 'info'); }
      }
    });
    // Dragging into OBS: give it the link (with the size hints) as a URL.
    const drag = $('.obs-drag', back);
    if (drag) drag.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('text/uri-list', obsLink());
      e.dataTransfer.setData('text/plain', obsLink());
      e.dataTransfer.effectAllowed = 'copyLink';
    });
  }
  function refreshSetup() {
    const box = setupEl && $('.obs-status-box', setupEl);
    if (box) box.innerHTML = statusBox();
  }

  // ------------------------------------------------------------ checks
  const inStage = (it) => !!SceneRenderer.zoneOf(scene(), it) || it.x < SC.stageW() && it.y < SC.stageH() && it.x + it.w > 0 && it.y + it.h > 0; // on the stream, or in a zone with its own overlay
  function runChecks() {
    const out = [], passed = [];
    const sc = scene();
    const W = SC.stageW(), H = SC.stageH();
    const d = overlays.details || [];
    const add = (level, title, text, action) => out.push({ level, title, text, action });

    // OBS overlay
    if (!overlays.count || (d.length && !d.some(isMain))) add('warn', overlays.count ? 'The main overlay is not connected' : 'No OBS overlay connected', overlays.count ? 'Only a zone or the tree layer is open. The stream frame shows nothing until the main overlay is open in OBS.' : 'Nothing you place shows on stream until the overlay is open in OBS.', { label: 'OBS setup', run: openSetup });
    else passed.push('OBS overlay connected');
    if (overlays.outdated) add('error', 'OBS runs an old overlay version', 'It ignores some changes (like stopping videos). In OBS: right-click the browser source → Refresh.', { label: 'How', run: openSetup });
    else if (overlays.count) passed.push('Overlay is up to date');
    if (overlays.count && !d.some((o) => o.sse)) for (const z of (sc.zones || []).filter((x) => x.overlay && !d.some((o) => o.zone === x.id))) {
      if (sc.items.some((it) => it.visible && SceneRenderer.zoneOf(sc, it) === z)) add('warn', `The overlay of “${z.name}” is not connected`, 'What is in this zone shows only there. Select the zone and drag its overlay into OBS, or untick “Its own overlay”.');
    }
    const wrongSize = d.filter(badSize);
    if (wrongSize.length) add('warn', 'OBS browser source has the wrong size', `${wrongSize[0].zone ? `The overlay of “${zoneName(wrongSize[0].zone)}”` : 'It'} is ${wrongSize[0].w} × ${wrongSize[0].h}, ${wrongSize[0].zone ? 'the zone' : 'your stream'} is ${sizeOf(wrongSize[0]).w} × ${sizeOf(wrongSize[0]).h}. Set Width and Height in the browser source properties.`, { label: 'OBS setup', run: openSetup });
    else if (d.some((o) => o.obs)) passed.push('Overlay size matches the stream');
    if (overlays.count && d.length && d.every((o) => !o.sse && o.obs === false)) add('info', 'The overlay is open in a browser, not in OBS', 'Fine for testing. Viewers only see what OBS shows.');
    if (d.some((o) => o.audioBlocked)) add('warn', 'An overlay is not allowed to play sound', d.some((o) => o.obs) ? 'Check that the browser source is not muted in OBS.' : 'Browsers block sound until you click the page. In OBS this never happens.');
    else if (overlays.count) passed.push('Sound can play');

    // media that doesn't load (here or in OBS)
    const broken = new Set([...(SC.renderer.broken || []), ...d.flatMap((o) => o.broken || [])]);
    const brokenItems = [...broken].map((id) => SC.byId(id)).filter(Boolean);
    for (const it of brokenItems.slice(0, 6)) {
      add(it.visible && inStage(it) ? 'error' : 'warn', `“${it.name}” doesn't load`, /^https?:/.test(it.src) ? 'The web address no longer works. Replace it or delete the item.' : 'The file is missing. Import it again.', { label: 'Show', run: () => SC.showItem(it.id) });
    }
    if (!brokenItems.length) passed.push('All images and videos load');
    // empty browser sources on stream
    for (const it of sc.items.filter((i) => i.type === 'web' && !i.url && i.visible && inStage(i)).slice(0, 3)) {
      add('warn', `Browser source “${it.name}” has no address`, 'It shows nothing on stream.', { label: 'Show', run: () => SC.showItem(it.id) });
    }
    // the New media zone must stay off the stream
    const inbox = (sc.zones || []).find((z) => z.inbox);
    if (inbox && inbox.x < W && inbox.y < H && inbox.x + inbox.w > 0 && inbox.y + inbox.h > 0) {
      add('warn', 'The New media zone overlaps the stream', 'New imports land there and could show up on stream. Move the zone outside the purple frame.');
    } else passed.push('New media zone is off the stream');

    // Twitch
    const t = tw();
    const usesChat = sc.items.some((i) => i.type === 'widget') || (sc.triggers || []).some((x) => x.enabled) || (sc.emoteFx && sc.emoteFx.enabled);
    if (t && usesChat) {
      if (t.chat === 'nochannel') add('warn', 'No Twitch channel set', 'Widgets, triggers and chat emotes need to know which chat to read.', { label: 'Set it', run: () => SC.showTab('triggers') });
      else if (t.chat === 'connecting' && chatConnectingSince && Date.now() - chatConnectingSince > 15000) add('warn', `Can't reach the chat of #${t.channel}`, 'Twitch chat is not connected. Check the channel name, or wait a moment.', { label: 'Live tab', run: () => SC.showTab('live') });
      else if (t.chat === 'live') passed.push(`Reading chat of #${t.channel}`);
    }
    if (t && t.events && t.events.revoked) add('error', 'Twitch stopped sending channel points & follows', 'Connect again in the Triggers tab.', { label: 'Triggers', run: () => SC.showTab('triggers') });
    const needsEvents = (sc.triggers || []).some((x) => x.enabled && (x.on === 'redeem' || x.on === 'follow'))
      || sc.items.some((i) => i.type === 'widget' && i.widget === 'alerts' && (i.aFollow || i.aRedeem))
      || sc.items.some((i) => i.type === 'widget' && i.widget === 'goal' && i.goalKind === 'follows');
    if (sc.items.some((i) => i.type === 'widget' && i.widget === 'poll') && t && t.events && !t.events.votes) {
      if (t.events.possible) add('warn', 'Polls and predictions are not connected', 'Twitch needs your OK once before it sends them. Use the button at the top of the Triggers tab.', { label: 'Connect', run: () => SC.showTab('triggers') });
      else add('info', 'Polls and predictions only work on the hosted version', 'With Twitch login on Render. The Test button works here too.');
    }
    if (t && needsEvents && !(t.events && t.events.connected)) {
      if (t.events && t.events.possible) add('warn', 'Follows and channel points are not connected', 'Your alerts, goal or triggers use them. Click Connect in the Triggers tab once.', { label: 'Connect', run: () => SC.showTab('triggers') });
      else add('info', 'Follows and channel points only work on the hosted version', 'With Twitch login on Render. Everything else (chat, cheers, subs, raids) works here too.');
    }

    // triggers with missing parts
    const sounds = new Set((sc.sounds || []).map((s) => s.id));
    const itemIds = new Set(sc.items.map((i) => i.id)), groups = new Set((sc.groups || []).map((g) => g.id));
    let trigOk = true;
    for (const x of (sc.triggers || []).filter((x) => x.enabled)) {
      let problem = '';
      if (!x.actions.length) problem = 'It has no actions, so it does nothing.';
      else if ((x.on === 'command' || x.on === 'keyword') && !x.match) problem = x.on === 'command' ? 'It has no command.' : 'It has no word to look for.';
      else if (x.actions.some((a) => a.type === 'sound' && !sounds.has(a.id))) problem = 'Its sound is missing or not picked.';
      else if (x.actions.some((a) => a.type === 'show' && !(a.target.startsWith('group:') ? groups.has(a.target.slice(6)) : itemIds.has(a.target.slice(5))))) problem = 'What it should show is missing or not picked.';
      else if (x.actions.some((a) => a.type === 'move' && !(a.target.startsWith('group:') ? groups.has(a.target.slice(6)) : itemIds.has(a.target.slice(5))))) problem = 'What it should move is missing or not picked.';
      else if (x.actions.some((a) => a.type === 'move' && !(sc.zones || []).some((z) => z.id === a.zone))) problem = 'The zone it should move to is missing or not picked.';
      if (problem) { trigOk = false; add('warn', `Trigger “${x.name}” is incomplete`, problem, { label: 'Triggers', run: () => SC.showTab('triggers') }); }
    }
    if (trigOk && (sc.triggers || []).length) passed.push('Triggers are complete');

    // storage
    if (storage) {
      const pct = storage.usedMB / storage.maxMB;
      if (pct > 0.98) add('error', 'Storage is full', `${storage.usedMB} of ${storage.maxMB} MB used. Delete media you no longer need.`);
      else if (pct > 0.9) add('warn', 'Storage is almost full', `${storage.usedMB} of ${storage.maxMB} MB used.`);
      else passed.push(`Storage: ${storage.usedMB} of ${storage.maxMB} MB used`);
    }
    const order = { error: 0, warn: 1, info: 2 };
    out.sort((a, b) => order[a.level] - order[b.level]);
    return { issues: out, passed };
  }

  // ------------------------------------------------------------ badge + panel
  const btn = $('#btn-check');
  const panel = document.createElement('div');
  panel.id = 'check-panel';
  panel.hidden = true;
  document.body.appendChild(panel);
  let current = { issues: [], passed: [] };
  let badgeTimer = null;
  function update() {
    clearTimeout(badgeTimer);
    badgeTimer = setTimeout(() => {
      current = runChecks();
      const n = current.issues.filter((i) => i.level !== 'info').length;
      const badge = $('.badge', btn);
      badge.textContent = n;
      badge.hidden = !n;
      btn.classList.toggle('has-error', current.issues.some((i) => i.level === 'error'));
      btn.classList.toggle('has-warn', n > 0);
      btn.title = n ? `Stream check: ${n} thing${n === 1 ? '' : 's'} to look at` : 'Stream check: all good';
      if (!panel.hidden) renderPanel();
    }, 200);
  }
  function renderPanel() {
    const { issues, passed } = current;
    const ic = { error: 'eyeoff', warn: 'zap', info: 'chat' };
    panel.innerHTML = `<div class="ck-head"><b>Stream check</b><span class="muted">${issues.filter((i) => i.level !== 'info').length ? `${issues.filter((i) => i.level !== 'info').length} to look at` : 'All good'}</span><button class="ibtn" data-act="close" title="Close">✕</button></div>
      <div class="ck-list">${issues.map((x, n) => `<div class="ck-item ${x.level}"><span class="ck-ic">${I(ic[x.level], 14)}</span><div><b>${esc(x.title)}</b><small>${esc(x.text)}</small></div>${x.action ? `<button class="btn small" data-n="${n}">${esc(x.action.label)}</button>` : ''}</div>`).join('')}
      ${passed.length ? `<details class="ck-passed" ${issues.length ? '' : 'open'}><summary>${I('check', 13)} ${passed.length} check${passed.length === 1 ? '' : 's'} passed</summary><ul>${passed.map((p) => `<li>${I('check', 12)}${esc(p)}</li>`).join('')}</ul></details>` : ''}</div>
      <div class="ck-foot"><button class="btn small" data-act="setup">${I('obs', 14)}<span>OBS setup</span></button></div>`;
  }
  function openPanel() {
    panel.hidden = false;
    const r = btn.getBoundingClientRect();
    panel.style.top = r.bottom + 6 + 'px';
    panel.style.left = Math.max(8, Math.min(r.right - 380, innerWidth - 388)) + 'px';
    btn.classList.add('on');
    loadStorage();
    current = runChecks();
    renderPanel();
  }
  function closePanel() { panel.hidden = true; btn.classList.remove('on'); }
  btn.addEventListener('click', () => (panel.hidden ? openPanel() : closePanel()));
  panel.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.act === 'close') closePanel();
    else if (b.dataset.act === 'setup') openSetup();
    else if (b.dataset.n != null) { const x = current.issues[Number(b.dataset.n)]; closePanel(); if (x && x.action) x.action.run(); }
  });
  document.addEventListener('pointerdown', (e) => { if (!panel.hidden && !e.target.closest('#check-panel') && !e.target.closest('#btn-check')) closePanel(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !panel.hidden) closePanel(); });
  $('#btn-obs').addEventListener('click', openSetup);

  function loadStorage() {
    if (!SC.S.canvas) return;
    fetch(SC.apiBase() + '/check').then((r) => r.json()).then((j) => {
      storage = j.storage || null;
      if (j.overlays) overlays.details = j.overlays;
      update();
    }).catch(() => {});
  }
  setInterval(loadStorage, 60000);

  // ------------------------------------------------------------ hooks
  const prevRender = SC.onRender;
  SC.onRender = () => { if (prevRender) prevRender(); update(); };
  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'overlays') {
      overlays = { count: msg.count, outdated: msg.outdated || 0, details: msg.details || [] };
      refreshSetup();
      update();
    }
    if (msg.type === 'twitch-status') {
      if (msg.chat === 'connecting') { if (!chatConnectingSince) { chatConnectingSince = Date.now(); setTimeout(update, 16000); } }
      else chatConnectingSince = 0;
      setTimeout(update, 0);
      if (!storage) loadStorage();
    }
    if (prevEvent) prevEvent(msg);
  };
  // The renderer only exists once the editor has loaded the canvas.
  (function hookRenderer() { if (SC.renderer) SC.renderer.onMediaState = update; else setTimeout(hookRenderer, 100); })();
  SC.openObsSetup = openSetup;
})();
