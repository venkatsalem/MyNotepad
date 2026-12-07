import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  FileDetailsPayload,
  FileEncoding,
  FileStatInfo,
  LineEnding,
  LoadedFilePayload,
  SessionStatePayload,
  VaultEntryInput,
  VaultResult,
  VaultStatus
} from '../shared/types';

export interface SaveFileResult {
  filePath: string;
  title: string;
  language: string;
  encoding: FileEncoding;
  mtimeMs?: number;
  size?: number;
}

export interface MyNotepadApi {
  platform: NodeJS.Platform;
  getPathForFile: (file: File) => string;
  getInitialFiles: () => Promise<LoadedFilePayload[]>;
  openFilesDialog: () => Promise<LoadedFilePayload[]>;
  readFile: (filePath: string) => Promise<LoadedFilePayload>;
  statFiles: (filePaths: string[]) => Promise<FileStatInfo[]>;
  setWatchedPaths: (filePaths: string[]) => Promise<void>;
  writeFile: (
    filePath: string,
    content: string,
    eol: LineEnding,
    encoding?: FileEncoding
  ) => Promise<SaveFileResult>;
  saveFileDialog: (
    defaultName: string,
    content: string,
    eol: LineEnding,
    encoding?: FileEncoding
  ) => Promise<SaveFileResult | null>;
  loadSession: () => Promise<SessionStatePayload>;
  saveSession: (payload: SessionStatePayload) => Promise<void>;
  /** Blocking save for beforeunload, when an async save would not finish. */
  saveSessionSync: (payload: SessionStatePayload) => void;
  revealInExplorer: (targetPath: string) => Promise<void>;
  getFileDetails: (filePath: string) => Promise<FileDetailsPayload>;
  setThemeSource: (source: 'system' | 'light' | 'dark') => Promise<void>;
  setTitle: (title: string) => Promise<void>;
  getInstalledGoogleFonts: () => Promise<string[]>;
  getTextScaleFactor: () => Promise<number>;
  onTextScaleFactorChanged: (
    callback: (scale: number) => void
  ) => () => void;
  onOpenFileFromShell: (
    callback: (file: LoadedFilePayload) => void
  ) => () => void;
  onDiskFilesChanged: (
    callback: (filePaths: string[]) => void
  ) => () => void;
  onWindowFocused: (callback: () => void) => () => void;
  vault: {
    status: () => Promise<VaultStatus>;
    create: (masterPassword: string) => Promise<VaultResult>;
    unlock: (masterPassword: string) => Promise<VaultResult>;
    lock: () => Promise<void>;
    list: () => Promise<VaultResult>;
    add: (entry: VaultEntryInput) => Promise<VaultResult>;
    update: (id: string, entry: VaultEntryInput) => Promise<VaultResult>;
    remove: (id: string) => Promise<VaultResult>;
    changeMaster: (current: string, next: string) => Promise<VaultResult>;
    /** Copies to the clipboard; cleared after 30 s if still unchanged. */
    copySecret: (text: string) => Promise<void>;
    /** Reports activity so the idle auto-lock timer restarts. */
    touch: () => void;
    onLocked: (callback: (reason: string) => void) => () => void;
  };
}

const api: MyNotepadApi = {
  platform: process.platform,
  getPathForFile: (file) => webUtils.getPathForFile(file),
  getInitialFiles: () => ipcRenderer.invoke('notepad:getInitialFiles'),
  openFilesDialog: () => ipcRenderer.invoke('dialog:openFiles'),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  statFiles: (filePaths) => ipcRenderer.invoke('file:statMany', filePaths),
  setWatchedPaths: (filePaths) => ipcRenderer.invoke('watch:setPaths', filePaths),
  writeFile: (filePath, content, eol, encoding) =>
    ipcRenderer.invoke('file:write', filePath, content, eol, encoding),
  saveFileDialog: (defaultName, content, eol, encoding) =>
    ipcRenderer.invoke('dialog:saveFile', defaultName, content, eol, encoding),
  loadSession: () => ipcRenderer.invoke('session:load'),
  saveSession: (payload) => ipcRenderer.invoke('session:save', payload),
  saveSessionSync: (payload) => {
    ipcRenderer.sendSync('session:saveSync', payload);
  },
  revealInExplorer: (targetPath) =>
    ipcRenderer.invoke('shell:revealInExplorer', targetPath),
  getFileDetails: (filePath) => ipcRenderer.invoke('file:getDetails', filePath),
  setThemeSource: (source) => ipcRenderer.invoke('theme:setSource', source),
  setTitle: (title) => ipcRenderer.invoke('window:setTitle', title),
  getInstalledGoogleFonts: () =>
    ipcRenderer.invoke('fonts:getInstalledGoogleFonts'),
  getTextScaleFactor: () => ipcRenderer.invoke('display:getTextScaleFactor'),
  onTextScaleFactorChanged: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, scale: number) =>
      callback(scale);
    ipcRenderer.on('display:text-scale-changed', handler);
    return () => {
      ipcRenderer.removeListener('display:text-scale-changed', handler);
    };
  },
  onOpenFileFromShell: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, file: LoadedFilePayload) =>
      callback(file);
    ipcRenderer.on('notepad:open-file', handler);
    return () => {
      ipcRenderer.removeListener('notepad:open-file', handler);
    };
  },
  onDiskFilesChanged: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, filePaths: string[]) =>
      callback(filePaths);
    ipcRenderer.on('notepad:disk-files-changed', handler);
    return () => {
      ipcRenderer.removeListener('notepad:disk-files-changed', handler);
    };
  },
  onWindowFocused: (callback) => {
    const handler = () => callback();
    ipcRenderer.on('notepad:window-focused', handler);
    return () => {
      ipcRenderer.removeListener('notepad:window-focused', handler);
    };
  },
  vault: {
    status: () => ipcRenderer.invoke('vault:status'),
    create: (masterPassword) => ipcRenderer.invoke('vault:create', masterPassword),
    unlock: (masterPassword) => ipcRenderer.invoke('vault:unlock', masterPassword),
    lock: () => ipcRenderer.invoke('vault:lock'),
    list: () => ipcRenderer.invoke('vault:list'),
    add: (entry) => ipcRenderer.invoke('vault:add', entry),
    update: (id, entry) => ipcRenderer.invoke('vault:update', id, entry),
    remove: (id) => ipcRenderer.invoke('vault:delete', id),
    changeMaster: (current, next) => ipcRenderer.invoke('vault:changeMaster', current, next),
    copySecret: (text) => ipcRenderer.invoke('vault:copySecret', text),
    touch: () => ipcRenderer.send('vault:touch'),
    onLocked: (callback) => {
      const handler = (_e: Electron.IpcRendererEvent, reason: string) => callback(reason);
      ipcRenderer.on('vault:locked', handler);
      return () => {
        ipcRenderer.removeListener('vault:locked', handler);
      };
    }
  }
};

contextBridge.exposeInMainWorld('myNotepad', api);
