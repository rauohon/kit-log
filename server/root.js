// The manual folder ("root"): default place, checks on a new one, and what moves along with it.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exists, resolveInRoot } from './files.js';
import { RECEIVED_DIR } from './sharezip.js';

// Where received share files go when the user has not chosen a manual folder.
// Kitlog.exe passes the real Documents folder (it may be in OneDrive).
export const defaultRoot = () => path.join(process.env.KITLOG_DOCUMENTS || path.join(os.homedir(), 'Documents'), 'Kitlog');

// Explorer's "경로로 복사" puts quotes around the path.
export const cleanPath = (s) => s.trim().replace(/^"(.*)"$/, '$1').trim();

const received = (rel) => rel.startsWith(`${RECEIVED_DIR}/`);

// Kits with a manual of the user's own: those depend on the root staying where it is.
export const ownKitCount = (db) =>
  new Set(db.prepare('SELECT d.kit_id, f.rel_path FROM source_file f JOIN document d ON d.id = f.document_id').all()
    .filter((r) => !received(r.rel_path)).map((r) => r.kit_id)).size;

// Manuals that came in share files were saved under the old root by Kitlog itself. Copy them to the new root
// (same relative path) so those kits keep working. The old copies stay.
export async function bringReceived(db, from, to) {
  const inside = path.relative(path.resolve(to), path.resolve(from));
  if (!inside || !(inside.startsWith('..') || path.isAbsolute(inside))) return 0; // new root contains the old one: files are found again there
  let n = 0;
  for (const { rel_path: rel } of db.prepare('SELECT DISTINCT rel_path FROM source_file').all()) {
    if (!received(rel)) continue;
    const [src, dst] = [resolveInRoot(from, rel), resolveInRoot(to, rel)];
    if ((await exists(dst)) || !(await exists(src))) continue;
    await fs.mkdir(path.dirname(dst), { recursive: true });
    const part = `${dst}.part`; // a copy cut short must not look like the manual
    try {
      await fs.copyFile(src, part);
      await fs.rename(part, dst);
    } catch (e) {
      await fs.rm(part, { force: true });
      throw e;
    }
    n++;
  }
  return n;
}
