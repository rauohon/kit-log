// Folder import: turn the user's manual folder tree into kit candidates.
// Conventions found in the real folder (2026-11-17):
//   - a folder that directly holds manual files = one kit
//   - parent folders are shown for reference only; classification lives in the app
//     (manufacturer / series / tags), not in the folder tree
//   - "(완)" in the name = build complete
//   - loose PDFs at the root = one kit each
//   - each PDF = one document; all images in a folder = one document (natural sort)
import fs from 'node:fs/promises';
import path from 'node:path';
import { PDF_EXT, IMG_EXT, extOf, collator, toRel } from './files.js';

const DONE_MARK = /\s*\(완\)\s*/g;

export function parseKitName(raw) {
  const complete = /\(완\)/.test(raw);
  const name = raw.replace(DONE_MARK, ' ').replace(/\s+/g, ' ').trim();
  return { name: name || raw, complete };
}

// startAbs: folder to scan, inside root (default: root). Kit/folder rules stay relative to root,
// so scanning "estailev(완)" alone yields the same kit as a full scan.
export async function scanRoot(root, startAbs = root) {
  const kits = [];
  const warnings = [];

  async function walk(dirAbs, segs) {
    const entries = (await fs.readdir(dirAbs, { withFileTypes: true })).sort((a, b) => collator.compare(a.name, b.name));
    const files = entries.filter((e) => e.isFile());
    const pdfs = files.filter((f) => PDF_EXT.has(extOf(f.name)));
    const imgs = files.filter((f) => IMG_EXT.has(extOf(f.name)));
    const fileInfo = async (f) => {
      const abs = path.join(dirAbs, f.name);
      return { rel: toRel(root, abs), size: (await fs.stat(abs)).size };
    };

    if (segs.length === 0) {
      for (const f of pdfs) {
        const base = path.parse(f.name).name;
        kits.push(makeKit(root, [], base, [{ kind: 'pdf', title: base, files: [await fileInfo(f)] }], toRel(root, path.join(dirAbs, f.name))));
      }
      if (imgs.length) warnings.push(`루트 폴더의 이미지 ${imgs.length}장은 키트 폴더에 속하지 않아 건너뜀`);
    } else if (pdfs.length || imgs.length) {
      const docs = [];
      for (const f of pdfs) docs.push({ kind: 'pdf', title: path.parse(f.name).name, files: [await fileInfo(f)] });
      if (imgs.length) {
        const list = [];
        for (const f of imgs) list.push(await fileInfo(f));
        docs.push({ kind: 'images', title: `이미지 ${imgs.length}장`, files: list });
      }
      kits.push(makeKit(root, segs.slice(0, -1), segs.at(-1), docs, toRel(root, dirAbs)));
    }

    for (const d of entries.filter((e) => e.isDirectory())) await walk(path.join(dirAbs, d.name), [...segs, d.name]);
  }

  const startSegs = path.relative(root, startAbs).split(path.sep).filter(Boolean);
  await walk(startAbs, startSegs);
  return { kits, warnings };
}

function makeKit(root, folderSegs, rawName, documents, key) {
  const { name, complete } = parseKitName(rawName);
  const flags = [];
  if (documents.some((d) => d.kind === 'pdf') && documents.some((d) => d.kind === 'images')) flags.push('pdf_and_images');
  if (documents.filter((d) => d.kind === 'pdf').length > 1) flags.push('multiple_pdfs');
  return {
    key,
    name,
    folder: folderSegs.join('/') || null,
    buildStatus: complete ? 'complete' : 'incomplete',
    documents,
    flags,
  };
}
