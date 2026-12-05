import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { GroundingKind } from '../types.js';

export interface NewSubjectDialogProps {
  open: boolean;
  hostRoots: string[];
  onClose: () => void;
  onCreate: (args: {
    initialQuestion: string;
    workspaceRoot?: string;
    grounding: GroundingKind;
  }) => void;
}

export function NewSubjectDialog({ open, hostRoots, onClose, onCreate }: NewSubjectDialogProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [question, setQuestion] = useState('');
  const [selectedRoot, setSelectedRoot] = useState<string>(hostRoots[0] ?? '');
  const [grounding, setGrounding] = useState<GroundingKind>(
    hostRoots.length > 0 ? 'codebase' : 'conceptual',
  );

  useEffect(() => {
    if (hostRoots.length === 0) {
      setGrounding('conceptual');
      setSelectedRoot('');
    } else {
      setSelectedRoot((prev) => (hostRoots.includes(prev) ? prev : hostRoots[0]));
    }
  }, [hostRoots]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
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

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const q = question.trim();
    if (!q) return;
    const effectiveGrounding: GroundingKind = hostRoots.length === 0 ? 'conceptual' : grounding;
    onCreate({
      initialQuestion: q,
      workspaceRoot: effectiveGrounding === 'codebase' ? selectedRoot : undefined,
      grounding: effectiveGrounding,
    });
    setQuestion('');
    onClose();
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
      <form className="ce-dialog-form" onSubmit={handleSubmit}>
        {hostRoots.length === 0 ? (
          <p className="ce-dialog-notice">
            No workspace root is exposed by the host — running in <strong>Conceptual mode</strong>.
            Open a workspace exposing MCP roots or set <code>--workspace-root</code> in{' '}
            <code>mcp_config.json</code> for codebase-grounded exploration.
          </p>
        ) : (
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
                ) : (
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
                )}
              </>
            )}
          </div>
        )}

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

        <div className="ce-dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="ce-primary-btn" disabled={!question.trim()}>
            Start Exploration
          </button>
        </div>
      </form>
    </dialog>
  );
}
