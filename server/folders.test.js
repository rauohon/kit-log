import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listFolder, startPlaces } from './folders.js';
import { createApp } from './app.js';
import { openDb } from './db.js';

test('listFolder shows sub-folders in natural order and counts manual files', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-폴더-'));
  for (const d of ['건담 10', '건담 2', '.git', '$RECYCLE.BIN']) fs.mkdirSync(path.join(root, d));
  for (const f of ['a.pdf', 'b.PNG', 'c.jpg', 'd.txt']) fs.writeFileSync(path.join(root, f), '');
  const r = await listFolder(root);
  assert.deepEqual(r.folders.map((f) => f.name), ['건담 2', '건담 10']);
  assert.deepEqual(r.manuals, { pdf: 1, images: 2 });
  assert.equal(r.parent, path.dirname(root));
  assert.equal((await listFolder(path.parse(root).root)).parent, null);
  for (const bad of [path.join(root, '없음'), path.join(root, 'a.pdf'), 'relative', '\\\\server\\share', '//server/share', undefined]) await assert.rejects(listFolder(bad), (e) => e.status === 400, String(bad));
});

test('startPlaces lists existing folders only', async () => {
  const p = await startPlaces();
  assert.ok(p.length && p.every((x) => x.label && fs.existsSync(x.path)));
});

test('the folder list answers only pages opened on this PC', async () => {
  const srv = createApp({ db: openDb(':memory:'), config: { manualRoot: '' } }).listen(0, '127.0.0.1');
  await new Promise((r) => srv.once('listening', r));
  const { port } = srv.address();
  const { request } = await import('node:http');
  const status = (host) => new Promise((res, rej) => request({ port, host: '127.0.0.1', path: '/api/folders', headers: { host } }, (r) => { r.resume(); res(r.statusCode); }).on('error', rej).end());
  for (const h of [`localhost:${port}`, '127.0.0.1:4610', 'kitlog.localhost:4610', '[::1]:4610']) assert.equal(await status(h), 200, h);
  for (const h of ['evil.example', 'localhost.evil.example:4610']) assert.equal(await status(h), 403, h);
  srv.close();
});
