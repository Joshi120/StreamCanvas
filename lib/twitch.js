'use strict';
/*
 * Twitch helpers, no dependencies:
 *  - Chat: one anonymous, read-only connection to Twitch chat (IRC over TLS) for every channel we watch.
 *    Read-only chat gives messages, emotes, cheers, subs, gift subs and raids without anybody's token.
 *  - Emotes: Twitch, 7TV, BetterTTV and FrankerFaceZ emote lists for a channel (cached).
 *  - EventSub (webhooks): channel point redemptions and follows. Needs the app's client id/secret and a public
 *    https address (Render), plus the streamer's one-time consent.
 */
const tls = require('tls');
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// ---------------------------------------------------------------- IRC parsing
function unescapeTag(v) {
  return v.replace(/\\(.)/g, (_, c) => ({ s: ' ', ':': ';', '\\': '\\', r: '\r', n: '\n' }[c] ?? c));
}
function parseLine(line) {
  const out = { tags: {}, prefix: '', command: '', params: [] };
  let i = 0;
  if (line[0] === '@') {
    const sp = line.indexOf(' ');
    for (const part of line.slice(1, sp).split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) out.tags[part] = '';
      else out.tags[part.slice(0, eq)] = unescapeTag(part.slice(eq + 1));
    }
    i = sp + 1;
  }
  if (line[i] === ':') {
    const sp = line.indexOf(' ', i);
    out.prefix = line.slice(i + 1, sp);
    i = sp + 1;
  }
  const rest = line.slice(i);
  const t = rest.indexOf(' :');
  const head = t >= 0 ? rest.slice(0, t) : rest;
  const words = head.split(' ').filter(Boolean);
  out.command = words.shift() || '';
  out.params = words;
  if (t >= 0) out.params.push(rest.slice(t + 2));
  return out;
}
function badgesOf(tags) {
  const b = {};
  for (const part of String(tags.badges || '').split(',')) {
    const [k] = part.split('/');
    if (k) b[k] = true;
  }
  return {
    broadcaster: !!b.broadcaster,
    moderator: !!b.moderator || tags.mod === '1',
    vip: !!b.vip || tags.vip === '1',
    subscriber: !!b.subscriber || !!b.founder || tags.subscriber === '1',
  };
}
// Twitch tells us where its emotes are in the text: "25:0-4,12-16/1902:6-10".
function twitchEmotesOf(tags, text) {
  const out = [];
  const chars = [...text]; // positions are in characters (code points), not UTF-16 units
  for (const group of String(tags.emotes || '').split('/')) {
    const [id, ranges] = group.split(':');
    if (!id || !ranges) continue;
    for (const r of ranges.split(',')) {
      const [a, b] = r.split('-').map(Number);
      if (Number.isFinite(a) && Number.isFinite(b)) out.push({ id, start: a, code: chars.slice(a, b + 1).join('') });
    }
  }
  return out.sort((x, y) => x.start - y.start);
}
const twitchEmoteUrl = (id, size = '3.0') => `https://static-cdn.jtvnw.net/emoticons/v2/${encodeURIComponent(id)}/default/dark/${size}`;

// Turns one IRC line into an event, or null.
function toEvent(msg) {
  const channel = (msg.params[0] || '').replace(/^#/, '').toLowerCase();
  const tags = msg.tags;
  const user = {
    id: tags['user-id'] || '',
    login: (tags.login || msg.prefix.split('!')[0] || '').toLowerCase(),
    name: tags['display-name'] || tags.login || msg.prefix.split('!')[0] || '',
    color: /^#[0-9a-f]{6}$/i.test(tags.color || '') ? tags.color.toLowerCase() : '',
    ...badgesOf(tags),
  };
  if (msg.command === 'PRIVMSG') {
    let text = msg.params[1] || '';
    const action = /^\u0001ACTION (.*)\u0001$/.exec(text);
    if (action) text = action[1];
    const ev = { kind: 'message', channel, user, text, emotes: twitchEmotesOf(tags, text), id: tags.id || '', action: !!action };
    if (tags.bits) ev.bits = Number(tags.bits) || 0;
    if (tags['custom-reward-id']) ev.rewardId = tags['custom-reward-id'];
    return ev;
  }
  // Moderation: a deleted message, or a viewer timed out / banned (their lines go), or the whole chat cleared.
  if (msg.command === 'CLEARMSG') return { kind: 'clear', channel, msgId: tags['target-msg-id'] || '', user };
  if (msg.command === 'CLEARCHAT') return { kind: 'clear', channel, login: (msg.params[1] || '').toLowerCase(), all: !msg.params[1], user };
  if (msg.command === 'USERNOTICE') {
    const id = tags['msg-id'];
    const text = msg.params[1] || '';
    const base = { channel, user, text };
    if (id === 'sub' || id === 'resub') {
      return { ...base, kind: 'sub', months: Number(tags['msg-param-cumulative-months']) || 1, tier: tags['msg-param-sub-plan'] || '1000' };
    }
    if (id === 'subgift' || id === 'anonsubgift') {
      if (tags['msg-param-community-gift-id']) return null; // part of a gift bomb: counted once below
      return { ...base, kind: 'gift', count: 1, recipient: tags['msg-param-recipient-display-name'] || '' };
    }
    if (id === 'submysterygift' || id === 'anonsubmysterygift') {
      return { ...base, kind: 'gift', count: Number(tags['msg-param-mass-gift-count']) || 1 };
    }
    if (id === 'raid') {
      return { ...base, kind: 'raid', viewers: Number(tags['msg-param-viewerCount']) || 0, user: { ...user, name: tags['msg-param-displayName'] || user.name } };
    }
    return null;
  }
  return null;
}

// ---------------------------------------------------------------- chat connection
// TWITCH_CHAT_URL (tests only) can point at a plain TCP server: tcp://127.0.0.1:6667
class Chat extends EventEmitter {
  constructor(url) {
    super();
    const u = new URL(url || 'tls://irc.chat.twitch.tv:6697');
    this.secure = u.protocol !== 'tcp:';
    this.host = u.hostname;
    this.port = Number(u.port) || (this.secure ? 6697 : 6667);
    this.wanted = new Set();
    this.joined = new Set();
    this.sock = null;
    this.ready = false;
    this.retryMs = 1000;
    this.buf = '';
    this.timer = null;
  }
  get connected() { return this.ready; }
  setChannels(list) {
    this.wanted = new Set([...list].map((c) => String(c).toLowerCase()).filter((c) => /^[a-z0-9_]{1,25}$/.test(c)));
    if (!this.wanted.size) { this.close(); return; }
    if (!this.sock) { this.open(); return; }
    if (this.ready) this.syncJoins();
  }
  isJoined(channel) { return this.ready && this.joined.has(String(channel).toLowerCase()); }
  open() {
    clearTimeout(this.timer);
    const opts = { host: this.host, port: this.port };
    const sock = this.secure ? tls.connect({ ...opts, servername: this.host }) : net.connect(opts);
    this.sock = sock;
    this.buf = '';
    sock.setEncoding('utf8');
    sock.setKeepAlive(true, 60000);
    const hello = () => {
      this.raw('CAP REQ :twitch.tv/tags twitch.tv/commands');
      this.raw('PASS SCHMOOPIIE');
      this.raw(`NICK justinfan${10000 + Math.floor(Math.random() * 80000)}`);
    };
    sock.once(this.secure ? 'secureConnect' : 'connect', hello);
    sock.on('data', (d) => {
      this.buf += d;
      let n;
      while ((n = this.buf.indexOf('\r\n')) >= 0) {
        const line = this.buf.slice(0, n);
        this.buf = this.buf.slice(n + 2);
        if (line) this.onLine(line);
      }
    });
    sock.on('error', () => {});
    sock.on('close', () => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.ready = false;
      this.joined.clear();
      this.emit('status');
      if (this.wanted.size) {
        this.timer = setTimeout(() => this.open(), this.retryMs);
        this.retryMs = Math.min(this.retryMs * 2, 60000);
      }
    });
  }
  close() {
    clearTimeout(this.timer);
    const s = this.sock;
    this.sock = null;
    this.ready = false;
    this.joined.clear();
    if (s) s.destroy();
    this.emit('status');
  }
  raw(line) { if (this.sock) this.sock.write(line + '\r\n'); }
  syncJoins() {
    const join = [...this.wanted].filter((c) => !this.joined.has(c));
    const part = [...this.joined].filter((c) => !this.wanted.has(c));
    // Twitch allows 20 joins per 10 seconds: send them in small batches.
    for (let i = 0; i < join.length; i += 10) {
      const batch = join.slice(i, i + 10);
      setTimeout(() => { if (this.ready) this.raw('JOIN ' + batch.map((c) => '#' + c).join(',')); }, (i / 10) * 6000);
    }
    if (part.length) { this.raw('PART ' + part.map((c) => '#' + c).join(',')); for (const c of part) this.joined.delete(c); }
  }
  onLine(line) {
    const msg = parseLine(line);
    switch (msg.command) {
      case 'PING': this.raw('PONG :' + (msg.params[0] || 'tmi.twitch.tv')); return;
      case '001': this.ready = true; this.retryMs = 1000; this.syncJoins(); this.emit('status'); return;
      case 'RECONNECT': if (this.sock) this.sock.destroy(); return;
      case 'JOIN': {
        const ch = (msg.params[0] || '').replace(/^#/, '').toLowerCase();
        if (/^justinfan/i.test(msg.prefix)) { this.joined.add(ch); this.emit('status'); }
        return;
      }
      case 'PART': {
        const ch = (msg.params[0] || '').replace(/^#/, '').toLowerCase();
        if (/^justinfan/i.test(msg.prefix)) { this.joined.delete(ch); this.emit('status'); }
        return;
      }
      default: {
        const ev = toEvent(msg);
        if (ev) this.emit('event', ev);
      }
    }
  }
}

// ---------------------------------------------------------------- Helix (app token) + emotes
function createTwitch({ clientId, clientSecret, chatUrl, log = () => {} }) {
  const enabled = Boolean(clientId && clientSecret);
  let appToken = '', appTokenExp = 0, tokenPromise = null;
  async function getAppToken() {
    if (!enabled) throw new Error('Twitch is not configured');
    if (appToken && Date.now() < appTokenExp - 60000) return appToken;
    if (!tokenPromise) {
      tokenPromise = (async () => {
        const r = await fetch('https://id.twitch.tv/oauth2/token', {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: clientId, client_secret: clientSecret, grant_type: 'client_credentials' }),
        });
        const j = await r.json();
        if (!r.ok || !j.access_token) throw new Error(j.message || 'Could not get a Twitch app token');
        appToken = j.access_token;
        appTokenExp = Date.now() + (j.expires_in || 3600) * 1000;
        return appToken;
      })().finally(() => { tokenPromise = null; });
    }
    return tokenPromise;
  }
  async function helix(pathAndQuery, { method = 'GET', body } = {}) {
    const go = async () => fetch('https://api.twitch.tv/helix' + pathAndQuery, {
      method,
      headers: { Authorization: `Bearer ${await getAppToken()}`, 'Client-Id': clientId, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let r = await go();
    if (r.status === 401) { appToken = ''; r = await go(); }
    const text = await r.text();
    let j = {};
    try { j = text ? JSON.parse(text) : {}; } catch { /* empty */ }
    if (!r.ok) throw Object.assign(new Error(j.message || `Twitch API error ${r.status}`), { status: r.status });
    return j;
  }

  const getJson = async (url) => {
    // A clear client name: some of these services sit behind bot protection that turns away anonymous server requests.
    const r = await fetch(url, { headers: { Accept: 'application/json', 'User-Agent': 'Horizyx/1.0 (stream overlay editor)' }, signal: AbortSignal.timeout(8000) });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${new URL(url).host} answered ${r.status}`);
    return r.json();
  };
  const cache = new Map(); // key -> { at, value, promise }
  function cached(key, ttlMs, produce) {
    const c = cache.get(key);
    // A list where a service failed is only kept for a minute, so a hiccup doesn't hide those emotes for long.
    const ttl = c && c.value && c.value.errors && c.value.errors.length ? 60e3 : ttlMs;
    if (c && c.value && Date.now() - c.at < ttl) return Promise.resolve(c.value);
    if (c && c.promise) return c.promise;
    const promise = produce().then((value) => { cache.set(key, { at: Date.now(), value }); return value; })
      .catch((e) => { if (c && c.value) { cache.set(key, { ...c, promise: null }); return c.value; } cache.delete(key); throw e; });
    cache.set(key, { ...(c || {}), promise });
    return promise;
  }

  // Twitch user id for a login: Helix when configured, otherwise FrankerFaceZ knows it too.
  function twitchIdFor(login) {
    return cached('id:' + login, 24 * 3600e3, async () => {
      if (enabled) {
        const j = await helix('/users?login=' + encodeURIComponent(login));
        return (j.data && j.data[0] && j.data[0].id) || '';
      }
      const j = await getJson('https://api.frankerfacez.com/v1/room/' + encodeURIComponent(login));
      return String((j && j.room && j.room.twitch_id) || '');
    });
  }

  const PROVIDERS = ['twitch', '7tv', 'bttv', 'ffz'];
  const E = (provider, scope, code, url, thumb, animated, zw) => ({ provider, scope, code, url, thumb: thumb || url, animated: !!animated, ...(zw ? { zw: true } : {}) });
  // Zero-width emotes (rain, hats, hearts…) sit on top of the emote before them. BetterTTV has a fixed set of them.
  const BTTV_ZW = new Set(['SoSnowy', 'IceCold', 'SantaHat', 'TopHat', 'ReinDeer', 'CandyCane', 'cvMask', 'cvHazmat']);
  const sevenTv = (set, scope) => ((set && set.emotes) || []).map((e) => {
    const d = e.data || {};
    const host = d.host && d.host.url ? 'https:' + d.host.url : `https://cdn.7tv.app/emote/${e.id}`;
    return E('7tv', scope, e.name, `${host}/4x.webp`, `${host}/1x.webp`, d.animated, ((e.flags || 0) & 1) || ((d.flags || 0) & 256));
  });
  const bttv = (list, scope) => (list || []).map((e) => E('bttv', scope, e.code, `https://cdn.betterttv.net/emote/${e.id}/3x`, `https://cdn.betterttv.net/emote/${e.id}/1x`, e.animated || e.imageType === 'gif', BTTV_ZW.has(e.code)));
  const ffz = (sets, scope) => Object.values(sets || {}).flatMap((s) => (s.emoticons || []).map((e) => {
    const u = e.animated || e.urls || {};
    const pick = (o) => o['4'] || o['2'] || o['1'];
    const best = pick(u), small = (u === e.animated ? e.animated['1'] : (e.urls || {})['1']);
    return E('ffz', scope, e.name, best && (best.startsWith('//') ? 'https:' + best : best), small && (small.startsWith('//') ? 'https:' + small : small), !!e.animated, e.modifier === true && !e.modifier_flags);
  })).filter((e) => e.url);
  const twitchList = (data, scope) => (data || []).map((e) => E('twitch', scope, e.name,
    twitchEmoteUrl(e.id, '3.0'), twitchEmoteUrl(e.id, '1.0'), (e.format || []).includes('animated')));

  const globals = () => cached('globals', 3600e3, async () => {
    const parts = await Promise.allSettled([
      enabled ? helix('/chat/emotes/global').then((j) => twitchList(j.data, 'global')) : Promise.resolve([]),
      getJson('https://7tv.io/v3/emote-sets/global').then((j) => sevenTv(j, 'global')),
      getJson('https://api.betterttv.net/3/cached/emotes/global').then((j) => bttv(j, 'global')),
      getJson('https://api.frankerfacez.com/v1/set/global').then((j) => ffz(j && j.sets && Object.fromEntries(Object.entries(j.sets).filter(([id]) => (j.default_sets || []).includes(Number(id)))), 'global')),
    ]);
    const errors = [], failed = [];
    parts.forEach((p, n) => { if (p.status === 'rejected') { failed.push(PROVIDERS[n]); errors.push(PROVIDERS[n] + ': ' + p.reason.message); } });
    return { list: parts.flatMap((p) => (p.status === 'fulfilled' ? p.value : [])), errors, failed };
  });
  const channelOnly = (login) => cached('ch:' + login, 10 * 60e3, async () => {
    const id = await twitchIdFor(login).catch(() => '');
    const errors = [];
    const parts = await Promise.allSettled([
      enabled && id ? helix('/chat/emotes?broadcaster_id=' + id).then((j) => twitchList(j.data, 'channel')) : Promise.resolve([]),
      id ? getJson('https://7tv.io/v3/users/twitch/' + id).then((j) => sevenTv(j && j.emote_set, 'channel')) : Promise.resolve([]),
      id ? getJson('https://api.betterttv.net/3/cached/users/twitch/' + id).then((j) => bttv([...((j && j.channelEmotes) || []), ...((j && j.sharedEmotes) || [])], 'channel')) : Promise.resolve([]),
      getJson('https://api.frankerfacez.com/v1/room/' + encodeURIComponent(login)).then((j) => ffz(j && j.sets, 'channel')),
    ]);
    const failed = [];
    parts.forEach((p, n) => { if (p.status === 'rejected') { failed.push(PROVIDERS[n]); errors.push(PROVIDERS[n] + ': ' + p.reason.message); } });
    return { id, list: parts.flatMap((p) => (p.status === 'fulfilled' ? p.value : [])), errors, failed };
  });

  // All emotes for a channel (channel first, then the other channels in `more`, then global). Channel may be '' (globals only).
  async function emotesFor(login, more = []) {
    const none = { id: '', list: [], errors: [], failed: [] };
    const one = (l) => (l ? channelOnly(l).catch((e) => ({ ...none, errors: [e.message] })) : Promise.resolve(none));
    const [g, main, ...others] = await Promise.all([
      globals().catch((e) => ({ list: [], errors: [e.message], failed: [] })),
      one(login), ...more.filter((l) => l && l !== login).map(one),
    ]);
    const ch = {
      id: main.id, list: [...main.list, ...others.flatMap((o) => o.list)],
      errors: [...main.errors, ...others.flatMap((o) => o.errors)], failed: [...main.failed, ...others.flatMap((o) => o.failed || [])],
    };
    const seen = new Set();
    const list = [];
    for (const e of [...ch.list, ...g.list]) {
      const k = e.provider + ':' + e.code;
      if (!e.code || !e.url || seen.has(k)) continue;
      seen.add(k);
      list.push(e);
    }
    return { channel: login, twitchId: ch.id, emotes: list, errors: [...g.errors, ...ch.errors], failed: [...new Set([...g.failed, ...(ch.failed || [])])] };
  }
  // Word -> emote, for third-party emotes in chat (Twitch's own come with positions in the message).
  async function wordMap(logins) {
    logins = [].concat(logins || []);
    const key = 'map:' + logins.join(',');
    const c = cache.get(key);
    if (c && c.value && Date.now() - c.at < 10 * 60e3) return c.value;
    const { emotes } = await emotesFor(logins[0] || '', logins.slice(1));
    const map = new Map();
    for (const e of emotes) if (e.provider !== 'twitch' && !map.has(e.code)) map.set(e.code, e);
    cache.set(key, { at: Date.now(), value: map });
    return map;
  }
  // Emotes in one chat message, in order: [{ code, url, provider, over: [urls of zero-width emotes on top] }]
  function emotesInMessage(ev, map, sources) {
    const out = [];
    const twitchAt = new Map(ev.emotes.map((e) => [e.start, e]));
    let pos = 0, prev = null; // prev: the emote right before this word, if any
    for (const word of ev.text.split(' ')) {
      const t = twitchAt.get(pos);
      let cur = null;
      if (t) { cur = { code: t.code, url: twitchEmoteUrl(t.id), provider: 'twitch', over: [] }; if (!sources.twitch) cur.skip = true; }
      else if (map && map.has(word)) {
        const e = map.get(word);
        if (e.zw && prev) { if (sources[e.provider] && prev.over.length < 4) prev.over.push(e.url); pos += [...word].length + 1; continue; }
        cur = { code: e.code, url: e.url, provider: e.provider, over: [] };
        if (!sources[e.provider]) cur.skip = true;
      }
      if (cur && !cur.skip) out.push(cur);
      prev = cur && !cur.skip ? cur : null;
      pos += [...word].length + 1;
    }
    return out;
  }

  // A chat message as text and emote pieces (all emote sources), for the chat widget and the Live tab.
  function messageParts(ev, map) {
    const parts = [];
    const twitchAt = new Map(ev.emotes.map((e) => [e.start, e]));
    let pos = 0, text = '';
    const flush = () => { if (text) { parts.push({ t: text }); text = ''; } };
    ev.text.split(' ').forEach((word, n) => {
      if (n) text += ' ';
      const t = twitchAt.get(pos);
      const m = !t && map && map.has(word) ? map.get(word) : null;
      const last = parts[parts.length - 1];
      // A zero-width emote right after another emote goes on top of it.
      if (m && m.zw && last && last.e && (!text || text === ' ') && (last.o || []).length < 4) { text = ''; (last.o = last.o || []).push(m.url); last.c += ' ' + word; pos += [...word].length + 1; return; }
      const e = t ? { url: twitchEmoteUrl(t.id, '2.0'), code: t.code } : m ? { url: m.url, code: word } : null;
      if (e) { flush(); parts.push({ e: e.url, c: e.code }); } else text += word;
      pos += [...word].length + 1;
    });
    flush();
    return parts.slice(0, 200);
  }
  // Avatar, name and last game of a channel, for shoutouts.
  function userCard(login) {
    login = String(login || '').toLowerCase().replace(/^@/, '');
    return cached('card:' + login, 10 * 60e3, async () => {
      if (!enabled) return { login, name: login, avatar: '', game: '', title: '' };
      const u = await helix('/users?login=' + encodeURIComponent(login));
      const d = u.data && u.data[0];
      if (!d) return null;
      const c = await helix('/channels?broadcaster_id=' + d.id).catch(() => ({}));
      const ch = (c.data && c.data[0]) || {};
      return { login: d.login, name: d.display_name || d.login, avatar: d.profile_image_url || '', game: ch.game_name || '', title: ch.title || '' };
    });
  }
  // Live status, viewers, title and game (app token; no permission from the streamer needed).
  async function streamInfo(login) {
    if (!enabled || !login) return null;
    const j = await helix('/streams?user_login=' + encodeURIComponent(login));
    const st = j.data && j.data[0];
    if (st) {
      return { live: true, title: st.title, game: st.game_name, viewers: st.viewer_count, startedAt: st.started_at,
        thumbnail: (st.thumbnail_url || '').replace('{width}', '440').replace('{height}', '248') + '?t=' + Math.floor(Date.now() / 60000) };
    }
    const id = await twitchIdFor(login).catch(() => '');
    const c = id ? await helix('/channels?broadcaster_id=' + id).catch(() => ({})) : {};
    const ch = (c.data && c.data[0]) || {};
    return { live: false, title: ch.title || '', game: ch.game_name || '', viewers: 0, startedAt: '' };
  }

  // ---------------------------------------------------------------- EventSub (webhooks)
  function verifyEventSub(headers, raw, secret) {
    const id = headers['twitch-eventsub-message-id'];
    const ts = headers['twitch-eventsub-message-timestamp'];
    const sig = headers['twitch-eventsub-message-signature'] || '';
    if (!id || !ts || !sig) return false;
    if (Math.abs(Date.now() - Date.parse(ts)) > 10 * 60e3) return false;
    const want = 'sha256=' + crypto.createHmac('sha256', secret).update(id + ts).update(raw).digest('hex');
    const A = Buffer.from(sig), B = Buffer.from(want);
    return A.length === B.length && crypto.timingSafeEqual(A, B);
  }
  const EVENT_TYPES = [
    { type: 'channel.channel_points_custom_reward_redemption.add', version: '1', condition: (id) => ({ broadcaster_user_id: id }) },
    { type: 'channel.follow', version: '2', condition: (id) => ({ broadcaster_user_id: id, moderator_user_id: id }) },
    ...['poll.begin', 'poll.progress', 'poll.end', 'prediction.begin', 'prediction.progress', 'prediction.lock', 'prediction.end']
      .map((t) => ({ type: 'channel.' + t, version: '1', condition: (id) => ({ broadcaster_user_id: id }) })),
  ];
  async function subscribeEvents(broadcasterId, callback, secret) {
    const results = [];
    for (const t of EVENT_TYPES) {
      try {
        await helix('/eventsub/subscriptions', {
          method: 'POST',
          body: { type: t.type, version: t.version, condition: t.condition(broadcasterId), transport: { method: 'webhook', callback, secret } },
        });
        results.push({ type: t.type, ok: true });
      } catch (e) {
        results.push({ type: t.type, ok: e.status === 409, error: e.status === 409 ? '' : e.message }); // 409 = already subscribed
      }
    }
    return results;
  }
  async function unsubscribeEvents(broadcasterId) {
    const j = await helix('/eventsub/subscriptions?user_id=' + encodeURIComponent(broadcasterId));
    for (const s of j.data || []) await helix('/eventsub/subscriptions?id=' + encodeURIComponent(s.id), { method: 'DELETE' }).catch(() => {});
  }
  // A poll or prediction notification as { kind, id, title, state, startedAt, endsAt, options, winners }, or null.
  function eventSubToVote(payload) {
    const m = /^channel\.(poll|prediction)\.(begin|progress|lock|end)$/.exec((payload.subscription || {}).type || ''), e = payload.event;
    if (!m || !e || !e.id) return null;
    const [, kind, step] = m, poll = kind === 'poll', n = (v) => Math.max(0, Math.floor(Number(v) || 0));
    const options = ((poll ? e.choices : e.outcomes) || []).slice(0, 10).map((o) => ({
      id: String(o.id), title: String(o.title || '').slice(0, 60), n: n(poll ? o.votes : o.channel_points), users: n(o.users), color: poll ? '' : String(o.color || '').toLowerCase() === 'pink' ? 'pink' : 'blue',
    }));
    const best = Math.max(0, ...options.map((o) => o.n));
    return {
      kind, id: String(e.id), title: String(e.title || '').slice(0, 120), options,
      state: step === 'lock' ? 'locked' : step !== 'end' ? 'open' : e.status === 'canceled' ? 'canceled' : 'done',
      startedAt: Date.parse(e.started_at) || Date.now(), endsAt: Date.parse(poll ? e.ends_at : e.locks_at) || 0,
      winners: step !== 'end' ? [] : poll ? options.filter((o) => best && o.n === best).map((o) => o.id) : [String(e.winning_outcome_id || '')],
    };
  }
  // An EventSub notification as one of our events.
  function eventSubToEvent(payload) {
    const sub = payload.subscription || {}, e = payload.event || {};
    const channel = String(e.broadcaster_user_login || '').toLowerCase();
    const user = { id: e.user_id || '', login: e.user_login || '', name: e.user_name || e.user_login || '', broadcaster: false, moderator: false, vip: false, subscriber: false };
    if (sub.type === 'channel.channel_points_custom_reward_redemption.add') {
      return { kind: 'redeem', channel, broadcasterId: e.broadcaster_user_id, user, text: e.user_input || '', reward: { id: (e.reward || {}).id || '', title: (e.reward || {}).title || '', cost: (e.reward || {}).cost || 0 } };
    }
    if (sub.type === 'channel.follow') return { kind: 'follow', channel, broadcasterId: e.broadcaster_user_id, user, text: '' };
    return null;
  }

  const chat = new Chat(chatUrl);
  return { enabled, chat, helix, emotesFor, wordMap, emotesInMessage, messageParts, userCard, streamInfo, twitchIdFor, verifyEventSub, subscribeEvents, unsubscribeEvents, eventSubToEvent, eventSubToVote, EVENT_TYPES };
}

module.exports = { createTwitch, parseLine, toEvent, twitchEmoteUrl };
