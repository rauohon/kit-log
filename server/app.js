// HTTP API + built web app. Listens on localhost only.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import express from 'express';
import { PROJECT_ROOT, HOME, saveConfig } from './config.js';
import { copyForTrial } from './trial.js';
import { exportShare, previewShare, importShare } from './share.js';
import { shareZipInfo, openShareZip, importShareZip, safeFileName, MAX_BYTES } from './sharezip.js';
import { scanRoot } from './scan.js';
import { ROLES } from './roles.js';
import { startPlaces, listFolder } from './folders.js';
import { defaultRoot, cleanPath, ownKitCount, bringReceived } from './root.js';
import {
  importKit, registeredPaths, listKits, getKit, updateKit, deleteKit, setPageRoles,
  splitKit, moveDocument, reorderDocuments, renameDocument, mergeKit,
} from './kits.js';
import { listTaxonomy, renameEntity, deleteEntity, bulkUpdate } from './taxonomy.js';
import { validateResult, summaryToJson } from './parsejson.js';
import { relocateMissing, resolveInRoot, exists } from './files.js';
import {
  importDecals, listDecals, addDecal, updateDecal, deleteDecal, setDecalProgress, reviewDecals, addMark, deleteMark,
} from './decals.js';
import {
  importParts, getParts, reviewParts, setStepDone, updateStep, deleteStep, setPartNote, confirmRunner,
  addPartSpot, movePartSpot, deletePartSpot,
} from './parts.js';
import { markAllDone, undoMarkDone } from './markdone.js';

export function createApp(ctx) {
  // ctx: { db, config } — config is replaced when settings change
  const app = express();
  app.use(express.json({ limit: '20mb' }));
  if (process.env.KITLOG_LOG_REQUESTS) {
    app.use((req, res, next) => {
      const t = Date.now();
      res.on('finish', () => console.log(req.method, req.url, req.headers.range ?? '', res.statusCode, `${Date.now() - t}ms`));
      res.on('close', () => !res.writableFinished && console.log(req.method, req.url, req.headers.range ?? '', 'CLOSED', `${Date.now() - t}ms`));
      next();
    });
  }

  const root = () => ctx.config.manualRoot;
  const requireRoot = () => {
    if (!root() || !fs.existsSync(root())) throw Object.assign(new Error('매뉴얼 루트 폴더가 설정되지 않았거나 없습니다'), { status: 409 });
    return root();
  };
  const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

  app.get('/api/config', (req, res) => {
    const kitCount = ctx.db.prepare('SELECT COUNT(*) AS n FROM kit').get().n;
    const hasResults = !!ctx.db.prepare('SELECT 1 FROM assembly_step UNION ALL SELECT 1 FROM decal_location LIMIT 1').get();
    res.json({
      manualRoot: root(), rootExists: !!root() && fs.existsSync(root()), kitCount, hasResults,
      ownKitCount: ownKitCount(ctx.db), nativePicker: !!ctx.pickFolder, defaultRoot: defaultRoot(),
    });
  });

  app.put('/api/config', wrap(async (req, res) => {
    const { manualRoot, force } = req.body ?? {};
    if (typeof manualRoot !== 'string' || !cleanPath(manualRoot)) throw Object.assign(new Error('manualRoot required'), { status: 400 });
    const next = path.resolve(cleanPath(manualRoot));
    if (!fs.existsSync(next) || !fs.statSync(next).isDirectory()) throw Object.assign(new Error('폴더가 없습니다'), { status: 400 });
    if (next !== path.resolve(root() || '')) {
      if (path.dirname(next) === next) throw Object.assign(new Error('드라이브 전체는 정할 수 없습니다. 매뉴얼을 모아 둔 폴더를 고르세요.'), { status: 400 });
      // Registered files are stored relative to the root; changing it re-bases every kit.
      const kits = ownKitCount(ctx.db);
      if (kits && !force) {
        throw Object.assign(new Error(`내 매뉴얼로 등록한 키트가 ${kits}개 있습니다. 폴더를 바꾸면 원본을 새 폴더에서 다시 찾아야 합니다.`), { status: 409, needsForce: true });
      }
      if (root() && fs.existsSync(root())) await bringReceived(ctx.db, root(), next);
    }
    ctx.config = saveConfig({ manualRoot: next });
    res.json({ manualRoot: root(), rootExists: true });
  }));

  // Folder names of this PC, for "폴더 고르기". The Host check keeps out a web site whose own name was
  // pointed at 127.0.0.1 (DNS rebinding); a page on this PC always has a localhost address.
  const localOnly = (req) => {
    if (!/^((.+\.)?localhost|127\.0\.0\.1|\[::1\])$/i.test((req.headers.host ?? '').replace(/:\d+$/, ''))) throw Object.assign(new Error('이 PC에서 연 화면에서만 폴더를 고를 수 있습니다'), { status: 403 });
  };
  app.get('/api/folders', wrap(async (req, res) => {
    localOnly(req);
    res.json(req.query.path ? await listFolder(req.query.path) : { places: await startPlaces() });
  }));

  // The normal Windows folder window, shown by Kitlog.exe. JSON only: another web page cannot send that
  // here without a CORS check, so it cannot make windows pop up.
  app.post('/api/pick-folder', wrap(async (req, res) => {
    localOnly(req);
    if (!req.is('application/json')) throw Object.assign(new Error('application/json required'), { status: 415 });
    if (!ctx.pickFolder) throw Object.assign(new Error('Kitlog.exe로 켰을 때만 쓸 수 있습니다'), { status: 404 });
    res.json({ path: await ctx.pickFolder(cleanPath(String(req.body?.start ?? ''))) });
  }));

  // null = started without Kitlog.exe (start.bat), then there is nothing to offer.
  app.get('/api/update', (req, res) => res.json(ctx.updater?.state() ?? null));
  app.post('/api/update/:command', wrap(async (req, res) => {
    localOnly(req);
    if (!req.is('application/json')) throw Object.assign(new Error('application/json required'), { status: 415 });
    const { command } = req.params;
    if (!ctx.updater || !['check', 'install', 'cancel'].includes(command)) throw Object.assign(new Error('Kitlog.exe로 켰을 때만 쓸 수 있습니다'), { status: 404 });
    if (command === 'install' && ctx.updater.state().phase === 'available') {
      if (ctx.db.prepare("SELECT 1 FROM ai_job WHERE status IN ('queued', 'running') LIMIT 1").get()) throw Object.assign(new Error('AI 분석이 진행 중입니다. 끝난 뒤에 바꿔 주세요.'), { status: 409 });
      await copyForTrial(ctx.db, HOME);
    }
    res.json(ctx.updater.command(command));
  }));

  // Preview: re-point moved files first so renamed folders show as already registered.
  app.get(
    '/api/import/scan',
    wrap(async (req, res) => {
      const r = requireRoot();
      // optional ?dir= : a folder inside the root (absolute or root-relative)
      let start = r;
      if (req.query.dir) {
        const d = cleanPath(String(req.query.dir));
        try {
          start = resolveInRoot(r, path.isAbsolute(d) ? path.relative(r, d) : d);
        } catch {
          throw Object.assign(new Error('훑을 폴더는 매뉴얼 루트 안에 있어야 합니다'), { status: 400 });
        }
        if (!fs.existsSync(start) || !fs.statSync(start).isDirectory()) throw Object.assign(new Error('훑을 폴더가 없습니다'), { status: 400 });
      }
      const relocation = await relocateMissing(ctx.db, r);
      const { kits, warnings } = await scanRoot(r, start);
      const known = registeredPaths(ctx.db);
      for (const k of kits) {
        const files = k.documents.flatMap((d) => d.files);
        const n = files.filter((f) => known.has(f.rel)).length;
        k.registered = n === 0 ? 'none' : n === files.length ? 'all' : 'partial';
        for (const d of k.documents) d.registered = d.files.every((f) => known.has(f.rel));
      }
      res.json({ root: r, kits, warnings, relocation });
    }),
  );

  // One kit per request so the UI can show progress.
  app.post(
    '/api/import/kit',
    wrap(async (req, res) => {
      const r = requireRoot();
      const cand = req.body;
      if (!cand?.name || !Array.isArray(cand.documents) || !cand.documents.length) throw Object.assign(new Error('invalid kit'), { status: 400 });
      const known = registeredPaths(ctx.db);
      const docs = cand.documents.filter((d) => d.files?.length && !d.files.some((f) => known.has(f.rel)));
      if (!docs.length) throw Object.assign(new Error('이미 등록된 파일입니다'), { status: 409 });
      res.json(await importKit(ctx.db, r, { ...cand, documents: docs }));
    }),
  );

  app.post(
    '/api/maintenance/relocate',
    wrap(async (req, res) => res.json(await relocateMissing(ctx.db, requireRoot()))),
  );

  app.get('/api/kits', (req, res) => {
    const { q, manufacturer, series, tag, build } = req.query;
    res.json(listKits(ctx.db, { q, manufacturer, series, tag, build }));
  });

  app.post('/api/kits/bulk', (req, res) => {
    const { kitIds, set, addTags, removeTags } = req.body ?? {};
    res.json(bulkUpdate(ctx.db, (kitIds ?? []).map(Number), { set, addTags, removeTags }));
  });

  app.get('/api/taxonomy', (req, res) => res.json(listTaxonomy(ctx.db)));

  app.patch('/api/taxonomy/:kind/:id', (req, res) => {
    res.json(renameEntity(ctx.db, req.params.kind, Number(req.params.id), req.body?.name));
  });

  app.delete('/api/taxonomy/:kind/:id', (req, res) => {
    deleteEntity(ctx.db, req.params.kind, Number(req.params.id));
    res.status(204).end();
  });

  app.get('/api/kits/:id', (req, res) => {
    const kit = getKit(ctx.db, Number(req.params.id));
    if (!kit) return res.status(404).json({ error: 'not found' });
    res.json(kit);
  });

  app.patch('/api/kits/:id', (req, res) => {
    const kit = updateKit(ctx.db, Number(req.params.id), req.body ?? {});
    if (!kit) return res.status(404).json({ error: 'not found' });
    res.json(kit);
  });

  app.delete('/api/kits/:id', (req, res) => {
    // Removes Kitlog's records only; the original manual files are never touched.
    if (!deleteKit(ctx.db, Number(req.params.id))) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/kits/:id/split', (req, res) => {
    const { documentIds, name } = req.body ?? {};
    if (!Array.isArray(documentIds)) throw Object.assign(new Error('documentIds required'), { status: 400 });
    res.json({ kitId: splitKit(ctx.db, Number(req.params.id), { documentIds: documentIds.map(Number), name }) });
  });

  app.post('/api/kits/:id/merge-into', (req, res) => {
    const target = Number(req.body?.targetKitId);
    if (!target) throw Object.assign(new Error('targetKitId required'), { status: 400 });
    res.json({ kitId: mergeKit(ctx.db, Number(req.params.id), target) });
  });

  // Bulk delete from the kit list (Kitlog records only; original files untouched).
  app.post('/api/kits/bulk-delete', (req, res) => {
    const ids = (req.body?.kitIds ?? []).map(Number);
    let n = 0;
    for (const id of ids) if (deleteKit(ctx.db, id)) n++;
    res.json({ deleted: n });
  });

  app.put('/api/kits/:id/document-order', (req, res) => {
    const ids = req.body?.documentIds;
    if (!Array.isArray(ids)) throw Object.assign(new Error('documentIds required'), { status: 400 });
    reorderDocuments(ctx.db, Number(req.params.id), ids.map(Number));
    res.json(getKit(ctx.db, Number(req.params.id)));
  });

  app.patch('/api/documents/:id', (req, res) => {
    const { title, kitId } = req.body ?? {};
    if (title !== undefined) renameDocument(ctx.db, Number(req.params.id), title);
    if (kitId !== undefined) moveDocument(ctx.db, Number(req.params.id), Number(kitId));
    res.status(204).end();
  });

  // Page role: which pages go to the AI (decal / assembly).
  app.patch('/api/pages/:id', (req, res) => {
    const { role } = req.body ?? {};
    if (!ROLES.includes(role)) throw Object.assign(new Error(`role must be ${ROLES.join(' | ')}`), { status: 400 });
    if (!ctx.db.prepare('UPDATE page SET role = ? WHERE id = ?').run(role, Number(req.params.id)).changes) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.put('/api/kits/:id/page-roles', (req, res) => res.json(setPageRoles(ctx.db, Number(req.params.id), req.body?.pages)));

  // Validate an AI result (decal | parts) against this kit's documents/pages. Nothing is stored yet.
  app.post('/api/kits/:id/validate/:kind', (req, res) => {
    const kind = req.params.kind;
    if (!['decal', 'parts'].includes(kind)) throw Object.assign(new Error('kind must be decal | parts'), { status: 400 });
    const kit = getKit(ctx.db, Number(req.params.id));
    if (!kit) return res.status(404).json({ error: 'not found' });
    const r = validateResult(kit, kind, req.body?.json ?? '');
    res.json({ ...r, data: undefined, summary: summaryToJson(r.summary) });
  });

  // ---- decals ----
  const num = (v) => Number(v);
  app.post('/api/kits/:id/decals/import', (req, res) => res.json(importDecals(ctx.db, num(req.params.id), req.body?.json ?? '')));
  app.get('/api/kits/:id/decals', (req, res) => {
    const r = listDecals(ctx.db, num(req.params.id));
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  });
  app.post('/api/kits/:id/decals/review', (req, res) => res.json(reviewDecals(ctx.db, num(req.params.id))));
  app.post('/api/pages/:id/decals', (req, res) => res.json(addDecal(ctx.db, num(req.params.id), req.body ?? {})));
  app.patch('/api/decals/:id', (req, res) => res.json(updateDecal(ctx.db, num(req.params.id), req.body ?? {})));
  app.delete('/api/decals/:id', (req, res) => {
    if (!deleteDecal(ctx.db, num(req.params.id))) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });
  app.put('/api/decals/:id/progress', (req, res) => res.json(setDecalProgress(ctx.db, num(req.params.id), req.body?.done)));
  app.post('/api/pages/:id/marks', (req, res) => res.json(addMark(ctx.db, num(req.params.id), req.body)));
  // ---- parts (assembly steps, runners) ----
  app.post('/api/kits/:id/parts/import', (req, res) => res.json(importParts(ctx.db, num(req.params.id), req.body?.json ?? '')));
  app.get('/api/kits/:id/parts', (req, res) => {
    const r = getParts(ctx.db, num(req.params.id));
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  });
  app.post('/api/kits/:id/parts/review', (req, res) => res.json(reviewParts(ctx.db, num(req.params.id))));
  app.put('/api/steps/:id/progress', (req, res) => res.json(setStepDone(ctx.db, num(req.params.id), !!req.body?.completed)));
  app.patch('/api/steps/:id', (req, res) => res.json(updateStep(ctx.db, num(req.params.id), req.body ?? {})));
  app.delete('/api/steps/:id', (req, res) => res.json(deleteStep(ctx.db, num(req.params.id))));
  app.put('/api/runners/:id/parts/:no', (req, res) => res.json(setPartNote(ctx.db, num(req.params.id), num(req.params.no), req.body?.status ?? null)));
  app.post('/api/pages/:id/part-spots', (req, res) => res.json(addPartSpot(ctx.db, num(req.params.id), req.body ?? {})));
  app.patch('/api/part-spots/:id', (req, res) => res.json(movePartSpot(ctx.db, num(req.params.id), req.body ?? {})));
  app.delete('/api/part-spots/:id', (req, res) => res.json(deletePartSpot(ctx.db, num(req.params.id))));
  app.put('/api/runners/:id/confirm', (req, res) => res.json(confirmRunner(ctx.db, num(req.params.id), req.body?.max ?? null)));

  // ---- a whole kit at once ----
  app.post('/api/kits/:id/mark-done', (req, res) => res.json(markAllDone(ctx.db, num(req.params.id), req.body ?? {})));
  app.post('/api/kits/:id/mark-done/undo', (req, res) => res.json(undoMarkDone(ctx.db, num(req.params.id), req.body?.undo)));

  // ---- share file: checked data (share.js), with the manual if wanted (sharezip.js) ----
  app.get('/api/kits/:id/share', (req, res) => res.json(exportShare(ctx.db, num(req.params.id))));
  app.post('/api/kits/:id/share/preview', (req, res) => res.json(previewShare(ctx.db, num(req.params.id), req.body?.share)));
  app.post('/api/kits/:id/share/import', (req, res) =>
    res.json(importShare(ctx.db, num(req.params.id), req.body?.share, { backupDir: path.join(ctx.config.dataDirAbs, 'backup') })));

  app.get('/api/kits/:id/share-zip/info', wrap(async (req, res) => res.json(await shareZipInfo(ctx.db, requireRoot(), num(req.params.id)))));
  app.get('/api/kits/:id/share-zip', wrap(async (req, res) => {
    const z = await openShareZip(ctx.db, requireRoot(), num(req.params.id));
    res.attachment(`${safeFileName(z.name, 'kit')}.kitlog.zip`);
    res.set({ 'Content-Length': String(z.bytes), 'Cache-Control': 'no-store' });
    // a failure half way cuts the download: the browser reports it, the length does not match
    await pipeline(z.stream, res).catch((e) => console.error('share-zip:', e.message));
  }));
  // The zip as the raw body. octet-stream only: another web page cannot send that here without a CORS check.
  app.post('/api/share/new-kit', wrap(async (req, res) => {
    if (!req.is('application/octet-stream')) throw Object.assign(new Error('application/octet-stream required'), { status: 415 });
    // no manual folder yet: a received kit does not need one, so use the default place
    const r = root() ? requireRoot() : defaultRoot();
    const tmpDir = path.join(ctx.config.dataDirAbs, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmp = path.join(tmpDir, `share-${randomUUID()}.zip`);
    let n = 0;
    const cap = new Transform({ transform(c, _, cb) { n += c.length; cb(n > MAX_BYTES ? Object.assign(new Error('파일이 너무 큽니다'), { status: 413 }) : null, c); } });
    try {
      await pipeline(req, cap, fs.createWriteStream(tmp, { flags: 'wx' }));
      const made = await importShareZip(ctx.db, r, tmp);
      if (!root()) ctx.config = saveConfig({ manualRoot: r });
      res.json(made);
    } finally {
      // not fs.rmSync: Node 24 on Windows crashes the whole process on a path with Korean letters
      await fs.promises.rm(tmp, { force: true });
    }
  }));

  // ---- local AI analysis (background queue, server/ai/) ----
  const jobs = () => ctx.jobs ?? (() => { throw Object.assign(new Error('AI 작업 대기열이 꺼져 있습니다'), { status: 503 }); })();
  app.get('/api/ai/status', wrap(async (req, res) => res.json(await jobs().status())));
  app.get('/api/ai/jobs', (req, res) => res.json(jobs().list({ kitId: req.query.kitId ? num(req.query.kitId) : undefined })));
  app.post('/api/ai/jobs', (req, res) => {
    const { kitIds, options } = req.body ?? {};
    if (!Array.isArray(kitIds) || !kitIds.length) throw Object.assign(new Error('kitIds required'), { status: 400 });
    res.json(kitIds.map((id) => ({ kitId: num(id), ...jobs().enqueue(num(id), options ?? {}) })));
  });
  app.post('/api/ai/jobs/:id/cancel', (req, res) => res.json(jobs().cancel(num(req.params.id))));

  app.delete('/api/marks/:id', (req, res) => {
    if (!deleteMark(ctx.db, num(req.params.id))) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  });

  app.post('/api/kits/:id/opened', (req, res) => {
    ctx.db.prepare('UPDATE kit SET last_opened_at = ? WHERE id = ?').run(new Date().toISOString(), Number(req.params.id));
    res.status(204).end();
  });

  // Original file bytes (read-only). sendFile handles Range requests for PDF.js.
  app.get(
    '/api/files/:id',
    wrap(async (req, res) => {
      const r = requireRoot();
      const getRow = () => ctx.db.prepare('SELECT rel_path FROM source_file WHERE id = ?').get(Number(req.params.id));
      let row = getRow();
      if (!row) return res.status(404).json({ error: 'not found' });
      let abs = resolveInRoot(r, row.rel_path);
      if (!(await exists(abs))) {
        await relocateMissing(ctx.db, r);
        row = getRow();
        abs = resolveInRoot(r, row.rel_path);
        if (!(await exists(abs))) return res.status(410).json({ error: '원본 파일을 찾을 수 없습니다', rel_path: row.rel_path });
      }
      // no-store: local files, so caching gains little, and an edited/replaced manual is never shown stale.
      res.sendFile(abs, { dotfiles: 'allow', headers: { 'Cache-Control': 'no-store' } });
    }),
  );

  // Built web app (npm run build → web/dist), SPA fallback.
  const dist = path.join(PROJECT_ROOT, 'web', 'dist');
  app.use(express.static(dist));
  app.get(/^\/(?!api\/).*/, (req, res) => {
    const index = path.join(dist, 'index.html');
    if (fs.existsSync(index)) res.sendFile(index);
    else res.status(503).send('web/dist 가 없습니다. npm run build 를 실행하세요.');
  });

  app.use((err, req, res, next) => {
    const status = err.status ?? 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message, needsForce: err.needsForce || undefined, errors: err.errors });
  });

  return app;
}
