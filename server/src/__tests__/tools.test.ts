import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createExplorerServer } from '../tools.js';

async function setupClientAndServer(opts?: {
  roots?: string[];
  workspaceRootArg?: string;
  htmlOverridePath?: string;
}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-tools-'));
  const dataDir = path.join(base, 'data');
  const repoDir = path.join(base, 'repo');
  fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, 'src', 'app.ts'),
    'export function boot() {\n  return "ok";\n}\n',
    'utf8',
  );
  const realRepo = fs.realpathSync(repoDir);

  const htmlFile = opts?.htmlOverridePath ?? path.join(base, 'app.html');
  if (!opts?.htmlOverridePath) {
    fs.writeFileSync(htmlFile, '<!doctype html><html><body>Code Explorer Test</body></html>', 'utf8');
  }

  const hostRoots = opts?.roots ?? [realRepo];
  const { mcpServer } = createExplorerServer({
    dataDir,
    workspaceRootArg: opts?.workspaceRootArg,
    appHtmlPath: htmlFile,
  });

  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    { capabilities: { roots: { listChanged: false } } },
  );

  // Respond to MCP roots/list from server
  const { ListRootsRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
  client.setRequestHandler(ListRootsRequestSchema, async () => ({
    roots: hostRoots.map((r) => ({ uri: `file://${r}`, name: path.basename(r) || 'root' })),
  }));

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

  return { base, dataDir, repoDir: realRepo, htmlFile, client, mcpServer };
}

describe('tools — Slice 3.1 & 3.2: UI resource & strict tool visibility / entrypoints', () => {
  it('serves ui://code-explorer/app.html with MIME text/html;profile=mcp-app and prefersBorder false', async () => {
    const { client, mcpServer } = await setupClientAndServer();
    try {
      const resources = await client.listResources();
      const uiRes = resources.resources.find((r) => r.uri === 'ui://code-explorer/app.html');
      expect(uiRes).toBeDefined();
      expect(uiRes?.mimeType).toBe('text/html;profile=mcp-app');
      expect((uiRes?._meta as any)?.ui?.prefersBorder).toBe(false);

      const readRes = await client.readResource({ uri: 'ui://code-explorer/app.html' });
      expect(readRes.contents[0].mimeType).toBe('text/html;profile=mcp-app');
      expect((readRes.contents[0] as any).text).toContain('Code Explorer Test');
    } finally {
      await mcpServer.close();
    }
  });

  it('registers all 18 app-only tools, 4 model-only tools, and open_code_explorer entrypoints', async () => {
    const { client, mcpServer } = await setupClientAndServer();
    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));

      const entry = byName.get('open_code_explorer');
      expect(entry).toBeDefined();
      expect((entry?._meta as any)?.ui?.resourceUri).toBe('ui://code-explorer/app.html');
      expect((entry?._meta as any)?.['com.google.antigravity/ui']?.entrypoints).toEqual([
        { type: 'aux_pane', title: 'Code Explorer' },
        { type: 'global', title: 'Code Explorer' },
      ]);

      const appOnlyTools = [
        'get_host_roots',
        'list_subjects',
        'get_subject',
        'get_subject_status',
        'get_node',
        'create_subject',
        'create_pending_node',
        'mark_node_verifying',
        'mark_node_dispatched',
        'retry_node_work',
        'mark_node_error',
        'cancel_node_work',
        'prune_subtree',
        'restore_subtree',
        'delete_subject',
        'export_subject_json',
        'import_subject_json',
        'export_subject_markdown',
        'set_active_selection',
      ];
      for (const name of appOnlyTools) {
        const tool = byName.get(name);
        expect(tool, `Missing app tool ${name}`).toBeDefined();
        expect((tool?._meta as any)?.ui?.visibility, `Visibility for ${name}`).toEqual(['app']);
      }

      const modelOnlyTools = [
        'get_branch_context',
        'save_node_answer',
        'create_and_save_child_node',
        'save_verification_result',
      ];
      for (const name of modelOnlyTools) {
        const tool = byName.get(name);
        expect(tool, `Missing model tool ${name}`).toBeDefined();
        expect((tool?._meta as any)?.ui?.visibility, `Visibility for ${name}`).toEqual(['model']);
      }
    } finally {
      await mcpServer.close();
    }
  });
});

describe('tools — Slice 3.3 & 3.4: open_code_explorer, host roots & end-to-end tool round-trips', () => {
  it('open_code_explorer({}) returns index, hostRoots (falling back to --workspace-root while rejecting / and $HOME), and dispatchState', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-roots-fallback-'));
    const fallbackRepo = fs.realpathSync(fs.mkdtempSync(path.join(base, 'repo-')));

    // Host returns [] for roots/list -> falls back to --workspace-root
    const { client, mcpServer } = await setupClientAndServer({
      roots: [],
      workspaceRootArg: fallbackRepo,
    });
    try {
      const openRes = await client.callTool({ name: 'open_code_explorer', arguments: {} });
      expect(openRes.isError).toBeFalsy();
      const payload = openRes.structuredContent as any;
      expect(payload.hostRoots).toEqual([fallbackRepo]);
      expect(payload.index.subjects).toEqual([]);
      expect(payload.dispatchState.globalActiveSlotCount).toBe(0);
    } finally {
      await mcpServer.close();
    }

    // Disallowed root (/) in --workspace-root is ignored -> returns []
    const { client: c2, mcpServer: s2 } = await setupClientAndServer({
      roots: [],
      workspaceRootArg: '/',
    });
    try {
      const rootsRes = await c2.callTool({ name: 'get_host_roots', arguments: {} });
      expect((rootsRes.structuredContent as any).hostRoots).toEqual([]);
    } finally {
      await s2.close();
    }
  });

  it('executes full round-trips: create_subject -> dispatch -> get_branch_context -> invalid citation error -> save_node_answer -> mic child -> Re-verify -> get_subject_status', async () => {
    const { client, mcpServer, repoDir } = await setupClientAndServer();
    try {
      const created = await client.callTool({
        name: 'create_subject',
        arguments: { initialQuestion: 'How does boot work?', workspaceRoot: repoDir },
      });
      const { subject, rootNodeId, attemptId } = created.structuredContent as any;

      const dispatched = await client.callTool({
        name: 'mark_node_dispatched',
        arguments: { subjectId: subject.id, nodeId: rootNodeId, attemptId },
      });
      expect((dispatched.structuredContent as any).dispatched).toBe(true);

      const ctxRes = await client.callTool({
        name: 'get_branch_context',
        arguments: { subjectId: subject.id, nodeId: rootNodeId },
      });
      expect((ctxRes.structuredContent as any).activeAttemptId).toBe(attemptId);

      // Invalid citation line range returns isError: true naming file & actual line count (3)
      const badSave = await client.callTool({
        name: 'save_node_answer',
        arguments: {
          subjectId: subject.id,
          nodeId: rootNodeId,
          attemptId,
          title: 'Boot',
          summary: 'Boot summary',
          bodyMarkdown: 'Calls [[boot]].',
          grounding: 'codebase',
          citations: [{ filePath: 'src/app.ts', startLine: 1, endLine: 99 }],
          verificationNotes: 'Attempted',
        },
      });
      expect(badSave.isError).toBe(true);
      expect((badSave.content[0] as any).text).toMatch(/src\/app\.ts.*3 lines/i);

      // Valid save succeeds
      const goodSave = await client.callTool({
        name: 'save_node_answer',
        arguments: {
          subjectId: subject.id,
          nodeId: rootNodeId,
          attemptId,
          title: 'App Boot',
          summary: 'Returns ok.',
          bodyMarkdown: 'Calls [[Boot Entry]].',
          grounding: 'codebase',
          citations: [{ filePath: 'src/app.ts', startLine: 1, endLine: 3, symbol: 'boot' }],
          verificationNotes: 'Read src/app.ts lines 1-3',
        },
      });
      expect(goodSave.isError).toBeFalsy();

      // Link Chat Mic atomic child creation
      const micChild = await client.callTool({
        name: 'create_and_save_child_node',
        arguments: {
          subjectId: subject.id,
          parentNodeId: rootNodeId,
          question: 'What does boot return?',
          title: 'Boot Return Value',
          summary: 'Returns literal ok.',
          bodyMarkdown: 'Returns `"ok"`.',
          grounding: 'codebase',
          citations: [{ filePath: 'src/app.ts', startLine: 2, endLine: 2 }],
          verificationNotes: 'Line 2 returns ok',
        },
      });
      expect(micChild.isError).toBeFalsy();

      // Re-verify flow
      const verifyStart = await client.callTool({
        name: 'mark_node_verifying',
        arguments: { subjectId: subject.id, nodeId: rootNodeId },
      });
      const verifyAttempt = (verifyStart.structuredContent as any).node.activeAttemptId;
      await client.callTool({
        name: 'mark_node_dispatched',
        arguments: { subjectId: subject.id, nodeId: rootNodeId, attemptId: verifyAttempt },
      });
      const verifyDone = await client.callTool({
        name: 'save_verification_result',
        arguments: {
          subjectId: subject.id,
          nodeId: rootNodeId,
          attemptId: verifyAttempt,
          verificationStatus: 'verified',
          notes: 'Confirmed accurate.',
        },
      });
      expect((verifyDone.structuredContent as any).verificationStatus).toBe('verified');

      // Lightweight status polling
      const statusRes = await client.callTool({
        name: 'get_subject_status',
        arguments: { subjectId: subject.id, activeNodeId: rootNodeId },
      });
      const snap = statusRes.structuredContent as any;
      expect(snap.nodeStatuses[rootNodeId]).toBe('ready');
      expect(snap.nodeVerificationStatuses[rootNodeId]).toBe('verified');
      expect(snap.activeNodeVerification.status).toBe('verified');
      expect(snap.globalActiveSlotCount).toBe(0);
    } finally {
      await mcpServer.close();
    }
  });
});

describe('tools — list_directory (app-only file/folder picker)', () => {
  it('lists directories first then files, resolves parent for file paths, and errors on nonexistent path', async () => {
    const { client, mcpServer, repoDir } = await setupClientAndServer();
    try {
      fs.writeFileSync(path.join(repoDir, 'README.md'), '# Repo\n', 'utf8');
      fs.writeFileSync(path.join(repoDir, '.hidden'), 'secret\n', 'utf8');

      const toolsList = await client.listTools();
      const listDirTool = toolsList.tools.find((t) => t.name === 'list_directory');
      expect(listDirTool).toBeDefined();
      expect((listDirTool?._meta as any)?.ui?.visibility).toEqual(['app']);

      // Directory listing: directories first, then files, hidden excluded by default
      const dirRes = await client.callTool({
        name: 'list_directory',
        arguments: { path: repoDir },
      });
      expect(dirRes.isError).toBeFalsy();
      const dirData = dirRes.structuredContent as {
        currentPath: string;
        parentPath: string | null;
        entries: Array<{ name: string; path: string; kind: 'directory' | 'file' }>;
      };
      expect(dirData.currentPath).toBe(repoDir);
      expect(dirData.parentPath).toBe(path.dirname(repoDir));
      expect(dirData.entries).toEqual([
        { name: 'src', path: path.join(repoDir, 'src'), kind: 'directory' },
        { name: 'README.md', path: path.join(repoDir, 'README.md'), kind: 'file' },
      ]);

      // Passing a file path lists its parent directory
      const fileRes = await client.callTool({
        name: 'list_directory',
        arguments: { path: path.join(repoDir, 'src', 'app.ts') },
      });
      expect(fileRes.isError).toBeFalsy();
      const fileData = fileRes.structuredContent as typeof dirData;
      expect(fileData.currentPath).toBe(path.join(repoDir, 'src'));
      expect(fileData.entries).toEqual([
        { name: 'app.ts', path: path.join(repoDir, 'src', 'app.ts'), kind: 'file' },
      ]);

      // Nonexistent path returns isError
      const badRes = await client.callTool({
        name: 'list_directory',
        arguments: { path: path.join(repoDir, 'does-not-exist') },
      });
      expect(badRes.isError).toBe(true);
    } finally {
      await mcpServer.close();
    }
  });
});

describe('tools — regenerate_node_with_length (target word count ±15%)', () => {
  it('queues ready node for research with targetWordCount and exposes ±15% range in get_branch_context', async () => {
    const { client, mcpServer, repoDir } = await setupClientAndServer();
    try {
      const toolsList = await client.listTools();
      const regenTool = toolsList.tools.find((t) => t.name === 'regenerate_node_with_length');
      expect(regenTool).toBeDefined();
      expect((regenTool?._meta as any)?.ui?.visibility).toEqual(['app']);

      // Create subject and complete root node
      const created = await client.callTool({
        name: 'create_subject',
        arguments: {
          initialQuestion: 'How does boot work?',
          workspaceRoot: repoDir,
          grounding: 'codebase',
        },
      });
      const { subject, rootNodeId, attemptId } = created.structuredContent as any;
      await client.callTool({
        name: 'mark_node_dispatched',
        arguments: { subjectId: subject.id, nodeId: rootNodeId, attemptId },
      });
      await client.callTool({
        name: 'save_node_answer',
        arguments: {
          subjectId: subject.id,
          nodeId: rootNodeId,
          attemptId,
          title: 'Boot Flow',
          summary: 'Summary.',
          bodyMarkdown: 'Initial body.',
          grounding: 'codebase',
          citations: [{ filePath: 'src/app.ts', startLine: 1, endLine: 3 }],
          verificationNotes: 'Verified.',
        },
      });

      // Regenerate with targetWordCount: 200
      const regenRes = await client.callTool({
        name: 'regenerate_node_with_length',
        arguments: { subjectId: subject.id, nodeId: rootNodeId, targetWordCount: 200 },
      });
      expect(regenRes.isError).toBeFalsy();
      const regenNode = (regenRes.structuredContent as any).node;
      expect(regenNode.status).toBe('queued');
      expect(regenNode.queuedKind).toBe('research');
      expect(regenNode.targetWordCount).toBe(200);

      // get_branch_context includes targetWordCount and ±15% range (170..230)
      const ctxRes = await client.callTool({
        name: 'get_branch_context',
        arguments: { subjectId: subject.id, nodeId: rootNodeId },
      });
      const ctx = ctxRes.structuredContent as any;
      expect(ctx.targetWordCount).toBe(200);
      expect(ctx.targetWordRange).toEqual({ min: 170, max: 230 });
    } finally {
      await mcpServer.close();
    }
  });

  it('read_citation_snippet returns highlighted lines with context and rejects path traversal', async () => {
    const { client, mcpServer, repoDir } = await setupClientAndServer();
    try {
      const created = await client.callTool({
        name: 'create_subject',
        arguments: { initialQuestion: 'Inspect app.ts?', workspaceRoot: repoDir },
      });
      const { subject } = created.structuredContent as any;

      const res = await client.callTool({
        name: 'read_citation_snippet',
        arguments: {
          subjectId: subject.id,
          filePath: 'src/app.ts',
          startLine: 2,
          endLine: 3,
          contextLines: 1,
        },
      });
      expect(res.isError).toBeFalsy();
      const snippet = res.structuredContent as any;
      expect(snippet.filePath).toBe('src/app.ts');
      expect(snippet.startLine).toBe(2);
      expect(snippet.endLine).toBe(3);
      expect(snippet.lines.map((l: any) => l.lineNumber)).toEqual([1, 2, 3, 4]);
      expect(snippet.lines.filter((l: any) => l.highlighted).map((l: any) => l.lineNumber)).toEqual([
        2, 3,
      ]);

      const bad = await client.callTool({
        name: 'read_citation_snippet',
        arguments: {
          subjectId: subject.id,
          filePath: '../../etc/passwd',
          startLine: 1,
          endLine: 2,
        },
      });
      expect(bad.isError).toBe(true);
    } finally {
      await mcpServer.close();
    }
  });

  it('resolve_code_reference locates a function definition in workspace and returns highlighted snippet', async () => {
    const { client, mcpServer, repoDir } = await setupClientAndServer();
    try {
      const created = await client.callTool({
        name: 'create_subject',
        arguments: { initialQuestion: 'Find boot?', workspaceRoot: repoDir },
      });
      const { subject } = created.structuredContent as any;

      const res = await client.callTool({
        name: 'resolve_code_reference',
        arguments: {
          subjectId: subject.id,
          reference: 'app.boot()',
          preferredFiles: ['src/app.ts'],
        },
      });
      expect(res.isError).toBeFalsy();
      const snippet = res.structuredContent as any;
      expect(snippet.filePath).toBe('src/app.ts');
      expect(snippet.lines.some((l: any) => l.highlighted && l.text.includes('boot'))).toBe(true);
    } finally {
      await mcpServer.close();
    }
  });
});
