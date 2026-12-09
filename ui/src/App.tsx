import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { explorerApi } from './api.js';
import { ArticleCanvas } from './components/ArticleCanvas.js';
import { CitationPreviewModal } from './components/CitationPreviewModal.js';
import { ImportModal } from './components/ImportModal.js';
import { NewSubjectDialog } from './components/NewSubjectDialog.js';
import { Sidebar } from './components/Sidebar.js';
import { TopNav } from './components/TopNav.js';
import { normalizeConceptLabel } from './concepts.js';
import type {
  Citation,
  CitationSnippet,
  GroundingKind,
  HostBridge,
  QueuedNodeRef,
  Subject,
  SubjectSummary,
  TreeNode,
} from './types.js';

export interface AppProps {
  bridge: HostBridge;
}

const GLOBAL_MAX_ACTIVE = 2;
const SIDEBAR_MIN_WIDTH = 200;
const SIDEBAR_MAX_WIDTH = 520;
const ToggleAuxPaneResultSchema = z.object({ isError: z.boolean().optional() }).passthrough();

function toPercentEncodedFileUri(absPath: string): string {
  const parts = absPath.split('/').map((seg, idx) => (idx === 0 && seg === '' ? '' : encodeURIComponent(seg)));
  return `file://${parts.join('/')}`;
}

function triggerDownload(filename: string, content: string, mimeType: string) {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(content).catch(() => {});
    }
    if (typeof navigator !== 'undefined' && !/jsdom/i.test(navigator.userAgent)) {
      const blob = new Blob([content], { type: mimeType });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    }
  } catch {
    // Fallback handled by toast
  }
}

export function App({ bridge }: AppProps) {
  const capabilities = bridge.getHostCapabilities();
  const canGenerate = Boolean(capabilities?.message);

  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [sidebarWidth, setSidebarWidth] = useState(260);
  const [subjects, setSubjects] = useState<SubjectSummary[]>([]);
  const [hostRoots, setHostRoots] = useState<string[]>([]);
  const [recentWorkspaceRoots, setRecentWorkspaceRoots] = useState<string[]>([]);
  const [activeSubject, setActiveSubject] = useState<Subject | null>(null);
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [newSubjectOpen, setNewSubjectOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [previewCitation, setPreviewCitation] = useState<Citation | null>(null);
  const [previewSnippet, setPreviewSnippet] = useState<CitationSnippet | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; undoToken?: string } | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const mountedRef = useRef(true);
  const activeSubjectIdRef = useRef<string | null>(null);
  const activeSubjectRevisionRef = useRef<number | null>(null);
  const activeNodeIdRef = useRef<string | null>(null);
  const lastConceptClickRef = useRef<{ key: string; at: number } | null>(null);
  const dispatchingRef = useRef(false);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isComposingRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeSubjectIdRef.current = activeSubject?.id ?? null;
    activeSubjectRevisionRef.current = activeSubject?.revision ?? null;
  }, [activeSubject?.id, activeSubject?.revision]);

  useEffect(() => {
    activeNodeIdRef.current = activeNodeId;
  }, [activeNodeId]);

  const dispatchQueuedWork = useCallback(
    async (queuedNodes: QueuedNodeRef[], currentActiveSlots: number) => {
      if (!canGenerate || !bridge.sendMessage || dispatchingRef.current) return;
      dispatchingRef.current = true;
      try {
        let slotsUsed = currentActiveSlots;
        for (const item of queuedNodes) {
          if (slotsUsed >= GLOBAL_MAX_ACTIVE) break;
          const res = await explorerApi.markNodeDispatched(
            bridge,
            item.subjectId,
            item.nodeId,
            item.attemptId,
          );
          if (!res.dispatched || !res.node) {
            slotsUsed = res.globalActiveSlotCount;
            break;
          }
          slotsUsed = res.globalActiveSlotCount;

          if (mountedRef.current && activeSubjectIdRef.current === item.subjectId) {
            const dispatchedNode = res.node;
            setActiveSubject((prev) =>
              prev && prev.id === item.subjectId
                ? { ...prev, nodes: { ...prev.nodes, [dispatchedNode.id]: dispatchedNode } }
                : prev,
            );
          }

          const lengthHint = item.targetWordCount
            ? ` Target length: ~${item.targetWordCount} words (within 15%: ${Math.round(item.targetWordCount * 0.85)}–${Math.round(item.targetWordCount * 1.15)} words).`
            : '';
          const prompt =
            item.queuedKind === 'verify'
              ? `Use the code-explorer skill to adversarially Re-verify node "${item.nodeId}" in subject "${item.subjectId}" with attemptId "${item.attemptId}". Call get_branch_context first, check every claim against the current codebase, and call save_verification_result.`
              : `Use the code-explorer skill to research and complete node "${item.nodeId}" in subject "${item.subjectId}" with attemptId "${item.attemptId}". Call get_branch_context first, verify all claims against the codebase, and call save_node_answer.${lengthHint}`;

          try {
            await bridge.sendMessage({
              role: 'user',
              content: [{ type: 'text', text: prompt }],
              _meta: { 'com.google.antigravity/message': { target: 'new' } },
            });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            try {
              const errRes = await explorerApi.markNodeError(
                bridge,
                item.subjectId,
                item.nodeId,
                item.attemptId,
                msg,
              );
              slotsUsed = Math.max(0, slotsUsed - 1);
              if (mountedRef.current && activeSubjectIdRef.current === item.subjectId) {
                setActiveSubject((prev) =>
                  prev && prev.id === item.subjectId
                    ? { ...prev, nodes: { ...prev.nodes, [errRes.node.id]: errRes.node } }
                    : prev,
                );
              }
            } catch {
              // Ignore secondary error
            }
          }
        }
      } finally {
        dispatchingRef.current = false;
      }
    },
    [bridge, canGenerate],
  );

  const syncFromOpen = useCallback(async () => {
    const res = await explorerApi.openExplorer(bridge);
    if (!mountedRef.current) return;
    setSubjects(res.index.subjects);
    setHostRoots(res.hostRoots);
    setRecentWorkspaceRoots(res.index.recentWorkspaceRoots ?? []);
    if (res.activeSubject) {
      const targetId =
        res.index.activeNodeId && res.activeSubject.nodes[res.index.activeNodeId]
          ? res.index.activeNodeId
          : res.activeSubject.rootNodeId;
      setActiveSubject(res.activeSubject);
      setActiveNodeId(targetId);
      setHistory([targetId]);
      setHistoryIndex(0);
    } else {
      setActiveSubject(null);
      setActiveNodeId(null);
      setHistory([]);
      setHistoryIndex(-1);
    }

    if (res.dispatchState.queuedNodes.length > 0) {
      await dispatchQueuedWork(
        res.dispatchState.queuedNodes,
        res.dispatchState.globalActiveSlotCount,
      );
    }
  }, [bridge, dispatchQueuedWork]);

  useEffect(() => {
    void syncFromOpen();
  }, [syncFromOpen]);

  const activeNode: TreeNode | null = useMemo(() => {
    if (!activeSubject || !activeNodeId) return null;
    return activeSubject.nodes[activeNodeId] ?? null;
  }, [activeSubject, activeNodeId]);

  const breadcrumbs: TreeNode[] = useMemo(() => {
    if (!activeSubject || !activeNodeId) return [];
    const trail: TreeNode[] = [];
    let cursor: string | null = activeNodeId;
    while (cursor) {
      const n: TreeNode | undefined = activeSubject.nodes[cursor];
      if (!n) break;
      trail.unshift(n);
      cursor = n.parentId;
    }
    return trail;
  }, [activeSubject, activeNodeId]);

  const navigateToNode = useCallback(
    async (nodeId: string, pushHistory = true) => {
      if (!activeSubject) return;
      setActiveNodeId(nodeId);
      if (pushHistory) {
        setHistory((prev) => {
          const next = prev.slice(0, historyIndex + 1);
          if (next[next.length - 1] !== nodeId) next.push(nodeId);
          setHistoryIndex(next.length - 1);
          return next;
        });
      }
      await explorerApi.setActiveSelection(bridge, activeSubject.id, nodeId);
      try {
        const { node } = await explorerApi.getNode(bridge, activeSubject.id, nodeId);
        if (!mountedRef.current) return;
        setActiveSubject((prev) =>
          prev && prev.id === activeSubject.id
            ? { ...prev, nodes: { ...prev.nodes, [node.id]: node } }
            : prev,
        );
      } catch {
        // Keep cached view
      }
    },
    [activeSubject, bridge, historyIndex],
  );

  const handleSelectSubject = useCallback(
    async (subjectId: string) => {
      const { subject } = await explorerApi.getSubject(bridge, subjectId);
      if (!mountedRef.current) return;
      setActiveSubject(subject);
      setActiveNodeId(subject.rootNodeId);
      setHistory([subject.rootNodeId]);
      setHistoryIndex(0);
      await explorerApi.setActiveSelection(bridge, subject.id, subject.rootNodeId);
    },
    [bridge],
  );

  const handleCreateSubject = useCallback(
    async (args: {
      initialQuestion: string;
      workspaceRoot?: string;
      grounding: GroundingKind;
    }) => {
      const created = await explorerApi.createSubject(bridge, args);
      if (!mountedRef.current) return;
      setActiveSubject(created.subject);
      setActiveNodeId(created.rootNodeId);
      setHistory([created.rootNodeId]);
      setHistoryIndex(0);
      const list = await explorerApi.listSubjects(bridge);
      if (!mountedRef.current) return;
      setSubjects(list.index.subjects);
      setRecentWorkspaceRoots(list.index.recentWorkspaceRoots ?? []);
      await dispatchQueuedWork(
        list.dispatchState.queuedNodes,
        list.dispatchState.globalActiveSlotCount,
      );
    },
    [bridge, dispatchQueuedWork],
  );

  const handleCreateBranch = useCallback(
    async (question: string, debounce = false) => {
      if (!activeSubject || !activeNodeId || !canGenerate) return;
      const normKey = `${activeNodeId}:${normalizeConceptLabel(question)}`;
      const now = Date.now();
      if (debounce && lastConceptClickRef.current) {
        if (
          lastConceptClickRef.current.key === normKey &&
          now - lastConceptClickRef.current.at < 500
        ) {
          return;
        }
      }
      lastConceptClickRef.current = { key: normKey, at: now };

      const res = await explorerApi.createPendingNode(bridge, {
        subjectId: activeSubject.id,
        parentId: activeNodeId,
        question,
      });
      if (!mountedRef.current) return;

      if (res.reused) {
        await navigateToNode(res.nodeId, true);
        return;
      }

      const { subject } = await explorerApi.getSubject(bridge, activeSubject.id, activeNodeId);
      if (!mountedRef.current) return;
      setActiveSubject(subject);

      const list = await explorerApi.listSubjects(bridge);
      if (!mountedRef.current) return;
      setSubjects(list.index.subjects);
      setRecentWorkspaceRoots(list.index.recentWorkspaceRoots ?? []);
      await dispatchQueuedWork(
        list.dispatchState.queuedNodes,
        list.dispatchState.globalActiveSlotCount,
      );
    },
    [activeNodeId, activeSubject, bridge, canGenerate, dispatchQueuedWork, navigateToNode],
  );

  const hasPendingInActiveSubject = useMemo(() => {
    if (!activeSubject) return false;
    return Object.values(activeSubject.nodes).some(
      (n) => n.status === 'queued' || n.status === 'researching' || n.status === 'verifying',
    );
  }, [activeSubject]);

  const pollSubjectStatus = useCallback(async () => {
    if (!activeSubjectIdRef.current) return;
    const subjId = activeSubjectIdRef.current;
    const status = await explorerApi.getSubjectStatus(
      bridge,
      subjId,
      activeNodeIdRef.current ?? undefined,
    );
    if (!mountedRef.current) return;
    setNowMs(Date.now());

    setActiveSubject((prev) => {
      if (!prev || prev.id !== subjId) return prev;
      if (status.revision !== prev.revision) {
        return prev; // Full refresh below
      }
      const nextNodes: Record<string, TreeNode> = {};
      for (const [id, node] of Object.entries(prev.nodes)) {
        const nextStatus = status.nodeStatuses[id] ?? node.status;
        const nextVerStatus = status.nodeVerificationStatuses[id] ?? node.verification.status;
        const isCurrent = id === activeNodeIdRef.current && status.activeNodeVerification;
        nextNodes[id] = {
          ...node,
          status: nextStatus,
          verification: isCurrent
            ? status.activeNodeVerification!
            : { ...node.verification, status: nextVerStatus },
        };
      }
      return { ...prev, nodes: nextNodes };
    });

    if (activeSubjectRevisionRef.current !== null && status.revision !== activeSubjectRevisionRef.current) {
      const [{ subject }, list] = await Promise.all([
        explorerApi.getSubject(bridge, subjId, activeNodeIdRef.current ?? undefined),
        explorerApi.listSubjects(bridge),
      ]);
      if (!mountedRef.current) return;
      setActiveSubject(subject);
      setSubjects(list.index.subjects);
    }

    if (status.queuedNodes.length > 0 && status.globalActiveSlotCount < GLOBAL_MAX_ACTIVE) {
      await dispatchQueuedWork(status.queuedNodes, status.globalActiveSlotCount);
    }
  }, [bridge, dispatchQueuedWork]);

  useEffect(() => {
    if (!hasPendingInActiveSubject) return;
    const id = setInterval(() => {
      void pollSubjectStatus();
    }, 1500);
    return () => clearInterval(id);
  }, [hasPendingInActiveSubject, pollSubjectStatus]);

  useEffect(() => {
    const onFocus = () => {
      if (isComposingRef.current) return;
      void pollSubjectStatus();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && !isComposingRef.current) {
        void pollSubjectStatus();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [pollSubjectStatus]);

  const handleReverify = useCallback(async () => {
    if (!activeSubject || !activeNodeId || !canGenerate) return;
    await explorerApi.markNodeVerifying(bridge, activeSubject.id, activeNodeId);
    const [{ subject }, list] = await Promise.all([
      explorerApi.getSubject(bridge, activeSubject.id, activeNodeId),
      explorerApi.listSubjects(bridge),
    ]);
    if (!mountedRef.current) return;
    setActiveSubject(subject);
    setSubjects(list.index.subjects);
    await dispatchQueuedWork(
      list.dispatchState.queuedNodes,
      list.dispatchState.globalActiveSlotCount,
    );
  }, [activeNodeId, activeSubject, bridge, canGenerate, dispatchQueuedWork]);

  const showToast = useCallback((message: string, undoToken?: string, timeoutMs = 10_000) => {
    if (undoTimerRef.current) {
      clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setToast({ message, undoToken });
    undoTimerRef.current = setTimeout(() => {
      if (mountedRef.current) setToast(null);
    }, timeoutMs);
  }, []);

  const handleChangeWordCount = useCallback(
    async (targetWordCount: number) => {
      if (!activeSubject || !activeNodeId || !canGenerate) return;
      try {
        await explorerApi.regenerateNodeWithLength(
          bridge,
          activeSubject.id,
          activeNodeId,
          targetWordCount,
        );
        const [{ subject }, list] = await Promise.all([
          explorerApi.getSubject(bridge, activeSubject.id, activeNodeId),
          explorerApi.listSubjects(bridge),
        ]);
        if (!mountedRef.current) return;
        setActiveSubject(subject);
        setSubjects(list.index.subjects);
        await dispatchQueuedWork(
          list.dispatchState.queuedNodes,
          list.dispatchState.globalActiveSlotCount,
        );
      } catch (err) {
        if (mountedRef.current) {
          showToast(err instanceof Error ? err.message : 'Failed to regenerate with target word count.');
        }
      }
    },
    [activeNodeId, activeSubject, bridge, canGenerate, dispatchQueuedWork, showToast],
  );

  const handleRetry = useCallback(async () => {
    if (!activeSubject || !activeNodeId || !canGenerate) return;
    await explorerApi.retryNodeWork(bridge, activeSubject.id, activeNodeId);
    const [{ subject }, list] = await Promise.all([
      explorerApi.getSubject(bridge, activeSubject.id, activeNodeId),
      explorerApi.listSubjects(bridge),
    ]);
    if (!mountedRef.current) return;
    setActiveSubject(subject);
    setSubjects(list.index.subjects);
    await dispatchQueuedWork(
      list.dispatchState.queuedNodes,
      list.dispatchState.globalActiveSlotCount,
    );
  }, [activeNodeId, activeSubject, bridge, canGenerate, dispatchQueuedWork]);

  const handleCancelWork = useCallback(async () => {
    if (!activeSubject || !activeNodeId) return;
    const targetNode = activeSubject.nodes[activeNodeId];
    const fallbackParent = targetNode?.parentId ?? activeSubject.rootNodeId;
    await explorerApi.cancelNodeWork(bridge, activeSubject.id, activeNodeId);
    const list = await explorerApi.listSubjects(bridge);
    if (!mountedRef.current) return;
    setSubjects(list.index.subjects);

    if (list.index.subjects.some((s) => s.id === activeSubject.id)) {
      const nextNode = fallbackParent;
      const { subject } = await explorerApi.getSubject(bridge, activeSubject.id, nextNode);
      if (!mountedRef.current) return;
      setActiveSubject(subject);
      setActiveNodeId(subject.nodes[nextNode] ? nextNode : subject.rootNodeId);
    } else {
      await syncFromOpen();
    }
  }, [activeNodeId, activeSubject, bridge, syncFromOpen]);

  const handlePruneNode = useCallback(
    async (nodeId: string) => {
      if (!activeSubject) return;
      const { snapshot } = await explorerApi.pruneSubtree(bridge, activeSubject.id, nodeId);
      const nextNodeId =
        activeNodeId && snapshot.removedNodes[activeNodeId] ? snapshot.parentId : activeNodeId;
      const [{ subject }, list] = await Promise.all([
        explorerApi.getSubject(bridge, activeSubject.id, nextNodeId ?? undefined),
        explorerApi.listSubjects(bridge),
      ]);
      if (!mountedRef.current) return;
      setActiveSubject(subject);
      setSubjects(list.index.subjects);
      if (nextNodeId && nextNodeId !== activeNodeId) {
        setActiveNodeId(nextNodeId);
      }
      showToast('Branch pruned.', snapshot.undoToken, 10_000);
    },
    [activeNodeId, activeSubject, bridge, showToast],
  );

  const handleUndoPrune = useCallback(
    async (undoToken: string) => {
      if (undoTimerRef.current) {
        clearTimeout(undoTimerRef.current);
        undoTimerRef.current = null;
      }
      setToast(null);
      try {
        const { subject } = await explorerApi.restoreSubtree(bridge, undoToken);
        const list = await explorerApi.listSubjects(bridge);
        if (!mountedRef.current) return;
        setActiveSubject(subject);
        setSubjects(list.index.subjects);
      } catch (err) {
        showToast(err instanceof Error ? err.message : 'Undo expired.');
      }
    },
    [bridge, showToast],
  );

  const handleDeleteSubject = useCallback(
    async (subjectId: string) => {
      await explorerApi.deleteSubject(bridge, subjectId);
      await syncFromOpen();
    },
    [bridge, syncFromOpen],
  );

  const handleOpenFullCitationFile = useCallback(
    async (citation: Citation) => {
      const fallbackText = `${citation.filePath}:${citation.startLine}-${citation.endLine}`;
      const absPath =
        citation.absolutePath ??
        (activeSubject?.workspaceRoot
          ? `${activeSubject.workspaceRoot.replace(/\/$/, '')}/${citation.filePath}`
          : '');

      if (!absPath || !bridge.request) {
        showToast(`Source: ${fallbackText}`);
        return;
      }

      try {
        const res = await bridge.request<{ isError?: boolean }>(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: toPercentEncodedFileUri(absPath) },
          },
          ToggleAuxPaneResultSchema,
        );
        if (res?.isError) {
          showToast(`Source: ${fallbackText}`);
        }
      } catch {
        showToast(`Source: ${fallbackText}`);
      }
    },
    [activeSubject?.workspaceRoot, bridge, showToast],
  );

  const handleOpenCitation = useCallback(
    async (citation: Citation) => {
      if (!activeSubject) {
        await handleOpenFullCitationFile(citation);
        return;
      }
      setPreviewCitation(citation);
      setPreviewSnippet(null);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const snippet = await explorerApi.readCitationSnippet(bridge, {
          subjectId: activeSubject.id,
          filePath: citation.filePath,
          startLine: citation.startLine,
          endLine: citation.endLine,
          contextLines: 8,
        });
        if (!mountedRef.current) return;
        setPreviewSnippet(snippet);
      } catch (err) {
        if (!mountedRef.current) return;
        setPreviewError(err instanceof Error ? err.message : 'Failed to load citation snippet.');
      } finally {
        if (mountedRef.current) setPreviewLoading(false);
      }
    },
    [activeSubject, bridge, handleOpenFullCitationFile],
  );

  const handleOpenCodeReference = useCallback(
    async (reference: string) => {
      if (!activeSubject) return;
      const placeholder: Citation = {
        filePath: reference,
        startLine: 1,
        endLine: 1,
        fileSha256: '',
        spanSha256: '',
      };
      setPreviewCitation(placeholder);
      setPreviewSnippet(null);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const snippet = await explorerApi.resolveCodeReference(bridge, {
          subjectId: activeSubject.id,
          reference,
          preferredFiles: activeNode?.citations.map((c) => c.filePath) ?? [],
          contextLines: 8,
        });
        if (!mountedRef.current) return;
        setPreviewCitation({
          filePath: snippet.filePath,
          absolutePath: snippet.absolutePath,
          startLine: snippet.startLine,
          endLine: snippet.endLine,
          symbol: reference,
          fileSha256: '',
          spanSha256: '',
        });
        setPreviewSnippet(snippet);
      } catch (err) {
        if (!mountedRef.current) return;
        setPreviewError(err instanceof Error ? err.message : `Could not locate "${reference}".`);
      } finally {
        if (mountedRef.current) setPreviewLoading(false);
      }
    },
    [activeNode?.citations, activeSubject, bridge],
  );

  const handleExportJson = useCallback(async () => {
    if (!activeSubject) return;
    const { json } = await explorerApi.exportSubjectJson(bridge, activeSubject.id);
    triggerDownload(`${activeSubject.title.replace(/[^a-z0-9-_]+/gi, '_') || 'subject'}.json`, json, 'application/json');
    showToast('Exported subject JSON.');
  }, [activeSubject, bridge, showToast]);

  const handleExportMarkdown = useCallback(async () => {
    if (!activeSubject) return;
    const { markdown } = await explorerApi.exportSubjectMarkdown(bridge, activeSubject.id);
    triggerDownload(`${activeSubject.title.replace(/[^a-z0-9-_]+/gi, '_') || 'subject'}.md`, markdown, 'text/markdown');
    showToast('Exported subject Markdown.');
  }, [activeSubject, bridge, showToast]);

  const handleImportJson = useCallback(
    async (json: string, rebaseWorkspaceRoot?: string) => {
      const { subject } = await explorerApi.importSubjectJson(bridge, json, rebaseWorkspaceRoot);
      const list = await explorerApi.listSubjects(bridge);
      if (!mountedRef.current) return;
      setSubjects(list.index.subjects);
      setRecentWorkspaceRoots(list.index.recentWorkspaceRoots ?? []);
      setActiveSubject(subject);
      setActiveNodeId(subject.rootNodeId);
      setHistory([subject.rootNodeId]);
      setHistoryIndex(0);
      await explorerApi.setActiveSelection(bridge, subject.id, subject.rootNodeId);
      showToast(`Imported "${subject.title}".`);
    },
    [bridge, showToast],
  );

  const handleBack = () => {
    if (historyIndex <= 0) return;
    const nextIdx = historyIndex - 1;
    setHistoryIndex(nextIdx);
    void navigateToNode(history[nextIdx], false);
  };

  const handleForward = () => {
    if (historyIndex >= history.length - 1) return;
    const nextIdx = historyIndex + 1;
    setHistoryIndex(nextIdx);
    void navigateToNode(history[nextIdx], false);
  };

  const handleStartResizeSidebar = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      const startX = e.clientX;
      const startWidth = sidebarWidth;
      const onMouseMove = (moveEvent: MouseEvent) => {
        const nextWidth = Math.min(
          SIDEBAR_MAX_WIDTH,
          Math.max(SIDEBAR_MIN_WIDTH, startWidth + (moveEvent.clientX - startX)),
        );
        setSidebarWidth(nextWidth);
      };
      const onMouseUp = () => {
        window.removeEventListener('mousemove', onMouseMove);
        window.removeEventListener('mouseup', onMouseUp);
      };
      window.addEventListener('mousemove', onMouseMove);
      window.addEventListener('mouseup', onMouseUp);
    },
    [sidebarWidth],
  );

  return (
    <div className="ce-shell">
      {sidebarOpen && (
        <>
          <Sidebar
            subjects={subjects}
            activeSubject={activeSubject}
            activeNodeId={activeNodeId}
            canGenerate={canGenerate}
            nowMs={nowMs}
            width={sidebarWidth}
            onOpenNewSubject={() => setNewSubjectOpen(true)}
            onSelectSubject={(id) => void handleSelectSubject(id)}
            onDeleteSubject={(id) => void handleDeleteSubject(id)}
            onSelectNode={(id) => void navigateToNode(id, true)}
            onPruneNode={(id) => void handlePruneNode(id)}
            onExportJson={() => void handleExportJson()}
            onOpenImport={() => setImportOpen(true)}
            onExportMarkdown={() => void handleExportMarkdown()}
          />
          <div
            className="ce-sidebar-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize sidebar"
            onMouseDown={handleStartResizeSidebar}
          />
        </>
      )}

      <div className="ce-workspace">
        <TopNav
          breadcrumbs={breadcrumbs}
          canGoBack={historyIndex > 0}
          canGoForward={historyIndex >= 0 && historyIndex < history.length - 1}
          hasParent={Boolean(activeNode?.parentId)}
          isRoot={!activeNode || activeNode.id === activeSubject?.rootNodeId}
          onToggleSidebar={() => setSidebarOpen((v) => !v)}
          onBack={handleBack}
          onForward={handleForward}
          onParent={() => activeNode?.parentId && void navigateToNode(activeNode.parentId, true)}
          onRoot={() => activeSubject && void navigateToNode(activeSubject.rootNodeId, true)}
          onSelectBreadcrumb={(id) => void navigateToNode(id, true)}
        />

        {activeSubject && activeNode ? (
          <ArticleCanvas
            subject={activeSubject}
            node={activeNode}
            canGenerate={canGenerate}
            nowMs={nowMs}
            onJumpToNode={(id) => void navigateToNode(id, true)}
            onBranchConcept={(label) => void handleCreateBranch(label, true)}
            onAskFollowUp={(q) => void handleCreateBranch(q, false)}
            onReverify={() => void handleReverify()}
            onChangeWordCount={(count) => void handleChangeWordCount(count)}
            onRetry={() => void handleRetry()}
            onCancelWork={() => void handleCancelWork()}
            onOpenCitation={(c) => void handleOpenCitation(c)}
            onOpenCodeReference={(ref) => void handleOpenCodeReference(ref)}
            onComposingChange={(composing) => {
              isComposingRef.current = composing;
            }}
          />
        ) : (
          <main className="ce-empty-state">
            <h1>Code Explorer</h1>
            <p>Start a new subject to explore this codebase as a verified concept tree.</p>
          </main>
        )}
      </div>

      <NewSubjectDialog
        open={newSubjectOpen}
        hostRoots={hostRoots}
        recentWorkspaceRoots={recentWorkspaceRoots}
        onClose={() => setNewSubjectOpen(false)}
        onBrowseDirectory={(dirPath) => explorerApi.listDirectory(bridge, dirPath)}
        onCreate={handleCreateSubject}
      />

      <ImportModal
        open={importOpen}
        hostRoots={hostRoots}
        recentWorkspaceRoots={recentWorkspaceRoots}
        onClose={() => setImportOpen(false)}
        onImport={handleImportJson}
      />

      <CitationPreviewModal
        citation={previewCitation}
        snippet={previewSnippet}
        loading={previewLoading}
        error={previewError}
        onClose={() => {
          setPreviewCitation(null);
          setPreviewSnippet(null);
          setPreviewError(null);
        }}
        onOpenFullFile={(c) => void handleOpenFullCitationFile(c)}
      />

      <div className="ce-toast-region" role="region" aria-label="Notifications" aria-live="polite">
        {toast && (
          <div className="ce-toast">
            <span>{toast.message}</span>
            {toast.undoToken && (
              <button type="button" onClick={() => void handleUndoPrune(toast.undoToken!)}>
                Undo
              </button>
            )}
            <button type="button" onClick={() => setToast(null)}>
              Close
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
