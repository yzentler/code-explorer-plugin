import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App.js';
import type { Subject } from '../types.js';
import { createMockHost, makeNode } from './mockHost.js';

describe('branching — Slice 4.3: New Subject, pills, selection popover, bottom Ask, max-2 cap & error', () => {
  it('supports entering a local folder in Codebase-Grounded mode, inline error on bad path, and switching to Conceptual Only when hostRoots is []', async () => {
    const user = userEvent.setup();
    const host = createMockHost({ subjects: [], hostRoots: [] });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /\+ New Subject/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /\+ New Subject/i }));

    // Defaults to Codebase-Grounded with an editable Workspace Root input
    const modeSelect = screen.getByLabelText(/Exploration Mode/i) as HTMLSelectElement;
    expect(modeSelect.value).toBe('codebase');
    const rootInput = screen.getByLabelText(/^Workspace Root$/i);

    // Invalid path shows inline alert and keeps dialog open
    await user.type(rootInput, '/nonexistent');
    await user.type(screen.getByLabelText(/root question/i), 'How does boot work?');
    await user.click(screen.getByRole('button', { name: /Start Exploration/i }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/does not exist/i);
    });
    expect(host.sendMessage).not.toHaveBeenCalled();

    // Valid folder succeeds, updates subject, and dispatches worker
    await user.clear(rootInput);
    await user.type(rootInput, '/Users/dev/my-repo');
    await user.click(screen.getByRole('button', { name: /Start Exploration/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'create_subject',
          arguments: expect.objectContaining({
            grounding: 'codebase',
            workspaceRoot: '/Users/dev/my-repo',
            initialQuestion: 'How does boot work?',
          }),
        }),
      );
      expect(host.sendMessage).toHaveBeenCalledTimes(1);
    });
    expect(host.sendMessage.mock.calls[0][0]).toEqual(
      expect.objectContaining({
        role: 'user',
        _meta: { 'com.google.antigravity/message': { target: 'new' } },
      }),
    );

    // Switching Exploration Mode to Conceptual Only hides folder input and creates conceptual subject
    await user.click(screen.getByRole('button', { name: /\+ New Subject/i }));
    await user.selectOptions(screen.getByLabelText(/Exploration Mode/i), 'conceptual');
    expect(screen.queryByLabelText(/^Workspace Root$/i)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/root question/i), 'What is CRDT?');
    await user.click(screen.getByRole('button', { name: /Start Exploration/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'create_subject',
          arguments: expect.objectContaining({
            grounding: 'conceptual',
            initialQuestion: 'What is CRDT?',
          }),
        }),
      );
    });
  });

  it('handles green pill jump, double-click purple pill with 500ms debounce, text selection branch, Ask Branch, global max-2 cap, and sendMessage rejection error', async () => {
    const user = userEvent.setup();
    const subj: Subject = {
      id: 's1',
      revision: 1,
      title: 'Auth',
      workspaceRoot: '/workspace/repo',
      rootNodeId: 'root',
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
      nodes: {
        root: makeNode({
          id: 'root',
          subjectId: 's1',
          parentId: null,
          childIds: ['c-green'],
          title: 'Auth Root',
          bodyMarkdown: 'Uses [[JWT]], [[OAuth2]], and [[PKCE]] plus custom session tokens.',
          concepts: ['JWT', 'OAuth2', 'PKCE'],
        }),
        'c-green': makeNode({
          id: 'c-green',
          subjectId: 's1',
          parentId: 'root',
          childIds: [],
          title: 'JWT',
          bodyMarkdown: 'JWT already explored.',
        }),
      },
    };
    const host = createMockHost({ subjects: [subj], hostRoots: ['/workspace/repo'] });
    render(<App bridge={host.bridge} />);

    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Auth Root' })).toBeInTheDocument();
    });

    // Click green pill -> jumps to JWT with 0 sendMessage calls
    const body = screen.getByTestId('article-body');
    await user.click(within(body).getByRole('button', { name: 'JWT' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'JWT' })).toBeInTheDocument();
    });
    expect(host.sendMessage).not.toHaveBeenCalled();

    // Return to root
    await user.click(screen.getByRole('button', { name: /^root$/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Auth Root' })).toBeInTheDocument();
    });

    // Double-click purple pill OAuth2 twice within 500ms -> debounce prevents duplicate worker!
    const oauthPill = screen.getByRole('button', { name: 'OAuth2' });
    fireEvent.dblClick(oauthPill);
    fireEvent.dblClick(oauthPill);
    await waitFor(() => {
      expect(host.sendMessage).toHaveBeenCalledTimes(1);
    });

    // Highlight plain text -> "Branch on selection" -> fills slot 2 of max-2
    const getSelSpy = vi.spyOn(window, 'getSelection').mockReturnValue({
      toString: () => 'custom session tokens',
      removeAllRanges: vi.fn(),
    } as unknown as Selection);
    fireEvent.mouseUp(screen.getByText(/custom session tokens/i));
    const branchSelBtn = await screen.findByRole('button', { name: /Branch on selection/i });
    await user.click(branchSelBtn);
    getSelSpy.mockRestore();

    await waitFor(() => {
      expect(host.sendMessage).toHaveBeenCalledTimes(2);
    });

    // 3rd branch via Ask Branch -> queued (max-2 cap reached, sendMessage still 2!)
    await user.type(screen.getByLabelText(/Ask a branch question/i), 'How does refresh rotation work?');
    await user.click(screen.getByRole('button', { name: /Ask Branch/i }));
    await waitFor(() => {
      expect(screen.getByLabelText('Queued')).toBeInTheDocument();
    });
    expect(host.sendMessage).toHaveBeenCalledTimes(2);

    // Free active slots cleanly so the next Ask Branch dispatches and rejects
    for (const n of Object.values(host.subjectMap.get('s1')!.nodes)) {
      if (n.status === 'researching' || n.status === 'queued') n.status = 'ready';
    }
    host.sendMessage.mockRejectedValueOnce(new Error('Host offline'));
    await user.type(screen.getByLabelText(/Ask a branch question/i), 'Check PKCE');
    await user.click(screen.getByRole('button', { name: /Ask Branch/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'mark_node_error' }),
      );
    });
  });

  it('supports browsing folders and files via list_directory picker in NewSubjectDialog when hostRoots is []', async () => {
    const user = userEvent.setup();
    const host = createMockHost({ subjects: [], hostRoots: [] });
    host.toolHandlers.set('list_directory', async (args) => {
      const p = (args.path as string | undefined) ?? '/Users/dev';
      if (p === '/Users/dev') {
        return {
          currentPath: '/Users/dev',
          parentPath: '/Users',
          entries: [
            { name: 'my-repo', path: '/Users/dev/my-repo', kind: 'directory' },
            { name: 'notes.txt', path: '/Users/dev/notes.txt', kind: 'file' },
          ],
        };
      }
      if (p === '/Users/dev/my-repo') {
        return {
          currentPath: '/Users/dev/my-repo',
          parentPath: '/Users/dev',
          entries: [
            { name: 'src', path: '/Users/dev/my-repo/src', kind: 'directory' },
            { name: 'README.md', path: '/Users/dev/my-repo/README.md', kind: 'file' },
          ],
        };
      }
      throw new Error(`Path not found: ${p}`);
    });

    render(<App bridge={host.bridge} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /\+ New Subject/i })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: /\+ New Subject/i }));

    // Open file/folder picker
    await user.click(screen.getByRole('button', { name: /Browse/i }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'my-repo' })).toBeInTheDocument();
    });

    // Drill into directory, then click a file to select its parent folder
    await user.click(screen.getByRole('button', { name: 'my-repo' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'README.md' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: 'README.md' }));

    const rootInput = screen.getByLabelText(/^Workspace Root$/i) as HTMLInputElement;
    expect(rootInput.value).toBe('/Users/dev/my-repo');

    // Submit with picked path
    await user.type(screen.getByLabelText(/root question/i), 'Explain the architecture');
    await user.click(screen.getByRole('button', { name: /Start Exploration/i }));

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'create_subject',
          arguments: expect.objectContaining({
            workspaceRoot: '/Users/dev/my-repo',
            initialQuestion: 'Explain the architecture',
          }),
        }),
      );
    });
  });

  it('renders bodyMarkdown as formatted Markdown (headings, lists, code blocks, quotes, inline styles) while preserving [[concept]] pills', async () => {
    const rootNode = makeNode({
      id: 'n-root',
      subjectId: 's-md',
      title: 'Markdown Answer',
      bodyMarkdown: [
        '## Architecture Overview',
        '',
        'The system uses **MCP** and *React* with `stdio` transport and [[Concept Pills]].',
        '',
        '- Bullet one with `inline`',
        '- Bullet two',
        '',
        '1. Step one',
        '2. Step two',
        '',
        '> Note: always verify citations.',
        '',
        '```ts',
        'const x = 1;',
        '```',
      ].join('\n'),
    });
    const subject: Subject = {
      id: 's-md',
      revision: 1,
      title: 'Markdown Answer',
      workspaceRoot: '/workspace/repo',
      rootNodeId: 'n-root',
      nodes: { 'n-root': rootNode },
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const host = createMockHost({ subjects: [subject] });
    render(<App bridge={host.bridge} />);

    const body = await screen.findByTestId('article-body');
    expect(within(body).getByRole('heading', { level: 2, name: 'Architecture Overview' })).toBeInTheDocument();
    expect(body.querySelector('strong')?.textContent).toBe('MCP');
    expect(body.querySelector('em')?.textContent).toBe('React');
    expect(body.querySelector('p code')?.textContent).toBe('stdio');
    expect(within(body).getByRole('button', { name: 'Concept Pills' })).toHaveClass('ce-pill');
    expect(body.querySelectorAll('ul > li')).toHaveLength(2);
    expect(body.querySelectorAll('ol > li')).toHaveLength(2);
    expect(body.querySelector('blockquote')?.textContent).toContain('Note: always verify citations.');
    expect(body.querySelector('pre code')?.textContent).toContain('const x = 1;');
  });

  it('allows clicking word count at top to pick a target word count and dispatches with ±15% range', async () => {
    const user = userEvent.setup();
    const rootNode = makeNode({
      id: 'n-root',
      subjectId: 's-wc',
      title: 'Word Count Test',
      bodyMarkdown: 'One two three.',
    });
    const subject: Subject = {
      id: 's-wc',
      revision: 1,
      title: 'Word Count Test',
      workspaceRoot: '/workspace/repo',
      rootNodeId: 'n-root',
      nodes: { 'n-root': rootNode },
      createdAt: '2026-12-06T00:00:00.000Z',
      updatedAt: '2026-12-06T00:00:00.000Z',
    };

    const host = createMockHost({ subjects: [subject] });
    host.toolHandlers.set('regenerate_node_with_length', async (args) => {
      const n = host.subjectMap.get(args.subjectId as string)!.nodes[args.nodeId as string];
      n.status = 'queued';
      n.queuedKind = 'research';
      n.targetWordCount = args.targetWordCount as number;
      n.activeAttemptId = 'att-wc';
      return { node: n };
    });

    render(<App bridge={host.bridge} />);

    const wcBtn = await screen.findByRole('button', { name: /~3 words/i });
    await user.click(wcBtn);

    const presetBtn = screen.getByRole('button', { name: /150 words/i });
    await user.click(presetBtn);

    await waitFor(() => {
      expect(host.callServerTool).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'regenerate_node_with_length',
          arguments: { subjectId: 's-wc', nodeId: 'n-root', targetWordCount: 150 },
        }),
      );
      expect(host.sendMessage).toHaveBeenCalledTimes(1);
    });

    const msgText = host.sendMessage.mock.calls[0][0].content[0].text;
    expect(msgText).toContain('150 words');
    expect(msgText).toContain('128–173 words');
  });
});
