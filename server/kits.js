// Kit registration and queries.
import { tx, nowIso } from './db.js';
import { fingerprint, resolveInRoot } from './files.js';
import { pdfPages, imagePage } from './pageinfo.js';
import { ROLES } from './roles.js';
import { ensureEntity, setKitTags } from './taxonomy.js';

// Read everything from disk first (slow, async), then write in one transaction.
export async function importKit(db, root, cand) {
  const docs = [];
  for (const d of cand.documents) {
    const files = [];
    for (const f of d.files) {
      const abs = resolveInRoot(root, f.rel);
      const fp = await fingerprint(abs);
      const pages = d.kind === 'pdf' ? await pdfPages(abs) : [await imagePage(abs)];
      files.push({ rel: f.rel, ...fp, pages });
    }
    docs.push({ kind: d.kind, title: d.title, files });
  }

  return tx(db, () => {
    const now = nowIso();
    // Folder = kit: if this folder was imported before (a file added later, or a kit
    // that was split/deleted), the new documents join that existing kit.
    const existing = cand.key ? db.prepare('SELECT id FROM kit WHERE import_key = ?').get(cand.key) : null;
    const kitId = existing
      ? existing.id
      : Number(
          db
            .prepare(
              `INSERT INTO kit (name, build_status, scan_status, import_key, created_at, updated_at)
               VALUES (?, ?, 'done', ?, ?, ?)`,
            )
            .run(cand.name, cand.buildStatus === 'complete' ? 'complete' : 'incomplete', cand.key, now, now).lastInsertRowid,
        );
    if (existing) db.prepare('UPDATE kit SET updated_at = ? WHERE id = ?').run(now, kitId);
    const seqBase = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM document WHERE kit_id = ?').get(kitId).m;
    const insDoc = db.prepare('INSERT INTO document (kit_id, kind, title, seq) VALUES (?, ?, ?, ?)');
    const insFile = db.prepare('INSERT INTO source_file (document_id, rel_path, size, fingerprint, seq) VALUES (?, ?, ?, ?, ?)');
    const insPage = db.prepare(
      'INSERT INTO page (document_id, page_no, printed_no, source_file_id, file_page, width, height) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    let pageTotal = 0;
    docs.forEach((d, di) => {
      const docId = Number(insDoc.run(kitId, d.kind, d.title, seqBase + di + 1).lastInsertRowid);
      let pageNo = 0;
      d.files.forEach((f, fi) => {
        const fileId = Number(insFile.run(docId, f.rel, f.size, f.fingerprint, fi + 1).lastInsertRowid);
        for (const p of f.pages) insPage.run(docId, ++pageNo, p.printedNo, fileId, p.filePage, p.width, p.height);
      });
      pageTotal += pageNo;
    });
    return { kitId, documents: docs.length, pages: pageTotal, addedToExisting: !!existing };
  });
}

export function registeredPaths(db) {
  return new Set(db.prepare('SELECT rel_path FROM source_file').all().map((r) => r.rel_path));
}

const KIT_SUMMARY = `
  SELECT k.*,
    m.name AS manufacturer, s.name AS series,
    (SELECT group_concat(t.name, char(31)) FROM kit_tag kt JOIN tag t ON t.id = kt.tag_id WHERE kt.kit_id = k.id) AS tags_joined,
    (SELECT COUNT(*) FROM document d WHERE d.kit_id = k.id) AS document_count,
    (SELECT COUNT(*) FROM page p JOIN document d ON d.id = p.document_id WHERE d.kit_id = k.id) AS page_count,
    (SELECT COUNT(*) FROM source_file s JOIN document d ON d.id = s.document_id WHERE d.kit_id = k.id AND s.missing = 1) AS missing_files,
    (SELECT COALESCE(SUM(dl.count), 0) FROM decal_location dl JOIN page p ON p.id = dl.page_id JOIN document d ON d.id = p.document_id WHERE d.kit_id = k.id) AS decal_total,
    (SELECT COALESCE(SUM(pr.done_count), 0) FROM decal_progress pr JOIN decal_location dl ON dl.id = pr.decal_location_id JOIN page p ON p.id = dl.page_id JOIN document d ON d.id = p.document_id WHERE d.kit_id = k.id) AS decal_done,
    -- "이어서" continuations are folded into the step they continue (parts.js) and not counted on their own
    (SELECT COUNT(*) FROM assembly_step st WHERE st.kit_id = k.id AND st.step_no NOT LIKE '%이어서%') AS step_total,
    (SELECT COUNT(*) FROM assembly_step st JOIN step_progress sp ON sp.step_id = st.id WHERE st.kit_id = k.id AND sp.completed = 1 AND st.step_no NOT LIKE '%이어서%') AS step_done
  FROM kit k
  LEFT JOIN manufacturer m ON m.id = k.manufacturer_id
  LEFT JOIN series s ON s.id = k.series_id`;

// tags come back as one joined string; split into a sorted array
function withTags(row) {
  if (!row) return row;
  const { tags_joined, ...rest } = row;
  return { ...rest, tags: tags_joined ? tags_joined.split('').sort((a, b) => a.localeCompare(b, 'ko')) : [] };
}

export function listKits(db, { q, manufacturer, series, tag, build } = {}) {
  const where = [];
  const args = [];
  if (q) {
    where.push(`(k.name LIKE ? OR m.name LIKE ? OR s.name LIKE ? OR k.grade LIKE ? OR k.note LIKE ?
      OR EXISTS (SELECT 1 FROM kit_tag kt JOIN tag t ON t.id = kt.tag_id WHERE kt.kit_id = k.id AND t.name LIKE ?))`);
    args.push(...Array(6).fill(`%${q}%`));
  }
  // filter values are ids; 'none' = not set
  if (manufacturer) where.push(manufacturer === 'none' ? 'k.manufacturer_id IS NULL' : `k.manufacturer_id = ${Number(manufacturer)}`);
  if (series) where.push(series === 'none' ? 'k.series_id IS NULL' : `k.series_id = ${Number(series)}`);
  if (tag) {
    where.push('EXISTS (SELECT 1 FROM kit_tag kt WHERE kt.kit_id = k.id AND kt.tag_id = ?)');
    args.push(Number(tag));
  }
  if (build) {
    where.push('k.build_status = ?');
    args.push(build);
  }
  const sql = `${KIT_SUMMARY} ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY k.last_opened_at IS NULL, k.last_opened_at DESC, k.name`;
  return db.prepare(sql).all(...args).map(withTags);
}

export function getKit(db, id) {
  const kit = withTags(db.prepare(`${KIT_SUMMARY} WHERE k.id = ?`).get(id));
  if (!kit) return null;
  const documents = db.prepare('SELECT * FROM document WHERE kit_id = ? ORDER BY seq').all(id);
  const pageStmt = db.prepare(
    `SELECT p.id, p.page_no, p.printed_no, p.role, p.width, p.height, p.file_page, p.source_file_id
     FROM page p WHERE p.document_id = ? ORDER BY p.page_no`,
  );
  const fileStmt = db.prepare('SELECT id, rel_path, size, missing FROM source_file WHERE document_id = ? ORDER BY seq');
  for (const d of documents) {
    d.pages = pageStmt.all(d.id);
    d.files = fileStmt.all(d.id);
  }
  return { ...kit, documents };
}

const EDITABLE = {
  name: (v) => typeof v === 'string' && v.trim().length > 0,
  grade: (v) => v === null || typeof v === 'string',
  note: (v) => v === null || typeof v === 'string',
  build_status: (v) => ['incomplete', 'complete'].includes(v),
  scan_status: (v) => ['pending', 'done'].includes(v),
};

// manufacturer / series are given by name (created if new, null clears); tags as a full list of names.
export function updateKit(db, id, patch) {
  if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(id)) return null;
  const { manufacturer, series, tags, ...plain } = patch;
  const sets = [];
  const args = [];
  const nameOrNull = (v) => v === null || typeof v === 'string';
  if (manufacturer !== undefined) {
    if (!nameOrNull(manufacturer)) throw Object.assign(new Error('invalid value for manufacturer'), { status: 400 });
    sets.push('manufacturer_id = ?');
    args.push(ensureEntity(db, 'manufacturer', manufacturer));
  }
  if (series !== undefined) {
    if (!nameOrNull(series)) throw Object.assign(new Error('invalid value for series'), { status: 400 });
    sets.push('series_id = ?');
    args.push(ensureEntity(db, 'series', series));
  }
  if (tags !== undefined) {
    if (!Array.isArray(tags) || !tags.every((t) => typeof t === 'string')) throw Object.assign(new Error('invalid value for tags'), { status: 400 });
    setKitTags(db, id, tags);
  }
  for (const [k, v] of Object.entries(plain)) {
    if (!EDITABLE[k]) throw Object.assign(new Error(`not editable: ${k}`), { status: 400 });
    if (!EDITABLE[k](v)) throw Object.assign(new Error(`invalid value for ${k}`), { status: 400 });
    sets.push(`${k} = ?`);
    args.push(typeof v === 'string' ? v.trim() : v);
  }
  if (!sets.length) return getKit(db, id);
  db.prepare(`UPDATE kit SET ${sets.join(', ')}, updated_at = ? WHERE id = ?`).run(...args, nowIso(), id);
  return getKit(db, id);
}

// Many pages at once (the page-marking screen). pages: [{ id, role }], all of this kit; all or nothing.
export function setPageRoles(db, kitId, pages) {
  if (!Array.isArray(pages) || !pages.length || !pages.every((p) => Number.isInteger(p?.id) && ROLES.includes(p.role))) throw httpError(400, 'pages: [{ id, role }]');
  const upd = db.prepare('UPDATE page SET role = ? WHERE id = ? AND document_id IN (SELECT id FROM document WHERE kit_id = ?)');
  return tx(db, () => {
    for (const p of pages) if (!upd.run(p.role, p.id, kitId).changes) throw httpError(404, '이 키트의 쪽이 아닙니다');
    return { changed: pages.length };
  });
}

export function deleteKit(db, id) {
  return db.prepare('DELETE FROM kit WHERE id = ?').run(id).changes > 0;
}

// ---- Document operations: split a kit, move a document, reorder ----
// Decal data hangs off pages, so it follows its document automatically.
// Parts data (runners, steps) is kit-wide; moving documents out from under it is refused
// until there is a defined rule for re-homing it.

const httpError = (status, message) => Object.assign(new Error(message), { status });

function assertNoPartsData(db, kitId) {
  const n = db.prepare('SELECT (SELECT COUNT(*) FROM runner WHERE kit_id = ?) + (SELECT COUNT(*) FROM assembly_step WHERE kit_id = ?) AS n').get(kitId, kitId).n;
  if (n) throw httpError(409, '부품 데이터가 있는 키트는 문서를 옮길 수 없습니다');
}

function resequence(db, kitId) {
  const ids = db.prepare('SELECT id FROM document WHERE kit_id = ? ORDER BY seq, id').all(kitId).map((r) => r.id);
  const upd = db.prepare('UPDATE document SET seq = ? WHERE id = ?');
  ids.forEach((id, i) => upd.run(i + 1, id));
}

function docsOfKit(db, kitId, documentIds) {
  const owned = new Set(db.prepare('SELECT id FROM document WHERE kit_id = ?').all(kitId).map((r) => r.id));
  if (!documentIds.length || !documentIds.every((id) => owned.has(id))) throw httpError(400, '이 키트의 문서가 아닙니다');
  return documentIds;
}

// New kit gets the chosen documents and inherits the source kit's descriptive fields.
export function splitKit(db, kitId, { documentIds, name }) {
  return tx(db, () => {
    const src = db.prepare('SELECT * FROM kit WHERE id = ?').get(kitId);
    if (!src) throw httpError(404, 'not found');
    assertNoPartsData(db, kitId);
    docsOfKit(db, kitId, documentIds);
    const total = db.prepare('SELECT COUNT(*) AS n FROM document WHERE kit_id = ?').get(kitId).n;
    if (documentIds.length >= total) throw httpError(400, '원래 키트에 문서가 하나는 남아야 합니다');
    const now = nowIso();
    const newId = Number(
      db
        .prepare(
          `INSERT INTO kit (name, manufacturer_id, series_id, grade, build_status, scan_status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(name?.trim() || src.name, src.manufacturer_id, src.series_id, src.grade, src.build_status, src.scan_status, now, now).lastInsertRowid,
    );
    db.prepare('INSERT INTO kit_tag (kit_id, tag_id) SELECT ?, tag_id FROM kit_tag WHERE kit_id = ?').run(newId, kitId);
    const move = db.prepare('UPDATE document SET kit_id = ?, seq = ? WHERE id = ?');
    documentIds.forEach((id, i) => move.run(newId, i + 1, id));
    resequence(db, kitId);
    db.prepare('UPDATE kit SET updated_at = ? WHERE id = ?').run(now, kitId);
    return newId;
  });
}

// Move one document to another existing kit (appended last). Also serves as "merge".
export function moveDocument(db, documentId, targetKitId) {
  return tx(db, () => {
    const doc = db.prepare('SELECT * FROM document WHERE id = ?').get(documentId);
    if (!doc) throw httpError(404, 'not found');
    if (doc.kit_id === targetKitId) return doc.kit_id;
    if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(targetKitId)) throw httpError(404, '대상 키트가 없습니다');
    assertNoPartsData(db, doc.kit_id);
    assertNoPartsData(db, targetKitId);
    const last = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM document WHERE kit_id = ?').get(targetKitId).m;
    db.prepare('UPDATE document SET kit_id = ?, seq = ? WHERE id = ?').run(targetKitId, last + 1, documentId);
    resequence(db, doc.kit_id);
    const now = nowIso();
    db.prepare('UPDATE kit SET updated_at = ? WHERE id IN (?, ?)').run(now, doc.kit_id, targetKitId);
    return doc.kit_id;
  });
}

export function reorderDocuments(db, kitId, documentIds) {
  return tx(db, () => {
    const total = db.prepare('SELECT COUNT(*) AS n FROM document WHERE kit_id = ?').get(kitId).n;
    docsOfKit(db, kitId, documentIds);
    if (new Set(documentIds).size !== total) throw httpError(400, '모든 문서를 한 번씩 지정해야 합니다');
    const upd = db.prepare('UPDATE document SET seq = ? WHERE id = ?');
    documentIds.forEach((id, i) => upd.run(i + 1, id));
  });
}

export function renameDocument(db, documentId, title) {
  if (typeof title !== 'string' || !title.trim()) throw httpError(400, 'title required');
  if (!db.prepare('UPDATE document SET title = ? WHERE id = ?').run(title.trim(), documentId).changes) throw httpError(404, 'not found');
}

// Merge: move every document of `kitId` into `targetKitId` (appended in order), union the tags,
// then delete the now-empty source kit. Returns the target id.
export function mergeKit(db, kitId, targetKitId) {
  return tx(db, () => {
    if (kitId === targetKitId) throw httpError(400, '같은 키트입니다');
    for (const id of [kitId, targetKitId]) {
      if (!db.prepare('SELECT 1 FROM kit WHERE id = ?').get(id)) throw httpError(404, '키트가 없습니다');
      assertNoPartsData(db, id);
    }
    let seq = db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM document WHERE kit_id = ?').get(targetKitId).m;
    const move = db.prepare('UPDATE document SET kit_id = ?, seq = ? WHERE id = ?');
    for (const d of db.prepare('SELECT id FROM document WHERE kit_id = ? ORDER BY seq').all(kitId)) move.run(targetKitId, ++seq, d.id);
    db.prepare('INSERT OR IGNORE INTO kit_tag (kit_id, tag_id) SELECT ?, tag_id FROM kit_tag WHERE kit_id = ?').run(targetKitId, kitId);
    db.prepare('DELETE FROM kit WHERE id = ?').run(kitId);
    db.prepare('UPDATE kit SET updated_at = ? WHERE id = ?').run(nowIso(), targetKitId);
    return targetKitId;
  });
}
