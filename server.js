'use strict';
/*
 * Horizyx — universal stream overlay editor.
 * Zero dependencies: plain Node.js (18+) http server.
 *
 *   /eventsub         Twitch EventSub webhook (channel points, follows)
 *
 *   /login            login page (Twitch OAuth or local account)
 *   /editor           the canvas editor
 *   /overlay/<key>    the overlay page you add to OBS as a Browser Source
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('node:os');
const { pipeline } = require('node:stream/promises');
const crypto = require('crypto');
const { acceptUpgrade, rejectUpgrade } = require('./lib/ws');
const { createTwitch } = require('./lib/twitch');
const ScenePatch = require('./public/js/patch');
const Scenes = require('./lib/scenes');
const Backups = require('./lib/backups');
const Zip = require('./lib/zip');
const Perms = require('./lib/perms');
const Landing = require('./lib/landing');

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
    // Admins approve or decline canvas requests (and always have a canvas themselves).
    adminLogins: list(env.ADMIN_TWITCH_LOGINS || file.adminTwitchLogins),
    // Optional: Twitch logins that get a canvas right away, without requesting one.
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
// The app can live under a path, e.g. BASE_URL=https://lykai.dev/horizyx: then lykai.dev itself shows the landing page.
const basePath = new URL(cfg.baseUrl).pathname.replace(/\/+$/, '');
const PAGE_ROUTES = ['/login', '/editor', '/apply', '/admin'];
const secureCookies = cfg.baseUrl.startsWith('https://');
const twitch = createTwitch({ clientId: cfg.twitchClientId, clientSecret: cfg.twitchClientSecret, chatUrl: process.env.TWITCH_CHAT_URL });
// Twitch only delivers EventSub webhooks to a public https address on port 443 (Render is fine, localhost is not).
const eventSubPossible = twitchEnabled && secureCookies && !/:\d+$/.test(new URL(cfg.baseUrl).host);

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
// Accounts created before access requests existed already had a canvas: keep it.
for (const u of Object.values(users)) {
  if (!u.status) u.status = 'approved';
  if (!Array.isArray(u.mods)) u.mods = [];
}

const newKey = (bytes = 18) => crypto.randomBytes(bytes).toString('base64url');
// Secret Twitch signs EventSub webhooks with. Created once and kept on the data disk.
const SECRETS_FILE = path.join(DATA_DIR, 'secrets.json');
const secrets = readJson(SECRETS_FILE, {});
if (!secrets.eventSub) { secrets.eventSub = crypto.randomBytes(24).toString('hex'); fs.mkdirSync(DATA_DIR, { recursive: true }); atomicWrite(SECRETS_FILE, JSON.stringify(secrets)); }
// Signs the cookie that says which Twitch viewer is on a bauble tree page.
if (!secrets.viewer) { secrets.viewer = crypto.randomBytes(24).toString('hex'); fs.mkdirSync(DATA_DIR, { recursive: true }); atomicWrite(SECRETS_FILE, JSON.stringify(secrets)); }
function safeEqual(a, b) {
  const A = Buffer.from(String(a)), B = Buffer.from(String(b));
  return A.length === B.length && crypto.timingSafeEqual(A, B);
}

function upsertUser(id, fields) {
  const u = users[id] || { id, overlayKey: newKey(), created: Date.now(), status: 'none', mods: [] };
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
  const type = oneOf(it.type, ['image', 'video', 'text', 'shape', 'web', 'widget', 'draw'], null);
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
  if (it.pinned === true) o.pinned = true; // pinned to top: always above everything else
  // Motion effects (only animate in the overlay, and in the editor while "Preview effects" is on).
  o.fx = oneOf(it.fx, FX_KINDS, 'none');
  o.fxSpeed = num(it.fxSpeed, 1, 0.1, 10);
  o.fxSolo = bool(it.fxSolo, false); // in a group: move on its own instead of with the group
  // DVD bounce corner hit: the built-in sparks, your own "DVD corner hit" triggers, both, or nothing.
  o.cornerLuck = oneOf(it.cornerLuck, ['real', 'some', 'often'], 'some'); // how often it heads for a corner by itself
  o.cornerMode = oneOf(it.cornerMode, ['both', 'sparks', 'trigger', 'none'], it.fxCorner === false ? 'trigger' : 'both');
  o.fxHue = bool(it.fxHue, true); // plain DVD bounce: new colour on every bounce
  // How it comes in and goes out when something shows or hides it.
  o.showIn = oneOf(it.showIn, SHOW_KINDS, 'none');
  o.showOut = oneOf(it.showOut, SHOW_KINDS, 'none');
  o.showTime = num(it.showTime, 0.6, 0.1, 5);
  o.glide = Math.round(num(it.glide, 0, 0, 10000)); // ms: slide to a new position instead of jumping (set by "Move to zone")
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
      o.playing = bool(it.playing, true);              // false = stopped (paused at the start)
      o.playToken = num(it.playToken, 0, 0, 1e15);     // changes on "Play": restart from the beginning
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
  } else if (type === 'draw') {
    // Freehand drawing: strokes as point lists in the drawing's own pixels (natW × natH), scaled with the item.
    o.natW = num(it.natW, o.w, 1, 1e6);
    o.natH = num(it.natH, o.h, 1, 1e6);
    o.strokes = [];
    let budget = 60000;
    for (const st of Array.isArray(it.strokes) ? it.strokes.slice(0, 1000) : []) {
      if (!st || !Array.isArray(st.p) || budget <= 0) continue;
      const p = st.p.slice(0, Math.min(8000, budget)).map((v) => Math.round(num(v, 0, -1e6, 1e6) * 10) / 10);
      if (p.length % 2) p.pop();
      if (!p.length) continue;
      budget -= p.length;
      o.strokes.push({ c: color(st.c, '#ff4fa3'), w: num(st.w, 6, 0.5, 400), o: num(st.o, 1, 0.05, 1), p });
    }
  } else if (type === 'widget') {
    // Built-in widgets fed live from Twitch: chat box, alerts, shoutouts, goal bar.
    const w = oneOf(it.widget, WIDGET_KINDS, 'chat');
    Object.assign(o, {
      widget: w,
      fontFamily: str(it.fontFamily, 'Segoe UI', 100).replace(/["'<>;{}\\]/g, ''),
      fontSize: num(it.fontSize, w === 'chat' ? 26 : 40, 6, 1000),
      color: color(it.color, '#ffffff'), accent: color(it.accent, '#9146ff'),
      bgColor: color(it.bgColor, '#0e0e14'), bgAlpha: num(it.bgAlpha, w === 'chat' ? 0.45 : 0.85, 0, 1),
      radius: num(it.radius, 16, 0, 1e4),
    });
    if (w === 'chat') {
      Object.assign(o, {
        maxLines: Math.round(num(it.maxLines, 12, 1, 60)), fadeAfter: num(it.fadeAfter, 0, 0, 3600),
        hideCommands: bool(it.hideCommands, true), showEmotes: bool(it.showEmotes, true),
        hideUsers: str(it.hideUsers, 'nightbot, streamelements, streamlabs, moobot, fossabot, wizebot', 500),
      });
    } else if (w === 'alerts') {
      const t = (k, d) => str(it[k], d, 200);
      Object.assign(o, {
        duration: num(it.duration, 6, 1, 120),
        aFollow: bool(it.aFollow, true), aSub: bool(it.aSub, true), aGift: bool(it.aGift, true),
        aRaid: bool(it.aRaid, true), aCheer: bool(it.aCheer, true), aRedeem: bool(it.aRedeem, false),
        tFollow: t('tFollow', '{name} just followed!'), tSub: t('tSub', '{name} just subscribed!'),
        tGift: t('tGift', '{name} gifted {amount} subs!'), tRaid: t('tRaid', '{name} is raiding with {amount} viewers!'),
        tCheer: t('tCheer', '{name} cheered {amount} bits!'), tRedeem: t('tRedeem', '{name} redeemed {reward}'),
        picPos: oneOf(it.picPos, ['above', 'left'], 'above'), picSize: Math.round(num(it.picSize, 240, 20, 2000)),
        anim: oneOf(it.anim, ['pop', 'slide', 'bounce', 'fade'], 'pop'),
        looks: sanitizeLooks(it.looks, uid),
      });
    } else if (w === 'shoutout') {
      Object.assign(o, {
        command: str(it.command, '!so', 30).trim().toLowerCase() || '!so', duration: num(it.duration, 12, 2, 120),
        soTitle: str(it.soTitle, 'Go follow {name}!', 200), soText: str(it.soText, 'Last seen playing {game}', 200),
      });
    } else if (w === 'tree') {
      // Bauble tree: spots (0..1 of the widget's box) where viewers can hang one of the preset baubles.
      const id = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(v);
      const r4 = (v) => Math.round(v * 10000) / 10000;
      const spots = [], sseen = new Set();
      for (const sp of Array.isArray(it.spots) ? it.spots.slice(0, 300) : []) {
        if (!sp || !id(sp.id) || sseen.has(sp.id)) continue;
        sseen.add(sp.id);
        spots.push({ id: sp.id, x: r4(num(sp.x, 0.5, 0, 1)), y: r4(num(sp.y, 0.5, 0, 1)), ...(sp.mod === true ? { mod: true } : {}) }); // mod: reserved for moderators
      }
      // A bauble is a picture (src) or a group copied from the canvas (art).
      const baubles = [], bseen = new Set();
      for (const b of Array.isArray(it.baubles) ? it.baubles.slice(0, 60) : []) {
        if (!b || !id(b.id) || bseen.has(b.id)) continue;
        const src = treeMedia(b.src, uid), art = !src && baubleArt(b.art, uid);
        if (!src && !art) continue;
        bseen.add(b.id);
        baubles.push(src ? { id: b.id, src } : { id: b.id, art, name: str(b.name, '', 60) });
      }
      Object.assign(o, {
        treeSrc: treeMedia(it.treeSrc, uid), spots, baubles, baubleSize: num(it.baubleSize, 0.1, 0.02, 0.4),
        bitsPerToken: Math.round(num(it.bitsPerToken, 500, 1, 1e6)), giftsPerToken: Math.round(num(it.giftsPerToken, 5, 0, 1000)), open: bool(it.open, true),
        ownLayer: bool(it.ownLayer, true), // shown only by the tree's own overlay link (behind the streamer in OBS)
        command: (str(it.command, '!tree', 30).trim().toLowerCase().split(/\s/)[0]) || '!tree',
        msgToken: str(it.msgToken, TREE_MSG.token, 300), msgPlaced: str(it.msgPlaced, TREE_MSG.placed, 300),
      });
    } else if (w === 'music') {
      Object.assign(o, { showArt: bool(it.showArt, true), showArtist: bool(it.showArtist, true), hidePaused: bool(it.hidePaused, true), browser: bool(it.browser, false) });
    } else if (w === 'poll') {
      Object.assign(o, {
        showPolls: bool(it.showPolls, true), showPredictions: bool(it.showPredictions, true), showCounts: bool(it.showCounts, true),
        duration: num(it.duration, 15, 2, 600), keepLocked: bool(it.keepLocked, false),
      });
    } else if (w === 'timer') {
      // Times are wall-clock milliseconds, so the editor and OBS show the same moment.
      const dur = num(it.durationSec, 300, 1, 864000);
      Object.assign(o, {
        timerMode: oneOf(it.timerMode, ['countdown', 'until', 'countup', 'uptime', 'subathon'], 'countdown'),
        label: str(it.label, 'Starting in', 80), doneText: str(it.doneText, 'Starting now!', 80),
        durationSec: dur, remainingSec: num(it.remainingSec, dur, 0, 1e7),
        running: bool(it.running, false), endsAt: num(it.endsAt, 0, 0, 1e15),
        startedAt: num(it.startedAt, 0, 0, 1e15), elapsedSec: num(it.elapsedSec, 0, 0, 1e9),
        untilTime: /^([01]\d|2[0-3]):[0-5]\d$/.test(it.untilTime || '') ? it.untilTime : '20:00',
        hideWhenDone: bool(it.hideWhenDone, false),
        addSub: num(it.addSub, 60, 0, 86400), addGift: num(it.addGift, 60, 0, 86400),
        addBits: num(it.addBits, 10, 0, 86400), addFollow: num(it.addFollow, 0, 0, 86400), maxSec: num(it.maxSec, 0, 0, 1e7),
      });
    } else if (w === 'goal') {
      Object.assign(o, {
        goalKind: oneOf(it.goalKind, ['follows', 'subs', 'bits', 'manual'], 'follows'),
        goalLabel: str(it.goalLabel, 'Follower goal', 80),
        current: Math.round(num(it.current, 0, 0, 1e9)), target: Math.round(num(it.target, 50, 1, 1e9)),
      });
    }
  }
  return o;
}

// Alert looks: picture, sound, text and length per kind. One plain look per kind (min 0, no reward), and any number
// of special ones: from an amount (bits, gifts, raid viewers, sub months) or for one channel point reward.
const ALERT_KINDS = ['follow', 'sub', 'gift', 'raid', 'cheer', 'redeem'];
function sanitizeLooks(list, uid) {
  const out = [], seen = new Set();
  const media = (v, kinds) => {
    const src = str(v, '', 4000), kind = MEDIA_EXT[src.split(/[?#]/)[0].split('.').pop().toLowerCase()];
    if (new RegExp(`^/media/${uid}/[a-f0-9]+\\.[a-z0-9]+$`).test(src)) return kinds.includes(kind) ? src : '';
    return kinds.includes('image') ? httpUrl(src) : '';
  };
  for (const l of Array.isArray(list) ? list.slice(0, 60) : []) {
    if (!l || typeof l !== 'object' || !ALERT_KINDS.includes(l.kind)) continue;
    const special = l.special === true && l.kind !== 'follow';
    const id = typeof l.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(l.id) ? l.id : newKey(6);
    if (seen.has(id) || (!special && out.some((x) => x.kind === l.kind && !x.special))) continue;
    seen.add(id);
    out.push({
      id, kind: l.kind, special, min: special && l.kind !== 'redeem' ? Math.round(num(l.min, 1, 1, 1e7)) : 0,
      reward: special && l.kind === 'redeem' ? str(l.reward, '', 100).trim() : '', text: special ? str(l.text, '', 200) : '',
      img: media(l.img, ['image', 'video']), snd: media(l.snd, ['audio']), vol: num(l.vol, 1, 0, 1), secs: num(l.secs, 0, 0, 120),
    });
  }
  return out;
}
// Every uploaded file a canvas points to: items, Studio sounds and alert looks. fn(src) returns what to store instead.
// A picture for the bauble tree: one of this canvas's uploads, or a web address (emotes).
function treeMedia(v, uid) {
  const src = str(v, '', 4000);
  if (src.startsWith('/media/' + uid + '/') && /^\/media\/[a-z0-9_]+\/[a-f0-9]+\.[a-z0-9]+$/i.test(src)) return MEDIA_EXT[src.split('.').pop().toLowerCase()] === 'image' ? src : '';
  return /^https:\/\//i.test(src) ? httpUrl(src) : '';
}
// A group copied as a bauble: only known layer kinds and plain values (the pages build the SVG from these).
function baubleArt(a, uid) {
  if (!a || typeof a !== 'object' || !Array.isArray(a.layers)) return null;
  const w = num(a.w, 0, 1, 1e5), h = num(a.h, 0, 1, 1e5);
  const r1 = (v) => Math.round(v * 100) / 100;
  const layers = [];
  let budget = 20000;
  for (const l of a.layers.slice(0, 40)) {
    if (!l || typeof l !== 'object' || !['image', 'shape', 'text', 'draw'].includes(l.t)) continue;
    const o = { t: l.t, x: r1(num(l.x, 0, -1e5, 1e5)), y: r1(num(l.y, 0, -1e5, 1e5)), w: r1(num(l.w, 1, 0.01, 1e5)), h: r1(num(l.h, 1, 0.01, 1e5)),
      rot: r1(num(l.rot, 0, -3600, 3600)), o: num(l.o, 1, 0, 1), fx: l.fx === true, fy: l.fy === true };
    if (l.t === 'image') {
      o.src = treeMedia(l.src, uid);
      if (!o.src) continue;
      o.fit = oneOf(l.fit, ['fill', 'contain', 'cover'], 'fill');
      o.r = num(l.r, 0, 0, 1e5);
    } else if (l.t === 'shape') {
      Object.assign(o, { shape: oneOf(l.shape, ['rect', 'ellipse'], 'rect'), fill: color(l.fill, '#9146ff'), fa: num(l.fa, 1, 0, 1),
        bc: color(l.bc, '#ffffff'), bw: num(l.bw, 0, 0, 1000), r: num(l.r, 0, 0, 1e5) });
    } else if (l.t === 'text') {
      Object.assign(o, { text: str(l.text, '', 500), font: str(l.font, 'Segoe UI', 100).replace(/["'<>;{}\\]/g, ''), fs: num(l.fs, 64, 1, 5000),
        color: color(l.color, '#ffffff'), fw: oneOf(String(l.fw), ['100', '200', '300', '400', '500', '600', '700', '800', '900'], '700'), it: l.it === true,
        al: oneOf(l.al, ['left', 'center', 'right'], 'center'), va: oneOf(l.va, ['top', 'middle', 'bottom'], 'middle'), lh: num(l.lh, 1.2, 0.5, 5),
        ls: num(l.ls, 0, -50, 200), sc: color(l.sc, '#000000'), sw: num(l.sw, 0, 0, 200), sh: l.sh === true, shc: color(l.shc, '#000000'),
        sb: num(l.sb, 8, 0, 200), bg: color(l.bg, '#000000'), ba: num(l.ba, 0, 0, 1), pad: num(l.pad, 0, 0, 2000), r: num(l.r, 0, 0, 1e5) });
    } else {
      o.nw = num(l.nw, o.w, 1, 1e6);
      o.nh = num(l.nh, o.h, 1, 1e6);
      o.strokes = [];
      for (const st of Array.isArray(l.strokes) ? l.strokes.slice(0, 300) : []) {
        if (!st || !Array.isArray(st.p) || budget <= 0) continue;
        const p = st.p.slice(0, budget).map((v) => r1(num(v, 0, -1e6, 1e6)));
        if (p.length % 2) p.pop();
        if (!p.length) continue;
        budget -= p.length;
        o.strokes.push({ c: color(st.c, '#ff4fa3'), w: num(st.w, 6, 0.5, 400), o: num(st.o, 1, 0.05, 1), p });
      }
    }
    layers.push(o);
  }
  return layers.length ? { w, h, layers } : null;
}
const TREE_MSG = {
  token: '@{name} you got {tokens} bauble token! Hang it on the tree: {link}',
  placed: '{name} hung a bauble on the tree!',
};
function eachMedia(sc, fn) {
  for (const x of [...(sc.items || []), ...(Array.isArray(sc.sounds) ? sc.sounds : [])]) {
    if (!x || typeof x !== 'object') continue;
    if (typeof x.src === 'string') x.src = fn(x.src, x.name);
    for (const l of Array.isArray(x.looks) ? x.looks : []) for (const k of ['img', 'snd']) if (l && typeof l[k] === 'string' && l[k]) l[k] = fn(l[k], '');
    if (typeof x.treeSrc === 'string' && x.treeSrc) x.treeSrc = fn(x.treeSrc, '');
    for (const b of Array.isArray(x.baubles) ? x.baubles : []) {
      if (b && typeof b.src === 'string' && b.src) b.src = fn(b.src, '');
      for (const l of (b && b.art && Array.isArray(b.art.layers)) ? b.art.layers : []) if (l && typeof l.src === 'string' && l.src) l.src = fn(l.src, '');
    }
  }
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
  // Pinned items stay on top, whoever adds or moves what. A group is pinned as a whole.
  const pinnedGroups = new Set(out.items.filter((i) => i.pinned && i.groupId).map((i) => i.groupId));
  for (const it of out.items) if (it.groupId && pinnedGroups.has(it.groupId)) it.pinned = true;
  if (out.items.some((i) => i.pinned)) out.items = [...out.items.filter((i) => !i.pinned), ...out.items.filter((i) => i.pinned)];

  // Zones: labelled areas of the canvas for organising (their frame never shows on stream). A zone can be its own OBS
  // overlay: what is in it then shows there instead of in the main overlay. The "inbox" zone
  // receives every newly imported or created item. Canvases from before zones existed get one next to the stream.
  const rawZones = Array.isArray(s.zones) ? s.zones : s.zones === undefined ? [defaultInbox(out.stage)] : [];
  out.zones = [];
  const zseen = new Set();
  let inboxSeen = false;
  for (const z of rawZones.slice(0, 200)) {
    if (!z || typeof z !== 'object') continue;
    const id = typeof z.id === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(z.id) ? z.id : newKey(8);
    if (zseen.has(id)) continue;
    zseen.add(id);
    const inbox = bool(z.inbox, false) && !inboxSeen;
    if (inbox) inboxSeen = true;
    // The tree's zone: what is in it goes on the same overlay as that bauble tree.
    const tree = !inbox && typeof z.tree === 'string' && out.items.some((it) => it.id === z.tree && it.widget === 'tree') ? z.tree : '';
    out.zones.push({
      id, name: str(z.name, 'Zone', 60) || 'Zone',
      x: num(z.x, 0), y: num(z.y, 0), w: num(z.w, 800, 50, 1e6), h: num(z.h, 600, 50, 1e6),
      color: color(z.color, '#4fa3ff'), inbox, catchDrops: bool(z.catchDrops, true), carry: bool(z.carry, true),
      locked: bool(z.locked, false), // locked zones can't be moved or resized
      ...(tree ? { tree } : {}),
      overlay: bool(z.overlay, false) && !inbox && !tree, // its own OBS overlay (?zone=<id>); never the New media zone
    });
  }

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

  // Triggers: Twitch events (chat commands, channel points, cheers, subs…) that play sounds or show things on stream.
  const idOk = (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(v);
  out.triggers = [];
  const tseen = new Set();
  for (const t of Array.isArray(s.triggers) ? s.triggers.slice(0, 200) : []) {
    if (!t || typeof t !== 'object' || !idOk(t.id) || tseen.has(t.id)) continue;
    tseen.add(t.id);
    const actions = [];
    for (const a of Array.isArray(t.actions) ? t.actions.slice(0, 10) : []) {
      if (!a || typeof a !== 'object') continue;
      // An empty id / target is a step whose sound or item hasn't been picked yet.
      if (a.type === 'sound' && (idOk(a.id) || a.id === '')) actions.push({ type: 'sound', id: a.id });
      else if (a.type === 'show' && typeof a.target === 'string' && (a.target === '' || /^(item|group):[a-zA-Z0-9_-]{1,40}$/.test(a.target))) {
        actions.push({ type: 'show', target: a.target, seconds: num(a.seconds, 5, 0, 3600) });
      } else if (a.type === 'move' && typeof a.target === 'string' && (a.target === '' || /^(item|group):[a-zA-Z0-9_-]{1,40}$/.test(a.target))) {
        // Move an item or a whole group into a zone (centred), and back after the seconds (0 = stays).
        actions.push({ type: 'move', target: a.target, zone: idOk(a.zone) ? a.zone : '', seconds: num(a.seconds, 10, 0, 3600), slide: Math.round(num(a.slide, 600, 0, 5000)),
          play: bool(a.play, true) }); // start its videos (and Twitch clips) when it arrives, stop them when it goes back
      } else if (a.type === 'scene' && (idOk(a.scene) || a.scene === '')) actions.push({ type: 'scene', scene: a.scene });
    }
    out.triggers.push({
      id: t.id, name: str(t.name, 'Trigger', 80), enabled: bool(t.enabled, true),
      on: oneOf(t.on, TRIGGER_KINDS, 'command'), match: str(t.match, '', 100).trim(), min: Math.round(num(t.min, 0, 0, 1e7)),
      who: oneOf(t.who, ['everyone', 'subs', 'vips', 'mods'], 'everyone'),
      cooldown: num(t.cooldown, 0, 0, 86400), userCooldown: num(t.userCooldown, 0, 0, 86400), actions,
    });
  }
  // Chat emotes flying across the stream.
  const fx = s.emoteFx && typeof s.emoteFx === 'object' ? s.emoteFx : {};
  const src = fx.sources && typeof fx.sources === 'object' ? fx.sources : {};
  out.emoteFx = {
    enabled: bool(fx.enabled, false), style: oneOf(fx.style, ['rise', 'rain', 'bounce', 'pop', 'slide'], 'rise'),
    // Slide: a line of emotes along the bottom, this way, this far up (percent of the stream's height).
    slideDir: oneOf(fx.slideDir, ['ltr', 'rtl'], 'rtl'), slideBottom: Math.round(num(fx.slideBottom, 3, 0, 90)),
    size: Math.round(num(fx.size, 96, 16, 512)), duration: num(fx.duration, 6, 1, 60),
    perMessage: Math.round(num(fx.perMessage, 5, 1, 30)), maxOnScreen: Math.round(num(fx.maxOnScreen, 60, 1, 400)),
    sources: { twitch: bool(src.twitch, true), '7tv': bool(src['7tv'], true), bttv: bool(src.bttv, true), ffz: bool(src.ffz, true) },
  };
  // Which Twitch chat to read. Twitch accounts always use their own channel; this is for local accounts.
  const ch = s.chat && typeof s.chat === 'object' ? s.chat : {};
  const login = (v) => str(v, '', 25).toLowerCase().replace(/[^a-z0-9_]/g, '');
  // A second channel (a collab partner, a second account): its emotes are added, and the editor can switch to it.
  // Only the active channel's chat and events fire triggers.
  out.chat = { channel: login(ch.channel), second: login(ch.second) };
  out.chat.useSecond = !!out.chat.second && bool(ch.useSecond, false);
  // Scenes: only the list lives here. The layouts are in scenes.json (see lib/scenes.js).
  out.scenes = [];
  const scseen = new Set();
  for (const x of Array.isArray(s.scenes) ? s.scenes.slice(0, MAX_SCENES) : []) {
    if (!x || !idOk(x.id) || scseen.has(x.id)) continue;
    scseen.add(x.id);
    out.scenes.push({ id: x.id, name: str(x.name, 'Scene', 40).trim() || 'Scene', slide: bool(x.slide, true) });
  }
  out.activeScene = scseen.has(s.activeScene) ? s.activeScene : out.scenes.length ? out.scenes[0].id : '';
  return out;
}
const MAX_SCENES = 50;
const FX_KINDS = ['none', 'dvd', 'dvdrainbow', 'spin', 'pulse', 'float', 'wiggle', 'rainbow', 'blink'];
const SHOW_KINDS = ['none', 'fade', 'pop', 'left', 'right', 'top', 'bottom', 'drop', 'spin'];
const WIDGET_KINDS = ['chat', 'alerts', 'shoutout', 'goal', 'timer', 'poll', 'music', 'tree'];
const TRIGGER_KINDS = ['command', 'keyword', 'redeem', 'cheer', 'sub', 'gift', 'raid', 'follow', 'corner'];

// Default "New media" zone: right of the stream with a gap, so new things never land on stream.
function defaultInbox(stage) {
  return { id: 'inbox', name: 'New media', x: Math.round(stage.width + 240), y: 0, w: Math.round(stage.width * 0.6), h: stage.height, color: '#3ddc97', inbox: true, catchDrops: true, carry: true };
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
  deckSoon(uid);
  pushViews(uid);
  writeSoon(sceneFile(uid), () => JSON.stringify(scenes.get(uid), null, 1));
}

// ---------------------------------------------------------------- media library
// Every upload (and imported Twitch clip) stays in the canvas's Library until it is deleted there,
// even when nothing on the canvas uses it any more. library.json holds names and details.
const libFile = (uid) => path.join(userDir(uid), 'library.json');
const libraries = new Map();
function getLibrary(uid) {
  let lib = libraries.get(uid);
  if (lib) return lib;
  lib = readJson(libFile(uid), null);
  if (!lib || typeof lib !== 'object' || !lib.files || typeof lib.files !== 'object') {
    // First run with a library: what is already uploaded becomes the library, named after where it is used.
    lib = { files: {} };
    const sc = getScene(uid);
    const names = new Map([...sc.items, ...sc.sounds].filter((i) => i.src && i.src.startsWith('/media/')).map((i) => [i.src.split('/').pop(), i.name]));
    try {
      for (const file of fs.readdirSync(mediaDir(uid))) {
        const kind = MEDIA_EXT[path.extname(file).slice(1).toLowerCase()];
        if (!kind || file.endsWith('.part')) continue;
        const st = fs.statSync(path.join(mediaDir(uid), file));
        lib.files[file] = { name: names.get(file) || file, kind, size: st.size, at: Math.round(st.mtimeMs) };
      }
    } catch { /* no media yet */ }
    libraries.set(uid, lib);
    saveLibrary(uid);
  }
  libraries.set(uid, lib);
  return lib;
}
const saveLibrary = (uid) => writeSoon(libFile(uid), () => JSON.stringify(libraries.get(uid)));
function addToLibrary(uid, file, info) {
  getLibrary(uid).files[file] = { at: Date.now(), ...info };
  saveLibrary(uid);
  toRoom(uid, { type: 'library' });
}
// How often each library file is used on the canvas and in the Studio.
function libraryUses(uid) {
  const uses = new Map();
  eachMedia(getScene(uid), (src) => {
    const file = src.split('/').pop();
    if (src.startsWith(`/media/${uid}/`)) uses.set(file, (uses.get(file) || 0) + 1);
    return src;
  });
  return uses;
}

// Remove media files that are neither in the Library nor used anywhere (runs at startup).
// Files uploaded in the last few minutes are kept even if unused: the editor may not have saved the item yet.
function collectUserGarbage(uid, minAgeMs = 10 * 60 * 1000) {
  let dir;
  try { dir = mediaDir(uid); } catch { return; }
  if (!fs.existsSync(dir)) return;
  const sc = getScene(uid);
  const used = new Set();
  eachMedia(sc, (src) => { used.add(src.split('/').pop()); return src; });
  for (const file of Object.keys(getLibrary(uid).files)) used.add(file);
  for (const f of fs.readdirSync(dir)) {
    if (used.has(f) || f.endsWith('.part')) continue;
    const file = path.join(dir, f);
    try { if (Date.now() - fs.statSync(file).mtimeMs >= minAgeMs) fs.unlinkSync(file); } catch { /* ignore */ }
  }
}
function collectGarbageMedia() {
  for (const uid of Object.keys(users)) collectUserGarbage(uid, 0);
}

// ---------------------------------------------------------------- accounts, access and roles
// Everyone can log in with Twitch. A canvas of your own has to be requested and approved by an admin.
// Canvas owners can add moderators (by Twitch login) who may open and edit that canvas too.
const loginOf = (u) => String((u && u.login) || '').toLowerCase();
const isAdmin = (u) => !!u && (u.provider === 'local' || cfg.adminLogins.includes(loginOf(u)));
const isApproved = (u) => !!u && (isAdmin(u) || u.status === 'approved' || (u.provider === 'twitch' && cfg.allowedLogins.includes(loginOf(u))));
function accessStatus(u) {
  if (isApproved(u)) return 'approved';
  return ['pending', 'denied'].includes(u.status) ? u.status : 'none';
}
// 'owner', 'mod' or null for this user on the canvas owned by ownerId.
function roleOn(u, ownerId) {
  const owner = users[ownerId];
  if (!u || !owner || !isApproved(owner)) return null;
  if (u.id === owner.id) return 'owner';
  if (u.provider === 'twitch' && (owner.mods || []).includes(loginOf(u))) return 'mod';
  return null;
}
// How much a moderator may do here (lib/perms.js). Owners: everything.
function permOf(u, ownerId) {
  const owner = users[ownerId];
  if (!u || !owner || u.id === owner.id) return 'all';
  const p = (owner.modPerms || {})[loginOf(u)];
  return Perms.LEVELS.includes(p) ? p : 'all';
}
// What someone added themselves (since the server started): they may always delete it again, so undo works.
const madeBy = new Map(); // ownerId|userId -> Set of ids
function madeSet(ownerId, userId) {
  const key = ownerId + '|' + userId;
  if (!madeBy.has(key)) madeBy.set(key, new Set());
  return madeBy.get(key);
}
function limitEdit(ownerId, conn, base, edited) {
  const level = permOf(conn.user, ownerId);
  if (level === 'all') return edited;
  const mine = madeSet(ownerId, conn.user.id), out = sanitizeScene(Perms.limit(level, base, edited, mine), ownerId);
  for (const k of ['items', 'sounds', 'triggers', 'zones']) { const old = new Set(base[k].map((x) => x.id)); for (const x of out[k]) if (!old.has(x.id)) mine.add(x.id); }
  if (ScenePatch.diff(edited, out)) conn.ws.send({ type: 'denied', level });
  return out;
}
function canvasesFor(u) {
  const out = [];
  const entry = (owner, role) => ({
    id: owner.id, role, login: owner.login || '', displayName: owner.displayName || owner.login || 'Streamer', avatar: owner.avatar || '',
    ...(role === 'owner' ? { overlayKey: owner.overlayKey } : {}),
  });
  if (isApproved(u)) out.push(entry(u, 'owner'));
  if (u.provider === 'twitch') {
    for (const owner of Object.values(users)) {
      if (owner.id !== u.id && roleOn(u, owner.id) === 'mod') out.push(entry(owner, 'mod'));
    }
  }
  return out;
}
const publicUser = (u) => ({
  id: u.id, login: u.login || '', displayName: u.displayName || u.login || 'Streamer', avatar: u.avatar || '', provider: u.provider,
});
function mediaUsage(uid) {
  let total = 0;
  try { for (const f of fs.readdirSync(mediaDir(uid))) total += fs.statSync(path.join(mediaDir(uid), f)).size; } catch { /* no media yet */ }
  return total;
}

// ---------------------------------------------------------------- overlay channel (Server-Sent Events)
// The OBS overlay only listens, so plain SSE is enough (and works in every OBS version).
const overlayStreams = new Map(); // ownerId -> Set<res>   (fallback: Server-Sent Events)
const overlaySockets = new Map(); // ownerId -> Set<ws>    (preferred: WebSocket, never buffered by proxies)
// Fingerprint of the overlay's own code. Overlays reload themselves when it changes (after a deploy),
// because an OBS browser source otherwise keeps running whatever code it loaded first.
const OVERLAY_BUILD = crypto.createHash('sha1')
  .update(['overlay.html', 'js/render.js', 'css/render.css'].map((f) => { try { return fs.readFileSync(path.join(PUBLIC_DIR, f)); } catch { return ''; } }).join('\n'))
  .digest('hex').slice(0, 12);
const overlayCount = (uid) => (overlayStreams.get(uid) || new Set()).size + (overlaySockets.get(uid) || new Set()).size;
// Current overlay pages connect with ?v=OVERLAY_PROTOCOL. Pages without it run old code (OBS never reloads by itself).
const OVERLAY_PROTOCOL = 3;
const overlayOutdated = (uid) => [...(overlayStreams.get(uid) || []), ...(overlaySockets.get(uid) || [])].filter((o) => !o.scCurrent).length;
// Which code this server runs: the deployed commit on Render, the local git commit otherwise.
const SERVER_VERSION = (() => {
  if (process.env.RENDER_GIT_COMMIT) return process.env.RENDER_GIT_COMMIT.slice(0, 7);
  try {
    const head = fs.readFileSync(path.join(ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (!head.startsWith('ref:')) return head.slice(0, 7);
    const ref = head.slice(5).trim();
    try { return fs.readFileSync(path.join(ROOT, '.git', ref), 'utf8').trim().slice(0, 7); } catch { /* packed */ }
    const line = fs.readFileSync(path.join(ROOT, '.git', 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(' ' + ref));
    return line ? line.slice(0, 7) : 'unknown';
  } catch { return 'unknown'; }
})();
const SERVER_STARTED = Date.now();
const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
function openOverlayStream(req, res, uid, current) {
  res.scCurrent = current;
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  if (!overlayStreams.has(uid)) overlayStreams.set(uid, new Set());
  overlayStreams.get(uid).add(res);
  notifyOverlayCount(uid);
  req.on('close', () => { overlayStreams.get(uid)?.delete(res); notifyOverlayCount(uid); });
}
function toOverlays(uid, obj) {
  const text = JSON.stringify(obj);
  for (const ws of overlaySockets.get(uid) || []) ws.send(text);
  const msg = `data: ${text}\n\n`;
  for (const res of overlayStreams.get(uid) || []) res.write(msg);
}
function closeOverlays(uid) {
  for (const res of overlayStreams.get(uid) || []) res.end();
  for (const ws of overlaySockets.get(uid) || []) ws.close(4004);
}
// Editors show whether an OBS overlay is listening (that's where Studio sounds are heard).
const overlayDetails = (uid) => [
  ...[...(overlaySockets.get(uid) || [])].map((o) => ({ current: !!o.scCurrent, ...(o.info || {}) })),
  ...[...(overlayStreams.get(uid) || [])].map((o) => ({ current: !!o.scCurrent, sse: true })),
];
function notifyOverlayCount(uid) {
  toRoom(uid, { type: 'overlays', count: overlayCount(uid), outdated: overlayOutdated(uid), details: overlayDetails(uid) });
  deckSoon(uid);
  syncChatSoon();
}

// ---------------------------------------------------------------- editor rooms (WebSocket)
// Everyone editing one canvas shares a room: edits, cursors and selections go to the others live.
const rooms = new Map(); // ownerId -> Set<conn>
const PEER_COLORS = ['#ff4fa3', '#4fa3ff', '#3ddc97', '#ffb547', '#a970ff', '#ff7a45', '#2dd4bf', '#f472b6', '#facc15', '#60a5fa'];
const colorFor = (uid) => PEER_COLORS[[...String(uid)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7) % PEER_COLORS.length];
const peerInfo = (c) => ({ cid: c.cid, uid: c.user.id, name: c.user.displayName || c.user.login || 'Streamer', avatar: c.user.avatar || '', color: c.color, role: c.role, cursor: c.cursor || null, offair: c.offair || null });
function toRoom(uid, obj, except) {
  const msg = JSON.stringify(obj);
  for (const c of rooms.get(uid) || []) if (c !== except) c.ws.send(msg);
}
// Changes to the canvas as it is on stream. Off-air editors get their own version of them (pushViews).
function toLive(uid, obj, except) {
  const msg = JSON.stringify(obj);
  for (const c of rooms.get(uid) || []) if (c !== except && !c.offair) c.ws.send(msg);
}
const sendPeers = (uid) => toRoom(uid, { type: 'peers', peers: [...(rooms.get(uid) || [])].map(peerInfo) });
// Kick people who lost access (moderator removed, canvas revoked).
function kickFromRoom(uid, predicate, reason) {
  for (const c of [...(rooms.get(uid) || [])]) {
    if (predicate(c)) { c.ws.send({ type: 'kicked', reason }); c.ws.close(4003); }
  }
}

function joinRoom(ws, user, ownerId, role, cid, offair) {
  if (!rooms.has(ownerId)) rooms.set(ownerId, new Set());
  // Everyone in a room gets a different colour (the same person keeps theirs across tabs).
  const others = [...rooms.get(ownerId)];
  const mine = others.find((c) => c.user.id === user.id);
  const taken = new Set(others.filter((c) => c.user.id !== user.id).map((c) => c.color));
  const color = mine ? mine.color : !taken.has(colorFor(user.id)) ? colorFor(user.id) : PEER_COLORS.find((c) => !taken.has(c)) || colorFor(user.id);
  const conn = { ws, user, role, cid, color };
  rooms.get(ownerId).add(conn);
  // Reconnected while editing a scene off air: carry on there.
  if (offair && permOf(user, ownerId) !== 'run' && offair !== getScene(ownerId).activeScene && getScene(ownerId).scenes.some((x) => x.id === offair)) { conn.offair = offair; conn.view = viewOf(ownerId, offair); conn.air = onAirIds(ownerId); }
  ws.send({
    type: 'hello', perm: permOf(user, ownerId), you: { cid, color: conn.color }, scene: conn.view || getScene(ownerId), offair: conn.offair || null, onAir: conn.air ? JSON.parse(conn.air) : [], sounds: soundSnapshot(ownerId),
    overlays: overlayCount(ownerId), overlaysOutdated: overlayOutdated(ownerId), overlayDetails: overlayDetails(ownerId), twitch: twitchStatus(ownerId),
  });
  ws.send(votesMsg(ownerId));
  ws.send(musicMsg(ownerId));
  ws.send(treeMsg(ownerId));
  sendPeers(ownerId);
  syncChatSoon();
  ws.onmessage = (text) => {
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (roleOn(users[user.id], ownerId) === null) { ws.send({ type: 'kicked', reason: 'Your access to this canvas ended.' }); ws.close(4003); return; }
    if (m.type === 'patch' && m.patch && typeof m.patch === 'object') {
      const made = typeof m.offair === 'string' && m.offair ? m.offair : null; // which scene the editor was showing
      if (conn.offair) { if (made === conn.offair) applyOffairPatch(ownerId, conn, m.patch); }
      else if (!made || made === getScene(ownerId).activeScene) applyEditorPatch(ownerId, conn, m.patch);
    }
    else if (m.type === 'scene-cmd') sceneCommand(ownerId, conn, m);
    else if (m.type === 'ping') ws.send({ type: 'pong', t: m.t });
    else if (m.type === 'cursor') {
      // "gone" = their pointer left the canvas: keep the last spot, shown as idle.
      const x = m.gone && conn.cursor ? conn.cursor.x : num(m.x, 0, -1e9, 1e9), y = m.gone && conn.cursor ? conn.cursor.y : num(m.y, 0, -1e9, 1e9);
      conn.cursor = { x, y, idle: !!m.gone };
      const out = { type: 'cursor', cid, ...conn.cursor };
      toRoom(ownerId, out, conn);
    } else if (m.type === 'sel' && Array.isArray(m.ids)) {
      toRoom(ownerId, { type: 'sel', cid, ids: m.ids.filter((x) => typeof x === 'string').slice(0, 500) }, conn);
    }
  };
  ws.onclose = () => {
    rooms.get(ownerId)?.delete(conn);
    toRoom(ownerId, { type: 'cursor', cid, gone: true });
    sendPeers(ownerId);
    syncChatSoon();
  };
}

// One editor changed something: apply it, keep the result valid, pass the real change on.
function applyEditorPatch(ownerId, conn, patch) {
  delete patch.scenes; delete patch.activeScene; // scenes change through scene commands only
  const current = getScene(ownerId);
  const wanted = ScenePatch.apply(ScenePatch.clone(current), patch);
  const clean = limitEdit(ownerId, conn, current, sanitizeScene(wanted, ownerId));
  const change = ScenePatch.diff(current, clean);
  if (!change) { const fix = ScenePatch.diff(wanted, clean); if (fix) conn.ws.send({ type: 'patch', patch: fix, by: 'server' }); return; }
  autoBackup(ownerId, whoOf(conn).name);
  setScene(ownerId, clean);
  toLive(ownerId, { type: 'patch', patch: change, by: conn.cid }, conn);
  for (const a of describeChange(current, clean, change)) logActivity(ownerId, whoOf(conn), a.verb, a.target, a.itemId);
  // If the server had to correct something (invalid values), tell the sender too.
  const correction = ScenePatch.diff(wanted, clean);
  if (correction) conn.ws.send({ type: 'patch', patch: correction, by: 'server' });
  toOverlays(ownerId, { type: 'scene', scene: clean });
  if (change.triggers || change.emoteFx || change.chat) { syncChatSoon(); if (change.chat) toRoom(ownerId, { type: 'twitch-status', ...twitchStatus(ownerId) }); }
}
// ---------------------------------------------------------------- off-air editing
// conn.offair: the scene this editor works on while another one is on stream. conn.view: the canvas as they see it.
function viewOf(uid, id) {
  const sc = ScenePatch.clone(getScene(uid));
  const back = temporary(uid); // what a trigger shows for a moment is not part of any scene
  if (back) back(sc);
  for (const it of sc.items) it.glide = 0;
  const layout = getLayouts(uid)[id];
  if (layout) Scenes.apply(sc, layout, { still: true });
  return sanitizeScene(sc, uid);
}
const onAirIds = (uid) => { const sc = getScene(uid); return JSON.stringify(sc.items.filter((i) => i.visible && Scenes.onStage(i, sc.stage)).map((i) => i.id)); };
function pushViews(uid) {
  const off = [...(rooms.get(uid) || [])].filter((c) => c.offair);
  if (!off.length) return;
  const sc = getScene(uid), views = new Map(), air = onAirIds(uid);
  for (const c of off) {
    if (c.offair === sc.activeScene) continue; // just went live: switchScene tells them
    if (!sc.scenes.some((x) => x.id === c.offair)) { leaveOffair(uid, c, 'deleted'); continue; }
    if (!views.has(c.offair)) views.set(c.offair, viewOf(uid, c.offair));
    const view = views.get(c.offair), change = ScenePatch.diff(c.view, view);
    c.view = view;
    if (change) c.ws.send({ type: 'patch', patch: change, by: 'server' });
    if (c.air !== air) { c.air = air; c.ws.send({ type: 'onair', ids: JSON.parse(air) }); }
  }
}
function enterOffair(uid, conn, id) {
  const sc = getScene(uid);
  if (id === sc.activeScene || !sc.scenes.some((x) => x.id === id)) { leaveOffair(uid, conn, ''); return; }
  conn.offair = id;
  conn.view = viewOf(uid, id);
  conn.air = onAirIds(uid);
  conn.ws.send({ type: 'offair', id, scene: conn.view, onAir: JSON.parse(conn.air) });
  sendPeers(uid);
}
function leaveOffair(uid, conn, reason) {
  conn.offair = conn.view = conn.air = null;
  conn.ws.send({ type: 'offair', id: null, scene: getScene(uid), onAir: [], reason });
  sendPeers(uid);
}
function applyOffairPatch(uid, conn, patch) {
  delete patch.scenes; delete patch.activeScene;
  const live = getScene(uid), id = conn.offair, layouts = getLayouts(uid);
  const wanted = ScenePatch.apply(ScenePatch.clone(conn.view), patch);
  const edited = limitEdit(uid, conn, conn.view, sanitizeScene(wanted, uid));
  const change = ScenePatch.diff(conn.view, edited);
  if (!change) { const fix = ScenePatch.diff(wanted, conn.view); if (fix) conn.ws.send({ type: 'patch', patch: fix, by: 'server' }); return; }
  autoBackup(uid, whoOf(conn).name);
  const usedIn = (item) => (live.scenes.find((s) => {
    const l = s.id !== id && s.id !== live.activeScene && layouts[s.id] && layouts[s.id][item];
    return l && l.visible && Scenes.onStage(l, live.stage);
  }) || { name: '' }).name;
  const r = Scenes.splitEdit(conn.view, edited, live, usedIn);
  for (const k of ScenePatch.KEYS) if (change[k] !== undefined) r.live[k] = ScenePatch.clone(edited[k]); // groups, zones, triggers, sounds…
  const before = conn.view;
  layouts[id] = r.layout;
  saveLayouts(uid);
  conn.view = wanted; // what they have on screen now; pushViews sends whatever has to be put right
  const clean = sanitizeScene(r.live, uid), liveChange = ScenePatch.diff(live, clean);
  if (liveChange) {
    setScene(uid, clean);
    toLive(uid, { type: 'patch', patch: liveChange, by: conn.cid });
    toOverlays(uid, { type: 'scene', scene: clean });
    if (liveChange.triggers || liveChange.emoteFx || liveChange.chat) syncChatSoon();
  } else pushViews(uid);
  const b = r.blocked;
  if (b.shared.length || b.kept.length || b.order) conn.ws.send({ type: 'offair-blocked', shared: b.shared.slice(0, 5), kept: b.kept.slice(0, 5), order: b.order });
  const name = (live.scenes.find((s) => s.id === id) || {}).name;
  for (const a of describeChange(before, edited, change)) logActivity(uid, whoOf(conn), a.verb, `${a.target} (off air, in “${name}”)`, a.itemId);
}
// ---------------------------------------------------------------- activity log
// Who changed what on the canvas, in plain words ("Mia moved image “Logo”"). Quick repeats of the same
// thing (a drag sends many updates) become one line. The last 300 lines are kept per canvas.
const activityFile = (uid) => path.join(userDir(uid), 'activity.json');
const activities = new Map();
function getActivity(uid) {
  let a = activities.get(uid);
  if (!a) {
    a = readJson(activityFile(uid), []);
    if (!Array.isArray(a)) a = [];
    activities.set(uid, a);
  }
  return a;
}
const whoOf = (conn) => ({ uid: conn.user.id, name: conn.user.displayName || conn.user.login || 'Someone', color: conn.color });
function whoUser(ownerId, user) {
  const conn = [...(rooms.get(ownerId) || [])].find((c) => c.user.id === user.id);
  return conn ? whoOf(conn) : { uid: user.id, name: user.displayName || user.login || 'Someone', color: colorFor(user.id) };
}
function logActivity(ownerId, who, verb, target, itemId) {
  const list = getActivity(ownerId);
  const now = Date.now();
  const last = list[list.length - 1];
  let entry;
  if (last && last.uid === who.uid && last.verb === verb && last.target === target && now - last.at < 10000) {
    last.at = now;
    entry = last;
  } else {
    entry = { id: newKey(6), at: now, uid: who.uid, name: who.name, color: who.color, verb, target: String(target || '').slice(0, 160), itemId: itemId || '' };
    list.push(entry);
    if (list.length > 300) list.splice(0, list.length - 300);
  }
  writeSoon(activityFile(ownerId), () => JSON.stringify(getActivity(ownerId)), 2000);
  toRoom(ownerId, { type: 'activity', entry });
}
const KIND_NAMES = { image: 'image', video: 'video', text: 'text', shape: 'shape', web: 'browser source', draw: 'drawing' };
function itemLabel(it) {
  if (!it) return 'an item';
  let kind = it.type === 'widget' ? ({ chat: 'chat box', alerts: 'alerts', shoutout: 'shoutouts', goal: 'goal bar', timer: 'timer', poll: 'polls', music: 'now playing' }[it.widget] || 'widget')
    : it.type === 'image' && /\.(gif|apng)(\?|$)/i.test(it.src || '') ? 'GIF' : it.type === 'web' && /clips\.twitch\.tv/.test(it.url || '') ? 'Twitch clip' : KIND_NAMES[it.type] || it.type;
  return it.name && it.name.toLowerCase() !== kind.toLowerCase() ? `${kind} “${it.name}”` : kind;
}
function itemVerb(old, it) {
  const changed = new Set(Object.keys(it).filter((k) => JSON.stringify(it[k]) !== JSON.stringify(old[k])));
  const only = (...keys) => [...changed].every((k) => keys.includes(k));
  if (changed.has('visible')) return it.visible ? 'showed' : 'hid';
  if (changed.has('locked')) return it.locked ? 'locked' : 'unlocked';
  if (changed.has('playToken') || changed.has('playing')) return it.playing === false ? 'stopped' : 'played';
  if (it.widget === 'timer' && changed.has('running')) return it.running ? 'started' : 'paused';
  if (it.widget === 'timer' && (changed.has('endsAt') || changed.has('remainingSec') || changed.has('elapsedSec'))) return 'changed the time of';
  if (changed.has('muted') && only('muted', 'volume')) return it.muted ? 'muted' : 'unmuted';
  if (changed.has('strokes')) return 'drew on';
  if (changed.has('fx') || changed.has('fxSpeed') || changed.has('fxSolo')) return 'changed the effect of';
  if (changed.has('showIn') || changed.has('showOut') || changed.has('showTime')) return 'changed the show and hide animation of';
  if (changed.has('groupId') && only('groupId')) return it.groupId ? 'grouped' : 'ungrouped';
  if (changed.has('text')) return 'edited';
  if (only('x', 'y')) return 'moved';
  if (only('x', 'y', 'w', 'h')) return 'resized';
  if (only('rotation', 'x', 'y')) return 'rotated';
  if (only('name')) return 'renamed';
  return 'changed';
}
function describeChange(before, after, change) {
  const out = [];
  const prev = new Map(before.items.map((i) => [i.id, i]));
  const groups = new Map(); // verb -> items, so "moved 3 items" instead of three lines
  for (const it of change.upsert || []) {
    const old = prev.get(it.id);
    const verb = old ? itemVerb(old, it) : 'added';
    if (!groups.has(verb)) groups.set(verb, []);
    groups.get(verb).push(it);
  }
  const removed = (change.remove || []).map((id) => prev.get(id)).filter(Boolean);
  if (removed.length) groups.set('deleted', removed);
  for (const [verb, items] of groups) {
    out.push(items.length === 1 ? { verb, target: itemLabel(items[0]), itemId: verb === 'deleted' ? '' : items[0].id }
      : { verb, target: `${items.length} items`, itemId: verb === 'deleted' ? '' : items[0].id });
  }
  if (change.order && !change.upsert && !change.remove) out.push({ verb: 'reordered', target: 'layers' });
  if (change.sounds) {
    const a = before.sounds.length, b = after.sounds.length;
    const names = new Map(before.sounds.map((x) => [x.id, x.name]));
    if (b > a) out.push({ verb: 'added', target: `sound “${after.sounds.find((x) => !names.has(x.id))?.name || 'sound'}”` });
    else if (b < a) out.push({ verb: 'removed', target: `sound “${before.sounds.find((x) => !after.sounds.some((y) => y.id === x.id))?.name || 'sound'}”` });
    else out.push({ verb: 'changed', target: 'Studio sounds' });
  }
  if (change.soundMaster !== undefined) out.push({ verb: 'changed', target: 'the master volume' });
  if (change.triggers) out.push({ verb: 'edited', target: 'triggers' });
  if (change.zones) out.push({ verb: 'changed', target: 'zones' });
  if (change.emoteFx) out.push({ verb: 'changed', target: 'chat emotes' });
  if (change.stage) out.push({ verb: 'changed', target: 'the stream size' });
  if (change.preview) out.push({ verb: 'changed', target: 'the stream preview' });
  if (change.groups && !change.upsert && !change.remove) out.push({ verb: 'renamed', target: 'a group' });
  return out;
}

// A change made by the server itself (a trigger showing something): everyone sees it, nobody "made" it.
function serverChange(uid, mutate) {
  const current = getScene(uid);
  const wanted = ScenePatch.clone(current);
  mutate(wanted);
  const clean = sanitizeScene(wanted, uid);
  const change = ScenePatch.diff(current, clean);
  if (!change) return;
  setScene(uid, clean);
  toLive(uid, { type: 'patch', patch: change, by: 'server' });
  toOverlays(uid, { type: 'scene', scene: clean });
}

// ---------------------------------------------------------------- Twitch: chat, emotes, triggers
// A canvas reads its Twitch chat while someone has it open or an OBS overlay is connected,
// and only if it uses chat (emotes on stream or triggers).
// The canvas's own channel.
const homeChannel = (uid) => {
  const u = users[uid];
  if (!u) return '';
  if (u.provider === 'twitch') return loginOf(u);
  const sc = getScene(uid);
  return sc.chat.channel || (sc.preview.source === 'twitch' ? sc.preview.channel.toLowerCase() : '');
};
// The channel whose chat and events count right now: the second channel while it is switched on.
const channelFor = (uid) => {
  if (!users[uid]) return '';
  const c = getScene(uid).chat;
  return c.useSecond && c.second ? c.second : homeChannel(uid);
};
// Every channel the canvas uses, for emotes.
const channelsOf = (uid) => [...new Set([channelFor(uid), homeChannel(uid), getScene(uid).chat.second].filter(Boolean))];
const activeCanvases = () => new Set([...rooms.keys(), ...overlaySockets.keys(), ...overlayStreams.keys()].filter((uid) => (rooms.get(uid)?.size || overlayCount(uid)) && users[uid] && isApproved(users[uid])));
const chatLastWanted = new Map(); // channel -> time it was last needed (we leave a channel 90 s after that)
let chatSyncTimer = null;
function syncChatSoon() { clearTimeout(chatSyncTimer); chatSyncTimer = setTimeout(syncChat, 250); }
function syncChat() {
  const now = Date.now();
  for (const uid of activeCanvases()) {
    const ch = channelFor(uid);
    if (ch) chatLastWanted.set(ch, now);
  }
  for (const [ch, at] of chatLastWanted) if (now - at > 90e3) chatLastWanted.delete(ch);
  twitch.chat.setChannels(chatLastWanted.keys());
}
setInterval(syncChat, 30e3).unref();
function twitchStatus(uid) {
  const u = users[uid] || {}, ch = channelFor(uid);
  return {
    channel: ch, ownChannel: u.provider === 'twitch', home: homeChannel(uid), second: getScene(uid).chat.second, useSecond: ch !== homeChannel(uid),
    chat: !ch ? 'nochannel' : twitch.chat.isJoined(ch) ? 'live' : 'connecting',
    events: { possible: eventSubPossible && u.provider === 'twitch', connected: !!(u.eventsub && !u.eventsub.revoked),
      votes: !!(u.eventsub && !u.eventsub.revoked && ['channel.poll.begin', 'channel.prediction.begin'].every((t) => (u.eventsub.results || []).some((r) => r.type === t && r.ok))), revoked: !!(u.eventsub && u.eventsub.revoked), results: (u.eventsub && u.eventsub.results) || [] },
    recent: recentEvents.get(uid) || [],
  };
}
let chatStatusTimer = null;
twitch.chat.on('status', () => {
  clearTimeout(chatStatusTimer);
  chatStatusTimer = setTimeout(() => { for (const uid of rooms.keys()) toRoom(uid, { type: 'twitch-status', ...twitchStatus(uid) }); }, 300);
});
twitch.chat.on('event', (ev) => {
  for (const uid of activeCanvases()) if (channelFor(uid) === ev.channel) handleTwitchEvent(uid, ev).catch((e) => console.error('Twitch event failed:', e.message));
});

const recentEvents = new Map(); // ownerId -> last events, newest first (shown in the Triggers tab)
const cooldowns = new Map();    // ownerId|triggerId -> { last, users: Map(login -> time) }
const hideTimers = new Map();   // ownerId|target -> timeout
const whoOk = (who, u) => who === 'everyone' || u.broadcaster || (who === 'mods' ? u.moderator
  : who === 'vips' ? u.moderator || u.vip : u.moderator || u.vip || u.subscriber);
function triggerMatches(t, ev) {
  const m = t.match.toLowerCase();
  switch (t.on) {
    case 'command': {
      if (ev.kind !== 'message' || !m) return false;
      const cmd = m.startsWith('!') ? m : '!' + m;
      return ev.text.trim().split(/\s+/)[0].toLowerCase() === cmd && whoOk(t.who, ev.user);
    }
    case 'keyword': return ev.kind === 'message' && !!m && ev.text.toLowerCase().includes(m) && whoOk(t.who, ev.user);
    case 'redeem': return ev.kind === 'redeem' && (!m || ev.reward.title.toLowerCase() === m);
    case 'cheer': return ev.kind === 'message' && ev.bits > 0 && ev.bits >= Math.max(1, t.min);
    case 'sub': return ev.kind === 'sub';
    case 'gift': return ev.kind === 'gift' && ev.count >= Math.max(1, t.min);
    case 'raid': return ev.kind === 'raid' && ev.viewers >= t.min;
    case 'follow': return ev.kind === 'follow';
    case 'corner': { // match: '' (anything bouncing), item:<id> or group:<id>
      if (ev.kind !== 'corner') return false;
      const [kind, id] = t.match.split(':');
      return !t.match || (kind === 'item' ? ev.ids.includes(id) : ev.groups.includes(id));
    }
  }
  return false;
}
function cooldownOk(uid, t, ev, now) {
  const key = uid + '|' + t.id;
  const c = cooldowns.get(key) || { last: 0, users: new Map() };
  if (t.cooldown && now - c.last < t.cooldown * 1000) return false;
  const login = ev.user.login || ev.user.name;
  if (t.userCooldown && login && now - (c.users.get(login) || 0) < t.userCooldown * 1000) return false;
  c.last = now;
  if (login) c.users.set(login, now);
  if (c.users.size > 500) c.users.clear();
  cooldowns.set(key, c);
  return true;
}
function setSoundState(uid, id, playing, time, origin) {
  if (!soundStates.has(uid)) soundStates.set(uid, new Map());
  soundStates.get(uid).set(id, { playing, time, at: Date.now() });
  const msg = { type: 'sound', id, playing, time, origin };
  toRoom(uid, msg);
  toOverlays(uid, msg);
  deckSoon(uid);
}
function showTarget(uid, target, seconds) {
  if (!target) return;
  const [kind, id] = target.split(':');
  const ids = new Set(getScene(uid).items.filter((it) => (kind === 'group' ? it.groupId === id : it.id === id)).map((it) => it.id));
  if (!ids.size) return;
  const token = Date.now();
  serverChange(uid, (sc) => {
    for (const it of sc.items) if (ids.has(it.id)) { it.visible = true; if (it.type === 'video') { it.playing = true; it.playToken = token; } if (it.type === 'web') it.nonce = token; }
  });
  const key = uid + '|' + target;
  clearTimeout(hideTimers.get(key));
  hideTimers.delete(key);
  if (seconds > 0) {
    hideTimers.set(key, setTimeout(() => {
      hideTimers.delete(key);
      serverChange(uid, (sc) => { for (const it of sc.items) if (ids.has(it.id)) { it.visible = false; if (it.type === 'video') it.playing = false; } });
    }, seconds * 1000));
  }
}
// "Move to zone": where things were before a trigger moved them, so they can go back.
const moved = new Map(); // ownerId|target -> { home: Map(itemId -> {x, y}), timer }
function moveTarget(uid, target, zoneId, seconds, slide, play) {
  if (!target || !zoneId) return;
  const sc = getScene(uid);
  const zone = (sc.zones || []).find((z) => z.id === zoneId);
  const [kind, id] = target.split(':');
  const items = sc.items.filter((it) => (kind === 'group' ? it.groupId === id : it.id === id));
  if (!zone || !items.length) return;
  const key = uid + '|' + target;
  let st = moved.get(key);
  if (!st) { st = { home: new Map(items.map((it) => [it.id, { x: it.x, y: it.y }])), play }; moved.set(key, st); }
  clearTimeout(st.timer);
  // Centre the whole group (as it was at home) in the zone, keeping its shape.
  const homes = items.map((it) => ({ it, h: st.home.get(it.id) || { x: it.x, y: it.y } }));
  const l = Math.min(...homes.map(({ it, h }) => h.x)), t = Math.min(...homes.map(({ h }) => h.y));
  const r = Math.max(...homes.map(({ it, h }) => h.x + it.w)), b = Math.max(...homes.map(({ it, h }) => h.y + it.h));
  const dx = Math.round(zone.x + zone.w / 2 - (l + r) / 2), dy = Math.round(zone.y + zone.h / 2 - (t + b) / 2);
  const ids = new Set(items.map((it) => it.id));
  const token = Date.now();
  serverChange(uid, (s2) => {
    for (const it of s2.items) {
      if (!ids.has(it.id)) continue;
      const h = st.home.get(it.id) || it;
      it.x = h.x + dx; it.y = h.y + dy; it.glide = slide;
      if (play && it.type === 'video') { it.playing = true; it.playToken = token; }       // from the start
      if (play && it.type === 'web' && /clips\.twitch\.tv/.test(it.url || '')) it.nonce = token; // clip from the start
    }
  });
  if (seconds > 0) {
    st.timer = setTimeout(() => {
      moved.delete(key);
      serverChange(uid, (s2) => {
        for (const it of s2.items) {
          const h = st.home.get(it.id);
          if (!h) continue;
          it.x = h.x; it.y = h.y; it.glide = slide;
          if (play && it.type === 'video') it.playing = false; // stopped and rewound for next time
        }
      });
      // Once it is back, stop sliding so normal edits move instantly again.
      setTimeout(() => serverChange(uid, (s2) => { for (const it of s2.items) if (st.home.has(it.id)) it.glide = 0; }), slide + 100);
    }, seconds * 1000);
  } else {
    moved.delete(key);
    setTimeout(() => serverChange(uid, (s2) => { for (const it of s2.items) if (ids.has(it.id)) it.glide = 0; }), slide + 100);
  }
}
// ---------------------------------------------------------------- scenes
const sceneLayoutFile = (uid) => path.join(userDir(uid), 'scenes.json');
const sceneLayouts = new Map(); // ownerId -> { sceneId: { itemId: layout } }
function getLayouts(uid) {
  let l = sceneLayouts.get(uid);
  if (!l) {
    l = readJson(sceneLayoutFile(uid), {});
    if (!l || typeof l !== 'object' || Array.isArray(l)) l = {};
    sceneLayouts.set(uid, l);
  }
  return l;
}
const saveLayouts = (uid) => writeSoon(sceneLayoutFile(uid), () => JSON.stringify(sceneLayouts.get(uid)));
// Triggers show and move things for a few seconds. End those now, so they never end up in a saved scene.
function settleTriggers(uid) {
  const t = temporary(uid);
  for (const [key, timer] of hideTimers) if (key.startsWith(uid + '|')) { clearTimeout(timer); hideTimers.delete(key); }
  for (const [key, st] of moved) if (key.startsWith(uid + '|')) { clearTimeout(st.timer); moved.delete(key); }
  if (t) serverChange(uid, t);
}
// What triggers are showing or have moved right now: returns a function that puts it back, or null.
function temporary(uid) {
  const hide = new Set(), home = new Map(), stop = new Set();
  const items = getScene(uid).items;
  for (const key of hideTimers.keys()) {
    if (!key.startsWith(uid + '|')) continue;
    const [kind, id] = key.slice(uid.length + 1).split(':');
    for (const it of items) if (kind === 'group' ? it.groupId === id : it.id === id) hide.add(it.id);
  }
  for (const [key, st] of moved) {
    if (!key.startsWith(uid + '|')) continue;
    for (const [id, h] of st.home) { home.set(id, h); if (st.play) stop.add(id); }
  }
  if (!hide.size && !home.size) return null;
  return (sc) => {
    for (const it of sc.items) {
      if (hide.has(it.id)) it.visible = false;
      if (home.has(it.id)) { Object.assign(it, home.get(it.id)); it.glide = 0; }
      if (it.type === 'video' && (hide.has(it.id) || stop.has(it.id))) it.playing = false;
    }
  };
}
// Store the canvas as it is now under the scene everyone is in.
function keepActiveScene(uid) {
  settleTriggers(uid);
  const sc = getScene(uid);
  if (!sc.activeScene) return;
  getLayouts(uid)[sc.activeScene] = Scenes.capture(sc);
  saveLayouts(uid);
}
const SCENE_SLIDE = 600;
const glideTimers = new Map();
function switchScene(uid, id) {
  const to = getScene(uid).scenes.find((x) => x.id === id);
  if (!to || getScene(uid).activeScene === id) return null;
  keepActiveScene(uid);
  const layout = getLayouts(uid)[id];
  serverChange(uid, (sc) => {
    sc.activeScene = id;
    if (layout) Scenes.apply(sc, layout, { slide: to.slide ? SCENE_SLIDE : 0 });
  });
  for (const c of [...(rooms.get(uid) || [])]) if (c.offair === id) leaveOffair(uid, c, 'live');
  clearTimeout(glideTimers.get(uid));
  glideTimers.set(uid, setTimeout(() => { glideTimers.delete(uid); serverChange(uid, (sc) => { for (const it of sc.items) it.glide = 0; }); }, SCENE_SLIDE + 100));
  return to;
}
// ---------------------------------------------------------------- backups
const backupDir = (uid) => path.join(userDir(uid), 'backups');
const lastAuto = new Map(); // ownerId -> time of the last automatic backup
const backup = (uid, kind, by, name) => Backups.add(backupDir(uid), { kind, by, name, ...snapshot(uid) });
function snapshot(uid) {
  const scene = ScenePatch.clone(getScene(uid));
  const back = temporary(uid);
  if (back) back(scene);
  for (const it of scene.items) it.glide = 0;
  return { scene, layouts: getLayouts(uid) };
}
// Called right before someone's edit: at most every 15 minutes the canvas is kept as it was before it.
function autoBackup(uid, by) {
  const now = Date.now();
  if (!lastAuto.has(uid)) lastAuto.set(uid, (Backups.list(backupDir(uid)).find((e) => e.kind === 'auto') || { at: 0 }).at);
  if (now - lastAuto.get(uid) < Backups.AUTO_EVERY) return;
  lastAuto.set(uid, now);
  const sc = getScene(uid);
  if (!sc.items.length && !sc.triggers.length && !sc.sounds.length) return; // nothing worth keeping yet
  try { backup(uid, 'auto', by, ''); } catch (e) { console.error('Backup failed:', e.message); }
}
function restoreBackup(uid, id, by) {
  const b = Backups.read(backupDir(uid), id);
  if (!b || !b.scene) return null;
  settleTriggers(uid);
  backup(uid, 'restore', by, ''); // so a restore can be taken back
  const clean = sanitizeScene(b.scene, uid);
  // Files deleted from the Library since can't come back: leave those items out instead of showing broken media.
  const gone = new Set();
  const there = (x) => {
    if (!x.src || !x.src.startsWith(`/media/${uid}/`)) return true;
    const file = x.src.split('/').pop();
    if (fs.existsSync(path.join(mediaDir(uid), file))) return true;
    gone.add(file);
    return false;
  };
  clean.items = clean.items.filter(there);
  clean.sounds = clean.sounds.filter(there);
  for (const it of clean.items) for (const l of it.looks || []) for (const k of ['img', 'snd']) if (!there({ src: l[k] })) l[k] = '';
  sceneLayouts.set(uid, b.layouts && typeof b.layouts === 'object' ? b.layouts : {});
  saveLayouts(uid);
  // The stream preview and the chat channel are settings, not part of the design: they stay.
  serverChange(uid, (sc) => Object.assign(sc, clean, { preview: sc.preview, chat: sc.chat }));
  syncChatSoon();
  return { missing: gone.size };
}
// Exports: one .json file with the design, or a .zip that also holds everything in the Library.
// horizyx.json = { app, format, exportedAt, canvas, uid, scene, layouts, library: [{ file, name, kind, path }] }
const MAX_DESIGN = 64 * 1024 * 1024;
function exportCanvas(uid, data, media) {
  const lib = Object.entries(getLibrary(uid).files).filter(([file]) => fs.existsSync(path.join(mediaDir(uid), file)));
  // Readable names for people who open the zip; a piece of the real name keeps them unique.
  const inZip = (file, e) => `media/${String(e.name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'file'} (${file.slice(0, 8)})${path.extname(file)}`;
  const seen = new Set();
  const files = lib.map(([file, e]) => {
    let zp = inZip(file, e);
    if (seen.has(zp)) zp = `media/${file}`;
    seen.add(zp);
    return { file, name: e.name, kind: e.kind, path: zp };
  });
  const owner = users[uid];
  const design = { app: 'horizyx', format: 1, exportedAt: new Date().toISOString(), canvas: owner.displayName || owner.login || 'Canvas', uid,
    scene: data.scene, layouts: data.layouts || {}, library: files.map(({ path: zp, ...f }) => (media ? { ...f, path: zp } : f)) };
  const text = Buffer.from(JSON.stringify(design, null, 1));
  const base = `horizyx-${design.canvas.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '') || 'canvas'}-${design.exportedAt.slice(0, 10)}`;
  if (!media) return { name: base + '.json', type: 'application/json', size: text.length, data: text };
  const zip = Zip.create([{ name: 'horizyx.json', data: text }, ...files.map((f) => { const file = path.join(mediaDir(uid), f.file); return { name: f.path, file, size: fs.statSync(file).size }; })]);
  return { name: base + '-with-media.zip', type: 'application/zip', ...zip };
}
function sendExport(req, res, uid, data, media) {
  const x = exportCanvas(uid, data, media);
  res.writeHead(200, { 'Content-Type': x.type, 'Content-Length': x.size, 'Content-Disposition': `attachment; filename="${x.name}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  if (x.data) return res.end(x.data);
  pipeline(x.stream, res).catch((e) => { if (e.code !== 'ERR_STREAM_PREMATURE_CLOSE') console.error('Export failed:', e.message); });
}
// Load an exported file: its media goes into the Library, the design becomes a saved backup (nothing on stream changes yet).
const importing = new Set();
async function importCanvas(req, uid, by) {
  const fail = (status, msg) => Object.assign(new Error(msg), { status });
  const MB = 1024 * 1024;
  const limit = cfg.maxStorageMB * MB + MAX_DESIGN;
  const tooBig = () => fail(413, `That file is too large (${cfg.maxStorageMB} MB at most)`);
  if (Number(req.headers['content-length'] || 0) > limit) throw tooBig();
  if (Backups.list(backupDir(uid)).filter((e) => e.kind === 'manual').length >= Backups.MAX_MANUAL) throw fail(409, `You can keep ${Backups.MAX_MANUAL} backups of your own. Delete one first.`);
  if (importing.has(uid)) throw fail(409, 'Another import is still running');
  importing.add(uid);
  const tmp = path.join(os.tmpdir(), `horizyx-import-${newKey(12)}`); // not on the data disk: it may be nearly full
  const parts = [];
  try {
    let got = 0;
    await pipeline(req, async function* (src) { for await (const c of src) { got += c.length; if (got > limit) throw tooBig(); yield c; } }, fs.createWriteStream(tmp));
    const fh = await fs.promises.open(tmp, 'r');
    const head = Buffer.alloc(2);
    await fh.read(head, 0, 2, 0);
    await fh.close();
    let entries = new Map(), text;
    if (head.toString('latin1') === 'PK') {
      entries = await Zip.list(tmp);
      const main = entries.get('horizyx.json');
      if (!main || main.size > MAX_DESIGN) throw fail(400, 'This zip is not a Horizyx export');
      const chunks = [];
      for await (const c of Zip.read(tmp, main)) chunks.push(c);
      text = Buffer.concat(chunks).toString('utf8');
    } else {
      if (got > MAX_DESIGN) throw fail(400, 'This is not a Horizyx export');
      text = await fs.promises.readFile(tmp, 'utf8');
    }
    let d;
    try { d = JSON.parse(text); } catch { d = null; }
    if (!d || d.app !== 'horizyx' || !d.scene || typeof d.scene !== 'object' || !Array.isArray(d.scene.items)) throw fail(400, 'This is not a Horizyx export');
    if (!(d.format <= 1)) throw fail(400, 'This file comes from a newer version of Horizyx');
    // Media: only known file types, under the name they had, never overwriting anything.
    const dir = mediaDir(uid), lib = getLibrary(uid), want = [];
    for (const f of Array.isArray(d.library) ? d.library.slice(0, 20000) : []) {
      if (!f || typeof f.file !== 'string' || !/^[a-f0-9]{6,64}\.[a-z0-9]{2,5}$/.test(f.file)) continue;
      const kind = MEDIA_EXT[path.extname(f.file).slice(1)], z = entries.get(f.path);
      if (!kind || want.some((x) => x.file === f.file)) continue;
      const here = fs.existsSync(path.join(dir, f.file));
      if (!here && !z) continue;
      if (here && lib.files[f.file]) continue;
      want.push({ file: f.file, kind, z: here ? null : z, name: str(f.name, '', 120).trim() || kind });
    }
    const need = want.reduce((n, f) => n + (f.z ? f.z.size : 0), 0), used = mediaUsage(uid);
    if (used + need > cfg.maxStorageMB * MB) throw fail(413, `Not enough storage: this file holds ${Math.ceil(need / MB)} MB of media and you have ${Math.max(0, Math.floor(cfg.maxStorageMB - used / MB))} MB left.`);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of want) if (f.z) { const part = path.join(dir, f.file + '.part'); parts.push(part); await pipeline(Zip.read(tmp, f.z), fs.createWriteStream(part)); }
    for (const f of want) {
      const dest = path.join(dir, f.file);
      if (f.z) fs.renameSync(dest + '.part', dest);
      lib.files[f.file] = { name: f.name, kind: f.kind, size: fs.statSync(dest).size, at: Date.now() };
    }
    if (want.length) { saveLibrary(uid); toRoom(uid, { type: 'library' }); }
    // The file may come from another canvas: point its media at this one.
    const from = typeof d.uid === 'string' && /^[a-z0-9_]{1,64}$/i.test(d.uid) ? `/media/${d.uid}/` : null;
    if (from) eachMedia(d.scene, (src) => (src.startsWith(from) ? `/media/${uid}/` + src.slice(from.length) : src));
    const day = /^\d{4}-\d\d-\d\d/.exec(String(d.exportedAt || ''));
    const entry = Backups.add(backupDir(uid), { kind: 'manual', by, name: `From file: ${str(d.canvas, 'Canvas', 30)}${day ? ', ' + day[0] : ''}`,
      scene: sanitizeScene(d.scene, uid), layouts: d.layouts && typeof d.layouts === 'object' && !Array.isArray(d.layouts) ? d.layouts : {} });
    return { id: entry.id, added: want.filter((f) => f.z).length };
  } catch (e) {
    if (e.code === 'ENOSPC') throw fail(507, 'The server has no space left for this file');
    throw e;
  } finally {
    importing.delete(uid);
    for (const part of parts) fs.rmSync(part, { force: true });
    fs.rmSync(tmp, { force: true });
  }
}
// ---------------------------------------------------------------- Stream Deck
// The plugin (streamdeck/) connects to /ws/deck with a private key. A key belongs to one person on one canvas and
// can only press buttons: switch scenes, play sounds, run triggers, show/hide things and work timers.
const deckSockets = new Map(); // ownerId -> Set of { ws, userId, key, version, last, hits }
const DECK_DIR = path.join(ROOT, 'streamdeck', 'com.lykai.horizyx.sdPlugin');
const DECK_VERSION = (readJson(path.join(DECK_DIR, 'manifest.json'), {}) || {}).Version || '';
const DECK_TIMERS = ['countdown', 'countup', 'subathon'];
function deckKey(ownerId, userId, fresh) {
  const owner = users[ownerId];
  owner.deckKeys = owner.deckKeys || {};
  if (fresh || !owner.deckKeys[userId]) { owner.deckKeys[userId] = newKey(24); saveUsers(); }
  return owner.deckKeys[userId];
}
function findDeckKey(key) {
  if (typeof key !== 'string' || key.length < 20 || key.length > 100) return null;
  let found = null;
  for (const owner of Object.values(users)) for (const [userId, k] of Object.entries(owner.deckKeys || {})) if (safeEqual(k, key)) found = { ownerId: owner.id, userId };
  return found && roleOn(users[found.userId], found.ownerId) ? found : null;
}
const deckAllowed = (ownerId, c) => users[ownerId] && (users[ownerId].deckKeys || {})[c.userId] === c.key && roleOn(users[c.userId], ownerId);
function deckState(uid) {
  const sc = getScene(uid), owner = users[uid], snd = soundSnapshot(uid);
  const named = (x, d) => ({ id: x.id, name: x.name || d });
  return {
    type: 'state', canvas: owner.displayName || owner.login || 'Canvas', overlay: overlayCount(uid) > 0, latest: DECK_VERSION,
    scenes: sc.scenes.map((x) => named(x, 'Scene')), active: sc.activeScene,
    sounds: sc.sounds.map((x) => ({ ...named(x, 'Sound'), playing: !!(snd[x.id] && snd[x.id].playing) })),
    triggers: sc.triggers.map((x) => named(x, 'Trigger')),
    groups: sc.groups.map((g) => ({ ...named(g, 'Group'), visible: sc.items.some((i) => i.groupId === g.id && i.visible) })),
    items: sc.items.map((i) => ({ ...named(i, i.type), visible: i.visible })),
    timers: sc.items.filter((i) => i.type === 'widget' && i.widget === 'timer' && DECK_TIMERS.includes(i.timerMode))
      .map((i) => ({ ...named(i, 'Timer'), mode: i.timerMode, running: i.running, endsAt: i.endsAt, remainingSec: i.remainingSec, startedAt: i.startedAt, elapsedSec: i.elapsedSec })),
  };
}
// Now playing: the owner's plugin reads the current song from Windows while the canvas has a widget for it.
const songs = new Map(); // ownerId -> { title, artist, playing, cover, from: deck connection }
function wantsSong(uid) {
  const list = widgetsOf(getScene(uid), 'music');
  return list.length ? { browser: list.some((w) => w.browser) } : null;
}
function musicMsg(uid) {
  const s = songs.get(uid), mine = [...(deckSockets.get(uid) || [])].filter((c) => c.userId === uid);
  const able = mine.filter((c) => { const [a, b] = c.version.split('.').map(Number); return a > 1 || (a === 1 && b >= 1); });
  return { type: 'widget', widget: 'music', song: s && s.title ? { title: s.title, artist: s.artist, playing: s.playing, cover: s.cover } : null,
    source: !mine.length ? 'none' : !able.length ? 'old' : able.every((c) => c.noSong) ? 'system' : 'ok' };
}
function setSong(uid, c, m) {
  if (c.userId !== uid) return; // only the streamer's own music, never a moderator's
  c.noSong = m.unsupported === true;
  const text = (v) => str(v, '', 200).replace(/\s+/g, ' ').trim(), cover = str(m.cover, '', 250000);
  const title = wantsSong(uid) ? text(m.title) : '';
  if (title) songs.set(uid, { title, artist: text(m.artist), playing: m.playing === true, cover: /^[A-Za-z0-9+/]+=*$/.test(cover) ? 'data:image/jpeg;base64,' + cover : '', from: c });
  else if (!songs.has(uid) || songs.get(uid).from === c || !title) songs.delete(uid);
  toWidgets(uid, musicMsg(uid));
}
const deckTimers = new Map(); // ownerId -> { soon, end }
function deckSoon(uid) {
  if (!deckSockets.get(uid)?.size) return;
  const t = deckTimers.get(uid) || {};
  deckTimers.set(uid, t);
  if (!t.soon) t.soon = setTimeout(() => { t.soon = null; deckPush(uid); }, 80);
}
function deckPush(uid) {
  const set = deckSockets.get(uid);
  if (!set || !set.size) return;
  const state = deckState(uid), want = wantsSong(uid), texts = new Map();
  for (const c of set) {
    if (!deckAllowed(uid, c)) { deckDeny(c.ws); continue; }
    const song = c.userId === uid ? want : null;
    if (!texts.has(song)) texts.set(song, JSON.stringify({ ...state, song }));
    const text = texts.get(song);
    if (c.last !== text) { c.last = text; c.ws.send({ ...state, song, now: Date.now() }); }
  }
  // Sounds end by themselves: look again when the next one does.
  const t = deckTimers.get(uid) || {};
  deckTimers.set(uid, t);
  clearTimeout(t.end);
  const snd = soundSnapshot(uid);
  const left = getScene(uid).sounds.filter((x) => snd[x.id] && snd[x.id].playing && !x.loop && x.duration).map((x) => x.duration - snd[x.id].time);
  if (left.length) t.end = setTimeout(() => deckPush(uid), Math.min(...left, 86400) * 1000 + 60);
}
function deckDeny(ws) { ws.send({ type: 'denied' }); ws.close(4003); }
setInterval(() => { // keeps the line open and notices people who lost access
  for (const [uid, set] of deckSockets) for (const c of set) if (deckAllowed(uid, c)) c.ws.send({ type: 'hb' }); else deckDeny(c.ws);
}, 25e3).unref();
function joinDeck(ws) {
  let c = null, uid = '';
  const late = setTimeout(() => { if (!c) ws.close(4001); }, 10e3);
  ws.onmessage = (text) => {
    if (text.length > (c ? 300000 : 4096)) return ws.close(1009); // song covers are the only big messages
    let m;
    try { m = JSON.parse(text); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (!c) {
      if (m.type !== 'auth') return;
      const hit = findDeckKey(m.key);
      if (!hit) return deckDeny(ws);
      clearTimeout(late);
      uid = hit.ownerId;
      c = { ws, userId: hit.userId, key: m.key, version: str(m.version, '', 20), last: '', hits: [] };
      if (!deckSockets.has(uid)) deckSockets.set(uid, new Set());
      deckSockets.get(uid).add(c);
      deckPush(uid);
      if (c.userId === uid) toRoom(uid, musicMsg(uid));
      return;
    }
    if (m.type !== 'do' && m.type !== 'song') return;
    const now = Date.now();
    c.hits = c.hits.filter((t) => now - t < 5000);
    if (!deckAllowed(uid, c)) return deckDeny(ws);
    if (m.type === 'song') { if (c.hits.length < 40) { c.hits.push(now); setSong(uid, c, m); } return; }
    let error = c.hits.length >= 40 ? 'Too fast' : '';
    c.hits.push(now);
    if (!error) error = deckDo(uid, users[c.userId], m);
    ws.send({ type: 'done', id: num(m.id, 0), ok: !error, error });
  };
  ws.onclose = () => {
    clearTimeout(late);
    if (!c) return;
    deckSockets.get(uid)?.delete(c);
    if (c.userId === uid) { if (songs.get(uid)?.from === c) songs.delete(uid); toWidgets(uid, musicMsg(uid)); }
  };
}
// One button press. Returns an error text, or '' when it worked.
function deckDo(uid, user, m) {
  const sc = getScene(uid), who = whoUser(uid, user), target = String(m.target || ''), op = String(m.op || '');
  if (m.cmd === 'scene') {
    const x = sc.scenes.find((y) => y.id === target);
    if (!x) return 'That scene is gone';
    if (switchScene(uid, x.id)) logActivity(uid, who, 'switched to', `scene “${x.name}”`, '');
    return '';
  }
  if (m.cmd === 'sound') {
    if (target === 'all') {
      for (const so of sc.sounds) setSoundState(uid, so.id, false, 0, 'deck');
      logActivity(uid, who, 'stopped', 'all sounds');
      return '';
    }
    const so = sc.sounds.find((y) => y.id === target);
    if (!so) return 'That sound is gone';
    const on = !!(soundSnapshot(uid)[so.id] || {}).playing;
    const play = op === 'play' || (op !== 'stop' && !on);
    if (play && !overlayCount(uid)) return 'The OBS overlay is not open';
    setSoundState(uid, so.id, play, 0, 'deck');
    logActivity(uid, who, play ? 'played' : 'stopped', `sound “${so.name}”`);
    return '';
  }
  if (m.cmd === 'trigger') {
    const t = sc.triggers.find((y) => y.id === target);
    if (!t) return 'That trigger is gone';
    fireTrigger(uid, t);
    logActivity(uid, who, 'ran', `trigger “${t.name}”`);
    return '';
  }
  if (m.cmd === 'show') {
    const [kind, id] = target.split(':');
    const items = sc.items.filter((it) => (kind === 'group' ? it.groupId === id : it.id === id));
    if (!items.length) return 'That is gone from the canvas';
    const show = op === 'show' || (op !== 'hide' && !items.some((it) => it.visible));
    if (show) showTarget(uid, target, 0);
    else {
      clearTimeout(hideTimers.get(uid + '|' + target));
      hideTimers.delete(uid + '|' + target);
      const ids = new Set(items.map((it) => it.id));
      serverChange(uid, (s2) => { for (const it of s2.items) if (ids.has(it.id)) it.visible = false; });
    }
    const g = kind === 'group' && sc.groups.find((y) => y.id === id);
    logActivity(uid, who, show ? 'showed' : 'hid', g ? `group “${g.name}”` : itemLabel(items[0]), kind === 'group' ? '' : id);
    return '';
  }
  if (m.cmd === 'timer') {
    const it = sc.items.find((y) => y.id === target && y.widget === 'timer' && DECK_TIMERS.includes(y.timerMode));
    if (!it) return 'That timer is gone';
    serverChange(uid, (s2) => timerCommand(s2.items.find((y) => y.id === it.id), op, num(m.sec, 60, -86400, 86400)));
    logActivity(uid, who, { reset: 'reset', add: 'changed' }[op] || (it.running ? 'paused' : 'started'), itemLabel(it), it.id);
    return '';
  }
  return 'Unknown button';
}
// Same as the timer buttons in the editor (timerCmd in editor.js).
function timerCommand(it, op, sec) {
  const now = Date.now(), count = it.timerMode === 'countup';
  if (op === 'reset') Object.assign(it, { running: false, remainingSec: it.durationSec, elapsedSec: 0, endsAt: 0, startedAt: 0 });
  else if (op === 'add') {
    if (count) { if (it.running) it.startedAt -= sec * 1000; else it.elapsedSec = Math.max(0, it.elapsedSec + sec); }
    else if (it.running) it.endsAt = Math.max(now, it.endsAt + sec * 1000);
    else it.remainingSec = Math.max(0, it.remainingSec + sec);
  } else if (it.running) {
    if (count) it.elapsedSec += Math.max(0, (now - it.startedAt) / 1000); else it.remainingSec = Math.max(0, (it.endsAt - now) / 1000);
    it.running = false;
  } else {
    if (count) it.startedAt = now; else { if (it.remainingSec <= 0) it.remainingSec = it.durationSec; it.endsAt = now + it.remainingSec * 1000; }
    it.running = true;
  }
}
// The plugin as Stream Deck installs it: a zip with the plugin folder inside, made from streamdeck/ when asked for.
function sendDeckPlugin(res) {
  const root = path.dirname(DECK_DIR), files = [];
  (function walk(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f); else files.push({ name: path.relative(root, f).split(path.sep).join('/'), data: fs.readFileSync(f) });
    }
  })(DECK_DIR);
  const zip = Zip.create(files);
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': zip.size, 'Content-Disposition': 'attachment; filename="Horizyx.streamDeckPlugin"', 'Cache-Control': 'no-store' });
  pipeline(zip.stream, res).catch(() => {});
}
// Scene buttons in an editor: { cmd: 'switch' | 'add' | 'edit' | 'order' | 'delete', … }
function sceneCommand(uid, conn, m) {
  const level = permOf(conn.user, uid);
  if ((level === 'run' && m.cmd !== 'switch' && !(m.cmd === 'offair' && !m.id)) || (level === 'nodelete' && m.cmd === 'delete')) {
    conn.ws.send({ type: 'denied', level });
    if (m.cmd === 'offair' || m.cmd === 'add') leaveOffair(uid, conn, ''); // their editor is waiting for an answer
    return;
  }
  const sc = getScene(uid);
  const cur = sc.scenes.find((x) => x.id === m.id);
  if (m.cmd === 'offair') { if (m.id && sc.scenes.some((x) => x.id === m.id)) enterOffair(uid, conn, m.id); else if (conn.offair) leaveOffair(uid, conn, ''); return; }
  if (m.cmd !== 'switch') autoBackup(uid, whoOf(conn).name);
  const log = (verb, name) => logActivity(uid, whoOf(conn), verb, `scene “${name}”`, '');
  if (m.cmd === 'switch') {
    const to = switchScene(uid, m.id);
    if (to) log('switched to', to.name);
  } else if (m.cmd === 'add') {
    if (sc.scenes.length >= MAX_SCENES) return;
    const name = str(m.name, '', 40).trim() || `Scene ${sc.scenes.length + 1}`;
    const id = newKey(8);
    if (m.offair && sc.scenes.length) { // prepared in private: starts as a copy of what this editor sees
      const base = ScenePatch.clone(conn.view || snapshot(uid).scene);
      if (m.empty) for (const it of base.items) if (Scenes.onStage(it, base.stage)) it.visible = false;
      getLayouts(uid)[id] = Scenes.capture(base);
      saveLayouts(uid);
      serverChange(uid, (s2) => { s2.scenes.push({ id, name, slide: true }); });
      log('added', name);
      enterOffair(uid, conn, id);
      return;
    }
    if (conn.offair) leaveOffair(uid, conn, '');
    keepActiveScene(uid);
    serverChange(uid, (s2) => {
      s2.scenes.push({ id, name, slide: true });
      s2.activeScene = id;
      if (m.empty) for (const it of s2.items) if (Scenes.onStage(it, s2.stage)) it.visible = false;
    });
    keepActiveScene(uid);
    log('added', name);
  } else if (m.cmd === 'edit' && cur) {
    const name = str(m.name, cur.name, 40).trim() || cur.name;
    serverChange(uid, (s2) => Object.assign(s2.scenes.find((x) => x.id === cur.id), { name, slide: bool(m.slide, cur.slide) }));
    if (name !== cur.name) log('renamed', name);
  } else if (m.cmd === 'order' && Array.isArray(m.ids)) {
    const pos = new Map(m.ids.map((id, n) => [id, n]));
    serverChange(uid, (s2) => s2.scenes.sort((a, b) => (pos.get(a.id) ?? 99) - (pos.get(b.id) ?? 99)));
  } else if (m.cmd === 'delete' && cur) {
    const n = sc.scenes.indexOf(cur);
    const next = sc.scenes[n + 1] || sc.scenes[n - 1];
    if (sc.activeScene === cur.id && next) switchScene(uid, next.id);
    serverChange(uid, (s2) => { s2.scenes = s2.scenes.filter((x) => x.id !== cur.id); });
    delete getLayouts(uid)[cur.id];
    saveLayouts(uid);
    log('deleted', cur.name);
  }
}
function fireTrigger(uid, t) {
  // The scene first: it resets what is on stream, then the other steps add to it.
  for (const a of t.actions) if (a.type === 'scene') switchScene(uid, a.scene);
  const sounds = new Set(getScene(uid).sounds.map((so) => so.id));
  for (const a of t.actions) {
    if (a.type === 'sound' && sounds.has(a.id)) setSoundState(uid, a.id, true, 0, 'trigger');
    else if (a.type === 'show') showTarget(uid, a.target, a.seconds);
    else if (a.type === 'move') moveTarget(uid, a.target, a.zone, a.seconds, a.slide, a.play);
  }
}
// DVD bounce hit a corner in an OBS overlay. Several overlays may be open (they bounce on their own): one hit a second counts.
const lastCorner = new Map();
function cornerHit(uid, ids) {
  const now = Date.now();
  if (now - (lastCorner.get(uid) || 0) < 1000) return;
  const sc = getScene(uid), have = new Map(sc.items.map((i) => [i.id, i]));
  const hit = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string' && have.has(id) && /^dvd/.test(have.get(id).fx || '')
    && ['both', 'trigger'].includes(have.get(id).cornerMode)); // set to sparks only (or nothing): no triggers
  if (!hit.length) return;
  lastCorner.set(uid, now);
  const first = have.get(hit[0]), g = first.groupId && sc.groups.find((x) => x.id === first.groupId);
  handleTwitchEvent(uid, { kind: 'corner', ids: hit, groups: [...new Set(hit.map((id) => have.get(id).groupId).filter(Boolean))],
    user: { name: g ? g.name : first.name || 'DVD bounce', login: '' }, text: '' }).catch((e) => console.error('Corner trigger failed:', e.message));
}
async function handleTwitchEvent(uid, ev, simulated = false) {
  const sc = getScene(uid);
  const now = Date.now();
  if (ev.kind === 'clear') { clearChat(uid, ev); return []; }
  if (!simulated) countStats(uid, ev);
  if (!simulated && ev.kind === 'message') { treeMods(uid, ev); if (ev.bits) treeEarn(uid, ev, 'bits', ev.bits); treeCommand(uid, ev); }
  if (!simulated && ev.kind === 'gift') treeEarn(uid, ev, 'gifts', ev.count || 1);
  feedWidgets(uid, sc, ev, simulated).catch((e) => console.error('Widget update failed:', e.message));
  const fired = [];
  for (const t of sc.triggers) {
    if (t.enabled && triggerMatches(t, ev) && cooldownOk(uid, t, ev, now)) { fireTrigger(uid, t); fired.push(t.name); }
  }
  // Everything except ordinary chat goes to the activity list in the Triggers tab.
  if (ev.kind !== 'message' || fired.length || ev.bits || simulated) {
    const item = {
      at: now, kind: ev.kind === 'message' && ev.bits ? 'cheer' : ev.kind, user: ev.user.name || ev.user.login || '', text: String(ev.text || '').slice(0, 200),
      bits: ev.bits || 0, viewers: ev.viewers || 0, count: ev.count || 0, months: ev.months || 0,
      reward: ev.reward ? { title: ev.reward.title, cost: ev.reward.cost } : null, fired, simulated,
    };
    const list = recentEvents.get(uid) || [];
    list.unshift(item);
    list.length = Math.min(list.length, 30);
    recentEvents.set(uid, list);
    toRoom(uid, { type: 'twitch-event', event: item });
  }
  // Emotes from chat on stream (after the triggers: looking up 7TV/BTTV/FFZ names may take a moment the first time).
  if (ev.kind === 'message' && sc.emoteFx.enabled && (overlayCount(uid) || simulated)) {
    const fx = sc.emoteFx;
    const needMap = fx.sources['7tv'] || fx.sources.bttv || fx.sources.ffz;
    const map = needMap ? await twitch.wordMap(channelsOf(uid).length ? channelsOf(uid) : [ev.channel]).catch(() => null) : null;
    const found = twitch.emotesInMessage(ev, map, fx.sources).slice(0, fx.perMessage);
    if (found.length) toOverlays(uid, { type: 'emotes', list: found.map((e) => (e.over.length ? [e.url, ...e.over] : e.url)) });
  }
  return fired;
}

// ---------------------------------------------------------------- widgets + Live tab
const chatBuffers = new Map(); // ownerId -> last chat lines (chat widget after a reload, Live tab)
const sessionStats = new Map(); // ownerId -> counts since the stream started (or since reset)
const liveInfo = new Map();    // ownerId -> { live, title, game, viewers, startedAt, … }
const widgetsOf = (sc, kind) => sc.items.filter((it) => it.type === 'widget' && it.widget === kind);
function toWidgets(uid, msg, overlaysToo = true) {
  toRoom(uid, msg);
  if (overlaysToo) toOverlays(uid, msg);
}
// ---------------------------------------------------------------- bauble tree
// Viewers earn tokens with bits (bitsPerToken each, leftover bits carry over) and spend them on a public page:
// pick a free spot on the tree and one of the streamer's baubles. Stored in tree.json next to the scene:
// { viewers: { login: { name, tokens, bits } }, placed: { itemId: { spotId: { src, by, at, mod } } }, mods: { login: true } }
const treeFile = (uid) => path.join(userDir(uid), 'tree.json');
const treeStores = new Map();
function treeStore(uid) {
  let t = treeStores.get(uid);
  if (!t) {
    t = readJson(treeFile(uid), {});
    if (!t.viewers || typeof t.viewers !== 'object') t.viewers = {};
    if (!t.placed || typeof t.placed !== 'object') t.placed = {};
    if (!t.mods || typeof t.mods !== 'object') t.mods = {};
    treeStores.set(uid, t);
  }
  return t;
}
const saveTree = (uid) => writeSoon(treeFile(uid), () => JSON.stringify(treeStore(uid)));
function treeKeyOf(u) {
  if (!u.treeKey) { u.treeKey = newKey(12); saveUsers(); }
  return u.treeKey;
}
function ownerByTreeKey(key) {
  if (!key) return null;
  for (const u of Object.values(users)) if (u.treeKey && safeEqual(u.treeKey, key)) return u;
  return null;
}
const treeLink = (uid) => `${cfg.baseUrl}/tree/${treeKeyOf(users[uid])}`;
const treesOf = (uid) => widgetsOf(getScene(uid), 'tree');
// What hangs on the trees, for the overlay and the editors: pictures only, no names.
function treeMsg(uid) {
  const placed = {};
  for (const [item, spots] of Object.entries(treeStore(uid).placed)) {
    placed[item] = {};
    for (const [spot, p] of Object.entries(spots)) placed[item][spot] = p.src;
  }
  return { type: 'widget', widget: 'tree', placed };
}
const fillMsg = (tpl, v) => String(tpl || '').replace(/\{(\w+)\}/g, (all, k) => (Object.hasOwn(v, k) ? String(v[k]) : all));

// Cheers and gifted subs give tokens (settings of the first tree): every bitsPerToken bits, and every giftsPerToken
// gifted subs (0 = gifts don't count), is one token. What is left over waits for the next cheer or gift.
function treeEarn(uid, ev, kind, amount) {
  const tree = treesOf(uid)[0];
  const login = String(ev.user.login || '').toLowerCase();
  const per = kind === 'gifts' ? tree && tree.giftsPerToken : tree && tree.bitsPerToken;
  if (!tree || !per || !login || /^ananonymous(cheerer|gifter)$/.test(login) || !(amount > 0)) return;
  const st = treeStore(uid);
  const v = st.viewers[login] || (st.viewers[login] = { name: login, tokens: 0, bits: 0 });
  v.name = ev.user.name || v.name;
  v[kind] = (v[kind] || 0) + amount;
  const got = Math.floor(v[kind] / per);
  v[kind] -= got * per;
  v.tokens += got;
  saveTree(uid);
  toRoom(uid, { type: 'tree-viewers' });
  if (got) treeChat(uid, tree.msgToken, { name: v.name, login, tokens: got, total: v.tokens, link: treeLink(uid) });
}
// Spots can be reserved for moderators: each one may hang one bauble there per tree, without a token.
// A moderator is someone with the mod badge in the streamer's own chat (kept as they chat), or added to this canvas.
function treeMods(uid, ev) {
  const login = String(ev.user.login || '').toLowerCase();
  if (!login || !treesOf(uid).length || ev.channel !== homeChannel(uid)) return;
  const mods = treeStore(uid).mods, is = !!(ev.user.moderator || ev.user.broadcaster);
  if (is === Object.hasOwn(mods, login)) return;
  if (is) mods[login] = true; else delete mods[login];
  saveTree(uid);
}
function isTreeMod(uid, login) {
  const u = users[uid];
  return !!login && !!u && (login === loginOf(u) || login === homeChannel(uid) || (u.mods || []).includes(login) || Object.hasOwn(treeStore(uid).mods, login));
}
const modUsed = (uid, itemId, login) => Object.values(treeStore(uid).placed[itemId] || {}).some((p) => p.mod && p.by === login);
// Hang a bauble. Returns an error message, or '' when it worked.
function treePlace(uid, { login, name }, itemId, spotId, baubleId) {
  const tree = treesOf(uid).find((t) => t.id === itemId);
  if (!tree) return 'This tree is gone.';
  if (!tree.open) return 'The tree is closed right now.';
  const spot = tree.spots.find((s) => s.id === spotId), bauble = tree.baubles.find((b) => b.id === baubleId);
  if (!spot) return 'That spot is gone.';
  if (!bauble) return 'Pick one of the baubles.';
  const st = treeStore(uid), v = st.viewers[login];
  if (spot.mod && !isTreeMod(uid, login)) return 'This spot is reserved for moderators.';
  if (spot.mod && modUsed(uid, itemId, login)) return 'You already hung your moderator bauble. Each moderator gets one.';
  if (!spot.mod && (!v || v.tokens < 1)) return 'You have no bauble token. Cheer bits on stream to get one.';
  const on = st.placed[itemId] || (st.placed[itemId] = {});
  if (on[spotId]) return 'Someone was faster: that spot is taken. Pick another one.';
  on[spotId] = { src: bauble.src || bauble.art, by: login, at: Date.now(), ...(spot.mod ? { mod: true } : {}) };
  if (!spot.mod) v.tokens -= 1;
  saveTree(uid);
  toWidgets(uid, treeMsg(uid));
  toRoom(uid, { type: 'tree-viewers' });
  const left = v ? v.tokens : 0;
  treeChat(uid, tree.msgPlaced, { name: (v && v.name) || name || login, login, tokens: left, total: left, link: treeLink(uid) });
  return '';
}
// Posting in chat: the streamer allows it once (Connect in the tree's settings). Messages go out as the streamer's
// account through the app's own token, so no token of theirs is stored. Only into their own channel.
async function sendChat(uid, text) {
  const u = users[uid];
  text = String(text || '').trim().slice(0, 500);
  if (!text || !u || u.provider !== 'twitch' || !u.chatBot || u.chatBot.revoked || !twitchEnabled) return false;
  if (channelFor(uid) !== homeChannel(uid)) return false; // switched to the second channel: not ours to post in
  const id = uid.replace(/^tw_/, '');
  try {
    const j = await twitch.helix('/chat/messages', { method: 'POST', body: { broadcaster_id: id, sender_id: id, message: text } });
    const r = j.data && j.data[0];
    if (r && r.is_sent === false) console.error('Chat message dropped:', r.drop_reason && r.drop_reason.message);
    return !!(r && r.is_sent);
  } catch (e) {
    console.error('Chat message failed:', e.message);
    if (e.status === 401 || e.status === 403) { u.chatBot = { ...u.chatBot, revoked: true }; saveUsers(); toRoom(uid, { type: 'tree-viewers' }); }
    return false;
  }
}
const chatSent = new Map(); // uid -> last time, so a burst of cheers doesn't flood chat
function treeChat(uid, tpl, vars) {
  const text = fillMsg(tpl, vars);
  if (!text.trim()) return;
  const now = Date.now(), last = chatSent.get(uid) || 0;
  chatSent.set(uid, Math.max(now, last + 1200));
  setTimeout(() => sendChat(uid, text), Math.max(0, last + 1200 - now));
}
// "!tree" in chat: how many tokens you have, and the link.
const treeAsked = new Map(); // uid|login -> time
function treeCommand(uid, ev) {
  const tree = treesOf(uid)[0];
  if (!tree || !users[uid] || !users[uid].chatBot) return;
  if (String(ev.text || '').trim().toLowerCase().split(/\s/)[0] !== tree.command) return;
  const login = String(ev.user.login || '').toLowerCase(), key = uid + '|' + login, now = Date.now();
  if (now - (treeAsked.get(key) || 0) < 20e3) return;
  treeAsked.set(key, now);
  if (treeAsked.size > 5000) treeAsked.clear();
  const v = treeStore(uid).viewers[login];
  const name = ev.user.name || login;
  treeChat(uid, v && v.tokens
    ? `@${name} you have ${v.tokens} bauble token${v.tokens === 1 ? '' : 's'}. Hang ${v.tokens === 1 ? 'it' : 'them'} on the tree: {link}`
    : `@${name} cheer ${tree.bitsPerToken} bits${tree.giftsPerToken ? ` or gift ${tree.giftsPerToken} sub${tree.giftsPerToken === 1 ? '' : 's'}` : ''} for a bauble token, then hang it on the tree: {link}`, { link: treeLink(uid) });
}

// The viewer's identity on the tree page: a signed cookie, set after logging in with Twitch (identity only, no scopes).
function viewerCookieValue(v) {
  const body = Buffer.from(JSON.stringify({ login: v.login, name: v.name, exp: Date.now() + 30 * 864e5 })).toString('base64url');
  return body + '.' + crypto.createHmac('sha256', secrets.viewer).update(body).digest('base64url');
}
function currentViewer(req) {
  const c = parseCookies(req).sc_viewer || '';
  const [body, sig] = c.split('.');
  if (!body || !sig || !safeEqual(sig, crypto.createHmac('sha256', secrets.viewer).update(body).digest('base64url'))) return null;
  try {
    const v = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return v && v.exp > Date.now() && LOGIN_RE.test(v.login) ? v : null;
  } catch { return null; }
}
// Everything the viewer page needs: the trees (picture, spots, baubles, what hangs where) and the viewer's tokens.
function treePage(uid, viewer) {
  const u = users[uid], st = treeStore(uid);
  const trees = treesOf(uid).filter((t) => t.treeSrc).map((t) => ({
    id: t.id, name: t.name, src: t.treeSrc, w: t.w, h: t.h, open: t.open, size: t.baubleSize,
    spots: t.spots, baubles: t.baubles, placed: Object.fromEntries(Object.entries(st.placed[t.id] || {}).map(([k, p]) => [k, p.src])),
  }));
  const v = viewer && st.viewers[viewer.login], mod = !!viewer && isTreeMod(uid, viewer.login);
  const first = treesOf(uid)[0], cost = first ? first.bitsPerToken : 0, gifts = first ? first.giftsPerToken : 0;
  return {
    streamer: u.displayName || u.login || 'the streamer', channel: homeChannel(uid), trees, cost, gifts,
    me: viewer ? { login: viewer.login, name: viewer.name, tokens: v ? v.tokens : 0, bits: v ? v.bits : 0, gifts: v ? v.gifts || 0 : 0,
      mod, modFree: mod ? trees.filter((t) => !modUsed(uid, t.id, viewer.login)).map((t) => t.id) : [] } : null,
    login: twitchEnabled ? 'twitch' : cfg.allowLocalLogin ? 'local' : '',
  };
}

function newStats() { return { since: Date.now(), follows: 0, subs: 0, gifts: 0, bits: 0, raids: 0, redeems: 0, messages: 0, chatters: new Set() }; }
const statsView = (st) => st && ({ since: st.since, follows: st.follows, subs: st.subs, gifts: st.gifts, bits: st.bits, raids: st.raids, redeems: st.redeems, messages: st.messages, chatters: st.chatters.size });
let statsTimers = new Map();
function countStats(uid, ev) {
  if (!sessionStats.has(uid)) sessionStats.set(uid, newStats());
  const st = sessionStats.get(uid);
  if (ev.kind === 'message') {
    st.messages++;
    if (ev.user.login && st.chatters.size < 100000) st.chatters.add(ev.user.login);
    if (ev.bits) st.bits += ev.bits;
  } else if (ev.kind === 'follow') st.follows++;
  else if (ev.kind === 'sub') st.subs++;
  else if (ev.kind === 'gift') st.gifts += ev.count || 1;
  else if (ev.kind === 'raid') st.raids++;
  else if (ev.kind === 'redeem') st.redeems++;
  if (!statsTimers.has(uid)) {
    statsTimers.set(uid, setTimeout(() => { statsTimers.delete(uid); toRoom(uid, { type: 'live-stats', stats: statsView(sessionStats.get(uid)) }); }, 1000));
  }
}
// Twitch polls and predictions: the latest of each (and the Test button's), for the polls widget.
const votes = new Map(); // ownerId -> { poll, prediction, test }
const votesMsg = (uid) => ({ type: 'widget', widget: 'votes', votes: Object.values(votes.get(uid) || {}) });
const VOTE_STEP = { open: 0, locked: 1, done: 2, canceled: 2 };
const voteTimers = new Map(); // ownerId|slot -> timeout
function setVote(uid, v, slot = v.kind) {
  const mine = votes.get(uid) || {}, old = mine[slot];
  const total = (x) => x.options.reduce((n, o) => n + o.n, 0);
  if (old && old.id === v.id) {
    // Twitch may deliver messages late or out of order: never go back.
    if (VOTE_STEP[v.state] < VOTE_STEP[old.state] || (v.state === 'open' && total(v) < total(old)) || (VOTE_STEP[old.state] === 2)) return;
    if (!v.endsAt) v.endsAt = old.endsAt;
  } else if (old && old.startedAt > v.startedAt) return;
  v.at = old && old.id === v.id && old.state === v.state ? old.at : Date.now(); // since when it is in this state
  mine[slot] = v;
  votes.set(uid, mine);
  toWidgets(uid, votesMsg(uid));
  // If the closing message never arrives, close a poll ourselves a little after its end.
  const key = uid + '|' + slot;
  clearTimeout(voteTimers.get(key));
  voteTimers.delete(key);
  if (v.kind === 'poll' && v.state === 'open' && v.endsAt) {
    voteTimers.set(key, setTimeout(() => {
      const best = Math.max(0, ...v.options.map((o) => o.n));
      setVote(uid, { ...v, state: 'done', winners: v.options.filter((o) => best && o.n === best).map((o) => o.id) }, slot);
    }, Math.min(Math.max(0, v.endsAt - Date.now()) + 20e3, 2 ** 31 - 1)));
  }
}
// Test button: a short made-up poll or prediction, here and on stream.
function testVote(uid, kind) {
  const poll = kind === 'poll', id = newKey(6), start = Date.now();
  const names = poll ? ['Cave of doom', 'Cozy farm', 'Chaos mode', 'You choose!'] : ['Yes, easily', 'No way'];
  const n = names.map(() => 0);
  const send = (state, winners = []) => setVote(uid, {
    kind, id, title: poll ? 'What should we play next?' : 'Will we beat this boss?', state, startedAt: start, endsAt: start + 9000, winners,
    options: names.map((title, i) => ({ id: String(i), title, n: n[i], users: poll ? 0 : Math.ceil(n[i] / 900), color: poll ? '' : i ? 'pink' : 'blue' })),
  }, 'test');
  send('open');
  for (let k = 1; k <= 10; k++) setTimeout(() => { n.forEach((_, i) => { n[i] += Math.floor(Math.random() * (poll ? 9 : 4000) * (i === 1 ? 1.6 : 1)); }); send('open'); }, k * 800);
  if (!poll) setTimeout(() => send('locked'), 9000);
  setTimeout(() => send('done', poll ? [String(n.indexOf(Math.max(...n)))] : ['0']), poll ? 9200 : 12000);
}
function clearChat(uid, ev) {
  const buf = chatBuffers.get(uid) || [];
  const keep = buf.filter((l) => !(ev.all || (ev.msgId && l.id === ev.msgId) || (ev.login && l.login === ev.login)));
  chatBuffers.set(uid, keep);
  toWidgets(uid, { type: 'widget', widget: 'clear', msgId: ev.msgId || '', login: ev.login || '', all: !!ev.all });
}
async function feedWidgets(uid, sc, ev, simulated) {
  // Chat lines: chat widgets on stream, and the Live tab in the editor.
  if (ev.kind === 'message') {
    const chatWidgets = widgetsOf(sc, 'chat');
    if (chatWidgets.length || rooms.get(uid)?.size) {
      const map = await twitch.wordMap(channelsOf(uid).length ? channelsOf(uid) : [ev.channel]).catch(() => null);
      const line = {
        id: ev.id || newKey(6), login: ev.user.login, name: ev.user.name || ev.user.login, color: ev.user.color || '',
        parts: twitch.messageParts(ev, map), action: !!ev.action, at: Date.now(),
        badges: ['broadcaster', 'moderator', 'vip', 'subscriber'].filter((b) => ev.user[b]),
      };
      if (!simulated) {
        const buf = chatBuffers.get(uid) || [];
        buf.push(line);
        if (buf.length > 80) buf.splice(0, buf.length - 80);
        chatBuffers.set(uid, buf);
      }
      toWidgets(uid, { type: 'widget', widget: 'chat', line }, chatWidgets.length > 0);
    }
    // Shoutouts: "!so somebody" from a mod or the streamer.
    const words = ev.text.trim().split(/\s+/);
    const cmd = (words[0] || '').toLowerCase();
    const so = widgetsOf(sc, 'shoutout').filter((w) => w.command === cmd);
    if (so.length && words[1] && (ev.user.moderator || ev.user.broadcaster)) {
      const card = await twitch.userCard(words[1].replace(/^@/, '')).catch(() => null);
      if (card) toWidgets(uid, { type: 'widget', widget: 'shoutout', command: cmd, card });
    }
  }
  // Alerts.
  const alertKind = ev.kind === 'message' ? (ev.bits ? 'cheer' : null) : ev.kind;
  if (alertKind && ['follow', 'sub', 'gift', 'raid', 'cheer', 'redeem'].includes(alertKind) && widgetsOf(sc, 'alerts').length) {
    toWidgets(uid, { type: 'widget', widget: 'alert', alert: {
      kind: alertKind, name: ev.user.name || ev.user.login || 'Someone',
      amount: alertKind === 'cheer' ? ev.bits : alertKind === 'gift' ? ev.count : alertKind === 'raid' ? ev.viewers : alertKind === 'sub' ? ev.months : 0,
      months: ev.months || 0, reward: ev.reward ? ev.reward.title : '', message: alertKind === 'raid' ? '' : String(ev.text || '').replace(alertKind === 'cheer' ? /(^|\s)[a-z]+\d+(?=\s|$)/gi : /$^/, ' ').replace(/\s+/g, ' ').trim().slice(0, 300),
    } });
  }
  // Subathon timers get more time for subs, gift subs, bits and follows.
  if (!simulated) {
    const subathons = widgetsOf(sc, 'timer').filter((t) => t.timerMode === 'subathon');
    if (subathons.length) {
      const ids = new Set(subathons.map((t) => t.id));
      const extra = (t) => ev.kind === 'sub' ? t.addSub : ev.kind === 'gift' ? t.addGift * (ev.count || 1)
        : ev.kind === 'follow' ? t.addFollow : ev.kind === 'message' && ev.bits ? t.addBits * (ev.bits / 100) : 0;
      if (subathons.some((t) => extra(t) > 0)) {
        const now = Date.now();
        serverChange(uid, (s2) => {
          for (const t of s2.items) {
            if (!ids.has(t.id)) continue;
            const add = extra(t);
            if (!add) continue;
            if (t.running) {
              let left = Math.max(0, (t.endsAt - now) / 1000) + add;
              if (t.maxSec) left = Math.min(left, t.maxSec);
              t.endsAt = now + left * 1000;
            } else {
              t.remainingSec = t.maxSec ? Math.min(t.remainingSec + add, t.maxSec) : t.remainingSec + add;
            }
          }
        });
      }
    }
  }
  // Goals count up by themselves.
  if (!simulated) {
    const add = { follows: ev.kind === 'follow' ? 1 : 0, subs: ev.kind === 'sub' ? 1 : ev.kind === 'gift' ? ev.count || 1 : 0, bits: ev.kind === 'message' ? ev.bits || 0 : 0 };
    const goals = widgetsOf(sc, 'goal').filter((g) => add[g.goalKind] > 0);
    if (goals.length) {
      const ids = new Set(goals.map((g) => g.id));
      serverChange(uid, (s2) => { for (const it of s2.items) if (ids.has(it.id)) it.current += add[it.goalKind]; });
    }
  }
}
// Stream info for the Live tab: polled for canvases in use (needs the Twitch app keys).
async function pollLive() {
  if (!twitch.enabled) return;
  for (const uid of activeCanvases()) {
    const ch = channelFor(uid);
    if (!ch) continue;
    try {
      const info = await twitch.streamInfo(ch);
      if (!info) continue;
      const prev = liveInfo.get(uid);
      // A new stream starts a new session.
      if (info.live && (!prev || prev.startedAt !== info.startedAt)) {
        const st = sessionStats.get(uid);
        if (!st || st.since < Date.parse(info.startedAt)) sessionStats.set(uid, Object.assign(newStats(), { since: Date.parse(info.startedAt) }));
      }
      liveInfo.set(uid, { ...info, channel: ch, at: Date.now() });
      // Uptime timers follow the stream: they start when it starts, and show offline when it ends.
      const startMs = info.live ? Date.parse(info.startedAt) || 0 : 0;
      const up = widgetsOf(getScene(uid), 'timer').filter((t) => t.timerMode === 'uptime' && t.startedAt !== startMs);
      if (up.length) { const ids = new Set(up.map((t) => t.id)); serverChange(uid, (s2) => { for (const t of s2.items) if (ids.has(t.id)) t.startedAt = startMs; }); }
      toRoom(uid, { type: 'live', info: liveInfo.get(uid), stats: statsView(sessionStats.get(uid)) });
    } catch (e) { /* try again next round */ }
  }
}
setInterval(pollLive, 60e3).unref();
function liveSnapshot(uid) {
  if (!sessionStats.has(uid)) sessionStats.set(uid, newStats());
  return { enabled: twitch.enabled, info: liveInfo.get(uid) || null, stats: statsView(sessionStats.get(uid)), chat: chatBuffers.get(uid) || [], overlays: overlayCount(uid) };
}
const SAMPLE_ALERTS = [
  { kind: 'follow', amount: 0 }, { kind: 'sub', amount: 3 }, { kind: 'gift', amount: 5 },
  { kind: 'raid', amount: 42 }, { kind: 'cheer', amount: 500 }, { kind: 'redeem', amount: 0, reward: 'Hydrate!' },
];

// EventSub: notifications we already handled (Twitch may send one twice).
const seenEventIds = new Set();

setInterval(() => {
  for (const set of overlayStreams.values()) for (const res of set) res.write(': ping\n\n');
  for (const set of overlaySockets.values()) {
    for (const ws of set) {
      if (!ws.alive) { ws.close(1001); continue; }
      ws.alive = false;
      ws.ping();
    }
  }
  for (const room of rooms.values()) {
    for (const c of room) {
      if (!c.ws.alive) { c.ws.close(1001); continue; }
      c.ws.alive = false;
      c.ws.ping();
    }
  }
}, 25000).unref();

// Playback state of Studio sounds. Kept in memory only: a server restart stops everything.
const soundStates = new Map(); // ownerId -> Map(soundId -> { playing, time, at })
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

// ---------------------------------------------------------------- http helpers
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) { try { out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim()); } catch { /* bad cookie */ } }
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
  if (to.startsWith('/') && !to.startsWith('//')) to = basePath + to;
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
async function readJsonBody(req, limit = 1024 * 1024) {
  const buf = await readBody(req, limit);
  try { return JSON.parse(buf.toString('utf8') || '{}'); }
  catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

// Pages get the app's path prefix: links and scripts point under it, and scripts read window.SC_BASE.
function serveHtml(req, res, file, headers, fill = {}) {
  fs.readFile(file, 'utf8', (err, text) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('Not found'); return; }
    if (basePath) text = text.replace(/((?:href|src|action)=")\/(?!\/)/g, `$1${basePath}/`);
    text = text.replace(/\{\{BASE\}\}/g, basePath)
      .replace(/\{\{URL\}\}/g, cfg.baseUrl).replace(/\{\{ORIGIN\}\}/g, new URL(cfg.baseUrl).origin) // link previews need full addresses
      .replace(/\{\{([A-Z]+)\}\}/g, (all, k) => (Object.hasOwn(fill, k) ? fill[k] : all))
      .replace('<head>', `<head>\n<script>window.SC_BASE = ${JSON.stringify(basePath)};</script>`);
    const body = Buffer.from(text, 'utf8');
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Length': body.length, ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  });
}
function serveFile(req, res, file, { cache = 'no-cache', headers = {} } = {}) {
  if (path.extname(file).toLowerCase() === '.html') return serveHtml(req, res, file, headers);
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

// ---------------------------------------------------------------- landing page (the domain root, see lib/landing.js)
const LANDING_FILE = path.join(DATA_DIR, 'landing.json');
let landingData = null;
const landing = () => landingData || (landingData = Landing.clean(readJson(LANDING_FILE, null), cfg.adminLogins[0] || '', false));
// Pictures for the front page, uploaded by admins. Saving the page removes the ones it no longer uses.
const LANDING_IMG = path.join(DATA_DIR, 'landing');
async function landingUpload(req, res) {
  const buf = await readBody(req, 12 * 1024 * 1024);
  const ext = buf.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ? 'png' : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'jpg'
    : /^GIF8[79]a/.test(buf.toString('latin1', 0, 6)) ? 'gif' : buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP' ? 'webp' : null;
  if (!ext) return sendJson(res, 400, { error: 'Please use a PNG, JPG, GIF or WebP picture' });
  const name = crypto.randomBytes(12).toString('hex') + '.' + ext;
  await fs.promises.mkdir(LANDING_IMG, { recursive: true });
  await fs.promises.writeFile(path.join(LANDING_IMG, name), buf);
  sendJson(res, 200, { img: name });
}
async function landingTidy() {
  const used = new Set(Landing.images(landing()));
  for (const f of await fs.promises.readdir(LANDING_IMG).catch(() => [])) {
    if (!Landing.IMG.test(f) || used.has(f)) continue;
    const file = path.join(LANDING_IMG, f), st = await fs.promises.stat(file).catch(() => null);
    if (st && Date.now() - st.mtimeMs > 24 * 3600e3) fs.unlink(file, () => {}); // newer ones may belong to a page still being edited
  }
}
// Is the channel live? Asked at most every 45 seconds, however many people look at the page.
let liveCache = { channel: '', at: 0, value: null };
function landingLive() {
  const { channel } = landing();
  if (!channel || !twitchEnabled) return Promise.resolve({ live: false });
  if (liveCache.channel !== channel || Date.now() - liveCache.at > 45e3) {
    liveCache = { channel, at: Date.now(), value: twitch.streamInfo(channel)
      .then((i) => (i && i.live ? { live: true, channel, title: i.title || '', game: i.game || '', viewers: i.viewers || 0, startedAt: i.startedAt, thumbnail: i.thumbnail } : { live: false }))
      .catch(() => ({ live: false })) };
  }
  return liveCache.value;
}
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);

function currentUser(req) {
  const sid = parseCookies(req).sc_sid;
  const s = sid && sessions[sid];
  if (!s || Date.now() - s.created > SESSION_TTL) return null;
  return users[s.uid] || null;
}
function startSession(res, user, extraCookies = []) {
  const sid = newKey(32);
  sessions[sid] = { uid: user.id, created: Date.now() };
  saveSessions();
  return [cookie('sc_sid', sid, SESSION_TTL / 1000), ...extraCookies];
}
// WebSockets aren't covered by SameSite cookies: only accept them from our own pages.
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return false;
  try { return new URL(origin).host === req.headers.host || origin === new URL(cfg.baseUrl).origin; } catch { return false; }
}

// ---------------------------------------------------------------- media upload (into the canvas owner's storage)
function handleUpload(req, res, owner) {
  let name = 'file';
  try { name = decodeURIComponent(String(req.headers['x-filename'] || 'file')); } catch { /* keep default */ }
  const ext = path.extname(name).toLowerCase().slice(1);
  const kind = MEDIA_EXT[ext];
  if (!kind) return sendJson(res, 415, { error: `Unsupported file type ".${ext}". Use images, GIFs, videos or sound files.` });
  const MB = 1024 * 1024;
  // Per-canvas storage quota. If it's full, first clear out files nothing uses any more.
  const incoming = Number(req.headers['content-length'] || 0);
  let used = mediaUsage(owner.id);
  if (used + incoming > cfg.maxStorageMB * MB) { collectUserGarbage(owner.id); used = mediaUsage(owner.id); }
  const room = cfg.maxStorageMB * MB - used;
  if (incoming > room) {
    return sendJson(res, 413, { error: `Not enough storage left (${Math.round(used / MB)} of ${cfg.maxStorageMB} MB used). Delete some media first.` });
  }
  const limit = Math.min(cfg.maxUploadMB * MB, room);
  if (incoming > cfg.maxUploadMB * MB) return sendJson(res, 413, { error: `File is larger than ${cfg.maxUploadMB} MB` });

  const dir = mediaDir(owner.id);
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
  req.on('data', (c) => { size += c.length; if (size > limit) { fail(413, size > cfg.maxUploadMB * MB ? `File is larger than ${cfg.maxUploadMB} MB` : 'Not enough storage left'); req.destroy(); } });
  req.on('aborted', () => fail(400, 'Upload aborted'));
  out.on('error', () => fail(500, 'Could not write file'));
  out.on('finish', () => {
    if (failed) return;
    if (size === 0) { fs.unlink(tmp, () => {}); return sendJson(res, 400, { error: 'Empty file' }); }
    fs.rename(tmp, dest, (err) => {
      if (err) return sendJson(res, 500, { error: 'Could not save file' });
      addToLibrary(owner.id, file, { name: name.replace(/\.[^.]+$/, '').slice(0, 120) || kind, kind, size });
      sendJson(res, 200, { src: `/media/${owner.id}/${file}`, kind, name });
    });
  });
  req.pipe(out);
}

// ---------------------------------------------------------------- Twitch clips
// Accepts clips.twitch.tv/Slug, twitch.tv/<channel>/clip/Slug, …/embed?clip=Slug or just the slug.
function clipSlug(input) {
  const t = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{4,120}$/.test(t)) return t;
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : 'https://' + t);
    if (!/(^|\.)twitch\.tv$/i.test(u.hostname)) return '';
    const q = u.searchParams.get('clip');
    if (q && /^[A-Za-z0-9_-]{4,120}$/.test(q)) return q;
    const parts = u.pathname.split('/').filter(Boolean);
    const i = parts.indexOf('clip');
    const slug = /^clips\./i.test(u.hostname) ? parts[0] : i >= 0 ? parts[i + 1] : '';
    return slug && /^[A-Za-z0-9_-]{4,120}$/.test(slug) && slug !== 'embed' ? slug : '';
  } catch { return ''; }
}
// Clips are shown with Twitch's official clip player (embed). The title and size come from the
// Twitch API when the app keys are set.
async function clipInfo(input) {
  const slug = clipSlug(input);
  if (!slug) throw Object.assign(new Error("That doesn't look like a Twitch clip link"), { status: 400 });
  const out = { slug, url: `https://clips.twitch.tv/embed?clip=${encodeURIComponent(slug)}`, name: 'Twitch clip', duration: 0, by: '' };
  if (twitch.enabled) {
    const j = await twitch.helix('/clips?id=' + encodeURIComponent(slug)).catch(() => null);
    const c = j && j.data && j.data[0];
    if (!c && j) throw Object.assign(new Error('Twitch did not find that clip'), { status: 404 });
    if (c) Object.assign(out, { name: c.title || out.name, duration: c.duration || 0, by: c.broadcaster_name || '' });
  }
  return out;
}

// ---------------------------------------------------------------- twitch oauth
async function twitchCallback(req, res, url) {
  const cookies = parseCookies(req);
  const state = url.searchParams.get('state');
  const clearState = [cookie('sc_state', '', 0), cookie('sc_flow', '', 0), cookie('sc_next', '', 0)];
  const flow = ['events', 'chat', 'viewer'].includes(cookies.sc_flow) ? cookies.sc_flow : 'login';
  // A viewer logging in on a bauble tree page goes back to that page, also when something went wrong.
  const treeKey = flow === 'viewer' && /^[A-Za-z0-9_-]{1,40}$/.test(cookies.sc_next || '') ? cookies.sc_next : '';
  const failTo = (msg) => (flow === 'viewer' ? `/tree/${treeKey}?error=` : '/login?error=') + encodeURIComponent(msg);
  if (url.searchParams.get('error')) {
    return redirect(res, failTo(url.searchParams.get('error_description') || 'Login cancelled'), { 'Set-Cookie': clearState });
  }
  if (!state || !cookies.sc_state || !safeEqual(state, cookies.sc_state)) {
    return redirect(res, failTo('Login expired, please try again'), { 'Set-Cookie': clearState });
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
    if (flow === 'viewer') {
      // Only who they are: no scopes, and the token is thrown away right after reading the profile.
      fetch('https://id.twitch.tv/oauth2/revoke', {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: cfg.twitchClientId, token: token.access_token }),
      }).catch(() => {});
      const v = { login: tw.login.toLowerCase(), name: tw.display_name || tw.login };
      return redirect(res, `/tree/${treeKey}`, { 'Set-Cookie': [...clearState, cookie('sc_viewer', viewerCookieValue(v), 30 * 86400)] });
    }
    if (flow === 'chat') {
      // Posting in chat for the bauble tree: must be the canvas owner's own account. Twitch keeps the consent;
      // messages go out with the app's token, so this token is not kept.
      const me = currentUser(req);
      if (!me || me.id !== `tw_${tw.id}`) return redirect(res, '/editor?twitch=wrongaccount', { 'Set-Cookie': clearState });
      me.chatBot = { at: Date.now(), revoked: false };
      saveUsers();
      toRoom(me.id, { type: 'tree-viewers' });
      return redirect(res, '/editor?twitch=chat', { 'Set-Cookie': clearState });
    }
    if (flow === 'events') {
      // Connecting channel points / follows: must be the logged-in canvas owner's own Twitch account.
      const me = currentUser(req);
      if (!me || me.id !== `tw_${tw.id}`) return redirect(res, '/editor?twitch=wrongaccount', { 'Set-Cookie': clearState });
      const results = await twitch.subscribeEvents(tw.id, `${cfg.baseUrl}/eventsub`, secrets.eventSub);
      me.eventsub = { at: Date.now(), results, revoked: false };
      saveUsers();
      toRoom(me.id, { type: 'twitch-status', ...twitchStatus(me.id) });
      // The token itself is not kept: Twitch remembers the consent, and webhooks use the app's own token.
      return redirect(res, '/editor?twitch=' + (results.every((r) => r.ok) ? 'connected' : 'partial'), { 'Set-Cookie': clearState });
    }
    // Revoke the token: we only needed it to read the profile once.
    fetch('https://id.twitch.tv/oauth2/revoke', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg.twitchClientId, token: token.access_token }),
    }).catch(() => {});
    const user = upsertUser(`tw_${tw.id}`, {
      provider: 'twitch', login: tw.login, displayName: tw.display_name, avatar: tw.profile_image_url, lastLogin: Date.now(),
    });
    redirect(res, cookies.sc_next === 'apply' ? '/apply' : '/editor', { 'Set-Cookie': startSession(res, user, clearState) });
  } catch (e) {
    console.error('Twitch login failed:', e.message);
    redirect(res, '/login?error=' + encodeURIComponent('Twitch login failed: ' + e.message), { 'Set-Cookie': clearState });
  }
}

// ---------------------------------------------------------------- router
const LOGIN_RE = /^[a-z0-9_]{1,25}$/;

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  let p = url.pathname;
  const method = req.method;

  // Under a path prefix: /horizyx/... is the app. Addresses without it still work (saved media, old OBS links),
  // except pages, which move under the prefix, and the domain root, which is the landing page.
  if (basePath) {
    if (p === basePath) return redirect(res, '/' + url.search);
    if (p.startsWith(basePath + '/')) p = p.slice(basePath.length);
    else if (p === '/') return serveHtml(req, res, path.join(PUBLIC_DIR, 'landing.html'), {}, Landing.html(landing(), basePath));
    else if (PAGE_ROUTES.includes(p) || p === '/auth/twitch' || /^\/overlay\/[A-Za-z0-9_-]+\/?$/.test(p) || /^\/tree\/[A-Za-z0-9_-]+\/?$/.test(p)) return redirect(res, p + url.search);
  }

  // Keep login on one host so cookies and the OAuth redirect match.
  if (['/', '/login', '/editor', '/apply', '/admin', '/auth/twitch'].includes(p) && req.headers.host !== baseHost && isLoopback(req)) {
    return redirect(res, cfg.baseUrl + p + url.search);
  }

  // ---- pages
  if (p === '/streamdeck/Horizyx.streamDeckPlugin') return sendDeckPlugin(res);
  if (p.startsWith('/landing/img/') && (method === 'GET' || method === 'HEAD') && Landing.IMG.test(p.slice(13))) {
    return serveFile(req, res, path.join(LANDING_IMG, p.slice(13)), { cache: 'public, max-age=31536000, immutable' });
  }
  if (p === '/landing/live' && method === 'GET') return sendJson(res, 200, await landingLive());
  if (p === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); return; } // Render health check
  if (p === '/') return redirect(res, currentUser(req) ? '/editor' : '/login');
  if (p === '/login') return serveFile(req, res, path.join(PUBLIC_DIR, 'login.html'));
  if (p === '/editor') {
    const user = currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!canvasesFor(user).length) return redirect(res, '/apply');
    return serveFile(req, res, path.join(PUBLIC_DIR, 'editor.html'));
  }
  if (p === '/apply') {
    if (!currentUser(req)) return redirect(res, '/login');
    return serveFile(req, res, path.join(PUBLIC_DIR, 'apply.html'));
  }
  if (p === '/admin') {
    const user = currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!isAdmin(user)) return redirect(res, '/editor');
    return serveFile(req, res, path.join(PUBLIC_DIR, 'admin.html'));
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
    if (!twitchEnabled) return redirect(res, '/login?error=' + encodeURIComponent('Twitch login is not configured yet'));
    const state = newKey(24);
    const q = new URLSearchParams({
      client_id: cfg.twitchClientId,
      redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`,
      response_type: 'code',
      scope: '',
      state,
    });
    // ?next=apply: "Request a canvas" on the login page goes straight to the request form after logging in.
    const next = url.searchParams.get('next') === 'apply' ? 'apply' : '';
    return redirect(res, `https://id.twitch.tv/oauth2/authorize?${q}`, { 'Set-Cookie': [cookie('sc_state', state, 600), cookie('sc_next', next, next ? 600 : 0)] });
  }
  if (p === '/auth/twitch/events' && method === 'GET') {
    // A canvas owner allows us to receive their channel point redemptions and follows (one-time consent).
    const user = currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!eventSubPossible || user.provider !== 'twitch' || !isApproved(user)) return redirect(res, '/editor?twitch=unavailable');
    const state = newKey(24);
    const q = new URLSearchParams({
      client_id: cfg.twitchClientId,
      redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`,
      response_type: 'code',
      scope: 'channel:read:redemptions moderator:read:followers channel:read:polls channel:read:predictions',
      state,
    });
    return redirect(res, `https://id.twitch.tv/oauth2/authorize?${q}`, { 'Set-Cookie': [cookie('sc_state', state, 600), cookie('sc_flow', 'events', 600)] });
  }
  if (p === '/auth/twitch/chat' && method === 'GET') {
    // A canvas owner lets Horizyx post in their chat (bauble tree messages). One-time consent.
    const user = currentUser(req);
    if (!user) return redirect(res, '/login');
    if (!twitchEnabled || user.provider !== 'twitch' || !isApproved(user)) return redirect(res, '/editor?twitch=unavailable');
    const state = newKey(24);
    const q = new URLSearchParams({
      client_id: cfg.twitchClientId, redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`, response_type: 'code',
      scope: 'user:write:chat user:bot channel:bot', state,
    });
    return redirect(res, `https://id.twitch.tv/oauth2/authorize?${q}`, { 'Set-Cookie': [cookie('sc_state', state, 600), cookie('sc_flow', 'chat', 600)] });
  }
  if (p === '/auth/twitch/callback' && method === 'GET') return twitchCallback(req, res, url);

  // ---- bauble tree: the public page for viewers
  let tm = /^\/tree\/([A-Za-z0-9_-]{1,40})(\/login|\/logout)?\/?$/.exec(p);
  if (tm && method === 'GET') {
    const owner = ownerByTreeKey(tm[1]);
    if (!owner || !isApproved(owner)) { res.writeHead(404, { 'Content-Type': 'text/plain' }); res.end('This tree does not exist (any more).'); return; }
    if (tm[2] === '/logout') return redirect(res, `/tree/${tm[1]}`, { 'Set-Cookie': cookie('sc_viewer', '', 0) });
    if (tm[2] === '/login') {
      if (twitchEnabled) {
        const state = newKey(24);
        const q = new URLSearchParams({ client_id: cfg.twitchClientId, redirect_uri: `${cfg.baseUrl}/auth/twitch/callback`, response_type: 'code', scope: '', state });
        return redirect(res, `https://id.twitch.tv/oauth2/authorize?${q}`, { 'Set-Cookie': [cookie('sc_state', state, 600), cookie('sc_flow', 'viewer', 600), cookie('sc_next', tm[1], 600)] });
      }
      // Without Twitch keys (running locally), this computer may pretend to be any viewer, for testing.
      const as = String(url.searchParams.get('as') || '').toLowerCase();
      if (cfg.allowLocalLogin && isLoopback(req) && LOGIN_RE.test(as)) {
        return redirect(res, `/tree/${tm[1]}`, { 'Set-Cookie': cookie('sc_viewer', viewerCookieValue({ login: as, name: as }), 30 * 86400) });
      }
      return redirect(res, `/tree/${tm[1]}?error=` + encodeURIComponent('Twitch login is not set up on this server.'));
    }
    return serveHtml(req, res, path.join(PUBLIC_DIR, 'tree.html'), { 'Referrer-Policy': 'no-referrer' });
  }
  tm = /^\/api\/tree\/([A-Za-z0-9_-]{1,40})(\/place)?$/.exec(p);
  if (tm) {
    const owner = ownerByTreeKey(tm[1]);
    if (!owner || !isApproved(owner)) return sendJson(res, 404, { error: 'This tree does not exist (any more).' });
    const viewer = currentViewer(req);
    if (!tm[2] && method === 'GET') return sendJson(res, 200, treePage(owner.id, viewer));
    if (tm[2] && method === 'POST') {
      if (!viewer) return sendJson(res, 401, { error: 'Log in with Twitch first.' });
      const b = await readJsonBody(req, 4096);
      const k = owner.id + '|' + viewer.login, now = Date.now();
      if (now - (treeAsked.get('p' + k) || 0) < 800) return sendJson(res, 429, { error: 'One moment…' });
      treeAsked.set('p' + k, now);
      const err = treePlace(owner.id, viewer, String(b.item || ''), String(b.spot || ''), String(b.bauble || ''));
      if (err) return sendJson(res, 409, { error: err, ...treePage(owner.id, viewer) });
      return sendJson(res, 200, { ok: true, ...treePage(owner.id, viewer) });
    }
    return sendJson(res, 405, { error: 'Not allowed' });
  }
  // Twitch EventSub webhook: signed by Twitch with our secret.
  if (p === '/eventsub' && method === 'POST') {
    const raw = await readBody(req, 512 * 1024);
    if (!twitch.verifyEventSub(req.headers, raw, secrets.eventSub)) { res.writeHead(403); res.end(); return; }
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch { res.writeHead(400); res.end(); return; }
    const type = req.headers['twitch-eventsub-message-type'];
    if (type === 'webhook_callback_verification') { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(String(body.challenge || '')); return; }
    res.writeHead(204);
    res.end();
    const bid = body.subscription && body.subscription.condition && body.subscription.condition.broadcaster_user_id;
    const owner = bid && users['tw_' + bid];
    if (!owner) return;
    if (type === 'revocation') {
      owner.eventsub = { ...(owner.eventsub || {}), revoked: true, reason: String(body.subscription.status || '') };
      saveUsers();
      toRoom(owner.id, { type: 'twitch-status', ...twitchStatus(owner.id) });
      return;
    }
    const mid = req.headers['twitch-eventsub-message-id'];
    if (type !== 'notification' || seenEventIds.has(mid)) return;
    seenEventIds.add(mid);
    if (seenEventIds.size > 5000) seenEventIds.clear();
    // While the canvas is switched to its second channel, events from its own channel don't count.
    if (channelFor(owner.id) !== homeChannel(owner.id)) return;
    const vote = twitch.eventSubToVote(body);
    if (vote) { if (isApproved(owner)) setVote(owner.id, vote); return; }
    const ev = twitch.eventSubToEvent(body);
    if (ev && isApproved(owner)) handleTwitchEvent(owner.id, ev).catch((e) => console.error('Twitch event failed:', e.message));
    return;
  }
  if (p === '/auth/local' && method === 'POST') {
    if (!cfg.allowLocalLogin || !isLoopback(req)) return sendJson(res, 403, { error: 'Local login is only allowed from this computer' });
    const user = upsertUser('local', { provider: 'local', displayName: 'Local streamer', status: 'approved' });
    res.setHeader('Set-Cookie', startSession(res, user));
    return sendJson(res, 200, { ok: true });
  }
  if (p === '/auth/logout' && method === 'POST') {
    const sid = parseCookies(req).sc_sid;
    if (sid && sessions[sid]) { delete sessions[sid]; saveSessions(); }
    res.setHeader('Set-Cookie', cookie('sc_sid', '', 0));
    return sendJson(res, 200, { ok: true });
  }

  // ---- public overlay channel
  let m = /^\/api\/overlay\/([A-Za-z0-9_-]+)\/events$/.exec(p);
  if (m && method === 'GET') {
    const owner = userByOverlayKey(m[1]);
    if (!owner || !isApproved(owner)) return sendJson(res, 404, { error: 'Unknown overlay' });
    openOverlayStream(req, res, owner.id, Number(url.searchParams.get('v')) >= OVERLAY_PROTOCOL);
    res.write(sse({ type: 'build', build: OVERLAY_BUILD }));
    res.write(sse({ type: 'scene', scene: getScene(owner.id) }));
    res.write(sse({ type: 'sounds', states: soundSnapshot(owner.id) }));
    res.write(sse({ type: 'widget', widget: 'chat-history', lines: chatBuffers.get(owner.id) || [] }));
    res.write(sse(votesMsg(owner.id)));
    res.write(sse(musicMsg(owner.id)));
    res.write(sse(treeMsg(owner.id)));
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

  if (!p.startsWith('/api/')) {
    // ---- static assets
    if (method === 'GET' || method === 'HEAD') {
      const file = path.normalize(path.join(PUBLIC_DIR, decodeURIComponent(p)));
      if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); res.end(); return; }
      return serveFile(req, res, file);
    }
    res.writeHead(405); res.end(); return;
  }

  // ---- logged-in API
  const user = currentUser(req);
  if (!user) return sendJson(res, 401, { error: 'Not logged in' });

  if (p === '/api/me' && method === 'GET') {
    const admin = isAdmin(user);
    return sendJson(res, 200, {
      user: publicUser(user),
      status: accessStatus(user),
      note: user.note || '',
      isAdmin: admin,
      canvases: canvasesFor(user),
      server: { version: SERVER_VERSION, started: SERVER_STARTED },
      pendingRequests: admin ? Object.values(users).filter((u) => accessStatus(u) === 'pending').length : 0,
    });
  }

  // Ask for a canvas of your own (or withdraw the request).
  if (p === '/api/apply') {
    if (method === 'POST') {
      if (isApproved(user)) return sendJson(res, 200, { status: 'approved' });
      const body = await readJsonBody(req, 16 * 1024);
      user.status = 'pending';
      user.note = str(body.note, '', 500);
      user.requestedAt = Date.now();
      saveUsers();
      console.log(`Canvas requested by ${user.login || user.id}`);
      return sendJson(res, 200, { status: 'pending' });
    }
    if (method === 'DELETE') {
      if (!isApproved(user)) { user.status = 'none'; saveUsers(); }
      return sendJson(res, 200, { status: accessStatus(user) });
    }
  }

  // ---- admin: approve / decline canvas requests
  if (p.startsWith('/api/admin/')) {
    if (!isAdmin(user)) return sendJson(res, 403, { error: 'Admins only' });
    if (p === '/api/admin/users' && method === 'GET') {
      const list = Object.values(users).filter((u) => u.provider === 'twitch').map((u) => ({
        ...publicUser(u), status: accessStatus(u), note: u.note || '', requestedAt: u.requestedAt || 0,
        decidedAt: u.decidedAt || 0, lastLogin: u.lastLogin || u.created || 0, admin: isAdmin(u),
        storageMB: Math.round(mediaUsage(u.id) / 1024 / 1024 * 10) / 10, mods: (u.mods || []).length,
      }));
      return sendJson(res, 200, { users: list, maxStorageMB: cfg.maxStorageMB });
    }
    if (p === '/api/admin/landing/image' && method === 'POST') return landingUpload(req, res);
    if (p === '/api/admin/landing') {
      if (method === 'POST') {
        landingData = Landing.clean(await readJsonBody(req, 256 * 1024), '', true);
        atomicWrite(LANDING_FILE, JSON.stringify(landingData, null, 1));
        landingTidy().catch(() => {});
      } else if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed' });
      const d = landing();
      return sendJson(res, 200, { ...d, links: d.links.map((l) => ({ ...l, site: Landing.site(l.url).name })), enabled: !!basePath, url: new URL(cfg.baseUrl).origin + '/', canCheck: twitchEnabled });
    }
    m = /^\/api\/admin\/users\/([a-z0-9_]+)$/i.exec(p);
    if (m && method === 'POST') {
      const target = users[m[1]];
      if (!target || target.provider !== 'twitch') return sendJson(res, 404, { error: 'Unknown user' });
      if (isAdmin(target)) return sendJson(res, 400, { error: 'Admins always have a canvas' });
      const body = await readJsonBody(req, 16 * 1024);
      const status = oneOf(body.status, ['approved', 'denied', 'none'], null);
      if (!status) return sendJson(res, 400, { error: 'Bad status' });
      const wasApproved = isApproved(target);
      target.status = status;
      target.decidedAt = Date.now();
      target.decidedBy = user.login || user.id;
      saveUsers();
      if (wasApproved && !isApproved(target)) {
        kickFromRoom(target.id, () => true, 'This canvas was closed by an admin.');
        closeOverlays(target.id);
      }
      console.log(`${user.login || user.id} set ${target.login} to ${status}`);
      return sendJson(res, 200, { ok: true, status: accessStatus(target) });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  // ---- one canvas: /api/c/<ownerId>/…
  m = /^\/api\/c\/([a-z0-9_]+)(\/.*)$/i.exec(p);
  if (m) {
    const ownerId = m[1], sub = m[2];
    const owner = users[ownerId];
    const role = roleOn(user, ownerId);
    if (!owner || !role) return sendJson(res, 403, { error: 'You have no access to this canvas' });

    if (!Perms.mayRequest(permOf(user, ownerId), method, sub)) { req.resume(); return sendJson(res, 403, { error: "The streamer hasn't allowed you to do this on their canvas" }); }

    if (sub === '/scene' && method === 'GET') return sendJson(res, 200, { scene: getScene(ownerId), role });
    if (sub === '/media' && method === 'POST') return handleUpload(req, res, owner);
    // Library: everything uploaded to this canvas, used or not.
    if (sub === '/library' && method === 'GET') {
      const lib = getLibrary(ownerId), uses = libraryUses(ownerId);
      const files = Object.entries(lib.files).map(([file, e]) => ({ file, src: `/media/${ownerId}/${file}`, ...e, uses: uses.get(file) || 0 }))
        .sort((a, b) => b.at - a.at);
      return sendJson(res, 200, { files, usedMB: Math.round(mediaUsage(ownerId) / 1024 / 1024 * 10) / 10, maxMB: cfg.maxStorageMB });
    }
    const lm = /^\/library\/([a-f0-9]+\.[a-z0-9]+)$/.exec(sub);
    if (lm) {
      const lib = getLibrary(ownerId), file = lm[1], entry = lib.files[file];
      if (!entry) return sendJson(res, 404, { error: 'Not in the library' });
      if (method === 'POST') {
        const b = await readJsonBody(req, 16 * 1024);
        const name = str(b.name, '', 120).trim();
        if (!name) return sendJson(res, 400, { error: 'Give it a name' });
        entry.name = name;
        saveLibrary(ownerId);
        toRoom(ownerId, { type: 'library' });
        return sendJson(res, 200, { ok: true });
      }
      if (method === 'DELETE') {
        const uses = libraryUses(ownerId).get(file) || 0;
        if (uses && url.searchParams.get('force') !== '1') return sendJson(res, 409, { error: 'Still in use', uses });
        const src = `/media/${ownerId}/${file}`;
        if (uses) autoBackup(ownerId, whoUser(ownerId, user).name);
        if (uses) serverChange(ownerId, (sc) => { sc.items = sc.items.filter((i) => i.src !== src); sc.sounds = sc.sounds.filter((x) => x.src !== src); eachMedia(sc, (v) => (v === src ? '' : v)); });
        delete lib.files[file];
        saveLibrary(ownerId);
        fs.unlink(path.join(mediaDir(ownerId), file), () => {});
        toRoom(ownerId, { type: 'library' });
        return sendJson(res, 200, { ok: true });
      }
    }
    if (sub === '/clip' && method === 'POST') {
      const b = await readJsonBody(req, 16 * 1024);
      try { return sendJson(res, 200, await clipInfo(b.url)); }
      catch (e) { return sendJson(res, e.status || 502, { error: e.message || 'Could not read the clip' }); }
    }
    // Studio transport: play / pause / stop / seek one sound, or stop them all.
    if (sub === '/sound' && method === 'POST') {
      const b = await readJsonBody(req, 64 * 1024);
      const all = b.action === 'stopall';
      const ids = all ? getScene(ownerId).sounds.map((s) => s.id) : [String(b.id || '')];
      for (const id of ids) {
        if (!/^[a-zA-Z0-9_-]{1,40}$/.test(id)) continue;
        const playing = b.action === 'play' || (b.action === 'seek' && b.playing === true);
        const time = all || b.action === 'stop' ? 0 : num(b.time, 0, 0, 1e6);
        setSoundState(ownerId, id, playing, time, String(b.clientId || '').slice(0, 64));
      }
      if (b.action === 'play' || b.action === 'stop' || all) {
        const so = getScene(ownerId).sounds.find((x) => x.id === b.id);
        logActivity(ownerId, whoUser(ownerId, user), all ? 'stopped' : b.action === 'play' ? 'played' : 'stopped', all ? 'all sounds' : `sound “${so ? so.name : 'sound'}”`);
      }
      return sendJson(res, 200, { ok: true });
    }
    // Twitch: emote list for the picker, connection status, and testing triggers without going live.
    if (sub === '/emotes' && method === 'GET') {
      const [ch, ...more] = channelsOf(ownerId);
      return sendJson(res, 200, await twitch.emotesFor(ch || '', more));
    }
    if (sub === '/twitch' && method === 'GET') return sendJson(res, 200, twitchStatus(ownerId));
    if (sub === '/activity' && method === 'GET') return sendJson(res, 200, { entries: getActivity(ownerId).slice(-150) });
    // Backups: everyone who can edit may save one; only the owner restores and deletes.
    if (sub === '/backups' && method === 'GET') return sendJson(res, 200, { entries: Backups.list(backupDir(ownerId)).map(({ hash, ...e }) => e), canRestore: role === 'owner',
      media: (({ files }) => ({ files: Object.keys(files).length, bytes: mediaUsage(ownerId) }))(getLibrary(ownerId)) });
    if (sub === '/backups' && method === 'POST') {
      const b = await readJsonBody(req, 16 * 1024);
      if (Backups.list(backupDir(ownerId)).filter((e) => e.kind === 'manual').length >= Backups.MAX_MANUAL) return sendJson(res, 409, { error: `You can keep ${Backups.MAX_MANUAL} backups of your own. Delete one first.` });
      const who = whoUser(ownerId, user);
      const entry = backup(ownerId, 'manual', who.name, str(b.name, '', 60).trim());
      logActivity(ownerId, who, 'saved', entry.name ? `backup “${entry.name}”` : 'a backup');
      return sendJson(res, 200, { ok: true });
    }
    // Export / import: the owner only. The file holds everything, including private browser source links.
    const xm = /^\/backups\/(now|[a-f0-9]{16})\/export$/.exec(sub);
    if (xm && method === 'GET') {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Only the owner of this canvas can do that' });
      const data = xm[1] === 'now' ? snapshot(ownerId) : Backups.read(backupDir(ownerId), xm[1]);
      if (!data) return sendJson(res, 404, { error: 'That backup is gone' });
      return sendExport(req, res, ownerId, data, url.searchParams.get('media') === '1');
    }
    if (sub === '/backups/import' && method === 'POST') {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Only the owner of this canvas can do that' });
      const who = whoUser(ownerId, user);
      const r = await importCanvas(req, ownerId, who.name).catch((e) => { req.resume(); throw e; }); // read the rest, so the browser gets the message
      logActivity(ownerId, who, 'imported', 'a backup file');
      return sendJson(res, 200, r);
    }
    const bm = /^\/backups\/([a-f0-9]{16})(\/restore)?$/.exec(sub);
    if (bm) {
      if (role !== 'owner') return sendJson(res, 403, { error: 'Only the owner of this canvas can do that' });
      if (bm[2] && method === 'POST') {
        const who = whoUser(ownerId, user);
        const r = restoreBackup(ownerId, bm[1], who.name);
        if (!r) return sendJson(res, 404, { error: 'That backup is gone' });
        logActivity(ownerId, who, 'restored', 'a backup');
        toRoom(ownerId, { type: 'restored', by: who.name });
        return sendJson(res, 200, r);
      }
      if (!bm[2] && method === 'DELETE') return Backups.remove(backupDir(ownerId), bm[1]) ? sendJson(res, 200, { ok: true }) : sendJson(res, 404, { error: 'That backup is gone' });
    }
    if (sub === '/check' && method === 'GET') {
      return sendJson(res, 200, { storage: { usedMB: Math.round(mediaUsage(ownerId) / 1024 / 1024 * 10) / 10, maxMB: cfg.maxStorageMB }, overlays: overlayDetails(ownerId) });
    }
    if (sub === '/live' && method === 'GET') {
      if (twitch.enabled && channelFor(ownerId) && !liveInfo.has(ownerId)) await pollLive().catch(() => {});
      return sendJson(res, 200, liveSnapshot(ownerId));
    }
    if (sub === '/live/reset' && method === 'POST') {
      sessionStats.set(ownerId, newStats());
      toRoom(ownerId, { type: 'live-stats', stats: statsView(sessionStats.get(ownerId)) });
      return sendJson(res, 200, { ok: true });
    }
    // A widget's "Test" button: sample content in the editor and on stream.
    if (sub === '/widgets/test' && method === 'POST') {
      const b = await readJsonBody(req, 16 * 1024);
      const w = getScene(ownerId).items.find((it) => it.id === b.id && it.type === 'widget');
      if (!w) return sendJson(res, 404, { error: 'No such widget' });
      if (w.widget === 'chat') {
        const names = [['Fennec', '#ff7f50'], ['NightOwl', '#8a7cff'], ['Pixel', '#3ddc97'], ['Mod_Mia', '#ffb547']];
        const lines = ['hello chat!', 'that was so clean', 'LUL', 'gg everyone'];
        names.forEach(([n, c], i) => setTimeout(() => toWidgets(ownerId, { type: 'widget', widget: 'chat', line: {
          id: newKey(6), login: n.toLowerCase(), name: n, color: c, at: Date.now(), action: false, badges: i === 3 ? ['moderator'] : [],
          parts: [{ t: lines[i] }], test: true } }), i * 400));
      } else if (w.widget === 'alerts') {
        // A certain alert (from the alerts window), shown by this widget only, even when its kind is switched off.
        if (ALERT_KINDS.includes(b.kind)) {
          const amount = Math.round(num(b.amount, 1, 0, 1e7));
          toWidgets(ownerId, { type: 'widget', widget: 'alert', only: w.id, alert: { kind: b.kind, name: 'TestViewer', amount, months: amount, reward: str(b.reward, '', 100) || 'Hydrate!', message: ['sub', 'cheer'].includes(b.kind) ? 'Love the stream!' : '' } });
          return sendJson(res, 200, { ok: true, overlays: overlayCount(ownerId) });
        }
        const enabledKinds = SAMPLE_ALERTS.filter((a) => w['a' + a.kind[0].toUpperCase() + a.kind.slice(1)]);
        const pick = (enabledKinds.length ? enabledKinds : SAMPLE_ALERTS)[Math.floor(Math.random() * (enabledKinds.length || SAMPLE_ALERTS.length))];
        toWidgets(ownerId, { type: 'widget', widget: 'alert', alert: { name: 'TestViewer', months: pick.amount, reward: pick.reward || '', message: pick.kind === 'sub' ? 'Love the stream!' : '', ...pick } });
      } else if (w.widget === 'music') {
        toWidgets(ownerId, { ...musicMsg(ownerId), song: { title: 'A rather long song title, to see how it scrolls', artist: 'Test Artist', playing: true, cover: '' } });
        setTimeout(() => toWidgets(ownerId, musicMsg(ownerId)), 10e3);
      } else if (w.widget === 'poll') {
        const mine = votes.get(ownerId) || {};
        if ([mine.poll, mine.prediction].some((v) => v && VOTE_STEP[v.state] < 2 && Date.now() - v.startedAt < 86400e3)) return sendJson(res, 409, { error: 'A real poll or prediction is running right now' });
        if (mine.test && VOTE_STEP[mine.test.state] < 2) return sendJson(res, 409, { error: 'The test is still running' });
        const kinds = [w.showPolls && 'poll', w.showPredictions && 'prediction'].filter(Boolean);
        if (!kinds.length) return sendJson(res, 409, { error: 'Turn on polls or predictions first' });
        testVote(ownerId, kinds.find((k) => k !== (mine.test || {}).kind) || kinds[0]); // takes turns
      } else if (w.widget === 'shoutout') {
        const ch = channelFor(ownerId) || String(b.login || '');
        const card = (ch && await twitch.userCard(ch).catch(() => null)) || { login: ch || 'streamer', name: ch || 'Streamer', avatar: '', game: 'Just Chatting', title: '' };
        toWidgets(ownerId, { type: 'widget', widget: 'shoutout', command: w.command, card });
      }
      return sendJson(res, 200, { ok: true, overlays: overlayCount(ownerId) });
    }
    if (sub === '/twitch/simulate' && method === 'POST') {
      const b = await readJsonBody(req, 16 * 1024);
      const kind = oneOf(b.kind, ['message', 'redeem', 'cheer', 'sub', 'gift', 'raid', 'follow'], 'message');
      const name = user.displayName || user.login || 'You';
      const ev = {
        kind: kind === 'cheer' ? 'message' : kind, channel: channelFor(ownerId), text: str(b.text, '', 500), emotes: [],
        user: { id: '', login: loginOf(user) || 'you', name, broadcaster: role === 'owner', moderator: true, vip: false, subscriber: true },
      };
      if (kind === 'cheer') ev.bits = Math.max(1, Math.round(num(b.amount, 100, 1, 1e6)));
      if (kind === 'gift') ev.count = Math.max(1, Math.round(num(b.amount, 1, 1, 1000)));
      if (kind === 'raid') ev.viewers = Math.round(num(b.amount, 10, 0, 1e6));
      if (kind === 'sub') ev.months = 1;
      if (kind === 'redeem') ev.reward = { id: '', title: str(b.reward, '', 100), cost: 0 };
      const fired = await handleTwitchEvent(ownerId, ev, true);
      return sendJson(res, 200, { ok: true, fired });
    }
    const tm = /^\/triggers\/([a-zA-Z0-9_-]{1,40})\/test$/.exec(sub);
    if (tm && method === 'POST') {
      const t = getScene(ownerId).triggers.find((x) => x.id === tm[1]);
      if (!t) return sendJson(res, 404, { error: 'No such trigger' });
      fireTrigger(ownerId, t);
      return sendJson(res, 200, { ok: true });
    }
    // Stream Deck: everyone who can edit has their own key for this canvas.
    if (sub === '/deck' && method === 'GET' || sub === '/deck/reset' && method === 'POST') {
      const key = deckKey(ownerId, user.id, sub === '/deck/reset');
      deckPush(ownerId); // disconnects anything still using an old key
      const mine = [...(deckSockets.get(ownerId) || [])].filter((c) => c.key === key);
      return sendJson(res, 200, { link: `${cfg.baseUrl}/deck/${key}`, connected: mine.length, outdated: mine.some((c) => c.version !== DECK_VERSION), version: DECK_VERSION });
    }
    // Bauble tree: the viewer link, tokens, and taking baubles off.
    if (sub === '/tree' && method === 'GET') {
      const st = treeStore(ownerId);
      // Everyone with tokens, bits or gifts towards one, or baubles on a tree (how many each hung).
      const hung = {};
      for (const spots of Object.values(st.placed)) for (const p of Object.values(spots)) hung[p.by] = (hung[p.by] || 0) + 1;
      const viewers = Object.entries(st.viewers).map(([login, v]) => ({ login, name: v.name, tokens: v.tokens, bits: v.bits, gifts: v.gifts || 0, hung: hung[login] || 0 }))
        .filter((v) => v.tokens || v.bits || v.gifts || v.hung).sort((a, b) => b.tokens - a.tokens || b.hung - a.hung || b.bits - a.bits).slice(0, 2000);
      const placed = Object.values(st.placed).reduce((n, o) => n + Object.keys(o).length, 0);
      return sendJson(res, 200, {
        link: treeLink(ownerId), viewers, placed, role,
        chat: { possible: twitchEnabled && owner.provider === 'twitch', connected: !!(owner.chatBot && !owner.chatBot.revoked), revoked: !!(owner.chatBot && owner.chatBot.revoked) },
      });
    }
    if (sub.startsWith('/tree/') && method === 'POST') {
      const b = await readJsonBody(req, 8192);
      const st = treeStore(ownerId), what = sub.slice(6);
      if (what === 'give') {
        const login = String(b.login || '').trim().toLowerCase().replace(/^@/, '');
        if (!LOGIN_RE.test(login)) return sendJson(res, 400, { error: 'That is not a Twitch name' });
        const v = st.viewers[login] || (st.viewers[login] = { name: login, tokens: 0, bits: 0 });
        v.tokens = Math.max(0, Math.min(10000, v.tokens + Math.round(num(b.tokens, 1, -10000, 10000))));
        saveTree(ownerId);
        logActivity(ownerId, whoUser(ownerId, user), 'gave', `${login} bauble tokens (now ${v.tokens})`);
        toRoom(ownerId, { type: 'tree-viewers' });
        return sendJson(res, 200, { ok: true, tokens: v.tokens });
      }
      if (what === 'remove' || what === 'clear') {
        const item = String(b.item || ''), on = st.placed[item];
        if (on) {
          if (what === 'clear') delete st.placed[item];
          else if (typeof b.spot === 'string') delete on[b.spot];
          saveTree(ownerId);
          toWidgets(ownerId, treeMsg(ownerId));
          logActivity(ownerId, whoUser(ownerId, user), what === 'clear' ? 'cleared' : 'removed', what === 'clear' ? 'the bauble tree' : 'a bauble from the tree');
        }
        return sendJson(res, 200, { ok: true });
      }
      if (what === 'link' || what === 'chat-test' || what === 'chat-off') {
        if (role !== 'owner') return sendJson(res, 403, { error: 'Only the streamer can do this' });
        if (what === 'link') { owner.treeKey = newKey(12); saveUsers(); return sendJson(res, 200, { link: treeLink(ownerId) }); }
        if (what === 'chat-off') { owner.chatBot = null; saveUsers(); return sendJson(res, 200, { ok: true }); }
        const ok = await sendChat(ownerId, 'The bauble tree can post in chat now. Hang a bauble: ' + treeLink(ownerId));
        return sendJson(res, ok ? 200 : 502, ok ? { ok: true } : { error: 'Twitch did not take the message. Try Connect again.' });
      }
      return sendJson(res, 404, { error: 'Not found' });
    }
    if (sub === '/emotes/test' && method === 'POST') {
      const b = await readJsonBody(req, 64 * 1024);
      // An entry is an emote's address, or a list: the emote and the zero-width emotes on top of it.
      const list = (Array.isArray(b.list) ? b.list : []).map((x) => (Array.isArray(x) ? x.slice(0, 5).map(httpUrl).filter(Boolean) : httpUrl(x)))
        .filter((x) => x && x.length).map((x) => (Array.isArray(x) && x.length === 1 ? x[0] : x)).slice(0, 30);
      if (list.length) toOverlays(ownerId, { type: 'emotes', list });
      return sendJson(res, 200, { ok: true, overlays: overlayCount(ownerId) });
    }

    // Owner-only: moderators and the overlay link.
    if (role !== 'owner') return sendJson(res, 403, { error: 'Only the canvas owner can do this' });
    if (sub === '/mods' && method === 'GET') return sendJson(res, 200, { mods: owner.mods || [], perms: owner.modPerms || {} });
    if (sub === '/mods' && method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const login = String(body.login || '').trim().replace(/^@/, '').replace(/^.*twitch\.tv\//i, '').toLowerCase();
      if (!LOGIN_RE.test(login)) return sendJson(res, 400, { error: 'That is not a valid Twitch name' });
      if (login === loginOf(owner)) return sendJson(res, 400, { error: "That's you: you already own this canvas" });
      owner.mods = owner.mods || [];
      if (owner.mods.length >= 50) return sendJson(res, 400, { error: 'You can have up to 50 moderators' });
      if (!owner.mods.includes(login)) owner.mods.push(login);
      saveUsers();
      return sendJson(res, 200, { mods: owner.mods, perms: owner.modPerms || {} });
    }
    const mp = /^\/mods\/([a-z0-9_]{1,25})\/perm$/i.exec(sub);
    if (mp && method === 'POST') {
      const login = mp[1].toLowerCase(), level = (await readJsonBody(req, 4096)).level;
      if (!(owner.mods || []).includes(login) || !Perms.LEVELS.includes(level)) return sendJson(res, 400, { error: 'That did not work' });
      owner.modPerms = { ...(owner.modPerms || {}), [login]: level };
      saveUsers();
      for (const c of [...(rooms.get(ownerId) || [])]) {
        if (c.role !== 'mod' || loginOf(c.user) !== login) continue;
        c.ws.send({ type: 'perm', level });
        if (level === 'run' && c.offair) leaveOffair(ownerId, c, '');
      }
      return sendJson(res, 200, { mods: owner.mods, perms: owner.modPerms });
    }
    const mm = /^\/mods\/([a-z0-9_]{1,25})$/i.exec(sub);
    if (mm && method === 'DELETE') {
      const login = mm[1].toLowerCase();
      owner.mods = (owner.mods || []).filter((x) => x !== login);
      if (owner.modPerms) delete owner.modPerms[login];
      saveUsers();
      kickFromRoom(ownerId, (c) => c.role === 'mod' && loginOf(c.user) === login, 'You are no longer a moderator of this canvas.');
      return sendJson(res, 200, { mods: owner.mods, perms: owner.modPerms || {} });
    }
    if (sub === '/eventsub' && method === 'DELETE') {
      if (owner.provider === 'twitch' && twitchEnabled) await twitch.unsubscribeEvents(owner.id.replace(/^tw_/, '')).catch((e) => console.error('EventSub unsubscribe failed:', e.message));
      owner.eventsub = null;
      saveUsers();
      toRoom(ownerId, { type: 'twitch-status', ...twitchStatus(ownerId) });
      return sendJson(res, 200, { ok: true });
    }
    if (sub === '/overlay-key' && method === 'POST') {
      owner.overlayKey = newKey();
      saveUsers();
      closeOverlays(ownerId);
      return sendJson(res, 200, { overlayKey: owner.overlayKey });
    }
    return sendJson(res, 404, { error: 'Not found' });
  }

  return sendJson(res, 404, { error: 'Not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (!e.status) console.error(e);
    sendJson(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  });
});

server.requestTimeout = 60 * 60e3; // big uploads and imports over a slow connection (Node's default is 5 minutes)

// Live editing channel: wss://…/ws?c=<canvas owner id>&client=<tab id>
server.on('upgrade', (req, socket) => {
  socket.on('error', () => {});
  const url = new URL(req.url, 'http://x');
  if (basePath && url.pathname.startsWith(basePath + '/')) url.pathname = url.pathname.slice(basePath.length);
  if (url.pathname === '/ws/overlay') {
    const owner = userByOverlayKey(url.searchParams.get('key') || '');
    if (!owner || !isApproved(owner)) return rejectUpgrade(socket, 404, 'Not Found');
    const ows = acceptUpgrade(req, socket);
    if (!ows) return rejectUpgrade(socket, 400, 'Bad Request');
    if (!overlaySockets.has(owner.id)) overlaySockets.set(owner.id, new Set());
    ows.scCurrent = Number(url.searchParams.get('v')) >= OVERLAY_PROTOCOL;
    overlaySockets.get(owner.id).add(ows);
    ows.send({ type: 'build', build: OVERLAY_BUILD });
    ows.send({ type: 'scene', scene: getScene(owner.id) });
    ows.send({ type: 'sounds', states: soundSnapshot(owner.id) });
    ows.send({ type: 'widget', widget: 'chat-history', lines: chatBuffers.get(owner.id) || [] });
    ows.send(votesMsg(owner.id));
    ows.send(musicMsg(owner.id));
    ows.send(treeMsg(owner.id));
    notifyOverlayCount(owner.id);
    // The overlay reports how it runs (size, inside OBS, blocked sound, broken media) for the Stream check.
    ows.onmessage = (text) => {
      let m;
      try { m = JSON.parse(text); } catch { return; }
      if (m && m.type === 'corner') { cornerHit(owner.id, m.ids); return; }
      if (!m || m.type !== 'info') return;
      ows.info = {
        w: Math.round(num(m.w, 0, 0, 1e5)), h: Math.round(num(m.h, 0, 0, 1e5)), obs: m.obs === true, audioBlocked: m.audioBlocked === true, layer: m.layer === 'tree' ? 'tree' : '',
        zone: typeof m.zone === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(m.zone) ? m.zone : '',
        broken: (Array.isArray(m.broken) ? m.broken : []).filter((x) => typeof x === 'string' && /^[a-zA-Z0-9_-]{1,40}$/.test(x)).slice(0, 50),
      };
      notifyOverlayCount(owner.id);
    };
    ows.onclose = () => { overlaySockets.get(owner.id)?.delete(ows); notifyOverlayCount(owner.id); };
    return;
  }
  if (url.pathname === '/ws/deck') { // no login cookie here: the first message has to carry a valid key
    const dws = acceptUpgrade(req, socket);
    return dws ? joinDeck(dws) : rejectUpgrade(socket, 400, 'Bad Request');
  }
  if (url.pathname !== '/ws') return rejectUpgrade(socket, 404, 'Not Found');
  if (!sameOrigin(req)) return rejectUpgrade(socket, 403, 'Forbidden');
  const user = currentUser(req);
  const ownerId = String(url.searchParams.get('c') || '');
  const role = user && roleOn(user, ownerId);
  if (!user || !role) return rejectUpgrade(socket, 403, 'Forbidden');
  const cid = /^[a-z0-9]{6,40}$/i.test(url.searchParams.get('client') || '') ? url.searchParams.get('client') : newKey(9);
  const ws = acceptUpgrade(req, socket);
  if (!ws) return rejectUpgrade(socket, 400, 'Bad Request');
  joinRoom(ws, user, ownerId, role, cid, url.searchParams.get('offair') || '');
});

fs.mkdirSync(USERS_DIR, { recursive: true });
collectGarbageMedia();
server.listen(cfg.port, cfg.host, () => {
  console.log('');
  console.log('  Horizyx is running');
  console.log(`  Editor:  ${cfg.baseUrl}`);
  console.log(`  Data:    ${DATA_DIR}`);
  console.log(`  Twitch login: ${twitchEnabled ? 'enabled' : 'not configured (set TWITCH_CLIENT_ID and TWITCH_CLIENT_SECRET)'}`);
  console.log(`  Admins:  ${cfg.adminLogins.length ? cfg.adminLogins.join(', ') : '(none set: nobody can approve canvas requests)'}`);
  if (cfg.allowedLogins.length) console.log(`  Pre-approved: ${cfg.allowedLogins.join(', ')}`);
  if (cfg.onRender && !process.env.DATA_DIR) {
    console.warn('  WARNING: DATA_DIR is not set. On Render, layouts and uploads are wiped on every deploy unless');
    console.warn('           DATA_DIR points at a persistent disk (for example /var/data).');
  }
  if (cfg.onRender && !cfg.adminLogins.length) console.warn('  WARNING: ADMIN_TWITCH_LOGINS is not set, so canvas requests can never be approved.');
  console.log('');
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${cfg.port} is already in use. Set "port" in config.json.` : e);
  process.exit(1);
});
