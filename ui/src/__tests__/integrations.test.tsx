import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../App.js';
import type { Subject } from '../types.js';
import { createMockHost, makeNode } from './mockHost.js';

afterEach(() => {
  vi.useRealTimers();
});

function makeIntegrationSubject(): Subject {
  return {
    id: 's1',
    revision: 1,
    title: 'Session Flow',
    workspaceRoot: '/workspace/my repo',
    rootNodeId: 'root',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    nodes: {
      root: makeNode({
        id: 'root',
        subjectId: 's1',
        parentId: null,
        childIds: ['c1'],
        title: 'Root Auth',
        bodyMarkdown: 'Uses [[Token Refresh]].',
        concepts: ['Token Refresh'],
        citations: [
          {
            filePath: 'src/auth file.ts',
            absolutePath: '/workspace/my repo/src/auth file.ts',
            startLine: 10,
            endLine: 24,
            symbol: 'verifySession',
            fileSha256: 'a'.repeat(64),
            spanSha256: 'b'.repeat(64),
          },
        ],
      }),
      c1: makeNode({
        id: 'c1',
        subjectId: 's1',
        parentId: 'root',
        title: 'Child Cache',
        bodyMarkdown: 'Cache notes.',
      }),
    },
  };
}

describe('integrations — Slice 4.5: Link Chat Mic, citations, export/import & capability gating', () => {
  it('attaches and clears updateModelContext on Link Chat Mic, polls every 2000ms, pauses after 5m idle, and refreshes on focus', async () => {
    vi.useFakeTimers();
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Toggle Link Chat Mic ON
    fireEvent.click(screen.getByRole('button', { name: /Link Chat Mic/i }));
    await act(async () => {
      await Promise.resolve();
    });

    expect(host.updateModelContext).toHaveBeenCalledTimes(1);
    const ctxText = host.updateModelContext.mock.calls[0][0].content[0].text;
    expect(ctxText).toContain('s1');
    expect(ctxText).toContain('root');
    expect(ctxText).toContain('create_and_save_child_node');

    // Simulate child node created via mic in background; 2000ms poll picks it up
    const s1 = host.subjectMap.get('s1')!;
    const micNode = makeNode({
      id: 'mic-child',
      subjectId: 's1',
      parentId: 'root',
      title: 'Voice Follow-up',
      bodyMarkdown: 'Voice answer.',
    });
    s1.nodes['mic-child'] = micNode;
    s1.nodes['root'].childIds.push('mic-child');
    s1.revision += 1;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
    });
    expect(screen.getByRole('treeitem', { name: 'Voice Follow-up' })).toBeInTheDocument();

    // Advance 5 minutes (300_000ms) -> auto-pauses polling
    await act(async () => {
      await vi.advanceTimersByTimeAsync(305_000);
    });
    const pollsAfterPause = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;

    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    const pollsLater = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;
    expect(pollsLater).toBe(pollsAfterPause);

    // Window focus triggers immediate refresh
    fireEvent.focus(window);
    await act(async () => {
      await Promise.resolve();
    });
    const pollsAfterFocus = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;
    expect(pollsAfterFocus).toBeGreaterThan(pollsLater);

    // Toggle Mic OFF clears model context
    fireEvent.click(screen.getByRole('button', { name: /Mic Linked/i }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.updateModelContext).toHaveBeenLastCalledWith({ content: [] });
  });

  it('opens citations with percent-encoded file:// URI and falls back to toast on -32601 or isError', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /src\/auth file\.ts:10-24/i })).toBeInTheDocument();
    });

    const chip = screen.getByRole('button', { name: /src\/auth file\.ts:10-24/i });
    fireEvent.click(chip);

    await waitFor(() => {
      expect(host.request).toHaveBeenCalledWith(
        expect.objectContaining({
          method: 'com.google.antigravity/toggle-aux-pane',
          params: {
            tabType: 'fileView',
            uri: 'file:///workspace/my%20repo/src/auth%20file.ts',
          },
        }),
        expect.anything(),
      );
    });

    // Reject with -32601 -> fallback toast displays path & lines
    host.request.mockRejectedValueOnce(new Error('-32601 Method not found'));
    fireEvent.click(chip);
    await waitFor(() => {
      expect(screen.getByText(/src\/auth file\.ts:10-24/i, { selector: '.ce-toast span' })).toBeInTheDocument();
    });

    // Return isError: true -> fallback toast displays path & lines
    host.request.mockResolvedValueOnce({ isError: true });
    fireEvent.click(chip);
    await waitFor(() => {
      expect(screen.getByText(/src\/auth file\.ts:10-24/i, { selector: '.ce-toast span' })).toBeInTheDocument();
    });
  });

  it('supports Export JSON, Export .MD, Import JSON modal with host-root rebase, and gates generation in global mode', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({
      subjects: [subj],
      hostRoots: ['/workspace/my repo', '/workspace/second-repo'],
      capabilities: { serverTools: {} }, // global view: no message, no updateModelContext
    });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByText(/Open Code Explorer in the side pane to ask new questions or re-verify/i)).toBeInTheDocument();
    });

    // Link Chat Mic is hidden; generation buttons are disabled
    expect(screen.queryByRole('button', { name: /Link Chat Mic/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /\+ New Subject/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Re-verify' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Token Refresh' })).toBeDisabled();

    // Non-generation features still work: export, import, prune
    fireEvent.click(screen.getByRole('button', { name: 'Export JSON' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'export_subject_json' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Export .MD' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'export_subject_markdown' }),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: 'Import JSON' }));
    const jsonPayload = JSON.stringify({ ...subj, id: 'ext-1', title: 'Imported Tree' });
    fireEvent.change(screen.getByLabelText(/Subject JSON/i), { target: { value: jsonPayload } });
    fireEvent.change(screen.getByLabelText(/Rebase Workspace Root/i), {
      target: { value: '/workspace/second-repo' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Confirm Import/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'import_subject_json',
          arguments: expect.objectContaining({ rebaseWorkspaceRoot: '/workspace/second-repo' }),
        }),
      );
    });
  });
});
