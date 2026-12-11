import React, { useSyncExternalStore } from 'react';
import { Info } from 'lucide-react';
import type { TabState } from '../shared/types';
import {
  getEditorStatus,
  subscribeEditorStatus
} from './editor/editorStatus';
import { encodingLabel } from './lib/encoding';
import { AVAILABLE_LANGUAGES } from '../shared/languages';

interface StatusBarProps {
  activeTab: TabState | null;
  altLabel: string;
  onToggleEol: () => void;
  onOpenDetails: () => void;
  onChangeLanguage: (language: string) => void;
}

export const StatusBar = React.memo(function StatusBar({
  activeTab,
  altLabel,
  onToggleEol,
  onOpenDetails,
  onChangeLanguage
}: StatusBarProps) {
  const status = useSyncExternalStore(subscribeEditorStatus, getEditorStatus);

  return (
    <div className="status-bar">
      <div className="status-group">
        <span>
          Ln {status.line}, Col {status.column}
          {status.selected > 0 ? ` (${status.selected} selected)` : ''}
        </span>
        <span>·</span>
        <span>
          {status.lines.toLocaleString()} lines, {status.chars.toLocaleString()} chars
        </span>
        {activeTab?.filePath && (
          <>
            <span>·</span>
            <span className="status-path" title={activeTab.filePath}>
              {activeTab.filePath}
            </span>
          </>
        )}
      </div>

      <div className="status-group">
        {activeTab && (
          <>
            <button
              type="button"
              className="status-pill-btn"
              title="Click to toggle line ending (CRLF / LF)"
              onClick={onToggleEol}
            >
              {activeTab.eol}
            </button>
            <span title="File encoding. Files are saved back in the encoding they were opened with.">
              {encodingLabel(activeTab.encoding)}
            </span>
            <button
              type="button"
              className="status-pill-btn"
              title={`File details (${altLabel}Enter)`}
              onClick={onOpenDetails}
            >
              <Info size={12} />
            </button>
            <select
              className="status-select"
              value={activeTab.language}
              title="Syntax Language"
              onChange={(e) => onChangeLanguage(e.target.value)}
            >
              {!AVAILABLE_LANGUAGES.some((l) => l.id === activeTab.language) && (
                <option value={activeTab.language}>{activeTab.language}</option>
              )}
              {AVAILABLE_LANGUAGES.map((l) => (
                <option key={l.id} value={l.id}>
                  {l.label}
                </option>
              ))}
            </select>
          </>
        )}
      </div>
    </div>
  );
});
