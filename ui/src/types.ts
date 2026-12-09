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

export interface DispatchState {
  globalActiveSlotCount: number;
  queuedNodes: QueuedNodeRef[];
}

export interface DirectoryEntry {
  name: string;
  path: string;
  kind: 'directory' | 'file';
}

export interface DirectoryListing {
  currentPath: string;
  parentPath: string | null;
  entries: DirectoryEntry[];
}

export interface CitationSnippetLine {
  lineNumber: number;
  text: string;
  highlighted: boolean;
}

export interface CitationSnippet {
  filePath: string;
  absolutePath: string;
  startLine: number;
  endLine: number;
  snippetStartLine: number;
  totalLines: number;
  lines: CitationSnippetLine[];
}

export interface HostBridge {
  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<{
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  }>;
  sendMessage?(params: {
    role: 'user';
    content: Array<{ type: 'text'; text: string }>;
    _meta?: Record<string, unknown>;
  }): Promise<unknown>;
  updateModelContext?(params: {
    content: Array<{ type: 'text'; text: string }>;
  }): Promise<unknown>;
  request?<T>(
    params: { method: string; params?: Record<string, unknown> },
    schema?: unknown,
  ): Promise<T>;
  getHostCapabilities(): {
    message?: Record<string, unknown>;
    updateModelContext?: Record<string, unknown>;
    serverTools?: Record<string, unknown>;
  } | undefined;
}
