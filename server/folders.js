// Folder browser for "폴더 고르기": lists sub-folders so the user can click to the manual folder instead of
// typing its path. Names only, read-only.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PDF_EXT, IMG_EXT, extOf, collator, exists } from './files.js';

const isDir = (abs) => fs.stat(abs).then((s) => s.isDirectory(), () => false);

// Where people keep manuals. OneDrive may hold the real Documents / Pictures / Desktop.
export async function startPlaces() {
  const home = os.homedir();
  const oneDrive = process.env.OneDrive;
  const out = [];
  const seen = new Set();
  const add = async (label, abs) => {
    if (!abs || seen.has(abs.toLowerCase()) || !(await isDir(abs))) return;
    seen.add(abs.toLowerCase());
    out.push({ label, path: abs });
  };
  for (const [label, dir, local] of [['바탕 화면', 'Desktop', '바탕 화면'], ['문서', 'Documents', '문서'], ['사진', 'Pictures', '사진'], ['다운로드', 'Downloads', '다운로드']]) {
    await add(label, path.join(home, dir));
    if (oneDrive) for (const d of [dir, local]) await add(`${label} (OneDrive)`, path.join(oneDrive, d));
  }
  await add('OneDrive', oneDrive);
  if (process.platform === 'win32') {
    // A: and B: are floppy letters. A sleeping or broken drive must not hold up the others.
    const letters = [...'CDEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `${c}:\\`);
    const slow = (ms) => new Promise((res) => { setTimeout(res, ms, false).unref(); });
    const there = await Promise.all(letters.map((d) => Promise.race([exists(d), slow(1500)])));
    for (const [i, d] of letters.entries()) if (there[i]) out.push({ label: `${d[0]} 드라이브`, path: d });
  } else {
    await add('홈', home);
    await add('/', '/');
  }
  return out;
}

// → { path, parent, folders: [{ name, path }], manuals: { pdf, images } }
export async function listFolder(dir) {
  const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
  // no network paths: opening \\server\share makes Windows log in there
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || /^[\\/]{2}/.test(dir)) throw bad('폴더 경로가 올바르지 않습니다');
  const abs = path.resolve(dir);
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (e) {
    throw bad(e.code === 'ENOENT' || e.code === 'ENOTDIR' ? '폴더가 없습니다' : '열 수 없는 폴더입니다');
  }
  const folders = [];
  const manuals = { pdf: 0, images: 0 };
  for (const e of entries) {
    if (/^[.$]/.test(e.name) || e.name === 'System Volume Information') continue;
    if (e.isDirectory()) folders.push({ name: e.name, path: path.join(abs, e.name) });
    else if (PDF_EXT.has(extOf(e.name))) manuals.pdf++;
    else if (IMG_EXT.has(extOf(e.name))) manuals.images++;
  }
  folders.sort((a, b) => collator.compare(a.name, b.name));
  const parent = path.dirname(abs);
  return { path: abs, parent: parent === abs ? null : parent, folders, manuals };
}
