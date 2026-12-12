/*
 * Canvas backups: whole-canvas snapshots (items, groups, zones, triggers, Studio sounds, scenes) in <user>/backups.
 * index.json lists them (newest first); every backup is one JSON file. Uploaded media is not copied.
 *
 * Automatic ones get thinner with age: everything from the last 2 hours, then one per hour for 2 days,
 * then one per day for 30 days. Ones you saved yourself stay until you delete them.
 */
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const H = 3600e3, DAY = 24 * H;
const AUTO_EVERY = 15 * 60e3;
const MAX_MANUAL = 30;

const indexFile = (dir) => path.join(dir, 'index.json');
const bodyFile = (dir, id) => path.join(dir, id + '.json');
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + '.tmp', text);
  fs.renameSync(file + '.tmp', file);
}
function list(dir) {
  try { const l = JSON.parse(fs.readFileSync(indexFile(dir), 'utf8')); return Array.isArray(l) ? l : []; } catch { return []; }
}
// Which entries to keep (newest first in, newest first out).
function thin(entries, now) {
  const slots = new Set();
  return entries.filter((e) => {
    if (e.kind === 'manual') return true;
    const age = now - e.at;
    if (age <= 2 * H) return true;
    if (age > 30 * DAY) return false;
    const slot = age <= 2 * DAY ? 'h' + Math.floor(e.at / H) : 'd' + Math.floor(e.at / DAY);
    if (slots.has(slot)) return false;
    slots.add(slot);
    return true;
  });
}
function add(dir, { kind, name = '', by = '', scene, layouts }, now = Date.now()) {
  const entries = list(dir);
  const body = JSON.stringify({ scene, layouts });
  const hash = crypto.createHash('sha1').update(body).digest('hex');
  if (kind !== 'manual' && entries[0] && entries[0].hash === hash) return entries[0]; // nothing changed since the last one
  const entry = { id: crypto.randomBytes(8).toString('hex'), at: now, kind, name, by, items: scene.items.length, scenes: (scene.scenes || []).length, hash };
  write(bodyFile(dir, entry.id), body);
  const keep = thin([entry, ...entries], now);
  write(indexFile(dir), JSON.stringify(keep));
  const kept = new Set(keep.map((e) => e.id));
  for (const e of entries) if (!kept.has(e.id)) fs.rmSync(bodyFile(dir, e.id), { force: true });
  return entry;
}
function read(dir, id) {
  if (!list(dir).some((e) => e.id === id)) return null;
  try { return JSON.parse(fs.readFileSync(bodyFile(dir, id), 'utf8')); } catch { return null; }
}
function remove(dir, id) {
  const entries = list(dir);
  if (!entries.some((e) => e.id === id)) return false;
  write(indexFile(dir), JSON.stringify(entries.filter((e) => e.id !== id)));
  fs.rmSync(bodyFile(dir, id), { force: true });
  return true;
}
module.exports = { list, add, read, remove, thin, AUTO_EVERY, MAX_MANUAL };
