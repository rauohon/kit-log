// SQLite via Node's built-in node:sqlite (no native build step).
// Schema follows docs/kitlog_mvp_plan.html §05. Migrations are append-only:
// add a new entry to MIGRATIONS, never edit an applied one.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const PARSE_STATUS = "('none','requested','imported','reviewed','failed')";

export const MIGRATIONS = [
  // 1: initial schema
  `
  CREATE TABLE kit (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    series TEXT,
    manufacturer TEXT,
    grade TEXT,
    build_status TEXT NOT NULL DEFAULT 'incomplete' CHECK (build_status IN ('incomplete','complete')),
    scan_status TEXT NOT NULL DEFAULT 'pending' CHECK (scan_status IN ('pending','done')),
    decal_parse_status TEXT NOT NULL DEFAULT 'none' CHECK (decal_parse_status IN ${PARSE_STATUS}),
    parts_parse_status TEXT NOT NULL DEFAULT 'none' CHECK (parts_parse_status IN ${PARSE_STATUS}),
    note TEXT,
    import_key TEXT UNIQUE,            -- folder (or loose file) path relative to manual root at import time
    last_opened_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE document (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('pdf','images')),
    title TEXT NOT NULL,
    seq INTEGER NOT NULL
  );

  CREATE TABLE source_file (
    id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES document(id) ON DELETE CASCADE,
    rel_path TEXT NOT NULL UNIQUE,     -- relative to manual root, forward slashes
    size INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,         -- sha256(size + first 1MiB + last 1MiB), see files.js
    seq INTEGER NOT NULL,
    missing INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX source_file_size ON source_file(size);

  CREATE TABLE page (
    id INTEGER PRIMARY KEY,
    document_id INTEGER NOT NULL REFERENCES document(id) ON DELETE CASCADE,
    page_no INTEGER NOT NULL,          -- order inside the document, 1-based (not the printed number)
    printed_no TEXT,
    role TEXT NOT NULL DEFAULT 'other' CHECK (role IN ('decal','assembly','other')),
    source_file_id INTEGER NOT NULL REFERENCES source_file(id) ON DELETE CASCADE,
    file_page INTEGER NOT NULL DEFAULT 1, -- page index inside source_file (PDF), 1 for images
    width REAL NOT NULL,
    height REAL NOT NULL,
    UNIQUE (document_id, page_no)
  );

  CREATE TABLE parse_job (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('decal','parts')),
    status TEXT NOT NULL CHECK (status IN ${PARSE_STATUS}),
    raw_json TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    imported_at TEXT,
    reviewed_at TEXT
  );

  CREATE TABLE decal_location (
    id INTEGER PRIMARY KEY,
    page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
    ext_id TEXT,                       -- id from the AI JSON
    section TEXT,
    number TEXT NOT NULL,
    x REAL NOT NULL CHECK (x BETWEEN 0 AND 1),
    y REAL NOT NULL CHECK (y BETWEEN 0 AND 1),
    count INTEGER NOT NULL DEFAULT 1 CHECK (count >= 1),
    opposite_of_id INTEGER REFERENCES decal_location(id) ON DELETE SET NULL,
    confidence REAL,
    reviewed INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE decal_progress (
    decal_location_id INTEGER PRIMARY KEY REFERENCES decal_location(id) ON DELETE CASCADE,
    done_count INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE decal_mark (
    id INTEGER PRIMARY KEY,
    page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
    decal_location_id INTEGER REFERENCES decal_location(id) ON DELETE CASCADE,
    x1 REAL NOT NULL, y1 REAL NOT NULL, x2 REAL NOT NULL, y2 REAL NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE runner (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    copies INTEGER NOT NULL DEFAULT 1,
    confirmed_max INTEGER,
    confirmed_at TEXT,
    UNIQUE (kit_id, name)
  );

  CREATE TABLE assembly_step (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    page_id INTEGER REFERENCES page(id) ON DELETE SET NULL,
    section TEXT,
    step_no TEXT NOT NULL,
    repeat INTEGER NOT NULL DEFAULT 1,
    seq INTEGER NOT NULL
  );

  CREATE TABLE step_part (
    id INTEGER PRIMARY KEY,
    step_id INTEGER NOT NULL REFERENCES assembly_step(id) ON DELETE CASCADE,
    runner_id INTEGER NOT NULL REFERENCES runner(id) ON DELETE CASCADE,
    part_no INTEGER NOT NULL,
    qty INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE part_note (
    runner_id INTEGER NOT NULL REFERENCES runner(id) ON DELETE CASCADE,
    part_no INTEGER NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('spare','used_manual','missing_fixed')),
    PRIMARY KEY (runner_id, part_no)
  );

  CREATE TABLE step_progress (
    step_id INTEGER PRIMARY KEY REFERENCES assembly_step(id) ON DELETE CASCADE,
    completed INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT
  );
  `,

  // 2: classification as relations instead of folder-derived text.
  //    manufacturer / series: one per kit. tag: many per kit.
  `
  CREATE TABLE manufacturer (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
  CREATE TABLE series (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
  CREATE TABLE tag (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE);
  CREATE TABLE kit_tag (
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    tag_id INTEGER NOT NULL REFERENCES tag(id) ON DELETE CASCADE,
    PRIMARY KEY (kit_id, tag_id)
  );
  CREATE INDEX kit_tag_tag ON kit_tag(tag_id);

  ALTER TABLE kit ADD COLUMN manufacturer_id INTEGER REFERENCES manufacturer(id) ON DELETE SET NULL;
  ALTER TABLE kit ADD COLUMN series_id INTEGER REFERENCES series(id) ON DELETE SET NULL;

  INSERT OR IGNORE INTO manufacturer (name)
    SELECT DISTINCT trim(manufacturer) FROM kit WHERE trim(COALESCE(manufacturer, '')) <> '';
  UPDATE kit SET manufacturer_id = (SELECT id FROM manufacturer m WHERE m.name = trim(kit.manufacturer))
    WHERE trim(COALESCE(manufacturer, '')) <> '';
  INSERT OR IGNORE INTO series (name)
    SELECT DISTINCT trim(series) FROM kit WHERE trim(COALESCE(series, '')) <> '';
  UPDATE kit SET series_id = (SELECT id FROM series s WHERE s.name = trim(kit.series))
    WHERE trim(COALESCE(series, '')) <> '';

  ALTER TABLE kit DROP COLUMN manufacturer;
  ALTER TABLE kit DROP COLUMN series;
  `,

  // 3: parts stage — step label position (jump to "06-4" in the viewer), section titles and
  //    "parts to be used" runner lists from the manual, lookup indexes.
  `
  ALTER TABLE assembly_step ADD COLUMN x REAL;
  ALTER TABLE assembly_step ADD COLUMN y REAL;
  CREATE TABLE assembly_section (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    section TEXT NOT NULL,
    title TEXT,
    runners TEXT,                      -- JSON array as printed, duplicates = several copies (F, F)
    page_id INTEGER REFERENCES page(id) ON DELETE SET NULL,
    UNIQUE (kit_id, section)
  );
  CREATE INDEX assembly_step_kit ON assembly_step(kit_id);
  CREATE INDEX step_part_step ON step_part(step_id);
  CREATE INDEX step_part_runner ON step_part(runner_id);
  `,

  // 4: local AI analysis queue — survives restarts (a running job is re-queued on start).
  `
  CREATE TABLE ai_job (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('queued','running','done','failed','cancelled')),
    options TEXT NOT NULL DEFAULT '{}',
    stage TEXT,                        -- classify | parts | decals
    done INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0,
    message TEXT,
    log TEXT NOT NULL DEFAULT '',
    result TEXT,
    created_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );
  CREATE INDEX ai_job_status ON ai_job(status);
  `,

  // 5: a kit can bundle several products (main kit + aftermarket parts + etching), each with its own
  //    step numbers and its own runners "A", "B"… → sections per document, runners per "parts scope"
  //    (document_id NULL = shared by the kit; set for a document that restarts step numbering).
  //    Table rebuilds → run with foreign keys off (SQLite's documented procedure).
  {
    fkOff: true,
    sql: `
  CREATE TABLE runner_new (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    document_id INTEGER REFERENCES document(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    copies INTEGER NOT NULL DEFAULT 1,
    confirmed_max INTEGER,
    confirmed_at TEXT
  );
  INSERT INTO runner_new (id, kit_id, document_id, name, copies, confirmed_max, confirmed_at)
    SELECT id, kit_id, NULL, name, copies, confirmed_max, confirmed_at FROM runner;
  DROP TABLE runner;
  ALTER TABLE runner_new RENAME TO runner;
  CREATE UNIQUE INDEX runner_shared ON runner(kit_id, name) WHERE document_id IS NULL;
  CREATE UNIQUE INDEX runner_doc ON runner(kit_id, document_id, name) WHERE document_id IS NOT NULL;

  CREATE TABLE assembly_section_new (
    id INTEGER PRIMARY KEY,
    kit_id INTEGER NOT NULL REFERENCES kit(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL REFERENCES document(id) ON DELETE CASCADE,
    section TEXT NOT NULL,
    title TEXT,
    runners TEXT,
    page_id INTEGER REFERENCES page(id) ON DELETE SET NULL,
    UNIQUE (document_id, section)
  );
  INSERT INTO assembly_section_new (id, kit_id, document_id, section, title, runners, page_id)
    SELECT s.id, s.kit_id, p.document_id, s.section, s.title, s.runners, s.page_id
    FROM assembly_section s JOIN page p ON p.id = s.page_id;
  DROP TABLE assembly_section;
  ALTER TABLE assembly_section_new RENAME TO assembly_section;
  `,
  },

  // 6: where each step part is printed on its assembly page (local AI "부품 위치"), for a quick
  //    "where is A13?" pointer. Keyed by page + label, not by step_part row: step edits rebuild
  //    step_part, the printed positions stay. page.spots_at = the page was searched (a part without a
  //    spot on such a page was not found — maybe misread).
  `
  CREATE TABLE part_spot (
    id INTEGER PRIMARY KEY,
    page_id INTEGER NOT NULL REFERENCES page(id) ON DELETE CASCADE,
    label TEXT NOT NULL,               -- canonical part label: A13, D1-1
    x REAL NOT NULL,
    y REAL NOT NULL
  );
  CREATE INDEX part_spot_page ON part_spot(page_id);
  ALTER TABLE page ADD COLUMN spots_at TEXT;
  `,

  // 7: part positions a person fixed (dragged, added, or deleted another print of the same label).
  //    A re-run of "부품 위치" replaces only the AI ones and leaves labels a person has touched alone.
  `
  ALTER TABLE part_spot ADD COLUMN manual INTEGER NOT NULL DEFAULT 0;
  `,

  // 8: part_spot labels of digit-bearing runners were saved without the hyphen ("D11" for D1-1) by a
  //    partLabel typo. Re-key them from the step parts on the same page so lookups match again.
  `
  UPDATE part_spot SET label = (
    SELECT r.name || '-' || sp.part_no FROM step_part sp
    JOIN assembly_step s ON s.id = sp.step_id JOIN runner r ON r.id = sp.runner_id
    WHERE s.page_id = part_spot.page_id AND r.name GLOB '*[0-9]*' AND r.name || sp.part_no = part_spot.label
    LIMIT 1)
  WHERE label NOT LIKE '%-%' AND EXISTS (
    SELECT 1 FROM step_part sp
    JOIN assembly_step s ON s.id = sp.step_id JOIN runner r ON r.id = sp.runner_id
    WHERE s.page_id = part_spot.page_id AND r.name GLOB '*[0-9]*' AND r.name || sp.part_no = part_spot.label);
  `,

  // 9: a page can be both an assembly and a decal page. A CHECK cannot be changed in place, so the
  //    column is replaced (no table rebuild: many tables point at page).
  `
  ALTER TABLE page ADD COLUMN role_new TEXT NOT NULL DEFAULT 'other' CHECK (role_new IN ('decal','assembly','both','other'));
  UPDATE page SET role_new = role;
  ALTER TABLE page DROP COLUMN role;
  ALTER TABLE page RENAME COLUMN role_new TO role;
  `,
];

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL;');
  // an older database is about to change shape: keep a copy as it was
  const { user_version: v } = db.prepare('PRAGMA user_version').get();
  if (file !== ':memory:' && v > 0 && v < MIGRATIONS.length) {
    const copy = path.join(path.dirname(file), 'backup', `kitlog-v${v}-${nowIso().replace(/[:.]/g, '-')}.db`);
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    db.prepare('VACUUM INTO ?').run(copy);
  }
  migrate(db);
  return db;
}

export function migrate(db) {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let v = current; v < MIGRATIONS.length; v++) {
    const m = typeof MIGRATIONS[v] === 'string' ? { sql: MIGRATIONS[v] } : MIGRATIONS[v];
    // Rebuilding a table that others reference: foreign keys must be off (the pragma is a no-op
    // inside a transaction), then checked before commit. https://sqlite.org/lang_altertable.html
    if (m.fkOff) db.exec('PRAGMA foreign_keys = OFF');
    try {
      tx(db, () => {
        db.exec(m.sql);
        if (m.fkOff) {
          const bad = db.prepare('PRAGMA foreign_key_check').all();
          if (bad.length) throw new Error(`migration ${v + 1}: foreign key check failed: ${JSON.stringify(bad.slice(0, 3))}`);
        }
        db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    } finally {
      if (m.fkOff) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

// All or nothing. A tx inside a tx is part of the outer one.
const inTx = new WeakSet();
export function tx(db, fn) {
  if (inTx.has(db)) return fn();
  db.exec('BEGIN');
  inTx.add(db);
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  } finally {
    inTx.delete(db);
  }
}

export const nowIso = () => new Date().toISOString(); // stored as UTC; UI shows KST
