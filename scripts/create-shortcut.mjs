import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const exePath = path.join(
  rootDir,
  'release',
  `MyNotepad-win32-${process.arch}`,
  'MyNotepad.exe'
);
const workingDir = path.dirname(exePath);

const args = new Set(process.argv.slice(2));
const forceBuild = args.has('--build');
const desktopOnly = args.has('--desktop');
const startMenuOnly = args.has('--startmenu');
const createDesktop = !startMenuOnly || desktopOnly;
const createStartMenu = !desktopOnly || startMenuOnly;

if (process.platform !== 'win32') {
  console.error(
    'Shortcuts are created on Windows only. On macOS, drag ' +
      'release/MyNotepad-darwin-<arch>/MyNotepad.app into /Applications.'
  );
  process.exit(1);
}

if (forceBuild || !fs.existsSync(exePath)) {
  console.log('Packaging MyNotepad.exe...');
  // Spawning npm.cmd directly fails with EINVAL on current Node versions, so
  // run npm's JS entry point through node when npm provides it.
  // npm_execpath can also be a native binary (bun, standalone pnpm.exe).
  if (process.env.npm_execpath && /\.[cm]?js$/i.test(process.env.npm_execpath)) {
    execFileSync(process.execPath, [process.env.npm_execpath, 'run', 'package'], {
      cwd: rootDir,
      stdio: 'inherit'
    });
  } else {
    execFileSync('npm.cmd', ['run', 'package'], {
      cwd: rootDir,
      stdio: 'inherit',
      shell: true
    });
  }
}

if (!fs.existsSync(exePath)) {
  console.error(`Executable not found at: ${exePath}`);
  process.exit(1);
}

const iconLocation = `${exePath},0`;
const targets = [];
if (createDesktop) {
  targets.push({ label: 'Desktop shortcut', folder: 'Desktop' });
}
if (createStartMenu) {
  targets.push({ label: 'Start Menu shortcut', folder: 'Programs' });
}

const psLines = [
  "$ErrorActionPreference = 'Stop'",
  '$shell = New-Object -ComObject WScript.Shell',
  `$target = '${exePath.replace(/'/g, "''")}'`,
  `$workdir = '${workingDir.replace(/'/g, "''")}'`,
  `$iconLoc = '${iconLocation.replace(/'/g, "''")}'`
];

for (const { label, folder } of targets) {
  psLines.push(
    `$dir = [Environment]::GetFolderPath('${folder}')`,
    `if ([string]::IsNullOrWhiteSpace($dir)) { throw "Could not resolve folder '${folder}'" }`,
    "$lnk = Join-Path $dir 'MyNotepad.lnk'",
    '$sc = $shell.CreateShortcut($lnk)',
    '$sc.TargetPath = $target',
    '$sc.WorkingDirectory = $workdir',
    '$sc.IconLocation = $iconLoc',
    "$sc.Description = 'MyNotepad'",
    '$sc.Save()',
    `Write-Output "${label}: $lnk"`
  );
}

const encoded = Buffer.from(psLines.join('\n'), 'utf16le').toString('base64');
execFileSync(
  'powershell.exe',
  ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
  { stdio: 'inherit' }
);
