import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';

export interface ImportModalProps {
  open: boolean;
  hostRoots: string[];
  recentWorkspaceRoots?: string[];
  onClose: () => void;
  onImport: (json: string, rebaseWorkspaceRoot?: string) => Promise<void>;
}

export function ImportModal({
  open,
  hostRoots,
  recentWorkspaceRoots = [],
  onClose,
  onImport,
}: ImportModalProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [jsonText, setJsonText] = useState('');
  const [rebaseRoot, setRebaseRoot] = useState<string>(
    hostRoots[0] ?? recentWorkspaceRoots[0] ?? '',
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (hostRoots.length > 0) {
      if (!hostRoots.includes(rebaseRoot)) {
        setRebaseRoot(hostRoots[0]);
      }
    } else if (!rebaseRoot && recentWorkspaceRoots.length > 0) {
      setRebaseRoot(recentWorkspaceRoots[0]);
    }
  }, [hostRoots, recentWorkspaceRoots, rebaseRoot]);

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

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setJsonText(await file.text());
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    try {
      await onImport(jsonText, rebaseRoot || undefined);
      setJsonText('');
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <dialog
      ref={dialogRef}
      className="ce-dialog"
      aria-labelledby="import-subject-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <h1 id="import-subject-title" className="ce-dialog-title">
        Import Exploration Subject
      </h1>
      <form className="ce-dialog-form" onSubmit={(e) => void handleSubmit(e)}>
        <div className="ce-field">
          <label htmlFor="ce-import-file">Load JSON File (optional)</label>
          <input id="ce-import-file" type="file" accept=".json,application/json" onChange={(e) => void handleFileChange(e)} />
        </div>

        <div className="ce-field">
          <label htmlFor="ce-import-json">Subject JSON</label>
          <textarea
            id="ce-import-json"
            rows={6}
            required
            value={jsonText}
            placeholder="Paste exported Code Explorer subject JSON…"
            onChange={(e) => setJsonText(e.target.value)}
          />
        </div>

        <div className="ce-field">
          <label htmlFor="ce-import-rebase">Rebase Workspace Root</label>
          {hostRoots.length > 0 ? (
            <select
              id="ce-import-rebase"
              value={rebaseRoot}
              onChange={(e) => setRebaseRoot(e.target.value)}
            >
              <option value="">Keep original root (if valid)</option>
              {hostRoots.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          ) : (
            <>
              <input
                id="ce-import-rebase"
                type="text"
                list="ce-import-recent-roots"
                value={rebaseRoot}
                placeholder="/path/to/repo (required for codebase subjects)"
                onChange={(e) => setRebaseRoot(e.target.value)}
              />
              {recentWorkspaceRoots.length > 0 && (
                <datalist id="ce-import-recent-roots">
                  {recentWorkspaceRoots.map((r) => (
                    <option key={r} value={r} />
                  ))}
                </datalist>
              )}
            </>
          )}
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
          <button type="submit" className="ce-primary-btn" disabled={!jsonText.trim()}>
            Confirm Import
          </button>
        </div>
      </form>
    </dialog>
  );
}
