import { contextBridge, ipcRenderer, webUtils } from 'electron';
import {
  LineEnding,
  LoadedFilePayload,
  SessionStatePayload
} from '../shared/types';

export interface SaveFileResult {
  filePath: string;
  title: string;
  language: string;
}

export interface MyNotepadApi {
  platform: NodeJS.Platform;
  getPathForFile: (file: File) => string;
  getInitialFiles: () => Promise<LoadedFilePayload[]>;
  openFilesDialog: () => Promise<LoadedFilePayload[]>;
  readFile: (filePath: string) => Promise<LoadedFilePayload>;
  writeFile: (
    filePath: string,
    content: string,
    eol: LineEnding
  ) => Promise<SaveFileResult>;
  saveFileDialog: (
    defaultName: string,
    content: string,
    eol: LineEnding
  ) => Promise<SaveFileResult | null>;
  loadSession: () => Promise<SessionStatePayload>;
  saveSession: (payload: SessionStatePayload) => Promise<void>;
  revealInExplorer: (targetPath: string) => Promise<void>;
  setThemeSource: (source: 'system' | 'light' | 'dark') => Promise<void>;
  setTitle: (title: string) => Promise<void>;
  getInstalledGoogleFonts: () => Promise<string[]>;
  onOpenFileFromShell: (
    callback: (file: LoadedFilePayload) => void
  ) => () => void;
}

const api: MyNotepadApi = {
  platform: process.platform,
  getPathForFile: (file) => webUtils.getPathForFile(file),
  getInitialFiles: () => ipcRenderer.invoke('notepad:getInitialFiles'),
  openFilesDialog: () => ipcRenderer.invoke('dialog:openFiles'),
  readFile: (filePath) => ipcRenderer.invoke('file:read', filePath),
  writeFile: (filePath, content, eol) =>
    ipcRenderer.invoke('file:write', filePath, content, eol),
  saveFileDialog: (defaultName, content, eol) =>
    ipcRenderer.invoke('dialog:saveFile', defaultName, content, eol),
  loadSession: () => ipcRenderer.invoke('session:load'),
  saveSession: (payload) => ipcRenderer.invoke('session:save', payload),
  revealInExplorer: (targetPath) =>
    ipcRenderer.invoke('shell:revealInExplorer', targetPath),
  setThemeSource: (source) => ipcRenderer.invoke('theme:setSource', source),
  setTitle: (title) => ipcRenderer.invoke('window:setTitle', title),
  getInstalledGoogleFonts: () =>
    ipcRenderer.invoke('fonts:getInstalledGoogleFonts'),
  onOpenFileFromShell: (callback) => {
    const handler = (_e: Electron.IpcRendererEvent, file: LoadedFilePayload) =>
      callback(file);
    ipcRenderer.on('notepad:open-file', handler);
    return () => {
      ipcRenderer.removeListener('notepad:open-file', handler);
    };
  }
};

contextBridge.exposeInMainWorld('myNotepad', api);
