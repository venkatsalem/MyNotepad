import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { getCurrentWebview } from '@tauri-apps/api/webview';
import { open, save } from '@tauri-apps/plugin-dialog';
import { openUrl } from '@tauri-apps/plugin-opener';

import type { MyNotepadApi, SaveFileResult } from '../../shared/api';
import type {
  FileDetailsPayload,
  FileEncoding,
  FileStatInfo,
  LineEnding,
  LoadedFilePayload,
  SessionLoadPayload,
  SessionMetaPayload,
  VaultEntryInput,
  VaultResult,
  VaultStatus,
} from '../../shared/types';

const ZOOM_STORAGE_KEY = 'mynotepad.zoom.v1';
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.5;
const ZOOM_STEP = 0.1;

function detectPlatform(): string {
  if (typeof navigator !== 'undefined') {
    const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
    const raw = `${nav.userAgentData?.platform ?? ''} ${nav.platform ?? ''} ${nav.userAgent ?? ''}`;
    if (/mac/i.test(raw)) return 'darwin';
    if (/win/i.test(raw)) return 'win32';
    if (/linux/i.test(raw)) return 'linux';
  }
  return 'win32';
}

function clampZoom(value: number): number {
  const rounded = Math.round(value * 100) / 100;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, rounded));
}

function loadSavedZoom(): number {
  try {
    const raw = window.localStorage.getItem(ZOOM_STORAGE_KEY);
    if (!raw) return 1.0;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? clampZoom(parsed) : 1.0;
  } catch {
    return 1.0;
  }
}

function safeListen<T>(eventName: string, handler: (payload: T) => void): () => void {
  let cancelled = false;
  let unlisten: UnlistenFn | null = null;
  void listen<T>(eventName, (event) => {
    if (!cancelled) {
      handler(event.payload);
    }
  }).then((fn) => {
    if (cancelled) {
      fn();
    } else {
      unlisten = fn;
    }
  });
  return () => {
    cancelled = true;
    if (unlisten) {
      unlisten();
      unlisten = null;
    }
  };
}

let zoomShortcutInstalled = false;

function installZoomShortcuts(): void {
  if (zoomShortcutInstalled) return;
  zoomShortcutInstalled = true;

  let currentZoom = loadSavedZoom();
  if (Math.abs(currentZoom - 1.0) > 0.001) {
    void invoke('set_zoom', { factor: currentZoom }).catch(() => {});
  }

  const applyZoom = (next: number) => {
    currentZoom = clampZoom(next);
    try {
      window.localStorage.setItem(ZOOM_STORAGE_KEY, String(currentZoom));
    } catch {
      // ignore storage errors
    }
    void invoke('set_zoom', { factor: currentZoom }).catch(() => {});
  };

  window.addEventListener(
    'keydown',
    (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === '=' || e.key === '+' || e.code === 'NumpadAdd') {
        e.preventDefault();
        applyZoom(currentZoom + ZOOM_STEP);
      } else if (e.key === '-' || e.key === '_' || e.code === 'NumpadSubtract') {
        e.preventDefault();
        applyZoom(currentZoom - ZOOM_STEP);
      } else if (e.key === '0' || e.code === 'Numpad0') {
        e.preventDefault();
        applyZoom(1.0);
      }
    },
    { capture: true }
  );
}

export function createTauriNotepadApi(): MyNotepadApi {
  const platform = detectPlatform();
  installZoomShortcuts();

  const shellOpenListeners = new Set<(file: LoadedFilePayload) => void>();
  let dragDropRegistered = false;

  const ensureDragDropHook = () => {
    if (dragDropRegistered) return;
    dragDropRegistered = true;
    void getCurrentWebview()
      .onDragDropEvent(async (event) => {
        if (event.payload.type !== 'drop' || event.payload.paths.length === 0) {
          return;
        }
        const loaded = await Promise.all(
          event.payload.paths.map((p) =>
            invoke<LoadedFilePayload>('read_file', { filePath: p }).catch(() => null)
          )
        );
        for (const file of loaded) {
          if (!file) continue;
          for (const cb of shellOpenListeners) {
            cb(file);
          }
        }
      })
      .catch(() => {});
  };

  ensureDragDropHook();

  return {
    platform,

    getPathForFile(file: File): string {
      return (file as File & { path?: string }).path ?? '';
    },

    getInitialFiles() {
      return invoke<LoadedFilePayload[]>('get_initial_files');
    },

    async openFilesDialog() {
      const selected = await open({ multiple: true });
      if (!selected) return [];
      const paths = Array.isArray(selected) ? selected : [selected];
      return Promise.all(
        paths.map((p) => invoke<LoadedFilePayload>('read_file', { filePath: p }))
      );
    },

    readFile(filePath: string) {
      return invoke<LoadedFilePayload>('read_file', { filePath });
    },

    readDraft(tabId: string) {
      return invoke<string>('read_draft', { tabId });
    },

    statFiles(filePaths: string[]) {
      return invoke<FileStatInfo[]>('stat_files', { filePaths });
    },

    setWatchedPaths(filePaths: string[]) {
      return invoke<void>('set_watched_paths', { filePaths });
    },

    writeFile(
      filePath: string,
      content: string,
      eol: LineEnding,
      encoding?: FileEncoding
    ) {
      return invoke<SaveFileResult>('write_file', {
        filePath,
        content,
        eol,
        encoding: encoding ?? 'utf8',
      });
    },

    async saveFileDialog(
      defaultName: string,
      content: string,
      eol: LineEnding,
      encoding?: FileEncoding
    ) {
      const chosen = await save({ defaultPath: defaultName });
      if (!chosen) return null;
      return invoke<SaveFileResult>('write_file', {
        filePath: chosen,
        content,
        eol,
        encoding: encoding ?? 'utf8',
      });
    },

    loadSession() {
      return invoke<SessionLoadPayload>('load_session');
    },

    saveSessionMeta(payload: SessionMetaPayload) {
      return invoke<void>('save_session_meta', { payload });
    },

    saveDraft(tabId: string, content: string) {
      return invoke<void>('save_draft', { tabId, content });
    },

    revealInExplorer(targetPath: string) {
      return invoke<void>('reveal_in_explorer', { targetPath });
    },

    openExternalUrl(url: string) {
      return openUrl(url);
    },

    getFileDetails(filePath: string) {
      return invoke<FileDetailsPayload>('get_file_details', { filePath });
    },

    setThemeSource(source: 'system' | 'light' | 'dark') {
      return invoke<void>('set_theme_source', { source });
    },

    setTitle(title: string) {
      return invoke<void>('set_title', { title });
    },

    getInstalledGoogleFonts() {
      return invoke<string[]>('get_installed_google_fonts');
    },

    getTextScaleFactor() {
      return invoke<number>('get_text_scale_factor');
    },

    onTextScaleFactorChanged(callback: (scale: number) => void) {
      return safeListen<number>('text-scale-factor-changed', callback);
    },

    onOpenFileFromShell(callback: (file: LoadedFilePayload) => void) {
      shellOpenListeners.add(callback);
      const unlistenEvent = safeListen<LoadedFilePayload>('open-file-from-shell', callback);
      return () => {
        shellOpenListeners.delete(callback);
        unlistenEvent();
      };
    },

    onDiskFilesChanged(callback: (filePaths: string[]) => void) {
      return safeListen<string[]>('disk-files-changed', callback);
    },

    onWindowFocused(callback: () => void) {
      return safeListen<void>('window-focused', () => callback());
    },

    vault: {
      status() {
        return invoke<VaultStatus>('vault_status');
      },
      create(masterPassword: string) {
        return invoke<VaultResult>('vault_create', { masterPassword });
      },
      unlock(masterPassword: string) {
        return invoke<VaultResult>('vault_unlock', { masterPassword });
      },
      lock() {
        return invoke<void>('vault_lock');
      },
      list() {
        return invoke<VaultResult>('vault_list');
      },
      add(entry: VaultEntryInput) {
        return invoke<VaultResult>('vault_add', { entry });
      },
      update(id: string, entry: VaultEntryInput) {
        return invoke<VaultResult>('vault_update', { id, entry });
      },
      remove(id: string) {
        return invoke<VaultResult>('vault_remove', { id });
      },
      changeMaster(current: string, next: string) {
        return invoke<VaultResult>('vault_change_master', { current, next });
      },
      copySecret(text: string) {
        return invoke<void>('vault_copy_secret', { text });
      },
      touch() {
        void invoke<void>('vault_touch').catch(() => {});
      },
      onLocked(callback: (reason: string) => void) {
        return safeListen<string>('vault-locked', callback);
      },
    },
  };
}
