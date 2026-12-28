// Steps shared by build.mjs and update-test.mjs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// work: folder for AssemblyInfo.cs, with kitlog.ico in it
export function buildLauncher(version, out, work) {
  const info = path.join(work, 'AssemblyInfo.cs');
  fs.writeFileSync(info, `using System.Reflection;
[assembly: AssemblyTitle("Kitlog")]
[assembly: AssemblyProduct("Kitlog")]
[assembly: AssemblyVersion("${version}.0")]
[assembly: AssemblyFileVersion("${version}.0")]
`);
  execFileSync(path.join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), [
    '/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/codepage:65001', '/warnaserror+',
    '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', '/r:System.Web.Extensions.dll',
    '/r:System.IO.Compression.dll', '/r:System.IO.Compression.FileSystem.dll',
    `/win32icon:${path.join(work, 'kitlog.ico')}`, `/out:${out}`,
    path.join(HERE, 'Launcher.cs'), path.join(HERE, 'Updater.cs'), info,
  ], { stdio: 'inherit' });
}

// .NET marks non-ASCII names as UTF-8; tar.exe does not. The folder itself is the top entry.
export async function zipFolder(src, zip, level = 'Optimal') {
  await fs.promises.rm(zip, { force: true });
  execFileSync('powershell.exe', ['-NoProfile', '-Command',
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:SRC, $env:DST, $env:LVL, $true, [Text.Encoding]::UTF8)"],
    { stdio: 'inherit', env: { ...process.env, SRC: src, DST: zip, LVL: level } });
}
