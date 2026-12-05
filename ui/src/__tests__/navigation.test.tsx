import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../App.js';
import type { Subject } from '../types.js';
import { createMockHost, makeNode } from './mockHost.js';

function buildFixtureSubjects(): Subject[] {
  const s1: Subject = {
    id: 'subj-1',
    revision: 1,
    title: 'Explain Firestore',
    workspaceRoot: '/workspace/repo',
    rootNodeId: 'n-root',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    nodes: {
      'n-root': makeNode({
        id: 'n-root',
        subjectId: 'subj-1',
        parentId: null,
        childIds: ['n-child', 'n-sib'],
        title: 'explain firestore to me',
        bodyMarkdown: 'Uses [[WebSockets]] and [[Vector Search]].',
        concepts: ['WebSockets', 'Vector Search'],
      }),
      'n-child': makeNode({
        id: 'n-child',
        subjectId: 'subj-1',
        parentId: 'n-root',
        childIds: ['n-grand'],
        title: 'how is firestore based on',
        bodyMarkdown: 'Built on [[Paxos]] and [[WebSockets]].',
        concepts: ['Paxos', 'WebSockets'],
      }),
      'n-grand': makeNode({
        id: 'n-grand',
        subjectId: 'subj-1',
        parentId: 'n-child',
        childIds: [],
        title: 'WebSockets',
        bodyMarkdown: 'Bidirectional stream details.',
      }),
      'n-sib': makeNode({
        id: 'n-sib',
        subjectId: 'subj-1',
        parentId: 'n-root',
        childIds: [],
        title: 'Vector Search',
        bodyMarkdown: 'Vector similarity overview.',
      }),
    },
  };

  const s2: Subject = {
    id: 'subj-2',
    revision: 1,
    title: 'Auth Architecture',
    workspaceRoot: '/workspace/repo',
    rootNodeId: 'a-root',
    createdAt: '2026-12-06T00:00:00.000Z',
    updatedAt: '2026-12-06T00:00:00.000Z',
    nodes: {
      'a-root': makeNode({
        id: 'a-root',
        subjectId: 'subj-2',
        parentId: null,
        childIds: [],
        title: 'Session Auth Overview',
        bodyMarkdown: 'Uses [[JWT]].',
        concepts: ['JWT'],
      }),
    },
  };

  return [s1, s2];
}

describe('navigation — Slice 4.2: Concept Tree browsing, history & zero chat messages', () => {
  it('restores saved active selection on mount without localStorage, navigates tree/Back/Forward/Parent/Root with zero sendMessage calls', async () => {
    const user = userEvent.setup();
    const subjects = buildFixtureSubjects();
    const host = createMockHost({
      subjects,
      activeSubjectId: 'subj-1',
      activeNodeId: 'n-child',
    });

    // Clear storage spies check
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem');

    render(<App bridge={host.bridge} />);

    // Restores active node (n-child) directly on mount
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'how is firestore based on' })).toBeInTheDocument();
    });
    expect(screen.getByText('4 nodes')).toBeInTheDocument();
    expect(getItemSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();

    // Navigate to grandchild in Concept Map tree
    await user.click(screen.getByRole('treeitem', { name: /WebSockets/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'WebSockets' })).toBeInTheDocument();
    });

    // Click ^ Parent -> goes back to n-child
    await user.click(screen.getByRole('button', { name: /parent/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'how is firestore based on' })).toBeInTheDocument();
    });

    // Click Root -> goes to n-root
    await user.click(screen.getByRole('button', { name: /^root$/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'explain firestore to me' })).toBeInTheDocument();
    });

    // Click Back (<) -> returns to n-child; Forward (>) -> returns to n-root
    await user.click(screen.getByRole('button', { name: /back/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'how is firestore based on' })).toBeInTheDocument();
    });
    await user.click(screen.getByRole('button', { name: /forward/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'explain firestore to me' })).toBeInTheDocument();
    });

    // Collapse child branch in Concept Map hides grandchild
    const toggleBtn = screen.getByRole('button', { name: /collapse how is firestore based on/i });
    await user.click(toggleBtn);
    expect(screen.queryByRole('treeitem', { name: /WebSockets/i })).not.toBeInTheDocument();

    // Switch subject in Saved Subjects
    await user.click(screen.getByRole('button', { name: /^Auth Architecture/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'Session Auth Overview' })).toBeInTheDocument();
    });

    // Toggle sidebar off & back on
    await user.click(screen.getByRole('button', { name: /toggle sidebar/i }));
    expect(screen.queryByText(/CONCEPT MAP/i)).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /toggle sidebar/i }));
    expect(screen.getByText(/CONCEPT MAP/i)).toBeInTheDocument();

    // Zero messages sent to Antigravity left chat panel
    expect(host.sendMessage).not.toHaveBeenCalled();

    getItemSpy.mockRestore();
    setItemSpy.mockRestore();
  });
});
