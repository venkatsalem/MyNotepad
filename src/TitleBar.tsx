import React, { useEffect, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { Copy, Minus, NotebookPen, Square, X } from 'lucide-react';

interface TitleBarProps {
  title: string;
  filePath: string | null;
  dirty: boolean;
}

/**
 * Replaces the system title bar on Windows so it can match the app chrome
 * (44px, same as SiteSangam). macOS and Linux keep their native title bar.
 */
export const TitleBar: React.FC<TitleBarProps> = ({ title, filePath, dirty }) => {
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    const win = getCurrentWindow();
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const sync = () => {
      void win
        .isMaximized()
        .then((value) => {
          if (!cancelled) setMaximized(value);
        })
        .catch(() => {});
    };
    sync();
    void win
      .onResized(sync)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);

  const window = () => getCurrentWindow();
  const showDocument = Boolean(title) && title !== 'MyNotepad';

  return (
    <header className="title-bar" data-tauri-drag-region>
      <div className="title-bar-title" data-tauri-drag-region>
        <NotebookPen size={17} strokeWidth={1.8} />
        <span className="title-bar-app">MyNotepad</span>
        {showDocument && (
          <>
            <span className="title-bar-sep">·</span>
            <span className="title-bar-doc" title={filePath ?? title}>
              {title}
            </span>
          </>
        )}
        {dirty && <span className="title-bar-dirty" title="Unsaved changes" />}
      </div>
      <div className="title-bar-controls">
        <button
          type="button"
          aria-label="Minimize"
          title="Minimize"
          onClick={() => void window().minimize()}
        >
          <Minus size={16} strokeWidth={1.6} />
        </button>
        <button
          type="button"
          aria-label={maximized ? 'Restore' : 'Maximize'}
          title={maximized ? 'Restore' : 'Maximize'}
          onClick={() => void window().toggleMaximize()}
        >
          {maximized ? (
            <Copy size={13} strokeWidth={1.6} />
          ) : (
            <Square size={13} strokeWidth={1.6} />
          )}
        </button>
        <button
          type="button"
          className="close"
          aria-label="Close"
          title="Close"
          onClick={() => void window().close()}
        >
          <X size={17} strokeWidth={1.6} />
        </button>
      </div>
    </header>
  );
};
