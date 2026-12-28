// Updates the packaged app from a local stand-in for GitHub: node tools/release/update-test.mjs [case...]
// Needs release/Kitlog (npm run release). Works on copies in a temp folder (set KITLOG_TEST_DIR to choose
// it) with their own records and ports, next to a Kitlog in use. The cases run at the same time.
//   ok        becomes the new version; records, port and the user's own file in the folder stay
//   newexe    the same with a different Kitlog.exe, which takes over from the old one
//   badhash   download does not match the published hash      → old version keeps running
//   broken    new server does not start                       → "
//   cancel    stopped while downloading                       → "
//   locked    a file of the program is held during the swap   → swap undone, old version running again
//   recover   power loss in the middle of a swap              → the pieces are put back at the next start
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { compileLauncher, zipFolder } from './pack.mjs';
import { openDb } from '../../server/db.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STAGE = path.join(ROOT, 'release', 'Kitlog');
const { version } = JSON.parse(fs.readFileSync(path.join(STAGE, 'app', 'package.json'), 'utf8'));
const NEXT = version.replace(/\d+$/, (n) => Number(n) + 1);
const TMP = path.resolve(process.env.KITLOG_TEST_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'kitlog-update-'))); // backslashes: stopAll compares paths
const rm = (p) => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cases = process.argv.length > 2 ? process.argv.slice(2) : ['ok', 'newexe', 'badhash', 'broken', 'cancel', 'locked', 'recover'];

const stopAll = () => new Promise((r) => spawn('powershell.exe', ['-NoProfile', '-Command', 'Get-Process Kitlog,node -EA SilentlyContinue | ? { $_.Path -like "$env:D\\*" } | Stop-Process -Force'], { env: { ...process.env, D: TMP }, stdio: 'ignore' }).once('exit', r));
await stopAll(); // left over from a run that was cut short

// ---- the next version, good and broken ----
fs.mkdirSync(TMP, { recursive: true });
const next = path.join(TMP, 'next', 'Kitlog');
await rm(path.dirname(next));
fs.cpSync(STAGE, next, { recursive: true });
const pkg = path.join(next, 'app', 'package.json');
fs.writeFileSync(pkg, fs.readFileSync(pkg, 'utf8').replace(`"version": "${version}"`, `"version": "${NEXT}"`));
fs.writeFileSync(path.join(next, 'app', 'new-in-this-version.txt'), NEXT);
const good = path.join(TMP, 'good.zip');
await zipFolder(next, good, 'Fastest');
let newexe;
if (cases.includes('newexe')) {
  const exe = path.join(next, 'Kitlog.exe');
  compileLauncher(exe, path.join(ROOT, 'release', 'cache', 'kitlog.ico'));
  newexe = path.join(TMP, 'newexe.zip');
  await zipFolder(next, newexe, 'Fastest');
  fs.copyFileSync(path.join(STAGE, 'Kitlog.exe'), exe);
}
let bad;
if (cases.includes('broken')) {
  fs.writeFileSync(path.join(next, 'app', 'server', 'index.js'), "throw new Error('broken on purpose');\n");
  bad = path.join(TMP, 'bad.zip');
  await zipFolder(next, bad, 'Fastest');
}
const sha = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const hash = { good: sha(good), bad: bad && sha(bad), newexe: newexe && sha(newexe) };

const web = http.createServer(async (req, res) => {
  const [, kind, what] = req.url.split('/');
  const file = kind === 'broken' ? bad : kind === 'newexe' ? newexe : good;
  if (what === 'latest') {
    const digest = kind === 'badhash' ? '0'.repeat(64) : kind === 'broken' ? hash.bad : kind === 'newexe' ? hash.newexe : hash.good;
    const name = `Kitlog-${NEXT}-win-x64.zip`;
    return res.end(JSON.stringify({ tag_name: `v${NEXT}`, assets: [{ name, size: fs.statSync(file).size, digest: `sha256:${digest}`, browser_download_url: `http://127.0.0.1:${web.address().port}/${kind}/zip` }] }));
  }
  if (kind !== 'cancel') return fs.createReadStream(file).pipe(res);
  for await (const part of fs.createReadStream(file, { highWaterMark: 1 << 20 })) { if (res.destroyed) return; res.write(part); await sleep(300); }
  res.end();
});
await new Promise((r) => web.listen(0, '127.0.0.1', r));

// ---- one case ----
async function run(kind, port) {
  const becomes = ['ok', 'newexe'].includes(kind);
  const t0 = Date.now();
  const dir = path.join(TMP, `${kind} 시험`);
  await rm(dir);
  const prog = path.join(dir, 'Kitlog');
  const home = path.join(dir, '기록');
  await fs.promises.cp(STAGE, prog, { recursive: true });
  fs.writeFileSync(path.join(prog, '내 메모.txt'), 'mine');
  fs.mkdirSync(path.join(home, 'data'), { recursive: true });
  const db = openDb(path.join(home, 'data', 'kitlog.db'));
  db.prepare("INSERT INTO kit (name, created_at, updated_at) VALUES ('시험 키트', '2026', '2026')").run();
  db.close();
  if (kind === 'recover') {
    fs.mkdirSync(path.join(prog, 'kitlog-update', 'old'), { recursive: true });
    await fs.promises.rename(path.join(prog, 'app'), path.join(prog, 'kitlog-update', 'old', 'app'));
  }

  const call = async (method, p) => {
    const r = await fetch(`http://127.0.0.1:${port}/api/${p}`, { method, signal: AbortSignal.timeout(3000), ...(method === 'POST' && { body: '{}', headers: { 'Content-Type': 'application/json' } }) });
    return r.json();
  };
  const until = async (what, sec, ok) => {
    for (const end = Date.now() + sec * 1000; Date.now() < end; await sleep(200)) {
      const s = await call('GET', 'update').catch(() => null);
      if (s && ok(s)) return s;
    }
    throw new Error(`${what}: not within ${sec} s`);
  };
  const exe = spawn(path.join(prog, 'Kitlog.exe'), {
    cwd: prog, stdio: 'ignore',
    env: { ...process.env, KITLOG_HOME: home, KITLOG_PORT: String(port), KITLOG_TRIAL: '1', KITLOG_NO_BROWSER: '1', KITLOG_UPDATE_URL: `http://127.0.0.1:${web.address().port}/${kind}/latest` },
  });
  let lock;
  const wrong = [];
  const check = (what, ok) => ok || wrong.push(what);
  try {
    await until('start', 90, (s) => s.current === version);
    if (kind !== 'recover') {
      await call('POST', 'update/check');
      const s = await until('check', 20, (u) => !['none', 'checking'].includes(u.phase));
      check(`offers ${s.version}`, s.version === NEXT);
      // a handle without delete sharing: the folder it is in cannot be moved
      if (kind === 'locked') {
        lock = spawn('powershell.exe', ['-NoProfile', '-Command', '$f=[IO.File]::Open($env:F,"Open","Read","Read"); "held"; Start-Sleep 200'], { env: { ...process.env, F: path.join(prog, 'app', 'package.json') } });
        await new Promise((r) => lock.stdout.once('data', r));
      }
      await call('POST', 'update/install');
      if (kind === 'cancel') {
        await until('download', 60, (u) => u.phase === 'download' && u.pct > 5);
        await call('POST', 'update/cancel');
      }
      const end = await until('end', 600, (u) => (becomes ? u.current === NEXT || !!u.error : u.phase === 'available' && !(u.pct > 0)));
      check(`error text: ${end.error}`, becomes || kind === 'cancel' ? !end.error : /[가-힣]/.test(end.error) && !/[A-Za-z]{12}/.test(end.error));
    }
    for (let i = 0; i < 100 && (fs.existsSync(path.join(prog, 'kitlog-update')) || fs.existsSync(path.join(home, 'update-test'))); i++) await sleep(200);
    const kits = await call('GET', 'kits');
    check('records', JSON.stringify(kits).includes('시험 키트'));
    check('version of the files', fs.existsSync(path.join(prog, 'app', 'new-in-this-version.txt')) === becomes);
    check("the user's own file", fs.existsSync(path.join(prog, '내 메모.txt')));
    const left = fs.readdirSync(prog).sort().join(', ');
    check(`files: ${left}`, left === ['Kitlog.exe', 'app', 'licenses', '내 메모.txt', '사용 안내.txt'].sort().join(', '));
    check('trial copy deleted', !fs.existsSync(path.join(home, 'update-test')));
    check('same Kitlog.exe running', (exe.exitCode === null) === (kind !== 'newexe'));
  } catch (e) {
    wrong.push(e.message);
  }
  lock?.kill();
  const log = fs.existsSync(path.join(home, 'kitlog.log')) ? fs.readFileSync(path.join(home, 'kitlog.log'), 'utf8') : '(no log)';
  console.log(`${wrong.length ? 'FAIL' : 'ok  '} ${kind} (${Math.round((Date.now() - t0) / 1000)} s)${wrong.map((w) => `\n     ${w}`).join('')}\n${log.replace(/^/gm, '       ')}`);
  return !wrong.length;
}

const results = await Promise.all(cases.map((c, i) => run(c, 4640 + i)));
await stopAll();
web.close();
await sleep(500);
if (!process.env.KITLOG_TEST_DIR) await rm(TMP);
process.exit(results.every(Boolean) ? 0 : 1);
