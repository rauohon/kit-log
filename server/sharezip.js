// Share file with the manual: a STORE zip of share.json (server/share.js, first entry) and the kit's original
// manual files. The receiver gets a new kit from it, with the files saved in a new folder under their manual root.
// Names inside the zip are never used as paths; every file is checked against its fingerprint.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { exportShare, importShare, checkShare } from './share.js';
import { fingerprint, resolveInRoot, relocateMissing, exists, extOf, toRel, PDF_EXT, IMG_EXT } from './files.js';
import { importKit, deleteKit, updateKit } from './kits.js';

export const RECEIVED_DIR = 'Kitlog 받은 키트';
export const MAX_BYTES = 0xffffffff - 1024 * 1024; // zip without the 64-bit extension
const MAX_JSON = 20 * 1024 * 1024;
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const bad = () => fail(400, 'Kitlog 공유 파일이 아니거나 파일이 손상되었습니다');

// What goes in: share.json's data + the files. Throws when an original cannot be found.
async function collect(db, root, kitId) {
  const share = exportShare(db, kitId);
  const docs = db.prepare('SELECT id, title FROM document WHERE kit_id = ? ORDER BY seq').all(kitId);
  const rows = db.prepare('SELECT rel_path, size, fingerprint FROM source_file WHERE document_id = ? ORDER BY seq');
  const load = () => docs.map((d) => rows.all(d.id));
  let lists = load();
  const missing = async () => {
    for (const f of lists.flat()) if (!(await exists(resolveInRoot(root, f.rel_path)))) return f.rel_path;
    return null;
  };
  if (await missing()) {
    await relocateMissing(db, root);
    lists = load();
    const gone = await missing();
    if (gone) throw fail(410, `원본 파일을 찾을 수 없습니다: ${gone}`);
  }
  const files = [];
  for (const [i, list] of lists.entries()) {
    share.documents[i].title = docs[i].title;
    for (const [j, f] of list.entries()) {
      const abs = resolveInRoot(root, f.rel_path);
      const now = await fingerprint(abs);
      if (now.fingerprint !== f.fingerprint) throw fail(409, `등록한 뒤 내용이 바뀐 파일이 있습니다: ${f.rel_path}`);
      const entry = `${i + 1}-${String(j + 1).padStart(3, '0')}${extOf(f.rel_path)}`;
      share.documents[i].files[j].entry = entry;
      files.push({ entry, abs, size: now.size });
    }
  }
  const json = Buffer.from(JSON.stringify(share));
  const bytes = 22 + [{ entry: 'share.json', size: json.length }, ...files].reduce((n, f) => n + 76 + 2 * Buffer.byteLength(f.entry) + f.size, 0);
  if (bytes > MAX_BYTES) throw fail(400, '매뉴얼이 4GB를 넘어 한 파일로 만들 수 없습니다');
  return { share, json, files, bytes };
}

export async function shareZipInfo(db, root, kitId) {
  const { share, files, bytes } = await collect(db, root, kitId);
  return { name: share.kit.name, bytes, files: files.length };
}

const crcOf = async (abs) => {
  let c = 0;
  for await (const chunk of fs.createReadStream(abs)) c = zlib.crc32(chunk, c);
  return c;
};

// → { name, bytes, stream }
export async function openShareZip(db, root, kitId) {
  const { share, json, files, bytes } = await collect(db, root, kitId);
  async function* body() {
    const central = [];
    let offset = 0;
    for (const f of [{ entry: 'share.json', data: json, size: json.length }, ...files]) {
      const name = Buffer.from(f.entry);
      const crc = f.data ? zlib.crc32(f.data) : await crcOf(f.abs);
      const h = Buffer.alloc(30);
      h.writeUInt32LE(0x04034b50, 0);
      h.writeUInt16LE(20, 4);
      h.writeUInt16LE(0x21, 12); // 1980-01-01: no real date
      h.writeUInt32LE(crc, 14);
      h.writeUInt32LE(f.size, 18);
      h.writeUInt32LE(f.size, 22);
      h.writeUInt16LE(name.length, 26);
      yield Buffer.concat([h, name]);
      if (f.data) yield f.data;
      else {
        let sent = 0;
        for await (const chunk of fs.createReadStream(f.abs)) { sent += chunk.length; yield chunk; }
        if (sent !== f.size) throw new Error(`file changed while reading: ${f.entry}`);
      }
      const c = Buffer.alloc(46);
      c.writeUInt32LE(0x02014b50, 0);
      c.writeUInt16LE(20, 4);
      h.copy(c, 6, 4, 28);
      c.writeUInt32LE(offset, 42);
      central.push(c, name);
      offset += 30 + name.length + f.size;
    }
    const cd = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(files.length + 1, 8);
    end.writeUInt16LE(files.length + 1, 10);
    end.writeUInt32LE(cd.length, 12);
    end.writeUInt32LE(offset, 16);
    yield Buffer.concat([cd, end]);
  }
  return { name: share.kit.name, bytes, stream: Readable.from(body(), { objectMode: false }) };
}

// name → { start, size } of every entry; only the plain zips this app writes are read.
async function readEntries(fh) {
  const { size } = await fh.stat();
  const read = async (pos, len) => {
    if (pos < 0 || len < 0 || pos + len > size) throw bad();
    const b = Buffer.alloc(len);
    await fh.read(b, 0, len, pos);
    return b;
  };
  const end = await read(size - 22, 22);
  if (end.readUInt32LE(0) !== 0x06054b50) throw bad();
  const cd = await read(end.readUInt32LE(16), end.readUInt32LE(12));
  const out = new Map();
  for (let p = 0, n = end.readUInt16LE(10); n > 0; n--) {
    if (p + 46 > cd.length || cd.readUInt32LE(p) !== 0x02014b50) throw bad();
    const len = cd.readUInt32LE(p + 24);
    if (cd.readUInt16LE(p + 10) !== 0 || cd.readUInt32LE(p + 20) !== len) throw bad();
    const nameLen = cd.readUInt16LE(p + 28);
    const name = cd.toString('utf8', p + 46, p + 46 + nameLen);
    const local = cd.readUInt32LE(p + 42);
    const lh = await read(local, 30);
    if (lh.readUInt32LE(0) !== 0x04034b50) throw bad();
    const start = local + 30 + lh.readUInt16LE(26) + lh.readUInt16LE(28);
    if (start + len > size || out.has(name)) throw bad();
    out.set(name, { start, size: len });
    p += 46 + nameLen + cd.readUInt16LE(p + 30) + cd.readUInt16LE(p + 32);
  }
  return { entries: out, read };
}

// A name from the file → one safe Windows/Linux file name.
export function safeFileName(s, fallback) {
  const t = String(s ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim().slice(0, 80).replace(/[. ]+$/, '');
  return !t || /^\.+/.test(t) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(t) ? fallback : t;
}

// Make a new kit from a share zip on disk. Nothing is left behind when it fails.
export async function importShareZip(db, root, zipPath) {
  const fh = await fs.promises.open(zipPath, 'r');
  let dir = null;
  let kitId = null;
  try {
    const { entries, read } = await readEntries(fh);
    const meta = entries.get('share.json');
    if (!meta || meta.size > MAX_JSON) throw bad();
    let share;
    try { share = JSON.parse((await read(meta.start, meta.size)).toString('utf8')); } catch { throw bad(); }
    checkShare(share);
    for (const d of share.documents) {
      const okExt = d.kind === 'pdf' ? PDF_EXT : IMG_EXT;
      if (!['pdf', 'images'].includes(d.kind) || !d.files.length || (d.kind === 'pdf' && d.files.length !== 1)) throw bad();
      for (const f of d.files) if (typeof f.entry !== 'string' || !entries.has(f.entry) || !okExt.has(extOf(f.entry))) throw bad();
    }
    const known = db.prepare('SELECT k.name FROM source_file f JOIN document d ON d.id = f.document_id JOIN kit k ON k.id = d.kit_id WHERE f.fingerprint = ? LIMIT 1');
    const mine = share.documents.flatMap((d) => d.files).map((f) => known.get(f.fingerprint)).find(Boolean);
    if (mine) throw fail(409, `이 매뉴얼은 이미 "${mine.name}" 키트로 등록되어 있습니다. 그 키트 화면의 "공유 파일 가져오기"를 쓰세요.`);

    const kitName = String(share.kit?.name ?? '').trim().slice(0, 200) || '받은 키트';
    const base = safeFileName(kitName, '받은 키트');
    await fs.promises.mkdir(path.join(root, RECEIVED_DIR), { recursive: true });
    for (let n = 1; !dir; n++) {
      const abs = path.join(root, RECEIVED_DIR, n === 1 ? base : `${base} (${n})`);
      try { await fs.promises.mkdir(abs); dir = abs; } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const documents = [];
    for (const [i, d] of share.documents.entries()) {
      const title = String(d.title ?? '').trim().slice(0, 200) || `문서 ${i + 1}`;
      const files = [];
      for (const [j, f] of d.files.entries()) {
        const { start, size } = entries.get(f.entry);
        const stem = d.kind === 'pdf' ? `${i + 1}_${safeFileName(title, '매뉴얼')}` : `${i + 1}_${String(j + 1).padStart(3, '0')}`;
        const abs = path.join(dir, stem + extOf(f.entry));
        const src = size ? fs.createReadStream(zipPath, { start, end: start + size - 1 }) : Readable.from([]);
        await pipeline(src, fs.createWriteStream(abs, { flags: 'wx' }));
        if ((await fingerprint(abs)).fingerprint !== f.fingerprint) throw bad();
        files.push({ rel: toRel(root, abs) });
      }
      documents.push({ kind: d.kind, title, files });
    }
    kitId = (await importKit(db, root, { key: toRel(root, dir), name: kitName, buildStatus: 'incomplete', documents })).kitId;
    const result = importShare(db, kitId, share);
    const text = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 200) : null);
    updateKit(db, kitId, { manufacturer: text(share.kit?.manufacturer), series: text(share.kit?.series), grade: text(share.kit?.grade) });
    return { kitId, name: kitName, folder: toRel(root, dir), ...result };
  } catch (e) {
    if (kitId) deleteKit(db, kitId);
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true }); // only the folder made above
    throw e;
  } finally {
    await fh.close();
  }
}
