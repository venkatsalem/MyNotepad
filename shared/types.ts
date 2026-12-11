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

/**
 * One restored tab. `content` is only sent for draft-backed tabs (unsaved or
 * untitled); clean file tabs are hydrated lazily so startup does not read every
 * open file from disk.
 */
export interface SessionTabMeta {
  id: string;
  title: string;
  filePath: string | null;
  language: string;
  eol: LineEnding;
  encoding?: FileEncoding;
  dirty: boolean;
  /** Text lives in the drafts folder and is loaded on first activation. */
  hasDraft?: boolean;
  content?: string;
  mtimeMs?: number;
  size?: number;
}

export interface SessionLoadPayload {
  activeTabId: string | null;
  tabs: SessionTabMeta[];
}

/** Metadata-only session save payload (never carries document text). */
export interface SessionMetaPayload {
  activeTabId: string | null;
  tabs: SessionTabMeta[];
}

/** Renderer-side tab state. Document text lives in Monaco models, not here. */
export interface TabState {
  id: string;
  title: string;
  filePath: string | null;
  language: string;
  eol: LineEnding;
  encoding?: FileEncoding;
  dirty: boolean;
  /** False until the file text has been read into Monaco (lazy restore). */
  loaded: boolean;
  /** Dirty/untitled text still sits in the drafts folder, unread. */
  hasDraft?: boolean;
  mtimeMs?: number;
  size?: number;
  loadError?: string;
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
