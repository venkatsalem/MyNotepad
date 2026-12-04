export type ThemePreference = 'system' | 'light' | 'dark';
export type UiStyle = 'modern' | 'classic';
export type TabAlignment = 'left' | 'center' | 'right';
export type LineEnding = 'CRLF' | 'LF';

export interface EditorTab {
  id: string;
  title: string;
  filePath: string | null;
  content: string;
  language: string;
  eol: LineEnding;
  dirty: boolean;
}

export interface LoadedFilePayload {
  filePath: string;
  title: string;
  content: string;
  language: string;
  eol: LineEnding;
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
