/*
 * What a moderator may do on a canvas. The owner always may do everything.
 *   all       everything (the default)
 *   nodelete  everything, but deleting only what they added themselves
 *   run       run the show: scenes, sounds, triggers, show/hide, timers and goal counts. No changes to the design
 * limit() takes an edit (base -> edited) and returns it without whatever the level doesn't allow.
 */
'use strict';
const LEVELS = ['all', 'nodelete', 'run'];
const RUN_ITEM = ['visible', 'playing', 'playToken', 'nonce', 'running', 'endsAt', 'remainingSec', 'startedAt', 'elapsedSec'];
const clone = (v) => JSON.parse(JSON.stringify(v));

function limit(level, base, edited, made) {
  if (level === 'all') return edited;
  if (level === 'run') {
    const out = clone(base), now = new Map(edited.items.map((i) => [i.id, i])), snd = new Map((edited.sounds || []).map((s) => [s.id, s]));
    for (const it of out.items) {
      const e = now.get(it.id);
      if (!e) continue;
      for (const k of RUN_ITEM) if (it[k] !== undefined && e[k] !== undefined) it[k] = e[k];
      if (it.widget === 'goal' && e.current !== undefined) it.current = e.current;
    }
    for (const s of out.sounds || []) { const e = snd.get(s.id); if (e) { s.volume = e.volume; s.muted = e.muted; } }
    out.soundMaster = edited.soundMaster;
    return out;
  }
  // nodelete: put back what is gone, where it was.
  const out = { ...edited };
  for (const k of ['items', 'sounds', 'triggers', 'zones']) {
    const list = [...(edited[k] || [])], have = new Set(list.map((x) => x.id));
    (base[k] || []).forEach((x, n) => {
      if (have.has(x.id) || made.has(x.id)) return;
      const before = base[k].slice(0, n).reverse().find((y) => have.has(y.id));
      list.splice(before ? list.findIndex((y) => y.id === before.id) + 1 : 0, 0, clone(x));
      have.add(x.id);
    });
    out[k] = list;
  }
  const groups = new Set((edited.groups || []).map((g) => g.id)), used = new Set(out.items.map((i) => i.groupId));
  out.groups = [...(edited.groups || []), ...(base.groups || []).filter((g) => !groups.has(g.id) && used.has(g.id))];
  return out;
}
// Requests that change something: which ones a level may send.
function mayRequest(level, method, sub) {
  if (level === 'all' || method === 'GET') return true;
  if (level === 'run') return sub === '/sound' || /^\/triggers\/[^/]+\/test$/.test(sub) || sub === '/deck/reset';
  return !(method === 'DELETE' && sub.startsWith('/library/'));
}
module.exports = { LEVELS, limit, mayRequest };
