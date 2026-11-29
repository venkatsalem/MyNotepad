import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  nativeTheme,
  shell
} from 'electron';
import { execFile } from 'child_process';
import fs from 'fs';
import net from 'net';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);
import {
  EditorTab,
  LineEnding,
  LoadedFilePayload,
  SessionStatePayload
} from '../shared/types';
import { detectLanguage } from './language';

let mainWindow: BrowserWindow | null = null;
const pendingInitialFiles: LoadedFilePayload[] = [];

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
      return { width, height, x: parsed.x, y: parsed.y, isMaximized };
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

function detectEol(text: string): LineEnding {
  return text.includes('\r\n') ? 'CRLF' : 'LF';
}

const KNOWN_GOOGLE_EDITOR_FONTS = new Set([
  'anonymous pro',
  'azeret mono',
  'b612 mono',
  'chivo mono',
  'cousine',
  'cutive mono',
  'dm mono',
  'fira code',
  'fira mono',
  'fragment mono',
  'google sans',
  'google sans code',
  'google sans display',
  'google sans mono',
  'google sans text',
  'ibm plex mono',
  'inconsolata',
  'jetbrains mono',
  'kode mono',
  'm plus 1 code',
  'major mono display',
  'martian mono',
  'nanum gothic coding',
  'noto sans mono',
  'nova mono',
  'overpass mono',
  'oxygen mono',
  'pt mono',
  'recursive',
  'red hat mono',
  'roboto mono',
  'share tech mono',
  'silkscreen',
  'sono',
  'source code pro',
  'space mono',
  'spline sans mono',
  'syne mono',
  'ubuntu mono',
  'victor mono',
  'vt323',
  'xanh mono'
]);

const FONT_STYLE_SUFFIX_RE =
  /[\s-]+(?:Regular|Bold|Italic|Oblique|Variable|Light|ExtraLight|UltraLight|Thin|Medium|SemiBold|DemiBold|ExtraBold|UltraBold|Black|Heavy|Book|Roman|Condensed|Expanded)$/i;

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

let cachedInstalledGoogleFonts: string[] | null = null;

async function getInstalledGoogleFonts(): Promise<string[]> {
  if (cachedInstalledGoogleFonts) return cachedInstalledGoogleFonts;
  if (process.platform !== 'win32') {
    cachedInstalledGoogleFonts = [];
    return [];
  }

  const regKeys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
    'HKCU\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\Fonts'
  ];

  const found = new Map<string, string>();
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
  const raw = fs.readFileSync(targetPath, 'utf8');
  const content = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  return {
    filePath: targetPath,
    title: path.basename(targetPath),
    content,
    language: detectLanguage(targetPath),
    eol: detectEol(content)
  };
}

function extractFilePathsFromArgv(argv: string[]): string[] {
  const results: string[] = [];
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg || arg.startsWith('-') || arg === '.') continue;
    try {
      const resolved = path.resolve(arg);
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
    fs.writeFileSync(sessionPath, JSON.stringify(record, null, 2), 'utf8');
  } catch {
    // non-fatal
  }
}

function createWindow(): void {
  const state = loadWindowState();
  const iconPath = path.join(__dirname, '../../app.ico');
  const win = new BrowserWindow({
    width: state.width,
    height: state.height,
    x: state.x,
    y: state.y,
    minWidth: 560,
    minHeight: 400,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1e1f22' : '#f5f6f8',
    title: 'MyNotepad',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });

  mainWindow = win;
  win.setMenuBarVisibility(false);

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
  app.on('second-instance', (_event, argv) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      for (const filePath of extractFilePathsFromArgv(argv)) {
        try {
          mainWindow.webContents.send('notepad:open-file', readLoadedFile(filePath));
        } catch {
          // ignore unreadable file
        }
      }
    }
  });
}

app.setAppUserModelId('com.venkat.mynotepad');

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;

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

  ipcMain.handle(
    'file:write',
    (_e, filePath: string, content: string, eol: LineEnding) => {
      fs.writeFileSync(filePath, applyEol(content, eol), 'utf8');
      return {
        filePath,
        title: path.basename(filePath),
        language: detectLanguage(filePath)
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
      fs.writeFileSync(res.filePath, applyEol(content, eol), 'utf8');
      return {
        filePath: res.filePath,
        title: path.basename(res.filePath),
        language: detectLanguage(res.filePath)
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

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});
