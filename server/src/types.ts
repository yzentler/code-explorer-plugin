export type NodeStatus = 'queued' | 'researching' | 'verifying' | 'ready' | 'error';
export type QueuedKind = 'research' | 'verify';
export type GroundingKind = 'codebase' | 'conceptual';
export type VerificationStatus = 'verified' | 'stale' | 'conceptual' | 'discrepancy_found';

export interface Citation {
  filePath: string;
  absolutePath?: string;
  startLine: number;
  endLine: number;
  symbol?: string;
  fileSha256: string;
  spanSha256: string;
}

export interface CitationInput {
  filePath: string;
  startLine: number;
  endLine: number;
  symbol?: string;
}

export interface ChangedFileInfo {
  filePath: string;
  reason: 'span_modified' | 'deleted' | 'relocated';
  relocatedStartLine?: number;
  relocatedEndLine?: number;
}

export interface VerificationInfo {
  status: VerificationStatus;
  verifiedAt: string;
  notes: string;
  changedFiles: ChangedFileInfo[];
  discrepancySummary?: string;
}

export interface ReadyNodeSnapshot {
  title: string;
  summary: string;
  bodyMarkdown: string;
  concepts: string[];
  grounding: GroundingKind;
  citations: Citation[];
  verification: VerificationInfo;
}

export interface TreeNode {
  id: string;
  subjectId: string;
  parentId: string | null;
  childIds: string[];
  question: string;
  title: string;
  summary: string;
  bodyMarkdown: string;
  concepts: string[];
  grounding: GroundingKind;
  status: NodeStatus;
  queuedKind?: QueuedKind;
  dispatchedAt?: string;
  activeAttemptId?: string;
  targetWordCount?: number;
  previousReadyState?: ReadyNodeSnapshot;
  errorMessage?: string;
  citations: Citation[];
  verification: VerificationInfo;
  createdAt: string;
  updatedAt: string;
}

export interface Subject {
  id: string;
  revision: number;
  title: string;
  workspaceRoot: string;
  rootNodeId: string;
  nodes: Record<string, TreeNode>;
  createdAt: string;
  updatedAt: string;
}

export interface SubjectSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  nodeCount: number;
  updatedAt: string;
}

export interface WorkspaceIndex {
  version: 1;
  revision: number;
  activeSubjectId: string | null;
  activeNodeId: string | null;
  subjects: SubjectSummary[];
  recentWorkspaceRoots?: string[];
}

export interface QueuedNodeRef {
  subjectId: string;
  nodeId: string;
  queuedKind: QueuedKind;
  attemptId: string;
  targetWordCount?: number;
}

export interface SubjectStatusSnapshot {
  subjectId: string;
  revision: number;
  nodeStatuses: Record<string, NodeStatus>;
  nodeVerificationStatuses: Record<string, VerificationStatus>;
  activeNodeVerification?: VerificationInfo;
  globalActiveSlotCount: number;
  queuedNodes: QueuedNodeRef[];
}

export interface PrunedSubtreeSnapshot {
  undoToken: string;
  subjectId: string;
  rootPrunedNodeId: string;
  parentId: string;
  insertIndex: number;
  removedNodes: Record<string, TreeNode>;
}

export interface BranchContext {
  subjectId: string;
  workspaceRoot: string;
  targetNodeId: string;
  targetQuestion: string;
  targetStatus: NodeStatus;
  activeAttemptId?: string;
  targetWordCount?: number;
  targetWordRange?: { min: number; max: number };
  targetTitle?: string;
  targetBodyMarkdown?: string;
  targetCitations?: Citation[];
  existingChildTitles: string[];
  ancestors: Array<{
    id: string;
    title: string;
    question: string;
    summary: string;
    citedFiles: string[];
  }>;
}
