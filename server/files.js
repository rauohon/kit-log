// Original manuals are read-only and referenced in place (never copied).
// A file is identified by size + fingerprint so it can be found again after the
// user renames a folder (e.g. appends "(완)" when a kit is finished).
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const CHUNK = 1024 * 1024;

export const PDF_EXT = new Set(['.pdf']);
export const IMG_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp']);
export const extOf = (name) => path.extname(name).toLowerCase();
export const collator = new Intl.Collator('ko', { numeric: true, sensitivity: 'base' });

// Cheap identity: hashing whole files (1.8GB, on OneDrive) is slow and may force cloud
// downloads. size + head + tail is enough to tell manuals apart.
export async function fingerprint(absPath) {
  const fh = await fs.open(absPath, 'r');
  try {
    const { size } = await fh.stat();
    const hash = crypto.createHash('sha256').update(String(size));
    const head = Buffer.alloc(Math.min(CHUNK, size));
    await fh.read(head, 0, head.length, 0);
    hash.update(head);
    if (size > CHUNK) {
      const tailLen = Math.min(CHUNK, size - CHUNK);
      const tail = Buffer.alloc(tailLen);
      await fh.read(tail, 0, tailLen, size - tailLen);
      hash.update(tail);
    }
    return { size, fingerprint: hash.digest('hex') };
  } finally {
    await fh.close();
  }
}

// Resolve a root-relative path and refuse anything that escapes the root.
export function resolveInRoot(root, rel) {
  const abs = path.resolve(root, rel);
  const relBack = path.relative(path.resolve(root), abs);
  if (relBack.startsWith('..') || path.isAbsolute(relBack)) throw Object.assign(new Error(`매뉴얼 루트 밖의 경로입니다: ${rel}`), { status: 400 });
  return abs;
}

export const toRel = (root, abs) => path.relative(root, abs).split(path.sep).join('/');

export async function exists(abs) {
  try {
    await fs.access(abs);
    return true;
  } catch {
    return false;
  }
}

// Every manual file under root, with size (no hashing).
export async function listManualFiles(root) {
  const out = [];
  async function walk(dir) {
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs);
      else if (e.isFile() && (PDF_EXT.has(extOf(e.name)) || IMG_EXT.has(extOf(e.name)))) {
        const { size } = await fs.stat(abs);
        out.push({ abs, rel: toRel(root, abs), size });
      }
    }
  }
  await walk(root);
  return out;
}

// Find registered files whose path no longer exists and re-point them by fingerprint.
// Returns { moved: [{id, from, to}], missing: [{id, rel_path}] }.
export async function relocateMissing(db, root) {
  const rows = db.prepare('SELECT id, rel_path, size, fingerprint FROM source_file').all();
  const lost = [];
  for (const r of rows) if (!(await exists(resolveInRoot(root, r.rel_path)))) lost.push(r);
  if (!lost.length) {
    db.prepare('UPDATE source_file SET missing = 0 WHERE missing = 1').run();
    return { moved: [], missing: [] };
  }
  const registered = new Set(rows.map((r) => r.rel_path));
  const candidates = (await listManualFiles(root)).filter((f) => !registered.has(f.rel));
  const moved = [];
  const missing = [];
  const update = db.prepare('UPDATE source_file SET rel_path = ?, missing = 0 WHERE id = ?');
  const markMissing = db.prepare('UPDATE source_file SET missing = 1 WHERE id = ?');
  const fpCache = new Map();
  for (const r of lost) {
    let found = null;
    for (const c of candidates) {
      if (c.size !== r.size || c.taken) continue;
      if (!fpCache.has(c.rel)) fpCache.set(c.rel, (await fingerprint(c.abs)).fingerprint);
      if (fpCache.get(c.rel) === r.fingerprint) {
        found = c;
        break;
      }
    }
    if (found) {
      found.taken = true;
      update.run(found.rel, r.id);
      moved.push({ id: r.id, from: r.rel_path, to: found.rel });
    } else {
      markMissing.run(r.id);
      missing.push({ id: r.id, rel_path: r.rel_path });
    }
  }
  return { moved, missing };
}
