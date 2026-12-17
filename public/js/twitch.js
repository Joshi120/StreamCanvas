/*
 * Twitch in the Studio:
 *  - Triggers tab: chat commands, keywords, channel points, cheers, subs, gift subs, raids and follows
 *    that play Studio sounds or show canvas items on stream for a while. The server runs them, so they
 *    work while the editor is closed (as long as the OBS overlay is open).
 *  - Emotes tab: emotes from chat fly across the stream.
 *  - Emote picker (toolbar): place Twitch, 7TV, BetterTTV and FrankerFaceZ emotes on the canvas.
 */
(() => {
  'use strict';
  const SC = window.SC;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = SC.esc;
  const I = (n, s = 16) => window.icon(n, s);
  const api = (p, opts = {}) => fetch(SC.apiBase() + p, {
    method: opts.method || 'GET',
    headers: opts.body ? { 'Content-Type': 'application/json' } : {},
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  }).then(async (r) => {
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
    return j;
  });

  let status = { channel: '', ownChannel: false, chat: 'unused', events: { possible: false, connected: false }, recent: [] };
  const scene = () => SC.S.scene;
  const triggers = () => (scene().triggers = scene().triggers || []);
  const fx = () => scene().emoteFx;

  // ------------------------------------------------------------ tabs
  const tabs = [...document.querySelectorAll('.studio-tabs .tab')];
  let current = localStorage.getItem('sc-studio-tab') || 'sounds';
  function showTab(name) {
    if (!['sounds', 'widgets', 'triggers', 'live', 'emotes'].includes(name)) name = 'sounds';
    current = name;
    localStorage.setItem('sc-studio-tab', name);
    for (const t of tabs) { t.classList.toggle('on', t.dataset.tab === name); t.setAttribute('aria-selected', String(t.dataset.tab === name)); }
    for (const p of ['sounds', 'widgets', 'triggers', 'live', 'emotes']) $('#panel-' + p).hidden = p !== name;
    renderPanels(true);
  }
  for (const t of tabs) t.addEventListener('click', () => showTab(t.dataset.tab));
  // Dropping sound files always lands in the Sounds tab.
  $('#studio').addEventListener('drop', () => { if (current !== 'sounds') showTab('sounds'); }, true);
  SC.showTab = showTab;
  SC.twitchStatus = () => status;

  // ------------------------------------------------------------ shared bits
  const KINDS = {
    command: { label: 'Chat command', icon: 'chat', match: 'Command', ph: '!airhorn', who: true, cool: true },
    keyword: { label: 'Word in chat', icon: 'chat', match: 'Word or phrase', ph: 'pog', who: true, cool: true },
    redeem: { label: 'Channel points', icon: 'star', match: 'Reward name', ph: 'Hydrate! (empty = any reward)', cool: true, events: true },
    cheer: { label: 'Cheer (bits)', icon: 'gem', min: 'At least … bits', cool: true },
    sub: { label: 'Sub or resub', icon: 'star' },
    gift: { label: 'Gift subs', icon: 'gift', min: 'At least … gifts' },
    raid: { label: 'Raid', icon: 'users', min: 'At least … viewers' },
    follow: { label: 'Follow', icon: 'heart', cool: true, events: true },
    corner: { label: 'DVD corner hit', icon: 'star', cool: true, target: true },
  };
  const WHO = { everyone: 'Everyone', subs: 'Subs, VIPs and mods', vips: 'VIPs and mods', mods: 'Mods only' };
  const opt = (v, label, sel) => `<option value="${esc(v)}" ${v === sel ? 'selected' : ''}>${esc(label)}</option>`;
  const fmtAgo = (t) => {
    const s = Math.round((Date.now() - t) / 1000);
    return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
  };

  function chatLine() {
    const ch = status.channel;
    const st = status.chat;
    const text = st === 'nochannel' ? 'No Twitch channel set: chat is not read'
      : st === 'unused' ? `Chat of #${ch} is read once a trigger or chat emotes are on`
      : st === 'live' ? `Reading chat of #${ch}${status.useSecond ? ' (your second channel)' : ''}`
      : `Connecting to chat of #${ch}… (only while this editor or the OBS overlay is open)`;
    const channelEdit = status.ownChannel ? '' : `
      <label class="row tw-channel" title="Local accounts pick which Twitch chat to read"><span>Channel</span>
        <input type="text" data-k="chat-channel" value="${esc(scene().chat ? scene().chat.channel : '')}" placeholder="${esc(scene().preview.channel || 'your_channel')}" spellcheck="false" maxlength="25"></label>`;
    return `<div class="tw-status ${st}"><span class="dot"></span><span>${esc(text)}</span></div>${channelEdit}`;
  }

  // ------------------------------------------------------------ triggers tab
  const open = new Set(); // expanded trigger ids
  const recent = () => status.recent || [];
  function targetOptions(sel) {
    const sc = scene();
    const groups = (sc.groups || []).map((g) => opt('group:' + g.id, `Group: ${g.name}`, sel));
    const items = sc.items.map((it) => opt('item:' + it.id, `${it.type === 'video' ? 'Video' : it.type === 'image' ? 'Image' : it.type[0].toUpperCase() + it.type.slice(1)}: ${it.name}`, sel));
    return `<option value="">Pick something on the canvas…</option>${groups.join('')}${items.join('')}`;
  }
  const pickBtn = (field) => `<button class="ibtn pick" data-act="pick" data-field="${field}" title="${field === 'zone' ? 'Pick a zone on the canvas' : 'Pick on the canvas: click an item (its group) or Alt+click for just the item'}">${I('target', 14)}</button>`;
  function zoneOptions(sel) {
    const zs = scene().zones || [];
    return `<option value="">${zs.length ? 'Pick a zone…' : 'No zones yet: add one with Zone'}</option>${zs.map((z) => opt(z.id, z.name + (z.inbox ? ' (new media)' : ''), sel)).join('')}`;
  }
  function soundOptions(sel) {
    return `<option value="">Pick a sound…</option>${(scene().sounds || []).map((so) => opt(so.id, so.name, sel)).join('')}`;
  }
  function targetName(target) {
    const [kind, id] = target.split(':');
    return (kind === 'group' ? ((scene().groups || []).find((g) => g.id === id) || {}).name : (scene().items.find((i) => i.id === id) || {}).name) || '(missing)';
  }
  function summary(t) {
    const k = KINDS[t.on];
    const what = t.on === 'command' ? (t.match ? (t.match.startsWith('!') ? t.match : '!' + t.match) : 'no command yet')
      : t.on === 'keyword' ? (t.match ? `“${t.match}”` : 'no word yet')
      : t.on === 'redeem' ? (t.match || 'any reward')
      : t.on === 'cheer' ? `${Math.max(1, t.min)}+ bits`
      : t.on === 'gift' ? `${Math.max(1, t.min)}+ gifts`
      : t.on === 'raid' ? (t.min ? `${t.min}+ viewers` : 'any raid')
      : t.on === 'corner' ? (t.match ? targetName(t.match) : 'anything bouncing')
      : k.label.toLowerCase();
    const acts = t.actions.map((a) => {
      if (a.type === 'sound') { const so = (scene().sounds || []).find((x) => x.id === a.id); return so ? '♪ ' + so.name : '♪ (missing sound)'; }
      if (a.type === 'scene') { const x = (scene().scenes || []).find((y) => y.id === a.scene); return '⇄ ' + (x ? x.name : '(no scene)'); }
      const [kind, id] = a.target.split(':');
      const name = kind === 'group' ? ((scene().groups || []).find((g) => g.id === id) || {}).name : (scene().items.find((i) => i.id === id) || {}).name;
      if (a.type === 'move') {
        const z = (scene().zones || []).find((x) => x.id === a.zone);
        return `↗ ${name || '(missing)'} → ${z ? z.name : '(no zone)'}${a.seconds ? ` ${a.seconds}s` : ''}${a.play !== false ? ' ▶' : ''}`;
      }
      return (name ? '👁 ' + name : '👁 (missing)') + (a.seconds ? ` ${a.seconds}s` : '');
    });
    return { what, acts: acts.join(' · ') || 'does nothing yet' };
  }
  function sceneOptions(id) {
    const all = scene().scenes || [];
    return `<option value="">${all.length ? 'Pick a scene…' : 'No scenes yet: add one above the canvas'}</option>` + all.map((x) => `<option value="${x.id}" ${x.id === id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  }
  function triggerCard(t) {
    const k = KINDS[t.on];
    const isOpen = open.has(t.id);
    const s = summary(t);
    const eventsNote = k.events && !status.events.connected
      ? `<p class="tw-note warn">${status.events.possible ? 'Needs <b>Connect channel points &amp; follows</b> above.' : 'Channel points and follows need the hosted version with Twitch login. Use <b>Simulate</b> below to try it.'}</p>` : '';
    return `<div class="trig ${t.enabled ? '' : 'off'} ${isOpen ? 'open' : ''}" data-id="${t.id}">
      <div class="trig-top">
        <label class="switch" title="${t.enabled ? 'On' : 'Off'}"><input type="checkbox" data-k="enabled" ${t.enabled ? 'checked' : ''}><span></span></label>
        <button class="trig-sum" data-act="expand" title="Edit">
          <span class="kind">${I(k.icon, 14)}</span>
          <span class="txt"><b>${esc(t.name)}</b><small>${esc(k.label)}: ${esc(s.what)} → ${esc(s.acts)}</small></span>
          <span class="chev">${I(isOpen ? 'chevronUp' : 'chevronDown', 14)}</span>
        </button>
        <button class="ibtn" data-act="test" title="Test: run its actions now">${I('play', 14)}</button>
      </div>
      ${isOpen ? `<div class="trig-body">
        <label class="row"><span>Name</span><input type="text" data-k="name" value="${esc(t.name)}" maxlength="80"></label>
        <label class="row"><span>When</span><select data-k="on">${Object.entries(KINDS).map(([v, x]) => opt(v, x.label, t.on)).join('')}</select></label>
        ${k.match ? `<label class="row"><span>${esc(k.match)}</span><input type="text" data-k="match" value="${esc(t.match)}" placeholder="${esc(k.ph)}" maxlength="100" ${t.on === 'redeem' ? 'list="tw-rewards"' : ''} spellcheck="false"></label>` : ''}
        ${k.target ? `<label class="row"><span>Which</span><select data-k="match">${targetOptions(t.match).replace('<option value="">Pick something on the canvas…</option>', `<option value="" ${t.match ? '' : 'selected'}>Anything with DVD bounce</option>`)}</select></label>
          <p class="tw-note">Runs when it bounces into a corner on stream, in the OBS overlay (one hit a second at most). The item has to allow it: Effect → Corner hit, “My triggers”.</p>` : ''}
        ${k.min ? `<label class="row"><span>${esc(k.min)}</span><input type="number" data-k="min" value="${t.min}" min="0" step="1"></label>` : ''}
        ${k.who ? `<label class="row"><span>Who</span><select data-k="who">${Object.entries(WHO).map(([v, l]) => opt(v, l, t.who)).join('')}</select></label>` : ''}
        ${k.cool ? `<div class="grid2">
          <label class="row" title="Seconds before it can fire again"><span>Cooldown</span><input type="number" data-k="cooldown" value="${t.cooldown}" min="0" step="1"><em>s</em></label>
          ${k.who || t.on === 'redeem' ? `<label class="row" title="Seconds before the same viewer can fire it again"><span>Per viewer</span><input type="number" data-k="userCooldown" value="${t.userCooldown}" min="0" step="1"><em>s</em></label>` : ''}
        </div>` : ''}
        ${eventsNote}
        <div class="trig-actions-head">Then</div>
        ${t.actions.map((a, n) => a.type === 'sound'
          ? `<div class="trig-action" data-n="${n}"><span class="lbl">${I('music', 14)}Play</span><select data-a="id">${soundOptions(a.id)}</select><button class="ibtn del" data-act="rm-action" title="Remove">${I('trash', 14)}</button></div>`
          : a.type === 'scene'
          ? `<div class="trig-action" data-n="${n}"><span class="lbl">${I('layers', 14)}Scene</span><select data-a="scene">${sceneOptions(a.scene)}</select><button class="ibtn del" data-act="rm-action" title="Remove">${I('trash', 14)}</button></div>`
          : a.type === 'move'
          ? `<div class="trig-action move" data-n="${n}"><span class="lbl">${I('expand', 14)}Move</span><select data-a="target">${targetOptions(a.target)}</select>${pickBtn('target')}
              <button class="ibtn del" data-act="rm-action" title="Remove">${I('trash', 14)}</button></div>
            <div class="trig-action sub" data-n="${n}"><span class="lbl">to</span><select data-a="zone">${zoneOptions(a.zone)}</select>${pickBtn('zone')}
              <input type="number" data-a="seconds" value="${a.seconds}" min="0" step="1" title="Seconds before it moves back (0 = stays there)"><em>s</em>
              <select data-a="slide" class="slide" title="How it gets there">${[[0, 'Jump'], [400, 'Slide fast'], [900, 'Slide'], [1800, 'Slide slowly']].map(([v, l]) => `<option value="${v}" ${Number(a.slide) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
            <div class="trig-action sub" data-n="${n}"><span class="lbl"></span><label class="chk" title="Videos and Twitch clips in it start from the beginning when it arrives, and stop when it moves back"><input type="checkbox" data-a="play" ${a.play !== false ? 'checked' : ''}>Play its videos</label></div>`
          : `<div class="trig-action" data-n="${n}"><span class="lbl">${I('eye', 14)}Show</span><select data-a="target">${targetOptions(a.target)}</select>${pickBtn('target')}
              <input type="number" data-a="seconds" value="${a.seconds}" min="0" step="1" title="Seconds on stream (0 = stays visible)"><em>s</em>
              <button class="ibtn del" data-act="rm-action" title="Remove">${I('trash', 14)}</button></div>`).join('')}
        <div class="trig-add">
          <button class="btn small" data-act="add-sound">${I('music', 14)}<span>Play a sound</span></button>
          <button class="btn small" data-act="add-show">${I('eye', 14)}<span>Show on stream</span></button>
          <button class="btn small" data-act="add-move" title="Move an item or group into a zone, and back afterwards">${I('expand', 14)}<span>Move to zone</span></button>
          <button class="btn small" data-act="add-scene" title="Switch the stream to one of your scenes">${I('layers', 14)}<span>Switch scene</span></button>
          <button class="btn small danger" data-act="delete" title="Delete this trigger">${I('trash', 14)}</button>
        </div>
        <details class="trig-help" ${localStorage.getItem('sc-trig-help-open') === '1' ? 'open' : ''}><summary>${I('help', 13)}How these steps work</summary><p class="tw-note">Show makes the item (or group) visible on stream, restarts videos, and hides it again after the seconds you set. Keep alert media hidden (eye button) until a trigger shows it. Move to zone puts it in the middle of a zone (draw one with Zone in the toolbar, for example on the stream) and moves it back to where it was after the seconds you set; with Play its videos, its videos and clips start from the beginning when it arrives and stop when it goes back. Switch scene always runs first, so the other steps add to the new scene.</p></details>
      </div>` : ''}
    </div>`;
  }
  function eventLine(e) {
    const k = KINDS[e.kind] || KINDS.command;
    const detail = e.kind === 'redeem' ? `redeemed <b>${esc(e.reward ? e.reward.title : '')}</b>`
      : e.kind === 'cheer' ? `cheered <b>${e.bits}</b> bits`
      : e.kind === 'sub' ? `subscribed${e.months > 1 ? ` (${e.months} months)` : ''}`
      : e.kind === 'gift' ? `gifted <b>${e.count}</b> sub${e.count === 1 ? '' : 's'}`
      : e.kind === 'raid' ? `raided with <b>${e.viewers}</b>`
      : e.kind === 'follow' ? 'followed'
      : e.kind === 'corner' ? 'hit a corner!'
      : esc(e.text);
    const make = e.kind === 'redeem' && e.reward && e.reward.title && !triggers().some((t) => t.on === 'redeem' && t.match.toLowerCase() === e.reward.title.toLowerCase())
      ? `<button class="btn small" data-act="from-reward" data-reward="${esc(e.reward.title)}">Make trigger</button>` : '';
    return `<li class="${e.fired.length ? 'fired' : ''}">
      <span class="kind">${I(e.kind === 'message' ? 'chat' : k.icon, 13)}</span>
      <span class="txt"><b>${esc(e.user)}</b> ${detail}${e.simulated ? ' <em>(test)</em>' : ''}
        ${e.fired.length ? `<small>→ ${esc(e.fired.join(', '))}</small>` : ''}</span>
      <span class="ago">${fmtAgo(e.at)}</span>${make}</li>`;
  }
  function renderTriggers() {
    const el = $('#panel-triggers');
    const ev = status.events;
    const eventsBox = ev.possible
      ? ev.connected && !ev.votes
        ? `<div class="tw-events">${I('list', 14)}<span>Connected. For polls and predictions on stream, Twitch needs your OK once more.</span>
            ${SC.isOwner() ? '<a class="btn small primary" href="' + SC_BASE + '/auth/twitch/events">Update</a><button class="btn small" data-act="events-off">Disconnect</button>' : '<small>(the streamer does this)</small>'}</div>`
        : ev.connected
        ? `<div class="tw-events ok">${I('check', 14)}<span>Channel points, follows and polls connected</span>${SC.isOwner() ? '<button class="btn small" data-act="events-off">Disconnect</button>' : ''}</div>`
        : `<div class="tw-events">${I('star', 14)}<span>${ev.revoked ? 'Twitch stopped sending channel points &amp; follows. Connect again.' : 'Channel points, follows, polls and predictions need a one-time OK on Twitch.'}</span>
            ${SC.isOwner() ? '<a class="btn small primary" href="' + SC_BASE + '/auth/twitch/events">Connect</a>' : '<small>(the streamer connects this)</small>'}</div>`
      : '';
    const list = triggers();
    const rewards = [...new Set(recent().filter((e) => e.reward && e.reward.title).map((e) => e.reward.title))];
    el.innerHTML = `
      <div class="studio-head">
        ${chatLine()}
        ${eventsBox}
        <div class="studio-actions"><button class="btn small primary" data-act="add">${I('plus', 14)}<span>Add trigger</span></button></div>
      </div>
      <div class="tw-scroll">
        <div class="trig-list">${list.length ? list.map(triggerCard).join('') : `<div class="empty">${I('zap', 28)}<br>No triggers yet.<br>A trigger reacts to your chat or Twitch events:
          <b>!commands</b>, channel points, cheers, subs, gift subs, raids and follows.<br>It can play a Studio sound and show things on stream for a few seconds.</div>`}</div>
        <details class="tw-sim" ${localStorage.getItem('sc-sim-open') === '1' ? 'open' : ''}>
          <summary>${I('play', 13)} Simulate an event</summary>
          <div class="tw-sim-body">
            <label class="row"><span>Event</span><select id="sim-kind">
              ${opt('message', 'Chat message')}${opt('redeem', 'Channel points')}${opt('cheer', 'Cheer')}${opt('sub', 'Sub')}${opt('gift', 'Gift subs')}${opt('raid', 'Raid')}${opt('follow', 'Follow')}
            </select></label>
            <label class="row sim-text"><span>Message</span><input type="text" id="sim-text" placeholder="!airhorn" spellcheck="false"></label>
            <label class="row sim-reward" hidden><span>Reward</span><input type="text" id="sim-reward" placeholder="Hydrate!" list="tw-rewards" spellcheck="false"></label>
            <label class="row sim-amount" hidden><span>Amount</span><input type="number" id="sim-amount" value="100" min="1"></label>
            <button class="btn small primary" data-act="simulate">Send test event</button>
            <p class="tw-note">Runs through your triggers (and chat emotes) exactly like a real event. Only you and the overlay notice.</p>
          </div>
        </details>
        <div class="tw-recent"><div class="trig-actions-head">Recent events</div>
          ${recent().length ? `<ul>${recent().map(eventLine).join('')}</ul>` : '<p class="tw-note">Channel point redemptions, cheers, subs, raids, follows and chat messages that fired a trigger show up here.</p>'}
        </div>
      </div>
      <datalist id="tw-rewards">${rewards.map((r) => `<option value="${esc(r)}">`).join('')}</datalist>`;
    syncSimFields();
  }
  const sim = { kind: 'message', text: '', reward: '', amount: 100 };
  function syncSimFields() {
    const k = $('#sim-kind');
    if (!k) return;
    if (!k.dataset.ready) {
      k.dataset.ready = '1';
      k.value = sim.kind;
      $('#sim-text').value = sim.text;
      $('#sim-reward').value = sim.reward;
      $('#sim-amount').value = sim.amount;
    }
    const v = k.value;
    $('.sim-text').hidden = !['message', 'cheer', 'redeem'].includes(v);
    $('.sim-text span').textContent = v === 'message' ? 'Message' : 'Text (optional)';
    $('.sim-reward').hidden = v !== 'redeem';
    $('.sim-amount').hidden = !['cheer', 'gift', 'raid'].includes(v);
    $('.sim-amount span').textContent = v === 'cheer' ? 'Bits' : v === 'gift' ? 'Gifts' : 'Viewers';
  }

  function addTrigger(fields = {}) {
    const t = { id: SC.rid(), name: 'New trigger', enabled: true, on: 'command', match: '', min: 0, who: 'everyone', cooldown: 5, userCooldown: 0, actions: [], ...fields };
    if (!t.actions.length && (scene().sounds || []).length) t.actions.push({ type: 'sound', id: '' });
    triggers().unshift(t);
    open.add(t.id);
    SC.save();
    renderPanels(true);
    const name = $(`#panel-triggers .trig[data-id="${t.id}"] [data-k=name]`);
    if (name && !fields.name) { name.focus(); name.select(); }
  }

  SC.addTrigger = addTrigger;
  const tPanel = $('#panel-triggers');
  tPanel.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const card = b.closest('.trig'), t = card && triggers().find((x) => x.id === card.dataset.id);
    switch (b.dataset.act) {
      case 'add': addTrigger(); break;
      case 'expand': if (open.has(t.id)) open.delete(t.id); else open.add(t.id); renderPanels(true); break;
      case 'test':
        api(`/triggers/${encodeURIComponent(t.id)}/test`, { method: 'POST' })
          .then(() => SC.toast(t.actions.length ? `Ran “${t.name}”` : `“${t.name}” has no actions yet`, 'info', 2000))
          .catch((err) => SC.toast(err.message, 'error'));
        break;
      case 'add-sound': t.actions.push({ type: 'sound', id: '' }); SC.save(); renderPanels(true); break;
      case 'add-show': t.actions.push({ type: 'show', target: '', seconds: 5 }); SC.save(); renderPanels(true); break;
      case 'pick': {
        const n = Number(b.closest('.trig-action').dataset.n), field = b.dataset.field;
        SC.pickFromCanvas({ kind: field === 'zone' ? 'zone' : 'target', onPick: (value) => {
          const tt = triggers().find((x) => x.id === t.id);
          if (!tt || !tt.actions[n]) return;
          tt.actions[n][field] = value;
          SC.save();
          renderPanels(true);
        } });
        break;
      }
      case 'add-move': t.actions.push({ type: 'move', target: '', zone: '', seconds: 10, slide: 900, play: true }); SC.save(); renderPanels(true); break;
      case 'add-scene':
        t.actions.push({ type: 'scene', scene: '' });
        // Switching the whole stream is not something every chatter should be able to do by accident.
        if (['command', 'keyword'].includes(t.on) && t.who === 'everyone') { t.who = 'mods'; SC.toast('Set to moderators only, so not everyone in chat can switch your scene. Change it under Who.', 'info', 6000); }
        SC.save(); renderPanels(true); break;
      case 'rm-action': t.actions.splice(Number(b.closest('.trig-action').dataset.n), 1); SC.save(); renderPanels(true); break;
      case 'delete': {
        const all = triggers(), idx = all.indexOf(t);
        all.splice(idx, 1);
        SC.save();
        renderPanels(true);
        const el = SC.toast(`Deleted “${t.name}”`, 'info', 7000);
        undoButton(el, () => { triggers().splice(Math.min(idx, triggers().length), 0, t); SC.save(); renderPanels(true); });
        break;
      }
      case 'from-reward': addTrigger({ name: b.dataset.reward, on: 'redeem', match: b.dataset.reward, cooldown: 0 }); break;
      case 'events-off':
        if (!confirm('Stop receiving channel point redemptions and follows?')) return;
        api('/eventsub', { method: 'DELETE' }).catch((err) => SC.toast(err.message, 'error'));
        break;
      case 'simulate': {
        const kind = $('#sim-kind').value;
        const body = { kind, text: $('#sim-text').value, reward: $('#sim-reward').value, amount: Number($('#sim-amount').value) };
        if (kind === 'message' && !body.text.trim()) { SC.toast('Type a chat message to simulate', 'warn'); return; }
        api('/twitch/simulate', { method: 'POST', body })
          .then((r) => SC.toast(r.fired.length ? `Fired: ${r.fired.join(', ')}` : 'No trigger matched that event', r.fired.length ? 'info' : 'warn', 2500))
          .catch((err) => SC.toast(err.message, 'error'));
        break;
      }
    }
  });
  function undoButton(toastEl, fn) {
    if (!toastEl || !toastEl.el) return;
    const btn = document.createElement('button');
    btn.className = 'btn small';
    btn.textContent = 'Undo';
    btn.style.marginLeft = '10px';
    btn.addEventListener('click', () => { fn(); toastEl.close(); });
    const msg = toastEl.el.querySelector('.msg');
    msg.style.display = 'flex';
    msg.style.alignItems = 'center';
    msg.appendChild(btn);
  }
  function onFieldChange(e) {
    const f = e.target;
    if (f.id && f.id.startsWith('sim-')) {
      sim[f.id.slice(4)] = f.id === 'sim-amount' ? Number(f.value) : f.value;
      if (f.id === 'sim-kind') syncSimFields();
      return;
    }
    if (f.dataset.k === 'chat-channel') {
      scene().chat = { ...scene().chat, channel: f.value.trim().toLowerCase().replace(/^.*twitch\.tv\//, '').replace(/[^a-z0-9_]/g, '').slice(0, 25) };
      if (e.type === 'change') { f.value = scene().chat.channel; SC.save(); }
      return;
    }
    const card = f.closest('.trig');
    if (!card) return;
    const t = triggers().find((x) => x.id === card.dataset.id);
    if (!t) return;
    if (f.dataset.k) {
      const k = f.dataset.k;
      if (k === 'enabled') t.enabled = f.checked;
      else if (['min', 'cooldown', 'userCooldown'].includes(k)) t[k] = Math.max(0, Math.round(Number(f.value) || 0));
      else t[k] = f.value;
      if (k === 'on' && !KINDS[t.on].match && !KINDS[t.on].target) t.match = '';
      if (k === 'on' && t.on === 'corner' && !/^(item|group):/.test(t.match)) t.match = '';
    } else if (f.dataset.a) {
      const a = t.actions[Number(f.closest('.trig-action').dataset.n)];
      if (!a) return;
      a[f.dataset.a] = f.type === 'checkbox' ? f.checked : f.dataset.a === 'seconds' || f.dataset.a === 'slide' ? Math.max(0, Number(f.value) || 0) : f.value;
    }
    SC.save();
    // Typing keeps focus; picking something re-draws the card (summary, fields for that kind).
    if (e.type === 'change' && (f.tagName === 'SELECT' || f.type === 'checkbox')) renderPanels(true);
    else if (e.type === 'change') updateSummary(card, t);
  }
  function updateSummary(card, t) {
    const s = summary(t), k = KINDS[t.on];
    const sum = card.querySelector('.trig-sum .txt');
    if (sum) sum.innerHTML = `<b>${esc(t.name)}</b><small>${esc(k.label)}: ${esc(s.what)} → ${esc(s.acts)}</small>`;
  }
  for (const ev of ['input', 'change']) tPanel.addEventListener(ev, onFieldChange);
  tPanel.addEventListener('toggle', (e) => {
    if (e.target.classList.contains('tw-sim')) localStorage.setItem('sc-sim-open', e.target.open ? '1' : '0');
    // The explanation under trigger steps: open or closed for every trigger at once, remembered.
    if (e.target.classList.contains('trig-help')) {
      localStorage.setItem('sc-trig-help-open', e.target.open ? '1' : '0');
      for (const d of tPanel.querySelectorAll('.trig-help')) if (d.open !== e.target.open) d.open = e.target.open;
    }
  }, true);
  // Typing in the Studio never triggers canvas shortcuts.
  for (const p of ['#panel-triggers', '#panel-emotes', '#panel-widgets', '#panel-live']) $(p).addEventListener('keydown', (e) => { if (e.target.matches('input, select, textarea')) e.stopPropagation(); });

  // ------------------------------------------------------------ emotes tab
  const STYLES = { rise: 'Float up', rain: 'Rain down', bounce: 'Bounce around', pop: 'Pop in place', slide: 'Slide along the bottom' };
  const SOURCES = { twitch: 'Twitch', '7tv': '7TV', bttv: 'BetterTTV', ffz: 'FrankerFaceZ' };
  function renderEmotes() {
    const f = fx();
    $('#panel-emotes').innerHTML = `
      <div class="studio-head">
        ${chatLine()}
        <label class="tw-big-switch"><span class="switch"><input type="checkbox" data-f="enabled" ${f.enabled ? 'checked' : ''}><span></span></span>
          <span><b>Chat emotes on stream</b><small>Emotes your viewers post fly across the stream</small></span></label>
      </div>
      <div class="tw-scroll fx-body">
        <label class="row"><span>Style</span><select data-f="style">${Object.entries(STYLES).map(([v, l]) => opt(v, l, f.style)).join('')}</select></label>
        <div class="fx-slide" ${f.style === 'slide' ? '' : 'hidden'}>
          <label class="row"><span>Direction</span><select data-f="slideDir">${opt('rtl', 'Right to left', f.slideDir)}${opt('ltr', 'Left to right', f.slideDir)}</select></label>
          <label class="row" title="How far above the bottom edge the line runs"><span>Height</span><input type="range" data-f="slideBottom" min="0" max="60" step="1" value="${f.slideBottom || 0}"><output>${f.slideBottom || 0}%</output></label>
        </div>
        <label class="row"><span>Size</span><input type="range" data-f="size" min="24" max="320" step="4" value="${f.size}"><output>${f.size}px</output></label>
        <label class="row" title="${f.style === 'slide' ? 'How long one emote takes to cross the stream' : 'How long each emote stays'}"><span>Duration</span><input type="range" data-f="duration" min="1" max="20" step="0.5" value="${f.duration}"><output>${f.duration}s</output></label>
        <label class="row" title="Most emotes shown from one chat message"><span>Per message</span><input type="range" data-f="perMessage" min="1" max="15" step="1" value="${f.perMessage}"><output>${f.perMessage}</output></label>
        <label class="row" title="Never more than this many on screen at once"><span>On screen</span><input type="range" data-f="maxOnScreen" min="5" max="200" step="5" value="${f.maxOnScreen}"><output>${f.maxOnScreen}</output></label>
        <div class="trig-actions-head">Emotes from</div>
        <div class="fx-sources">${Object.entries(SOURCES).map(([v, l]) => `<label class="chk"><input type="checkbox" data-src="${v}" ${f.sources[v] ? 'checked' : ''}>${l}</label>`).join('')}</div>
        <div class="studio-actions"><button class="btn small primary" data-act="fx-test">${I('play', 14)}<span>Test on stream</span></button>
          <button class="btn small" data-act="picker">${I('smile', 14)}<span>Browse emotes</span></button></div>
        <p class="tw-note">Test sends a few of your channel's emotes to the OBS overlay with these settings, even while chat emotes are off.</p>
      </div>`;
  }
  const ePanel = $('#panel-emotes');
  function onFx(e) {
    const el = e.target, f = fx();
    if (el.dataset.k === 'chat-channel') { onFieldChange(e); return; }
    if (el.dataset.f) {
      const k = el.dataset.f;
      if (k === 'enabled') f.enabled = el.checked;
      else if (k === 'style' || k === 'slideDir') { f[k] = el.value; if (k === 'style') ePanel.querySelector('.fx-slide').hidden = el.value !== 'slide'; }
      else f[k] = Number(el.value);
      const out = el.parentElement.querySelector('output');
      if (out) out.textContent = f[k] + (k === 'size' ? 'px' : k === 'duration' ? 's' : k === 'slideBottom' ? '%' : '');
    } else if (el.dataset.src) f.sources[el.dataset.src] = el.checked;
    else return;
    SC.save();
  }
  for (const ev of ['input', 'change']) ePanel.addEventListener(ev, onFx);
  ePanel.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-act]');
    if (!b) return;
    if (b.dataset.act === 'picker') openPicker();
    if (b.dataset.act === 'fx-test') {
      try {
        const list = await loadEmotes();
        const f = fx();
        const pool = list.emotes.filter((x) => f.sources[x.provider]);
        const src = pool.length ? pool : list.emotes;
        if (!src.length) { SC.toast('No emotes found for this channel', 'warn'); return; }
        // Prefer the channel's own emotes.
        const own = src.filter((x) => x.scope === 'channel');
        const from = own.length >= 3 ? own : src;
        const solid = from.filter((x) => !x.zw), zw = src.filter((x) => x.zw);
        const pool2 = solid.length ? solid : from;
        const pick = Array.from({ length: Math.min(8, f.maxOnScreen) }, () => pool2[Math.floor(Math.random() * pool2.length)].url);
        // Show a combined emote too, if the channel has a zero-width one.
        if (zw.length) pick[1] = [pick[1] || pick[0], zw[Math.floor(Math.random() * zw.length)].url];
        const r = await api('/emotes/test', { method: 'POST', body: { list: pick } });
        if (!r.overlays) SC.toast('No OBS overlay is open, so nothing shows right now', 'warn', 3000);
      } catch (err) { SC.toast(err.message, 'error'); }
    }
  });

  // ------------------------------------------------------------ emote picker (toolbar)
  let emoteCache = null, emoteCanvas = null, emotePromise = null;
  function loadEmotes(force) {
    if (!force && emoteCache && emoteCanvas === SC.S.canvas.id) return Promise.resolve(emoteCache);
    if (!force && emotePromise) return emotePromise;
    emotePromise = api('/emotes').then(async (j) => {
      if ((j.failed || []).includes('7tv')) await browser7tv(j);
      emoteCache = j; emoteCanvas = SC.S.canvas.id; return j;
    }).finally(() => { emotePromise = null; });
    return emotePromise;
  }
  // The server couldn't reach 7TV (it sometimes turns away hosting servers): get 7TV's lists from this browser instead.
  async function browser7tv(j) {
    const conv = (set, scope) => ((set && set.emotes) || []).map((e) => {
      const d = e.data || {};
      const host = d.host && d.host.url ? 'https:' + d.host.url : `https://cdn.7tv.app/emote/${e.id}`;
      return { provider: '7tv', scope, code: e.name, url: host + '/4x.webp', thumb: host + '/1x.webp', animated: !!d.animated, ...(((e.flags || 0) & 1) || ((d.flags || 0) & 256) ? { zw: true } : {}) };
    });
    const get = (u) => fetch(u).then((r) => (r.ok ? r.json() : null)).catch(() => null);
    const [ch, gl] = await Promise.all([j.twitchId ? get('https://7tv.io/v3/users/twitch/' + j.twitchId) : null, get('https://7tv.io/v3/emote-sets/global')]);
    const add = [...conv(ch && ch.emote_set, 'channel'), ...conv(gl, 'global')];
    if (!add.length) return;
    const have = new Set(j.emotes.map((e) => e.provider + ':' + e.code));
    const fresh = add.filter((e) => !have.has('7tv:' + e.code));
    // Channel emotes first, like the server's list.
    j.emotes = [...fresh.filter((e) => e.scope === 'channel'), ...j.emotes.filter((e) => e.scope === 'channel'), ...fresh.filter((e) => e.scope !== 'channel'), ...j.emotes.filter((e) => e.scope !== 'channel')];
    j.errors = (j.errors || []).filter((x) => !x.startsWith('7tv'));
    j.failed = j.failed.filter((x) => x !== '7tv');
  }
  const picker = document.createElement('div');
  picker.id = 'emote-picker';
  picker.hidden = true;
  document.body.appendChild(picker);
  let pickFilter = 'all', pickQuery = '';
  function openPicker() {
    picker.hidden = false;
    const b = $('#btn-emotes').getBoundingClientRect();
    picker.style.left = Math.max(8, Math.min(b.left, innerWidth - 430)) + 'px';
    picker.style.top = b.bottom + 6 + 'px';
    $('#btn-emotes').classList.add('on');
    picker.innerHTML = `<div class="ep-head"><b>Emotes</b><span class="ep-ch"></span><button class="ibtn" data-act="reload" title="Reload the emote lists">${I('reload', 14)}</button><button class="ibtn" data-act="close" title="Close (Esc)">✕</button></div>
      <label class="sound-search"><i data-icon="search"></i><input type="search" id="ep-search" placeholder="Search emotes…" autocomplete="off" spellcheck="false"></label>
      <div class="ep-filters">${[['all', 'All'], ['twitch', 'Twitch'], ['7tv', '7TV'], ['bttv', 'BTTV'], ['ffz', 'FFZ']].map(([v, l]) => `<button class="chip ${pickFilter === v ? 'on' : ''}" data-f="${v}">${l}</button>`).join('')}</div>
      <div class="ep-grid"><div class="tw-note">Loading emotes…</div></div>
      <div class="ep-foot">Click an emote to put it in your <b>New media</b> zone. Shift-click to add several.</div>`;
    window.hydrateIcons(picker);
    const s = $('#ep-search', picker);
    s.value = pickQuery;
    s.focus();
    fillPicker(false);
  }
  // Smaller sizes and other formats of the same emote, in case the biggest file won't load in this browser.
  function emoteAlternatives(url, thumb) {
    const out = [];
    let m;
    if ((m = /^(https:\/\/cdn\.7tv\.app\/emote\/[^/]+)\/\dx\.webp$/i.exec(url))) {
      for (const f of ['3x.webp', '2x.webp', '4x.avif', '4x.gif', '4x.png', '2x.gif', '2x.png', '1x.webp']) out.push(`${m[1]}/${f}`);
    } else if ((m = /^(https:\/\/cdn\.betterttv\.net\/emote\/[^/]+)\/\dx/i.exec(url))) {
      out.push(m[1] + '/2x', m[1] + '/1x');
    } else if ((m = /^(https:\/\/static-cdn\.jtvnw\.net\/emoticons\/v2\/[^/]+)\/default\/dark\/[\d.]+$/i.exec(url))) {
      out.push(m[1] + '/default/dark/2.0', m[1] + '/static/dark/3.0', m[1] + '/default/dark/1.0');
    } else if ((m = /^(https:\/\/cdn\.frankerfacez\.com\/.*\/)\d$/i.exec(url))) {
      out.push(m[1] + '2', m[1] + '1');
    }
    if (thumb && !out.includes(thumb) && thumb !== url) out.push(thumb);
    return out;
  }
  function closePicker() { picker.hidden = true; $('#btn-emotes').classList.remove('on'); }
  async function fillPicker(force) {
    const grid = $('.ep-grid', picker);
    try {
      const j = await loadEmotes(force);
      if (picker.hidden) return;
      $('.ep-ch', picker).textContent = j.channel ? '#' + j.channel : 'global emotes only';
      $('.ep-ch', picker).title = j.channel ? '' : 'Set a Twitch channel in Studio → Emotes to see its emotes';
      const q = pickQuery.toLowerCase();
      const list = j.emotes.filter((e) => (pickFilter === 'all' || e.provider === pickFilter) && (!q || e.code.toLowerCase().includes(q)));
      const section = (title, arr) => arr.length ? `<div class="ep-sec">${esc(title)} <small>${arr.length}</small></div><div class="ep-cells">${arr.slice(0, 1500).map((e) =>
        `<button class="ep-cell" title="${esc(e.code)} (${esc(SOURCES[e.provider] || e.provider)})" data-url="${esc(e.url)}" data-thumb="${esc(e.thumb)}" data-code="${esc(e.code)}"><img loading="lazy" src="${esc(e.thumb)}" alt="${esc(e.code)}"></button>`).join('')}</div>` : '';
      const ch = list.filter((e) => e.scope === 'channel'), gl = list.filter((e) => e.scope !== 'channel');
      const warn = j.errors && j.errors.length ? `<div class="tw-note warn">Some emotes could not be loaded: ${esc(j.errors.join(' · '))}</div>` : '';
      grid.innerHTML = warn + ((section('Channel', ch) + section('Global', gl)) || `<div class="tw-note">${j.emotes.length ? 'No emote matches.' : 'No emotes found.'}</div>`);
    } catch (err) {
      grid.innerHTML = `<div class="tw-note warn">Could not load emotes: ${esc(err.message)}</div>`;
    }
  }
  picker.addEventListener('input', (e) => { if (e.target.id === 'ep-search') { pickQuery = e.target.value.trim(); fillPicker(false); } });
  picker.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Escape') closePicker(); });
  picker.addEventListener('click', (e) => {
    const f = e.target.closest('[data-f]');
    if (f) { pickFilter = f.dataset.f; for (const c of picker.querySelectorAll('.chip')) c.classList.toggle('on', c === f); fillPicker(false); return; }
    const b = e.target.closest('[data-act]');
    if (b && b.dataset.act === 'close') { closePicker(); return; }
    if (b && b.dataset.act === 'reload') { $('.ep-grid', picker).innerHTML = '<div class="tw-note">Loading emotes…</div>'; fillPicker(true); return; }
    const cell = e.target.closest('.ep-cell');
    if (cell) {
      SC.addFromUrl(cell.dataset.url, null, cell.dataset.code, emoteAlternatives(cell.dataset.url, cell.dataset.thumb));
      if (!e.shiftKey) closePicker();
    }
  });
  document.addEventListener('pointerdown', (e) => {
    if (!picker.hidden && !e.target.closest('#emote-picker') && !e.target.closest('#btn-emotes') && !e.target.closest('[data-act=picker]')) closePicker();
  });
  $('#btn-emotes').addEventListener('click', () => (picker.hidden ? openPicker() : closePicker()));

  // ------------------------------------------------------------ rendering + live updates
  let lastSig = '';
  function renderPanels(force) {
    if (current === 'sounds' || !scene()) return; // the canvas is still loading
    const panel = $('#panel-' + current);
    // Don't redraw under someone typing; and only when something this tab shows changed.
    const typing = document.activeElement && panel.contains(document.activeElement) && document.activeElement.matches('input[type=text], input[type=number], input[type=search], input[type=range]');
    const sc = scene();
    const sig = current + JSON.stringify(current === 'widgets' ? [sc.items.filter((i) => i.type === 'widget').map((i) => [i.id, i.name, i.widget, i.visible, i.current, i.target, i.running, i.timerMode, i.durationSec, i.remainingSec, i.endsAt, i.startedAt, i.elapsedSec]), SC.S.sel, status.channel, status.chat]
      : current === 'live' ? [status.channel, status.chat, live.overlays]
      : [sc.triggers, sc.emoteFx, sc.chat, status, (sc.sounds || []).map((s) => s.id + s.name),
        current === 'triggers' ? [sc.items.map((i) => i.id + i.name), (sc.groups || []).map((g) => g.id + g.name), (sc.zones || []).map((z) => z.id + z.name), sc.scenes] : 0]);
    if ((!force && sig === lastSig) || (typing && !force)) return;
    if (typing && force && current === 'emotes') return;
    lastSig = sig;
    const scroll = panel.querySelector('.tw-scroll')?.scrollTop || 0;
    if (current === 'triggers') renderTriggers();
    else if (current === 'widgets') renderWidgets();
    else if (current === 'live') { renderLive(); return; }
    else renderEmotes();
    const sc2 = panel.querySelector('.tw-scroll');
    if (sc2) sc2.scrollTop = scroll;
  }
  // ------------------------------------------------------------ widgets tab
  const WIDGETS = {
    chat: { icon: 'chat', title: 'Chat box', text: 'Your Twitch chat on stream, with emotes. Bots and !commands can be hidden.' },
    alerts: { icon: 'star', title: 'Alerts', text: 'Follows, subs, gift subs, raids, cheers and channel points pop up on stream.' },
    shoutout: { icon: 'users', title: 'Shoutouts', text: 'A mod types “!so name”: their avatar, name and last game appear.' },
    goal: { icon: 'flag', title: 'Goal bar', text: 'Follower, sub or bits goal that fills up by itself, or count by hand.' },
    timer: { icon: 'clock', title: 'Timer', text: 'Countdown (“Starting in 5:00” or until a time), stopwatch, stream uptime or a subathon timer.' },
    music: { icon: 'music', title: 'Now playing', text: 'The song you are listening to, with its cover. Needs the Stream Deck plugin, Windows only.' },
    poll: { icon: 'list', title: 'Polls and predictions', text: 'Shows your Twitch polls and predictions live, then the result.' },
    tree: { icon: 'gift', title: 'Bauble tree', text: 'Viewers cheer bits for tokens, then hang a bauble on your tree from a link.' },
  };
  // A timer runs from here like a sound: see it count, set a new time, start, pause, reset.
  const fmt = (s) => SceneRendererTimer.fmtTime(s);
  function timerNow(it) { const s = SceneRendererTimer.timerState(it, Date.now()); return s.offline ? 'Offline' : s.done ? 'Done' : fmt(s.sec); }
  function timerControls(it) {
    const m = it.timerMode, runs = m === 'countdown' || m === 'subathon' || m === 'countup';
    const b = (act, ic, title) => `<button class="ibtn" data-act="${act}" title="${title}">${I(ic, 14)}</button>`;
    return `<div class="wg-timer"><b class="wg-time" data-tid="${it.id}">${timerNow(it)}</b>${runs ? `
      ${m === 'countup' ? '<span class="spacer"></span>' : `<input class="wg-len" type="text" value="${fmt(it.durationSec)}" title="New length, then Enter. For example 5:00, 1:30:00, 90s or 10m" aria-label="Length" spellcheck="false">`}
      ${b('tminus', 'minus', 'One minute less')}${b('tplus', 'plus', 'One minute more')}${b('treset', 'reload', 'Back to the start')}
      <button class="ibtn go${it.running ? ' on' : ''}" data-act="${it.running ? 'tpause' : 'tstart'}" title="${it.running ? 'Pause' : 'Start (also on stream)'}">${I(it.running ? 'pause' : 'play', 15)}</button>`
      : `<small>${m === 'uptime' ? 'Runs by itself while you are live' : 'Counts down to ' + esc(it.untilTime)}</small>`}</div>`;
  }
  setInterval(() => {
    if (current !== 'widgets') return;
    for (const el of document.querySelectorAll('.wg-time[data-tid]')) { const it = scene().items.find((i) => i.id === el.dataset.tid); if (it) { const t = timerNow(it); if (el.textContent !== t) el.textContent = t; } }
  }, 250);
  function setLength(inp) {
    const id = inp.closest('li').dataset.id, it = scene().items.find((i) => i.id === id), sec = SC.parseDuration(inp.value);
    if (!it) return;
    if (!Number.isFinite(sec) || sec < 1) { SC.toast('Write a time like 5:00, 1:30:00, 90s or 10m', 'warn'); inp.value = fmt(it.durationSec); return; }
    if (sec !== it.durationSec || it.remainingSec !== sec) SC.timerCmd('set', sec, id);
    inp.blur();
  }
  $('#panel-widgets').addEventListener('keydown', (e) => {
    if (!e.target.matches('.wg-len')) return;
    if (e.key === 'Enter') { e.preventDefault(); setLength(e.target); }
    if (e.key === 'Escape') { e.target.blur(); renderPanels(true); }
  });
  $('#panel-widgets').addEventListener('change', (e) => { if (e.target.matches('.wg-len')) setLength(e.target); });
  // The list of widgets to add folds away. Open until you have one, then the way you last left it.
  const addOpen = (list) => { const v = localStorage.getItem('sc-widgets-add-open'); return v === null ? !list.length : v === '1'; };
  $('#panel-widgets').addEventListener('toggle', (e) => { if (e.target.matches('.wg-fold')) localStorage.setItem('sc-widgets-add-open', e.target.open ? '1' : '0'); }, true);
  function renderWidgets() {
    const list = scene().items.filter((i) => i.type === 'widget');
    const sel = new Set(SC.S.sel || []);
    $('#panel-widgets').innerHTML = `
      <div class="studio-head">${chatLine()}<p class="tw-note" style="margin:0">Widgets are fed live from your chat and Twitch events. Like everything else they land in New media: drag them into the stream frame.</p></div>
      <div class="tw-scroll">
        <details class="wg-fold" ${addOpen(list) ? 'open' : ''}><summary>${I('chevronDown', 14)}<span>Add a widget</span><small>${Object.keys(WIDGETS).length}</small></summary>
        <div class="wg-add">${Object.entries(WIDGETS).map(([k, w]) => `<button class="wg-card" data-add="${k}">
          <span class="wg-ic">${I(w.icon, 18)}</span><span class="wg-tx"><b>${w.title}</b><small>${w.text}</small></span><span class="wg-plus">${I('plus', 16)}</span></button>`).join('')}</div></details>
        <div class="trig-actions-head">On your canvas</div>
        ${list.length ? `<ul class="wg-list">${list.map((it) => `<li class="${sel.has(it.id) ? 'sel' : ''}" data-id="${it.id}">
          <span class="kind">${I(WIDGETS[it.widget].icon, 14)}</span>
          <button class="wg-name" data-act="show" title="Select and show on the canvas"><b>${esc(it.name)}</b><small>${WIDGETS[it.widget].title}${it.widget === 'goal' ? ` · ${it.current} / ${it.target}` : ''}${it.widget === 'timer' && it.running ? ' · running' : ''}${it.visible ? '' : ' · hidden'}</small></button>
          ${it.widget !== 'goal' && it.widget !== 'timer' ? `<button class="ibtn" data-act="wtest" title="Show sample content">${I('play', 14)}</button>` : ''}
          ${it.widget === 'timer' ? timerControls(it) : ''}
        </li>`).join('')}</ul>` : '<p class="tw-note">No widgets yet. Add one above.</p>'}
      </div>`;
  }
  $('#panel-widgets').addEventListener('click', (e) => {
    const add = e.target.closest('[data-add]');
    if (add) { SC.addWidget(add.dataset.add); return; }
    const b = e.target.closest('[data-act]');
    if (!b) return;
    const id = b.closest('li').dataset.id;
    if (b.dataset.act === 'show') SC.showItem(id);
    const T = { tstart: ['start'], tpause: ['pause'], treset: ['reset'], tplus: ['add', 60], tminus: ['add', -60] }[b.dataset.act];
    if (T) SC.timerCmd(T[0], T[1], id);
    if (b.dataset.act === 'wtest') api('/widgets/test', { method: 'POST', body: { id } }).catch((err) => SC.toast(err.message, 'error'));
  });

  // ------------------------------------------------------------ live tab
  let statusSeen = false;
  const live = { enabled: false, info: null, stats: null, chat: [], overlays: 0, loaded: false };
  function loadLive() {
    return api('/live').then((j) => {
      Object.assign(live, j, { loaded: true });
      SC.renderer.feed({ widget: 'chat-history', lines: j.chat || [] });
      if (current === 'live') renderLive();
    }).catch(() => {});
  }
  const fmtDur = (ms) => {
    const s = Math.max(0, Math.floor(ms / 1000));
    return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
  };
  function lineHtml(l) {
    const body = l.parts.map((p) => (p.e ? (p.o && p.o.length ? `<span class="sc-stack" title="${esc(p.c)}"><img class="lc-emote" src="${esc(p.e)}" alt="${esc(p.c)}">${p.o.map((u) => `<img class="lc-emote" src="${esc(u)}" alt="">`).join('')}</span>` : `<img class="lc-emote" src="${esc(p.e)}" alt="${esc(p.c)}" title="${esc(p.c)}">`) : esc(p.t))).join('');
    const badge = l.badges && l.badges.includes('broadcaster') ? '<span class="lc-b bc" title="Streamer">●</span>' : l.badges && l.badges.includes('moderator') ? '<span class="lc-b md" title="Moderator">●</span>' : l.badges && l.badges.includes('vip') ? '<span class="lc-b vp" title="VIP">●</span>' : '';
    return `<div class="lc-line" data-id="${esc(l.id)}">${badge}<b style="color:${esc(l.color || '#a970ff')}">${esc(l.name)}</b>${l.action ? ' ' : ': '}<span${l.action ? ' class="lc-act"' : ''}>${body}</span></div>`;
  }
  function renderStats() {
    const el = $('#live-stats');
    if (!el) return;
    const st = live.stats || {};
    const cell = (n, l) => `<div class="ls-cell"><b>${Number(n || 0).toLocaleString()}</b><small>${l}</small></div>`;
    el.innerHTML = cell(st.follows, 'Follows') + cell(st.subs, 'Subs') + cell(st.gifts, 'Gift subs') + cell(st.bits, 'Bits')
      + cell(st.raids, 'Raids') + cell(st.redeems, 'Redeems') + cell(st.messages, 'Messages') + cell(st.chatters, 'Chatters');
    const since = $('#live-since');
    if (since) since.textContent = st.since ? 'since ' + new Date(st.since).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
  }
  function renderLive() {
    const el = $('#panel-live');
    const i = live.info;
    let head;
    if (!status.channel) head = `<p class="tw-note">Set a Twitch channel (Studio → Triggers or Emotes) to see your stream here.</p>`;
    else if (!live.enabled) head = `<div class="lv-card"><div class="lv-state"><span class="dot"></span><b>#${esc(status.channel)}</b></div><p class="tw-note">Live status, viewers and title need the Twitch app keys (set on Render). Chat and the counters below work without them.</p></div>`;
    else if (!i) head = `<div class="lv-card"><div class="lv-state"><span class="dot"></span><b>#${esc(status.channel)}</b><span class="muted">checking…</span></div></div>`;
    else head = `<div class="lv-card ${i.live ? 'on' : ''}">
        <div class="lv-state"><span class="dot"></span><b>${i.live ? 'LIVE' : 'Offline'}</b><span class="muted">#${esc(i.channel || status.channel)}</span>
          ${i.live ? `<span class="lv-num" title="Viewers">${I('users', 13)}${Number(i.viewers).toLocaleString()}</span><span class="lv-num" title="Uptime" id="lv-uptime">${fmtDur(Date.now() - Date.parse(i.startedAt))}</span>` : ''}</div>
        ${i.live && i.thumbnail ? `<img class="lv-thumb" src="${esc(i.thumbnail)}" alt="">` : ''}
        <div class="lv-title">${esc(i.title || '(no title)')}</div>${i.game ? `<div class="lv-game">${esc(i.game)}</div>` : ''}
      </div>`;
    el.innerHTML = `
      <div class="studio-head">${chatLine()}${head}
        <div class="lv-overlay ${live.overlays ? 'ok' : ''}">${I('obs', 13)}<span>${live.overlays ? `OBS overlay connected${live.overlays > 1 ? ` (${live.overlays})` : ''}` : 'OBS overlay not open'}</span></div>
      </div>
      <div class="tw-scroll lv-body">
        <div class="trig-actions-head">This stream <span id="live-since" class="muted"></span><button class="btn small lv-reset" data-act="reset" title="Start counting from zero">Reset</button></div>
        <div id="live-stats" class="ls-grid"></div>
        <div class="trig-actions-head">Chat</div>
        <div id="live-chat" class="lv-chat">${live.chat.length ? live.chat.map(lineHtml).join('') : '<p class="tw-note">Chat messages show up here while chat is read.</p>'}</div>
      </div>`;
    renderStats();
    const c = $('#live-chat');
    c.scrollTop = c.scrollHeight;
  }
  function appendChatLine(l) {
    const c = current === 'live' && $('#live-chat');
    if (!c) return;
    const atBottom = c.scrollHeight - c.scrollTop - c.clientHeight < 40;
    const note = c.querySelector('.tw-note');
    if (note) note.remove();
    c.insertAdjacentHTML('beforeend', lineHtml(l));
    while (c.children.length > 150) c.firstElementChild.remove();
    if (atBottom) c.scrollTop = c.scrollHeight;
  }
  $('#panel-live').addEventListener('click', (e) => {
    const b = e.target.closest('[data-act=reset]');
    if (b) api('/live/reset', { method: 'POST' }).catch((err) => SC.toast(err.message, 'error'));
  });
  setInterval(() => {
    const u = current === 'live' && live.info && live.info.live && $('#lv-uptime');
    if (u) u.lastChild.textContent = fmtDur(Date.now() - Date.parse(live.info.startedAt));
  }, 1000);

  const prevRender = SC.onRender;
  SC.onRender = () => { if (prevRender) prevRender(); renderPanels(false); };
  const prevEvent = SC.onEvent;
  SC.onEvent = (msg) => {
    if (msg.type === 'twitch-status') {
      const { type, ...rest } = msg;
      const first = !statusSeen;
      statusSeen = true;
      if (rest.second !== status.second || rest.home !== status.home) emoteCache = null; // the emote list covers both channels
      status = rest;
      SC.S.twitchHome = rest.home || '';
      SC.updatePreviewPanel();
      renderPanels(false);
      if (first) loadLive();
      return;
    }
    if (msg.type === 'widget') {
      if (msg.widget === 'music' && SC.songSource !== msg.source) { SC.songSource = msg.source; const el = document.activeElement; if (!el || !el.closest('#inspector')) SC.refreshProps(); }
      SC.renderer.feed(msg); // chat box / alerts / shoutouts preview on the canvas
      if (msg.widget === 'chat' && !msg.line.test) { live.chat.push(msg.line); if (live.chat.length > 150) live.chat.shift(); appendChatLine(msg.line); }
      if (msg.widget === 'clear') { live.chat = live.chat.filter((l) => !(msg.all || (msg.msgId && l.id === msg.msgId) || (msg.login && l.login === msg.login))); if (current === 'live') renderLive(); }
      return;
    }
    if (msg.type === 'live') { live.info = msg.info; if (msg.stats) live.stats = msg.stats; if (current === 'live') renderLive(); return; }
    if (msg.type === 'live-stats') { live.stats = msg.stats; if (current === 'live') renderStats(); return; }
    if (msg.type === 'overlays') { live.overlays = msg.count; renderPanels(false); }
    if (msg.type === 'twitch-event') {
      status.recent = [msg.event, ...(status.recent || [])].slice(0, 30);
      renderPanels(false);
      return;
    }
    if (prevEvent) prevEvent(msg);
  };

  // Back from Twitch after connecting channel points & follows.
  const q = new URLSearchParams(location.search).get('twitch');
  if (q) {
    const msgs = {
      connected: ['Channel points, follows, polls and predictions are connected', 'info'],
      partial: ['Connected, but Twitch refused part of it. Try again later.', 'warn'],
      chat: ['Horizyx may post in your chat now (bauble tree messages)', 'info'],
      wrongaccount: ['That was a different Twitch account than the one you are logged in with', 'error'],
      unavailable: ['Channel points & follows only work on the hosted version with Twitch login', 'warn'],
    };
    const [text, kind] = msgs[q] || ['', ''];
    if (text) setTimeout(() => SC.toast(text, kind, 6000), 800);
    history.replaceState(null, '', location.pathname + location.search.replace(/[?&]twitch=[^&]*/, '').replace(/^&/, '?'));
    if (q !== 'chat') current = 'triggers';
  }
  showTab(current);
})();
