/*
 * Scene patches, shared by the server (require) and the browser (window.ScenePatch).
 * Instead of sending the whole canvas, editors send only what changed, so several people
 * can edit the same canvas at once without overwriting each other's work.
 *
 * A patch looks like: { upsert: [item…], remove: [id…], order: [id…], stage, preview, groups, sounds, soundMaster, zones, triggers, emoteFx, chat, scenes, activeScene }
 * Every field is optional.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.ScenePatch = api;
})(typeof self !== 'undefined' ? self : this, () => {
  'use strict';
  const KEYS = ['stage', 'preview', 'groups', 'sounds', 'soundMaster', 'zones', 'triggers', 'emoteFx', 'chat', 'scenes', 'activeScene'];
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // What turns `base` into `cur`? Returns null when nothing changed.
  function diff(base, cur) {
    const p = {};
    const before = new Map((base.items || []).map((i) => [i.id, JSON.stringify(i)]));
    const upsert = [];
    for (const it of cur.items || []) if (before.get(it.id) !== JSON.stringify(it)) upsert.push(clone(it));
    const now = new Set((cur.items || []).map((i) => i.id));
    const remove = (base.items || []).filter((i) => !now.has(i.id)).map((i) => i.id);
    if (upsert.length) p.upsert = upsert;
    if (remove.length) p.remove = remove;
    const bo = (base.items || []).map((i) => i.id), co = (cur.items || []).map((i) => i.id);
    if (bo.join('\n') !== co.join('\n')) p.order = co;
    for (const k of KEYS) if (!same(base[k], cur[k])) p[k] = clone(cur[k]);
    return Object.keys(p).length ? p : null;
  }

  // Apply a patch in place. Items whose id is in `keep` are not overwritten (local edits in progress).
  function apply(sc, p, keep) {
    if (!p) return sc;
    sc.items = sc.items || [];
    if (p.remove) {
      const gone = new Set(p.remove);
      sc.items = sc.items.filter((i) => !gone.has(i.id));
    }
    if (p.upsert) {
      const index = new Map(sc.items.map((i, n) => [i.id, n]));
      for (const it of p.upsert) {
        if (!it || typeof it.id !== 'string' || (keep && keep.has(it.id))) continue;
        if (index.has(it.id)) sc.items[index.get(it.id)] = clone(it);
        else { index.set(it.id, sc.items.length); sc.items.push(clone(it)); }
      }
    }
    if (Array.isArray(p.order)) {
      // Items the sender didn't know about (added by someone else meanwhile) stay on top.
      const pos = new Map(p.order.map((id, n) => [id, n]));
      const known = sc.items.filter((i) => pos.has(i.id)).sort((a, b) => pos.get(a.id) - pos.get(b.id));
      const extra = sc.items.filter((i) => !pos.has(i.id));
      sc.items = known.concat(extra);
    }
    for (const k of KEYS) if (p[k] !== undefined) sc[k] = clone(p[k]);
    return sc;
  }

  return { diff, apply, clone, KEYS };
});
