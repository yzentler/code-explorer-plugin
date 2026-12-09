import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { ExplorerStore } from './store.js';

export const APP_RESOURCE_URI = 'ui://code-explorer/app.html';
export const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const APP_ONLY_META = { ui: { visibility: ['app'] } } as const;
const MODEL_ONLY_META = { ui: { visibility: ['model'] } } as const;

export interface CreateExplorerServerOptions {
  dataDir: string;
  workspaceRootArg?: string;
  appHtmlPath?: string;
}

function defaultAppHtmlPath(): string {
  if (process.env.CODE_EXPLORER_APP_HTML) {
    return process.env.CODE_EXPLORER_APP_HTML;
  }
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, '..', '..', 'ui', 'dist', 'index.html');
}

function isDisallowedGlobalRoot(candidate: string): boolean {
  try {
    const real = fs.realpathSync(candidate);
    const home = fs.realpathSync(os.homedir());
    return real === '/' || real === home;
  } catch {
    return true;
  }
}

function parseFileRootUri(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    const fsPath = fileURLToPath(uri);
    const real = fs.realpathSync(fsPath);
    if (!fs.statSync(real).isDirectory() || isDisallowedGlobalRoot(real)) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

function jsonResult(data: unknown, summaryText?: string) {
  return {
    content: [
      {
        type: 'text' as const,
        text: summaryText ?? JSON.stringify(data),
      },
    ],
    structuredContent:
      data !== null && typeof data === 'object' && !Array.isArray(data)
        ? (data as Record<string, unknown>)
        : { value: data },
  };
}

function errorResult(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
  };
}

const CitationInputSchema = z.object({
  filePath: z.string(),
  startLine: z.number().int(),
  endLine: z.number().int(),
  symbol: z.string().optional(),
});

export function createExplorerServer(options: CreateExplorerServerOptions): {
  mcpServer: McpServer;
  store: ExplorerStore;
} {
  const mcpServer = new McpServer(
    { name: 'code-explorer', version: '0.1.0' },
    { capabilities: { resources: {}, tools: {} } },
  );

  const getHostRoots = async (): Promise<string[]> => {
    const roots: string[] = [];
    try {
      const res = await mcpServer.server.listRoots();
      for (const r of res.roots ?? []) {
        const parsed = parseFileRootUri(r.uri);
        if (parsed && !roots.includes(parsed)) {
          roots.push(parsed);
        }
      }
    } catch {
      // Host does not support roots/list or not connected yet
    }

    if (roots.length === 0 && options.workspaceRootArg) {
      try {
        const realArg = fs.realpathSync(options.workspaceRootArg);
        if (fs.statSync(realArg).isDirectory() && !isDisallowedGlobalRoot(realArg)) {
          roots.push(realArg);
        }
      } catch {
        // Ignore invalid --workspace-root
      }
    }

    return roots;
  };

  const store = new ExplorerStore({
    dataDir: options.dataDir,
    getHostRoots,
  });

  const htmlPath = options.appHtmlPath ?? defaultAppHtmlPath();

  mcpServer.registerResource(
    'code-explorer-ui',
    APP_RESOURCE_URI,
    {
      title: 'Code Explorer UI',
      description: 'Interactive Concept Tree branching discussion UI',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => {
      const html = fs.readFileSync(htmlPath, 'utf8');
      return {
        contents: [
          {
            uri: APP_RESOURCE_URI,
            mimeType: APP_MIME_TYPE,
            text: html,
          },
        ],
      };
    },
  );

  // Entrypoint tool (aux_pane + global)
  mcpServer.registerTool(
    'open_code_explorer',
    {
      title: 'Code Explorer',
      description: 'Open the interactive tree-structured Code Explorer workspace.',
      inputSchema: {
        subjectId: z.string().optional(),
        nodeId: z.string().optional(),
      },
      _meta: {
        ui: { resourceUri: APP_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Code Explorer' },
            { type: 'global', title: 'Code Explorer' },
          ],
        },
      },
    },
    async (args) => {
      try {
        const [index, hostRoots, dispatchState] = await Promise.all([
          store.listSubjects(),
          getHostRoots(),
          store.getGlobalDispatchState(),
        ]);
        const targetSubjectId = args.subjectId ?? index.activeSubjectId;
        let activeSubject = null;
        if (targetSubjectId) {
          try {
            const targetNodeId = args.nodeId ?? index.activeNodeId ?? undefined;
            activeSubject = await store.getSubject(targetSubjectId, targetNodeId);
          } catch {
            activeSubject = null;
          }
        }
        return jsonResult(
          {
            index,
            hostRoots,
            dispatchState,
            activeSubject,
          },
          `Code Explorer opened (${index.subjects.length} subject(s)).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // --- App-only tools (["app"]) ---

  mcpServer.registerTool(
    'get_host_roots',
    {
      description: 'Return validated workspace roots exposed by the MCP host.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        return jsonResult({ hostRoots: await getHostRoots() });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'list_subjects',
    {
      description: 'List saved subjects, active selection, and global worker dispatch state.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const [index, dispatchState, hostRoots] = await Promise.all([
          store.listSubjects(),
          store.getGlobalDispatchState(),
          getHostRoots(),
        ]);
        return jsonResult({ index, dispatchState, hostRoots });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'get_subject',
    {
      description: 'Get full subject tree with staleness evaluated only on activeNodeId.',
      inputSchema: {
        subjectId: z.string(),
        activeNodeId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, activeNodeId }) => {
      try {
        const subject = await store.getSubject(subjectId, activeNodeId);
        return jsonResult({ subject });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'get_subject_status',
    {
      description: 'Lightweight polling snapshot of node statuses, verification dots, and global slots.',
      inputSchema: {
        subjectId: z.string(),
        activeNodeId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, activeNodeId }) => {
      try {
        const status = await store.getSubjectStatus(subjectId, activeNodeId);
        return jsonResult(status);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'get_node',
    {
      description: 'Get a single node with fresh stat-cached verification status.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const node = await store.getNode(subjectId, nodeId);
        return jsonResult({ node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'create_subject',
    {
      description: 'Create a new subject with its root node in queued status.',
      inputSchema: {
        initialQuestion: z.string(),
        workspaceRoot: z.string().optional(),
        title: z.string().optional(),
        grounding: z.enum(['codebase', 'conceptual']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const created = await store.createSubject(args);
        return jsonResult(created);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'create_pending_node',
    {
      description: 'Create a pending child node in queued status or reuse matching concept child.',
      inputSchema: {
        subjectId: z.string(),
        parentId: z.string(),
        question: z.string(),
        title: z.string().optional(),
        grounding: z.enum(['codebase', 'conceptual']).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const res = await store.createPendingNode(args);
        return jsonResult(res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'mark_node_verifying',
    {
      description: 'Snapshot ready state and queue an existing node for adversarial Re-verify.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const node = await store.markNodeVerifying(subjectId, nodeId);
        return jsonResult({ node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'mark_node_dispatched',
    {
      description: 'Atomically transition a queued node to active if globalActiveSlotCount < 2.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
        attemptId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId, attemptId }) => {
      try {
        const res = await store.markNodeDispatched(subjectId, nodeId, attemptId);
        return jsonResult(res);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'retry_node_work',
    {
      description: 'Rotate attemptId and re-queue an errored or slow node.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const node = await store.retryNodeWork(subjectId, nodeId);
        return jsonResult({ node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'mark_node_error',
    {
      description: 'Record a dispatch failure on a node and free its worker slot.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
        attemptId: z.string(),
        errorMessage: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId, attemptId, errorMessage }) => {
      try {
        const node = await store.markNodeError(subjectId, nodeId, attemptId, errorMessage);
        return jsonResult({ node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'cancel_node_work',
    {
      description: 'Cancel queued, active, or errored node work (removing child, restoring verify, or deleting pending root).',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const node = await store.cancelNodeWork(subjectId, nodeId);
        return jsonResult({ cancelled: true, restoredNode: node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'prune_subtree',
    {
      description: 'Prune a non-root node and its descendants, returning an undo snapshot.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const snapshot = await store.pruneSubtree(subjectId, nodeId);
        return jsonResult({ snapshot });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'restore_subtree',
    {
      description: 'Restore a pruned subtree from the bounded in-memory undo buffer.',
      inputSchema: {
        undoToken: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ undoToken }) => {
      try {
        const subject = await store.restoreSubtree(undoToken);
        return jsonResult({ subject });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'delete_subject',
    {
      description: 'Delete a saved subject and its tree.',
      inputSchema: {
        subjectId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId }) => {
      try {
        await store.deleteSubject(subjectId);
        return jsonResult({ deleted: true, subjectId });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'export_subject_json',
    {
      description: 'Export a subject tree as formatted JSON.',
      inputSchema: {
        subjectId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId }) => {
      try {
        const json = await store.exportSubjectJson(subjectId);
        return jsonResult({ json });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'import_subject_json',
    {
      description: 'Validate and import a subject JSON payload with optional host-root rebasing.',
      inputSchema: {
        json: z.string(),
        rebaseWorkspaceRoot: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ json, rebaseWorkspaceRoot }) => {
      try {
        const subject = await store.importSubjectJson(json, rebaseWorkspaceRoot);
        return jsonResult({ subject });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'export_subject_markdown',
    {
      description: 'Export a subject tree as indented Markdown with citations and badges.',
      inputSchema: {
        subjectId: z.string(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId }) => {
      try {
        const markdown = await store.exportSubjectMarkdown(subjectId);
        return jsonResult({ markdown });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'set_active_selection',
    {
      description: 'Persist active subjectId and nodeId in index.json.',
      inputSchema: {
        activeSubjectId: z.string().nullable(),
        activeNodeId: z.string().nullable(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ activeSubjectId, activeNodeId }) => {
      try {
        const index = await store.setActiveSelection(activeSubjectId, activeNodeId);
        return jsonResult({ index });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'list_directory',
    {
      description: 'List directories and files at a local path for the workspace picker.',
      inputSchema: {
        path: z.string().optional(),
        includeHidden: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ path: inputPath, includeHidden }) => {
      try {
        const home = os.homedir();
        const raw = inputPath?.trim() ?? '';
        let target: string;
        if (!raw || raw === '~') {
          target = home;
        } else if (raw.startsWith('~/')) {
          target = path.join(home, raw.slice(2));
        } else {
          target = path.resolve(raw);
        }

        const stat = fs.statSync(target);
        const dirPath = stat.isDirectory()
          ? fs.realpathSync(target)
          : fs.realpathSync(path.dirname(target));
        const parent = path.dirname(dirPath);
        const parentPath = parent !== dirPath ? parent : null;

        const dirents = fs.readdirSync(dirPath, { withFileTypes: true });
        const entries: Array<{ name: string; path: string; kind: 'directory' | 'file' }> = [];
        for (const d of dirents) {
          if (!includeHidden && d.name.startsWith('.')) continue;
          const entryPath = path.join(dirPath, d.name);
          let isDir = d.isDirectory();
          let isFile = d.isFile();
          if (d.isSymbolicLink()) {
            try {
              const s = fs.statSync(entryPath);
              isDir = s.isDirectory();
              isFile = s.isFile();
            } catch {
              continue;
            }
          }
          if (!isDir && !isFile) continue;
          entries.push({
            name: d.name,
            path: entryPath,
            kind: isDir ? 'directory' : 'file',
          });
        }

        entries.sort((a, b) => {
          if (a.kind !== b.kind) return a.kind === 'directory' ? -1 : 1;
          return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        });

        return jsonResult({ currentPath: dirPath, parentPath, entries });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'regenerate_node_with_length',
    {
      description: 'Queue a ready node for research with a target word count (±15% tolerance).',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
        targetWordCount: z.number().int().min(50).max(5000),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, nodeId, targetWordCount }) => {
      try {
        const node = await store.regenerateNodeWithLength(subjectId, nodeId, targetWordCount);
        return jsonResult({ node });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'read_citation_snippet',
    {
      description: 'Read a cited file snippet with surrounding context and highlighted line flags.',
      inputSchema: {
        subjectId: z.string(),
        filePath: z.string(),
        startLine: z.number().int().min(1),
        endLine: z.number().int().min(1),
        contextLines: z.number().int().min(0).max(50).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, filePath, startLine, endLine, contextLines }) => {
      try {
        const subject = await store.getSubject(subjectId);
        if (!subject.workspaceRoot) {
          throw new Error('Subject has no workspaceRoot configured.');
        }
        const rootReal = fs.realpathSync(subject.workspaceRoot);
        const resolved = path.resolve(rootReal, filePath);
        const realFile = fs.realpathSync(resolved);
        if (realFile !== rootReal && !realFile.startsWith(rootReal + path.sep)) {
          throw new Error(`Citation path escapes workspace root: "${filePath}"`);
        }
        const raw = fs.readFileSync(realFile, 'utf8');
        const allLines = raw.split(/\r?\n/);
        const totalLines = allLines.length;
        const clampedStart = Math.max(1, Math.min(startLine, totalLines));
        const clampedEnd = Math.max(clampedStart, Math.min(endLine, totalLines));
        const ctx = contextLines ?? 8;
        const snippetStartLine = Math.max(1, clampedStart - ctx);
        const snippetEndLine = Math.min(totalLines, clampedEnd + ctx);
        const lines = [];
        for (let ln = snippetStartLine; ln <= snippetEndLine; ln++) {
          lines.push({
            lineNumber: ln,
            text: allLines[ln - 1] ?? '',
            highlighted: ln >= clampedStart && ln <= clampedEnd,
          });
        }
        return jsonResult({
          filePath,
          absolutePath: realFile,
          startLine: clampedStart,
          endLine: clampedEnd,
          snippetStartLine,
          totalLines,
          lines,
        });
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'resolve_code_reference',
    {
      description: 'Resolve an inline function, symbol, or filename reference inside workspaceRoot and return a highlighted snippet.',
      inputSchema: {
        subjectId: z.string(),
        reference: z.string(),
        preferredFiles: z.array(z.string()).optional(),
        contextLines: z.number().int().min(0).max(50).optional(),
      },
      _meta: APP_ONLY_META,
    },
    async ({ subjectId, reference, preferredFiles, contextLines }) => {
      try {
        const subject = await store.getSubject(subjectId);
        if (!subject.workspaceRoot) {
          throw new Error('Subject has no workspaceRoot configured.');
        }
        const rootReal = fs.realpathSync(subject.workspaceRoot);
        const ctx = contextLines ?? 8;
        const trimmed = reference.trim();
        const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', 'target', 'coverage', '.venv', 'venv']);

        const makeSnippet = (relPath: string, realFile: string, startLine: number, endLine: number) => {
          const allLines = fs.readFileSync(realFile, 'utf8').split(/\r?\n/);
          const totalLines = allLines.length;
          const clampedStart = Math.max(1, Math.min(startLine, totalLines));
          const clampedEnd = Math.max(clampedStart, Math.min(endLine, totalLines));
          const snippetStartLine = Math.max(1, clampedStart - ctx);
          const snippetEndLine = Math.min(totalLines, clampedEnd + ctx);
          const lines = [];
          for (let ln = snippetStartLine; ln <= snippetEndLine; ln++) {
            lines.push({
              lineNumber: ln,
              text: allLines[ln - 1] ?? '',
              highlighted: ln >= clampedStart && ln <= clampedEnd,
            });
          }
          return {
            filePath: relPath,
            absolutePath: realFile,
            startLine: clampedStart,
            endLine: clampedEnd,
            snippetStartLine,
            totalLines,
            lines,
          };
        };

        const collectWorkspaceFiles = (maxFiles = 500): { relPath: string; realFile: string }[] => {
          const results: { relPath: string; realFile: string }[] = [];
          const seen = new Set<string>();
          const addIfValid = (rel: string) => {
            try {
              const resolved = path.resolve(rootReal, rel);
              const real = fs.realpathSync(resolved);
              if (seen.has(real)) return;
              if (real !== rootReal && !real.startsWith(rootReal + path.sep)) return;
              const stat = fs.statSync(real);
              if (!stat.isFile() || stat.size > 512 * 1024) return;
              seen.add(real);
              results.push({ relPath: path.relative(rootReal, real).replace(/\\/g, '/'), realFile: real });
            } catch {
              // ignore invalid
            }
          };

          for (const pref of preferredFiles ?? []) {
            addIfValid(pref);
          }

          const queue: string[] = [rootReal];
          while (queue.length > 0 && results.length < maxFiles) {
            const dir = queue.shift()!;
            let entries: fs.Dirent[];
            try {
              entries = fs.readdirSync(dir, { withFileTypes: true });
            } catch {
              continue;
            }
            for (const entry of entries) {
              if (results.length >= maxFiles) break;
              if (entry.name.startsWith('.') && entry.name !== '.env') continue;
              if (entry.isDirectory()) {
                if (!SKIP_DIRS.has(entry.name)) {
                  queue.push(path.join(dir, entry.name));
                }
              } else if (entry.isFile()) {
                const full = path.join(dir, entry.name);
                if (!seen.has(full)) {
                  addIfValid(path.relative(rootReal, full));
                }
              }
            }
          }
          return results;
        };

        const files = collectWorkspaceFiles();

        // 1. Filename match (e.g. `firestore.rules`, `offlineOutbox.ts`)
        if (/^[A-Za-z0-9_./ -]+\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(trimmed) && !trimmed.endsWith('()')) {
          const lower = trimmed.toLowerCase();
          const matchedFile = files.find(
            (f) => f.relPath.toLowerCase() === lower || f.relPath.toLowerCase().endsWith(`/${lower}`),
          );
          if (matchedFile) {
            return jsonResult(makeSnippet(matchedFile.relPath, matchedFile.realFile, 1, 15));
          }
        }

        // 2. Symbol / function match (e.g. `offlineOutbox.retryFailed()`, `incrementAttempts()`)
        const clean = trimmed.replace(/\(\)$/, '');
        const parts = clean.split('.');
        const symbol = parts[parts.length - 1] ?? clean;
        const qualifier = parts.length > 1 ? parts[parts.length - 2]?.toLowerCase() : '';
        const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const defRe = new RegExp(
          `(?:\\b(?:function|def|fn|func|class|interface|type|const|let|var|async|public|private|protected|static)\\s+${escaped}\\b|\\b${escaped}\\s*(?:=\\s*(?:async\\s*)?\\(|\\([^)]*\\)\\s*(?::\\s*[^{]+)?\\{))`,
        );
        const anyRe = new RegExp(`\\b${escaped}\\b`);

        // Prioritize preferred files, then files matching qualifier name, then rest
        const orderedFiles = [...files].sort((a, b) => {
          const aPref = (preferredFiles ?? []).includes(a.relPath) ? 0 : 1;
          const bPref = (preferredFiles ?? []).includes(b.relPath) ? 0 : 1;
          if (aPref !== bPref) return aPref - bPref;
          if (qualifier) {
            const aQual = a.relPath.toLowerCase().includes(qualifier) ? 0 : 1;
            const bQual = b.relPath.toLowerCase().includes(qualifier) ? 0 : 1;
            if (aQual !== bQual) return aQual - bQual;
          }
          return 0;
        });

        let fallbackMatch: { relPath: string; realFile: string; line: number } | null = null;
        for (const f of orderedFiles) {
          let content: string;
          try {
            content = fs.readFileSync(f.realFile, 'utf8');
          } catch {
            continue;
          }
          if (!content.includes(symbol)) continue;
          const fileLines = content.split(/\r?\n/);
          for (let i = 0; i < fileLines.length; i++) {
            const lineText = fileLines[i];
            if (defRe.test(lineText)) {
              return jsonResult(makeSnippet(f.relPath, f.realFile, i + 1, i + 1));
            }
            if (!fallbackMatch && anyRe.test(lineText)) {
              fallbackMatch = { relPath: f.relPath, realFile: f.realFile, line: i + 1 };
            }
          }
        }

        if (fallbackMatch) {
          return jsonResult(
            makeSnippet(fallbackMatch.relPath, fallbackMatch.realFile, fallbackMatch.line, fallbackMatch.line),
          );
        }

        throw new Error(`Could not locate "${reference}" in workspace.`);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  // --- Model-only tools (["model"]) ---

  mcpServer.registerTool(
    'get_branch_context',
    {
      description: 'Get isolated Root -> Parent ancestor context, workspaceRoot, and activeAttemptId for a node.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
      },
      _meta: MODEL_ONLY_META,
    },
    async ({ subjectId, nodeId }) => {
      try {
        const context = await store.getBranchContext(subjectId, nodeId);
        return jsonResult(context);
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'save_node_answer',
    {
      description: 'Save a verified codebase-grounded or conceptual answer for a researching node.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
        attemptId: z.string(),
        title: z.string(),
        summary: z.string(),
        bodyMarkdown: z.string(),
        grounding: z.enum(['codebase', 'conceptual']),
        citations: z.array(CitationInputSchema),
        verificationNotes: z.string(),
      },
      _meta: MODEL_ONLY_META,
    },
    async (args) => {
      try {
        const node = await store.saveNodeAnswer(args);
        return jsonResult(
          { nodeId: node.id, title: node.title, citationCount: node.citations.length },
          `Saved "${node.title}" (${node.citations.length} citation(s)).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'create_and_save_child_node',
    {
      description: 'Atomically create and save a verified child node from a Link Chat Mic follow-up.',
      inputSchema: {
        subjectId: z.string(),
        parentNodeId: z.string(),
        question: z.string(),
        title: z.string(),
        summary: z.string(),
        bodyMarkdown: z.string(),
        grounding: z.enum(['codebase', 'conceptual']),
        citations: z.array(CitationInputSchema),
        verificationNotes: z.string(),
      },
      _meta: MODEL_ONLY_META,
    },
    async (args) => {
      try {
        const node = await store.createAndSaveChildNode(args);
        return jsonResult(
          { nodeId: node.id, title: node.title, citationCount: node.citations.length },
          `Created child "${node.title}" (${node.citations.length} citation(s)).`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  mcpServer.registerTool(
    'save_verification_result',
    {
      description: 'Persist adversarial Re-verify findings and optional updated body/citations.',
      inputSchema: {
        subjectId: z.string(),
        nodeId: z.string(),
        attemptId: z.string(),
        verificationStatus: z.enum(['verified', 'discrepancy_found', 'conceptual']),
        notes: z.string(),
        discrepancySummary: z.string().optional(),
        bodyMarkdown: z.string().optional(),
        citations: z.array(CitationInputSchema).optional(),
      },
      _meta: MODEL_ONLY_META,
    },
    async (args) => {
      try {
        const node = await store.saveVerificationResult(args);
        return jsonResult(
          { nodeId: node.id, verificationStatus: node.verification.status },
          `Verified "${node.title}": ${node.verification.status}.`,
        );
      } catch (err) {
        return errorResult(err);
      }
    },
  );

  return { mcpServer, store };
}
