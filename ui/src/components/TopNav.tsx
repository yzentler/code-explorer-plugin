import type { TreeNode } from '../types.js';

export interface TopNavProps {
  breadcrumbs: TreeNode[];
  canGoBack: boolean;
  canGoForward: boolean;
  hasParent: boolean;
  isRoot: boolean;
  onToggleSidebar: () => void;
  onBack: () => void;
  onForward: () => void;
  onParent: () => void;
  onRoot: () => void;
  onSelectBreadcrumb: (nodeId: string) => void;
}

export function TopNav({
  breadcrumbs,
  canGoBack,
  canGoForward,
  hasParent,
  isRoot,
  onToggleSidebar,
  onBack,
  onForward,
  onParent,
  onRoot,
  onSelectBreadcrumb,
}: TopNavProps) {
  return (
    <header className="ce-topnav">
      <div className="ce-topnav-controls">
        <button
          type="button"
          className="ce-icon-btn"
          aria-label="Toggle sidebar"
          onClick={onToggleSidebar}
        >
          ◧
        </button>
        <button
          type="button"
          className="ce-icon-btn"
          aria-label="Back"
          disabled={!canGoBack}
          onClick={onBack}
        >
          ‹
        </button>
        <button
          type="button"
          className="ce-icon-btn"
          aria-label="Forward"
          disabled={!canGoForward}
          onClick={onForward}
        >
          ›
        </button>
        <button
          type="button"
          className="ce-nav-btn"
          disabled={!hasParent}
          onClick={onParent}
        >
          ^ Parent
        </button>
        <button
          type="button"
          className="ce-nav-btn"
          disabled={isRoot || breadcrumbs.length === 0}
          onClick={onRoot}
        >
          Root
        </button>
      </div>

      <nav className="ce-breadcrumbs" aria-label="Branch breadcrumbs">
        {breadcrumbs.map((node, idx) => (
          <span key={node.id} className="ce-breadcrumb-item">
            {idx > 0 && <span className="ce-breadcrumb-sep">/</span>}
            <button
              type="button"
              className={`ce-breadcrumb-btn${idx === breadcrumbs.length - 1 ? ' is-current' : ''}`}
              onClick={() => onSelectBreadcrumb(node.id)}
            >
              {node.title}
            </button>
          </span>
        ))}
      </nav>
    </header>
  );
}
