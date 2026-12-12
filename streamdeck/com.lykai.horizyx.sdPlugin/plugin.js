'use strict';
/*
 * Horizyx for Stream Deck. Two connections, no dependencies (Node 24 has WebSocket built in):
 *  - to the Stream Deck app on this computer (key presses in, images and titles out)
 *  - to Horizyx (button commands out, live state in: current scene, playing sounds, what shows, timers)
 * The connection link with the private key is kept in the plugin's global settings.
 */
const { spawn } = require('node:child_process');
const VERSION = require('./manifest.json').Version;
const TRUSTED = ['lykai.dev', 'localhost', '127.0.0.1']; // servers a "Connect" button on a web page may point to
const GLYPHS = {
  'scene': '<rect x="3.5" y="4.5" width="17" height="12" rx="2"/><path d="M8 20h8M12 16.5V20"/>',
  'sound': '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  'trigger': '<path d="M13 3 5 13.5h6L10 21l8-10.5h-6z"/>',
  'show': '<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>',
  'timer': '<circle cx="12" cy="13.5" r="7.5"/><path d="M12 9.5v4l2.5 2M9.5 3h5"/>'
};

const args = {};
for (let i = 2; i + 1 < process.argv.length; i += 2) args[process.argv[i].replace(/^-+/, '')] = process.argv[i + 1];

// ---------------------------------------------------------------- Stream Deck app
const sd = new WebSocket(`ws://127.0.0.1:${args.port}`);
const tell = (msg) => { if (sd.readyState === 1) sd.send(JSON.stringify(msg)); };
const log = (message) => tell({ event: 'logMessage', payload: { message } });
const keys = new Map(); // context -> { kind, settings, image, title, multi }
let link = '', state = null, status = 'setup', skew = 0; // status: setup | connecting | online | offline | denied

sd.addEventListener('open', () => {
  tell({ event: args.registerEvent, uuid: args.pluginUUID });
  tell({ event: 'getGlobalSettings', context: args.pluginUUID });
});
sd.addEventListener('close', () => { listen(null); process.exit(0); });
sd.addEventListener('error', () => { listen(null); process.exit(1); });
sd.addEventListener('message', (e) => {
  let m;
  try { m = JSON.parse(e.data); } catch { return; }
  const p = m.payload || {};
  switch (m.event) {
    case 'didReceiveGlobalSettings': setLink((p.settings || {}).link || '', false); break;
    case 'willAppear': keys.set(m.context, { kind: m.action.split('.').pop(), settings: p.settings || {}, multi: !!p.isInMultiAction }); draw(m.context); break;
    case 'willDisappear': keys.delete(m.context); break;
    case 'didReceiveSettings': if (keys.has(m.context)) { const k = keys.get(m.context); k.settings = p.settings || {}; k.image = k.title = undefined; draw(m.context); } break;
    case 'keyDown': press(m.context, m.action.split('.').pop(), p.settings || {}); break;
    case 'propertyInspectorDidAppear': inspector = { action: m.action, context: m.context }; inform(); break;
    case 'propertyInspectorDidDisappear': inspector = null; break;
    case 'sendToPlugin':
      inspector = { action: m.action, context: m.context };
      if (typeof p.link === 'string') setLink(p.link.trim(), true);
      inform();
      break;
    case 'didReceiveDeepLink': {
      // The "Connect" button in Horizyx. Any website could open such a link, so only known servers count here.
      const hit = /[?&]link=([^&#]+)/.exec(String(p.url || ''));
      let l = '';
      try { l = hit ? decodeURIComponent(hit[1]) : ''; } catch { /* not a link */ }
      const to = parse(l);
      if (to && TRUSTED.includes(to.host)) setLink(l, true); else log('Ignored a connect link for an unknown server');
      break;
    }
    case 'systemDidWakeUp': if (link && status !== 'denied') connect(); break;
  }
});

// ---------------------------------------------------------------- settings panel
let inspector = null;
function inform() {
  if (!inspector) return;
  tell({ event: 'sendToPropertyInspector', action: inspector.action, context: inspector.context, payload: { status, state, home: (parse(link) || {}).home || '', outdated: !!(state && state.latest && state.latest !== VERSION) } });
}

// ---------------------------------------------------------------- Horizyx
// https://lykai.dev/horizyx/deck/<key>
function parse(l) {
  let u;
  try { u = new URL(l); } catch { return null; }
  const m = /^(.*)\/deck\/([A-Za-z0-9_-]{20,100})\/?$/.exec(u.pathname);
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (!m || !(u.protocol === 'https:' || (u.protocol === 'http:' && local))) return null;
  return { host: u.hostname, key: m[2], home: u.origin + m[1] + '/', ws: `${u.protocol === 'https:' ? 'wss' : 'ws'}://${u.host}${m[1]}/ws/deck` };
}
let hz = null, retry = 1000, again = null, heard = 0, nextId = 1;
const waiting = new Map(); // command id -> key context
function setLink(l, save) {
  if (l === link && (status === 'online' || status === 'connecting')) { inform(); return; }
  link = l;
  if (save) tell({ event: 'setGlobalSettings', context: args.pluginUUID, payload: { link } });
  state = null;
  retry = 1000;
  connect();
}
function drop() {
  clearTimeout(again);
  listen(null);
  const old = hz;
  hz = null;
  if (old) try { old.close(); } catch { /* already closed */ }
  for (const context of waiting.values()) tell({ event: 'showAlert', context });
  waiting.clear();
}
function setStatus(s) { status = s; drawAll(); inform(); }
function connect() {
  drop();
  const to = parse(link);
  if (!to) { setStatus(link ? 'denied' : 'setup'); return; }
  setStatus(state ? 'offline' : 'connecting');
  const ws = hz = new WebSocket(to.ws);
  heard = Date.now();
  ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', key: to.key, version: VERSION })));
  ws.addEventListener('message', (e) => {
    if (ws !== hz) return;
    heard = Date.now();
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.type === 'state') { skew = m.now - Date.now(); state = m; retry = 1000; setStatus('online'); listen(m.song || null); }
    else if (m.type === 'denied') { drop(); state = null; setStatus('denied'); }
    else if (m.type === 'done' && waiting.has(m.id)) {
      const context = waiting.get(m.id);
      waiting.delete(m.id);
      if (!m.ok) { log(m.error); tell({ event: 'showAlert', context }); } else if ((keys.get(context) || {}).kind === 'trigger') tell({ event: 'showOk', context });
    }
  });
  const lost = () => {
    if (ws !== hz) return;
    drop();
    setStatus('offline');
    again = setTimeout(connect, retry);
    retry = Math.min(retry * 2, 30e3);
  };
  ws.addEventListener('close', lost);
  ws.addEventListener('error', lost);
}
// The server says something at least every 25 seconds. Silence means the line is dead (sleep, Wi-Fi gone).
setInterval(() => { if (hz && Date.now() - heard > 60e3) connect(); }, 10e3);

// ---------------------------------------------------------------- now playing
// Only while your canvas has a Now playing widget: ask Windows which song is on (nowplaying.ps1) and pass it along.
// want: null (stop), or { browser: true to include web browsers }.
let reader = null, readerFor = '', restart = null;
function listen(want) {
  const key = want ? (want.browser ? 'browser' : 'players') : '';
  if (key === readerFor) return;
  readerFor = key;
  clearTimeout(restart);
  if (reader) { const old = reader; reader = null; old.kill(); }
  if (!key) { if (hz && hz.readyState === 1) hz.send(JSON.stringify({ type: 'song', title: '' })); return; }
  if (process.platform !== 'win32') { hz.send(JSON.stringify({ type: 'song', unsupported: true })); return; }
  const p = reader = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', require('node:path').join(__dirname, 'nowplaying.ps1'), '-ParentId', String(process.pid), '-Browser', key === 'browser' ? '1' : '0'], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (d) => {
    buf += d;
    for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
      const text = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      try { const s = JSON.parse(text); if (p === reader && hz && hz.readyState === 1) hz.send(JSON.stringify({ type: 'song', title: s.title, artist: s.artist, playing: !!s.playing, cover: s.cover || '' })); } catch { /* not ours */ }
    }
  });
  const ended = () => { if (p !== reader) return; reader = null; readerFor = ''; log('The song reader stopped'); restart = setTimeout(() => listen(state && state.song), 15e3); };
  p.on('error', ended);
  p.on('exit', ended);
}

function press(context, kind, s) {
  if (status !== 'online' || !hz || !s.target) { tell({ event: 'showAlert', context }); return; }
  const id = nextId++;
  waiting.set(id, context);
  hz.send(JSON.stringify({ type: 'do', id, cmd: kind, target: s.target, op: s.op || '', sec: (Number(s.minutes) || 1) * 60 * (s.op === 'sub' ? -1 : 1), ...(s.op === 'sub' ? { op: 'add' } : {}) }));
}

// ---------------------------------------------------------------- what the keys look like
const xml = (t) => String(t).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
function picture(kind, { on = false, dim = false, warn = false, badge = '' } = {}) {
  const line = on ? '#ffffff' : '#b9a6e8';
  return `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="144" viewBox="0 0 144 144">
<defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#a45cff"/><stop offset="1" stop-color="#6a2be0"/></linearGradient></defs>
<rect width="144" height="144" fill="${on ? 'url(#g)' : '#14111d'}"/>
<g opacity="${dim ? 0.35 : 1}"><g transform="translate(42 16) scale(2.5)" fill="none" stroke="${line}" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">${GLYPHS[kind]}</g></g>
${badge ? `<text x="134" y="32" text-anchor="end" font-family="Segoe UI, Arial, sans-serif" font-size="22" font-weight="700" fill="#ffffff">${xml(badge)}</text>` : ''}
${warn ? '<circle cx="124" cy="20" r="9" fill="#ff5c6c"/>' : ''}</svg>`;
}
// Two short lines at most: keys are small.
function wrap(text) {
  const words = String(text).trim().split(/\s+/), lines = [''];
  for (const w of words) {
    const last = lines[lines.length - 1];
    if (!last) lines[lines.length - 1] = w;
    else if ((last + ' ' + w).length <= 10) lines[lines.length - 1] = last + ' ' + w;
    else lines.push(w);
  }
  const cut = (t) => (t.length > 11 ? t.slice(0, 10) + '…' : t);
  return lines.length > 2 ? cut(lines[0]) + '\n' + cut(lines.slice(1).join(' ')) : lines.map(cut).join('\n');
}
function clock(t) {
  const now = Date.now() + skew;
  const sec = Math.max(0, t.mode === 'countup' ? Math.floor(t.running ? t.elapsedSec + (now - t.startedAt) / 1000 : t.elapsedSec) : Math.ceil(t.running ? (t.endsAt - now) / 1000 : t.remainingSec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return (h ? `${h}:${String(m).padStart(2, '0')}` : m) + ':' + String(s).padStart(2, '0');
}
function find(kind, target) {
  if (!state) return null;
  if (kind === 'sound' && target === 'all') return { name: 'Stop all', playing: false };
  if (kind === 'show') { const [k, id] = target.split(':'); return (k === 'group' ? state.groups : state.items).find((x) => x.id === id); }
  return state[kind + 's'].find((x) => x.id === target);
}
function look(k) {
  const s = k.settings, off = status !== 'online';
  if (status === 'setup' || status === 'denied') return [picture(k.kind, { dim: true, warn: true }), 'Connect'];
  if (!s.target) return [picture(k.kind, { dim: true }), 'Choose'];
  const x = find(k.kind, s.target);
  if (!x) return [picture(k.kind, { dim: true, warn: true }), wrap(state ? 'Missing' : s.name || '')];
  if (off) return [picture(k.kind, { dim: true, warn: true }), wrap(x.name)];
  if (k.kind === 'timer') return [picture('timer', { on: x.running, badge: s.op === 'add' ? `+${Number(s.minutes) || 1}m` : s.op === 'sub' ? `−${Number(s.minutes) || 1}m` : '' }), s.op === 'reset' ? 'Reset' : clock(x)];
  const on = k.kind === 'scene' ? state.active === x.id : k.kind === 'sound' ? x.playing : k.kind === 'show' ? x.visible : false;
  return [picture(k.kind, { on }), wrap(x.name)];
}
function draw(context) {
  const k = keys.get(context);
  if (!k || !GLYPHS[k.kind] || k.multi) return;
  const [image, title] = look(k);
  if (image !== k.image) { k.image = image; tell({ event: 'setImage', context, payload: { image: 'data:image/svg+xml;charset=utf8,' + encodeURIComponent(image), target: 0 } }); }
  if (title !== k.title) { k.title = title; tell({ event: 'setTitle', context, payload: { title, target: 0 } }); }
}
const drawAll = () => { for (const c of keys.keys()) draw(c); };
setInterval(() => { for (const [c, k] of keys) if (k.kind === 'timer') draw(c); }, 250);
