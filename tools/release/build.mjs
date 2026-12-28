// Windows package: node tools/release/build.mjs  →  release/Kitlog-<version>-win-x64.zip
//   Kitlog/Kitlog.exe     launcher (Launcher.cs)
//   Kitlog/app/           node.exe + server + built web + production packages
// Needs Windows (csc.exe, tar.exe), npm and network access. The bundled Node is the version running
// this script, so what was tested is what ships.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCanvas } from '@napi-rs/canvas';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HERE = path.join(ROOT, 'tools', 'release');
const OUT = path.join(ROOT, 'release');
const CACHE = path.join(OUT, 'cache');
const STAGE = path.join(OUT, 'Kitlog');
const APP = path.join(STAGE, 'app');
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: 'inherit', cwd: ROOT, ...opts });
const npm = (args, cwd = ROOT) => run('cmd.exe', ['/d', '/c', 'npm', ...args], { cwd });
const sys = (...p) => path.join(process.env.SystemRoot, ...p);

if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Windows x64 only');

// not fs.rmSync: Node 24 on Windows crashes on a path with Korean letters
await fs.promises.rm(STAGE, { recursive: true, force: true });
fs.mkdirSync(APP, { recursive: true });
fs.mkdirSync(CACHE, { recursive: true });

// ---- app ----
npm(['run', 'build']);
fs.cpSync(path.join(ROOT, 'web', 'dist'), path.join(APP, 'web', 'dist'), { recursive: true });
fs.cpSync(path.join(ROOT, 'server'), path.join(APP, 'server'), {
  recursive: true,
  filter: (p) => !p.endsWith('.test.js') && path.basename(p) !== 'fixtures',
});
for (const f of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(ROOT, f), path.join(APP, f));
npm(['ci', '--omit=dev', '--no-audit', '--no-fund'], APP);

// what the server never loads
for (const d of ['web', 'types', 'image_decoders', 'build']) await fs.promises.rm(path.join(APP, 'node_modules', 'pdfjs-dist', d), { recursive: true, force: true });
for (const e of fs.readdirSync(path.join(APP, 'node_modules'), { recursive: true, withFileTypes: true })) {
  if (e.isFile() && /\.(map|d\.[cm]?ts)$/.test(e.name)) fs.unlinkSync(path.join(e.parentPath, e.name));
}

// ---- Node, checked against the published hash ----
const nodeName = `node-${process.version}-win-x64`;
const nodeZip = path.join(CACHE, `${nodeName}.zip`);
const get = async (f) => {
  const r = await fetch(`https://nodejs.org/dist/${process.version}/${f}`);
  if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};
if (!fs.existsSync(nodeZip)) fs.writeFileSync(nodeZip, await get(`${nodeName}.zip`));
const want = (await get('SHASUMS256.txt')).toString().split('\n').find((l) => l.endsWith(`  ${nodeName}.zip`))?.split(' ')[0];
const sha256 = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
if (!want || sha256(nodeZip) !== want) throw new Error(`${nodeZip}: hash does not match SHASUMS256.txt, delete it and retry`);
run(sys('System32', 'tar.exe'), ['-xf', nodeZip, '-C', CACHE, `${nodeName}/node.exe`, `${nodeName}/LICENSE`]);
fs.copyFileSync(path.join(CACHE, nodeName, 'node.exe'), path.join(APP, 'node.exe'));

// ---- licenses: packages in node_modules carry their own; add Node and what is bundled into web/dist ----
const LIC = path.join(STAGE, 'licenses');
fs.mkdirSync(LIC);
fs.copyFileSync(path.join(ROOT, 'LICENSE'), path.join(LIC, 'Kitlog.txt'));
fs.copyFileSync(path.join(CACHE, nodeName, 'LICENSE'), path.join(LIC, 'Node.js.txt'));
for (const p of ['vue', 'vue-router', 'pdfjs-dist']) fs.copyFileSync(path.join(ROOT, 'node_modules', p, 'LICENSE'), path.join(LIC, `${p}.txt`));

// ---- icon: same drawing as the favicon in web/index.html ----
const png = async (n) => {
  const c = createCanvas(n, n);
  const g = c.getContext('2d');
  g.scale(n / 32, n / 32);
  g.fillStyle = '#4263eb';
  g.beginPath(); g.roundRect(0, 0, 32, 32, 7); g.fill();
  g.strokeStyle = '#fff'; g.lineWidth = 3.5; g.lineCap = 'round';
  g.beginPath(); g.moveTo(9, 23); g.lineTo(23, 9); g.stroke();
  return c.encode('png');
};
const sizes = [16, 20, 24, 32, 48, 256];
const images = await Promise.all(sizes.map(png));
const head = Buffer.alloc(6 + 16 * sizes.length);
head.writeUInt16LE(1, 2);
head.writeUInt16LE(sizes.length, 4);
let at = head.length;
sizes.forEach((n, i) => {
  const o = 6 + 16 * i;
  head[o] = head[o + 1] = n % 256; // 0 means 256
  head.writeUInt16LE(1, o + 4);
  head.writeUInt16LE(32, o + 6);
  head.writeUInt32LE(images[i].length, o + 8);
  head.writeUInt32LE(at, o + 12);
  at += images[i].length;
});
const ico = path.join(CACHE, 'kitlog.ico');
fs.writeFileSync(ico, Buffer.concat([head, ...images]));

// ---- launcher ----
const info = path.join(CACHE, 'AssemblyInfo.cs');
fs.writeFileSync(info, `using System.Reflection;
[assembly: AssemblyTitle("Kitlog")]
[assembly: AssemblyProduct("Kitlog")]
[assembly: AssemblyVersion("${version}.0")]
[assembly: AssemblyFileVersion("${version}.0")]
`);
run(sys('Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
  '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
  '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
  `/win32icon:${ico}`, `/out:${path.join(STAGE, 'Kitlog.exe')}`, path.join(HERE, 'Launcher.cs'), info,
]);
// BOM + CRLF so any Notepad shows the Korean text right
fs.writeFileSync(path.join(STAGE, '사용 안내.txt'), '\ufeff' + fs.readFileSync(path.join(HERE, 'guide.txt'), 'utf8').replace(/\r?\n/g, '\r\n'));

// ---- zip (.NET marks non-ASCII names as UTF-8; tar.exe does not) ----
const zip = path.join(OUT, `Kitlog-${version}-win-x64.zip`);
await fs.promises.rm(zip, { force: true });
run('powershell.exe', ['-NoProfile', '-Command',
  "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:SRC, $env:DST, 'Optimal', $true, [Text.Encoding]::UTF8)"],
  { env: { ...process.env, SRC: STAGE, DST: zip } });
console.log(`\n${zip}\n${(fs.statSync(zip).size / 1e6).toFixed(1)} MB  SHA-256 ${sha256(zip)}`);
