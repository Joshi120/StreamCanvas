'use strict';
/*
 * StreamCanvas — universal stream overlay editor.
 * Zero dependencies: plain Node.js (18+) http server.
 *
 *   /login            login page (Twitch OAuth or local account)
 *   /editor           the canvas editor
 *   /overlay/<key>    the overlay page you add to OBS as a Browser Source
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');

// ---------------------------------------------------------------- config
// Every setting can come from an environment variable (how Render is configured) or config.json (local use).
function loadConfig() {
  let file = {};
  const p = path.join(ROOT, 'config.json');
  if (fs.existsSync(p)) {
    try { file = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { console.error('config.json is not valid JSON:', e.message); process.exit(1); }
  }
  const env = process.env;
  const onRender = Boolean(env.RENDER);
  const port = Number(env.PORT || file.port || 7070);
  const list = (v) => (Array.isArray(v) ? v : String(v || '').split(','))
    .map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return {
    port,
    onRender,
    // Render routes traffic to 0.0.0.0:$PORT; locally we only listen on this PC.
    host: env.HOST || file.host || (onRender ? '0.0.0.0' : '127.0.0.1'),
    // Render provides RENDER_EXTERNAL_URL (https://<name>.onrender.com).
    baseUrl: String(env.BASE_URL || file.baseUrl || env.RENDER_EXTERNAL_URL || `http://localhost:${port}`).replace(/\/+$/, ''),
    // On Render, point this at a persistent disk (e.g. /var/data): the normal filesystem is wiped on every deploy.
    dataDir: path.resolve(ROOT, env.DATA_DIR || file.dataDir || 'data'),
    twitchClientId: env.TWITCH_CLIENT_ID || file.twitchClientId || '',
    twitchClientSecret: env.TWITCH_CLIENT_SECRET || file.twitchClientSecret || '',
    // Twitch logins allowed to use this server. Empty = anyone with a Twitch account.
    allowedLogins: list(env.ALLOWED_TWITCH_LOGINS || file.allowedTwitchLogins),
    // "Continue without an account" only ever works from the machine running the server.
    allowLocalLogin: (env.ALLOW_LOCAL_LOGIN || file.allowLocalLogin) !== false && env.ALLOW_LOCAL_LOGIN !== 'false',
    maxUploadMB: Number(env.MAX_UPLOAD_MB || file.maxUploadMB || 500),
    maxStorageMB: Number(env.MAX_STORAGE_MB || file.maxStorageMB || 2048), // per user
  };
}
const cfg = loadConfig();
const DATA_DIR = cfg.dataDir;
const USERS_DIR = path.join(DATA_DIR, 'users');
const twitchEnabled = Boolean(cfg.twitchClientId && cfg.twitchClientSecret);
const baseHost = new URL(cfg.baseUrl).host;
const secureCookies = cfg.baseUrl.startsWith('https://');

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.bmp': 'image/bmp',
  '.apng': 'image/apng', '.ico': 'image/x-icon', '.mp4': 'video/mp4', '.m4v': 'video/mp4', '.webm': 'video/webm',
  '.mov': 'video/quicktime', '.ogv': 'video/ogg', '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.m4a': 'audio/mp4',
  '.aac': 'audio/aac', '.flac': 'audio/flac', '.opus': 'audio/ogg', '.weba': 'audio/webm',
};
const MEDIA_EXT = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image', avif: 'image', bmp: 'image',
  svg: 'image', apng: 'image', ico: 'image', mp4: 'video', m4v: 'video', webm: 'video', mov: 'video', ogv: 'video',
  mp3: 'audio', wav: 'audio', ogg: 'audio', oga: 'audio', m4a: 'audio', aac: 'audio', flac: 'audio', opus: 'audio', weba: 'audio',
};

// ---------------------------------------------------------------- persistence
const pendingWrites = new Map();
function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}
function writeSoon(file, produce, delay = 400) {
  const prev = pendingWrites.get(file);
  if (prev) clearTimeout(prev.timer);
  const timer = setTimeout(() => {
    pendingWrites.delete(file);
    try { atomicWrite(file, produce()); } catch (e) { console.error('Write failed:', file, e.message); }
  }, delay);
  pendingWrites.set(file, { timer, produce });
}
function flushWrites() {
  for (const [file, p] of pendingWrites) {
    clearTimeout(p.timer);
    try { atomicWrite(file, p.produce()); } catch (e) { console.error('Write failed:', file, e.message); }
  }
  pendingWrites.clear();
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { flushWrites(); process.exit(0); });

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

const USERS_FILE = path.join(DATA_DIR, 'users.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const users = readJson(USERS_FILE, {});
const sessions = readJson(SESSIONS_FILE, {});
const saveUsers = () => writeSoon(USERS_FILE, () => JSON.stringify(users, null, 2));
const saveSessions = () => writeSoon(SESSIONS_FILE, () => JSON.stringify(sessions));
const SESSION_TTL = 30 * 24 * 3600 * 1000;
for (const [sid, s] of Object.entries(sessions)) {
  if (!s || Date.now() - s.created > SESSION_TTL || !users[s.uid]) delete sessions[sid];
}

const newKey = (bytes = 18) => crypto.randomBytes(bytes).toString('base64url');
function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function upsertUser(id, fields) {
  const u = users[id] || { id, overlayKey: newKey(), created: Date.now() };
  Object.assign(u, fields);
  users[id] = u;
  saveUsers();
  return u;
}
function userByOverlayKey(key) {
  if (!key) return null;
  for (const u of Object.values(users)) if (u.overlayKey && safeEqual(u.overlayKey, key)) return u;
  return null;
}
function userDir(uid) {
  if (!/^[a-z0-9_]+$/i.test(uid)) throw new Error('bad user id');
  return path.join(USERS_DIR, uid);
}
const mediaDir = (uid) => path.join(userDir(uid), 'media');
const sceneFile = (uid) => path.join(userDir(uid), 'scene.json');

// ---------------------------------------------------------------- scene model
const num = (v, d, min = -1e7, max = 1e7) => { v = Number(v); return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d; };
const str = (v, d = '', max = 2000) => (typeof v === 'string' ? v.slice(0, max) : d);
const bool = (v, d) => (typeof v === 'boolean' ? v : d);
const oneOf = (v, list, d) => (list.includes(v) ? v : d);
const color = (v, d) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : d);
const httpUrl = (v) => (typeof v === 'string' && /^https?:\/\/[^\s"'<>]+$/i.test(v) ? v.slice(0, 4000) : '');

function sanitizeItem(it, uid) {
  if (!it || typeof it !== 'object') return null;
  const type = oneOf(it.type, ['image', 'video', 'text', 'shape', 'web'], null);
  if (!type) return null;
  const o = {
    id: typeof it.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(it.id) ? it.id : newKey(8),
    type,
    name: str(it.name, type, 120),
    x: num(it.x, 0), y: num(it.y, 0),
    w: num(it.w, 100, 1, 1e6), h: num(it.h, 100, 1, 1e6),
    rotation: num(it.rotation, 0, -36000, 36000),
    opacity: num(it.opacity, 1, 0, 1),
    visible: bool(it.visible, true),
    locked: bool(it.locked, false),
    flipX: bool(it.flipX, false),
    flipY: bool(it.flipY, false),
  };
  if (typeof it.groupId === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(it.groupId)) o.groupId = it.groupId;
  if (type === 'image' || type === 'video') {
    const src = str(it.src, '', 4000);
    const local = new RegExp(`^/media/${uid}/[a-f0-9]+\\.[a-z0-9]+$`).test(src);
    if (!local && !httpUrl(src)) return null;
    o.src = src;
    o.fit = oneOf(it.fit, ['fill', 'contain', 'cover'], 'fill');
    o.natW = num(it.natW, 0, 0, 1e5);
    o.natH = num(it.natH, 0, 0, 1e5);
    o.radius = num(it.radius, 0, 0, 1e5);
    if (type === 'video') {
      o.muted = bool(it.muted, true);
      o.loop = bool(it.loop, true);
      o.volume = num(it.volume, 1, 0, 1);
    }
  } else if (type === 'text') {
    Object.assign(o, {
      text: str(it.text, '', 20000),
      fontFamily: str(it.fontFamily, 'Segoe UI', 100).replace(/["'<>;{}\\]/g, ''),
      fontSize: num(it.fontSize, 64, 1, 5000),
      color: color(it.color, '#ffffff'),
      fontWeight: oneOf(String(it.fontWeight), ['100', '200', '300', '400', '500', '600', '700', '800', '900'], '700'),
      italic: bool(it.italic, false),
      align: oneOf(it.align, ['left', 'center', 'right'], 'center'),
      valign: oneOf(it.valign, ['top', 'middle', 'bottom'], 'middle'),
      lineHeight: num(it.lineHeight, 1.2, 0.5, 5),
      letterSpacing: num(it.letterSpacing, 0, -50, 200),
      strokeColor: color(it.strokeColor, '#000000'),
      strokeWidth: num(it.strokeWidth, 0, 0, 200),
      shadow: bool(it.shadow, true),
      shadowColor: color(it.shadowColor, '#000000'),
      shadowBlur: num(it.shadowBlur, 8, 0, 200),
      bgColor: color(it.bgColor, '#000000'),
      bgAlpha: num(it.bgAlpha, 0, 0, 1),
      padding: num(it.padding, 0, 0, 2000),
      radius: num(it.radius, 0, 0, 1e5),
    });
  } else if (type === 'shape') {
    Object.assign(o, {
      shape: oneOf(it.shape, ['rect', 'ellipse'], 'rect'),
      fill: color(it.fill, '#9146ff'),
      fillAlpha: num(it.fillAlpha, 1, 0, 1),
      borderColor: color(it.borderColor, '#ffffff'),
      borderWidth: num(it.borderWidth, 0, 0, 1000),
      radius: num(it.radius, 0, 0, 1e5),
    });
  } else if (type === 'web') {
    o.url = httpUrl(it.url);
    o.nonce = num(it.nonce, 0, 0, 1e15);
  }
  return o;
}

function sanitizeScene(s, uid) {
  s = s && typeof s === 'object' ? s : {};
  const st = s.stage || {}, p = s.preview || {};
  const out = {
    stage: {
      width: Math.round(num(st.width, 1920, 16, 8192)),
      height: Math.round(num(st.height, 1080, 16, 8192)),
    },
    preview: {
      visible: bool(p.visible, true),
      source: oneOf(p.source, ['twitch', 'screen', 'camera', 'none'], 'none'),
      channel: str(p.channel, '', 64).replace(/[^a-zA-Z0-9_]/g, ''),
      opacity: num(p.opacity, 1, 0, 1),
      deviceId: str(p.deviceId, '', 512),
    },
    items: [],
  };
  const seen = new Set();
  for (const raw of Array.isArray(s.items) ? s.items.slice(0, 5000) : []) {
    const it = sanitizeItem(raw, uid);
    if (it && !seen.has(it.id)) { seen.add(it.id); out.items.push(it); }
  }
  // Groups: flat (no nesting). Only keep groups that still have members.
  const used = new Set(out.items.map((i) => i.groupId).filter(Boolean));
  const gseen = new Set();
  out.groups = [];
  for (const g of Array.isArray(s.groups) ? s.groups.slice(0, 2000) : []) {
    if (!g || typeof g.id !== 'string' || !used.has(g.id) || gseen.has(g.id)) continue;
    gseen.add(g.id);
    out.groups.push({ id: g.id, name: str(g.name, 'Group', 120), collapsed: bool(g.collapsed, false) });
  }
  for (const it of out.items) if (it.groupId && !gseen.has(it.groupId)) delete it.groupId;

  // Studio sounds (soundboard). They play through the overlay, so they are heard on stream.
  out.soundMaster = num(s.soundMaster, 1, 0, 1);
  out.sounds = [];
  const sseen = new Set();
  for (const so of Array.isArray(s.sounds) ? s.sounds.slice(0, 1000) : []) {
    if (!so || typeof so !== 'object') continue;
    const id = typeof so.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(so.id) ? so.id : null;
    const src = str(so.src, '', 4000);
    if (!id || sseen.has(id) || !new RegExp(`^/media/${uid}/[a-f0-9]+\\.[a-z0-9]+$`).test(src)) continue;
    sseen.add(id);
    out.sounds.push({
      id, src, name: str(so.name, 'Sound', 120),
      volume: num(so.volume, 1, 0, 1), loop: bool(so.loop, false), muted: bool(so.muted, false),
      duration: num(so.duration, 0, 0, 1e6),
    });
  }
  return out;
}

function defaultScene(user) {
  return sanitizeScene({
    preview: { visible: true, source: user && user.login ? 'twitch' : 'none', channel: (user && user.login) || '' },
  }, user.id);
}

const scenes = new Map();
function getScene(uid) {
  let s = scenes.get(uid);
  if (!s) {
    const stored = readJson(sceneFile(uid), null);
    s = stored ? sanitizeScene(stored, uid) : defaultScene(users[uid]);
    scenes.set(uid, s);
  }
  return s;
}
function setScene(uid, scene) {
  scenes.set(uid, scene);
  writeSoon(sceneFile(uid), () => JSON.stringify(scenes.get(uid), null, 1));
}

// Remove media files no scene references any more (runs at startup, so undo within a session is safe).
// Files uploaded in the last few minutes are kept even if unused: the editor may not have saved the item yet.
function collectUserGarbage(uid, minAgeMs = 10 * 60 * 1000) {
  let dir;
  try { dir = mediaDir(uid); } catch { return; }
  if (!fs.existsSync(dir)) return;
  const sc = getScene(uid);
  const used = new Set([...sc.items, ...sc.sounds].map((i) => i.src).filter(Boolean).map((s) => s.split('/').pop()));
  for (const f of fs.readdirSync(dir)) {
    if (used.has(f) || f.endsWith('.part')) continue;
    const file = path.join(dir, f);
    try { if (Date.now() - fs.statSync(file).mtimeMs >= minAgeMs) fs.unlinkSync(file); } catch { /* ignore */ }
  }
}
function collectGarbageMedia() {
  for (const uid of Object.keys(users)) collectUserGarbage(uid, 0);
}

// ---------------------------------------------------------------- live updates (Server-Sent Events)
const streams = new Map(); // uid -> Set<{res, kind}>
function openStream(req, res, uid, kind) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  const entry = { res, kind };
  if (!streams.has(uid)) streams.set(uid, new Set());
  streams.get(uid).add(entry);
  if (kind === 'overlay') notifyOverlayCount(uid);
  req.on('close', () => {
    streams.get(uid)?.delete(entry);
    if (kind === 'overlay') notifyOverlayCount(uid);
  });
  return entry;
}
// Editors show whether an OBS overlay is listening (that's where Studio sounds are heard).
function notifyOverlayCount(uid) {
  let n = 0;
  for (const e of streams.get(uid) || []) if (e.kind === 'overlay') n++;
  const msg = sse({ type: 'overlays', count: n });
  for (const e of streams.get(uid) || []) if (e.kind === 'editor') e.res.write(msg);
}

// Playback state of Studio sounds. Kept in memory only: a server restart stops everything.
const soundStates = new Map(); // uid -> Map(soundId -> { playing, time, at })
function soundSnapshot(uid) {
  const out = {};
  const sounds = new Map(getScene(uid).sounds.map((s) => [s.id, s]));
  for (const [id, st] of soundStates.get(uid) || []) {
    const so = sounds.get(id);
    if (!so) continue;
    let time = st.time, playing = st.playing;
    if (playing) {
      time += (Date.now() - st.at) / 1000;
      if (so.duration) {
        if (so.loop) time %= so.duration;
        else if (time >= so.duration) { playing = false; time = 0; }
      }
    }
    out[id] = { playing, time };
  }
  return out;
}
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
function broadcast(uid, obj) {
  const set = streams.get(uid);
  if (!set) return;
  const msg = sse(obj);
  for (const e of set) e.res.write(msg);
}
setInterval(() => {
  for (const set of streams.values()) for (const e of set) e.res.write(': ping\n\n');
}, 20000).unref();

// ---------------------------------------------------------------- http helpers
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function cookie(name, value, maxAgeSec) {
  return `${name}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secureCookies ? '; Secure' : ''}`;
}
function sendJson(res, status, obj) {
  if (res.headersSent) return;
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function redirect(res, to, headers = {}) {
  res.writeHead(302, { Location: to, ...headers });
  res.end();
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(Object.assign(new Error('Payload too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
async function readJsonBody(req, limit = 8 * 1024 * 1024) {
  const buf = await readBody(req, limit);
  try { return JSON.parse(buf.toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

function serveFile(req, res, file, { cache = 'no-cache', headers = {} } = {}) {
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    const base = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Accept-Ranges': 'bytes',
      'Cache-Control': cache,
      'X-Content-Type-Options': 'nosniff',
      ...headers,
    };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] !== '' || m[2] !== '')) {
      let start, end;
      if (m[1] === '') { start = Math.max(0, st.size - Number(m[2])); end = st.size - 1; }
      else { start = Number(m[1]); end = m[2] === '' ? st.size - 1 : Math.min(Number(m[2]), st.size - 1); }
      if (start >= st.size || end < start) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
        res.end();
        return;
      }
      res.writeHead(206, { ...base, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      if (req.method === 'HEAD') { res.end(); return; }
      fs.createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...base, 'Content-Length': st.size });
    if (req.method === 'HEAD') { res.end(); return; }
    fs.createReadStream(file).pipe(res);
  });
}

const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function currentUser(req) {
  const sid = parseCookies(req).sc_sid;
  const s = sid && sessions[sid];
  if (!s || Date.now() - s.created > SESSION_TTL) return null;
  const u = users[s.uid];
  return u && isAllowed(u) ? u : null;
}
// With ALLOWED_TWITCH_LOGINS set, only those channels can use this server (also ends sessions of removed ones).
function isAllowed(u) {
  if (u.provider !== 'twitch') return true;
  return !cfg.allowedLogins.length || cfg.allowedLogins.includes(String(u.login || '').toLowerCase());
}
function mediaUsage(uid) {
  let total = 0;
  try { for (const f of fs.readdirSync(mediaDir(uid))) total += fs.statSync(path.join(mediaDir(uid), f)).size; } catch { /* no media yet */ }
  return total;
}
function startSession(res, user, extraCookies = []) {
  const sid = newKey(32);
  sessions[sid] = { uid: user.id, created: Date.now() };
  saveSessions();
  return [cookie('sc_sid', sid, SESSION_TTL / 1000), ...extraCookies];
}
const publicUser = (u) => ({
  id: u.id, login: u.login || '', displayName: u.displayName || u.login || 'Streamer',
  avatar: u.avatar || '', provider: u.provider, overlayKey: u.overlayKey,
});

// ---------------------------------------------------------------- media upload
function handleUpload(req, res, user) {
  let name = 'file';
  try { name = decodeURIComponent(String(req.headers['x-filename'] || 'file')); } catch { /* keep default */ }
  const ext = path.extname(name).toLowerCase().slice(1);
  const kind = MEDIA_EXT[ext];
  if (!kind) return sendJson(res, 415, { error: `Unsupported file type ".${ext}". Use images, GIFs, videos or sound files.` });
  const MB = 1024 * 1024;
  // Per-user storage quota. If it's full, first clear out files nothing uses any more.
  const incoming = Number(req.headers['content-length'] || 0);
  let used = mediaUsage(user.id);
  if (used + incoming > cfg.maxStorageMB * MB) { collectUserGarbage(user.id); used = mediaUsage(user.id); }
  const room = cfg.maxStorageMB * MB - used;
  if (incoming > room) {
    return sendJson(res, 413, { error: `Not enough storage left (${Math.round(used / MB)} of ${cfg.maxStorageMB} MB used). Delete some media first.` });
  }
  const limit = Math.min(cfg.maxUploadMB * MB, room);
  if (incoming > cfg.maxUploadMB * MB) return sendJson(res, 413, { error: `File is larger than ${cfg.maxUploadMB} MB` });

  const dir = mediaDir(user.id);
  fs.mkdirSync(dir, { recursive: true });
  const file = `${crypto.randomBytes(12).toString('hex')}.${ext}`;
  const dest = path.join(dir, file);
  const tmp = dest + '.part';
  const out = fs.createWriteStream(tmp);
  let size = 0, failed = false;
  const fail = (status, msg) => {
    if (failed) return;
    failed = true;
    req.unpipe(out);
    out.destroy();
    fs.unlink(tmp, () => {});
    sendJson(res, status, { error: msg });
  };
  req.on('data', (c) => { size += c.length; if (size > limit) { fail(413, `File is larger than ${cfg.maxUploadMB} MB`); req.destroy(); } });
  req.on('aborted', () => fail(400, 'Upload aborted'));
  out.on('error', () => fail(500, 'Could not write file'));
  out.on('finish', () => {
    if (failed) return;
    if (size === 0) { fs.unlink(tmp, () => {}); return sendJson(res, 400, { error: 'Empty file' }); }
    fs.rename(tmp, dest, (err) => {
      if (err) return sendJson(res, 500, { error: 'Could not save file' });
      sendJson(res, 200, { src: `/media/${user.id}/${file}`, kind, name });
    });
  });
  req.pipe(out);
}

// ---------------------------------------------------------------- twitch oauth
async function twitchCallback(req, res, url) {
  const cookies = parseCookies(req);
  const state = url.searchParams.get('state');
  const clearState = cookie('sc_state', '', 0);
  if (url.searchParams.get('error')) {
    return redirect(res, '/login?error=' + encodeURIComponent(url.searchParams.get('error_description') || 'Login cancelled'), { 'Set-Cookie': clearState });
  }
  if (!state || !cookies.sc_state || !safeEqual(state, cookies.sc_state)) {
    return redirect(res, '/login?error=' + encodeURIComponent('Login expired, please try again'), { 'Set-Cookie': clearState });
  }
  const code = url.searchParams.get('code');
  try {
    const tokenRes = await fetch('https://id.twitch.tv/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cfg.twitchClientId,
        client_secret: cfg.twitchClientSecret,
        code,
        grant_type: 'authorization_code',
        redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`,
      }),
    });
    const token = await tokenRes.json();
    if (!tokenRes.ok || !token.access_token) throw new Error(token.message || 'Token exchange failed');
    const userRes = await fetch('https://api.twitch.tv/helix/users', {
      headers: { Authorization: `Bearer ${token.access_token}`, 'Client-Id': cfg.twitchClientId },
    });
    const data = await userRes.json();
    const tw = data && data.data && data.data[0];
    if (!userRes.ok || !tw) throw new Error('Could not read Twitch profile');
    // Revoke the token: we only needed it to read the profile once.
    fetch('https://id.twitch.tv/oauth2/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg.twitchClientId, token: token.access_token }),
    }).catch(() => {});
    if (!isAllowed({ provider: 'twitch', login: tw.login })) {
      console.log(`Refused login from Twitch user "${tw.login}" (not in ALLOWED_TWITCH_LOGINS)`);
      return redirect(res, '/login?error=' + encodeURIComponent(`This StreamCanvas is private: the Twitch account "${tw.login}" isn't on its allowed list.`), { 'Set-Cookie': clearState });
    }
    const user = upsertUser(`tw_${tw.id}`, {
      provider: 'twitch', login: tw.login, displayName: tw.display_name, avatar: tw.profile_image_url,
    });
    redirect(res, '/editor', { 'Set-Cookie': startSession(res, user, [clearState]) });
  } catch (e) {
    console.error('Twitch login failed:', e.message);
    redirect(res, '/login?error=' + encodeURIComponent('Twitch login failed: ' + e.message), { 'Set-Cookie': clearState });
  }
}

// ---------------------------------------------------------------- router
async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const method = req.method;

  // Keep login on one host so cookies and the OAuth redirect match.
  if (['/', '/login', '/editor', '/auth/twitch'].includes(p) && req.headers.host !== baseHost && isLoopback(req)) {
    return redirect(res, cfg.baseUrl + p + url.search);
  }

  // ---- pages
  if (p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; } // Render health check
  if (p === '/') return redirect(res, currentUser(req) ? '/editor' : '/login');
  if (p === '/login') return serveFile(req, res, path.join(PUBLIC_DIR, 'login.html'));
  if (p === '/editor') {
    if (!currentUser(req)) return redirect(res, '/login');
    return serveFile(req, res, path.join(PUBLIC_DIR, 'editor.html'));
  }
  if (/^\/overlay\/[A-Za-z0-9_-]+\/?$/.test(p)) return serveFile(req, res, path.join(PUBLIC_DIR, 'overlay.html'));

  // ---- auth
  if (p === '/auth/options' && method === 'GET') {
    return sendJson(res, 200, {
      twitch: twitchEnabled,
      local: cfg.allowLocalLogin && isLoopback(req),
      redirectUri: `${cfg.baseUrl}/auth/twitch/callback`,
    });
  }
  if (p === '/auth/twitch' && method === 'GET') {
    if (!twitchEnabled) return redirect(res, '/login?error=' + encodeURIComponent('Twitch login is not configured yet (see config.json)'));
    const state = newKey(24);
    const q = new URLSearchParams({
      client_id: cfg.twitchClientId,
      redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`,
      response_type: 'code',
      scope: '',
      state,
    });
    return redirect(res, `https://id.twitch.tv/oauth2/authorize?${q}`, { 'Set-Cookie': cookie('sc_state', state, 600) });
  }
  if (p === '/auth/twitch/callback' && method === 'GET') return twitchCallback(req, res, url);
  if (p === '/auth/local' && method === 'POST') {
    if (!cfg.allowLocalLogin || !isLoopback(req)) return sendJson(res, 403, { error: 'Local login is only allowed from this computer' });
    const user = upsertUser('local', { provider: 'local', displayName: 'Local streamer' });
    res.setHeader('Set-Cookie', startSession(res, user));
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/auth/logout' && method === 'POST') {
    const sid = parseCookies(req).sc_sid;
    if (sid && sessions[sid]) { delete sessions[sid]; saveSessions(); }
    res.setHeader('Set-Cookie', cookie('sc_sid', '', 0));
    return sendJson(res, 200, { ok: true });
  }

  // ---- public overlay API
  let m = /^\/api\/overlay\/([A-Za-z0-9_-]+)\/events$/.exec(p);
  if (m && method === 'GET') {
    const user = userByOverlayKey(m[1]);
    if (!user) return sendJson(res, 404, { error: 'Unknown overlay' });
    const entry = openStream(req, res, user.id, 'overlay');
    entry.res.write(sse({ type: 'scene', scene: getScene(user.id) }));
    entry.res.write(sse({ type: 'sounds', states: soundSnapshot(user.id) }));
    return;
  }

  // ---- media files (public: names are random and unguessable)
  m = /^\/media\/([a-z0-9_]+)\/([a-f0-9]+\.[a-z0-9]+)$/i.exec(p);
  if (m && (method === 'GET' || method === 'HEAD')) {
    return serveFile(req, res, path.join(USERS_DIR, m[1], 'media', m[2]), {
      cache: 'public, max-age=31536000, immutable',
      headers: { 'Content-Security-Policy': "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'", 'Access-Control-Allow-Origin': '*' },
    });
  }

  // ---- authenticated API
  if (p.startsWith('/api/')) {
    const user = currentUser(req);
    if (!user) return sendJson(res, 401, { error: 'Not logged in' });

    if (p === '/api/me' && method === 'GET') return sendJson(res, 200, publicUser(user));
    if (p === '/api/scene' && method === 'GET') return sendJson(res, 200, { scene: getScene(user.id) });
    if (p === '/api/scene' && method === 'PUT') {
      const body = await readJsonBody(req);
      const scene = sanitizeScene(body.scene, user.id);
      setScene(user.id, scene);
      broadcast(user.id, { type: 'scene', scene, origin: String(body.clientId || '').slice(0, 64) });
      return sendJson(res, 200, { ok: true, items: scene.items.length });
    }
    if (p === '/api/media' && method === 'POST') return handleUpload(req, res, user);
    if (p === '/api/events' && method === 'GET') {
      const entry = openStream(req, res, user.id, 'editor');
      entry.res.write(sse({ type: 'sounds', states: soundSnapshot(user.id) }));
      notifyOverlayCount(user.id);
      return;
    }
    // Studio transport: play / pause / stop / seek one sound, or stop them all.
    if (p === '/api/sound' && method === 'POST') {
      const b = await readJsonBody(req, 64 * 1024);
      if (!soundStates.has(user.id)) soundStates.set(user.id, new Map());
      const map = soundStates.get(user.id);
      const all = b.action === 'stopall';
      const ids = all ? getScene(user.id).sounds.map((s) => s.id) : [String(b.id || '')];
      for (const id of ids) {
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id)) continue;
        const playing = b.action === 'play' || (b.action === 'seek' && b.playing === true);
        const time = all || b.action === 'stop' ? 0 : num(b.time, 0, 0, 1e6);
        map.set(id, { playing, time, at: Date.now() });
        broadcast(user.id, { type: 'sound', id, playing, time, origin: String(b.clientId || '').slice(0, 64) });
      }
      return sendJson(res, 200, { ok: true });
    }
    if (p === '/api/overlay-key' && method === 'POST') {
      user.overlayKey = newKey();
      saveUsers();
      for (const e of streams.get(user.id) || []) if (e.kind === 'overlay') e.res.end();
      return sendJson(res, 200, { overlayKey: user.overlayKey });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  // ---- static assets
  if (method === 'GET' || method === 'HEAD') {
    const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(p)));
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
    return serveFile(req, res, file);
  }
  res.writeHead(405); res.end();
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!e.status) console.error(e);
    sendJson(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  });
});

fs.mkdirSync(USERS_DIR, { recursive: true });
collectGarbageMedia();
server.listen(cfg.port, cfg.host, () => {
  console.log('');
  console.log('  StreamCanvas is running');
  console.log(`  Editor:  ${cfg.baseUrl}`);
  console.log(`  Data:    ${DATA_DIR}`);
  console.log(`  Twitch login: ${twitchEnabled ? 'enabled' : 'not configured (set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)'}`);
  console.log(`  Allowed: ${cfg.allowedLogins.length ? cfg.allowedLogins.join(', ') : 'any Twitch account'}`);
  if (cfg.onRender && !process.env.DATA_DIR) {
    console.warn('  WARNING: DATA_DIR is not set. On Render, layouts and uploads are wiped on every deploy unless');
    console.warn('           DATA_DIR points at a persistent disk (for example /var/data).');
  }
  console.log('');
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is already in use. Set "port" in config.json.` : e);
  process.exit(1);
});
