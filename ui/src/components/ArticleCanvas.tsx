import { useState, type FormEvent } from 'react';
import { countWords, parseConceptSegments } from '../concepts.js';
import type { Citation, Subject, TreeNode, VerificationStatus } from '../types.js';

export interface ArticleCanvasProps {
  subject: Subject;
  node: TreeNode;
  canGenerate: boolean;
  nowMs: number;
  onJumpToNode: (nodeId: string) => void;
  onBranchConcept: (label: string) => void;
  onAskFollowUp: (question: string) => void;
  onReverify: () => void;
  onRetry: () => void;
  onCancelWork: () => void;
  onOpenCitation: (citation: Citation) => void;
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
  onRetry,
  onCancelWork,
  onOpenCitation,
}: ArticleCanvasProps) {
  const [followUp, setFollowUp] = useState('');
  const [selectionPhrase, setSelectionPhrase] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);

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
    const q = followUp.trim();
    if (!q || !canGenerate) return;
    onAskFollowUp(q);
    setFollowUp('');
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
            <span className="ce-word-count">~{words} words</span>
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

        <div className="ce-hint-bar">
          Double-click any highlighted concept — or highlight any phrase — to drill down into a
          sub-concept.
        </div>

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
            node.bodyMarkdown.split(/\n{2,}/).map((para, pIdx) => {
              const segments = parseConceptSegments(para, children);
              return (
                <p key={pIdx}>
                  {segments.map((seg, sIdx) => {
                    if (seg.type === 'text') return <span key={sIdx}>{seg.text}</span>;
                    if (seg.exploredChildId) {
                      return (
                        <button
                          key={sIdx}
                          type="button"
                          className="ce-pill is-explored"
                          onClick={() => onJumpToNode(seg.exploredChildId!)}
                        >
                          {seg.label}
                        </button>
                      );
                    }
                    return (
                      <button
                        key={sIdx}
                        type="button"
                        className="ce-pill is-unexplored"
                        disabled={!canGenerate}
                        onDoubleClick={() => canGenerate && onBranchConcept(seg.label)}
                      >
                        {seg.label}
                      </button>
                    );
                  })}
                </p>
              );
            })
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
          id="ce-followup-input"
          type="text"
          value={followUp}
          disabled={!canGenerate}
          placeholder={
            canGenerate
              ? 'Ask a follow-up question branching from this node…'
              : 'Open in side pane to ask questions'
          }
          onChange={(e) => setFollowUp(e.target.value)}
        />
        <button type="submit" disabled={!canGenerate || !followUp.trim()}>
          Ask Branch
        </button>
      </form>
    </main>
  );
}
