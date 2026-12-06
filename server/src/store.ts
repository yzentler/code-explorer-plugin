import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  createStatCache,
  deriveCitationAbsolutePath,
  evaluateNodeStaleness,
  resolveHostRoot,
  type StatCache,
  validateAndHashCitations,
  validateUserWorkspaceRoot,
} from './staleness.js';
import type {
  BranchContext,
  Citation,
  CitationInput,
  GroundingKind,
  NodeStatus,
  PrunedSubtreeSnapshot,
  QueuedNodeRef,
  ReadyNodeSnapshot,
  Subject,
  SubjectStatusSnapshot,
  SubjectSummary,
  TreeNode,
  VerificationStatus,
  WorkspaceIndex,
} from './types.js';

const LOCK_STALE_MS = 5000;
const LOCK_MAX_WAIT_MS = 4000;
const UNDO_BUFFER_LIMIT = 20;
const GLOBAL_MAX_ACTIVE_SLOTS = 2;

export interface ExplorerStoreOptions {
  dataDir: string;
  getHostRoots: () => Promise<string[]>;
}

export function extractConcepts(bodyMarkdown: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  const regex = /\[\[([^[\]\r\n]+)\]\]/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(bodyMarkdown)) !== null) {
    const label = match[1].trim();
    if (!label) continue;
    const key = label.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(label);
    }
  }
  return result;
}

function normalizeLabel(label: string): string {
  return label.trim().toLowerCase().replace(/\s+/g, ' ');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function addRecentWorkspaceRoot(existing: string[] | undefined, root: string): string[] {
  const prev = existing ?? [];
  if (!root) return prev;
  return [root, ...prev.filter((r) => r !== root)].slice(0, 10);
}

function writeFileAtomicSync(targetPath: string, data: string): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmpPath, data, 'utf8');
  fs.renameSync(tmpPath, targetPath);
}

export class ExplorerStore {
  private readonly dataDir: string;
  private readonly subjectsDir: string;
  private readonly indexPath: string;
  private readonly getHostRoots: () => Promise<string[]>;
  private readonly statCache: StatCache = createStatCache();
  private readonly mutexChains = new Map<string, Promise<unknown>>();
  private readonly undoBuffer: PrunedSubtreeSnapshot[] = [];

  constructor(options: ExplorerStoreOptions) {
    this.dataDir = path.resolve(options.dataDir);
    this.subjectsDir = path.join(this.dataDir, 'subjects');
    this.indexPath = path.join(this.dataDir, 'index.json');
    this.getHostRoots = options.getHostRoots;
  }

  private subjectPath(subjectId: string): string {
    return path.join(this.subjectsDir, `${subjectId}.json`);
  }

  private async runWithKeyMutex<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.mutexChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(() => next);
    this.mutexChains.set(key, tail);

    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.mutexChains.get(key) === tail) {
        this.mutexChains.delete(key);
      }
    }
  }

  private async withFileLock<T>(targetPath: string, fn: () => Promise<T>): Promise<T> {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const lockPath = `${targetPath}.lock`;
    const token = `${process.pid}:${crypto.randomUUID()}`;
    const deadline = Date.now() + LOCK_MAX_WAIT_MS;
    let delayMs = 2;

    while (true) {
      try {
        const fd = fs.openSync(lockPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY);
        try {
          fs.writeFileSync(fd, token, 'utf8');
        } finally {
          fs.closeSync(fd);
        }
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
        try {
          const stat = fs.statSync(lockPath);
          if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
            fs.rmSync(lockPath, { force: true });
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out waiting for lockfile: ${lockPath}`);
        }
        await sleep(delayMs);
        delayMs = Math.min(delayMs * 2, 40);
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const owner = fs.readFileSync(lockPath, 'utf8');
        if (owner === token) {
          fs.rmSync(lockPath, { force: true });
        }
      } catch {
        // Lock already removed
      }
    }
  }

  private readIndexSync(): WorkspaceIndex {
    if (!fs.existsSync(this.indexPath)) {
      return {
        version: 1,
        revision: 0,
        activeSubjectId: null,
        activeNodeId: null,
        subjects: [],
        recentWorkspaceRoots: [],
      };
    }
    const parsed = JSON.parse(fs.readFileSync(this.indexPath, 'utf8')) as WorkspaceIndex;
    return {
      ...parsed,
      recentWorkspaceRoots: parsed.recentWorkspaceRoots ?? [],
    };
  }

  private writeIndexSync(index: WorkspaceIndex, expectedRevision: number): WorkspaceIndex {
    if (index.revision !== expectedRevision) {
      throw new Error(`Index revision mismatch: expected ${expectedRevision}, got ${index.revision}`);
    }
    const updated: WorkspaceIndex = { ...index, revision: expectedRevision + 1 };
    writeFileAtomicSync(this.indexPath, JSON.stringify(updated, null, 2));
    return updated;
  }

  private readSubjectSync(subjectId: string): Subject {
    const file = this.subjectPath(subjectId);
    if (!fs.existsSync(file)) {
      throw new Error(`Subject not found: "${subjectId}"`);
    }
    return JSON.parse(fs.readFileSync(file, 'utf8')) as Subject;
  }

  private writeSubjectSync(subject: Subject, expectedRevision: number): Subject {
    if (subject.revision !== expectedRevision) {
      throw new Error(
        `Subject "${subject.id}" revision mismatch: expected ${expectedRevision}, got ${subject.revision}`,
      );
    }
    const updated: Subject = { ...subject, revision: expectedRevision + 1 };
    writeFileAtomicSync(this.subjectPath(subject.id), JSON.stringify(updated, null, 2));
    return updated;
  }

  private async mutateIndex<T>(fn: (index: WorkspaceIndex) => { nextIndex: WorkspaceIndex; result: T } | Promise<{ nextIndex: WorkspaceIndex; result: T }>): Promise<T> {
    return this.runWithKeyMutex('__index__', () =>
      this.withFileLock(this.indexPath, async () => {
        const current = this.readIndexSync();
        const { nextIndex, result } = await fn(current);
        this.writeIndexSync(nextIndex, current.revision);
        return result;
      }),
    );
  }

  private async mutateSubject<T>(
    subjectId: string,
    fn: (subject: Subject) => { nextSubject: Subject; result: T; syncIndexSummary?: boolean } | Promise<{ nextSubject: Subject; result: T; syncIndexSummary?: boolean }>,
  ): Promise<T> {
    return this.runWithKeyMutex(`subject:${subjectId}`, () =>
      this.withFileLock(this.subjectPath(subjectId), async () => {
        const current = this.readSubjectSync(subjectId);
        const { nextSubject, result, syncIndexSummary } = await fn(current);
        const written = this.writeSubjectSync(nextSubject, current.revision);
        if (syncIndexSummary) {
          await this.mutateIndex((index) => {
            const summary: SubjectSummary = {
              id: written.id,
              title: written.title,
              workspaceRoot: written.workspaceRoot,
              nodeCount: Object.keys(written.nodes).length,
              updatedAt: written.updatedAt,
            };
            const existingIdx = index.subjects.findIndex((s) => s.id === written.id);
            const subjects = [...index.subjects];
            if (existingIdx >= 0) subjects[existingIdx] = summary;
            else subjects.unshift(summary);
            return { nextIndex: { ...index, subjects }, result: undefined };
          });
        }
        return result;
      }),
    );
  }

  async listSubjects(): Promise<WorkspaceIndex> {
    return this.readIndexSync();
  }

  async setActiveSelection(activeSubjectId: string | null, activeNodeId: string | null): Promise<WorkspaceIndex> {
    return this.mutateIndex((index) => ({
      nextIndex: { ...index, activeSubjectId, activeNodeId },
      result: { ...index, activeSubjectId, activeNodeId, revision: index.revision + 1 },
    }));
  }

  async createSubject(input: {
    initialQuestion: string;
    workspaceRoot?: string;
    title?: string;
    grounding?: GroundingKind;
  }): Promise<{ subject: Subject; rootNodeId: string; attemptId: string }> {
    const question = input.initialQuestion.trim();
    if (!question) {
      throw new Error('initialQuestion is required.');
    }

    const grounding: GroundingKind = input.grounding ?? 'codebase';
    let authoritativeRoot = '';
    if (grounding !== 'conceptual') {
      const hostRoots = await this.getHostRoots();
      if (hostRoots.length > 0) {
        const target = input.workspaceRoot || hostRoots[0] || '';
        authoritativeRoot = resolveHostRoot(target, hostRoots);
      } else {
        authoritativeRoot = validateUserWorkspaceRoot(input.workspaceRoot ?? '');
      }
    }

    const now = new Date().toISOString();
    const subjectId = crypto.randomUUID();
    const rootNodeId = crypto.randomUUID();
    const attemptId = crypto.randomUUID();
    const displayTitle = (input.title?.trim() || question).slice(0, 100);

    const rootNode: TreeNode = {
      id: rootNodeId,
      subjectId,
      parentId: null,
      childIds: [],
      question,
      title: displayTitle,
      summary: '',
      bodyMarkdown: '',
      concepts: [],
      grounding,
      status: 'queued',
      queuedKind: 'research',
      activeAttemptId: attemptId,
      citations: [],
      verification: {
        status: grounding === 'conceptual' ? 'conceptual' : 'verified',
        verifiedAt: now,
        notes: '',
        changedFiles: [],
      },
      createdAt: now,
      updatedAt: now,
    };

    const subject: Subject = {
      id: subjectId,
      revision: 0,
      title: displayTitle,
      workspaceRoot: authoritativeRoot,
      rootNodeId,
      nodes: { [rootNodeId]: rootNode },
      createdAt: now,
      updatedAt: now,
    };

    const written = await this.runWithKeyMutex(`subject:${subjectId}`, () =>
      this.withFileLock(this.subjectPath(subjectId), async () =>
        this.writeSubjectSync(subject, 0),
      ),
    );

    await this.mutateIndex((index) => ({
      nextIndex: {
        ...index,
        activeSubjectId: subjectId,
        activeNodeId: rootNodeId,
        recentWorkspaceRoots: addRecentWorkspaceRoot(index.recentWorkspaceRoots, written.workspaceRoot),
        subjects: [
          {
            id: subjectId,
            title: written.title,
            workspaceRoot: written.workspaceRoot,
            nodeCount: 1,
            updatedAt: now,
          },
          ...index.subjects,
        ],
      },
      result: undefined,
    }));

    return { subject: written, rootNodeId, attemptId };
  }

  async deleteSubject(subjectId: string): Promise<void> {
    await this.runWithKeyMutex(`subject:${subjectId}`, () =>
      this.withFileLock(this.subjectPath(subjectId), async () => {
        fs.rmSync(this.subjectPath(subjectId), { force: true });
      }),
    );

    await this.mutateIndex((index) => {
      const remaining = index.subjects.filter((s) => s.id !== subjectId);
      const isCurrent = index.activeSubjectId === subjectId;
      const nextActiveSubjectId = isCurrent ? (remaining[0]?.id ?? null) : index.activeSubjectId;
      let nextActiveNodeId = isCurrent ? null : index.activeNodeId;
      if (isCurrent && nextActiveSubjectId) {
        try {
          nextActiveNodeId = this.readSubjectSync(nextActiveSubjectId).rootNodeId;
        } catch {
          nextActiveNodeId = null;
        }
      }
      return {
        nextIndex: {
          ...index,
          activeSubjectId: nextActiveSubjectId,
          activeNodeId: nextActiveNodeId,
          subjects: remaining,
        },
        result: undefined,
      };
    });
  }

  private collectGlobalDispatchStateSync(): {
    globalActiveSlotCount: number;
    queuedNodes: QueuedNodeRef[];
  } {
    const index = this.readIndexSync();
    let activeCount = 0;
    const queuedNodes: QueuedNodeRef[] = [];

    for (const summary of index.subjects) {
      let subject: Subject;
      try {
        subject = this.readSubjectSync(summary.id);
      } catch {
        continue;
      }
      for (const node of Object.values(subject.nodes)) {
        if (node.status === 'researching' || node.status === 'verifying') {
          activeCount += 1;
        } else if (node.status === 'queued' && node.queuedKind && node.activeAttemptId) {
          queuedNodes.push({
            subjectId: subject.id,
            nodeId: node.id,
            queuedKind: node.queuedKind,
            attemptId: node.activeAttemptId,
            ...(node.targetWordCount ? { targetWordCount: node.targetWordCount } : {}),
          });
        }
      }
    }

    return { globalActiveSlotCount: activeCount, queuedNodes };
  }

  async createPendingNode(input: {
    subjectId: string;
    parentId: string;
    question: string;
    title?: string;
    grounding?: GroundingKind;
  }): Promise<{ nodeId: string; attemptId: string; reused: boolean; node: TreeNode }> {
    const question = input.question.trim();
    if (!question) {
      throw new Error('question is required.');
    }

    return this.mutateSubject<{
      nodeId: string;
      attemptId: string;
      reused: boolean;
      node: TreeNode;
    }>(input.subjectId, (subject) => {
      const parent = subject.nodes[input.parentId];
      if (!parent) {
        throw new Error(`Parent node "${input.parentId}" not found in subject "${input.subjectId}".`);
      }

      const normQuestion = normalizeLabel(question);
      const normTitle = input.title ? normalizeLabel(input.title) : null;

      for (const childId of parent.childIds) {
        const child = subject.nodes[childId];
        if (!child) continue;
        const childNormQ = normalizeLabel(child.question);
        const childNormT = normalizeLabel(child.title);
        if (
          childNormQ === normQuestion ||
          childNormT === normQuestion ||
          (normTitle !== null && (childNormT === normTitle || childNormQ === normTitle))
        ) {
          return {
            nextSubject: subject,
            result: {
              nodeId: child.id,
              attemptId: child.activeAttemptId ?? '',
              reused: true,
              node: child,
            },
          };
        }
      }

      const now = new Date().toISOString();
      const nodeId = crypto.randomUUID();
      const attemptId = crypto.randomUUID();
      const displayTitle = (input.title?.trim() || question).slice(0, 100);
      const grounding: GroundingKind = input.grounding ?? (subject.workspaceRoot ? 'codebase' : 'conceptual');

      const newNode: TreeNode = {
        id: nodeId,
        subjectId: subject.id,
        parentId: parent.id,
        childIds: [],
        question,
        title: displayTitle,
        summary: '',
        bodyMarkdown: '',
        concepts: [],
        grounding,
        status: 'queued',
        queuedKind: 'research',
        activeAttemptId: attemptId,
        citations: [],
        verification: {
          status: grounding === 'conceptual' ? 'conceptual' : 'verified',
          verifiedAt: now,
          notes: '',
          changedFiles: [],
        },
        createdAt: now,
        updatedAt: now,
      };

      const nextSubject: Subject = {
        ...subject,
        updatedAt: now,
        nodes: {
          ...subject.nodes,
          [parent.id]: {
            ...parent,
            childIds: [...parent.childIds, nodeId],
            updatedAt: now,
          },
          [nodeId]: newNode,
        },
      };

      return {
        nextSubject,
        syncIndexSummary: true,
        result: { nodeId, attemptId, reused: false, node: newNode },
      };
    });
  }

  async markNodeDispatched(
    subjectId: string,
    nodeId: string,
    attemptId: string,
  ): Promise<{
    dispatched: boolean;
    reason?: 'capacity_full';
    globalActiveSlotCount: number;
    node?: TreeNode;
  }> {
    return this.runWithKeyMutex('__dispatch__', () =>
      this.mutateSubject<{
        dispatched: boolean;
        reason?: 'capacity_full';
        globalActiveSlotCount: number;
        node?: TreeNode;
      }>(subjectId, (subject) => {
        const node = subject.nodes[nodeId];
        if (!node) {
          throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
        }
        if (node.status !== 'queued') {
          throw new Error(
            `Cannot dispatch node "${nodeId}": expected status "queued", got "${node.status}".`,
          );
        }
        if (!attemptId || node.activeAttemptId !== attemptId) {
          throw new Error(`Invalid or stale attemptId for dispatching node "${nodeId}".`);
        }

        const { globalActiveSlotCount } = this.collectGlobalDispatchStateSync();
        if (globalActiveSlotCount >= GLOBAL_MAX_ACTIVE_SLOTS) {
          return {
            nextSubject: subject,
            result: {
              dispatched: false,
              reason: 'capacity_full',
              globalActiveSlotCount,
            },
          };
        }

        const now = new Date().toISOString();
        const nextStatus: NodeStatus = node.queuedKind === 'verify' ? 'verifying' : 'researching';
        const updatedNode: TreeNode = {
          ...node,
          status: nextStatus,
          queuedKind: undefined,
          dispatchedAt: now,
          errorMessage: undefined,
          updatedAt: now,
        };

        return {
          nextSubject: {
            ...subject,
            updatedAt: now,
            nodes: { ...subject.nodes, [nodeId]: updatedNode },
          },
          result: {
            dispatched: true,
            globalActiveSlotCount: globalActiveSlotCount + 1,
            node: updatedNode,
          },
        };
      }),
    );
  }

  async saveNodeAnswer(input: {
    subjectId: string;
    nodeId: string;
    attemptId: string;
    title: string;
    summary: string;
    bodyMarkdown: string;
    grounding: GroundingKind;
    citations: CitationInput[];
    verificationNotes: string;
  }): Promise<TreeNode> {
    return this.mutateSubject<TreeNode>(input.subjectId, (subject) => {
      const node = subject.nodes[input.nodeId];
      if (!node) {
        throw new Error(`Node "${input.nodeId}" not found in subject "${input.subjectId}".`);
      }
      if (node.status !== 'researching') {
        throw new Error(
          `Cannot save answer for node "${input.nodeId}": expected status "researching", got "${node.status}".`,
        );
      }
      if (!input.attemptId || node.activeAttemptId !== input.attemptId) {
        throw new Error(`Invalid or stale attemptId for saving node "${input.nodeId}".`);
      }

      if (input.grounding === 'codebase' && input.citations.length === 0) {
        throw new Error('Codebase-grounded answers require at least one valid citation.');
      }

      const validatedCitations: Citation[] =
        input.grounding === 'conceptual'
          ? []
          : validateAndHashCitations(input.citations, subject.workspaceRoot);

      const now = new Date().toISOString();
      const title = input.title.trim() || node.title;
      const updatedNode: TreeNode = {
        ...node,
        title,
        summary: input.summary.trim(),
        bodyMarkdown: input.bodyMarkdown,
        concepts: extractConcepts(input.bodyMarkdown),
        grounding: input.grounding,
        status: 'ready',
        queuedKind: undefined,
        dispatchedAt: undefined,
        activeAttemptId: undefined,
        errorMessage: undefined,
        citations: validatedCitations,
        verification: {
          status: input.grounding === 'conceptual' ? 'conceptual' : 'verified',
          verifiedAt: now,
          notes: input.verificationNotes.trim(),
          changedFiles: [],
        },
        updatedAt: now,
      };

      const isRoot = node.id === subject.rootNodeId;
      return {
        nextSubject: {
          ...subject,
          title: isRoot ? title : subject.title,
          updatedAt: now,
          nodes: { ...subject.nodes, [node.id]: updatedNode },
        },
        syncIndexSummary: isRoot,
        result: updatedNode,
      };
    });
  }

  async retryNodeWork(subjectId: string, nodeId: string): Promise<TreeNode> {
    return this.mutateSubject(subjectId, (subject) => {
      const node = subject.nodes[nodeId];
      if (!node) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }
      if (node.status === 'ready') {
        throw new Error(`Cannot retry node "${nodeId}" because it is already ready.`);
      }

      const now = new Date().toISOString();
      const queuedKind =
        node.queuedKind ?? (node.status === 'verifying' || node.previousReadyState ? 'verify' : 'research');
      const updatedNode: TreeNode = {
        ...node,
        status: 'queued',
        queuedKind,
        dispatchedAt: undefined,
        activeAttemptId: crypto.randomUUID(),
        errorMessage: undefined,
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: { ...subject.nodes, [nodeId]: updatedNode },
        },
        result: updatedNode,
      };
    });
  }

  async markNodeError(
    subjectId: string,
    nodeId: string,
    attemptId: string,
    errorMessage: string,
  ): Promise<TreeNode> {
    return this.mutateSubject(subjectId, (subject) => {
      const node = subject.nodes[nodeId];
      if (!node) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }
      if (node.status !== 'queued' && node.status !== 'researching' && node.status !== 'verifying') {
        throw new Error(`Cannot mark error on node "${nodeId}" with status "${node.status}".`);
      }
      if (!attemptId || node.activeAttemptId !== attemptId) {
        throw new Error(`Invalid or stale attemptId for marking error on node "${nodeId}".`);
      }

      const now = new Date().toISOString();
      const updatedNode: TreeNode = {
        ...node,
        status: 'error',
        errorMessage,
        dispatchedAt: undefined,
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: { ...subject.nodes, [nodeId]: updatedNode },
        },
        result: updatedNode,
      };
    });
  }

  async markNodeVerifying(subjectId: string, nodeId: string): Promise<TreeNode> {
    return this.mutateSubject(subjectId, (subject) => {
      const node = subject.nodes[nodeId];
      if (!node) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }
      if (node.status !== 'ready') {
        throw new Error(`Cannot re-verify node "${nodeId}" while status is "${node.status}".`);
      }

      const now = new Date().toISOString();
      const snapshot: ReadyNodeSnapshot = {
        title: node.title,
        summary: node.summary,
        bodyMarkdown: node.bodyMarkdown,
        concepts: [...node.concepts],
        grounding: node.grounding,
        citations: node.citations.map((c) => ({ ...c })),
        verification: { ...node.verification, changedFiles: [...node.verification.changedFiles] },
      };

      const updatedNode: TreeNode = {
        ...node,
        status: 'queued',
        queuedKind: 'verify',
        dispatchedAt: undefined,
        activeAttemptId: crypto.randomUUID(),
        previousReadyState: snapshot,
        errorMessage: undefined,
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: { ...subject.nodes, [nodeId]: updatedNode },
        },
        result: updatedNode,
      };
    });
  }

  async regenerateNodeWithLength(
    subjectId: string,
    nodeId: string,
    targetWordCount: number,
  ): Promise<TreeNode> {
    if (!Number.isInteger(targetWordCount) || targetWordCount < 50 || targetWordCount > 5000) {
      throw new Error('targetWordCount must be an integer between 50 and 5000.');
    }
    return this.mutateSubject(subjectId, (subject) => {
      const node = subject.nodes[nodeId];
      if (!node) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }
      if (node.status !== 'ready') {
        throw new Error(`Cannot regenerate node "${nodeId}" while status is "${node.status}".`);
      }

      const now = new Date().toISOString();
      const snapshot: ReadyNodeSnapshot = {
        title: node.title,
        summary: node.summary,
        bodyMarkdown: node.bodyMarkdown,
        concepts: [...node.concepts],
        grounding: node.grounding,
        citations: node.citations.map((c) => ({ ...c })),
        verification: { ...node.verification, changedFiles: [...node.verification.changedFiles] },
      };

      const updatedNode: TreeNode = {
        ...node,
        status: 'queued',
        queuedKind: 'research',
        targetWordCount,
        dispatchedAt: undefined,
        activeAttemptId: crypto.randomUUID(),
        previousReadyState: snapshot,
        errorMessage: undefined,
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: { ...subject.nodes, [nodeId]: updatedNode },
        },
        result: updatedNode,
      };
    });
  }

  async saveVerificationResult(input: {
    subjectId: string;
    nodeId: string;
    attemptId: string;
    verificationStatus: 'verified' | 'discrepancy_found' | 'conceptual';
    notes: string;
    discrepancySummary?: string;
    bodyMarkdown?: string;
    citations?: CitationInput[];
  }): Promise<TreeNode> {
    return this.mutateSubject<TreeNode>(input.subjectId, (subject) => {
      const node = subject.nodes[input.nodeId];
      if (!node) {
        throw new Error(`Node "${input.nodeId}" not found in subject "${input.subjectId}".`);
      }
      if (node.status !== 'verifying') {
        throw new Error(
          `Cannot save verification for node "${input.nodeId}": expected status "verifying", got "${node.status}".`,
        );
      }
      if (!input.attemptId || node.activeAttemptId !== input.attemptId) {
        throw new Error(`Invalid or stale attemptId for verifying node "${input.nodeId}".`);
      }

      let nextCitations: Citation[];
      if (input.citations !== undefined) {
        if (input.verificationStatus === 'verified' && input.citations.length === 0) {
          throw new Error('Verified codebase node requires at least one valid citation.');
        }
        nextCitations =
          input.verificationStatus === 'conceptual'
            ? []
            : validateAndHashCitations(input.citations, subject.workspaceRoot);
      } else {
        nextCitations = node.citations;
      }

      const nextBody = input.bodyMarkdown ?? node.bodyMarkdown;
      const now = new Date().toISOString();
      const updatedNode: TreeNode = {
        ...node,
        bodyMarkdown: nextBody,
        concepts: extractConcepts(nextBody),
        grounding: input.verificationStatus === 'conceptual' ? 'conceptual' : node.grounding,
        status: 'ready',
        queuedKind: undefined,
        dispatchedAt: undefined,
        activeAttemptId: undefined,
        previousReadyState: undefined,
        errorMessage: undefined,
        citations: nextCitations,
        verification: {
          status: input.verificationStatus,
          verifiedAt: now,
          notes: input.notes.trim(),
          changedFiles: [],
          ...(input.discrepancySummary ? { discrepancySummary: input.discrepancySummary } : {}),
        },
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: { ...subject.nodes, [node.id]: updatedNode },
        },
        result: updatedNode,
      };
    });
  }

  async cancelNodeWork(subjectId: string, nodeId: string): Promise<TreeNode | null> {
    const subjectSnapshot = this.readSubjectSync(subjectId);
    const target = subjectSnapshot.nodes[nodeId];
    if (!target) {
      throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
    }

    // Uncompleted initial pending/errored root -> delete whole empty subject
    if (nodeId === subjectSnapshot.rootNodeId && !target.previousReadyState) {
      await this.deleteSubject(subjectId);
      return null;
    }

    return this.mutateSubject(subjectId, (subject) => {
      const node = subject.nodes[nodeId];
      if (!node) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }

      const now = new Date().toISOString();
      if (node.previousReadyState) {
        const prev = node.previousReadyState;
        const restored: TreeNode = {
          ...node,
          title: prev.title,
          summary: prev.summary,
          bodyMarkdown: prev.bodyMarkdown,
          concepts: [...prev.concepts],
          grounding: prev.grounding,
          citations: prev.citations.map((c) => ({ ...c })),
          verification: { ...prev.verification, changedFiles: [...prev.verification.changedFiles] },
          status: 'ready',
          queuedKind: undefined,
          dispatchedAt: undefined,
          activeAttemptId: undefined,
          previousReadyState: undefined,
          errorMessage: undefined,
          updatedAt: now,
        };
        return {
          nextSubject: {
            ...subject,
            updatedAt: now,
            nodes: { ...subject.nodes, [nodeId]: restored },
          },
          result: restored,
        };
      }

      // Remove pending/errored child from parent
      const nextNodes = { ...subject.nodes };
      delete nextNodes[nodeId];
      if (node.parentId && nextNodes[node.parentId]) {
        nextNodes[node.parentId] = {
          ...nextNodes[node.parentId],
          childIds: nextNodes[node.parentId].childIds.filter((id) => id !== nodeId),
          updatedAt: now,
        };
      }

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: nextNodes,
        },
        syncIndexSummary: true,
        result: null,
      };
    });
  }

  async getBranchContext(subjectId: string, nodeId: string): Promise<BranchContext> {
    const subject = this.readSubjectSync(subjectId);
    const target = subject.nodes[nodeId];
    if (!target) {
      throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
    }

    const ancestors: BranchContext['ancestors'] = [];
    let cursorId = target.parentId;
    while (cursorId) {
      const anc = subject.nodes[cursorId];
      if (!anc) break;
      ancestors.unshift({
        id: anc.id,
        title: anc.title,
        question: anc.question,
        summary: anc.summary,
        citedFiles: anc.citations.map((c) => c.filePath),
      });
      cursorId = anc.parentId;
    }

    const existingChildTitles = target.childIds
      .map((id) => subject.nodes[id]?.title)
      .filter((t): t is string => Boolean(t));

    return {
      subjectId: subject.id,
      workspaceRoot: subject.workspaceRoot,
      targetNodeId: target.id,
      targetQuestion: target.question,
      targetStatus: target.status,
      ...(target.activeAttemptId ? { activeAttemptId: target.activeAttemptId } : {}),
      ...(target.targetWordCount
        ? {
            targetWordCount: target.targetWordCount,
            targetWordRange: {
              min: Math.round(target.targetWordCount * 0.85),
              max: Math.round(target.targetWordCount * 1.15),
            },
          }
        : {}),
      ...(target.status === 'verifying' || target.queuedKind === 'verify'
        ? {
            targetTitle: target.title,
            targetBodyMarkdown: target.bodyMarkdown,
            targetCitations: target.citations,
          }
        : {}),
      existingChildTitles,
      ancestors,
    };
  }

  async createAndSaveChildNode(input: {
    subjectId: string;
    parentNodeId: string;
    question: string;
    title: string;
    summary: string;
    bodyMarkdown: string;
    grounding: GroundingKind;
    citations: CitationInput[];
    verificationNotes: string;
  }): Promise<TreeNode> {
    return this.mutateSubject<TreeNode>(input.subjectId, (subject) => {
      const parent = subject.nodes[input.parentNodeId];
      if (!parent) {
        throw new Error(
          `Parent node "${input.parentNodeId}" not found in subject "${input.subjectId}".`,
        );
      }

      if (input.grounding === 'codebase' && input.citations.length === 0) {
        throw new Error('Codebase-grounded answers require at least one valid citation.');
      }

      const validatedCitations: Citation[] =
        input.grounding === 'conceptual'
          ? []
          : validateAndHashCitations(input.citations, subject.workspaceRoot);

      const now = new Date().toISOString();
      const nodeId = crypto.randomUUID();
      const childNode: TreeNode = {
        id: nodeId,
        subjectId: subject.id,
        parentId: parent.id,
        childIds: [],
        question: input.question.trim(),
        title: input.title.trim() || input.question.trim().slice(0, 100),
        summary: input.summary.trim(),
        bodyMarkdown: input.bodyMarkdown,
        concepts: extractConcepts(input.bodyMarkdown),
        grounding: input.grounding,
        status: 'ready',
        citations: validatedCitations,
        verification: {
          status: input.grounding === 'conceptual' ? 'conceptual' : 'verified',
          verifiedAt: now,
          notes: input.verificationNotes.trim(),
          changedFiles: [],
        },
        createdAt: now,
        updatedAt: now,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: {
            ...subject.nodes,
            [parent.id]: {
              ...parent,
              childIds: [...parent.childIds, nodeId],
              updatedAt: now,
            },
            [nodeId]: childNode,
          },
        },
        syncIndexSummary: true,
        result: childNode,
      };
    });
  }

  async pruneSubtree(subjectId: string, nodeId: string): Promise<PrunedSubtreeSnapshot> {
    const snapshot = await this.mutateSubject(subjectId, (subject) => {
      const target = subject.nodes[nodeId];
      if (!target) {
        throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
      }
      if (nodeId === subject.rootNodeId || !target.parentId) {
        throw new Error('Cannot prune the root node. Delete the subject instead.');
      }

      const parent = subject.nodes[target.parentId];
      if (!parent) {
        throw new Error(`Parent node "${target.parentId}" not found.`);
      }

      const insertIndex = Math.max(0, parent.childIds.indexOf(nodeId));
      const removedNodes: Record<string, TreeNode> = {};
      const stack = [nodeId];
      while (stack.length > 0) {
        const currId = stack.pop()!;
        const curr = subject.nodes[currId];
        if (!curr) continue;
        removedNodes[currId] = curr;
        for (const cid of curr.childIds) {
          stack.push(cid);
        }
      }

      const now = new Date().toISOString();
      const nextNodes = { ...subject.nodes };
      for (const remId of Object.keys(removedNodes)) {
        delete nextNodes[remId];
      }
      nextNodes[parent.id] = {
        ...parent,
        childIds: parent.childIds.filter((id) => id !== nodeId),
        updatedAt: now,
      };

      const snap: PrunedSubtreeSnapshot = {
        undoToken: crypto.randomUUID(),
        subjectId: subject.id,
        rootPrunedNodeId: nodeId,
        parentId: parent.id,
        insertIndex,
        removedNodes,
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: nextNodes,
        },
        syncIndexSummary: true,
        result: snap,
      };
    });

    this.undoBuffer.push(snapshot);
    if (this.undoBuffer.length > UNDO_BUFFER_LIMIT) {
      this.undoBuffer.shift();
    }

    // Update activeNodeId if it was inside the pruned subtree
    const idx = await this.listSubjects();
    if (idx.activeSubjectId === subjectId && idx.activeNodeId && snapshot.removedNodes[idx.activeNodeId]) {
      await this.setActiveSelection(subjectId, snapshot.parentId);
    }

    return snapshot;
  }

  async restoreSubtree(undoToken: string): Promise<Subject> {
    const snapIdx = this.undoBuffer.findIndex((s) => s.undoToken === undoToken);
    if (snapIdx < 0) {
      throw new Error('Undo snapshot expired or unavailable (server may have restarted).');
    }
    const snapshot = this.undoBuffer[snapIdx];

    const restored = await this.mutateSubject(snapshot.subjectId, (subject) => {
      const parent = subject.nodes[snapshot.parentId];
      if (!parent) {
        throw new Error(`Cannot restore subtree: parent node "${snapshot.parentId}" no longer exists.`);
      }

      const now = new Date().toISOString();
      const nextChildIds = [...parent.childIds];
      if (!nextChildIds.includes(snapshot.rootPrunedNodeId)) {
        const idx = Math.min(snapshot.insertIndex, nextChildIds.length);
        nextChildIds.splice(idx, 0, snapshot.rootPrunedNodeId);
      }

      const nextNodes: Record<string, TreeNode> = {
        ...subject.nodes,
        ...snapshot.removedNodes,
        [parent.id]: {
          ...parent,
          childIds: nextChildIds,
          updatedAt: now,
        },
      };

      return {
        nextSubject: {
          ...subject,
          updatedAt: now,
          nodes: nextNodes,
        },
        syncIndexSummary: true,
        result: {
          ...subject,
          revision: subject.revision + 1,
          updatedAt: now,
          nodes: nextNodes,
        },
      };
    });

    this.undoBuffer.splice(snapIdx, 1);
    return restored;
  }

  async exportSubjectJson(subjectId: string): Promise<string> {
    const subject = this.readSubjectSync(subjectId);
    return JSON.stringify(subject, null, 2);
  }

  async importSubjectJson(rawJson: string, rebaseWorkspaceRoot?: string): Promise<Subject> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new Error('Invalid JSON payload for import.');
    }

    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Import payload must be a JSON subject object.');
    }
    const candidate = parsed as Partial<Subject>;
    if (
      typeof candidate.title !== 'string' ||
      typeof candidate.rootNodeId !== 'string' ||
      !candidate.nodes ||
      typeof candidate.nodes !== 'object'
    ) {
      throw new Error('Import subject missing required fields (title, rootNodeId, nodes).');
    }

    const rootNode = candidate.nodes[candidate.rootNodeId];
    if (!rootNode || rootNode.parentId !== null) {
      throw new Error('Import subject invalid rootNodeId: root missing or has non-null parentId.');
    }

    // Validate acyclic tree reachable from rootNodeId
    const visited = new Set<string>();
    const validateDfs = (nodeId: string, expectedParentId: string | null) => {
      if (visited.has(nodeId)) {
        throw new Error(`Import subject contains a cycle at node "${nodeId}".`);
      }
      const node = candidate.nodes![nodeId];
      if (!node || typeof node.title !== 'string' || !Array.isArray(node.childIds)) {
        throw new Error(`Import subject contains malformed node "${nodeId}".`);
      }
      if (node.parentId !== expectedParentId) {
        throw new Error(`Import subject parent mismatch on node "${nodeId}".`);
      }
      visited.add(nodeId);
      for (const cid of node.childIds) {
        validateDfs(cid, nodeId);
      }
    };
    validateDfs(candidate.rootNodeId, null);

    if (visited.size !== Object.keys(candidate.nodes).length) {
      throw new Error('Import subject contains disconnected or cyclic nodes unreachable from rootNodeId.');
    }

    const allNodes = Object.values(candidate.nodes);
    const hasCodebaseGrounding = allNodes.some(
      (n) => n.grounding === 'codebase' || (Array.isArray(n.citations) && n.citations.length > 0),
    );

    let finalRoot = '';
    if (hasCodebaseGrounding) {
      const hostRoots = await this.getHostRoots();
      const targetRoot = rebaseWorkspaceRoot ?? candidate.workspaceRoot ?? '';
      if (hostRoots.length > 0) {
        try {
          finalRoot = resolveHostRoot(targetRoot, hostRoots);
        } catch {
          throw new Error(
            `Cannot import codebase-grounded subject: workspaceRoot "${targetRoot}" is outside current host roots [${hostRoots.join(', ')}]. Supply rebaseWorkspaceRoot inside an available host root.`,
          );
        }
      } else if (rebaseWorkspaceRoot?.trim()) {
        finalRoot = validateUserWorkspaceRoot(rebaseWorkspaceRoot);
      } else {
        const currentIndex = await this.listSubjects();
        const knownRoots = currentIndex.recentWorkspaceRoots ?? [];
        let matchedKnown = '';
        if (candidate.workspaceRoot) {
          try {
            const validated = validateUserWorkspaceRoot(candidate.workspaceRoot);
            if (knownRoots.includes(validated)) {
              matchedKnown = validated;
            }
          } catch {
            // Invalid or unknown candidate root
          }
        }
        if (!matchedKnown) {
          throw new Error(
            'Cannot import codebase-grounded subject: supply a valid Rebase Workspace Root path.',
          );
        }
        finalRoot = matchedKnown;
      }
    }

    const index = await this.listSubjects();
    const existingSubjectIds = new Set(index.subjects.map((s) => s.id));
    const needsFreshIds = !candidate.id || existingSubjectIds.has(candidate.id) || Boolean(rebaseWorkspaceRoot);

    const newSubjectId = needsFreshIds ? crypto.randomUUID() : candidate.id!;
    const idMap = new Map<string, string>();
    for (const oldId of Object.keys(candidate.nodes)) {
      idMap.set(oldId, needsFreshIds ? crypto.randomUUID() : oldId);
    }

    const now = new Date().toISOString();
    const newNodes: Record<string, TreeNode> = {};
    for (const [oldId, oldNode] of Object.entries(candidate.nodes)) {
      const newId = idMap.get(oldId)!;
      newNodes[newId] = {
        ...oldNode,
        id: newId,
        subjectId: newSubjectId,
        parentId: oldNode.parentId ? idMap.get(oldNode.parentId)! : null,
        childIds: oldNode.childIds.map((cid) => idMap.get(cid)!),
        citations: (oldNode.citations ?? []).map(({ absolutePath: _omit, ...rest }) => rest),
        status: oldNode.status === 'ready' ? 'ready' : 'ready',
        activeAttemptId: undefined,
        queuedKind: undefined,
        dispatchedAt: undefined,
        previousReadyState: undefined,
      };
    }

    const imported: Subject = {
      id: newSubjectId,
      revision: 0,
      title: candidate.title,
      workspaceRoot: finalRoot,
      rootNodeId: idMap.get(candidate.rootNodeId)!,
      nodes: newNodes,
      createdAt: candidate.createdAt ?? now,
      updatedAt: now,
    };

    const written = await this.runWithKeyMutex(`subject:${newSubjectId}`, () =>
      this.withFileLock(this.subjectPath(newSubjectId), async () =>
        this.writeSubjectSync(imported, 0),
      ),
    );

    await this.mutateIndex((idx) => ({
      nextIndex: {
        ...idx,
        activeSubjectId: written.id,
        activeNodeId: written.rootNodeId,
        recentWorkspaceRoots: addRecentWorkspaceRoot(idx.recentWorkspaceRoots, written.workspaceRoot),
        subjects: [
          {
            id: written.id,
            title: written.title,
            workspaceRoot: written.workspaceRoot,
            nodeCount: Object.keys(written.nodes).length,
            updatedAt: written.updatedAt,
          },
          ...idx.subjects.filter((s) => s.id !== written.id),
        ],
      },
      result: undefined,
    }));

    return written;
  }

  async exportSubjectMarkdown(subjectId: string): Promise<string> {
    const subject = this.readSubjectSync(subjectId);
    const badgeLabel: Record<VerificationStatus, string> = {
      verified: 'Verified',
      stale: 'Stale',
      conceptual: 'Conceptual',
      discrepancy_found: 'Discrepancy Found',
    };

    const slug = (text: string) =>
      text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '');

    const tocLines: string[] = [];
    const sectionBlocks: string[] = [];

    const walk = (nodeId: string, depth: number) => {
      const node = subject.nodes[nodeId];
      if (!node) return;
      const indent = '  '.repeat(depth);
      tocLines.push(`${indent}- [${node.title}](#${slug(node.title)})`);

      const heading = '#'.repeat(Math.min(depth + 1, 6));
      const badge = badgeLabel[node.verification.status];
      const citationsText =
        node.citations.length > 0
          ? node.citations
              .map(
                (c) =>
                  `- \`${c.filePath}:${c.startLine}-${c.endLine}\`${c.symbol ? ` (\`${c.symbol}\`)` : ''}`,
              )
              .join('\n')
          : '_No file citations (conceptual)._';

      sectionBlocks.push(
        [
          `${heading} ${node.title}`,
          '',
          `> **Question:** ${node.question}  `,
          `> **Verification:** ${badge} (${node.verification.verifiedAt})`,
          '',
          node.bodyMarkdown || node.summary || '_Pending._',
          '',
          '**Citations:**',
          citationsText,
        ].join('\n'),
      );

      for (const cid of node.childIds) {
        walk(cid, depth + 1);
      }
    };

    walk(subject.rootNodeId, 0);

    return [
      `# ${subject.title}`,
      '',
      `**Workspace:** ${subject.workspaceRoot || 'Conceptual'}`,
      '',
      '## Table of Contents',
      ...tocLines,
      '',
      '---',
      '',
      ...sectionBlocks,
      '',
    ].join('\n');
  }

  private enrichNodeForRead(node: TreeNode, workspaceRoot: string, evaluateStaleness: boolean): {
    node: TreeNode;
    verificationChanged: boolean;
  } {
    let verification = node.verification;
    let verificationChanged = false;
    if (evaluateStaleness && node.status === 'ready') {
      const evaluated = evaluateNodeStaleness(node, workspaceRoot, this.statCache);
      verificationChanged =
        evaluated.status !== node.verification.status ||
        JSON.stringify(evaluated.changedFiles) !== JSON.stringify(node.verification.changedFiles);
      verification = evaluated;
    }

    const enrichedCitations = node.citations.map((c) => {
      let absolutePath: string | undefined;
      if (workspaceRoot) {
        try {
          absolutePath = deriveCitationAbsolutePath(c, workspaceRoot);
        } catch {
          absolutePath = undefined;
        }
      }
      return { ...c, ...(absolutePath ? { absolutePath } : {}) };
    });

    return {
      node: {
        ...node,
        citations: enrichedCitations,
        verification,
      },
      verificationChanged,
    };
  }

  async getGlobalDispatchState(): Promise<{
    globalActiveSlotCount: number;
    queuedNodes: QueuedNodeRef[];
  }> {
    return this.collectGlobalDispatchStateSync();
  }

  async getNode(subjectId: string, nodeId: string): Promise<TreeNode> {
    const subject = this.readSubjectSync(subjectId);
    const node = subject.nodes[nodeId];
    if (!node) {
      throw new Error(`Node "${nodeId}" not found in subject "${subjectId}".`);
    }
    const { node: enriched, verificationChanged } = this.enrichNodeForRead(
      node,
      subject.workspaceRoot,
      true,
    );
    if (verificationChanged) {
      await this.mutateSubject(subjectId, (curr) => {
        const currNode = curr.nodes[nodeId];
        if (!currNode || currNode.status !== 'ready') {
          return { nextSubject: curr, result: undefined };
        }
        return {
          nextSubject: {
            ...curr,
            nodes: {
              ...curr.nodes,
              [nodeId]: { ...currNode, verification: enriched.verification },
            },
          },
          result: undefined,
        };
      });
    }
    return enriched;
  }

  async getSubject(subjectId: string, activeNodeId?: string): Promise<Subject> {
    const subject = this.readSubjectSync(subjectId);
    const targetActiveId = activeNodeId ?? subject.rootNodeId;

    let activeVerificationUpdate: TreeNode['verification'] | null = null;
    const enrichedNodes: Record<string, TreeNode> = {};

    for (const [id, node] of Object.entries(subject.nodes)) {
      const isTarget = id === targetActiveId;
      const { node: enriched, verificationChanged } = this.enrichNodeForRead(
        node,
        subject.workspaceRoot,
        isTarget,
      );
      enrichedNodes[id] = enriched;
      if (isTarget && verificationChanged) {
        activeVerificationUpdate = enriched.verification;
      }
    }

    if (activeVerificationUpdate) {
      const nextVer = activeVerificationUpdate;
      await this.mutateSubject(subjectId, (curr) => {
        const currNode = curr.nodes[targetActiveId];
        if (!currNode || currNode.status !== 'ready') {
          return { nextSubject: curr, result: undefined };
        }
        return {
          nextSubject: {
            ...curr,
            nodes: {
              ...curr.nodes,
              [targetActiveId]: { ...currNode, verification: nextVer },
            },
          },
          result: undefined,
        };
      });
    }

    return {
      ...subject,
      nodes: enrichedNodes,
    };
  }

  async getSubjectStatus(subjectId: string, activeNodeId?: string): Promise<SubjectStatusSnapshot> {
    const subject = this.readSubjectSync(subjectId);
    const targetActiveId = activeNodeId ?? subject.rootNodeId;
    const targetNode = subject.nodes[targetActiveId];

    let activeNodeVerification = targetNode?.verification;
    if (targetNode && targetNode.status === 'ready') {
      const evaluated = evaluateNodeStaleness(targetNode, subject.workspaceRoot, this.statCache);
      const changed =
        evaluated.status !== targetNode.verification.status ||
        JSON.stringify(evaluated.changedFiles) !== JSON.stringify(targetNode.verification.changedFiles);
      activeNodeVerification = evaluated;
      if (changed) {
        await this.mutateSubject(subjectId, (curr) => {
          const currNode = curr.nodes[targetActiveId];
          if (!currNode || currNode.status !== 'ready') {
            return { nextSubject: curr, result: undefined };
          }
          return {
            nextSubject: {
              ...curr,
              nodes: {
                ...curr.nodes,
                [targetActiveId]: { ...currNode, verification: evaluated },
              },
            },
            result: undefined,
          };
        });
      }
    }

    const latest = this.readSubjectSync(subjectId);
    const nodeStatuses: Record<string, NodeStatus> = {};
    const nodeVerificationStatuses: Record<string, VerificationStatus> = {};
    for (const [id, n] of Object.entries(latest.nodes)) {
      nodeStatuses[id] = n.status;
      nodeVerificationStatuses[id] = n.verification.status;
    }

    const { globalActiveSlotCount, queuedNodes } = this.collectGlobalDispatchStateSync();

    return {
      subjectId: latest.id,
      revision: latest.revision,
      nodeStatuses,
      nodeVerificationStatuses,
      ...(activeNodeVerification ? { activeNodeVerification } : {}),
      globalActiveSlotCount,
      queuedNodes,
    };
  }
}
