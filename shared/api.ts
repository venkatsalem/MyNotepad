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
} from "./types";

export interface SaveFileResult {
  filePath: string;
  title: string;
  language: string;
  encoding: FileEncoding;
  mtimeMs?: number;
  size?: number;
}

export interface MyNotepadApi {
  platform: string;
  getPathForFile: (file: File) => string;
  getInitialFiles: () => Promise<LoadedFilePayload[]>;
  openFilesDialog: () => Promise<LoadedFilePayload[]>;
  readFile: (filePath: string) => Promise<LoadedFilePayload>;
  readDraft: (tabId: string) => Promise<string>;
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
  loadSession: () => Promise<SessionLoadPayload>;
  saveSessionMeta: (payload: SessionMetaPayload) => Promise<void>;
  saveDraft: (tabId: string, content: string) => Promise<void>;
  revealInExplorer: (targetPath: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  getFileDetails: (filePath: string) => Promise<FileDetailsPayload>;
  setThemeSource: (source: "system" | "light" | "dark") => Promise<void>;
  setTitle: (title: string) => Promise<void>;
  getInstalledGoogleFonts: () => Promise<string[]>;
  getTextScaleFactor: () => Promise<number>;
  onTextScaleFactorChanged: (callback: (scale: number) => void) => () => void;
  onOpenFileFromShell: (callback: (file: LoadedFilePayload) => void) => () => void;
  onDiskFilesChanged: (callback: (filePaths: string[]) => void) => () => void;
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
    copySecret: (text: string) => Promise<void>;
    touch: () => void;
    onLocked: (callback: (reason: string) => void) => () => void;
  };
}
