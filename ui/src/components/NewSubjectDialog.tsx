import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { GroundingKind } from '../types.js';

export interface NewSubjectDialogProps {
  open: boolean;
  hostRoots: string[];
  recentWorkspaceRoots?: string[];
  onClose: () => void;
  onCreate: (args: {
    initialQuestion: string;
    workspaceRoot?: string;
    grounding: GroundingKind;
  }) => Promise<void> | void;
}

export function NewSubjectDialog({
  open,
  hostRoots,
  recentWorkspaceRoots = [],
  onClose,
  onCreate,
}: NewSubjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [question, setQuestion] = useState('');
  const [selectedRoot, setSelectedRoot] = useState<string>(
    hostRoots[0] ?? recentWorkspaceRoots[0] ?? '',
  );
  const [grounding, setGrounding] = useState<GroundingKind>('codebase');
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (hostRoots.length > 0) {
      setSelectedRoot((prev) => (hostRoots.includes(prev) ? prev : hostRoots[0]));
    } else if (recentWorkspaceRoots.length > 0) {
      setSelectedRoot((prev) => prev || recentWorkspaceRoots[0]);
    }
  }, [hostRoots, recentWorkspaceRoots]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      setError(null);
      if (typeof dlg.showModal === 'function') {
        if (!dlg.open) dlg.showModal();
      } else {
        dlg.setAttribute('open', '');
      }
    } else {
      if (typeof dlg.close === 'function') {
        if (dlg.open) dlg.close();
        dlg.returnValue = '';
      } else {
        dlg.removeAttribute('open');
      }
    }
  }, [open]);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q) return;
    const rootTrimmed = selectedRoot.trim();
    if (grounding === 'codebase' && !rootTrimmed) return;

    setError(null);
    setSubmitting(true);
    try {
      await onCreate({
        initialQuestion: q,
        workspaceRoot: grounding === 'codebase' ? rootTrimmed : undefined,
        grounding,
      });
      setQuestion('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="ce-dialog"
      aria-labelledby="new-subject-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h1 id="new-subject-title" className="ce-dialog-title">
        New Exploration Subject
      </h1>
      <form className="ce-dialog-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="ce-field">
          <label htmlFor="ce-subject-mode">Exploration Mode</label>
          <select
            id="ce-subject-mode"
            value={grounding}
            onChange={(e) => setGrounding(e.target.value as GroundingKind)}
          >
            <option value="codebase">Codebase-Grounded</option>
            <option value="conceptual">Conceptual Only</option>
          </select>

          {grounding === 'codebase' && (
            <>
              <label htmlFor="ce-subject-root">Workspace Root</label>
              {hostRoots.length === 1 ? (
                <input id="ce-subject-root" type="text" readOnly value={hostRoots[0]} />
              ) : hostRoots.length > 1 ? (
                <select
                  id="ce-subject-root"
                  value={selectedRoot}
                  onChange={(e) => setSelectedRoot(e.target.value)}
                >
                  {hostRoots.map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
              ) : (
                <>
                  <input
                    id="ce-subject-root"
                    type="text"
                    list="ce-recent-roots"
                    required
                    value={selectedRoot}
                    placeholder="/path/to/your/repo or ~/projects/my-repo"
                    onChange={(e) => setSelectedRoot(e.target.value)}
                  />
                  {recentWorkspaceRoots.length > 0 && (
                    <datalist id="ce-recent-roots">
                      {recentWorkspaceRoots.map((r) => (
                        <option key={r} value={r} />
                      ))}
                    </datalist>
                  )}
                  <p className="ce-dialog-notice">
                    Enter any local repository folder path for verified <code>file:line</code>{' '}
                    citations (recent folders are remembered), or switch to{' '}
                    <strong>Conceptual Only</strong>.
                  </p>
                </>
              )}
            </>
          )}
        </div>

        <div className="ce-field">
          <label htmlFor="ce-root-question">Root Question</label>
          <textarea
            id="ce-root-question"
            rows={3}
            required
            autoFocus
            value={question}
            placeholder="What part of the codebase or concept do you want to explore?"
            onChange={(e) => setQuestion(e.target.value)}
          />
        </div>

        {error && (
          <p className="ce-dialog-error" role="alert">
            {error}
          </p>
        )}

        <div className="ce-dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="submit"
            className="ce-primary-btn"
            disabled={submitting || !question.trim() || (grounding === 'codebase' && !selectedRoot.trim())}
          >
            Start Exploration
          </button>
        </div>
      </form>
    </dialog>
  );
}
