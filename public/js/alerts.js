/*
 * Alerts window: picture, sound, text and length for every kind of alert, and special ones for big moments.
 * Opened from an Alerts widget's settings. "Play here" only plays in this window; "Test on stream" goes through the server.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 14) => window.icon(n, s);
  const KINDS = {
    follow: { name: 'Follows', every: 'Every follow' },
    sub: { name: 'Subs', every: 'Every sub', big: 'Add one for long-time subs', unit: 'months', start: 12, sample: 3 },
    gift: { name: 'Gift subs', every: 'Every gift', big: 'Add one for bigger gifts', unit: 'gift subs', start: 10, sample: 1 },
    raid: { name: 'Raids', every: 'Every raid', big: 'Add one for bigger raids', unit: 'viewers', start: 50, sample: 5 },
    cheer: { name: 'Cheers', every: 'Every cheer', big: 'Add one for bigger cheers', unit: 'bits', start: 1000, sample: 100 },
    redeem: { name: 'Channel points', every: 'Every reward', big: 'Add one for a certain reward', sample: 0 },
  };
  const key = (p, k) => p + k[0].toUpperCase() + k.slice(1);
  let id = '', kind = 'follow', back = null, stage = null, lib = [], lastSig = '';
  const item = () => SC.byId(id);
  const looks = () => item().looks || (item().looks = []);
  const plain = (make) => {
    let l = looks().find((x) => x.kind === kind && !x.special);
    if (!l && make) { l = { id: SC.rid(), kind, special: false, min: 0, reward: '', text: '', img: '', snd: '', vol: 1, secs: 0 }; looks().push(l); }
    return l || { id: 'plain', img: '', snd: '', vol: 1, secs: 0 };
  };
  const find = (lid) => (lid === 'plain' ? plain(false) : looks().find((x) => x.id === lid));
  const change = (fn) => { SC.mutate(fn); render(); };
  const fileName = (src) => { const f = lib.find((x) => x.src === src); return f ? f.name : src ? (src.startsWith('/media/') ? 'File' : 'Linked picture') : ''; };
  const loadLib = () => fetch(SC.apiBase() + '/library').then((r) => r.json()).then((j) => { lib = j.files || []; }).catch(() => {});

  const thumb = (src) => (window.SceneRenderer.isVideo(src) ? `<video src="${esc(src)}" muted preload="metadata"></video>` : `<img src="${esc(src)}" alt="">`);
  function card(l, special) {
    const k = KINDS[kind], base = plain(false), inherit = special ? 'Same as ' + k.every.toLowerCase() : '';
    const pic = `<div class="al-slot"><span class="al-lab">Picture or video</span><button class="al-pick" data-al="img">${l.img ? `${thumb(l.img)}<span>${esc(fileName(l.img))}</span>` : `${I('image', 16)}<span>${special && base.img ? inherit : 'Choose…'}</span>`}</button>${l.img ? `<button class="ibtn" data-al="no-img" title="Remove picture" aria-label="Remove picture">${I('trash', 14)}</button>` : ''}</div>`;
    const snd = `<div class="al-slot"><span class="al-lab">Sound</span><button class="al-pick" data-al="snd">${I('music', 16)}<span>${l.snd ? esc(fileName(l.snd)) : special && base.snd ? inherit : 'Choose…'}</span></button>${l.snd ? `<button class="ibtn" data-al="no-snd" title="Remove sound" aria-label="Remove sound">${I('trash', 14)}</button>` : ''}</div>`;
    const hasSound = l.snd || (l.img && window.SceneRenderer.isVideo(l.img));
    return `<section class="al-card" data-id="${esc(l.id)}">
      <div class="al-top">${!special ? `<b>${k.every}</b>` : kind === 'redeem' ? `<label class="al-when">Reward called <input type="text" data-f="reward" maxlength="100" value="${esc(l.reward)}" placeholder="exact name of the reward" spellcheck="false"></label>`
    : `<label class="al-when">From <input type="number" data-f="min" min="1" max="10000000" step="1" value="${l.min}"> ${k.unit}</label>`}
        <span class="spacer"></span><button class="btn small" data-al="play">${I('play', 13)}<span>Play here</span></button><button class="btn small" data-al="test" title="Shows it on your canvas and in OBS">${I('obs', 13)}<span>Test on stream</span></button>
        ${special ? `<button class="btn small icon danger" data-al="rm" title="Remove this alert" aria-label="Remove this alert">${I('trash', 14)}</button>` : ''}</div>
      <label class="al-text"><span class="al-lab">Text</span><input type="text" data-f="text" maxlength="200" value="${esc(special ? l.text : item()[key('t', kind)])}" placeholder="${esc(special ? item()[key('t', kind)] : '')}" spellcheck="false"></label>
      <div class="al-media">${pic}${snd}</div>
      <div class="al-media">
        <label class="al-slot ${hasSound ? '' : 'off'}"><span class="al-lab">Volume</span><input type="range" data-f="vol" min="0" max="100" value="${Math.round(l.vol * 100)}" ${hasSound ? '' : 'disabled'}><output>${Math.round(l.vol * 100)}%</output></label>
        <label class="al-slot"><span class="al-lab">Show for</span><input type="number" data-f="secs" min="1" max="120" step="0.5" value="${l.secs || ''}" placeholder="${(special && base.secs) || item().duration}"><em>seconds</em></label></div>
    </section>`;
  }
  function render(force) {
    if (!back || !document.contains(back)) return;
    const it = item();
    if (!it || it.widget !== 'alerts') { back._close(null); return; }
    const sig = JSON.stringify([kind, it, lib.length]);
    if (sig === lastSig && !force) return;
    const typing = document.activeElement && $('.al-list', back).contains(document.activeElement) && document.activeElement.matches('input') ? document.activeElement : null;
    if (typing && !force) return; // redrawn when the field is left
    lastSig = sig;
    const on = it[key('a', kind)], special = looks().filter((l) => l.kind === kind && l.special).sort((a, b) => a.min - b.min);
    $('.al-kinds', back).innerHTML = Object.entries(KINDS).map(([k, v]) => `<button class="chip${k === kind ? ' on' : ''}${it[key('a', k)] ? '' : ' dim'}" data-kind="${k}" aria-pressed="${k === kind}">${v.name}</button>`).join('');
    $('.al-list', back).innerHTML = `<label class="row check"><input type="checkbox" data-f="on" ${on ? 'checked' : ''}> Show these alerts</label>
      ${card(plain(false), false)}${special.map((l) => card(l, true)).join('')}
      ${KINDS[kind].big ? `<button class="btn small" data-al="add">${I('plus', 14)}<span>${KINDS[kind].big}</span></button>` : ''}
      <p class="note">{name}${kind === 'follow' ? ' is' : kind === 'redeem' ? ' and {reward} are' : ' and {amount} are'} filled in. ${KINDS[kind].big ? 'Whatever you leave empty in a special alert is taken from the normal one.' : ''}</p>`;
    stage.render([{ ...it, id: 'al-preview', x: 0, y: 0, rotation: 0, opacity: 1, visible: true, glide: 0, fx: 'none' }]);
    fit();
  }
  function fit() {
    const it = item(), box = $('.al-stage', back), root = box.firstElementChild;
    const s = Math.min(box.clientWidth / it.w, box.clientHeight / it.h);
    root.style.cssText = `position:absolute;left:${(box.clientWidth - it.w * s) / 2}px;top:${(box.clientHeight - it.h * s) / 2}px;width:${it.w}px;height:${it.h}px;transform-origin:0 0;transform:scale(${s})`;
  }
  // What to pretend happened, so that exactly this look is the one that fits.
  const sample = (l) => ({ kind, amount: l.special ? l.min : KINDS[kind].sample || 0, reward: l.special && l.reward ? l.reward : 'Hydrate!' });
  function play(l) {
    const s = sample(l), rec = stage.els.get('al-preview');
    clearTimeout(rec.w.timer);
    rec.w.queue = [];
    rec.w.showing = null;
    stage.audio = true; // you pressed play, so you get to hear it (at your own Browser volume)
    stage.volumeScale = SC.renderer.volumeScale;
    stage.master = SC.S.scene.soundMaster ?? 1;
    stage.feed({ widget: 'alert', only: 'al-preview', alert: { ...s, name: 'TestViewer', months: s.amount, message: ['sub', 'cheer'].includes(kind) ? 'Love the stream!' : '' } });
  }

  // ------------------------------------------------------------ choosing a file
  function choose(type) {
    return new Promise((resolve) => {
      const audio = type === 'snd';
      const p = SC.modal({
        title: audio ? 'Choose a sound' : 'Choose a picture or video',
        body: `<div class="al-choose"><div class="al-tools"><button class="btn small primary" data-up>${I('upload', 14)}<span>Upload…</span></button><input type="search" placeholder="Search your Library…" spellcheck="false" aria-label="Search your Library"><input type="file" hidden accept="${audio ? 'audio/*,.mp3,.wav,.ogg,.m4a,.aac,.flac,.opus' : 'image/*,video/mp4,video/webm,.gif,.webp,.apng,.webm,.mp4'}"></div><div class="al-files"></div></div>`,
        buttons: [{ label: 'Cancel' }],
      });
      const b = [...document.querySelectorAll('.modal-back')].pop(), files = $('.al-files', b), q = $('input[type=search]', b), up = $('input[type=file]', b);
      let ear = null;
      const hush = () => { if (ear) { ear.pause(); ear = null; } };
      const done = (src) => { hush(); b._close(null); resolve(src); };
      p.then(() => { hush(); resolve(''); });
      const show = () => {
        const s = q.value.toLowerCase(), list = lib.filter((f) => (audio ? f.kind === 'audio' : f.kind !== 'audio') && (!s || f.name.toLowerCase().includes(s))).slice(0, 300);
        files.className = 'al-files' + (audio ? ' list' : '');
        files.innerHTML = list.length ? list.map((f) => (audio
          ? `<div class="al-file"><button class="ibtn" data-ear="${esc(f.src)}" title="Listen" aria-label="Listen to ${esc(f.name)}">${I('play', 14)}</button><button class="al-name" data-src="${esc(f.src)}">${esc(f.name)}</button></div>`
          : `<button class="al-file" data-src="${esc(f.src)}" title="${esc(f.name)}">${thumb(f.src)}<span>${esc(f.name)}</span></button>`)).join('')
          : `<p class="note">${s ? 'Nothing in your Library matches.' : audio ? 'No sounds in your Library yet. Upload one.' : 'No pictures in your Library yet. Upload one.'}</p>`;
      };
      q.addEventListener('input', show);
      q.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); } });
      $('[data-up]', b).addEventListener('click', () => up.click());
      up.addEventListener('change', async () => {
        const f = up.files[0];
        if (!f) return;
        const t = SC.toast(`Uploading ${f.name}…`, 'info', 0, true);
        try {
          const r = await SC.upload(f, (x) => t.progress(x));
          if ((r.kind === 'audio') !== audio) throw new Error(audio ? 'That is not a sound file' : 'That is not a picture or video');
          await loadLib();
          done(r.src);
        } catch (e) { SC.toast(e.message, 'error', 6000); }
        t.close();
      });
      files.addEventListener('click', (e) => {
        const l = e.target.closest('[data-ear]'), f = e.target.closest('[data-src]');
        if (l) {
          const same = ear && ear.dataset.src === l.dataset.ear;
          hush();
          if (!same) { ear = new Audio(l.dataset.ear); ear.dataset.src = l.dataset.ear; ear.volume = SC.renderer.volumeScale; ear.play().catch(() => {}); }
        } else if (f) done(f.dataset.src);
      });
      loadLib().then(show);
      show();
    });
  }

  // ------------------------------------------------------------ the window
  async function open(itemId) {
    id = itemId;
    lastSig = '';
    const it = item();
    if (!it[key('a', kind)]) kind = Object.keys(KINDS).find((k) => it[key('a', k)]) || 'follow';
    const closed = SC.modal({ title: 'Alerts', body: '<div class="al"><div class="al-kinds" role="group" aria-label="Kind of alert"></div><div class="al-stage"><div></div></div><div class="al-list"></div></div>', buttons: [{ label: 'Done', primary: true, value: () => 1 }] });
    back = [...document.querySelectorAll('.modal-back')].pop();
    const mine = back;
    back.firstElementChild.classList.add('al-modal');
    stage = new window.SceneRenderer($('.al-stage > div', back), { mode: 'editor' });
    closed.then(() => { stage.render([]); if (back === mine) back = null; }); // also stops its sound
    back.addEventListener('click', onClick);
    back.addEventListener('input', onInput);
    back.addEventListener('change', onInput);
    back.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('.al-list input')) { e.preventDefault(); e.stopPropagation(); e.target.blur(); } }, true);
    back.addEventListener('focusout', () => setTimeout(() => render(), 0));
    render(true);
    await loadLib();
    render(true);
  }
  async function onClick(e) {
    const k = e.target.closest('[data-kind]');
    if (k) { kind = k.dataset.kind; render(true); return; }
    const b = e.target.closest('[data-al]');
    if (!b) return;
    const act = b.dataset.al, lid = (b.closest('.al-card') || { dataset: {} }).dataset.id;
    const target = () => (lid === 'plain' ? plain(true) : find(lid));
    if (act === 'add') {
      const top = Math.max(0, ...looks().filter((l) => l.kind === kind && l.special).map((l) => l.min));
      change(() => { looks().push({ id: SC.rid(), kind, special: true, min: KINDS[kind].start ? (top ? top * 2 : KINDS[kind].start) : 0, reward: '', text: '', img: '', snd: '', vol: 1, secs: 0 }); });
      const last = [...back.querySelectorAll('.al-card')].pop();
      last.scrollIntoView({ block: 'nearest' });
      $('.al-when input', last).focus();
    } else if (act === 'rm') change(() => { item().looks = looks().filter((l) => l.id !== lid); });
    else if (act === 'no-img') change(() => { target().img = ''; });
    else if (act === 'no-snd') change(() => { target().snd = ''; });
    else if (act === 'img' || act === 'snd') {
      const src = await choose(act);
      if (!src || !item() || (lid !== 'plain' && !find(lid))) return;
      change(() => {
        // The first picture needs room above the text: the widget starts out as a low, wide box.
        const it = item();
        if (act === 'img' && it.picPos === 'above' && it.h < 420 && !looks().some((l) => l.img)) { it.y = Math.round(it.y - (420 - it.h) / 2); it.h = 420; }
        target()[act] = src;
      });
    } else if (act === 'play') play(find(lid));
    else if (act === 'test') {
      SC.flush();
      fetch(SC.apiBase() + '/widgets/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, ...sample(find(lid)) }) })
        .then((r) => r.json()).then((j) => SC.toast(j.error || (j.overlays ? 'Sent to your stream' : 'Shown on your canvas. No OBS overlay is open right now.'), j.error ? 'error' : 'info', 2500))
        .catch(() => SC.toast('Could not reach the server', 'error'));
    }
  }
  function onInput(e) {
    const f = e.target.closest('[data-f]');
    if (!f) return;
    const out = f.parentElement.querySelector('output');
    if (out) out.textContent = f.value + '%';
    if (e.type !== 'change') return; // one undo step per change, not per key
    const lid = (f.closest('.al-card') || { dataset: {} }).dataset.id, k = f.dataset.f, v = f.value;
    const n = (min, max, d) => (v === '' || !Number.isFinite(Number(v)) ? d : Math.min(max, Math.max(min, Number(v))));
    SC.mutate(() => {
      if (k === 'on') { item()[key('a', kind)] = f.checked; return; }
      if (k === 'text' && lid === 'plain' || k === 'text' && !find(lid).special) { item()[key('t', kind)] = v; return; }
      const l = lid === 'plain' ? plain(true) : find(lid);
      if (!l) return;
      if (k === 'vol') l.vol = n(0, 100, 100) / 100;
      else if (k === 'secs') l.secs = n(0, 120, 0);
      else if (k === 'min') l.min = Math.round(n(1, 1e7, l.min));
      else l[k] = v.trim();
    });
    render(k === 'on');
  }
  addEventListener('resize', () => { if (back && item()) fit(); });
  SC.openAlerts = open;

  const prevRender = SC.onRender;
  SC.onRender = () => { if (prevRender) prevRender(); if (SC.renderer) SC.renderer.master = SC.S.scene.soundMaster ?? 1; render(); };
})();
