import { useRef, useState, type FormEvent } from 'react';
import { countWords } from '../concepts.js';
import type { Citation, Subject, TreeNode, VerificationStatus } from '../types.js';
import { MarkdownBody } from './MarkdownBody.js';

export interface ArticleCanvasProps {
  subject: Subject;
  node: TreeNode;
  canGenerate: boolean;
  nowMs: number;
  onJumpToNode: (nodeId: string) => void;
  onBranchConcept: (label: string) => void;
  onAskFollowUp: (question: string) => void;
  onReverify: () => void;
  onChangeWordCount?: (targetWordCount: number) => void;
  onRetry: () => void;
  onCancelWork: () => void;
  onOpenCitation: (citation: Citation) => void;
  onOpenCodeReference?: (reference: string) => void;
  onComposingChange?: (composing: boolean) => void;
}

const BADGE_MAP: Record<VerificationStatus, { label: string; className: string }> = {
  verified: { label: 'Verified', className: 'is-verified' },
  stale: { label: 'Stale', className: 'is-stale' },
  conceptual: { label: 'Conceptual', className: 'is-conceptual' },
  discrepancy_found: { label: 'Discrepancy Found', className: 'is-discrepancy' },
};

export function ArticleCanvas({
  subject,
  node,
  canGenerate,
  nowMs,
  onJumpToNode,
  onBranchConcept,
  onAskFollowUp,
  onReverify,
  onChangeWordCount,
  onRetry,
  onCancelWork,
  onOpenCitation,
  onOpenCodeReference,
  onComposingChange,
}: ArticleCanvasProps) {
  const followUpInputRef = useRef<HTMLInputElement>(null);
  const [hasFollowUp, setHasFollowUp] = useState(false);
  const [selectionPhrase, setSelectionPhrase] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [wordPickerOpen, setWordPickerOpen] = useState(false);
  const [customWords, setCustomWords] = useState('300');

  const isRoot = node.id === subject.rootNodeId;
  const children = node.childIds
    .map((id) => subject.nodes[id])
    .filter((n): n is TreeNode => Boolean(n));

  const badge = BADGE_MAP[node.verification.status];
  const words = countWords(node.bodyMarkdown);
  const isPending = node.status === 'queued' || node.status === 'researching' || node.status === 'verifying';
  const isSlow =
    (node.status === 'researching' || node.status === 'verifying') &&
    node.dispatchedAt !== undefined &&
    nowMs - Date.parse(node.dispatchedAt) >= 120_000;

  const handleSelectionCheck = () => {
    const sel = window.getSelection()?.toString().trim() ?? '';
    if (sel.length >= 2 && canGenerate) {
      setSelectionPhrase(sel);
    } else {
      setSelectionPhrase(null);
    }
  };

  const handleFollowUpSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = (followUpInputRef.current?.value ?? '').trim();
    if (!q || !canGenerate) return;
    onAskFollowUp(q);
    if (followUpInputRef.current) {
      followUpInputRef.current.value = '';
    }
    setHasFollowUp(false);
  };

  return (
    <main className="ce-main">
      {!canGenerate && (
        <div className="ce-capability-banner" role="status">
          Open Code Explorer in the side pane to ask new questions or re-verify.
        </div>
      )}

      <div className="ce-article-scroll">
        <div className="ce-article-header">
          <div className="ce-article-meta">
            <span className="ce-eyebrow">{isRoot ? 'ROOT CONCEPT' : 'SUB-CONCEPT'}</span>
            <button
              type="button"
              className="ce-word-count-btn"
              disabled={!canGenerate || isPending || node.status !== 'ready' || !onChangeWordCount}
              aria-expanded={wordPickerOpen}
              title="Click to adjust target word count (±15%)"
              onClick={() => {
                setCustomWords(String(node.targetWordCount ?? (words || 300)));
                setWordPickerOpen((v) => !v);
              }}
            >
              ~{words} words
            </button>
          </div>
          <div className="ce-header-actions">
            <span className={`ce-badge ${badge.className}`}>{badge.label}</span>
            <button
              type="button"
              className="ce-reverify-btn"
              disabled={!canGenerate || isPending}
              onClick={onReverify}
            >
              Re-verify
            </button>
          </div>
        </div>

        <h1 className="ce-article-title">{node.title}</h1>

        {wordPickerOpen && onChangeWordCount && (
          <div className="ce-word-picker" role="region" aria-label="Target word count">
            <div className="ce-word-presets">
              {[150, 300, 600, 1000].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className="ce-word-preset-btn"
                  onClick={() => {
                    setWordPickerOpen(false);
                    onChangeWordCount(preset);
                  }}
                >
                  {preset} words
                </button>
              ))}
            </div>
            <form
              className="ce-word-custom"
              onSubmit={(e) => {
                e.preventDefault();
                const parsed = Number.parseInt(customWords, 10);
                if (!Number.isFinite(parsed) || parsed < 50 || parsed > 5000) return;
                setWordPickerOpen(false);
                onChangeWordCount(parsed);
              }}
            >
              <label htmlFor="ce-custom-words" className="visually-hidden">
                Custom word count
              </label>
              <input
                id="ce-custom-words"
                type="number"
                min={50}
                max={5000}
                step={1}
                value={customWords}
                onChange={(e) => setCustomWords(e.target.value)}
              />
              <button type="submit">Apply (±15%)</button>
            </form>
          </div>
        )}

        {node.verification.status === 'discrepancy_found' && node.verification.discrepancySummary && (
          <div className="ce-discrepancy-banner" role="alert">
            <strong>Discrepancy Found:</strong> {node.verification.discrepancySummary}
          </div>
        )}

        {node.verification.status === 'stale' && node.verification.changedFiles.length > 0 && (
          <div className="ce-stale-banner" role="status">
            <strong>Stale Citations:</strong>{' '}
            {node.verification.changedFiles.map((f) => `${f.filePath} (${f.reason})`).join(', ')}
          </div>
        )}

        {isPending && (
          <div className="ce-pending-box" role="status">
            <span>
              {node.status === 'queued'
                ? 'Queued for background research…'
                : node.status === 'verifying'
                  ? 'Re-verifying claims against codebase…'
                  : 'Researching codebase…'}
            </span>
            {isSlow && (
              <div className="ce-slow-notice">
                <span>Taking longer than expected</span>
                <button type="button" onClick={onRetry}>
                  Retry
                </button>
                <button type="button" onClick={onCancelWork}>
                  Cancel
                </button>
              </div>
            )}
            {!isSlow && (
              <button type="button" onClick={onCancelWork}>
                Cancel
              </button>
            )}
          </div>
        )}

        {node.status === 'error' && (
          <div className="ce-error-box" role="alert">
            <span>Dispatch error: {node.errorMessage ?? 'Failed to start worker.'}</span>
            <button type="button" onClick={onRetry}>
              Retry
            </button>
            <button type="button" onClick={onCancelWork}>
              Cancel
            </button>
          </div>
        )}

        <div className="ce-hint-bar">{node.question || node.title}</div>

        {selectionPhrase && canGenerate && (
          <div className="ce-selection-popover">
            <button
              type="button"
              onClick={() => {
                onBranchConcept(selectionPhrase);
                setSelectionPhrase(null);
                window.getSelection()?.removeAllRanges();
              }}
            >
              Branch on selection
            </button>
          </div>
        )}

        <div
          className="ce-article-body"
          data-testid="article-body"
          onMouseUp={handleSelectionCheck}
          onKeyUp={handleSelectionCheck}
        >
          {node.bodyMarkdown ? (
            <MarkdownBody
              markdown={node.bodyMarkdown}
              childrenNodes={children}
              citations={node.citations}
              canGenerate={canGenerate}
              onJumpToNode={onJumpToNode}
              onBranchConcept={onBranchConcept}
              onOpenCitation={onOpenCitation}
              onOpenCodeReference={onOpenCodeReference}
            />
          ) : (
            <p className="ce-empty-body">Answer pending…</p>
          )}
        </div>

        <section className="ce-citations-section" aria-label="Verified Citations">
          <h2>Verified Citations</h2>
          {node.citations.length === 0 ? (
            <p className="ce-muted">No workspace file citations.</p>
          ) : (
            <div className="ce-citation-chips">
              {node.citations.map((c, idx) => (
                <button
                  key={`${c.filePath}:${c.startLine}:${idx}`}
                  type="button"
                  className="ce-citation-chip"
                  onClick={() => onOpenCitation(c)}
                >
                  {c.filePath}:{c.startLine}-{c.endLine}
                  {c.symbol ? ` (${c.symbol})` : ''}
                </button>
              ))}
            </div>
          )}

          {node.verification.notes && (
            <div className="ce-notes-drawer">
              <button
                type="button"
                className="ce-notes-toggle"
                aria-expanded={notesOpen}
                onClick={() => setNotesOpen((v) => !v)}
              >
                {notesOpen ? 'Hide verification notes' : 'Show verification notes'}
              </button>
              {notesOpen && <p className="ce-notes-body">{node.verification.notes}</p>}
            </div>
          )}
        </section>
      </div>

      <form className="ce-ask-bar" onSubmit={handleFollowUpSubmit}>
        <label htmlFor="ce-followup-input" className="visually-hidden">
          Ask a branch question
        </label>
        <input
          ref={followUpInputRef}
          id="ce-followup-input"
          type="text"
          defaultValue=""
          disabled={!canGenerate}
          placeholder={
            canGenerate
              ? 'Ask a follow-up question branching from this node…'
              : 'Open in side pane to ask questions'
          }
          onInput={(e) => setHasFollowUp(Boolean(e.currentTarget.value.trim()))}
          onCompositionStart={() => onComposingChange?.(true)}
          onCompositionEnd={(e) => {
            onComposingChange?.(false);
            setHasFollowUp(Boolean(e.currentTarget.value.trim()));
          }}
        />
        <button type="submit" disabled={!canGenerate || !hasFollowUp}>
          Ask Branch
        </button>
      </form>
    </main>
  );
}
