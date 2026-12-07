export type ThemePreference = 'system' | 'light' | 'dark';
export type UiStyle = 'modern' | 'classic';
export type TabAlignment = 'left' | 'center' | 'right';
export type LineEnding = 'CRLF' | 'LF';
/** On-disk text encoding; files are saved back in the encoding they were read in. */
export type FileEncoding = 'utf8' | 'utf8bom' | 'utf16le' | 'utf16be' | 'windows1252';

export interface EditorTab {
  id: string;
  title: string;
  filePath: string | null;
  content: string;
  language: string;
  eol: LineEnding;
  /** Absent for new tabs and sessions saved by older versions: UTF-8. */
  encoding?: FileEncoding;
  dirty: boolean;
}

export interface LoadedFilePayload {
  filePath: string;
  title: string;
  content: string;
  language: string;
  eol: LineEnding;
  encoding: FileEncoding;
  mtimeMs?: number;
  size?: number;
}

export interface FileStatInfo {
  filePath: string;
  exists: boolean;
  mtimeMs: number;
  size: number;
}

export interface SessionStatePayload {
  activeTabId: string | null;
  tabs: EditorTab[];
}

/** Read-only facts about a file on disk, for the File Details popup. */
export interface FileDetailsPayload {
  exists: boolean;
  /** Real path when the opened path is a symlink / differs in spelling. */
  realPath?: string;
  isSymlink?: boolean;
  size?: number;
  createdMs?: number;
  modifiedMs?: number;
  accessedMs?: number;
  readOnly?: boolean;
  /** Free-form note such as "Network location". */
  note?: string;
}

/** One password-vault entry, decrypted. Only ever lives in memory while unlocked. */
export interface VaultEntry {
  id: string;
  title: string;
  password: string;
  notes: string;
  createdMs: number;
  updatedMs: number;
}

/** Fields the user edits; id and timestamps are set by the main process. */
export interface VaultEntryInput {
  title: string;
  password: string;
  notes: string;
}

export interface VaultStatus {
  /** A vault file exists on disk. */
  exists: boolean;
  /** The main process currently holds the key. */
  unlocked: boolean;
  /** Minutes without vault activity before it locks itself. */
  autoLockMinutes: number;
}

export type VaultResult =
  | { ok: true; entries: VaultEntry[] }
  | { ok: false; error: string };
