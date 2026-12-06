import { useState } from 'react';
import type { Subject, SubjectSummary, TreeNode } from '../types.js';

export interface SidebarProps {
  subjects: SubjectSummary[];
  activeSubject: Subject | null;
  activeNodeId: string | null;
  canGenerate: boolean;
  nowMs: number;
  width?: number;
  onOpenNewSubject: () => void;
  onSelectSubject: (subjectId: string) => void;
  onDeleteSubject: (subjectId: string) => void;
  onSelectNode: (nodeId: string) => void;
  onPruneNode: (nodeId: string) => void;
  onExportJson: () => void;
  onOpenImport: () => void;
  onExportMarkdown: () => void;
}

function TreeBranch({
  subject,
  nodeId,
  activeNodeId,
  collapsed,
  nowMs,
  onToggleCollapse,
  onSelectNode,
  onPruneNode,
}: {
  subject: Subject;
  nodeId: string;
  activeNodeId: string | null;
  collapsed: Set<string>;
  nowMs: number;
  onToggleCollapse: (nodeId: string) => void;
  onSelectNode: (nodeId: string) => void;
  onPruneNode: (nodeId: string) => void;
}) {
  const node: TreeNode | undefined = subject.nodes[nodeId];
  if (!node) return null;

  const hasChildren = node.childIds.length > 0;
  const isCollapsed = collapsed.has(node.id);
  const isActive = node.id === activeNodeId;
  const isRoot = node.id === subject.rootNodeId;
  const isSlow =
    (node.status === 'researching' || node.status === 'verifying') &&
    node.dispatchedAt !== undefined &&
    nowMs - Date.parse(node.dispatchedAt) >= 120_000;

  return (
    <li
      role="treeitem"
      aria-label={node.title}
      aria-selected={isActive}
      aria-expanded={hasChildren ? !isCollapsed : undefined}
      className="ce-tree-item"
      onClick={(e) => {
        e.stopPropagation();
        onSelectNode(node.id);
      }}
    >
      <div className={`ce-tree-row${isActive ? ' is-active' : ''}`}>
        {hasChildren ? (
          <button
            type="button"
            className="ce-caret-btn"
            aria-label={`${isCollapsed ? 'Expand' : 'Collapse'} ${node.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onToggleCollapse(node.id);
            }}
          >
            {isCollapsed ? '›' : '⌄'}
          </button>
        ) : (
          <span className="ce-dot-spacer" aria-hidden="true">
            •
          </span>
        )}
        <button
          type="button"
          className="ce-tree-node-btn"
          title={node.title}
          onClick={(e) => {
            e.stopPropagation();
            onSelectNode(node.id);
          }}
        >
          <span className="ce-tree-title">{node.title}</span>
          {node.status === 'queued' && (
            <span className="ce-status-icon" title="Queued" aria-label="Queued">
              🕒
            </span>
          )}
          {(node.status === 'researching' || node.status === 'verifying') && (
            <span className="ce-spinner" title={node.status} aria-label={node.status} />
          )}
          {isSlow && (
            <span className="ce-slow-badge" title="Taking longer than expected">
              Slow
            </span>
          )}
          {node.status === 'error' && (
            <span className="ce-error-dot" title="Error" aria-label="Error">
              !
            </span>
          )}
          {node.status === 'ready' && node.verification.status === 'stale' && (
            <span className="ce-amber-dot" title="Stale citations" aria-label="Stale" />
          )}
          {node.status === 'ready' && node.verification.status === 'discrepancy_found' && (
            <span
              className="ce-red-dot"
              title="Discrepancy found"
              aria-label="Discrepancy found"
            />
          )}
        </button>
        {!isRoot && (
          <button
            type="button"
            className="ce-prune-btn"
            aria-label={`Prune ${node.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onPruneNode(node.id);
            }}
          >
            Prune
          </button>
        )}
      </div>

      {hasChildren && !isCollapsed && (
        <ul role="group" className="ce-tree-children">
          {node.childIds.map((cid) => (
            <TreeBranch
              key={cid}
              subject={subject}
              nodeId={cid}
              activeNodeId={activeNodeId}
              collapsed={collapsed}
              nowMs={nowMs}
              onToggleCollapse={onToggleCollapse}
              onSelectNode={onSelectNode}
              onPruneNode={onPruneNode}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

export function Sidebar({
  subjects,
  activeSubject,
  activeNodeId,
  canGenerate,
  nowMs,
  width,
  onOpenNewSubject,
  onSelectSubject,
  onDeleteSubject,
  onSelectNode,
  onPruneNode,
  onExportJson,
  onOpenImport,
  onExportMarkdown,
}: SidebarProps) {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());

  const toggleCollapse = (nodeId: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  const nodeCount = activeSubject ? Object.keys(activeSubject.nodes).length : 0;

  return (
    <aside
      className="ce-sidebar"
      aria-label="Explorer Sidebar"
      style={width ? { width: `${width}px` } : undefined}
    >
      <div className="ce-sidebar-header">
        <div className="ce-brand">
          <span className="ce-brand-title">Concept Tree</span>
          <span className="ce-brand-sub">Local Verified</span>
        </div>
        <button
          type="button"
          className="ce-primary-btn"
          disabled={!canGenerate}
          title={canGenerate ? 'Start a new root subject' : 'Open in side pane to ask new questions'}
          onClick={onOpenNewSubject}
        >
          + New Subject
        </button>
      </div>

      <section className="ce-sidebar-section" aria-label="Saved Subjects">
        <div className="ce-section-heading">
          <span>SAVED SUBJECTS</span>
          <span className="ce-count-pill">{subjects.length}</span>
        </div>
        <ul className="ce-subject-list">
          {subjects.map((s) => {
            const isSelected = activeSubject?.id === s.id;
            return (
              <li key={s.id} className={`ce-subject-item${isSelected ? ' is-selected' : ''}`}>
                <button
                  type="button"
                  className="ce-subject-btn"
                  onClick={() => onSelectSubject(s.id)}
                >
                  <span className="ce-subject-title">{s.title}</span>
                  <span className="ce-subject-meta">{s.nodeCount} concepts</span>
                </button>
                <button
                  type="button"
                  className="ce-delete-subj-btn"
                  aria-label={`Delete subject ${s.title}`}
                  onClick={() => onDeleteSubject(s.id)}
                >
                  ×
                </button>
              </li>
            );
          })}
        </ul>
      </section>

      <section className="ce-sidebar-section ce-concept-map-section" aria-label="Concept Map">
        <div className="ce-section-heading">
          <span>CONCEPT MAP</span>
          <span className="ce-count-accent">{nodeCount} nodes</span>
        </div>
        {activeSubject && (
          <ul role="tree" aria-label="Concept Map Tree" className="ce-tree-root">
            <TreeBranch
              subject={activeSubject}
              nodeId={activeSubject.rootNodeId}
              activeNodeId={activeNodeId}
              collapsed={collapsed}
              nowMs={nowMs}
              onToggleCollapse={toggleCollapse}
              onSelectNode={onSelectNode}
              onPruneNode={onPruneNode}
            />
          </ul>
        )}
      </section>

      <footer className="ce-sidebar-footer">
        <button type="button" className="ce-footer-btn" disabled={!activeSubject} onClick={onExportJson}>
          Export JSON
        </button>
        <button type="button" className="ce-footer-btn" onClick={onOpenImport}>
          Import JSON
        </button>
        <button type="button" className="ce-footer-btn" disabled={!activeSubject} onClick={onExportMarkdown}>
          Export .MD
        </button>
      </footer>
    </aside>
  );
}
