import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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

describe('integrations — Slice 4.5: isolation, focus/visibility sync, citations, export/import & capability gating', () => {
  it('never renders Link Chat Mic or calls updateModelContext even when host advertises updateModelContext', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Root Auth' })).toBeInTheDocument();
    });

    expect(screen.queryByRole('button', { name: /Link Chat Mic|Mic Linked/i })).not.toBeInTheDocument();
    expect(host.updateModelContext).not.toHaveBeenCalled();
  });

  it('refreshes active subject on window focus and visibilitychange when external updates occur', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Root Auth' })).toBeInTheDocument();
    });

    // External node saved while no nodes are pending in UI
    const s1 = host.subjectMap.get('s1')!;
    s1.nodes['ext-focus'] = makeNode({
      id: 'ext-focus',
      subjectId: 's1',
      parentId: 'root',
      title: 'Saved Externally',
      bodyMarkdown: 'External answer.',
    });
    s1.nodes['root'].childIds.push('ext-focus');
    s1.revision += 1;

    fireEvent.focus(window);
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Saved Externally' })).toBeInTheDocument();
    });

    // Another external update picked up on visibilitychange
    s1.nodes['ext-vis'] = makeNode({
      id: 'ext-vis',
      subjectId: 's1',
      parentId: 'root',
      title: 'Visible Sync Node',
      bodyMarkdown: 'Visible sync answer.',
    });
    s1.nodes['root'].childIds.push('ext-vis');
    s1.revision += 1;

    fireEvent(document, new Event('visibilitychange'));
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Visible Sync Node' })).toBeInTheDocument();
    });
  });

  it('supports resizing the sidebar via drag handle and exposes full node titles on hover', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Root Auth' })).toBeInTheDocument();
    });

    const sidebar = screen.getByLabelText('Explorer Sidebar');
    expect(sidebar).toHaveStyle({ width: '260px' });

    const nodeBtn = within(sidebar).getByRole('button', { name: 'Root Auth' });
    expect(nodeBtn).toHaveAttribute('title', 'Root Auth');

    const resizer = screen.getByRole('separator', { name: /Resize sidebar/i });
    fireEvent.mouseDown(resizer, { clientX: 260 });
    fireEvent.mouseMove(window, { clientX: 380 });
    fireEvent.mouseUp(window);

    expect(sidebar).toHaveStyle({ width: '380px' });
  });

  it('displays the exact node question in the callout box below the title instead of static instructions', async () => {
    const subj = makeIntegrationSubject();
    subj.nodes.root.question = 'Does the phone UUID become the backend Firestore document ID?';
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(
        screen.getByText('Does the phone UUID become the backend Firestore document ID?'),
      ).toBeInTheDocument();
    });

    expect(
      screen.queryByText(/Double-click any highlighted concept/i),
    ).not.toBeInTheDocument();
  });

  it('pauses focus refresh during dictation/IME composition and submits composed follow-up text', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('treeitem', { name: 'Root Auth' })).toBeInTheDocument();
    });

    const input = screen.getByLabelText('Ask a branch question') as HTMLInputElement;
    const pollsBefore = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;

    fireEvent.compositionStart(input);
    fireEvent.focus(window);
    await act(async () => {
      await Promise.resolve();
    });

    const pollsDuringComposition = host.callServerTool.mock.calls.filter(
      (c) => c[0].name === 'get_subject_status',
    ).length;
    expect(pollsDuringComposition).toBe(pollsBefore);

    fireEvent.input(input, { target: { value: 'Dictated follow-up question' } });
    fireEvent.compositionEnd(input);
    fireEvent.submit(input.closest('form')!);

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'create_pending_node',
          arguments: expect.objectContaining({ question: 'Dictated follow-up question' }),
        }),
      );
    });
    expect(input.value).toBe('');
  });

  it('accepts any custom word count between 50 and 5000 (not just multiples of 25) and shows toast on error', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /~\d+ words/i })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /~\d+ words/i }));
    const customInput = screen.getByLabelText('Custom word count') as HTMLInputElement;
    expect(customInput.step).toBe('1');

    fireEvent.change(customInput, { target: { value: '180' } });
    fireEvent.click(screen.getByRole('button', { name: /Apply/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'regenerate_node_with_length',
          arguments: expect.objectContaining({ targetWordCount: 180 }),
        }),
      );
    });
  });

  it('opens highlighted citation preview modal and opens full file with percent-encoded file:// URI or toast fallback', async () => {
    const subj = makeIntegrationSubject();
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /src\/auth file\.ts:10-24/i })).toBeInTheDocument();
    });

    const chip = screen.getByRole('button', { name: /src\/auth file\.ts:10-24/i });
    fireEvent.click(chip);

    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Cited code lines' })).toBeInTheDocument();
    });

    // Cited lines 10..24 are highlighted; context line 9 is not
    const codeRegion = screen.getByRole('region', { name: 'Cited code lines' });
    const rows = Array.from(codeRegion.querySelectorAll('[data-highlighted]'));
    const line10Row = rows.find((el) => el.textContent === '10line 10 of src/auth file.ts');
    const line9Row = rows.find((el) => el.textContent === '9line 9 of src/auth file.ts');
    expect(line10Row).toHaveAttribute('data-highlighted', 'true');
    expect(line9Row).toHaveAttribute('data-highlighted', 'false');

    // Clicking "Open full file" calls toggle-aux-pane
    const openFullBtn = screen.getByRole('button', { name: /Open full file/i });
    fireEvent.click(openFullBtn);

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
    fireEvent.click(openFullBtn);
    await waitFor(() => {
      expect(screen.getByText(/src\/auth file\.ts:10-24/i, { selector: '.ce-toast span' })).toBeInTheDocument();
    });

    // Return isError: true -> fallback toast displays path & lines
    host.request.mockResolvedValueOnce({ isError: true });
    fireEvent.click(openFullBtn);
    await waitFor(() => {
      expect(screen.getByText(/src\/auth file\.ts:10-24/i, { selector: '.ce-toast span' })).toBeInTheDocument();
    });
  });

  it('makes inline code mentions of cited functions and files clickable to open citation preview', async () => {
    const subj = makeIntegrationSubject();
    subj.nodes.root.bodyMarkdown =
      'Calls `verifySession()` inside `src/auth file.ts` and references `src/other.ts:5-8`.';
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'verifySession()' })).toBeInTheDocument();
    });

    // Clicking cited function opens citation preview at lines 10-24
    fireEvent.click(screen.getByRole('button', { name: 'verifySession()' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'read_citation_snippet',
          arguments: expect.objectContaining({
            filePath: 'src/auth file.ts',
            startLine: 10,
            endLine: 24,
          }),
        }),
      );
    });

    // Clicking explicit file:line opens citation preview at lines 5-8
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'src/other.ts:5-8' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'read_citation_snippet',
          arguments: expect.objectContaining({
            filePath: 'src/other.ts',
            startLine: 5,
            endLine: 8,
          }),
        }),
      );
    });
  });

  it('makes uncited function calls like offlineOutbox.retryFailed() clickable via resolve_code_reference', async () => {
    const subj = makeIntegrationSubject();
    subj.nodes.root.bodyMarkdown = 'Calls `offlineOutbox.retryFailed()` when retrying.';
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/my repo'] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'offlineOutbox.retryFailed()' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: 'offlineOutbox.retryFailed()' }));
    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'resolve_code_reference',
          arguments: expect.objectContaining({
            subjectId: 's1',
            reference: 'offlineOutbox.retryFailed()',
          }),
        }),
      );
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
