/*
 * Scenes: named layouts of one canvas ("Starting soon", "Gameplay", "BRB"…).
 *
 * All scenes share the same items. A layout remembers, per item, whether it shows and where/how big it is.
 * The scene you are in is simply the canvas itself: its layout is stored when you leave it, so every edit
 * belongs to the scene it was made in. Layouts stay on the server (scenes.json); editors only get the list.
 */
'use strict';
// What a scene remembers about an item. Everything else (text, colours, sounds, locks…) is shared by all scenes.
const FIELDS = ['visible', 'x', 'y', 'w', 'h', 'rotation', 'opacity', 'flipX', 'flipY',
  'fontSize', 'strokeWidth', 'padding', 'radius', 'shadowBlur', 'letterSpacing', 'borderWidth', 'natW', 'natH'];
const GEOMETRY = ['x', 'y', 'w', 'h', 'rotation'];

const overlaps = (r, stage) => r.x < stage.width && r.y < stage.height && r.x + r.w > 0 && r.y + r.h > 0;
function onStage(r, stage) {
  if (!r.rotation) return overlaps(r, stage);
  const a = r.rotation * Math.PI / 180, c = Math.abs(Math.cos(a)), s = Math.abs(Math.sin(a));
  const w = r.w * c + r.h * s, h = r.w * s + r.h * c;
  return overlaps({ x: r.x + r.w / 2 - w / 2, y: r.y + r.h / 2 - h / 2, w, h }, stage);
}

function capture(sc) {
  const out = {};
  for (const it of sc.items) {
    const l = {};
    for (const k of FIELDS) if (it[k] !== undefined) l[k] = it[k];
    out[it.id] = l;
  }
  return out;
}

// Put a stored layout on the canvas (in place).
// still: only for looking at it (off-air editing), so nothing slides or starts playing.
function apply(sc, layout, { slide = 0, now = Date.now(), still = false } = {}) {
  for (const it of sc.items) {
    const was = { visible: it.visible, x: it.x, y: it.y };
    const here = onStage(it, sc.stage);
    const l = Object.prototype.hasOwnProperty.call(layout, it.id) ? layout[it.id] : null;
    if (!l) {
      if (here) it.visible = false;            // added in another scene: not part of this one
    } else if (here || onStage(l, sc.stage)) { // storage stays the way you last tidied it
      // A drawing that got new lines since has a new size: keep it where it is instead of squashing it.
      const redrawn = it.type === 'draw' && (l.natW !== it.natW || l.natH !== it.natH);
      for (const k of FIELDS) {
        if (l[k] === undefined || k === 'natW' || k === 'natH' || (redrawn && GEOMETRY.includes(k))) continue;
        it[k] = l[k];
      }
    }
    if (still) { it.glide = 0; continue; }
    it.glide = slide && was.visible && it.visible && (was.x !== it.x || was.y !== it.y) ? slide : 0;
    if (it.visible && !was.visible) {          // videos and clips start from the beginning when they appear
      if (it.type === 'video') { it.playing = true; it.playToken = now; }
      if (it.type === 'web' && /clips\.twitch\.tv/.test(it.url || '')) it.nonce = now;
    }
  }
}

// Off-air editing. An editor works on a view of the canvas with another scene's layout on it. This sorts what they
// changed (view -> edited) into what belongs to that scene and what belongs to the canvas, so that the stream never
// changes: anything that shows on stream right now keeps its content, its place in the layers, and its existence.
// usedIn(id): the name of another scene (not the edited one, not the live one) that shows the item, or ''.
const HARMLESS = ['name', 'locked', 'groupId']; // shared by all scenes, but never visible on stream
const CONTENT = ['natW', 'natH'];               // stored per scene to notice redrawn drawings, but really content
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function splitEdit(view, edited, live, usedIn) {
  const out = JSON.parse(JSON.stringify(live));
  const cur = new Map(out.items.map((i) => [i.id, i])), before = new Map(view.items.map((i) => [i.id, i]));
  const onAir = (i) => i.visible && onStage(i, live.stage);
  const airIds = new Set(out.items.filter(onAir).map((i) => i.id));
  const blocked = { shared: [], kept: [], order: false };
  const layout = []; // the items as the edited scene shows them
  for (const it of edited.items) {
    const c = cur.get(it.id), v = before.get(it.id);
    if (!c) {
      if (v) continue;                            // deleted by someone else in the meantime
      const n = { ...it, glide: 0 };
      if (onStage(it, live.stage)) n.visible = false; // new here: hidden in the scene on stream
      out.items.push(n);
      cur.set(n.id, n);
      layout.push(it);
      continue;
    }
    let res = it;
    if (v) {
      const keys = [...new Set([...Object.keys(v), ...Object.keys(it)])].filter((k) => !same(v[k], it[k]));
      const content = keys.filter((k) => (!FIELDS.includes(k) || CONTENT.includes(k)) && !HARMLESS.includes(k) && k !== 'glide');
      if (content.length && airIds.has(it.id)) {
        blocked.shared.push(it.name);
        if (it.type === 'draw') res = v;          // its size belongs to its lines
      } else for (const k of content) if (it[k] === undefined) delete c[k]; else c[k] = it[k];
      for (const k of keys) if (HARMLESS.includes(k)) if (it[k] === undefined) delete c[k]; else c[k] = it[k];
      // Storage is one shared place: tidying it counts for every scene.
      if (res === it && !onStage(it, live.stage) && !onStage(c, live.stage)) for (const k of keys) if (FIELDS.includes(k)) c[k] = it[k];
    }
    layout.push(res);
  }
  const left = new Set(edited.items.map((i) => i.id));
  for (const v of view.items) {
    if (left.has(v.id) || !cur.has(v.id)) continue;
    const where = airIds.has(v.id) ? 'live' : usedIn(v.id);
    if (where) { blocked.kept.push({ name: v.name, where }); layout.push(onStage(v, live.stage) ? { ...v, visible: false } : v); } else out.items = out.items.filter((i) => i.id !== v.id);
  }
  // Layer order is shared as well: take the new one unless it would change what covers what on stream.
  const ids = edited.items.map((i) => i.id), old = view.items.map((i) => i.id).filter((id) => left.has(id)), was = new Set(old);
  if (!same(ids, [...old, ...ids.filter((id) => !was.has(id))])) { // more than things deleted, or added on top
    const pos = new Map(ids.map((id, n) => [id, n])), at = new Map();
    let last = -1;
    for (const i of out.items) { last = pos.has(i.id) ? pos.get(i.id) : last + 0.0001; at.set(i.id, last); } // unknown ones stay above their neighbour
    const sorted = [...out.items].sort((a, b) => at.get(a.id) - at.get(b.id));
    const air = (l) => l.filter((i) => airIds.has(i.id)).map((i) => i.id);
    if (same(air(sorted), air(out.items))) out.items = sorted; else blocked.order = true;
  }
  return { live: out, layout: capture({ items: layout }), blocked };
}

module.exports = { capture, apply, onStage, splitEdit };
