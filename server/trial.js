// Before an update, Kitlog.exe starts the new version once on a copy of the records (tools/release/Updater.cs).
// A new version that cannot open them is then found out while the old one is still in place.
import fs from 'node:fs/promises';
import path from 'node:path';

export const TRIAL_DIR = 'update-test'; // in the records folder; Updater.cs uses the same name and deletes it

export async function copyForTrial(db, home) {
  const dir = path.join(home, TRIAL_DIR);
  await fs.rm(dir, { recursive: true, force: true });
  await fs.mkdir(path.join(dir, 'data'), { recursive: true });
  db.prepare('VACUUM INTO ?').run(path.join(dir, 'data', 'kitlog.db'));
}
