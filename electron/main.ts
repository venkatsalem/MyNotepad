import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  MenuItemConstructorOptions,
  nativeTheme,
  screen,
  shell
} from 'electron';
import { execFile, execFileSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
import {
  EditorTab,
  FileEncoding,
  FileDetailsPayload,
  FileStatInfo,
  LineEnding,
  LoadedFilePayload,
  SessionStatePayload
} from '../shared/types';
import { detectLanguage } from './language';
import { attachVaultToWindow, lockVault, registerVault } from './vault';

let mainWindow: BrowserWindow | null = null;

// Windows "Text size" (Settings > Accessibility) makes Chromium scale the whole
// page: at 110% the renderer gets devicePixelRatio 1.1 even on a 100% display.
// That fractional scale puts glyphs between device pixels, so all text renders
// soft. An inverse page zoom maps CSS pixels back onto whole device pixels
// while the app explicitly scales typography by TextScaleFactor in integer px.
function readWindowsTextScaleFactor(): number {
  if (process.platform !== 'win32') return 1;
  try {
    const out = execFileSync(
      'reg.exe',
      ['query', 'HKCU\\Software\\Microsoft\\Accessibility', '/v', 'TextScaleFactor'],
      { windowsHide: true, encoding: 'utf8', timeout: 2000 }
    );
    const match = /TextScaleFactor\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out);
    const percent = match ? parseInt(match[1], 16) : 100;
    if (percent > 100 && percent <= 225) return percent / 100;
  } catch {
    // value absent: text size is 100%
  }
  return 1;
}

let currentTextScaleFactor = readWindowsTextScaleFactor();
let userZoomStep = 0;

function getEffectiveZoomFactor(step = userZoomStep): number {
  return (1 / currentTextScaleFactor) * Math.pow(1.2, step * 0.5);
}

const pendingInitialFiles: LoadedFilePayload[] = [];
/**
 * True once the renderer has restored its session and asked for queued files
 * (notepad:getInitialFiles). Until then files are queued: sent earlier, they
 * would be lost or overwritten by the session restore.
 */
let rendererReady = false;

const IS_WIN = process.platform === 'win32';
const normalizeWatchPath = (p: string): string => {
  const resolved = path.resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
};

const dirWatchers = new Map<string, fs.FSWatcher>();
const watchedFilesByDir = new Map<string, Map<string, string>>();
const selfWriteUntil = new Map<string, number>();
let pendingChangedPaths = new Set<string>();
let watchDebounceTimer: NodeJS.Timeout | null = null;

function markSelfWrite(filePath: string): void {
  selfWriteUntil.set(normalizeWatchPath(filePath), Date.now() + 1200);
}

function flushWatchedChanges(): void {
  watchDebounceTimer = null;
  if (pendingChangedPaths.size === 0) return;
  const paths = Array.from(pendingChangedPaths);
  pendingChangedPaths.clear();
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send('notepad:disk-files-changed', paths);
  }
}

function scheduleWatchedChange(filePath: string): void {
  const until = selfWriteUntil.get(normalizeWatchPath(filePath)) ?? 0;
  if (Date.now() < until) return;
  pendingChangedPaths.add(filePath);
  if (watchDebounceTimer) clearTimeout(watchDebounceTimer);
  watchDebounceTimer = setTimeout(flushWatchedChanges, 250);
}

function updateWatchedPaths(filePaths: string[]): void {
  const nextByDir = new Map<string, Map<string, string>>();
  for (const rawPath of filePaths) {
    if (!rawPath) continue;
    const resolved = path.resolve(rawPath);
    const dir = path.dirname(resolved);
    const dirKey = IS_WIN ? dir.toLowerCase() : dir;
    const baseKey = IS_WIN ? path.basename(resolved).toLowerCase() : path.basename(resolved);
    let files = nextByDir.get(dirKey);
    if (!files) {
      files = new Map<string, string>();
      nextByDir.set(dirKey, files);
    }
    files.set(baseKey, resolved);
  }

  for (const [dirKey, watcher] of dirWatchers.entries()) {
    if (!nextByDir.has(dirKey)) {
      watcher.close();
      dirWatchers.delete(dirKey);
      watchedFilesByDir.delete(dirKey);
    }
  }

  for (const [dirKey, files] of nextByDir.entries()) {
    watchedFilesByDir.set(dirKey, files);
    if (dirWatchers.has(dirKey)) continue;
    const firstFile = files.values().next().value as string | undefined;
    if (!firstFile) continue;
    const actualDir = path.dirname(firstFile);
    try {
      const watcher = fs.watch(actualDir, (_eventType, filename) => {
        const tracked = watchedFilesByDir.get(dirKey);
        if (!tracked) return;
        if (filename) {
          const nameKey = IS_WIN ? filename.toString().toLowerCase() : filename.toString();
          const matchedPath = tracked.get(nameKey);
          if (matchedPath) {
            scheduleWatchedChange(matchedPath);
          }
        } else {
          for (const p of tracked.values()) {
            scheduleWatchedChange(p);
          }
        }
      });
      watcher.on('error', () => {
        watcher.close();
        dirWatchers.delete(dirKey);
      });
      dirWatchers.set(dirKey, watcher);
    } catch {
      // Directory may not exist or watching may not be supported (e.g. network mount)
    }
  }
}

function closeAllWatchers(): void {
  if (watchDebounceTimer) {
    clearTimeout(watchDebounceTimer);
    watchDebounceTimer = null;
  }
  for (const watcher of dirWatchers.values()) {
    try {
      watcher.close();
    } catch {
      // ignore
    }
  }
  dirWatchers.clear();
  watchedFilesByDir.clear();
  pendingChangedPaths.clear();
}

function isLocalPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' });
    const done = (result: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(350);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

function getUserDataPaths() {
  const base = app.getPath('userData');
  return {
    windowStatePath: path.join(base, 'window-state.json'),
    sessionPath: path.join(base, 'session.json'),
    draftsDir: path.join(base, 'drafts')
  };
}

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
  /** Ctrl+/Ctrl- zoom step, kept across restarts. */
  zoomStep?: number;
}

const MIN_ZOOM_STEP = -5;
const MAX_ZOOM_STEP = 10;

function clampZoomStep(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(MAX_ZOOM_STEP, Math.max(MIN_ZOOM_STEP, Math.round(value)));
}

function loadWindowState(): WindowState {
  const defaults: WindowState = { width: 1120, height: 760 };
  try {
    const { windowStatePath } = getUserDataPaths();
    const raw = fs.readFileSync(windowStatePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<WindowState>;
    const width =
      typeof parsed.width === 'number' && parsed.width >= 560
        ? Math.round(parsed.width)
        : defaults.width;
    const height =
      typeof parsed.height === 'number' && parsed.height >= 400
        ? Math.round(parsed.height)
        : defaults.height;
    const isMaximized = Boolean(parsed.isMaximized);
    const zoomStep = clampZoomStep(parsed.zoomStep);
    if (typeof parsed.x === 'number' && typeof parsed.y === 'number') {
      // Only restore the position if it is still on a connected display
      // (e.g. not after undocking a laptop from an external monitor).
      const x = parsed.x;
      const y = parsed.y;
      const visible = screen.getAllDisplays().some((d) => {
        const wa = d.workArea;
        return (
          x < wa.x + wa.width - 80 &&
          x + width > wa.x + 80 &&
          y < wa.y + wa.height - 60 &&
          y + height > wa.y + 40
        );
      });
      if (visible) {
        return { width, height, x: Math.round(x), y: Math.round(y), isMaximized, zoomStep };
      }
    }
    return { width, height, isMaximized, zoomStep };
  } catch {
    return defaults;
  }
}

function saveWindowState(state: WindowState): void {
  try {
    const { windowStatePath } = getUserDataPaths();
    fs.mkdirSync(path.dirname(windowStatePath), { recursive: true });
    fs.writeFileSync(windowStatePath, JSON.stringify(state), 'utf8');
  } catch {
    // non-fatal
  }
}

/**
 * On-disk text encodings we round-trip. Files are re-saved in the encoding
 * they were read with, so a UTF-8 BOM, UTF-16 or legacy ANSI (Windows-1252)
 * file is not silently converted or corrupted on save.
 */
function detectBom(buf: Buffer): FileEncoding | null {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return 'utf8bom';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  return null;
}

class UnsupportedFileError extends Error {}

const BINARY_SNIFF_BYTES = 8192;
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

/**
 * Windows-1252 bytes 0x80-0x9F (the rest equal their Latin-1 code point).
 * Spelled out because Node's TextDecoder('windows-1252') decodes this range
 * as Latin-1 control characters, which would turn "€" into U+0080.
 * Unassigned bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) map to the same code
 * point, as in the WHATWG encoding standard, so they round-trip.
 */
const CP1252_HIGH = [
  0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178
];

function decodeCp1252(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 8192;
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    const codes = new Array<number>(end - start);
    for (let i = start; i < end; i++) {
      const b = bytes[i];
      codes[i - start] = b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : b;
    }
    parts.push(String.fromCharCode(...codes));
  }
  return parts.join('');
}

/** Unicode code point -> Windows-1252 byte. */
let cp1252Encoder: Map<number, number> | null = null;
function getCp1252Encoder(): Map<number, number> {
  if (!cp1252Encoder) {
    cp1252Encoder = new Map();
    for (let b = 0; b < 256; b++) {
      cp1252Encoder.set(b >= 0x80 && b <= 0x9f ? CP1252_HIGH[b - 0x80] : b, b);
    }
  }
  return cp1252Encoder;
}

/** Decodes a file's bytes; throws UnsupportedFileError for binary content. */
function decodeFile(buf: Buffer): { content: string; encoding: FileEncoding } {
  const bom = detectBom(buf);
  if (bom === 'utf16le' || bom === 'utf16be') {
    if ((buf.length - 2) % 2 !== 0) {
      throw new UnsupportedFileError('This looks like a binary file, not text.');
    }
    const body = Buffer.from(buf.subarray(2));
    if (bom === 'utf16be') body.swap16();
    return { content: body.toString('utf16le'), encoding: bom };
  }
  const body = bom === 'utf8bom' ? buf.subarray(3) : buf;
  if (body.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
    throw new UnsupportedFileError('This looks like a binary file, not text.');
  }
  try {
    return { content: utf8Strict.decode(body), encoding: bom ?? 'utf8' };
  } catch {
    // Not valid UTF-8: most likely a legacy ANSI file. Decoding it as UTF-8
    // would replace every accented character with U+FFFD and saving would
    // then destroy them for good.
    return { content: decodeCp1252(body), encoding: 'windows1252' };
  }
}

/**
 * Encodes text for disk. Returns the encoding actually used: text that
 * Windows-1252 cannot represent (e.g. an emoji typed into an ANSI file) is
 * saved as UTF-8 rather than losing characters.
 */
function encodeText(
  text: string,
  encoding: FileEncoding
): { data: Buffer; encoding: FileEncoding } {
  switch (encoding) {
    case 'utf8bom':
      return {
        data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]),
        encoding
      };
    case 'utf16le':
      return {
        data: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]),
        encoding
      };
    case 'utf16be':
      return {
        data: Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, 'utf16le').swap16()]),
        encoding
      };
    case 'windows1252': {
      const map = getCp1252Encoder();
      const out = Buffer.alloc(text.length);
      let i = 0;
      for (const ch of text) {
        const b = map.get(ch.codePointAt(0)!);
        if (b === undefined) return { data: Buffer.from(text, 'utf8'), encoding: 'utf8' };
        out[i++] = b;
      }
      return { data: out.subarray(0, i), encoding };
    }
    default:
      return { data: Buffer.from(text, 'utf8'), encoding: 'utf8' };
  }
}

/** Encoding of a file already on disk (by its BOM), or UTF-8 for a new file. */
function existingFileEncoding(filePath: string): FileEncoding {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(3);
    const read = fs.readSync(fd, head, 0, 3, 0);
    return detectBom(head.subarray(0, read)) ?? 'utf8';
  } catch {
    return 'utf8';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function writeAllAndSync(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    offset += fs.writeSync(fd, data, offset, data.length - offset, offset);
  }
  fs.ftruncateSync(fd, data.length);
  fs.fsyncSync(fd);
}

function writeTextFile(
  filePath: string,
  text: string,
  encoding: FileEncoding | undefined
): FileEncoding {
  const encoded = encodeText(text, encoding ?? existingFileEncoding(filePath));
  // Written in place (not temp+rename) so permissions, ownership and hard
  // links of the user's file are preserved. An existing file is opened with
  // r+ rather than w: Windows refuses to open hidden/system files for "w"
  // (EPERM), and r+ never truncates before the new content is ready.
  let fd: number;
  try {
    fd = fs.openSync(filePath, 'r+');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    fd = fs.openSync(filePath, 'w');
  }
  try {
    writeAllAndSync(fd, encoded.data);
  } finally {
    fs.closeSync(fd);
  }
  return encoded.encoding;
}

/**
 * Writes app-owned state via an fsynced temp file + rename, so a crash or
 * power loss leaves either the old or the new content, never a torn file.
 */
function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    writeAllAndSync(fd, Buffer.from(content, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows can refuse the rename while the target is briefly locked
    // (antivirus, indexer). Retry once in place, synced.
    const target = fs.openSync(filePath, 'w');
    try {
      writeAllAndSync(target, Buffer.from(content, 'utf8'));
    } finally {
      fs.closeSync(target);
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore
    }
  }
}

function detectEol(text: string): LineEnding {
  return text.includes('\r\n') ? 'CRLF' : 'LF';
}

const KNOWN_GOOGLE_EDITOR_FONT_NAMES = [
  'Anonymous Pro',
  'Azeret Mono',
  'B612 Mono',
  'Chivo Mono',
  'Cousine',
  'Cutive Mono',
  'DM Mono',
  'Fira Code',
  'Fira Mono',
  'Fragment Mono',
  'Google Sans',
  'Google Sans Code',
  'Google Sans Display',
  'Google Sans Mono',
  'Google Sans Text',
  'IBM Plex Mono',
  'Inconsolata',
  'JetBrains Mono',
  'Kode Mono',
  'M PLUS 1 Code',
  'Major Mono Display',
  'Martian Mono',
  'Nanum Gothic Coding',
  'Noto Sans Mono',
  'Nova Mono',
  'Overpass Mono',
  'Oxygen Mono',
  'PT Mono',
  'Recursive',
  'Red Hat Mono',
  'Roboto Mono',
  'Share Tech Mono',
  'Silkscreen',
  'Sono',
  'Source Code Pro',
  'Space Mono',
  'Spline Sans Mono',
  'Syne Mono',
  'Ubuntu Mono',
  'Victor Mono',
  'VT323',
  'Xanh Mono'
];

const KNOWN_GOOGLE_EDITOR_FONTS = new Set(
  KNOWN_GOOGLE_EDITOR_FONT_NAMES.map((n) => n.toLowerCase())
);

const KNOWN_GOOGLE_FONT_BY_COMPACT_KEY = new Map<string, string>(
  KNOWN_GOOGLE_EDITOR_FONT_NAMES.map((n) => [
    n.toLowerCase().replace(/[\s_-]+/g, ''),
    n
  ])
);

const FONT_STYLE_SUFFIX_RE =
  /[\s_-]+(?:Regular|Bold|Italic|Oblique|Variable|Light|ExtraLight|UltraLight|Thin|Medium|SemiBold|DemiBold|ExtraBold|UltraBold|Black|Heavy|Book|Roman|Condensed|Expanded|VF|NerdFont\w*|NF\w*)$/i;

function normalizeRegistryFontFamily(rawName: string): string {
  let name = rawName.replace(/\s*\([^)]*\)\s*$/g, '').trim();
  while (FONT_STYLE_SUFFIX_RE.test(name)) {
    name = name.replace(FONT_STYLE_SUFFIX_RE, '').trim();
  }
  return name;
}

function isFontFilePresent(valueData: string): boolean {
  const trimmed = valueData.trim().replace(/^"(.*)"$/, '$1');
  if (!trimmed) return false;
  const candidate = path.isAbsolute(trimmed)
    ? trimmed
    : path.join(process.env.WINDIR || 'C:\\Windows', 'Fonts', trimmed);
  try {
    return fs.existsSync(candidate);
  } catch {
    return false;
  }
}

function scanFontDirectory(
  dir: string,
  found: Map<string, string>,
  depth = 0
): void {
  if (depth > 2) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      scanFontDirectory(fullPath, found, depth + 1);
      continue;
    }
    if (!/\.(?:ttf|otf|ttc)$/i.test(entry.name)) continue;

    const base = entry.name.replace(/\.[^.]+$/, '');
    const cleaned = normalizeRegistryFontFamily(base);
    if (!cleaned) continue;

    const compact = cleaned.toLowerCase().replace(/[\s_-]+/g, '');
    const canonical = KNOWN_GOOGLE_FONT_BY_COMPACT_KEY.get(compact);
    if (canonical) {
      found.set(canonical.toLowerCase(), canonical);
      continue;
    }

    const spaced = cleaned
      .replace(/[_-]+/g, ' ')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/\s+/g, ' ')
      .trim();
    const lower = spaced.toLowerCase();
    if (lower.startsWith('google ') && !found.has(lower)) {
      found.set(lower, spaced);
    }
  }
}

let cachedInstalledGoogleFonts: string[] | null = null;

async function getInstalledGoogleFonts(): Promise<string[]> {
  if (cachedInstalledGoogleFonts) return cachedInstalledGoogleFonts;

  const found = new Map<string, string>();

  if (process.platform === 'win32') {
    const regKeys = [
      'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
      'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
    ];

    for (const key of regKeys) {
      try {
        const { stdout } = await execFileAsync('reg.exe', ['query', key], {
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024
        });
        for (const line of stdout.split(/\r?\n/)) {
          const match = /^\s{4}(.+?)\s{4}REG_(?:SZ|EXPAND_SZ)\s{4}(.+)$/i.exec(line);
          if (!match) continue;
          const [, rawName, rawFile] = match;
          if (!isFontFilePresent(rawFile)) continue;

          for (const part of rawName.split('&')) {
            const family = normalizeRegistryFontFamily(part);
            if (!family) continue;
            const lower = family.toLowerCase();
            if (lower.startsWith('google ') || KNOWN_GOOGLE_EDITOR_FONTS.has(lower)) {
              if (!found.has(lower)) {
                found.set(lower, family);
              }
            }
          }
        }
      } catch {
        // ignore missing/inaccessible registry hives
      }
    }
  } else if (process.platform === 'darwin') {
    const fontDirs = [
      path.join(os.homedir(), 'Library', 'Fonts'),
      '/Library/Fonts',
      '/System/Library/Fonts'
    ];
    for (const dir of fontDirs) {
      scanFontDirectory(dir, found);
    }
  } else {
    const fontDirs = [
      path.join(os.homedir(), '.local', 'share', 'fonts'),
      path.join(os.homedir(), '.fonts'),
      '/usr/local/share/fonts',
      '/usr/share/fonts'
    ];
    for (const dir of fontDirs) {
      scanFontDirectory(dir, found);
    }
  }

  cachedInstalledGoogleFonts = Array.from(found.values()).sort((a, b) =>
    a.localeCompare(b)
  );
  return cachedInstalledGoogleFonts;
}

function applyEol(text: string, eol: LineEnding): string {
  const normalized = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return eol === 'CRLF' ? normalized.replace(/\n/g, '\r\n') : normalized;
}

/**
 * One spelling per file, so the same file opened through a symlink or with
 * different letter case on macOS is recognised as already open. Not on
 * Windows: native realpath there turns mapped drives into UNC paths, and
 * tabs are already compared case-insensitively.
 */
function canonicalPath(p: string): string {
  const resolved = path.resolve(p);
  if (IS_WIN) return resolved;
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

function readLoadedFile(rawPath: string): LoadedFilePayload {
  const targetPath = canonicalPath(rawPath);
  const stat = fs.statSync(targetPath);
  const buf = fs.readFileSync(targetPath);
  const { content, encoding } = decodeFile(buf);
  return {
    filePath: targetPath,
    title: path.basename(targetPath),
    content,
    language: detectLanguage(targetPath),
    eol: detectEol(content),
    encoding,
    mtimeMs: stat.mtimeMs,
    size: stat.size
  };
}

function extractFilePathsFromArgv(
  argv: string[],
  workingDirectory: string = process.cwd()
): string[] {
  const results: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg.startsWith('-') || arg === '.') continue;
    try {
      // Relative paths are relative to the folder the launch happened in,
      // which for a second instance is not this process's cwd.
      const resolved = canonicalPath(path.resolve(workingDirectory, arg));
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        results.push(resolved);
      }
    } catch {
      // ignore invalid path args
    }
  }
  return results;
}

interface PersistedSessionRecord {
  activeTabId: string | null;
  tabs: Array<{
    id: string;
    title: string;
    filePath: string | null;
    draftFile: string | null;
    language: string;
    eol: LineEnding;
    encoding?: FileEncoding;
    dirty: boolean;
  }>;
}

function loadLegacySession(): SessionStatePayload | null {
  try {
    const localApp = process.env.LOCALAPPDATA;
    if (!localApp) return null;
    const legacyFile = path.join(localApp, 'mynotepad', 'session.txt');
    if (!fs.existsSync(legacyFile)) return null;

    const lines = fs.readFileSync(legacyFile, 'utf8').split(/\r?\n/);
    let activeIdx = 0;
    const tabs: EditorTab[] = [];
    let untitledCount = 1;

    for (const line of lines) {
      if (!line.trim()) continue;
      if (line.startsWith('ACTIVE ')) {
        const parsed = Number(line.slice(7));
        if (Number.isFinite(parsed) && parsed >= 0) activeIdx = parsed;
      } else if (line.startsWith('FILE ')) {
        const filePath = line.slice(5);
        if (fs.existsSync(filePath)) {
          const loaded = readLoadedFile(filePath);
          tabs.push({
            id: `tab-${Date.now()}-${tabs.length}`,
            title: loaded.title,
            filePath: loaded.filePath,
            content: loaded.content,
            language: loaded.language,
            eol: loaded.eol,
            encoding: loaded.encoding,
            dirty: false
          });
        }
      } else if (line.startsWith('DRAFT ')) {
        const draftPath = line.slice(6);
        if (fs.existsSync(draftPath)) {
          const content = fs.readFileSync(draftPath, 'utf8');
          tabs.push({
            id: `tab-${Date.now()}-${tabs.length}`,
            title: `Untitled-${untitledCount++}`,
            filePath: null,
            content,
            language: 'plaintext',
            eol: detectEol(content),
            dirty: content.length > 0
          });
        }
      }
    }

    if (tabs.length === 0) return null;
    const clampedIdx = Math.min(activeIdx, tabs.length - 1);
    return { activeTabId: tabs[clampedIdx].id, tabs };
  } catch {
    return null;
  }
}

/**
 * Draft files this process may delete when their tab is gone: only drafts
 * named by a session file we read successfully or wrote ourselves. Anything
 * else in the drafts folder (from a session file that failed to parse, or a
 * tab whose restore failed) is kept, because it may be the only copy of
 * unsaved text.
 */
const ownedDrafts = new Set<string>();
/** Drafts that must never be deleted: their tab could not be restored. */
const protectedDrafts = new Set<string>();
/** Last content written per draft file, to skip rewriting unchanged drafts. */
const lastDraftContent = new Map<string, string>();

function loadSession(): SessionStatePayload {
  const { sessionPath, draftsDir } = getUserDataPaths();
  if (!fs.existsSync(sessionPath)) {
    const legacy = loadLegacySession();
    if (legacy) return legacy;
    return { activeTabId: null, tabs: [] };
  }

  let parsed: PersistedSessionRecord;
  try {
    parsed = JSON.parse(fs.readFileSync(sessionPath, 'utf8')) as PersistedSessionRecord;
    if (!parsed || !Array.isArray(parsed.tabs)) throw new Error('bad session shape');
  } catch {
    // Keep the unreadable file for recovery instead of overwriting it on the
    // next save. Its drafts stay unowned, so none of them is deleted.
    try {
      fs.renameSync(sessionPath, `${sessionPath}.bad-${Date.now()}`);
    } catch {
      // ignore
    }
    return { activeTabId: null, tabs: [] };
  }

  const tabs: EditorTab[] = [];
  for (const entry of parsed.tabs) {
    const draftFile =
      entry && typeof entry.draftFile === 'string' && entry.draftFile
        ? path.basename(entry.draftFile)
        : null;
    if (draftFile) ownedDrafts.add(draftFile);
    try {
      const draftPath = draftFile ? path.join(draftsDir, draftFile) : null;
      if (draftPath && fs.existsSync(draftPath)) {
        const content = fs.readFileSync(draftPath, 'utf8');
        lastDraftContent.set(draftFile!, content);
        tabs.push({
          id: entry.id,
          title: entry.title,
          filePath: entry.filePath,
          content,
          language: entry.language || 'plaintext',
          eol: entry.eol || detectEol(content),
          encoding: entry.encoding,
          dirty: entry.dirty
        });
      } else if (entry.filePath && fs.existsSync(entry.filePath)) {
        const loaded = readLoadedFile(entry.filePath);
        tabs.push({
          id: entry.id,
          title: loaded.title,
          filePath: loaded.filePath,
          content: loaded.content,
          language: entry.language || loaded.language,
          eol: loaded.eol,
          encoding: loaded.encoding,
          dirty: false
        });
      }
    } catch {
      // One bad entry must not drop the whole session; and if it had a draft,
      // that draft must survive the next save.
      if (draftFile) protectedDrafts.add(draftFile);
    }
  }

  return {
    activeTabId: parsed.activeTabId ?? tabs[0]?.id ?? null,
    tabs
  };
}

function saveSession(payload: SessionStatePayload): void {
  const { sessionPath, draftsDir } = getUserDataPaths();
  try {
    fs.mkdirSync(draftsDir, { recursive: true });
    const keepDrafts = new Set<string>();
    const persistedTabs: PersistedSessionRecord['tabs'] = [];

    for (const tab of payload.tabs) {
      let draftFile: string | null = null;
      if (!tab.filePath || tab.dirty) {
        draftFile = `${tab.id}.txt`;
        keepDrafts.add(draftFile);
        ownedDrafts.add(draftFile);
        if (lastDraftContent.get(draftFile) !== tab.content) {
          writeFileAtomic(path.join(draftsDir, draftFile), tab.content);
          lastDraftContent.set(draftFile, tab.content);
        }
      }
      persistedTabs.push({
        id: tab.id,
        title: tab.title,
        filePath: tab.filePath,
        draftFile,
        language: tab.language,
        eol: tab.eol,
        encoding: tab.encoding,
        dirty: tab.dirty
      });
    }

    const record: PersistedSessionRecord = {
      activeTabId: payload.activeTabId,
      tabs: persistedTabs
    };
    // The session file is written before stale drafts are removed, so a crash
    // in between never leaves a session pointing at deleted drafts.
    writeFileAtomic(sessionPath, JSON.stringify(record, null, 2));

    for (const draftFile of [...ownedDrafts]) {
      if (keepDrafts.has(draftFile) || protectedDrafts.has(draftFile)) continue;
      try {
        fs.unlinkSync(path.join(draftsDir, draftFile));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') continue;
      }
      ownedDrafts.delete(draftFile);
      lastDraftContent.delete(draftFile);
    }
  } catch {
    // non-fatal
  }
}

function setupMacApplicationMenu(): void {
  if (process.platform !== 'darwin') return;
  const template: MenuItemConstructorOptions[] = [
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'File',
      submenu: [
        {
          label: 'Close Window',
          accelerator: 'CmdOrCtrl+Shift+W',
          role: 'close'
        }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'pasteAndMatchStyle' },
        { role: 'delete' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function reportOpenFailures(failures: Array<{ filePath: string; message: string }>): void {
  if (failures.length === 0) return;
  const detail = failures.map((f) => `${f.filePath}\n  ${f.message}`).join('\n\n');
  // showErrorBox is safe to call before the app is ready.
  dialog.showErrorBox(
    failures.length === 1 ? 'Could not open file' : 'Could not open some files',
    detail
  );
}

function readForOpen(
  filePath: string,
  failures: Array<{ filePath: string; message: string }>
): LoadedFilePayload | null {
  try {
    return readLoadedFile(filePath);
  } catch (err) {
    failures.push({ filePath, message: (err as Error).message });
    return null;
  }
}

/** Single route for files opened from the shell, argv, Dock or Finder. */
function openFilePathsInApp(filePaths: string[]): void {
  const failures: Array<{ filePath: string; message: string }> = [];
  const loaded = filePaths
    .map((p) => readForOpen(p, failures))
    .filter((f): f is LoadedFilePayload => f !== null);
  reportOpenFailures(failures);
  if (loaded.length === 0) return;

  const win = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
  if (win && rendererReady) {
    if (win.isMinimized()) win.restore();
    win.focus();
    for (const file of loaded) win.webContents.send('notepad:open-file', file);
  } else {
    pendingInitialFiles.push(...loaded);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  }
}

function createWindow(): void {
  const state = loadWindowState();
  userZoomStep = state.zoomStep ?? 0;
  const isMac = process.platform === 'darwin';
  const iconPath =
    process.platform === 'win32'
      ? path.join(__dirname, '../../app.ico')
      : path.join(__dirname, '../../app.png');
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 560,
    minHeight: 400,
    icon: !isMac && fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: !isMac,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f5f6f8',
    title: 'MyNotepad',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      zoomFactor: getEffectiveZoomFactor(userZoomStep)
    }
  });

  // Chromium remembers a zoom level per page URL in the profile, and that
  // remembered level overrides the zoomFactor above (e.g. one saved while
  // text size was different, or by an older build). Re-apply the compensated
  // zoom on every load so a stored level can never undo it.
  win.webContents.on('dom-ready', () => {
    if (!win.isDestroyed()) {
      win.webContents.setZoomFactor(getEffectiveZoomFactor(userZoomStep));
    }
  });

  // Handle Ctrl/Cmd+0, Ctrl/Cmd+=, Ctrl/Cmd+- relative to the compensated
  // base zoom so user zooming works consistently and Ctrl+0 doesn't revert to 1.0.
  const applyZoomStep = (step: number) => {
    userZoomStep = clampZoomStep(step);
    win.webContents.setZoomFactor(getEffectiveZoomFactor(userZoomStep));
    persistBounds();
  };
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) {
      return;
    }
    if (!input.shift && (input.key === '0' || input.code === 'Numpad0')) {
      event.preventDefault();
      applyZoomStep(0);
    } else if (
      input.key === '=' ||
      input.key === '+' ||
      input.code === 'Equal' ||
      input.code === 'NumpadAdd'
    ) {
      event.preventDefault();
      applyZoomStep(userZoomStep + 1);
    } else if (
      input.key === '-' ||
      input.code === 'Minus' ||
      input.code === 'NumpadSubtract'
    ) {
      event.preventDefault();
      applyZoomStep(userZoomStep - 1);
    }
  });

  mainWindow = win;
  attachVaultToWindow(win);
  rendererReady = false;
  // A reload restarts the renderer's session restore; queue files until it
  // asks for them again.
  win.webContents.on('did-start-loading', () => {
    if (mainWindow === win) rendererReady = false;
  });
  if (!isMac) {
    win.setMenuBarVisibility(false);
  }

  if (state.isMaximized) {
    win.maximize();
  }

  let saveTimer: NodeJS.Timeout | null = null;
  function persistBounds(): void {
    if (win.isDestroyed() || win.isMinimized()) return;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    saveWindowState({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized,
      zoomStep: userZoomStep
    });
  }
  const schedulePersist = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(persistBounds, 250);
  };

  win.on('resize', schedulePersist);
  win.on('move', schedulePersist);
  win.on('maximize', persistBounds);
  win.on('unmaximize', persistBounds);
  win.on('close', () => {
    if (saveTimer) clearTimeout(saveTimer);
    persistBounds();
  });
  win.on('focus', () => {
    if (!win.isDestroyed() && !win.webContents.isLoading()) {
      win.webContents.send('notepad:window-focused');
    }
  });
  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
      rendererReady = false;
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;
  if (devServerUrl) {
    void win.loadURL(devServerUrl);
  } else if (!app.isPackaged && process.env.NODE_ENV === 'development') {
    void win.loadURL('http://localhost:5174');
  } else if (!app.isPackaged) {
    void isLocalPortOpen(5174).then((running) => {
      if (win.isDestroyed()) return;
      if (running) {
        void win.loadURL('http://localhost:5174');
      } else {
        void win.loadFile(path.join(__dirname, '../../dist/index.html'));
      }
    });
  } else {
    void win.loadFile(path.join(__dirname, '../../dist/index.html'));
  }
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv, workingDirectory) => {
    const files = extractFilePathsFromArgv(argv, workingDirectory);
    if (files.length > 0) {
      openFilePathsInApp(files);
      return;
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    } else if (app.isReady()) {
      createWindow();
    }
  });
}

// GPU acceleration is off by default to save RAM: the GPU process drops from
// ~113 MB to ~25 MB (measured on Windows), and a text editor gains little from
// GPU drawing. Opt back in with `--enable-gpu` or MYNOTEPAD_ENABLE_GPU=1 if
// scrolling large files feels sluggish on a high-resolution display.
// Must run before the app is ready.
const gpuEnabled =
  process.argv.includes('--enable-gpu') || process.env.MYNOTEPAD_ENABLE_GPU === '1';
if (!gpuEnabled) {
  app.disableHardwareAcceleration();
}

// macOS Finder "Open With" / Dock drag-and-drop
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  // Before ready this only queues the file; the first window picks it up.
  openFilePathsInApp([canonicalPath(filePath)]);
});

if (process.platform === 'win32') {
  app.setAppUserModelId('com.venkat.mynotepad');
}

// Keep the window on the app's own page: links open in the system browser and
// a file dropped outside the drop zone can never replace the editor.
app.on('web-contents-created', (_event, contents) => {
  const openExternally = (url: string) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
  };
  contents.setWindowOpenHandler(({ url }) => {
    openExternally(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (url === contents.getURL()) return;
    event.preventDefault();
    openExternally(url);
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
});

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;

  setupMacApplicationMenu();

  registerVault({
    getWindow: () => mainWindow,
    writeFileAtomic,
    userDataDir: app.getPath('userData')
  });
  app.on('will-quit', () => lockVault('system'));

  {
    const failures: Array<{ filePath: string; message: string }> = [];
    for (const filePath of extractFilePathsFromArgv(process.argv)) {
      const loaded = readForOpen(filePath, failures);
      if (loaded) pendingInitialFiles.push(loaded);
    }
    reportOpenFailures(failures);
  }

  // Called by the renderer after it has restored the session.
  ipcMain.handle('notepad:getInitialFiles', (e) => {
    if (mainWindow && e.sender === mainWindow.webContents) rendererReady = true;
    return pendingInitialFiles.splice(0, pendingInitialFiles.length);
  });

  ipcMain.handle('dialog:openFiles', async (e) => {
    const win = BrowserWindow.fromWebContents(e.sender) ?? mainWindow ?? undefined;
    const res = win
      ? await dialog.showOpenDialog(win, {
          properties: ['openFile', 'multiSelections'],
          title: 'Open File(s)'
        })
      : await dialog.showOpenDialog({
          properties: ['openFile', 'multiSelections'],
          title: 'Open File(s)'
        });
    if (res.canceled || res.filePaths.length === 0) return [];
    const failures: Array<{ filePath: string; message: string }> = [];
    const loaded = res.filePaths
      .map((p) => readForOpen(p, failures))
      .filter((f): f is LoadedFilePayload => f !== null);
    reportOpenFailures(failures);
    return loaded;
  });

  ipcMain.handle('file:read', (_e, filePath: string) => {
    return readLoadedFile(filePath);
  });

  ipcMain.handle('file:statMany', (_e, filePaths: string[]): FileStatInfo[] => {
    const unique = Array.from(new Set(filePaths.filter(Boolean)));
    return unique.map((filePath) => {
      try {
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
          return { filePath, exists: false, mtimeMs: 0, size: 0 };
        }
        return {
          filePath,
          exists: true,
          mtimeMs: stat.mtimeMs,
          size: stat.size
        };
      } catch {
        return { filePath, exists: false, mtimeMs: 0, size: 0 };
      }
    });
  });

  ipcMain.handle('watch:setPaths', (_e, filePaths: string[]) => {
    updateWatchedPaths(filePaths);
  });

  ipcMain.handle(
    'file:write',
    (_e, filePath: string, content: string, eol: LineEnding, encoding?: FileEncoding) => {
      markSelfWrite(filePath);
      const written = writeTextFile(filePath, applyEol(content, eol), encoding);
      const stat = fs.statSync(filePath);
      return {
        filePath,
        title: path.basename(filePath),
        language: detectLanguage(filePath),
        encoding: written,
        mtimeMs: stat.mtimeMs,
        size: stat.size
      };
    }
  );

  ipcMain.handle(
    'dialog:saveFile',
    async (
      e,
      defaultName: string,
      content: string,
      eol: LineEnding,
      encoding?: FileEncoding
    ) => {
      const win =
        BrowserWindow.fromWebContents(e.sender) ?? mainWindow ?? undefined;
      const res = win
        ? await dialog.showSaveDialog(win, {
            title: 'Save File As',
            defaultPath: defaultName
          })
        : await dialog.showSaveDialog({
            title: 'Save File As',
            defaultPath: defaultName
          });
      if (res.canceled || !res.filePath) return null;
      markSelfWrite(res.filePath);
      // Save As keeps the tab's encoding (UTF-8 for a new tab), not whatever
      // the overwritten file happened to use.
      const written = writeTextFile(res.filePath, applyEol(content, eol), encoding ?? 'utf8');
      const stat = fs.statSync(res.filePath);
      return {
        filePath: res.filePath,
        title: path.basename(res.filePath),
        language: detectLanguage(res.filePath),
        encoding: written,
        mtimeMs: stat.mtimeMs,
        size: stat.size
      };
    }
  );

  ipcMain.handle('session:load', () => {
    return loadSession();
  });

  ipcMain.handle('session:save', (_e, payload: SessionStatePayload) => {
    saveSession(payload);
  });

  // Synchronous variant for the renderer's beforeunload: the debounced save
  // may not have run yet when the window closes.
  ipcMain.on('session:saveSync', (e, payload: SessionStatePayload) => {
    saveSession(payload);
    e.returnValue = true;
  });

  ipcMain.handle('file:getDetails', (_e, filePath: string): FileDetailsPayload => {
    if (typeof filePath !== 'string' || !filePath) return { exists: false };
    try {
      const lst = fs.lstatSync(filePath);
      const st = fs.statSync(filePath);
      if (!st.isFile()) return { exists: false };
      let realPath: string | undefined;
      try {
        const real = fs.realpathSync.native(filePath);
        if (real !== filePath) realPath = real;
      } catch {
        // unresolved: leave out
      }
      let readOnly = (st.mode & 0o200) === 0;
      try {
        fs.accessSync(filePath, fs.constants.W_OK);
      } catch {
        readOnly = true;
      }
      return {
        exists: true,
        realPath,
        isSymlink: lst.isSymbolicLink(),
        size: st.size,
        createdMs: st.birthtimeMs || undefined,
        modifiedMs: st.mtimeMs,
        accessedMs: st.atimeMs,
        readOnly,
        note: /^\\/.test(filePath) ? 'Network location' : undefined
      };
    } catch {
      return { exists: false };
    }
  });

  ipcMain.handle('shell:revealInExplorer', (_e, targetPath: string) => {
    shell.showItemInFolder(targetPath);
  });

  ipcMain.handle(
    'theme:setSource',
    (_e, source: 'system' | 'light' | 'dark') => {
      nativeTheme.themeSource = source;
    }
  );

  ipcMain.handle('window:setTitle', (e, title: string) => {
    const win = BrowserWindow.fromWebContents(e.sender);
    win?.setTitle(title);
  });

  ipcMain.handle('fonts:getInstalledGoogleFonts', async () => {
    return getInstalledGoogleFonts();
  });

  ipcMain.handle('display:getTextScaleFactor', () => currentTextScaleFactor);

  if (process.platform === 'win32') {
    screen.on('display-metrics-changed', (_event, _display, changedMetrics) => {
      if (!changedMetrics.includes('scaleFactor')) return;
      const next = readWindowsTextScaleFactor();
      if (Math.abs(next - currentTextScaleFactor) <= 1e-4) return;
      currentTextScaleFactor = next;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.setZoomFactor(getEffectiveZoomFactor(userZoomStep));
        mainWindow.webContents.send('display:text-scale-changed', currentTextScaleFactor);
      }
    });
  }

  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('will-quit', () => {
  closeAllWatchers();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
