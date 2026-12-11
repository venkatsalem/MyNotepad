import React, { useMemo, useRef } from 'react';
import DOMPurify from 'dompurify';
import { Marked } from 'marked';
import { Columns2, Eye, X } from 'lucide-react';

export type MarkdownPreviewMode = 'off' | 'split' | 'preview';

interface MarkdownPreviewProps {
  text: string;
  title: string;
  mode: 'split' | 'preview';
  onChangeMode: (mode: MarkdownPreviewMode) => void;
}

function slugifyHeading(raw: string): string {
  return raw
    .toLowerCase()
    .trim()
    .replace(/<[^>]+>/g, '')
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-');
}

const md = new Marked({
  gfm: true,
  breaks: false
});

md.use({
  renderer: {
    heading({ tokens, depth }) {
      const html = this.parser.parseInline(tokens);
      const id = slugifyHeading(html);
      return `<h${depth}${id ? ` id="${id}"` : ''}>${html}</h${depth}>\n`;
    }
  }
});

export const MarkdownPreview: React.FC<MarkdownPreviewProps> = React.memo(
  function MarkdownPreview({ text, title, mode, onChangeMode }) {
    const bodyRef = useRef<HTMLDivElement | null>(null);

    const renderedHtml = useMemo(() => {
      if (!text.trim()) return '';
      const raw = md.parse(text, { async: false });
      return DOMPurify.sanitize(typeof raw === 'string' ? raw : '', {
        USE_PROFILES: { html: true }
      });
    }, [text]);

    const handleClick = (e: React.MouseEvent<HTMLDivElement>) => {
      const target = (e.target as HTMLElement | null)?.closest('a');
      if (!target) return;
      const href = target.getAttribute('href');
      if (!href) return;
      e.preventDefault();
      if (href.startsWith('#')) {
        const id = href.slice(1);
        const container = bodyRef.current;
        if (!container || !id) return;
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(id)
            : id.replace(/"/g, '\\"');
        const heading = container.querySelector(`[id="${escaped}"]`);
        heading?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
      if (/^(https?:|mailto:)/i.test(href)) {
        void window.myNotepad.openExternalUrl(href).catch(() => {});
      }
    };

    return (
      <div
        className={`markdown-preview-pane ${mode === 'preview' ? 'full' : 'split'}`}
      >
        <div className="markdown-preview-header">
          <span className="markdown-preview-title" title={`Preview — ${title}`}>
            Preview — {title}
          </span>
          <div className="markdown-preview-actions">
            <button
              type="button"
              className={`tool-btn ${mode === 'split' ? 'active' : ''}`}
              title="Split View (Editor + Preview)"
              onClick={() => onChangeMode('split')}
            >
              <Columns2 size={13} /> Split
            </button>
            <button
              type="button"
              className={`tool-btn ${mode === 'preview' ? 'active' : ''}`}
              title="Preview Only"
              onClick={() => onChangeMode('preview')}
            >
              <Eye size={13} /> Preview Only
            </button>
            <button
              type="button"
              className="tab-close-btn"
              title="Close Preview"
              onClick={() => onChangeMode('off')}
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div
          ref={bodyRef}
          className="markdown-preview-scroll"
          onClick={handleClick}
        >
          {renderedHtml ? (
            <div
              className="markdown-body"
              dangerouslySetInnerHTML={{ __html: renderedHtml }}
            />
          ) : (
            <div className="markdown-empty">
              Nothing to preview yet. Write some Markdown to see it rendered here.
            </div>
          )}
        </div>
      </div>
    );
  }
);
