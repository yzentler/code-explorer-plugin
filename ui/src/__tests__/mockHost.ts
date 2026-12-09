import { vi } from 'vitest';
import type {
  DispatchState,
  HostBridge,
  PrunedSubtreeSnapshot,
  Subject,
  TreeNode,
  WorkspaceIndex,
} from '../types.js';

export function makeNode(
  partial: Partial<TreeNode> & { id: string; subjectId: string; title: string },
): TreeNode {
  const now = '2026-12-06T00:00:00.000Z';
  return {
    parentId: null,
    childIds: [],
    question: partial.title,
    summary: `${partial.title} summary.`,
    bodyMarkdown: `${partial.title} body.`,
    concepts: [],
    grounding: 'codebase',
    status: 'ready',
    citations: [],
    verification: {
      status: 'verified',
      verifiedAt: now,
      notes: 'Verified.',
      changedFiles: [],
    },
    createdAt: now,
    updatedAt: now,
    ...partial,
  };
}

export function createMockHost(opts?: {
  subjects?: Subject[];
  hostRoots?: string[];
  activeSubjectId?: string | null;
  activeNodeId?: string | null;
  capabilities?: ReturnType<HostBridge['getHostCapabilities']>;
}) {
  const subjectMap = new Map<string, Subject>();
  for (const s of opts?.subjects ?? []) {
    subjectMap.set(s.id, JSON.parse(JSON.stringify(s)));
  }

  let seq = 1;
  const nextId = (prefix: string) => `${prefix}-${seq++}`;

  let index: WorkspaceIndex = {
    version: 1,
    revision: 1,
    activeSubjectId: opts?.activeSubjectId ?? opts?.subjects?.[0]?.id ?? null,
    activeNodeId: opts?.activeNodeId ?? opts?.subjects?.[0]?.rootNodeId ?? null,
    recentWorkspaceRoots: [],
    subjects: (opts?.subjects ?? []).map((s) => ({
      id: s.id,
      title: s.title,
      workspaceRoot: s.workspaceRoot,
      nodeCount: Object.keys(s.nodes).length,
      updatedAt: s.updatedAt,
    })),
  };

  const hostRoots = opts?.hostRoots ?? ['/workspace/repo'];
  const sendMessage = vi.fn().mockResolvedValue({});
  const updateModelContext = vi.fn().mockResolvedValue({});
  const request = vi.fn().mockResolvedValue({});
  const undoMap = new Map<string, PrunedSubtreeSnapshot>();
  const toolHandlers = new Map<
    string,
    (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  >();

  const syncSummary = (subj: Subject) => {
    const summary = {
      id: subj.id,
      title: subj.title,
      workspaceRoot: subj.workspaceRoot,
      nodeCount: Object.keys(subj.nodes).length,
      updatedAt: subj.updatedAt,
    };
    const idx = index.subjects.findIndex((s) => s.id === subj.id);
    if (idx >= 0) index.subjects[idx] = summary;
    else index.subjects.unshift(summary);
  };

  const getDispatchState = (): DispatchState => {
    let globalActiveSlotCount = 0;
    const queuedNodes: DispatchState['queuedNodes'] = [];
    for (const subj of subjectMap.values()) {
      for (const n of Object.values(subj.nodes)) {
        if (n.status === 'researching' || n.status === 'verifying') globalActiveSlotCount += 1;
        else if (n.status === 'queued' && n.queuedKind && n.activeAttemptId) {
          queuedNodes.push({
            subjectId: subj.id,
            nodeId: n.id,
            queuedKind: n.queuedKind,
            attemptId: n.activeAttemptId,
            ...(n.targetWordCount ? { targetWordCount: n.targetWordCount } : {}),
          });
        }
      }
    }
    return { globalActiveSlotCount, queuedNodes };
  };

  const callServerTool = vi.fn(
    async ({ name, arguments: args = {} }: { name: string; arguments?: Record<string, unknown> }) => {
      const custom = toolHandlers.get(name);
      if (custom) {
        const sc = await custom(args);
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }

      if (name === 'open_code_explorer') {
        const activeSubject = index.activeSubjectId
          ? subjectMap.get(index.activeSubjectId) ?? null
          : null;
        const sc = {
          index,
          hostRoots,
          dispatchState: getDispatchState(),
          activeSubject: activeSubject ? JSON.parse(JSON.stringify(activeSubject)) : null,
        };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'list_subjects') {
        const sc = { index, dispatchState: getDispatchState(), hostRoots };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'get_host_roots') {
        const sc = { hostRoots };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'get_subject') {
        const subj = subjectMap.get(String(args.subjectId));
        if (!subj) return { isError: true, content: [{ type: 'text', text: 'Subject not found' }] };
        const sc = { subject: JSON.parse(JSON.stringify(subj)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'get_node') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!node) return { isError: true, content: [{ type: 'text', text: 'Node not found' }] };
        const sc = { node: JSON.parse(JSON.stringify(node)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'set_active_selection') {
        index = {
          ...index,
          revision: index.revision + 1,
          activeSubjectId: (args.activeSubjectId as string | null) ?? null,
          activeNodeId: (args.activeNodeId as string | null) ?? null,
        };
        return { content: [{ type: 'text', text: '{}' }], structuredContent: { index } };
      }
      if (name === 'get_subject_status') {
        const subj = subjectMap.get(String(args.subjectId));
        if (!subj) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        const nodeStatuses: Record<string, TreeNode['status']> = {};
        const nodeVerificationStatuses: Record<string, TreeNode['verification']['status']> = {};
        for (const [id, n] of Object.entries(subj.nodes)) {
          nodeStatuses[id] = n.status;
          nodeVerificationStatuses[id] = n.verification.status;
        }
        const activeId = (args.activeNodeId as string | undefined) ?? subj.rootNodeId;
        const ds = getDispatchState();
        const sc = {
          subjectId: subj.id,
          revision: subj.revision,
          nodeStatuses,
          nodeVerificationStatuses,
          activeNodeVerification: subj.nodes[activeId]?.verification,
          ...ds,
        };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'create_subject') {
        const q = String(args.initialQuestion);
        const grounding = (args.grounding as TreeNode['grounding']) ?? 'codebase';
        const rawRoot = args.workspaceRoot ? String(args.workspaceRoot).trim() : '';
        if (grounding === 'codebase' && hostRoots.length === 0) {
          if (!rawRoot) {
            return { isError: true, content: [{ type: 'text', text: 'Workspace folder path is required.' }] };
          }
          if (rawRoot === '/nonexistent') {
            return {
              isError: true,
              content: [{ type: 'text', text: `Workspace folder does not exist: ${rawRoot}` }],
            };
          }
        }
        const subjectId = nextId('subj');
        const rootNodeId = nextId('node');
        const attemptId = nextId('att');
        const workspaceRoot = grounding === 'conceptual' ? '' : String(rawRoot || hostRoots[0] || '');
        const rootNode = makeNode({
          id: rootNodeId,
          subjectId,
          title: String(args.title ?? q),
          question: q,
          bodyMarkdown: '',
          grounding,
          status: 'queued',
          queuedKind: 'research',
          activeAttemptId: attemptId,
          verification: {
            status: grounding === 'conceptual' ? 'conceptual' : 'verified',
            verifiedAt: '2026-12-06T00:00:00.000Z',
            notes: '',
            changedFiles: [],
          },
        });
        const subj: Subject = {
          id: subjectId,
          revision: 1,
          title: rootNode.title,
          workspaceRoot,
          rootNodeId,
          nodes: { [rootNodeId]: rootNode },
          createdAt: '2026-12-06T00:00:00.000Z',
          updatedAt: '2026-12-06T00:00:00.000Z',
        };
        subjectMap.set(subjectId, subj);
        index.activeSubjectId = subjectId;
        index.activeNodeId = rootNodeId;
        if (workspaceRoot) {
          index.recentWorkspaceRoots = [
            workspaceRoot,
            ...(index.recentWorkspaceRoots ?? []).filter((r) => r !== workspaceRoot),
          ].slice(0, 10);
        }
        syncSummary(subj);
        const sc = { subject: JSON.parse(JSON.stringify(subj)), rootNodeId, attemptId };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'create_pending_node') {
        const subj = subjectMap.get(String(args.subjectId));
        if (!subj) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        const parent = subj.nodes[String(args.parentId)];
        const q = String(args.question).trim();
        const norm = q.toLowerCase();
        for (const cid of parent.childIds) {
          const ch = subj.nodes[cid];
          if (ch && (ch.title.toLowerCase() === norm || ch.question.toLowerCase() === norm)) {
            const sc = { nodeId: ch.id, attemptId: ch.activeAttemptId ?? '', reused: true, node: ch };
            return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
          }
        }
        const nodeId = nextId('node');
        const attemptId = nextId('att');
        const node = makeNode({
          id: nodeId,
          subjectId: subj.id,
          parentId: parent.id,
          title: String(args.title ?? q),
          question: q,
          bodyMarkdown: '',
          status: 'queued',
          queuedKind: 'research',
          activeAttemptId: attemptId,
        });
        parent.childIds.push(nodeId);
        subj.nodes[nodeId] = node;
        subj.revision += 1;
        syncSummary(subj);
        const sc = { nodeId, attemptId, reused: false, node: JSON.parse(JSON.stringify(node)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'mark_node_dispatched') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        const ds = getDispatchState();
        if (ds.globalActiveSlotCount >= 2) {
          const sc = {
            dispatched: false,
            reason: 'capacity_full',
            globalActiveSlotCount: ds.globalActiveSlotCount,
          };
          return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
        }
        node.status = node.queuedKind === 'verify' ? 'verifying' : 'researching';
        node.queuedKind = undefined;
        node.dispatchedAt = new Date().toISOString();
        subj.revision += 1;
        const sc = {
          dispatched: true,
          globalActiveSlotCount: ds.globalActiveSlotCount + 1,
          node: JSON.parse(JSON.stringify(node)),
        };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'mark_node_error') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        node.status = 'error';
        node.errorMessage = String(args.errorMessage ?? 'Error');
        node.dispatchedAt = undefined;
        subj.revision += 1;
        const sc = { node: JSON.parse(JSON.stringify(node)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'retry_node_work') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        node.status = 'queued';
        node.queuedKind = node.queuedKind ?? 'research';
        node.dispatchedAt = undefined;
        node.errorMessage = undefined;
        node.activeAttemptId = nextId('att');
        subj.revision += 1;
        const sc = { node: JSON.parse(JSON.stringify(node)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'mark_node_verifying') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        node.status = 'queued';
        node.queuedKind = 'verify';
        node.activeAttemptId = nextId('att');
        subj.revision += 1;
        const sc = { node: JSON.parse(JSON.stringify(node)) };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (name === 'cancel_node_work') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
        if (node.parentId && subj.nodes[node.parentId]) {
          subj.nodes[node.parentId].childIds = subj.nodes[node.parentId].childIds.filter((c) => c !== node.id);
        }
        delete subj.nodes[node.id];
        subj.revision += 1;
        syncSummary(subj);
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: { cancelled: true, restoredNode: null },
        };
      }
      if (name === 'prune_subtree') {
        const subj = subjectMap.get(String(args.subjectId));
        const node = subj?.nodes[String(args.nodeId)];
        if (!subj || !node || !node.parentId) {
          return { isError: true, content: [{ type: 'text', text: 'Cannot prune' }] };
        }
        const parent = subj.nodes[node.parentId];
        const insertIndex = parent.childIds.indexOf(node.id);
        const removedNodes: Record<string, TreeNode> = { [node.id]: node };
        parent.childIds = parent.childIds.filter((c) => c !== node.id);
        delete subj.nodes[node.id];
        subj.revision += 1;
        syncSummary(subj);
        const undoToken = nextId('undo');
        const snapshot: PrunedSubtreeSnapshot = {
          undoToken,
          subjectId: subj.id,
          rootPrunedNodeId: node.id,
          parentId: parent.id,
          insertIndex,
          removedNodes,
        };
        undoMap.set(undoToken, snapshot);
        return { content: [{ type: 'text', text: '{}' }], structuredContent: { snapshot } };
      }
      if (name === 'restore_subtree') {
        const snap = undoMap.get(String(args.undoToken));
        if (!snap) return { isError: true, content: [{ type: 'text', text: 'Expired' }] };
        const subj = subjectMap.get(snap.subjectId)!;
        const parent = subj.nodes[snap.parentId];
        parent.childIds.splice(snap.insertIndex, 0, snap.rootPrunedNodeId);
        Object.assign(subj.nodes, snap.removedNodes);
        subj.revision += 1;
        syncSummary(subj);
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: { subject: JSON.parse(JSON.stringify(subj)) },
        };
      }
      if (name === 'export_subject_json') {
        const subj = subjectMap.get(String(args.subjectId));
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: { json: JSON.stringify(subj, null, 2) },
        };
      }
      if (name === 'export_subject_markdown') {
        const subj = subjectMap.get(String(args.subjectId));
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: { markdown: `# ${subj?.title ?? ''}\n` },
        };
      }
      if (name === 'import_subject_json') {
        const parsed = JSON.parse(String(args.json)) as Subject;
        const newId = nextId('imp');
        const imported: Subject = {
          ...parsed,
          id: newId,
          workspaceRoot: String(args.rebaseWorkspaceRoot ?? parsed.workspaceRoot ?? ''),
        };
        subjectMap.set(newId, imported);
        if (imported.workspaceRoot) {
          index.recentWorkspaceRoots = [
            imported.workspaceRoot,
            ...(index.recentWorkspaceRoots ?? []).filter((r) => r !== imported.workspaceRoot),
          ].slice(0, 10);
        }
        syncSummary(imported);
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: { subject: imported },
        };
      }

      if (name === 'read_citation_snippet') {
        const startLine = Number(args.startLine ?? 1);
        const endLine = Number(args.endLine ?? startLine);
        const filePath = String(args.filePath ?? '');
        const lines = [];
        for (let ln = Math.max(1, startLine - 1); ln <= endLine + 1; ln++) {
          lines.push({
            lineNumber: ln,
            text: `line ${ln} of ${filePath}`,
            highlighted: ln >= startLine && ln <= endLine,
          });
        }
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: {
            filePath,
            absolutePath: `/workspace/my repo/${filePath}`,
            startLine,
            endLine,
            snippetStartLine: Math.max(1, startLine - 1),
            totalLines: endLine + 5,
            lines,
          },
        };
      }

      if (name === 'resolve_code_reference') {
        const ref = String(args.reference ?? '');
        return {
          content: [{ type: 'text', text: '{}' }],
          structuredContent: {
            filePath: 'src/offlineOutbox.ts',
            absolutePath: '/workspace/my repo/src/offlineOutbox.ts',
            startLine: 42,
            endLine: 42,
            snippetStartLine: 41,
            totalLines: 100,
            lines: [
              { lineNumber: 41, text: '// before', highlighted: false },
              { lineNumber: 42, text: `async ${ref} {`, highlighted: true },
            ],
          },
        };
      }

      return { isError: true, content: [{ type: 'text', text: `Unhandled mock tool: ${name}` }] };
    },
  );

  const bridge: HostBridge = {
    callServerTool,
    sendMessage,
    updateModelContext,
    request,
    getHostCapabilities: () =>
      opts?.capabilities ?? {
        serverTools: {},
        message: {},
        updateModelContext: {},
      },
  };

  return {
    bridge,
    subjectMap,
    setIndex: (next: WorkspaceIndex) => {
      index = next;
    },
    getIndex: () => index,
    toolHandlers,
    callServerTool,
    sendMessage,
    updateModelContext,
    request,
  };
}
