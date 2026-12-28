import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { pipeline } from 'node:stream/promises';

// before config.js loads: settings changes in here must not touch the real config.json
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-root-'));
process.env.KITLOG_HOME = HOME;
process.env.KITLOG_DOCUMENTS = path.join(HOME, '문서');
delete process.env.KITLOG_DATA_DIR;
const { loadConfig } = await import('./config.js');
const { createApp } = await import('./app.js');
const { openDb } = await import('./db.js');
const { importKit, getKit } = await import('./kits.js');
const { importParts } = await import('./parts.js');
const { openShareZip, RECEIVED_DIR } = await import('./sharezip.js');
const { connectLauncher } = await import('./launcher.js');
const { createUpdater, unpack, isNewer } = await import('./update.js');
const { copyForTrial } = await import('./trial.js');
const { zipFolder } = await import('../tools/release/pack.mjs');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const dir = (n) => { const d = path.join(HOME, n); fs.mkdirSync(d, { recursive: true }); return d; };

async function serve(t, extra = {}) {
  const ctx = { db: openDb(':memory:'), config: loadConfig(), ...extra };
  const srv = createApp(ctx).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}`;
  const call = async (method, p, body, type = 'application/json') => {
    const r = await fetch(url + p, { method, headers: body === undefined ? {} : { 'Content-Type': type }, body: type === 'application/json' && body !== undefined ? JSON.stringify(body) : body });
    return { status: r.status, body: await r.json().catch(() => null) };
  };
  return { ctx, call };
}

test('a received kit needs no manual folder, and survives choosing one later', async (t) => {
  const src = dir('보낸 사람');
  fs.mkdirSync(path.join(src, 'k'));
  fs.writeFileSync(path.join(src, 'k', '1.png'), PNG);
  const from = openDb(':memory:');
  const { kitId } = await importKit(from, src, { key: 'k', name: '키트', documents: [{ kind: 'images', title: 'i', files: [{ rel: 'k/1.png' }] }] });
  importParts(from, kitId, { schemaVersion: '1.1', kind: 'parts', pages: [{ page: 1, steps: [{ step: '1', parts: ['A1'] }] }] });
  const zip = path.join(HOME, 's.zip');
  await pipeline((await openShareZip(from, src, kitId)).stream, fs.createWriteStream(zip));

  const { ctx, call } = await serve(t);
  const def = path.join(HOME, '문서', 'Kitlog');
  assert.deepEqual([(await call('GET', '/api/config')).body.manualRoot, (await call('GET', '/api/config')).body.defaultRoot], ['', def]);
  assert.equal((await call('POST', '/api/share/new-kit', Buffer.from('junk'), 'application/octet-stream')).status, 400);
  assert.equal(ctx.config.manualRoot, '', 'a broken file sets nothing');
  const made = await call('POST', '/api/share/new-kit', fs.readFileSync(zip), 'application/octet-stream');
  assert.equal(made.status, 200);
  assert.equal(loadConfig().manualRoot, def);
  const page = getKit(ctx.db, made.body.kitId).documents[0].pages[0];
  const rel = ctx.db.prepare('SELECT rel_path FROM source_file').get().rel_path;
  assert.ok(rel.startsWith(`${RECEIVED_DIR}/`));

  const mine = dir('내 매뉴얼');
  assert.equal((await call('PUT', '/api/config', { manualRoot: `"${mine}"` })).status, 200, 'quotes from Explorer, no confirmation for received kits');
  assert.equal(ctx.config.manualRoot, mine);
  assert.deepEqual(fs.readFileSync(path.join(mine, rel)), PNG);
  assert.ok(fs.existsSync(path.join(def, rel)), 'the old copy stays');
  assert.equal((await call('GET', `/api/files/${ctx.db.prepare('SELECT id FROM source_file').get().id}`)).status, 200);
  assert.ok(page);

  // a kit of the user's own does ask
  fs.writeFileSync(path.join(mine, 'b.png'), Buffer.concat([PNG, Buffer.from('x')]));
  await importKit(ctx.db, mine, { key: 'b', name: 'b', documents: [{ kind: 'images', title: 'b', files: [{ rel: 'b.png' }] }] });
  const r = await call('PUT', '/api/config', { manualRoot: dir('다른 곳') });
  assert.deepEqual([r.status, r.body.needsForce], [409, true]);
  assert.equal((await call('PUT', '/api/config', { manualRoot: path.parse(HOME).root, force: true })).status, 400, 'not a whole drive');
  assert.equal((await call('PUT', '/api/config', { manualRoot: path.join(mine, 'b.png'), force: true })).status, 400, 'not a file');
});

test('the Windows folder window: one at a time, Korean paths, cancel, only from our own page', async (t) => {
  const input = new PassThrough();
  const output = new PassThrough();
  let gone = 0;
  const l = connectLauncher({ input, output, onGone: () => gone++ });
  const { call } = await serve(t, { pickFolder: l.pickFolder });
  const b64 = (s) => Buffer.from(s).toString('base64');
  assert.equal((await call('GET', '/api/config')).body.nativePicker, true);
  const [a, b] = [call('POST', '/api/pick-folder', { start: 'C:\\시작' }), call('POST', '/api/pick-folder', {})];
  await new Promise((r) => setTimeout(r, 100));
  assert.match(output.read().toString(), /^KITLOG-PICK \S+\n$/, 'one window for two requests');
  input.write(`\ufeffPICKED ${b64('D:\\프라모델 설명서')}\r\n`);
  assert.deepEqual([(await a).body.path, (await b).body.path], ['D:\\프라모델 설명서', 'D:\\프라모델 설명서']);
  const c = call('POST', '/api/pick-folder', {});
  await new Promise((r) => setTimeout(r, 100));
  input.write('PICKED -\r\n');
  assert.equal((await c).body.path, null);
  assert.equal((await call('POST', '/api/pick-folder', '{}', 'text/plain')).status, 415);
  input.end();
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(gone, 1);
  const plain = await serve(t);
  assert.equal((await plain.call('POST', '/api/pick-folder', {})).status, 404);
});

// a stand-in for GitHub with a real zip, and a new server that cannot start
test('updates: check, records copied, download, unpack, and what goes wrong', { timeout: 30000 }, async (t) => {
  const src = dir('새 판/Kitlog');
  fs.mkdirSync(path.join(src, 'app'));
  fs.writeFileSync(path.join(src, 'Kitlog.exe'), 'not a program');
  fs.writeFileSync(path.join(src, '사용 안내.txt'), '안내 '.repeat(1000));
  fs.writeFileSync(path.join(src, 'app', 'empty'), '');
  fs.writeFileSync(path.join(src, 'app', 'node.exe'), 'not a program');
  const zip = path.join(HOME, 'next.zip');
  await zipFolder(src, zip);
  const bytes = fs.readFileSync(zip);
  const out = path.join(HOME, 'unpacked');
  await unpack(bytes, out);
  assert.equal(fs.readFileSync(path.join(out, '사용 안내.txt'), 'utf8'), '안내 '.repeat(1000));
  assert.equal(fs.statSync(path.join(out, 'app', 'empty')).size, 0);
  const evil = Buffer.from(bytes);
  for (const sep of ['/', '\\']) for (let i; (i = evil.indexOf(`Kitlog${sep}Kitlog.exe`)) >= 0;) evil.write('Kitlog/../../x.ex', i);
  await assert.rejects(unpack(evil, path.join(HOME, 'evil')), /unexpected entry/);
  assert.ok(isNewer('0.1.10', '0.1.9') && isNewer('0.2.0', '0.1.9') && !isNewer('0.1.4', '0.1.4') && !isNewer('0.1.3', '0.1.4'));

  let digest = '0'.repeat(64);
  let cuts = 1;
  const web = http.createServer((req, res) => {
    if (req.url === '/zip') return cuts-- > 0 ? res.writeHead(200).write(bytes.subarray(0, 100), () => res.destroy()) : res.end(bytes);
    res.end(JSON.stringify({ tag_name: 'v0.2.0', assets: [{ name: 'Kitlog-0.2.0-win-x64.zip', size: bytes.length, digest: `sha256:${digest}`, browser_download_url: `http://127.0.0.1:${web.address().port}/zip` }] }));
  });
  await new Promise((r) => web.listen(0, '127.0.0.1', r));
  t.after(() => web.close());
  const program = dir('프로그램');
  const said = [];
  let swapped = 0;
  const updater = createUpdater({ current: '0.1.4', program, home: HOME, url: `http://127.0.0.1:${web.address().port}/latest`, swap: () => swapped++, log: (s) => said.push(s), waits: [0] });
  const { ctx, call } = await serve(t, { updater });
  const rest = async () => { let s; do { await new Promise((r) => setTimeout(r, 20)); s = (await call('GET', '/api/update')).body; } while (!['none', 'available'].includes(s.phase)); return s; };
  assert.equal((await call('POST', '/api/update/install', {})).body.phase, 'none', 'nothing found yet');
  assert.equal((await call('POST', '/api/update/check', {})).body.phase, 'checking');
  assert.deepEqual(await rest(), { current: '0.1.4', phase: 'available', version: '0.2.0', pct: 0, error: '' });

  ctx.db.prepare("INSERT INTO kit (id, name, created_at, updated_at) VALUES (1, '키트', '', '')").run();
  ctx.db.prepare("INSERT INTO ai_job (kit_id, status, created_at) VALUES (1, 'queued', '')").run();
  assert.equal((await call('POST', '/api/update/install', {})).status, 409, 'an analysis would be lost');
  ctx.db.prepare("UPDATE ai_job SET status = 'done'").run();
  await copyForTrial(ctx.db, HOME);
  const copy = openDb(path.join(HOME, 'update-test', 'data', 'kitlog.db'));
  assert.equal(copy.prepare('SELECT name FROM kit').get().name, '키트');
  copy.close();

  assert.equal((await call('POST', '/api/update/install', {})).body.phase, 'download');
  assert.match((await rest()).error, /온전하지 않아/);
  assert.ok(said.some((s) => s.includes('download cut (1)')), 'cut once, then complete');
  digest = createHash('sha256').update(bytes).digest('hex');
  await call('POST', '/api/update/check', {});
  await rest();
  await call('POST', '/api/update/install', {});
  assert.match((await rest()).error, /켜지지 않아/);
  assert.deepEqual([swapped, fs.readdirSync(program), fs.existsSync(path.join(HOME, 'update-test'))], [0, [], false]);

  assert.equal((await call('POST', '/api/update/check', '{}', 'text/plain')).status, 415);
  assert.equal((await call('POST', '/api/update/format', {})).status, 404);
  const plain = await serve(t);
  assert.equal((await plain.call('GET', '/api/update')).body, null, 'start.bat');
  assert.equal((await plain.call('POST', '/api/update/check', {})).status, 404);
});
