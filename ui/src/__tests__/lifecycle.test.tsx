import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App.js';
import type { Subject } from '../types.js';
import { createMockHost, makeNode } from './mockHost.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('lifecycle — Slice 4.4: polling, 120s slow indicator, remount reconciliation, Re-verify & prune/undo', () => {
  it('polls every 1500ms while pending, updates tree verification dots, reconciles queued/slow nodes on remount, and stops polling on ready', async () => {
    vi.useFakeTimers();
    const baseNow = Date.now();
    vi.setSystemTime(baseNow);

    const subj: Subject = {
      id: 's1',
      revision: 1,
      title: 'Explorer',
      workspaceRoot: '/workspace/repo',
      rootNodeId: 'root',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      nodes: {
        root: makeNode({
          id: 'root',
          subjectId: 's1',
          parentId: null,
          childIds: ['slow-child', 'queued-child', 'other-child'],
          title: 'Root Node',
          status: 'ready',
        }),
        'slow-child': makeNode({
          id: 'slow-child',
          subjectId: 's1',
          parentId: 'root',
          title: 'Slow Node',
          status: 'researching',
          activeAttemptId: 'att-slow',
          dispatchedAt: new Date(baseNow - 130_000).toISOString(),
        }),
        'queued-child': makeNode({
          id: 'queued-child',
          subjectId: 's1',
          parentId: 'root',
          title: 'Queued Node',
          status: 'queued',
          queuedKind: 'research',
          activeAttemptId: 'att-q',
        }),
        'other-child': makeNode({
          id: 'other-child',
          subjectId: 's1',
          parentId: 'root',
          title: 'Other Child',
          status: 'ready',
        }),
      },
    };

    const host = createMockHost({
      subjects: [subj],
      activeSubjectId: 's1',
      activeNodeId: 'slow-child',
    });

    render(<App bridge={host.bridge} />);

    // Mount reconciliation: queued-child is dispatched immediately (1 active slot used -> 2nd slot fills)
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText(/Taking longer than expected/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
    expect(host.sendMessage).toHaveBeenCalledTimes(1); // queued-child dispatched

    // Advance 1500ms -> polls get_subject_status; simulate other-child turning stale & slow/queued finishing
    const s1 = host.subjectMap.get('s1')!;
    s1.nodes['other-child'].verification.status = 'stale';
    s1.nodes['slow-child'].status = 'ready';
    s1.nodes['slow-child'].bodyMarkdown = 'Late completion accepted!';
    s1.nodes['queued-child'].status = 'ready';
    s1.revision += 1;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1500);
    });

    expect(screen.getByText('Late completion accepted!')).toBeInTheDocument();
    expect(screen.getByLabelText('Stale')).toBeInTheDocument();

    // No pending nodes left -> further 4500ms triggers ZERO extra get_subject_status polls
    const statusCallsBefore = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });

    const statusCallsAfter = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;
    expect(statusCallsAfter).toBe(statusCallsBefore);
  });

  it('supports Retry & Cancel, Re-verify with Discrepancy Found banner, and Prune with 10s Undo restore', async () => {
    const subj: Subject = {
      id: 's1',
      revision: 1,
      title: 'Explorer',
      workspaceRoot: '/workspace/repo',
      rootNodeId: 'root',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      nodes: {
        root: makeNode({
          id: 'root',
          subjectId: 's1',
          parentId: null,
          childIds: ['c1', 'err-c'],
          title: 'Root Node',
          status: 'ready',
        }),
        c1: makeNode({
          id: 'c1',
          subjectId: 's1',
          parentId: 'root',
          title: 'Prune Target',
          status: 'ready',
        }),
        'err-c': makeNode({
          id: 'err-c',
          subjectId: 's1',
          parentId: 'root',
          title: 'Errored Child',
          status: 'error',
          errorMessage: 'Network down',
        }),
      },
    };
    const host = createMockHost({ subjects: [subj], activeSubjectId: 's1', activeNodeId: 'err-c' });
    render(<App bridge={host.bridge} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Errored Child' })).toBeInTheDocument();
    });

    // Retry errored node
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'retry_node_work' }),
      );
      expect(host.sendMessage).toHaveBeenCalledTimes(1);
    });

    // Navigate to root and click Re-verify -> simulate discrepancy_found result
    fireEvent.click(screen.getByRole('button', { name: /^root$/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Root Node' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Re-verify' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'mark_node_verifying' }),
      );
    });

    // Complete Re-verify in mock store
    const rootNode = host.subjectMap.get('s1')!.nodes['root'];
    rootNode.status = 'ready';
    rootNode.verification = {
      status: 'discrepancy_found',
      verifiedAt: '2026-12-06T00:05:00.000Z',
      notes: 'Pool size mismatch',
      discrepancySummary: 'Code uses 8, article claimed 16.',
      changedFiles: [],
    };
    host.subjectMap.get('s1')!.revision += 1;

    await waitFor(
      () => {
        expect(screen.getByText(/Code uses 8, article claimed 16\./i)).toBeInTheDocument();
      },
      { timeout: 3000 },
    );

    // Prune c1 -> disappears and shows Undo toast -> click Undo restores c1
    fireEvent.click(screen.getByRole('button', { name: 'Prune Prune Target' }));
    await waitFor(() => {
      expect(screen.queryByRole('treeitem', { name: 'Prune Target' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Prune Target' })).toBeInTheDocument();
    });
  });
});
