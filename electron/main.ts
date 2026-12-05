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
import { execFile } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
import {
  EditorTab,
  FileStatInfo,
  LineEnding,
  LoadedFilePayload,
  SessionStatePayload
} from '../shared/types';
import { detectLanguage } from './language';

let mainWindow: BrowserWindow | null = null;
const pendingInitialFiles: LoadedFilePayload[] = [];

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
        return { width, height, x: Math.round(x), y: Math.round(y), isMaximized };
      }
    }
    return { width, height, isMaximized };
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
 * they were read with, so a UTF-8 BOM or UTF-16 file (common on Windows,
 * e.g. regedit exports) is not silently converted or corrupted on save.
 */
type FileEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be';

function detectEncoding(buf: Buffer): FileEncoding {
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return 'utf8bom';
  }
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) return 'utf16le';
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) return 'utf16be';
  return 'utf8';
}

function decodeText(buf: Buffer, encoding: FileEncoding): string {
  switch (encoding) {
    case 'utf8bom':
      return buf.subarray(3).toString('utf8');
    case 'utf16le':
      return buf.subarray(2).toString('utf16le');
    case 'utf16be': {
      const body = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
      return body.swap16().toString('utf16le');
    }
    default:
      return buf.toString('utf8');
  }
}

function encodeText(text: string, encoding: FileEncoding): Buffer {
  switch (encoding) {
    case 'utf8bom':
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text, 'utf8')]);
    case 'utf16le':
      return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]);
    case 'utf16be':
      return Buffer.concat([
        Buffer.from([0xfe, 0xff]),
        Buffer.from(text, 'utf16le').swap16()
      ]);
    default:
      return Buffer.from(text, 'utf8');
  }
}

/** Encoding of a file already on disk (by its BOM), or UTF-8 for a new file. */
function existingFileEncoding(filePath: string): FileEncoding {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, 'r');
    const head = Buffer.alloc(3);
    const read = fs.readSync(fd, head, 0, 3, 0);
    return detectEncoding(head.subarray(0, read));
  } catch {
    return 'utf8';
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

function writeTextFile(filePath: string, text: string): void {
  // Written in place (not temp+rename) so file permissions, ownership and
  // hard links of the user's file are preserved.
  fs.writeFileSync(filePath, encodeText(text, existingFileEncoding(filePath)));
}

/** Write app-owned state via temp file + rename so a crash cannot truncate it. */
function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, content, 'utf8');
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Windows can refuse the rename while the target is briefly locked.
    fs.writeFileSync(filePath, content, 'utf8');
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

function readLoadedFile(targetPath: string): LoadedFilePayload {
  const stat = fs.statSync(targetPath);
  const buf = fs.readFileSync(targetPath);
  const content = decodeText(buf, detectEncoding(buf));
  return {
    filePath: targetPath,
    title: path.basename(targetPath),
    content,
    language: detectLanguage(targetPath),
    eol: detectEol(content),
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
      const resolved = path.resolve(workingDirectory, arg);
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

function loadSession(): SessionStatePayload {
  const { sessionPath, draftsDir } = getUserDataPaths();
  if (!fs.existsSync(sessionPath)) {
    const legacy = loadLegacySession();
    if (legacy) return legacy;
    return { activeTabId: null, tabs: [] };
  }

  try {
    const raw = fs.readFileSync(sessionPath, 'utf8');
    const parsed = JSON.parse(raw) as PersistedSessionRecord;
    const tabs: EditorTab[] = [];

    for (const entry of parsed.tabs ?? []) {
      const draftPath = entry.draftFile
        ? path.join(draftsDir, entry.draftFile)
        : null;

      if (draftPath && fs.existsSync(draftPath)) {
        const content = fs.readFileSync(draftPath, 'utf8');
        tabs.push({
          id: entry.id,
          title: entry.title,
          filePath: entry.filePath,
          content,
          language: entry.language || 'plaintext',
          eol: entry.eol || detectEol(content),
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
          dirty: false
        });
      }
    }

    return {
      activeTabId: parsed.activeTabId ?? tabs[0]?.id ?? null,
      tabs
    };
  } catch {
    return { activeTabId: null, tabs: [] };
  }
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
        fs.writeFileSync(
          path.join(draftsDir, draftFile),
          tab.content,
          'utf8'
        );
      }
      persistedTabs.push({
        id: tab.id,
        title: tab.title,
        filePath: tab.filePath,
        draftFile,
        language: tab.language,
        eol: tab.eol,
        dirty: tab.dirty
      });
    }

    for (const existing of fs.readdirSync(draftsDir)) {
      if (!keepDrafts.has(existing)) {
        try {
          fs.unlinkSync(path.join(draftsDir, existing));
        } catch {
          // ignore
        }
      }
    }

    const record: PersistedSessionRecord = {
      activeTabId: payload.activeTabId,
      tabs: persistedTabs
    };
    writeFileAtomic(sessionPath, JSON.stringify(record, null, 2));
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

function openFilePathInApp(filePath: string): void {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return;
    const loaded = readLoadedFile(filePath);
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.webContents.isLoading()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      mainWindow.webContents.send('notepad:open-file', loaded);
    } else {
      pendingInitialFiles.push(loaded);
    }
  } catch {
    // ignore unreadable file
  }
}

function createWindow(): void {
  const state = loadWindowState();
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
      sandbox: true
    }
  });

  mainWindow = win;
  if (!isMac) {
    win.setMenuBarVisibility(false);
  }

  if (state.isMaximized) {
    win.maximize();
  }

  let saveTimer: NodeJS.Timeout | null = null;
  const persistBounds = () => {
    if (win.isDestroyed() || win.isMinimized()) return;
    const isMaximized = win.isMaximized();
    const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
    saveWindowState({
      width: bounds.width,
      height: bounds.height,
      x: bounds.x,
      y: bounds.y,
      isMaximized
    });
  };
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
    if (mainWindow === win) mainWindow = null;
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
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      for (const filePath of extractFilePathsFromArgv(argv, workingDirectory)) {
        openFilePathInApp(filePath);
      }
    }
  });
}

// macOS Finder "Open With" / Dock drag-and-drop
app.on('open-file', (event, filePath) => {
  event.preventDefault();
  openFilePathInApp(filePath);
  if (app.isReady() && BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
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

  for (const filePath of extractFilePathsFromArgv(process.argv)) {
    try {
      pendingInitialFiles.push(readLoadedFile(filePath));
    } catch {
      // ignore
    }
  }

  ipcMain.handle('notepad:getInitialFiles', () => {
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
    const loaded: LoadedFilePayload[] = [];
    for (const p of res.filePaths) {
      try {
        loaded.push(readLoadedFile(p));
      } catch {
        // skip unreadable
      }
    }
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
    (_e, filePath: string, content: string, eol: LineEnding) => {
      markSelfWrite(filePath);
      writeTextFile(filePath, applyEol(content, eol));
      const stat = fs.statSync(filePath);
      return {
        filePath,
        title: path.basename(filePath),
        language: detectLanguage(filePath),
        mtimeMs: stat.mtimeMs,
        size: stat.size
      };
    }
  );

  ipcMain.handle(
    'dialog:saveFile',
    async (e, defaultName: string, content: string, eol: LineEnding) => {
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
      writeTextFile(res.filePath, applyEol(content, eol));
      const stat = fs.statSync(res.filePath);
      return {
        filePath: res.filePath,
        title: path.basename(res.filePath),
        language: detectLanguage(res.filePath),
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
