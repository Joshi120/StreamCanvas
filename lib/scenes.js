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
function apply(sc, layout, { slide = 0, now = Date.now() } = {}) {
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
    it.glide = slide && was.visible && it.visible && (was.x !== it.x || was.y !== it.y) ? slide : 0;
    if (it.visible && !was.visible) {          // videos and clips start from the beginning when they appear
      if (it.type === 'video') { it.playing = true; it.playToken = now; }
      if (it.type === 'web' && /clips\.twitch\.tv/.test(it.url || '')) it.nonce = now;
    }
  }
}

module.exports = { capture, apply, onStage };
