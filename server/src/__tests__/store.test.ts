import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ExplorerStore } from '../store.js';

function makeTempSetup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-store-'));
  const dataDir = path.join(base, 'data');
  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  const authFile = path.join(repoDir, 'src', 'auth.ts');
  fs.writeFileSync(
    authFile,
    'export function verify(token: string) {\n  return token.startsWith("v1.");\n}\n',
    'utf8',
  );
  const dbFile = path.join(repoDir, 'src', 'db.ts');
  fs.writeFileSync(
    dbFile,
    'export const poolSize = 8;\nexport function query() { return []; }\n',
    'utf8',
  );
  const realRepo = fs.realpathSync(repoDir);
  return { base, dataDir, repoDir: realRepo, authFile, dbFile };
}

describe('store — Slice 2.1: Subject CRUD, atomic persistence & revisioning', () => {
  it('creates codebase and conceptual subjects in queued status with attemptId, updates active selection, and deletes subjects', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    // Reject codebase subject outside host roots
    await expect(
      store.createSubject({
        initialQuestion: 'Explain auth',
        workspaceRoot: '/etc',
        grounding: 'codebase',
      }),
    ).rejects.toThrow(/host root/i);

    // Create codebase subject
    const created = await store.createSubject({
      initialQuestion: 'Explain auth flow',
      workspaceRoot: repoDir,
    });
    expect(created.subject.revision).toBe(1);
    expect(created.subject.workspaceRoot).toBe(repoDir);
    const rootNode = created.subject.nodes[created.rootNodeId];
    expect(rootNode.status).toBe('queued');
    expect(rootNode.queuedKind).toBe('research');
    expect(rootNode.activeAttemptId).toBe(created.attemptId);
    expect(rootNode.activeAttemptId).toMatch(/^[0-9a-f-]{36}$/i);

    // Create conceptual subject with no host roots needed
    const conceptualStore = new ExplorerStore({ dataDir, getHostRoots: async () => [] });
    const conceptual = await conceptualStore.createSubject({
      initialQuestion: 'What is Raft?',
      grounding: 'conceptual',
    });
    expect(conceptual.subject.workspaceRoot).toBe('');
    expect(conceptual.subject.nodes[conceptual.rootNodeId].grounding).toBe('conceptual');

    const index = await store.listSubjects();
    expect(index.revision).toBeGreaterThanOrEqual(2);
    expect(index.subjects).toHaveLength(2);
    expect(index.activeSubjectId).toBe(conceptual.subject.id);

    await store.setActiveSelection(created.subject.id, created.rootNodeId);
    const reloadedIndex = await new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] }).listSubjects();
    expect(reloadedIndex.activeSubjectId).toBe(created.subject.id);
    expect(reloadedIndex.activeNodeId).toBe(created.rootNodeId);

    await store.deleteSubject(conceptual.subject.id);
    const afterDelete = await store.listSubjects();
    expect(afterDelete.subjects).toHaveLength(1);
    expect(afterDelete.subjects[0].id).toBe(created.subject.id);
  });
});

describe('store — Slice 2.3: createPendingNode dedup & global max-2 dispatch cap', () => {
  it('deduplicates child concepts case-insensitively and enforces global max-2 active workers across subjects', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    const s1 = await store.createSubject({ initialQuestion: 'Root A', workspaceRoot: repoDir });
    const s2 = await store.createSubject({ initialQuestion: 'Root B', workspaceRoot: repoDir });

    // Dispatch Root A and Root B -> fills global cap of 2
    const d1 = await store.markNodeDispatched(s1.subject.id, s1.rootNodeId, s1.attemptId);
    expect(d1.dispatched).toBe(true);
    expect(d1.globalActiveSlotCount).toBe(1);

    const d2 = await store.markNodeDispatched(s2.subject.id, s2.rootNodeId, s2.attemptId);
    expect(d2.dispatched).toBe(true);
    expect(d2.globalActiveSlotCount).toBe(2);

    // Create child under Root A
    const c1 = await store.createPendingNode({
      subjectId: s1.subject.id,
      parentId: s1.rootNodeId,
      question: '  Session Tokens  ',
      title: 'Session Tokens',
    });
    expect(c1.reused).toBe(false);

    // Duplicate concept with different casing/whitespace returns existing node
    const dup = await store.createPendingNode({
      subjectId: s1.subject.id,
      parentId: s1.rootNodeId,
      question: 'session   tokens',
      title: 'Session Tokens',
    });
    expect(dup.reused).toBe(true);
    expect(dup.nodeId).toBe(c1.nodeId);

    // 3rd dispatch across subjects is rejected due to capacity_full
    const d3 = await store.markNodeDispatched(s1.subject.id, c1.nodeId, c1.attemptId);
    expect(d3.dispatched).toBe(false);
    expect(d3.reason).toBe('capacity_full');
    expect(d3.globalActiveSlotCount).toBe(2);
  });
});

describe('store — Slice 2.4: lease tokens, soft-timeout late saves, retry, error & cancel', () => {
  it('enforces attemptId & status on saveNodeAnswer, accepts late >120s saves, and fences superseded Retry workers', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    const { subject, rootNodeId, attemptId: rootAttempt } = await store.createSubject({
      initialQuestion: 'How does auth work?',
      workspaceRoot: repoDir,
    });

    // Reject save before dispatch (status is queued)
    await expect(
      store.saveNodeAnswer({
        subjectId: subject.id,
        nodeId: rootNodeId,
        attemptId: rootAttempt,
        title: 'Auth',
        summary: 'Summary',
        bodyMarkdown: 'Uses [[JWT]].',
        grounding: 'codebase',
        citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 3 }],
        verificationNotes: 'Checked auth.ts',
      }),
    ).rejects.toThrow(/status|queued/i);

    await store.markNodeDispatched(subject.id, rootNodeId, rootAttempt);

    // Reject wrong attemptId
    await expect(
      store.saveNodeAnswer({
        subjectId: subject.id,
        nodeId: rootNodeId,
        attemptId: 'wrong-attempt',
        title: 'Auth',
        summary: 'Summary',
        bodyMarkdown: 'Uses [[JWT]].',
        grounding: 'codebase',
        citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 3 }],
        verificationNotes: 'Checked auth.ts',
      }),
    ).rejects.toThrow(/attemptId/i);

    // Simulate >120s elapsed dispatchedAt WITHOUT Retry -> late save STILL succeeds!
    const subjectFile = path.join(dataDir, 'subjects', `${subject.id}.json`);
    const rawSubj = JSON.parse(fs.readFileSync(subjectFile, 'utf8'));
    rawSubj.nodes[rootNodeId].dispatchedAt = new Date(Date.now() - 150_000).toISOString();
    fs.writeFileSync(subjectFile, JSON.stringify(rawSubj, null, 2));

    const saved = await store.saveNodeAnswer({
      subjectId: subject.id,
      nodeId: rootNodeId,
      attemptId: rootAttempt,
      title: 'Auth Overview',
      summary: 'Checks v1 token prefix.',
      bodyMarkdown: 'Verifies [[JWT Tokens]] and [[Session Store]].',
      grounding: 'codebase',
      citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 3, symbol: 'verify' }],
      verificationNotes: 'Read verify() in src/auth.ts',
    });
    expect(saved.status).toBe('ready');
    expect(saved.activeAttemptId).toBeUndefined();
    expect(saved.dispatchedAt).toBeUndefined();
    expect(saved.concepts).toEqual(['JWT Tokens', 'Session Store']);
    expect(saved.citations[0].absolutePath).toBeUndefined();

    // Child node Retry rotates attemptId and fences old worker
    const c1 = await store.createPendingNode({
      subjectId: subject.id,
      parentId: rootNodeId,
      question: 'Explain JWT Tokens',
    });
    await store.markNodeDispatched(subject.id, c1.nodeId, c1.attemptId);

    const retried = await store.retryNodeWork(subject.id, c1.nodeId);
    expect(retried.status).toBe('queued');
    expect(retried.activeAttemptId).toBeTruthy();
    expect(retried.activeAttemptId).not.toBe(c1.attemptId);

    await store.markNodeDispatched(subject.id, c1.nodeId, retried.activeAttemptId!);

    // Old attemptId is rejected
    await expect(
      store.saveNodeAnswer({
        subjectId: subject.id,
        nodeId: c1.nodeId,
        attemptId: c1.attemptId,
        title: 'Stale',
        summary: 'Stale',
        bodyMarkdown: 'Stale',
        grounding: 'conceptual',
        citations: [],
        verificationNotes: 'Stale',
      }),
    ).rejects.toThrow(/attemptId/i);

    // Dispatch error moves to error and frees slot; retry recovers
    const errNode = await store.markNodeError(subject.id, c1.nodeId, retried.activeAttemptId!, 'Host offline');
    expect(errNode.status).toBe('error');
    expect(errNode.errorMessage).toBe('Host offline');
  });

  it('handles markNodeVerifying rollback on cancel, discrepancy_found keeping prior citations, and pending root deletion', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    // Uncompleted pending root cancellation deletes the subject & clears selection
    const pendingRoot = await store.createSubject({
      initialQuestion: 'Temp root',
      workspaceRoot: repoDir,
    });
    await store.cancelNodeWork(pendingRoot.subject.id, pendingRoot.rootNodeId);
    const idxAfterRootCancel = await store.listSubjects();
    expect(idxAfterRootCancel.subjects).toHaveLength(0);
    expect(idxAfterRootCancel.activeSubjectId).toBeNull();
    expect(idxAfterRootCancel.activeNodeId).toBeNull();

    // Ready root -> Re-verify -> Cancel restores previousReadyState
    const s = await store.createSubject({ initialQuestion: 'DB Layer', workspaceRoot: repoDir });
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, s.attemptId);
    await store.saveNodeAnswer({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: s.attemptId,
      title: 'DB Pool',
      summary: 'Uses poolSize 8.',
      bodyMarkdown: 'Pool size is 8 in [[Pool Config]].',
      grounding: 'codebase',
      citations: [{ filePath: 'src/db.ts', startLine: 1, endLine: 1 }],
      verificationNotes: 'Verified poolSize',
    });

    const vQueued = await store.markNodeVerifying(s.subject.id, s.rootNodeId);
    expect(vQueued.status).toBe('queued');
    expect(vQueued.queuedKind).toBe('verify');
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, vQueued.activeAttemptId!);

    const cancelledVerify = await store.cancelNodeWork(s.subject.id, s.rootNodeId);
    expect(cancelledVerify?.status).toBe('ready');
    expect(cancelledVerify?.title).toBe('DB Pool');
    expect(cancelledVerify?.previousReadyState).toBeUndefined();

    // Re-verify again -> saveVerificationResult with discrepancy_found & omitted citations keeps prior citations
    const vQueued2 = await store.markNodeVerifying(s.subject.id, s.rootNodeId);
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, vQueued2.activeAttemptId!);
    const verifiedResult = await store.saveVerificationResult({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: vQueued2.activeAttemptId!,
      verificationStatus: 'discrepancy_found',
      notes: 'Checked db.ts again',
      discrepancySummary: 'Pool size is 8, but doc said 16 elsewhere.',
    });
    expect(verifiedResult.status).toBe('ready');
    expect(verifiedResult.verification.status).toBe('discrepancy_found');
    expect(verifiedResult.citations).toHaveLength(1);
    expect(verifiedResult.citations[0].filePath).toBe('src/db.ts');
  });
});

describe('store — Slice 2.5: getBranchContext linear isolation & createAndSaveChildNode', () => {
  it('returns only linear Root -> Parent ancestors without sibling bleed and saves child atomically via createAndSaveChildNode', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    const s = await store.createSubject({ initialQuestion: 'Architecture', workspaceRoot: repoDir });
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, s.attemptId);
    await store.saveNodeAnswer({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: s.attemptId,
      title: 'System Root',
      summary: 'Top-level auth and DB modules.',
      bodyMarkdown: 'Covers [[Auth]] and [[DB]].',
      grounding: 'codebase',
      citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 3 }],
      verificationNotes: 'Checked auth.ts',
    });

    // Sibling branch A via createAndSaveChildNode (mic bridge)
    const childA = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'Tell me about DB pool',
      title: 'DB Pool Secret Sibling',
      summary: 'Sibling secret summary',
      bodyMarkdown: 'Pool size is 8.',
      grounding: 'codebase',
      citations: [{ filePath: 'src/db.ts', startLine: 1, endLine: 2 }],
      verificationNotes: 'Checked db.ts',
    });
    expect(childA.status).toBe('ready');

    // Branch B pending child under root
    const childB = await store.createPendingNode({
      subjectId: s.subject.id,
      parentId: s.rootNodeId,
      question: 'Deep dive into Auth',
    });
    await store.markNodeDispatched(s.subject.id, childB.nodeId, childB.attemptId);

    const ctx = await store.getBranchContext(s.subject.id, childB.nodeId);
    expect(ctx.workspaceRoot).toBe(repoDir);
    expect(ctx.activeAttemptId).toBe(childB.attemptId);
    expect(ctx.targetQuestion).toBe('Deep dive into Auth');
    expect(ctx.ancestors).toHaveLength(1);
    expect(ctx.ancestors[0].title).toBe('System Root');
    expect(JSON.stringify(ctx.ancestors)).not.toContain('Sibling secret summary');
    expect(ctx.existingChildTitles).toEqual([]);
  });
});

describe('store — Slice 2.6: pruneSubtree & bounded in-memory undo restore', () => {
  it('prunes a subtree recursively, restores it at exact sibling index, bounds undo buffer to 20, and returns expired error after restart', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });
    const s = await store.createSubject({ initialQuestion: 'Root', workspaceRoot: repoDir });

    // Build 3 children under root, and a grandchild under child 2
    const c1 = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'Q1',
      title: 'Child 1',
      summary: 'S1',
      bodyMarkdown: 'B1',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'N1',
    });
    const c2 = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'Q2',
      title: 'Child 2',
      summary: 'S2',
      bodyMarkdown: 'B2',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'N2',
    });
    const gc2 = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: c2.id,
      question: 'Q2.1',
      title: 'Grandchild 2.1',
      summary: 'S2.1',
      bodyMarkdown: 'B2.1',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'N2.1',
    });
    const c3 = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'Q3',
      title: 'Child 3',
      summary: 'S3',
      bodyMarkdown: 'B3',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'N3',
    });

    // Reject pruning root
    await expect(store.pruneSubtree(s.subject.id, s.rootNodeId)).rejects.toThrow(/root/i);

    const snapshot = await store.pruneSubtree(s.subject.id, c2.id);
    expect(Object.keys(snapshot.removedNodes).sort()).toEqual([c2.id, gc2.id].sort());
    expect(snapshot.insertIndex).toBe(1);

    const afterPrune = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'subjects', `${s.subject.id}.json`), 'utf8'),
    );
    expect(afterPrune.nodes[s.rootNodeId].childIds).toEqual([c1.id, c3.id]);
    expect(afterPrune.nodes[gc2.id]).toBeUndefined();

    // Restore at exact index 1
    await store.restoreSubtree(snapshot.undoToken);
    const afterRestore = JSON.parse(
      fs.readFileSync(path.join(dataDir, 'subjects', `${s.subject.id}.json`), 'utf8'),
    );
    expect(afterRestore.nodes[s.rootNodeId].childIds).toEqual([c1.id, c2.id, c3.id]);
    expect(afterRestore.nodes[gc2.id].title).toBe('Grandchild 2.1');

    // Fresh store instance (restart) -> undo snapshot expired
    const snap2 = await store.pruneSubtree(s.subject.id, c3.id);
    const restartedStore = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });
    await expect(restartedStore.restoreSubtree(snap2.undoToken)).rejects.toThrow(/expired|unavailable/i);

    // Bounded to 20 entries: pruning 21 children evicts the 1st token
    const tokens: string[] = [];
    for (let i = 0; i < 21; i += 1) {
      const ch = await store.createAndSaveChildNode({
        subjectId: s.subject.id,
        parentNodeId: s.rootNodeId,
        question: `Bulk ${i}`,
        title: `Bulk ${i}`,
        summary: 'S',
        bodyMarkdown: 'B',
        grounding: 'conceptual',
        citations: [],
        verificationNotes: 'N',
      });
      const pr = await store.pruneSubtree(s.subject.id, ch.id);
      tokens.push(pr.undoToken);
    }
    await expect(store.restoreSubtree(tokens[0])).rejects.toThrow(/expired|unavailable/i);
  });
});

describe('store — Slice 2.7: export/import JSON & Markdown', () => {
  it('validates acyclic JSON imports, assigns fresh IDs on collision, rejects un-rebased non-contained codebase imports, accepts rebase & conceptual imports, and exports Markdown', async () => {
    const { dataDir, repoDir, base } = makeTempSetup();
    const otherRepo = path.join(base, 'other-repo');
    fs.mkdirSync(path.join(otherRepo, 'src'), { recursive: true });
    fs.writeFileSync(path.join(otherRepo, 'src', 'auth.ts'), 'export const a = 1;\n', 'utf8');
    const realOther = fs.realpathSync(otherRepo);

    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });
    const s = await store.createSubject({ initialQuestion: 'Auth', workspaceRoot: repoDir });
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, s.attemptId);
    await store.saveNodeAnswer({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: s.attemptId,
      title: 'Auth Root',
      summary: 'Root summary',
      bodyMarkdown: 'Root body with [[JWT]].',
      grounding: 'codebase',
      citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 2 }],
      verificationNotes: 'Checked auth.ts',
    });
    await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'JWT details',
      title: 'JWT Tokens',
      summary: 'Child summary',
      bodyMarkdown: 'Child body.',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'Theory',
    });

    const exportedJson = await store.exportSubjectJson(s.subject.id);
    const parsedExport = JSON.parse(exportedJson);
    expect(parsedExport.id).toBe(s.subject.id);

    // Markdown export has indented TOC + hierarchical sections + citations + badge
    const md = await store.exportSubjectMarkdown(s.subject.id);
    expect(md).toContain('# Auth Root');
    expect(md).toContain('- [Auth Root]');
    expect(md).toContain('  - [JWT Tokens]');
    expect(md).toContain('src/auth.ts:1-2');
    expect(md).toContain('Verified');

    // Reject invalid rootNodeId
    const badRoot = { ...parsedExport, rootNodeId: 'missing-root' };
    await expect(store.importSubjectJson(JSON.stringify(badRoot))).rejects.toThrow(/rootNodeId/i);

    // Reject cyclic graph
    const cyclic = JSON.parse(exportedJson);
    cyclic.nodes[cyclic.rootNodeId].parentId = Object.keys(cyclic.nodes).find((id) => id !== cyclic.rootNodeId);
    await expect(store.importSubjectJson(JSON.stringify(cyclic))).rejects.toThrow(/cycle|root/i);

    // Reject codebase-grounded import whose workspaceRoot is outside host roots (listing available roots)
    const storeOnOther = new ExplorerStore({ dataDir, getHostRoots: async () => [realOther] });
    await expect(storeOnOther.importSubjectJson(exportedJson)).rejects.toThrow(
      new RegExp(realOther.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    // Accept when rebased onto available host root + assign fresh IDs on collision
    const rebased = await storeOnOther.importSubjectJson(exportedJson, realOther);
    expect(rebased.id).not.toBe(s.subject.id);
    expect(rebased.workspaceRoot).toBe(realOther);
    expect(rebased.rootNodeId).not.toBe(s.rootNodeId);

    // Conceptual-only import succeeds even with zero host roots
    const emptyRootsStore = new ExplorerStore({ dataDir, getHostRoots: async () => [] });
    const conceptualExport = JSON.parse(exportedJson);
    conceptualExport.workspaceRoot = '';
    for (const n of Object.values(conceptualExport.nodes) as any[]) {
      n.grounding = 'conceptual';
      n.citations = [];
      n.verification.status = 'conceptual';
    }
    const importedConceptual = await emptyRootsStore.importSubjectJson(JSON.stringify(conceptualExport));
    expect(importedConceptual.workspaceRoot).toBe('');
  });
});

describe('store — Slice 2.8: getNode, active-only getSubject & lightweight getSubjectStatus', () => {
  it('evaluates live staleness on getNode and activeNodeId only, derives absolutePath dynamically, and returns compact SubjectStatusSnapshot', async () => {
    const { dataDir, repoDir, authFile, dbFile } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });

    const s = await store.createSubject({ initialQuestion: 'Root', workspaceRoot: repoDir });
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, s.attemptId);
    await store.saveNodeAnswer({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: s.attemptId,
      title: 'Auth Root',
      summary: 'Auth',
      bodyMarkdown: 'Auth body.',
      grounding: 'codebase',
      citations: [{ filePath: 'src/auth.ts', startLine: 1, endLine: 2 }],
      verificationNotes: 'Checked auth.ts',
    });

    const child = await store.createAndSaveChildNode({
      subjectId: s.subject.id,
      parentNodeId: s.rootNodeId,
      question: 'DB pool?',
      title: 'DB Child',
      summary: 'DB',
      bodyMarkdown: 'DB body.',
      grounding: 'codebase',
      citations: [{ filePath: 'src/db.ts', startLine: 1, endLine: 1 }],
      verificationNotes: 'Checked db.ts',
    });

    // Modify BOTH auth.ts and db.ts on disk
    fs.writeFileSync(authFile, 'export function verify() {\n  return false;\n}\n', 'utf8');
    fs.writeFileSync(dbFile, 'export const poolSize = 999;\n', 'utf8');

    // getSubject with activeNodeId = root -> ONLY root is freshly evaluated as stale; child keeps stored 'verified'
    const subjView = await store.getSubject(s.subject.id, s.rootNodeId);
    expect(subjView.nodes[s.rootNodeId].verification.status).toBe('stale');
    expect(subjView.nodes[s.rootNodeId].citations[0].absolutePath).toBe(fs.realpathSync(authFile));
    expect(subjView.nodes[child.id].verification.status).toBe('verified');

    // Lightweight getSubjectStatus omits bodyMarkdown and includes nodeVerificationStatuses & globalActiveSlotCount
    const statusSnap = await store.getSubjectStatus(s.subject.id, child.id);
    expect(statusSnap.nodeStatuses[s.rootNodeId]).toBe('ready');
    expect(statusSnap.nodeVerificationStatuses[s.rootNodeId]).toBe('stale');
    expect(statusSnap.activeNodeVerification?.status).toBe('stale');
    expect(statusSnap.globalActiveSlotCount).toBe(0);
    expect(JSON.stringify(statusSnap)).not.toContain('Auth body.');

    // getNode on child evaluates child staleness and derives absolutePath
    const freshChild = await store.getNode(s.subject.id, child.id);
    expect(freshChild.verification.status).toBe('stale');
    expect(freshChild.citations[0].absolutePath).toBe(fs.realpathSync(dbFile));
  });
});

describe('store — Slice 2.2: mutex concurrency & stale lockfile recovery', () => {
  it('serializes N interleaved createAndSaveChildNode, pruneSubtree, and setActiveSelection calls with zero lost updates', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });
    const s = await store.createSubject({ initialQuestion: 'Root', workspaceRoot: repoDir });
    await store.markNodeDispatched(s.subject.id, s.rootNodeId, s.attemptId);
    await store.saveNodeAnswer({
      subjectId: s.subject.id,
      nodeId: s.rootNodeId,
      attemptId: s.attemptId,
      title: 'Root',
      summary: 'Root summary',
      bodyMarkdown: 'Root body',
      grounding: 'conceptual',
      citations: [],
      verificationNotes: 'OK',
    });

    // Pre-create 4 nodes to prune concurrently alongside 12 new child creations + selection writes
    const toPrune = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        store.createAndSaveChildNode({
          subjectId: s.subject.id,
          parentNodeId: s.rootNodeId,
          question: `PruneMe ${i}`,
          title: `PruneMe ${i}`,
          summary: 'S',
          bodyMarkdown: 'B',
          grounding: 'conceptual',
          citations: [],
          verificationNotes: 'N',
        }),
      ),
    );

    const ops: Array<Promise<unknown>> = [];
    for (let i = 0; i < 12; i += 1) {
      ops.push(
        store.createAndSaveChildNode({
          subjectId: s.subject.id,
          parentNodeId: s.rootNodeId,
          question: `Keep ${i}`,
          title: `Keep ${i}`,
          summary: 'S',
          bodyMarkdown: 'B',
          grounding: 'conceptual',
          citations: [],
          verificationNotes: 'N',
        }),
      );
    }
    for (const p of toPrune) {
      ops.push(store.pruneSubtree(s.subject.id, p.id));
    }
    for (let i = 0; i < 4; i += 1) {
      ops.push(store.setActiveSelection(s.subject.id, s.rootNodeId));
    }

    await Promise.all(ops);

    const finalSubj = await store.getSubject(s.subject.id);
    const idx = await store.listSubjects();
    // 1 root + 12 kept = 13 nodes; 0 lost writes!
    expect(Object.keys(finalSubj.nodes)).toHaveLength(13);
    expect(finalSubj.nodes[s.rootNodeId].childIds).toHaveLength(12);
    expect(idx.subjects[0].nodeCount).toBe(13);
  });

  it('evicts a stale (>5s) advisory lockfile and completes mutation cleanly', async () => {
    const { dataDir, repoDir } = makeTempSetup();
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [repoDir] });
    const s = await store.createSubject({ initialQuestion: 'Root', workspaceRoot: repoDir });

    const lockPath = path.join(dataDir, 'subjects', `${s.subject.id}.json.lock`);
    fs.writeFileSync(lockPath, 'dead-pid:stale-token', 'utf8');
    const oldTime = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    const child = await store.createPendingNode({
      subjectId: s.subject.id,
      parentId: s.rootNodeId,
      question: 'After stale lock',
    });
    expect(child.reused).toBe(false);
    expect(fs.existsSync(lockPath)).toBe(false);
  });
});

describe('store — user-supplied workspace roots & recentWorkspaceRoots when hostRoots is empty', () => {
  it('allows creating codebase subjects with validated user workspaceRoot, records recentWorkspaceRoots, and rejects missing or /etc roots', async () => {
    const { base, dataDir, repoDir } = makeTempSetup();
    const secondRepo = fs.realpathSync(fs.mkdtempSync(path.join(base, 'second-repo-')));
    const store = new ExplorerStore({ dataDir, getHostRoots: async () => [] });

    await expect(
      store.createSubject({ initialQuestion: 'Missing root', grounding: 'codebase' }),
    ).rejects.toThrow(/required|workspace/i);

    await expect(
      store.createSubject({ initialQuestion: 'Blank root', workspaceRoot: '   ', grounding: 'codebase' }),
    ).rejects.toThrow(/required|workspace/i);

    await expect(
      store.createSubject({ initialQuestion: 'Bad root', workspaceRoot: '/etc', grounding: 'codebase' }),
    ).rejects.toThrow(/system directory|etc/i);

    const s1 = await store.createSubject({
      initialQuestion: 'How does auth work?',
      workspaceRoot: repoDir,
      grounding: 'codebase',
    });
    expect(s1.subject.workspaceRoot).toBe(repoDir);
    expect((await store.listSubjects()).recentWorkspaceRoots).toEqual([repoDir]);

    const s2 = await store.createSubject({
      initialQuestion: 'Second repo?',
      workspaceRoot: secondRepo,
      grounding: 'codebase',
    });
    expect(s2.subject.workspaceRoot).toBe(secondRepo);
    expect((await store.listSubjects()).recentWorkspaceRoots).toEqual([secondRepo, repoDir]);
  });

  it('handles codebase-grounded importSubjectJson when hostRoots is empty via rebaseWorkspaceRoot or recentWorkspaceRoots', async () => {
    const { base, dataDir, repoDir } = makeTempSetup();
    const sourceDataDir = path.join(base, 'src-data');
    const sourceRepo = fs.realpathSync(fs.mkdtempSync(path.join(base, 'src-repo-')));
    const targetRepo = fs.realpathSync(fs.mkdtempSync(path.join(base, 'target-repo-')));

    // Build an exportable codebase-grounded subject from a separate store
    const srcStore = new ExplorerStore({ dataDir: sourceDataDir, getHostRoots: async () => [sourceRepo] });
    const srcSubj = await srcStore.createSubject({
      initialQuestion: 'Exported codebase tree',
      workspaceRoot: sourceRepo,
      grounding: 'codebase',
    });
    const exportedJson = await srcStore.exportSubjectJson(srcSubj.subject.id);

    const emptyHostStore = new ExplorerStore({ dataDir, getHostRoots: async () => [] });

    // Unknown workspaceRoot without rebaseWorkspaceRoot must be rejected
    await expect(emptyHostStore.importSubjectJson(exportedJson)).rejects.toThrow(/Rebase Workspace Root/i);

    // Explicit valid rebaseWorkspaceRoot succeeds and records targetRepo in recentWorkspaceRoots
    const rebased = await emptyHostStore.importSubjectJson(exportedJson, targetRepo);
    expect(rebased.workspaceRoot).toBe(targetRepo);
    expect((await emptyHostStore.listSubjects()).recentWorkspaceRoots).toContain(targetRepo);

    // Known root already in recentWorkspaceRoots succeeds without explicit rebaseWorkspaceRoot
    await emptyHostStore.createSubject({
      initialQuestion: 'Register repoDir',
      workspaceRoot: repoDir,
      grounding: 'codebase',
    });
    const knownExport = JSON.parse(exportedJson);
    knownExport.workspaceRoot = repoDir;
    const importedKnown = await emptyHostStore.importSubjectJson(JSON.stringify(knownExport));
    expect(importedKnown.workspaceRoot).toBe(repoDir);
  });
});
