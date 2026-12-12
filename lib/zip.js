/*
 * Small zip reader and writer for canvas exports. Writes uncompressed entries (media is compressed already),
 * streamed file by file. Reads stored and deflated entries, so a file that was unpacked and zipped again works.
 * No zip64: everything stays under 4 GB.
 */
'use strict';
const fs = require('node:fs');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const MAX = 0xffffffff;

let table;
function crcSlow(buf, crc = 0) {
  if (!table) table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  crc = ~crc;
  for (const b of buf) crc = table[(crc ^ b) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}
const crc32 = zlib.crc32 || crcSlow; // built in since Node 22.2

// entries: [{ name, file, size } | { name, data }]. Returns { size, stream } with the exact size of the zip.
function create(entries, when = new Date()) {
  const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
  const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
  const list = entries.map((e) => ({ ...e, n: Buffer.from(e.name, 'utf8'), size: e.data ? e.data.length : e.size }));
  const size = list.reduce((n, e) => n + 30 + e.n.length + e.size + 46 + e.n.length, 22);
  if (size >= MAX || list.length >= 0xffff) throw Object.assign(new Error('This is too much for one file (4 GB at most). Export without the media.'), { status: 413 });
  const common = (e) => {
    const b = Buffer.alloc(26);
    b.writeUInt16LE(20, 0); b.writeUInt16LE(0x0800, 2); b.writeUInt16LE(0, 4); // version, UTF-8 names, stored
    b.writeUInt16LE(time, 6); b.writeUInt16LE(date, 8);
    b.writeUInt32LE(e.crc, 10); b.writeUInt32LE(e.size, 14); b.writeUInt32LE(e.size, 18);
    b.writeUInt16LE(e.n.length, 22);
    return b;
  };
  async function* body() {
    let at = 0;
    for (const e of list) {
      e.crc = 0;
      if (e.data) e.crc = crc32(e.data);
      else for await (const c of fs.createReadStream(e.file)) e.crc = crc32(c, e.crc);
      e.at = at;
      yield Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), common(e), e.n]);
      let sent = 0;
      if (e.data) { yield e.data; sent = e.size; } else for await (const c of fs.createReadStream(e.file)) { sent += c.length; yield c; }
      if (sent !== e.size) throw new Error('A file changed during the export');
      at += 30 + e.n.length + e.size;
    }
    const start = at;
    for (const e of list) {
      const tail = Buffer.alloc(14); // comment, disk, attributes: none
      tail.writeUInt32LE(e.at, 10);
      yield Buffer.concat([Buffer.from([0x50, 0x4b, 1, 2, 20, 0]), common(e), tail, e.n]);
      at += 46 + e.n.length;
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(list.length, 8); end.writeUInt16LE(list.length, 10);
    end.writeUInt32LE(at - start, 12); end.writeUInt32LE(start, 16);
    yield end;
  }
  return { size, stream: Readable.from(body(), { objectMode: false }) };
}

const bad = () => Object.assign(new Error('This zip file is damaged or not a Horizyx export'), { status: 400 });
async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fh.read(b, 0, len, pos);
  if (bytesRead !== len) throw bad();
  return b;
}
// Map of name -> { size, csize, method, crc, at }
async function list(file) {
  const fh = await fs.promises.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const tailLen = Math.min(size, 22 + 0xffff);
    if (tailLen < 22) throw bad();
    const tail = await readAt(fh, size - tailLen, tailLen);
    const e = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
    if (e < 0 || e + 22 > tail.length) throw bad();
    const cdSize = tail.readUInt32LE(e + 12), cdAt = tail.readUInt32LE(e + 16);
    if (cdSize > 16e6 || cdAt + cdSize > size) throw bad();
    const cd = await readAt(fh, cdAt, cdSize);
    const out = new Map();
    for (let p = 0; p + 46 <= cd.length && cd.readUInt32LE(p) === 0x02014b50;) {
      const n = cd.readUInt16LE(p + 28), x = cd.readUInt16LE(p + 30), c = cd.readUInt16LE(p + 32);
      const flags = cd.readUInt16LE(p + 8);
      out.set(cd.toString('utf8', p + 46, p + 46 + n), { encrypted: !!(flags & 1), method: cd.readUInt16LE(p + 10), crc: cd.readUInt32LE(p + 16), csize: cd.readUInt32LE(p + 20), size: cd.readUInt32LE(p + 24), at: cd.readUInt32LE(p + 42) });
      p += 46 + n + x + c;
    }
    return out;
  } finally { await fh.close(); }
}
// One entry's contents, piece by piece. Never yields more than the entry says it holds, and checks its checksum.
async function* read(file, e) {
  if (e.encrypted || ![0, 8].includes(e.method)) throw bad();
  const fh = await fs.promises.open(file, 'r');
  let start;
  try {
    const h = await readAt(fh, e.at, 30);
    if (h.readUInt32LE(0) !== 0x04034b50) throw bad();
    start = e.at + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
  } finally { await fh.close(); }
  let n = 0, crc = 0;
  if (e.csize) {
    const raw = fs.createReadStream(file, { start, end: start + e.csize - 1 });
    let src = raw;
    if (e.method === 8) { src = zlib.createInflateRaw(); raw.on('error', (err) => src.destroy(err)); raw.pipe(src); }
    try {
      for await (const c of src) {
        n += c.length;
        if (n > e.size) throw bad();
        crc = crc32(c, crc);
        yield c;
      }
    } catch (err) { throw err.status ? err : bad(); } finally { raw.destroy(); }
  }
  if (n !== e.size || (crc >>> 0) !== e.crc) throw bad();
}
module.exports = { create, list, read };
