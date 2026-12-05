# Code Explorer — Branching Discussion Plugin Design Specification

**Date:** 2026-12-06  
**Plugin ID / Name:** `code-explorer`  
**Target Platform:** Google Antigravity (Plugin + MCP App)

---

## 1. Overview & Goals

**Code Explorer** is an Antigravity plugin that replaces linear, single-thread chat exploration with a persistent, tree-structured **Concept Tree** experience for understanding codebases.

### Core Guarantees
1. **Tree-Structured Exploration Without Left-Panel Overload:** Navigating between saved subjects, jumping across nodes (`<` / `>`, `^ Parent`, `Root`, breadcrumbs, green explored pills), collapsing branches, pruning subtrees, and importing/exporting happen 100% inside the plugin's UI and local MCP server. Zero messages are sent to Antigravity's left chat panel for navigation or pruning. New branch generation runs in isolated background Antigravity conversations (`target: "new"`) so the user's active left-panel conversation stays clean and sibling rabbit-holes never pollute other branches' context.
2. **Verified, Codebase-Grounded Answers:** Every codebase answer is backed by real file reads and server-validated `file:line` citations with SHA-256 content hashes. Nodes display live verification status (`Verified`, `Stale`, `Conceptual`, `Discrepancy Found`), support one-click source inspection in Antigravity, and include an independent adversarial **`Re-verify`** pass.
3. **Seamless Antigravity Built-In Microphone Support:** Users can dictate questions using Antigravity's built-in chat microphone via an explicit **`Link Chat Mic`** toggle that attaches the active node's branch context pill to the chat composer, routes the verified answer into the Concept Tree, and leaves only a single-line confirmation in chat. System-wide dictation also works directly inside the plugin's own follow-up input.
4. **Zero Extra Cost Beyond Subscription:** The entire system runs 100% locally using a stdio Node/TypeScript MCP server, local JSON files under `${PLUGIN_DATA}`, Antigravity's own agent runtime, and Antigravity's built-in microphone. No external LLM APIs, API keys, cloud databases, or hosting are required.

### Explicit v1 Non-Goals
- `EN / עב` bilingual toggle
- Inline `Glosses` hover/toggle definitions
- `Listen` (Text-to-Speech) audio playback
- Cloud sync or multi-user remote storage

---

## 2. Plugin Packaging & Discovery

The plugin ships as a self-contained Antigravity plugin directory:

```text
code-explorer/
├── plugin.json
├── mcp_config.json
├── README.md
├── assets/
│   └── logo.svg
├── skills/
│   └── code-explorer/
│       └── SKILL.md
├── server/
│   ├── package.json
│   ├── tsconfig.json
│   ├── src/
│   │   ├── index.ts
│   │   ├── types.ts
│   │   ├── store.ts
│   │   ├── staleness.ts
│   │   └── tools.ts
│   └── dist/                # Compiled JS executed by mcp_config.json
└── ui/
    ├── package.json
    ├── vite.config.ts       # Uses vite-plugin-singlefile
    ├── src/
    └── dist/
        └── index.html       # Self-contained single-file MCP App (< 10 MiB)
```

### `plugin.json`
```json
{
  "name": "code-explorer",
  "displayName": "Code Explorer",
  "description": "Tree-structured, codebase-verified branching discussions with concept drill-downs, pruning, and staleness tracking.",
  "version": "0.1.0",
  "logo": "assets/logo.svg",
  "suggestedPrompts": [
    "Open Code Explorer and start a new root concept about this codebase architecture",
    "Explore how authentication and session handling work in this repository",
    "Re-verify existing Code Explorer concepts against recent file changes"
  ]
}
```

### `mcp_config.json`
```json
{
  "mcpServers": {
    "explorer": {
      "command": "node",
      "args": [
        "${PLUGIN_ROOT}/server/dist/index.js",
        "--data-dir=${PLUGIN_DATA}"
      ]
    }
  }
}
```

- Antigravity namespaces the server as `code-explorer_explorer`.
- Local loading during development and personal use: symlink or copy the repository's plugin bundle to `~/.gemini/config/plugins/code-explorer` (or `.agents/plugins/code-explorer` for workspace-scoped use). Antigravity discovers it automatically without requiring a restart.

---

## 3. System Architecture & Module Boundaries

The backend MCP server is split into four focused modules under `server/src/` with single-responsibility boundaries:

### 3.1 `types.ts`
Defines all shared TypeScript interfaces (`WorkspaceIndex`, `Subject`, `TreeNode`, `Citation`, `VerificationInfo`, `PrunedSubtreeSnapshot`, `BranchContext`, and structured tool input/output contracts).

### 3.2 `store.ts`
Owns all persistent state under `${PLUGIN_DATA}`:
- **Layout on disk:**
  - `${PLUGIN_DATA}/index.json` — lightweight index of subjects, active selection (`activeSubjectId`, `activeNodeId`), and workspace metadata.
  - `${PLUGIN_DATA}/subjects/<subjectId>.json` — complete tree document per subject (`nodes` map, `rootNodeId`, metadata).
- **Atomic writes:** Writes go to `<file>.tmp.<pid>.<rand>` and are atomically renamed (`fs.rename`) so sudden iframe reloads or process exits never corrupt saved trees.
- **Core operations:**
  - Subject CRUD (`listSubjects`, `getSubject`, `createSubject`, `deleteSubject`, `setActiveSelection`).
  - Node lifecycle (`createPendingNode`, `saveNodeAnswer`, `createAndSaveChildNode`, `markNodeVerifying`, `saveVerificationResult`, `cancelNodeWork`).
  - **Context isolation (`getBranchContext`):** Walks `parentId` from the target node up to `rootNodeId` and returns *only* that linear ancestor path (title, question, summary, key cited paths) plus workspace root — never sibling or unrelated branch content.
  - **Subtree pruning & undo (`pruneSubtree`, `restoreSubtree`):** Removing a non-root node recursively removes the node and all descendants, updates the parent's `childIds`, and returns a `PrunedSubtreeSnapshot` (with `undoToken`, `parentId`, `insertIndex`, and removed `TreeNode` map) held in memory (and optionally bounded recent-undo state) so the UI can restore the exact subtree within the undo window. Deleting the root deletes the subject (handled via `deleteSubject`).
  - **Import / Export:** Schema-validated `exportSubjectJson`, `importSubjectJson` (assigns fresh IDs on collision), and `exportSubjectMarkdown` (renders an indented table of contents + hierarchical sections with citations and verification badges).

### 3.3 `staleness.ts`
Owns all disk verification and hash comparison logic:
- **Path containment & resolution:** Resolves relative `filePath` values against the active workspace root (or validates absolute paths reside inside the active workspace root, rejecting path traversal like `../../etc/passwd`).
- **Hard citation validation:** For each citation:
  1. Verifies the target file exists and is a regular file.
  2. Reads UTF-8 lines and verifies `1 <= startLine <= endLine <= totalLines`.
  3. Computes the file's SHA-256 hex digest.
  4. Returns actionable errors naming the offending `filePath` and line count if invalid.
- **Live staleness evaluation:** Given a node's saved `citations[]`, re-hashes each referenced file on disk:
  - Missing file or hash mismatch flips the computed display state to `stale` and populates `changedFiles[]` (each entry specifying `filePath` and reason: `"modified"` | `"deleted"`).
  - Matching hashes preserve `verified`.

### 3.4 `tools.ts`
Registers the MCP UI resource and strictly segregates tool visibility (`["app"]` vs `["model"]`):

#### UI Resource
- URI: `ui://code-explorer/app.html`
- MIME type: `text/html;profile=mcp-app`
- Resource metadata: `{ "ui": { "prefersBorder": false } }`
- Serves the compiled single-file HTML document from `ui/dist/index.html` (or `CODE_EXPLORER_APP_HTML` override during development).

#### Entrypoint Tool
- `open_code_explorer`:
  - `_meta`:
    ```json
    {
      "ui": { "resourceUri": "ui://code-explorer/app.html" },
      "com.google.antigravity/ui": {
        "entrypoints": [
          { "type": "aux_pane", "title": "Code Explorer" },
          { "type": "global", "title": "Code Explorer" }
        ]
      }
    }
    ```
  - All arguments optional so entrypoint launch (`{}`) succeeds immediately and returns the current workspace index and active subject/node.

#### App-Only Tools (`_meta: { "ui": { "visibility": ["app"] } }`)
Invisible to the LLM; called directly by the React UI via `app.callServerTool`:
1. `list_subjects` — returns all saved subjects, active selection, and workspace metadata.
2. `get_subject` — returns a subject's full tree with live staleness evaluated on nodes (or on active/requested nodes).
3. `get_node` — returns a single node with fresh `staleness.ts` status (used for polling researching/verifying nodes and viewing details).
4. `create_subject` — accepts `{ workspaceRoot, initialQuestion, title? }` and creates a new subject with its root node initialized in `status: "researching"`, returning `{ subject, rootNodeId }` so the UI immediately dispatches the background worker.
5. `create_pending_node` — creates a pending child node (`status: "researching"`) under `parentId` with the user's question/concept. If an already-explored child matches the normalized concept label, returns the existing node instead of creating a duplicate.
6. `mark_node_verifying` — transitions an existing node to `status: "verifying"` before spawning a `Re-verify` worker.
7. `cancel_node_work` — cancels a `researching` / `verifying` / `error` node (deletes an empty pending child or restores prior state on a `Re-verify` node).
8. `prune_subtree` — prunes a non-root node and its descendants; returns a `PrunedSubtreeSnapshot` for Undo.
9. `restore_subtree` — restores a previously pruned subtree snapshot at its original `parentId` and position.
10. `delete_subject` — deletes an entire saved subject.
11. `export_subject_json` / `import_subject_json` — exports or validates-and-imports a subject JSON payload.
12. `export_subject_markdown` — generates a clean Markdown export of the full tree.
13. `set_active_selection` — persists `{ activeSubjectId, activeNodeId }` on the server so iframe reloads restore the exact view.

#### Model-Only Tools (`_meta: { "ui": { "visibility": ["model"] } }`)
Callable only by Antigravity's agent (blocked from direct UI invocation):
1. `get_branch_context` — accepts `{ subjectId, nodeId }` and returns the linear ancestor path (`Root -> ... -> Parent`), target question/concept, current node draft/body & citations (when `Re-verify`ing), workspace root path, and existing child concept labels (to avoid duplicates).
2. `save_node_answer` — used by background workers completing a pending node (`status: "researching"`). Validates citations against disk via `staleness.ts` (unless `grounding: "conceptual"`), records SHA-256 hashes, extracts `[[Concept]]` pills, and sets `status: "ready"`.
3. `create_and_save_child_node` — used in **Link Chat Mic** mode when the user speaks a follow-up in Antigravity's chat composer targeting an existing `parentNodeId`. Creates the child node, validates citations, saves the answer, and returns the new `nodeId`.
4. `save_verification_result` — used by `Re-verify` workers. Validates any updated citations against disk, records `verification.status` (`"verified"` | `"discrepancy_found"` | `"conceptual"`), `verifiedAt`, `notes`, and optional updated `bodyMarkdown` + `citations`, and returns node `status` to `"ready"`.

### 3.5 Skill (`skills/code-explorer/SKILL.md`)
Instructs Antigravity agents on the exact protocol whenever triggered by a Code Explorer prompt or branch context pill:
1. Call `get_branch_context` first to obtain the ancestor path and workspace root.
2. Read the real files in the workspace using Antigravity's file/search tools before making any claims.
3. Wrap key domain/code concepts in `[[Concept Name]]` markers inside `bodyMarkdown` so the UI renders interactive drill-down pills.
4. Provide accurate `citations` (`filePath`, `startLine`, `endLine`, `symbol`) for every codebase claim. If `save_node_answer` / `create_and_save_child_node` rejects a path or line range, re-read the file and fix the citation before retrying.
5. Only set `grounding: "conceptual"` when the question is genuinely language/architecture theory unrelated to files in the workspace.
6. In `Re-verify` mode, independently verify every factual claim in the existing node against current source files — never rubber-stamp.
7. Output only a concise 1-line confirmation in chat (e.g., `✓ Saved "WebSockets" to Code Explorer (verified against 3 files).`) so the left panel stays uncluttered.

---

## 4. Data Flow & Generation Workflows

### 4.1 Zero-Chat Navigation & Pruning
- Clicking a subject in **Saved Subjects**, clicking any node in **Concept Map**, clicking `<` / `>`, `^ Parent`, `Root`, breadcrumbs, or clicking a **green** (already-explored) `[[Concept]]` pill updates local UI state and calls `get_node` / `set_active_selection`.
- Hovering a non-root node and clicking **Prune** calls `prune_subtree`, immediately removes the branch from the tree, switches selection to the parent node if the active node was inside the pruned subtree, and shows a 10-second **Undo** toast backed by `restore_subtree`.
- None of these actions invoke `sendMessage` or touch Antigravity's left panel.

### 4.2 Silent Background Generation (Default)
Triggered when the user:
- Creates a new root subject question
- Double-clicks or clicks a **purple** (unexplored) `[[Concept]]` pill
- Highlights any phrase in the article and clicks **"Branch on selection"**
- Submits a follow-up question in the bottom input bar
- Clicks **`Re-verify`** on an existing node

**Sequence:**
1. UI calls `create_pending_node` (or `mark_node_verifying` for `Re-verify`).
2. Concept Map immediately shows the node with a subtle spinner while the user stays free to read or browse other nodes.
3. UI checks `app.getHostCapabilities().message` and triggers a background Antigravity worker:
   ```ts
   await app.sendMessage({
     content: [{
       type: 'text',
       text: `Use the code-explorer skill to research and complete node "${nodeId}" in subject "${subjectId}". Call get_branch_context first, verify all claims against the codebase, and call save_node_answer.`,
     }],
     _meta: {
       'com.google.antigravity/message': { target: 'new' },
     },
   });
   ```
   *(For `Re-verify`, the prompt instructs the worker to call `save_verification_result` instead.)*
4. Antigravity spawns an isolated background conversation in the same project. The worker calls `get_branch_context`, reads workspace files, and persists the verified answer.
5. While any node in the active subject has `status === 'researching' || status === 'verifying'`, the UI polls `get_subject` / `get_node` every `1500ms`. When the node becomes `ready`, polling stops and the UI renders the article (or highlights the badge if the user is viewing another node).
6. If a worker has not completed after `120s`, the UI keeps the node non-blocking and exposes **Retry** (re-sends background worker) and **Cancel** (`cancel_node_work`) buttons on that node.

### 4.3 Antigravity Built-In Microphone Bridge (`Link Chat Mic`)
Because sandboxed plugin iframes cannot directly invoke Antigravity's native microphone button, the plugin bridges it cleanly with `updateModelContext`:
1. The top toolbar displays a **`Link Chat Mic`** toggle whenever `app.getHostCapabilities().updateModelContext` is available.
2. When the user turns **`Link Chat Mic`** ON (or clicks a node while it is ON), the UI calls `app.updateModelContext` with a structured text block containing:
   - `subjectId`, `parentNodeId`, active node `title`, and the ancestor breadcrumb path
   - Instruction telling the agent to follow the `code-explorer` skill, verify against the codebase, save the answer via `create_and_save_child_node(subjectId, parentNodeId, ...)`, and reply in chat with only a 1-line confirmation.
3. Antigravity renders this attached context as a pill above the left chat composer. The user taps Antigravity's built-in microphone, speaks their question, and sends.
4. While **`Link Chat Mic`** is ON, the UI polls `get_subject` every `2000ms` (and also refreshes on window focus / manual refresh button) so the newly created child node appears automatically in the Concept Map and can be jumped to immediately.
5. Turning **`Link Chat Mic`** OFF calls `app.updateModelContext({ content: [] })` to clear the pending pill.

---

## 5. Verification & Grounding Protocol

### 5.1 Two-Stage Grounding Guarantee
1. **Prompt-level discipline (`SKILL.md`):** Requires inspecting real files before answering and citing exact symbol names and line ranges.
2. **Server-level enforcement (`staleness.ts` + `tools.ts`):** `save_node_answer`, `create_and_save_child_node`, and `save_verification_result` refuse to save any node with `grounding: "codebase"` unless:
   - At least one citation is provided, **and**
   - Every cited `filePath` exists inside the workspace and `1 <= startLine <= endLine <= fileLineCount`.
   If validation fails, the tool returns `isError: true` with the specific invalid path or line range so the agent re-reads the file and corrects it before the node is marked `ready`.

### 5.2 Verification States & Visual Badges
| Badge | Color | Meaning |
| --- | --- | --- |
| **Verified** | Green | Codebase citations exist, all cited files exist, and current SHA-256 hashes match `citations[].sha256`. |
| **Stale** | Amber | One or more cited files were modified or deleted since verification. Hover/details list `changedFiles`. |
| **Conceptual** | Blue | Explicit non-codebase explanation (no workspace file claims). |
| **Discrepancy Found** | Red | A `Re-verify` pass detected inaccuracies; collapsible banner details what changed. |

### 5.3 Clickable Source Citations
Every citation chip (`src/auth/session.ts:42-68`) under the **Verified Citations** strip invokes:
```ts
await app.request(
  {
    method: 'com.google.antigravity/toggle-aux-pane',
    params: { tabType: 'fileView', uri: `file://${absPath}` },
  },
  z.object({ isError: z.boolean().optional() }).passthrough(),
);
```
If the host returns `-32601` or `isError: true` (for example in the `global` full-page view), the UI displays a subtle inline toast showing the file path and line range so nothing breaks.

---

## 6. UI / UX Specification

Built with React, TypeScript, and Vite (`vite-plugin-singlefile`) using `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`).

### 6.1 Host Theming & Layout
- Applies `useHostStyles(app)` so `--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`, and `--font-sans` adapt live to Antigravity's light/dark theme, with clean fallbacks matching Concept Tree's crisp palette.
- **Collapsible Left Sidebar** (`width: 260px`, toggleable from the top bar):
  - `+ New Subject` primary button (opens inline prompt modal/card for root question + optional workspace label)
  - **Saved Subjects** list (title, node count badge, active highlight, delete subject icon with confirmation)
  - **Concept Map (`N nodes`)** collapsible tree:
    - Indented vertical guide lines + expand/collapse carets (`v` / `>`)
    - Active node highlight pill
    - Status indicators: subtle spinner (`researching`/`verifying`), amber dot (`stale`), red dot (`discrepancy_found`)
    - Hover **Prune** button on non-root nodes (with 10s Undo toast)
  - Footer toolbar: **Export JSON**, **Import JSON** (file picker or paste modal), **Export .MD**
- **Top Navigation Bar:**
  - Sidebar toggle icon
  - `<` Back and `>` Forward navigation history buttons (in-session navigation stack)
  - `^ Parent` and `Root` jump buttons
  - Interactive breadcrumb trail (`Root > Child > Current`)
  - **`Link Chat Mic`** toggle pill (shown when `updateModelContext` capability is present)
- **Main Reading Canvas:**
  - Header: Eyebrow (`ROOT CONCEPT` or `SUB-CONCEPT`), word count (`~N words`), verification status badge, and **`Re-verify`** button
  - Hint bar: *"Double-click any highlighted concept — or highlight any phrase — to drill down into a sub-concept."*
  - Rendered Markdown body:
    - Inline `[[Concept]]` markers render as interactive pills:
      - **Purple pill** = unexplored concept (double-click — or single-click info badge — spawns a new child node)
      - **Green pill** = already explored child concept (click jumps straight to that child node)
    - Highlighting any plain text phrase displays a floating **"Branch on selection"** popover button near the selection.
  - **Verified Citations** strip: clickable `file:line` chips + collapsible **Verification Notes** drawer (showing what files/symbols were checked, timestamp, and any `Re-verify` discrepancy summary).
  - **Pinned Bottom Question Bar:** Text input + **"Ask Branch"** submit button (`Enter` to submit) to ask any custom question branching from the current node (supports typing or macOS/system dictation).

### 6.2 Capability Gating (`aux_pane` vs `global`)
- **`aux_pane` (Side Pane):** Full interactive experience (`message`, `updateModelContext`, `toggle-aux-pane` all active).
- **`global` (Full-Page Sidebar View):** Host omits `message` and `updateModelContext` capabilities. The UI keeps reading, tree navigation, history, pruning/undo, and JSON/Markdown import/export 100% functional at full width, while disabling generation controls (`+ New Subject` ask submission, concept drill-down, `Re-verify`, bottom Ask input) with a clear banner/tooltip: *"Open Code Explorer in the side pane to ask new questions or re-verify."* (`Link Chat Mic` is hidden when `updateModelContext` is absent.)

---

## 7. Data Model Schema

```ts
export type NodeStatus = 'researching' | 'verifying' | 'ready' | 'error';
export type GroundingKind = 'codebase' | 'conceptual';
export type VerificationStatus = 'verified' | 'stale' | 'conceptual' | 'discrepancy_found';

export interface Citation {
  filePath: string;      // Workspace-relative path (canonical)
  absolutePath: string;  // Resolved absolute path for fileView URI
  startLine: number;     // 1-based inclusive
  endLine: number;       // 1-based inclusive
  symbol?: string;
  sha256: string;        // Hex SHA-256 of cited file at verification time
}

export interface ChangedFileInfo {
  filePath: string;
  reason: 'modified' | 'deleted';
}

export interface VerificationInfo {
  status: VerificationStatus;
  verifiedAt: string;       // ISO 8601 timestamp
  notes: string;
  changedFiles: ChangedFileInfo[];
  discrepancySummary?: string;
}

export interface TreeNode {
  id: string;
  subjectId: string;
  parentId: string | null;
  childIds: string[];
  question: string;         // Original prompt or drilled-down concept/phrase
  title: string;            // Concise display title for Concept Map & header
  summary: string;          // 1-2 sentences passed to child branch context
  bodyMarkdown: string;     // Contains [[Concept]] markers
  concepts: string[];       // Extracted unique concept labels
  grounding: GroundingKind;
  status: NodeStatus;
  errorMessage?: string;
  citations: Citation[];
  verification: VerificationInfo;
  createdAt: string;
  updatedAt: string;
}

export interface Subject {
  id: string;
  title: string;
  workspaceRoot: string;
  rootNodeId: string;
  nodes: Record<string, TreeNode>;
  createdAt: string;
  updatedAt: string;
}

export interface SubjectSummary {
  id: string;
  title: string;
  workspaceRoot: string;
  nodeCount: number;
  updatedAt: string;
}

export interface WorkspaceIndex {
  version: 1;
  activeSubjectId: string | null;
  activeNodeId: string | null;
  subjects: SubjectSummary[];
}

export interface PrunedSubtreeSnapshot {
  undoToken: string;
  subjectId: string;
  rootPrunedNodeId: string;
  parentId: string;
  insertIndex: number;
  removedNodes: Record<string, TreeNode>;
}

export interface BranchContext {
  subjectId: string;
  workspaceRoot: string;
  targetNodeId: string;
  targetQuestion: string;
  targetStatus: NodeStatus;
  targetTitle?: string;
  targetBodyMarkdown?: string;
  targetCitations?: Citation[];
  existingChildTitles: string[];
  ancestors: Array<{
    id: string;
    title: string;
    question: string;
    summary: string;
    citedFiles: string[];
  }>;
}
```

---

## 8. Error Handling & Edge Cases

- **Iframe Reload / Removal:** Because Antigravity does not send `ui/resource-teardown` and discards iframe storage on close/reload, the UI stores no durable state in `localStorage`/`IndexedDB`. Every mutation and selection change persists immediately on the MCP server, and on mount `open_code_explorer` / `list_subjects` restores the last active subject and node.
- **Background Worker Failure or Timeout:** A failed or stalled worker affects only its target node (`status: 'error'` or soft timeout after 120s), exposing **Retry** and **Cancel** without blocking browsing of other nodes.
- **Invalid Citations:** `staleness.ts` rejects nonexistent files, workspace escapes, or out-of-range line numbers, returning a descriptive error to the agent so it corrects citations before saving.
- **Duplicate Concept Protection:** `create_pending_node` normalizes concept labels (case-insensitive, trimmed) across existing children of `parentId`; if a match already exists, it returns the existing child node ID so double-clicking an already-explored concept jumps instead of duplicating.
- **Malformed JSON Import:** `import_subject_json` validates required fields, acyclic `parentId`/`childIds` structure, and valid `rootNodeId` before writing; invalid imports return a clear validation error without mutating existing data.
- **Auxiliary Pane Unavailable:** `toggle-aux-pane` failures (`-32601` or `isError`) fall back gracefully to displaying the copyable `filePath:startLine-endLine` path.

---

## 9. Testing Strategy (Strict TDD)

All server and UI modules will be developed test-first using **Vitest**:

1. **Server Unit & Integration Tests (`server/src/__tests__/`):**
   - `store.test.ts`: Atomic writes, subject CRUD, node insertion, `getBranchContext` linear ancestor isolation (confirming zero sibling leakage), `pruneSubtree` + `restoreSubtree` exact order preservation, duplicate concept resolution, JSON export/import validation, and indented `.md` export formatting.
   - `staleness.test.ts`: Path containment checks (rejecting outside-workspace paths), missing file rejection, line-range boundary checks (`startLine < 1`, `startLine > endLine`, `endLine > totalLines`), SHA-256 hashing, and live `verified` vs `stale` (`modified` / `deleted`) detection.
   - `tools.test.ts`: MCP tool registration, strict `_meta.ui.visibility` assertions (`["app"]` vs `["model"]`), `open_code_explorer` `{}` default behavior, `ui://code-explorer/app.html` resource serving with MIME `text/html;profile=mcp-app`, and end-to-end citation enforcement on `save_node_answer` / `create_and_save_child_node` / `save_verification_result`.
2. **UI Component Tests (`ui/src/__tests__/` with React Testing Library):**
   - Tree expand/collapse, active highlight, and node count display.
   - Concept pill rendering (`[[Concept]]` purple unexplored vs green explored jump behavior) and text-selection `"Branch on selection"` trigger.
   - Navigation controls (`<` Back, `>` Forward, `^ Parent`, `Root`, breadcrumbs).
   - Prune + 10-second Undo toast restoration.
   - `Link Chat Mic` toggle calling `updateModelContext` on node selection and clearing on toggle-off.
   - Capability gating in `global` mode (`!capabilities.message`) vs `aux_pane` mode.
3. **Packaging & Build Verification:**
   - Verify `vite-plugin-singlefile` produces `ui/dist/index.html` under 10 MiB.
   - Run a stdio MCP server smoke test verifying `initialize`, `resources/read` (`ui://code-explorer/app.html` -> `text/html;profile=mcp-app`), and `tools/list`.
   - Symlink into `~/.gemini/config/plugins/code-explorer` and verify Antigravity plugin discovery.

---

## 10. QA Plan

### Fresh-Checkout Setup Commands
```bash
npm --prefix server ci
npm --prefix ui ci
npm --prefix ui run build
npm --prefix server run build
```

### Numbered Verification Checks

| Check ID | Command / Action | Pass Criteria | Covered Requirements |
| --- | --- | --- | --- |
| **QA-1** | `npm --prefix server test` | All server unit and integration tests pass with 0 failures or skipped assertions. | Atomic persistence under `--data-dir`, subject/node CRUD, linear ancestor-only `getBranchContext`, subtree prune + undo restore, duplicate concept deduplication, JSON/Markdown import/export, strict `["app"]` vs `["model"]` tool visibility, and `open_code_explorer` `{}` default launch. |
| **QA-2** | `npm --prefix server test -- staleness` | All `staleness.test.ts` assertions pass, including negative path/range tests. | Path containment (rejecting traversal outside `workspaceRoot`), nonexistent file rejection, invalid line range rejection (`startLine < 1`, `startLine > endLine`, `endLine > totalLines`), SHA-256 hashing, and live `verified` vs `stale` (`modified`/`deleted`) detection. |
| **QA-3** | `npm --prefix ui test` | All UI component tests pass with 0 failures or skipped assertions. | Collapsible Concept Map tree, Back/Forward/`^ Parent`/`Root`/breadcrumbs, purple unexplored vs green explored `[[Concept]]` pills, text-selection `"Branch on selection"`, prune + 10s Undo toast, `Link Chat Mic` (`updateModelContext` attach & clear), and `global` vs `aux_pane` capability gating. |
| **QA-4** | `npm --prefix server run build && npm --prefix ui run build` | TypeScript compiles cleanly with 0 errors and `ui/dist/index.html` is a single self-contained HTML bundle under 10 MiB with no external `<script src>` or `<link href>` violating Antigravity's default CSP (`default-src 'none'`). | Single-file MCP App bundle compliance, TypeScript build integrity. |
| **QA-5** | Stdio MCP server smoke test (`node server/dist/index.js --data-dir=<tmp>`) | Server responds cleanly to `initialize`, `tools/list` (verifying `["app"]`/`["model"]` visibility and `aux_pane`/`global` entrypoint metadata on `open_code_explorer`), and `resources/read` for `ui://code-explorer/app.html` returning MIME `text/html;profile=mcp-app`. | MCP server protocol compliance, UI resource delivery, entrypoint registration. |
| **QA-6** | Inspect `server/package.json` and `ui/package.json` | Zero external LLM SDKs, paid STT APIs, or cloud backend dependencies; all runtime state persists under `--data-dir`. | Zero extra cost beyond Antigravity subscription; 100% local persistence. |
| **QA-7** | Validate `plugin.json`, `mcp_config.json`, and `skills/code-explorer/SKILL.md` | Valid JSON parsing; `plugin.json` contains only documented top-level fields; `mcp_config.json` uses `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`; `SKILL.md` contains valid YAML frontmatter and research/verification instructions. | Local Antigravity plugin packaging & automatic discovery. |
