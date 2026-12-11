/*
 * Studio: a soundboard on the right side of the editor.
 * Sounds are played by the OBS overlay page (so they go out on stream). The editor keeps its own
 * silent copy of each sound to drive the progress bars; switch on the headphones to hear it here too.
 * "Preview" is different: it plays the sound only in this browser (never on stream), always audible.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  const fmt = (t) => {
    t = Math.max(0, t || 0);
    return `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  };
  const list = $('#sound-list');
  const studio = $('#studio');
  const players = new Map(); // sound id -> { audio, src }
  let overlays = 0, outdated = 0;
  const searchEl = $('#sound-search');
  let query = '';
  let dragging = null, renderPending = false; // reordering a sound: hold back re-renders until it is dropped
  let preview = null; // { id, audio }: the one sound being previewed in this browser

  const sounds = () => (SC.S.scene.sounds = SC.S.scene.sounds || []);
  const soundById = (id) => sounds().find((s) => s.id === id);
  const master = () => (SC.S.scene.soundMaster == null ? 1 : SC.S.scene.soundMaster);
  // Browser-only volume: how loud things are in this editor tab. Saved in this browser, never sent anywhere.
  const saved = Number(localStorage.getItem('sc-browser-volume'));
  let browserVol = localStorage.getItem('sc-browser-volume') === null || !Number.isFinite(saved) ? 1 : clamp01(saved);

  // ------------------------------------------------------------ local players
  function player(so) {
    let p = players.get(so.id);
    if (!p || p.src !== so.src) {
      if (p) p.audio.pause();
      const audio = new Audio(so.src);
      audio.preload = 'auto';
      const id = so.id;
      audio.addEventListener('loadedmetadata', () => {
        const cur = soundById(id);
        if (cur && !cur.duration && Number.isFinite(audio.duration)) { cur.duration = Math.round(audio.duration * 100) / 100; SC.save(); }
        updateRow(id);
      });
      for (const ev of ['play', 'pause', 'ended']) audio.addEventListener(ev, () => updateRow(id));
      p = { audio, src: so.src };
      players.set(so.id, p);
    }
    applyAudioSettings(so, p.audio);
    return p;
  }
  function applyAudioSettings(so, audio) {
    audio.loop = !!so.loop;
    // Same mix as the stream (sound volume × master), scaled by the browser slider.
    audio.volume = so.muted ? 0 : clamp01(so.volume * master() * browserVol);
    audio.muted = !SC.S.audio; // heard in the editor only with the headphones on
  }
  function send(action, id, extra = {}) {
    return fetch(`${SC_BASE}/api/c/${encodeURIComponent(SC.S.canvas.id)}/sound`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, id, clientId: SC.CLIENT_ID, ...extra }),
    }).catch(() => SC.toast('Could not reach the server', 'error'));
  }

  // ------------------------------------------------------------ transport
  function toggle(id) {
    const so = soundById(id);
    if (!so) return;
    const a = player(so).audio;
    if (a.paused) {
      if (a.ended || (a.duration && a.currentTime >= a.duration - 0.05)) a.currentTime = 0;
      a.play().catch(() => {});
      send('play', id, { time: a.currentTime });
      if (!overlays) SC.toast('No OBS overlay is open, so this is not going out on stream right now.', 'warn', 3500);
    } else {
      a.pause();
      send('pause', id, { time: a.currentTime });
    }
  }
  function stop(id) {
    const p = players.get(id);
    if (p) { p.audio.pause(); p.audio.currentTime = 0; }
    send('stop', id);
    updateRow(id);
  }
  function stopAll() {
    for (const [id, p] of players) { p.audio.pause(); p.audio.currentTime = 0; updateRow(id); }
    send('stopall');
  }
  function seek(id, t, commit) {
    const p = players.get(id);
    if (!p) return;
    p.audio.currentTime = t;
    updateRow(id);
    if (commit) send('seek', id, { time: t, playing: !p.audio.paused });
  }
  // Another editor tab (or a reconnect) changed playback: follow it.
  function applyRemote(id, st) {
    const so = soundById(id);
    if (!so) return;
    const a = player(so).audio;
    let t = st.time || 0;
    if (a.duration && so.loop) t %= a.duration;
    if (!st.playing || Math.abs(a.currentTime - t) > 0.25) { try { a.currentTime = t; } catch { /* loading */ } }
    if (st.playing) a.play().catch(() => {}); else a.pause();
    updateRow(id);
  }

  // ------------------------------------------------------------ preview (this browser only)
  const previewVolume = (so) => clamp01(so.volume * browserVol);
  function stopPreview() {
    if (!preview) return;
    const { id, audio } = preview;
    preview = null;
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
    updateRow(id);
  }
  function togglePreview(id) {
    const so = soundById(id);
    if (!so) return;
    const same = preview && preview.id === id;
    stopPreview();
    if (same) return;
    const audio = new Audio(so.src);
    audio.volume = previewVolume(so);
    audio.addEventListener('ended', () => { if (preview && preview.audio === audio) stopPreview(); });
    audio.addEventListener('timeupdate', () => updateRow(id));
    preview = { id, audio };
    audio.play().catch(() => { if (preview && preview.audio === audio) stopPreview(); SC.toast('The browser blocked playback: click anywhere on the page, then try again', 'warn', 3500); });
    if (!browserVol) SC.toast('Browser volume is at 0%: turn it up under the Master slider to hear previews', 'warn', 3500);
    else if (!so.volume) SC.toast('This sound\'s volume is at 0%', 'warn', 2500);
    updateRow(id);
  }

  // ------------------------------------------------------------ reorder
  function moveSound(id, to) {
    const all = sounds(), from = all.findIndex((s) => s.id === id);
    to = Math.max(0, Math.min(all.length - 1, to));
    if (from < 0 || from === to) return false;
    all.splice(to, 0, ...all.splice(from, 1));
    SC.save();
    return true;
  }
  function startDrag(e, row) {
    if (query) { SC.toast('Clear the search to reorder sounds', 'info', 2500); return; }
    e.preventDefault();
    // Listen on the window: moving the row in the list would drop a pointer capture on it.
    dragging = row;
    row.classList.add('dragging');
    list.classList.add('reordering');
    const move = (ev) => {
      // Keep the list scrolling when dragging near its edges.
      const r = list.getBoundingClientRect();
      if (ev.clientY < r.top + 30) list.scrollTop -= 12; else if (ev.clientY > r.bottom - 30) list.scrollTop += 12;
      const rows = [...list.querySelectorAll('.sound')].filter((x) => x !== row);
      const before = rows.find((x) => { const b = x.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
      if (before) { if (row.nextElementSibling !== before) list.insertBefore(row, before); }
      else if (rows.length && list.lastElementChild !== row) list.appendChild(row);
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      row.classList.remove('dragging');
      list.classList.remove('reordering');
      dragging = null;
      const order = [...list.querySelectorAll('.sound')].map((x) => x.dataset.id);
      const all = sounds(), pos = new Map(order.map((id, n) => [id, n]));
      const before = all.map((x) => x.id).join();
      all.sort((a, b) => (pos.get(a.id) ?? 1e9) - (pos.get(b.id) ?? 1e9));
      if (all.map((x) => x.id).join() !== before) SC.save();
      renderPending = false;
      render();
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }

  // ------------------------------------------------------------ search
  function applyFilter() {
    const q = query.toLowerCase();
    const rows = [...list.querySelectorAll('.sound')];
    let shown = 0;
    for (const row of rows) {
      const so = soundById(row.dataset.id);
      const hit = !q || (so && so.name.toLowerCase().includes(q));
      row.hidden = !hit;
      if (hit) shown++;
    }
    let none = list.querySelector('.nomatch');
    if (q && rows.length && !shown) {
      if (!none) { none = document.createElement('div'); none.className = 'empty nomatch'; list.appendChild(none); }
      none.textContent = `No sound matches “${query}”`;
    } else if (none) none.remove();
    $('#sound-count').textContent = q && rows.length ? `${shown}/${rows.length}` : '';
    list.classList.toggle('filtered', !!q);
  }
  searchEl.addEventListener('input', () => { query = searchEl.value.trim(); applyFilter(); });
  searchEl.addEventListener('keydown', (e) => {
    e.stopPropagation(); // typing here never triggers canvas hotkeys
    if (e.key === 'Escape') { searchEl.value = ''; query = ''; applyFilter(); searchEl.blur(); }
  });

  // ------------------------------------------------------------ rendering
  const I = (n, s = 16) => window.icon(n, s);
  function render() {
    renderHead();
    const all = sounds();
    if (document.activeElement && document.activeElement.closest('#sound-list .sname[contenteditable=true]')) return;
    if (dragging) { renderPending = true; return; }
    if (!all.length) {
      list.innerHTML = `<div class="empty">${I('music', 28)}<br>No sounds yet.<br>Click <b>Add sounds</b> or drop MP3, WAV or OGG files here.<br>
        Each sound gets its own play, pause, stop, loop and volume, and plays on stream through the OBS overlay.</div>`;
    } else {
      list.innerHTML = all.map((so) => `
        <div class="sound" data-id="${so.id}">
          <div class="sound-top">
            <button class="grip" title="Drag to reorder (or focus and press ↑ / ↓)">${I('grip', 14)}</button>
            <span class="sicon">${I('music', 15)}</span>
            <span class="sname" title="Double-click to rename">${SC.esc(so.name)}</span>
            <button class="ibtn ${so.loop ? 'on' : ''}" data-act="loop" title="Loop ${so.loop ? 'on' : 'off'}">${I('loop')}</button>
            <button class="ibtn del" data-act="delete" title="Remove sound">${I('trash')}</button>
          </div>
          <div class="seek" data-act="seek" title="Click or drag to jump"><div class="fill"></div><div class="knob"></div></div>
          <div class="sound-bottom">
            <span class="time">0:00 / ${fmt(so.duration)}</span>
            <button class="ibtn ${so.muted ? 'off' : ''}" data-act="mute" title="${so.muted ? 'Muted: click to unmute' : 'Mute'}">${I(so.muted ? 'mute' : 'volume')}</button>
            <input type="range" data-act="volume" min="0" max="100" step="1" value="${Math.round(so.volume * 100)}" title="Volume">
            <output>${Math.round(so.volume * 100)}%</output>
          </div>
          <div class="sound-actions">
            <button class="btn small pv" data-act="preview" title="Listen in this browser only. Never goes out on stream."></button>
            <button class="btn small air" data-act="toggle" title="Play it on stream through the OBS overlay"></button>
            <button class="btn small" data-act="stop" title="Stop on stream">${I('stop', 14)}<span>Stop</span></button>
          </div>
        </div>`).join('');
    }
    for (const so of all) { player(so); updateRow(so.id); }
    // Drop players of removed sounds.
    for (const [id, p] of players) if (!soundById(id)) { p.audio.pause(); players.delete(id); }
    if (preview && !soundById(preview.id)) stopPreview();
    applyFilter();
  }
  function renderHead() {
    const st = $('#obs-status');
    st.classList.toggle('live', overlays > 0 && !outdated);
    st.classList.toggle('outdated', outdated > 0);
    st.textContent = outdated > 0
      ? `${outdated === overlays ? (overlays > 1 ? 'Your OBS overlays run an old version and ignore' : 'Your OBS overlay runs an old version and ignores') : `${outdated} of ${overlays} OBS overlays run an old version and ignore`} some changes (like stopping videos). In OBS: right-click the browser source → Refresh.`
      : overlays > 0
        ? `OBS overlay connected${overlays > 1 ? ` (${overlays})` : ''}: sounds go out on stream`
        : 'OBS overlay not open: sounds are only heard on stream while it is';
    renderVolumes();
  }
  function renderVolumes() {
    const m = $('#studio-master');
    if (document.activeElement !== m) m.value = Math.round(master() * 100);
    $('#studio-master-out').textContent = Math.round(master() * 100) + '%';
    const b = $('#studio-browser');
    if (document.activeElement !== b) b.value = Math.round(browserVol * 100);
    $('#studio-browser-out').textContent = Math.round(browserVol * 100) + '%';
    b.classList.toggle('off', !SC.S.audio);
    const mon = $('#studio-monitor');
    mon.classList.toggle('on', !!SC.S.audio);
    mon.title = SC.S.audio ? 'Hearing sounds and videos in the editor (click to stop)' : 'Also hear sounds and videos here in the editor';
  }

  function updateRow(id) {
    const row = list.querySelector(`.sound[data-id="${id}"]`);
    const p = players.get(id), so = soundById(id);
    if (!row || !p || !so) return;
    const a = p.audio;
    const dur = Number.isFinite(a.duration) ? a.duration : so.duration || 0;
    const playing = !a.paused && !a.ended;
    row.classList.toggle('playing', playing);
    const pb = row.querySelector('.air');
    const want = playing ? 'pause' : a.currentTime > 0.05 && !a.ended ? 'resume' : 'play';
    if (pb.dataset.state !== want) {
      pb.dataset.state = want;
      pb.innerHTML = want === 'pause' ? `${I('pause', 14)}<span>Pause overlay</span>` : `${I('play', 14)}<span>${want === 'resume' ? 'Resume on overlay' : 'Play on overlay'}</span>`;
      pb.classList.toggle('on', playing);
    }
    const pv = row.querySelector('.pv');
    const previewing = !!(preview && preview.id === id);
    if (pv.dataset.state !== String(previewing)) {
      pv.dataset.state = String(previewing);
      pv.innerHTML = previewing ? `${I('stop', 14)}<span>Stop preview</span>` : `${I('headphones', 14)}<span>Preview</span>`;
      pv.classList.toggle('on', previewing);
    }
    const pa = previewing && preview.audio, pd = pa && Number.isFinite(pa.duration) ? pa.duration : 0;
    pv.style.setProperty('--p', pd ? (clamp01(pa.currentTime / pd) * 100).toFixed(1) + '%' : '0%');
    row.classList.toggle('previewing', previewing);
    const f = dur ? clamp01(a.currentTime / dur) : 0;
    row.querySelector('.fill').style.width = f * 100 + '%';
    row.querySelector('.knob').style.left = f * 100 + '%';
    row.querySelector('.time').textContent = `${fmt(a.currentTime)} / ${fmt(dur)}`;
  }
  setInterval(() => { for (const [id, p] of players) if (!p.audio.paused) updateRow(id); }, 100);

  // ------------------------------------------------------------ interaction
  list.addEventListener('click', (e) => {
    const b = e.target.closest('[data-act]');
    const row = e.target.closest('.sound');
    if (!b || !row) return;
    const id = row.dataset.id, so = soundById(id);
    if (!so) return;
    switch (b.dataset.act) {
      case 'toggle': toggle(id); break;
      case 'preview': togglePreview(id); break;
      case 'stop': stop(id); break;
      case 'loop': so.loop = !so.loop; SC.save(); render(); break;
      case 'mute': so.muted = !so.muted; SC.save(); render(); break;
      case 'delete': removeSound(id); break;
    }
  });
  list.addEventListener('input', (e) => {
    if (e.target.dataset.act !== 'volume') return;
    const row = e.target.closest('.sound'), so = soundById(row.dataset.id);
    so.volume = Number(e.target.value) / 100;
    if (so.volume > 0 && so.muted) { so.muted = false; const mb = row.querySelector('[data-act=mute]'); mb.classList.remove('off'); mb.innerHTML = I('volume'); }
    row.querySelector('output').textContent = e.target.value + '%';
    applyAudioSettings(so, player(so).audio);
    if (preview && preview.id === so.id) preview.audio.volume = previewVolume(so);
    SC.save(); // the overlay picks up the new volume live
  });
  list.addEventListener('pointerdown', (e) => {
    const grip = e.target.closest('.grip');
    if (grip && e.button === 0) startDrag(e, grip.closest('.sound'));
  });
  list.addEventListener('keydown', (e) => {
    const grip = e.target.closest('.grip');
    if (!grip || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    e.stopPropagation();
    if (query) { SC.toast('Clear the search to reorder sounds', 'info', 2500); return; }
    const id = grip.closest('.sound').dataset.id, idx = sounds().findIndex((s) => s.id === id);
    if (moveSound(id, idx + (e.key === 'ArrowUp' ? -1 : 1))) {
      render();
      list.querySelector(`.sound[data-id="${id}"] .grip`)?.focus();
    }
  });
  // Seek bar: click or drag.
  list.addEventListener('pointerdown', (e) => {
    const bar = e.target.closest('.seek');
    if (!bar) return;
    const id = bar.closest('.sound').dataset.id, p = players.get(id);
    if (!p || !Number.isFinite(p.audio.duration)) return;
    const at = (ev) => { const r = bar.getBoundingClientRect(); return clamp01((ev.clientX - r.left) / r.width) * p.audio.duration; };
    bar.setPointerCapture(e.pointerId);
    seek(id, at(e), false);
    const move = (ev) => seek(id, at(ev), false);
    const up = (ev) => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', up); seek(id, at(ev), true); };
    bar.addEventListener('pointermove', move);
    bar.addEventListener('pointerup', up);
  });
  list.addEventListener('dblclick', (e) => {
    const name = e.target.closest('.sname');
    if (!name) return;
    const so = soundById(name.closest('.sound').dataset.id);
    name.contentEditable = 'true';
    name.focus();
    document.getSelection().selectAllChildren(name);
    const finish = (commit) => {
      name.removeEventListener('blur', onBlur);
      name.contentEditable = 'false';
      const val = name.textContent.trim().slice(0, 120);
      if (commit && val) { so.name = val; SC.save(); }
      render();
    };
    const onBlur = () => finish(true);
    name.addEventListener('blur', onBlur);
    name.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') { ev.preventDefault(); name.blur(); }
      if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
    });
  });

  function removeSound(id) {
    const all = sounds(), idx = all.findIndex((s) => s.id === id);
    if (idx < 0) return;
    const [so] = all.splice(idx, 1);
    stop(id);
    if (preview && preview.id === id) stopPreview();
    SC.save();
    render();
    // Undo straight from the notification.
    const el = document.createElement('div');
    el.className = 'toast';
    el.innerHTML = `<div class="msg" style="display:flex;align-items:center;gap:10px">Removed “${SC.esc(so.name)}”
      <button class="btn small" style="margin-left:auto">Undo</button></div>`;
    $('#toasts').appendChild(el);
    const timer = setTimeout(() => el.remove(), 7000);
    el.querySelector('button').addEventListener('click', () => {
      clearTimeout(timer);
      el.remove();
      sounds().splice(Math.min(idx, sounds().length), 0, so);
      SC.save();
      render();
    });
  }

  async function addSoundFiles(files) {
    for (const f of files) {
      const t = SC.toast(`Uploading ${f.name}…`, 'info', 0, true);
      try {
        const res = await SC.upload(f, (p) => t.progress(p));
        if (res.kind !== 'audio') throw new Error('not a sound file');
        sounds().push({ id: SC.rid(), name: f.name.replace(/\.[^.]+$/, '').slice(0, 120) || 'Sound', src: res.src, volume: 1, loop: false, muted: false, duration: 0 });
        SC.save();
        render();
      } catch (err) {
        SC.toast(`${f.name}: ${err.message}`, 'error', 6000);
      }
      t.close();
    }
  }

  // header controls
  $('#studio-add').addEventListener('click', () => $('#sound-input').click());
  $('#sound-input').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; if (files.length) addSoundFiles(files); });
  $('#studio-stopall').addEventListener('click', stopAll);
  $('#studio-master').addEventListener('input', (e) => {
    SC.S.scene.soundMaster = Number(e.target.value) / 100;
    $('#studio-master-out').textContent = e.target.value + '%';
    for (const so of sounds()) applyAudioSettings(so, player(so).audio);
    SC.save();
  });
  $('#studio-browser').addEventListener('input', (e) => {
    browserVol = Number(e.target.value) / 100;
    localStorage.setItem('sc-browser-volume', String(browserVol));
    $('#studio-browser-out').textContent = e.target.value + '%';
    // Turning it up means you want to hear it: switch the headphones on.
    if (browserVol > 0 && !SC.S.audio) setMonitor(true, false);
    SC.renderer.volumeScale = browserVol;
    if (preview) { const so = soundById(preview.id); if (so) preview.audio.volume = previewVolume(so); }
    SC.renderer.render(SC.S.scene.items);
    for (const so of sounds()) applyAudioSettings(so, player(so).audio);
  });
  function setMonitor(on, announce) {
    SC.S.audio = on;
    localStorage.setItem('sc-editor-audio', SC.S.audio ? '1' : '0');
    SC.renderer.audio = SC.S.audio;
    SC.renderer.render(SC.S.scene.items);
    for (const so of sounds()) applyAudioSettings(so, player(so).audio);
    renderHead();
    if (announce) SC.toast(SC.S.audio ? 'You now hear sounds and videos in this browser too' : 'This browser is silent again (stream audio is unchanged)', 'info', 2500);
  }
  $('#studio-monitor').addEventListener('click', () => setMonitor(!SC.S.audio, true));

  // drop sound files onto the Studio
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  studio.addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; studio.classList.add('dropping'); } });
  studio.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; studio.classList.remove('dropping'); } });
  studio.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  studio.addEventListener('drop', (e) => {
    e.preventDefault();
    e.stopPropagation();
    depth = 0;
    studio.classList.remove('dropping');
    const files = [...e.dataTransfer.files];
    const audio = files.filter((f) => (f.type || '').startsWith('audio/') || /\.(mp3|wav|ogg|oga|m4a|aac|flac|opus|weba)$/i.test(f.name));
    if (files.length > audio.length) SC.toast('Images and videos go on the canvas: drop them there.', 'warn', 3500);
    if (audio.length) addSoundFiles(audio);
  });

  // ------------------------------------------------------------ hooks from the editor
  SC.addSoundFiles = addSoundFiles;
  // From the Library: a sound that is already uploaded.
  SC.addSoundSrc = (src, name) => {
    sounds().push({ id: SC.rid(), name: String(name || 'Sound').slice(0, 120), src, volume: 1, loop: false, muted: false, duration: 0 });
    SC.save();
    render();
    if (SC.showTab) SC.showTab('sounds');
    SC.toast(`Added “${name}” to the Studio`, 'info', 2500);
  };
  SC.studio = { get preview() { return preview && { id: preview.id, paused: preview.audio.paused, volume: preview.audio.volume }; }, moveSound };
  SC.onRender = render;
  SC.onEvent = (msg) => {
    if (msg.type === 'overlays') { overlays = msg.count; outdated = msg.outdated || 0; renderHead(); }
    else if (msg.type === 'sound' && msg.origin !== SC.CLIENT_ID) applyRemote(msg.id, msg);
    else if (msg.type === 'sounds') for (const [id, st] of Object.entries(msg.states || {})) applyRemote(id, st);
  };
})();
