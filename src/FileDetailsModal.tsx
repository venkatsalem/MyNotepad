import React, { useEffect, useMemo, useState } from 'react';
import { Copy, FolderOpen, Info, X } from 'lucide-react';
import type { FileDetailsPayload, TabState } from '../shared/types';
import { encodingLabel } from './lib/encoding';

function formatBytes(n: number): string {
  if (n < 1024) return `${n.toLocaleString()} bytes`;
  const units = ['KB', 'MB', 'GB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v < 10 ? 2 : 1)} ${units[i]} (${n.toLocaleString()} bytes)`;
}

const when = (ms?: number): string | undefined =>
  ms ? new Date(ms).toLocaleString() : undefined;

interface FileDetailsModalProps {
  tab: TabState;
  text: string;
  revealLabel: string;
  onReveal: (filePath: string) => void;
  onClose: () => void;
}

export const FileDetailsModal: React.FC<FileDetailsModalProps> = ({
  tab,
  text,
  revealLabel,
  onReveal,
  onClose
}) => {
  const [disk, setDisk] = useState<FileDetailsPayload | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    if (!tab.filePath) {
      setDisk({ exists: false });
      return;
    }
    window.myNotepad
      .getFileDetails(tab.filePath)
      .then((d) => {
        if (!cancelled) setDisk(d);
      })
      .catch(() => {
        if (!cancelled) setDisk({ exists: false });
      });
    return () => {
      cancelled = true;
    };
  }, [tab.filePath]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  // Single zero-allocation pass over the text (no split()/match() arrays).
  const stats = useMemo(() => {
    let lines = 1;
    let words = 0;
    let inWord = false;
    for (let i = 0; i < text.length; i += 1) {
      const code = text.charCodeAt(i);
      if (code === 10 || (code === 13 && text.charCodeAt(i + 1) !== 10)) {
        lines += 1;
        inWord = false;
        continue;
      }
      const isSpace =
        code === 32 || code === 9 || code === 10 || code === 13 || code === 11 || code === 12;
      if (isSpace) {
        inWord = false;
      } else if (!inWord) {
        inWord = true;
        words += 1;
      }
    }
    return { lines, chars: text.length, words };
  }, [text]);

  const copy = (value: string) => {
    void navigator.clipboard.writeText(value);
    setCopied(value);
    window.setTimeout(() => setCopied((c) => (c === value ? null : c)), 1200);
  };

  const Row = ({ label, value, note }: { label: string; value?: string; note?: string }) => (
    <div className="file-info-row">
      <span className="file-info-label">{label}</span>
      <span className="file-info-value" title={value}>
        {value ?? <em className="file-info-muted">—</em>}
        {note && <span className="file-info-muted"> {note}</span>}
      </span>
      {value ? (
        <button
          type="button"
          className="tool-btn file-info-copy"
          title={copied === value ? 'Copied' : 'Copy'}
          onClick={() => copy(value)}
        >
          <Copy size={12} />
        </button>
      ) : (
        <span />
      )}
    </div>
  );

  const folder = tab.filePath ? tab.filePath.replace(/[\\/][^\\/]*$/, '') : undefined;
  const onDisk = disk?.exists === true;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div className="modal-card file-info-modal" onClick={(e) => e.stopPropagation()}>
        <div className="modal-title file-info-title">
          <Info size={16} />
          <span>File details — {tab.title}</span>
          <button className="tool-btn" style={{ marginLeft: 'auto' }} title="Close (Esc)" onClick={onClose}>
            <X size={14} />
          </button>
        </div>

        <div className="file-info-body">
          {!tab.filePath ? (
            <div className="file-info-muted" style={{ padding: '4px 0 8px' }}>
              This tab has not been saved to a file yet. Its text is kept as a draft and restored next
              time MyNotepad opens.
            </div>
          ) : disk === null ? (
            <div className="file-info-muted">Reading file…</div>
          ) : (
            <>
              <h4>Location</h4>
              <Row label="Name" value={tab.title} />
              <Row label="Full path" value={tab.filePath} />
              <Row label="Folder" value={folder} />
              {disk.realPath && <Row label="Resolves to" value={disk.realPath} note={disk.isSymlink ? '(symbolic link)' : undefined} />}
              {disk.note && <Row label="Location type" value={disk.note} />}
              {!onDisk && (
                <div className="file-info-warn">This file no longer exists on disk (moved or deleted).</div>
              )}
              {onDisk && (
                <>
                  <h4>On disk</h4>
                  <Row label="Size" value={disk.size !== undefined ? formatBytes(disk.size) : undefined} />
                  <Row label="Created" value={when(disk.createdMs)} />
                  <Row label="Modified" value={when(disk.modifiedMs)} />
                  <Row label="Last accessed" value={when(disk.accessedMs)} />
                  <Row label="Read-only" value={disk.readOnly ? 'yes — saving will fail' : 'no'} />
                </>
              )}
            </>
          )}

          <h4>Content</h4>
          <Row label="Encoding" value={encodingLabel(tab.encoding)} />
          <Row label="Line endings" value={tab.eol === 'CRLF' ? 'CRLF (Windows)' : 'LF (Unix/macOS)'} />
          <Row label="Language" value={tab.language} />
          <Row label="Lines" value={stats.lines.toLocaleString()} />
          <Row label="Words" value={stats.words.toLocaleString()} />
          <Row label="Characters" value={stats.chars.toLocaleString()} />
          <Row label="Unsaved changes" value={tab.dirty ? 'yes' : 'no'} />
        </div>

        <div className="modal-actions">
          {tab.filePath && onDisk && (
            <button className="btn" onClick={() => onReveal(tab.filePath!)}>
              <FolderOpen size={13} /> {revealLabel}
            </button>
          )}
          <button className="btn btn-primary" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
};
