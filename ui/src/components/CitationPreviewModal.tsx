import { useEffect, useRef } from 'react';
import { tokenizeCodeLine } from '../syntaxHighlight.js';
import type { Citation, CitationSnippet } from '../types.js';

export interface CitationPreviewModalProps {
  citation: Citation | null;
  snippet: CitationSnippet | null;
  loading: boolean;
  error: string | null;
  onClose: () => void;
  onOpenFullFile: (citation: Citation) => void;
}

export function CitationPreviewModal({
  citation,
  snippet,
  loading,
  error,
  onClose,
  onOpenFullFile,
}: CitationPreviewModalProps) {
  const firstHighlightedRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (snippet && firstHighlightedRef.current?.scrollIntoView) {
      firstHighlightedRef.current.scrollIntoView({ block: 'center' });
    }
  }, [snippet]);

  if (!citation) return null;

  let attachedFirstRef = false;

  return (
    <div className="ce-citation-overlay" role="dialog" aria-modal="true" aria-label="Citation Preview">
      <div className="ce-citation-modal">
        <header className="ce-citation-modal-header">
          <div className="ce-citation-modal-title">
            <code>
              {citation.filePath}:{citation.startLine}-{citation.endLine}
            </code>
            {citation.symbol && <span className="ce-citation-modal-symbol">({citation.symbol})</span>}
          </div>
          <div className="ce-citation-modal-actions">
            <button
              type="button"
              className="ce-primary-btn"
              onClick={() => onOpenFullFile(citation)}
            >
              Open full file
            </button>
            <button type="button" onClick={onClose}>
              Close
            </button>
          </div>
        </header>

        <div className="ce-citation-code-scroll">
          {loading && <p className="ce-muted">Loading snippet…</p>}
          {error && <p className="ce-inline-error">{error}</p>}
          {snippet && (
            <div className="ce-citation-code" role="region" aria-label="Cited code lines">
              {snippet.lines.map((line) => {
                const shouldAttach = line.highlighted && !attachedFirstRef;
                if (shouldAttach) attachedFirstRef = true;
                return (
                  <div
                    key={line.lineNumber}
                    ref={shouldAttach ? firstHighlightedRef : undefined}
                    className={`ce-code-line${line.highlighted ? ' is-highlighted' : ''}`}
                    data-highlighted={line.highlighted ? 'true' : 'false'}
                  >
                    <span className="ce-code-gutter">{line.lineNumber}</span>
                    <span className="ce-code-text">
                      {line.text
                        ? tokenizeCodeLine(line.text, citation.filePath).map((tok, idx) =>
                            tok.kind === 'plain' ? (
                              tok.text
                            ) : (
                              <span key={idx} className={`ce-tok-${tok.kind}`}>
                                {tok.text}
                              </span>
                            ),
                          )
                        : ' '}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
