import type {
  CitationSnippet,
  DirectoryListing,
  DispatchState,
  GroundingKind,
  HostBridge,
  PrunedSubtreeSnapshot,
  Subject,
  SubjectStatusSnapshot,
  TreeNode,
  WorkspaceIndex,
} from './types.js';

export class ExplorerApiError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExplorerApiError';
  }
}

async function callTool<T>(
  bridge: HostBridge,
  name: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  const res = await bridge.callServerTool({ name, arguments: args });
  if (res.isError) {
    const text = res.content?.map((c) => c.text ?? '').join('\n').trim();
    throw new ExplorerApiError(text || `Tool "${name}" failed.`);
  }
  if (res.structuredContent) {
    return res.structuredContent as T;
  }
  const text = res.content?.[0]?.text;
  if (text) {
    return JSON.parse(text) as T;
  }
  return {} as T;
}

export const explorerApi = {
  openExplorer(bridge: HostBridge, subjectId?: string, nodeId?: string) {
    return callTool<{
      index: WorkspaceIndex;
      hostRoots: string[];
      dispatchState: DispatchState;
      activeSubject: Subject | null;
    }>(bridge, 'open_code_explorer', {
      ...(subjectId ? { subjectId } : {}),
      ...(nodeId ? { nodeId } : {}),
    });
  },
  getHostRoots(bridge: HostBridge) {
    return callTool<{ hostRoots: string[] }>(bridge, 'get_host_roots');
  },
  listSubjects(bridge: HostBridge) {
    return callTool<{
      index: WorkspaceIndex;
      dispatchState: DispatchState;
      hostRoots: string[];
    }>(bridge, 'list_subjects');
  },
  getSubject(bridge: HostBridge, subjectId: string, activeNodeId?: string) {
    return callTool<{ subject: Subject }>(bridge, 'get_subject', {
      subjectId,
      ...(activeNodeId ? { activeNodeId } : {}),
    });
  },
  getSubjectStatus(bridge: HostBridge, subjectId: string, activeNodeId?: string) {
    return callTool<SubjectStatusSnapshot>(bridge, 'get_subject_status', {
      subjectId,
      ...(activeNodeId ? { activeNodeId } : {}),
    });
  },
  getNode(bridge: HostBridge, subjectId: string, nodeId: string) {
    return callTool<{ node: TreeNode }>(bridge, 'get_node', { subjectId, nodeId });
  },
  setActiveSelection(bridge: HostBridge, activeSubjectId: string | null, activeNodeId: string | null) {
    return callTool<{ index: WorkspaceIndex }>(bridge, 'set_active_selection', {
      activeSubjectId,
      activeNodeId,
    });
  },
  createSubject(
    bridge: HostBridge,
    args: { initialQuestion: string; workspaceRoot?: string; title?: string; grounding?: GroundingKind },
  ) {
    return callTool<{ subject: Subject; rootNodeId: string; attemptId: string }>(
      bridge,
      'create_subject',
      args,
    );
  },
  createPendingNode(
    bridge: HostBridge,
    args: { subjectId: string; parentId: string; question: string; title?: string; grounding?: GroundingKind },
  ) {
    return callTool<{ nodeId: string; attemptId: string; reused: boolean; node: TreeNode }>(
      bridge,
      'create_pending_node',
      args,
    );
  },
  markNodeVerifying(bridge: HostBridge, subjectId: string, nodeId: string) {
    return callTool<{ node: TreeNode }>(bridge, 'mark_node_verifying', { subjectId, nodeId });
  },
  regenerateNodeWithLength(
    bridge: HostBridge,
    subjectId: string,
    nodeId: string,
    targetWordCount: number,
  ) {
    return callTool<{ node: TreeNode }>(bridge, 'regenerate_node_with_length', {
      subjectId,
      nodeId,
      targetWordCount,
    });
  },
  markNodeDispatched(bridge: HostBridge, subjectId: string, nodeId: string, attemptId: string) {
    return callTool<{
      dispatched: boolean;
      reason?: 'capacity_full';
      globalActiveSlotCount: number;
      node?: TreeNode;
    }>(bridge, 'mark_node_dispatched', { subjectId, nodeId, attemptId });
  },
  retryNodeWork(bridge: HostBridge, subjectId: string, nodeId: string) {
    return callTool<{ node: TreeNode }>(bridge, 'retry_node_work', { subjectId, nodeId });
  },
  markNodeError(
    bridge: HostBridge,
    subjectId: string,
    nodeId: string,
    attemptId: string,
    errorMessage: string,
  ) {
    return callTool<{ node: TreeNode }>(bridge, 'mark_node_error', {
      subjectId,
      nodeId,
      attemptId,
      errorMessage,
    });
  },
  cancelNodeWork(bridge: HostBridge, subjectId: string, nodeId: string) {
    return callTool<{ cancelled: boolean; restoredNode: TreeNode | null }>(
      bridge,
      'cancel_node_work',
      { subjectId, nodeId },
    );
  },
  pruneSubtree(bridge: HostBridge, subjectId: string, nodeId: string) {
    return callTool<{ snapshot: PrunedSubtreeSnapshot }>(bridge, 'prune_subtree', {
      subjectId,
      nodeId,
    });
  },
  restoreSubtree(bridge: HostBridge, undoToken: string) {
    return callTool<{ subject: Subject }>(bridge, 'restore_subtree', { undoToken });
  },
  deleteSubject(bridge: HostBridge, subjectId: string) {
    return callTool<{ deleted: boolean; subjectId: string }>(bridge, 'delete_subject', {
      subjectId,
    });
  },
  exportSubjectJson(bridge: HostBridge, subjectId: string) {
    return callTool<{ json: string }>(bridge, 'export_subject_json', { subjectId });
  },
  importSubjectJson(bridge: HostBridge, json: string, rebaseWorkspaceRoot?: string) {
    return callTool<{ subject: Subject }>(bridge, 'import_subject_json', {
      json,
      ...(rebaseWorkspaceRoot ? { rebaseWorkspaceRoot } : {}),
    });
  },
  exportSubjectMarkdown(bridge: HostBridge, subjectId: string) {
    return callTool<{ markdown: string }>(bridge, 'export_subject_markdown', { subjectId });
  },
  listDirectory(bridge: HostBridge, dirPath?: string) {
    return callTool<DirectoryListing>(bridge, 'list_directory', {
      ...(dirPath ? { path: dirPath } : {}),
    });
  },
  readCitationSnippet(
    bridge: HostBridge,
    args: {
      subjectId: string;
      filePath: string;
      startLine: number;
      endLine: number;
      contextLines?: number;
    },
  ) {
    return callTool<CitationSnippet>(bridge, 'read_citation_snippet', args);
  },
  resolveCodeReference(
    bridge: HostBridge,
    args: {
      subjectId: string;
      reference: string;
      preferredFiles?: string[];
      contextLines?: number;
    },
  ) {
    return callTool<CitationSnippet>(bridge, 'resolve_code_reference', args);
  },
};
