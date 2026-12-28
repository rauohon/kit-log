// Steps shared by build.mjs and update-test.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SOURCES = ['Launcher.cs', 'Swap.cs'];
const EXE = path.join(HERE, 'launcher', 'Kitlog.exe');
const MADE_FROM = path.join(HERE, 'launcher', 'sources.sha256');

// The compiler never makes the same file twice, and Norton blocks or suspends a Kitlog.exe it has not seen
// when an update starts it. So the built launcher is kept in the repository and goes into every release
// unchanged, without a version number, until its sources change.
export function launcher(ico) {
  const text = SOURCES.map((f) => fs.readFileSync(path.join(HERE, f), 'utf8').replace(/\r\n/g, '\n')).join('\0');
  const hash = createHash('sha256').update(text).digest('hex');
  if (!fs.existsSync(EXE) || fs.readFileSync(MADE_FROM, 'utf8').trim() !== hash) {
    fs.mkdirSync(path.dirname(EXE), { recursive: true });
    compileLauncher(EXE, ico);
    fs.writeFileSync(MADE_FROM, hash + '\n');
    console.log('Kitlog.exe is NEW in this release: Norton may block updates to it');
  }
  return EXE;
}

export function compileLauncher(out, ico) {
  const info = `${out}.cs`;
  fs.writeFileSync(info, 'using System.Reflection;\n[assembly: AssemblyTitle("Kitlog")]\n[assembly: AssemblyProduct("Kitlog")]\n');
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll',
    `/win32icon:${ico}`, `/out:${out}`, ...SOURCES.map((f) => path.join(HERE, f)), info,
  ], { stdio: 'inherit' });
  fs.unlinkSync(info);
}

// .NET marks non-ASCII names as UTF-8; tar.exe does not. The folder itself is the top entry.
export async function zipFolder(src, zip, level = 'Optimal') {
  await fs.promises.rm(zip, { force: true });
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:SRC, $env:DST, $env:LVL, $true, [Text.Encoding]::UTF8)"],
    { stdio: 'inherit', env: { ...process.env, SRC: src, DST: zip, LVL: level } });
}
