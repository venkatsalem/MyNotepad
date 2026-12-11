/**
 * Tiny external store for the status bar. The editor publishes cursor/selection
 * and document stats here, so typing never re-renders the whole application.
 */
export interface EditorStatus {
  line: number;
  column: number;
  selected: number;
  lines: number;
  chars: number;
}

const EMPTY: EditorStatus = {
  line: 1,
  column: 1,
  selected: 0,
  lines: 1,
  chars: 0
};

let current: EditorStatus = EMPTY;
const listeners = new Set<() => void>();

export function getEditorStatus(): EditorStatus {
  return current;
}

export function subscribeEditorStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function publishEditorStatus(next: EditorStatus): void {
  if (
    current.line === next.line &&
    current.column === next.column &&
    current.selected === next.selected &&
    current.lines === next.lines &&
    current.chars === next.chars
  ) {
    return;
  }
  current = next;
  for (const listener of listeners) listener();
}

export function resetEditorStatus(): void {
  publishEditorStatus(EMPTY);
}
