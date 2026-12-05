# Code Explorer — Branching Discussion Plugin Design Specification

**Date:** 2026-12-06  
**Plugin ID / Name:** `code-explorer`  
**Target Platform:** Google Antigravity (Plugin + MCP App)

---

## 1. Overview & Goals

**Code Explorer** is an Antigravity plugin that replaces linear, single-thread chat exploration with a persistent, tree-structured **Concept Tree** experience for understanding codebases.

### Core Guarantees
1. **Tree-Structured Exploration Without Left-Panel Overload:** Navigating between saved subjects, jumping across nodes (`<` / `>`, `^ Parent`, `Root`, breadcrumbs, green explored pills), collapsing branches, pruning subtrees, and importing/exporting happen 100% inside the plugin's UI and local MCP server. Zero messages are sent to Antigravity's left chat panel for navigation or pruning. New branch generation runs in isolated background Antigravity conversations (`target: "new"`) so the user's active left-panel conversation stays clean and sibling rabbit-holes never pollute other branches' context.
2. **Verified, Codebase-Grounded Answers:** Every codebase answer is backed by real file reads and server-validated `file:line` citations with both file-level and line-span SHA-256 content hashes. Nodes display live verification status (`Verified`, `Stale`, `Conceptual`, `Discrepancy Found`), support one-click source inspection in Antigravity, and include an independent adversarial **`Re-verify`** pass.
3. **Seamless Antigravity Built-In Microphone Support:** Users can dictate questions using Antigravity's built-in chat microphone via an explicit **`Link Chat Mic`** toggle that attaches the active node's branch context pill to the chat composer, routes the verified answer into the Concept Tree, and leaves only a single-line confirmation in chat. System-wide dictation also works directly inside the plugin's own follow-up input.
4. **No Additional Cost Beyond Subscription:** The entire system runs 100% locally using a stdio Node/TypeScript MCP server, local JSON files under `${PLUGIN_DATA}`, Antigravity's own agent runtime, and Antigravity's built-in microphone — requiring zero external LLM API keys, paid STT services, or cloud hosting. While there is no external billing, each generated branch or `Re-verify` pass runs an Antigravity agent turn that consumes normal Antigravity subscription usage/quota; therefore, the server and UI enforce a global cap of 2 active workers and deduplicate duplicate concept clicks.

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
Allowed top-level fields only (`name`, `displayName`, `description`, `version`, `logo`, `suggestedPrompts`, `author`, `homepage`, `repository`, `disabled` — unknown top-level fields are silently discarded by Antigravity):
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

### `mcp_config.json` & Process Model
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
- **Process Model:** Antigravity's Language Server launches and manages `code-explorer_explorer` as a single stdio server process per active host session, shared across the UI iframe and background conversations (`target: "new"`). Because multiple IDE windows or server restarts can still touch `${PLUGIN_DATA}` concurrently, `store.ts` pairs an in-process per-key async mutex with cross-process lockfiles and monotonic `revision` checks.
- **Workspace Root Discovery:** On startup and via `get_host_roots`, the server resolves authoritative workspace roots exclusively from: (1) MCP `roots/list` exposed by the host (`server.listRoots()`), falling back to (2) an optional `--workspace-root=<path>` CLI flag. It never falls back to `process.cwd()`, `/`, `$HOME`, or unanchored user-typed paths. If neither source provides a root, `get_host_roots` returns `[]` and new subjects run strictly in **Conceptual** mode until a workspace root is available.
- Local loading during development and personal use: symlink or copy the repository's plugin bundle to `~/.gemini/config/plugins/code-explorer` (or `.agents/plugins/code-explorer` for workspace-scoped use). Antigravity discovers it automatically without requiring a restart.

---

## 3. System Architecture & Module Boundaries

The backend MCP server is split into four focused modules under `server/src/` with single-responsibility boundaries:

### 3.1 `types.ts`
Defines all shared TypeScript interfaces (`WorkspaceIndex`, `Subject`, `TreeNode`, `Citation`, `VerificationInfo`, `PrunedSubtreeSnapshot`, `BranchContext`, `SubjectStatusSnapshot`, and structured tool input/output contracts).

### 3.2 `store.ts`
Owns all persistent state under `${PLUGIN_DATA}`:
- **Layout on disk:**
  - `${PLUGIN_DATA}/index.json` — lightweight index of subjects, monotonic `revision`, active selection (`activeSubjectId`, `activeNodeId`), and workspace metadata.
  - `${PLUGIN_DATA}/subjects/<subjectId>.json` — complete tree document per subject (`nodes` map, `rootNodeId`, monotonic `revision`, metadata).
- **Concurrency Control & Atomic Writes:**
  - Every mutation (`index.json` or `subjects/<subjectId>.json`) runs inside an **in-process async per-key mutex queue** that re-reads the latest JSON from disk, increments `revision` (`expectedRevision` check), and writes atomically via `<file>.tmp.<pid>.<rand>` followed by `fs.rename`.
  - To guard against rare cross-process writers (e.g., multiple IDE windows sharing `${PLUGIN_DATA}`), writes acquire a short-lived advisory lockfile `<file>.lock` (`O_CREAT | O_EXCL` with 5s stale-lock eviction and bounded backoff retry) before the read-modify-write cycle.
- **Core operations:**
  - Subject CRUD (`listSubjects`, `getSubject`, `createSubject`, `deleteSubject`, `setActiveSelection`).
  - Node lifecycle with **server-persisted queue state, `dispatchedAt` timestamps, and lease tokens (`attemptId`)**:
    - `createSubject`, `createPendingNode`, and `markNodeVerifying` persist the target node in `status: 'queued'` (`queuedKind: 'research' | 'verify'`) with a fresh UUID `activeAttemptId`. `markNodeVerifying` snapshots the prior verified state into `TreeNode.previousReadyState`.
    - `markNodeDispatched(subjectId, nodeId, attemptId)` enforces `node.status === 'queued'`, `attemptId === node.activeAttemptId`, and the **global cross-subject cap of at most 2 active workers** (nodes in `'researching' | 'verifying'` across all subjects). When permitted, it transitions the node to `'researching'` (if `queuedKind === 'research'`) or `'verifying'` (if `queuedKind === 'verify'`) and records `dispatchedAt` (ISO 8601).
    - `saveNodeAnswer` requires `node.status === 'researching'` and `attemptId === node.activeAttemptId`, rejecting stale, cancelled, or superseded worker writes. Because the 120s soft timeout does **not** move the node to `'error'` or rotate `attemptId`, healthy slow workers finishing after 120s (when the user has not clicked Retry or Cancel) still save cleanly and release their slot.
    - `saveVerificationResult` requires `node.status === 'verifying'` and `attemptId === node.activeAttemptId`, likewise accepting valid late completions until Retry or Cancel occurs.
    - `markNodeError` transitions a `'queued' | 'researching' | 'verifying'` node to `status: 'error'` (preserving `previousReadyState` if it was verifying) **only** when `app.sendMessage` itself rejects/fails at dispatch time, releasing the slot.
    - `retryNodeWork` rotates `activeAttemptId`, clears `dispatchedAt`, and returns `'error'` or slow `'researching'`/`'verifying'` nodes to `status: 'queued'` (preserving `queuedKind` and `previousReadyState`) so the dispatcher re-sends once a global slot is open.
    - `cancelNodeWork`: works for `'queued'`, `'researching'`, `'verifying'`, and `'error'`: removes a pending child from its parent, restores `previousReadyState` on `'verify'`, or deletes an uncompleted initial pending/errored `rootNodeId` subject and clears `activeSubjectId`/`activeNodeId`.
  - **Context isolation (`getBranchContext`):** Walks `parentId` from the target node up to `rootNodeId` and returns *only* that linear ancestor path (title, question, summary, key cited paths), `workspaceRoot`, `activeAttemptId`, and (for `Re-verify`) current `bodyMarkdown`/`citations` — never sibling or unrelated branch content.
  - **Subtree pruning & undo (`pruneSubtree`, `restoreSubtree`):** Removing a non-root node recursively removes the node and all descendants, updates the parent's `childIds`, and stores a `PrunedSubtreeSnapshot` in a bounded **in-memory** undo buffer (max 20 entries, cleared on server restart and paired with a 10s UI undo toast). `restoreSubtree` re-inserts the subtree at its original `parentId` and `insertIndex` (or returns a clean expired-undo error if unavailable). Deleting a root node is handled via `deleteSubject`.
  - **Import / Export:** Schema-validated `exportSubjectJson`, `importSubjectJson`, and `exportSubjectMarkdown`:
    - `importSubjectJson` validates acyclic graph structure and valid `rootNodeId`, assigns fresh IDs on collision, and handles `workspaceRoot` strictly:
      - Conceptual-only subjects (no codebase citations and `grounding === 'conceptual'` across all nodes) import cleanly in any workspace without requiring a host root.
      - Subjects with codebase citations check `rebaseWorkspaceRoot` (if supplied) or the imported `workspaceRoot` against current host roots (`realpath`). If neither equals nor resides inside an active host root, **`importSubjectJson` rejects the import** with a descriptive error listing available host roots so the user can choose a target root to rebase onto.
    - `exportSubjectMarkdown` renders an indented table of contents + hierarchical sections with citations and verification badges.

### 3.3 `staleness.ts`
Owns all disk verification, span-aware hash comparison, and stat caching:
- **Authoritative Root & Symlink-Safe Path Containment:**
  - `Subject.workspaceRoot` (when non-empty for codebase-grounded subjects) is canonicalized with `fs.realpathSync` at subject creation/import and validated to equal or reside strictly inside a host-advertised root (or `--workspace-root`).
  - For every citation, relative `filePath` (rejecting absolute escapes or `..` traversal) is joined with `Subject.workspaceRoot`, resolved via `fs.realpathSync`, and verified to sit strictly inside `Subject.workspaceRoot` (preventing symlink escapes).
  - Persisted `Citation` records store only workspace-relative `filePath` (not `absolutePath`); `absolutePath` is derived dynamically at read time from `Subject.workspaceRoot` + `filePath`.
- **Hard Citation Validation & Dual Hashing:** For each citation:
  1. Verifies the resolved target exists and is a regular file.
  2. Reads UTF-8 lines and verifies `1 <= startLine <= endLine <= totalLines`.
  3. Computes `fileSha256` (full file) **and** `spanSha256` (SHA-256 of lines `startLine..endLine` with `\r\n` normalized to `\n` and per-line leading/trailing horizontal whitespace trimmed).
  4. Returns actionable errors naming the offending `filePath` and actual line count if invalid.
- **Stat-Cached Live Staleness Evaluation & Precedence:**
  - Maintains an in-memory cache keyed by `(realPath, mtimeMs, size)` storing `{ fileSha256, normalizedLines }` so unchanged files are never re-read or re-hashed during polling.
  - **Evaluation precedence for a node:**
    1. If `node.grounding === 'conceptual'`, skip file checks and preserve `verification.status = 'conceptual'`.
    2. Otherwise inspect `node.citations[]` against disk:
       - File missing -> `changedFiles.push({ filePath, reason: 'deleted' })`.
       - `fileSha256` matches -> unchanged.
       - `fileSha256` changed, check `spanSha256` at `startLine..endLine`: if equal -> unchanged (unrelated edit elsewhere in file does **not** trigger false `Stale`).
       - If `spanSha256` differs at `startLine..endLine`, scan a ±100-line window around `startLine` for an exact `spanSha256` match of the same line count: if found at `newStartLine..newEndLine` -> `changedFiles.push({ filePath, reason: 'relocated', relocatedStartLine, relocatedEndLine })`; otherwise -> `changedFiles.push({ filePath, reason: 'span_modified' })`.
    3. **Status resolution:** If `node.verification.status === 'discrepancy_found'`, **preserve `'discrepancy_found'`** (while attaching `changedFiles[]` for visibility) so unresolved discrepancies are never masked as `verified` or `stale`. Otherwise, if any `changedFiles` entry has `reason === 'span_modified' || reason === 'deleted'`, computed status is `'stale'`; otherwise `'verified'` (with any `'relocated'` notices surfaced in the citation tooltip).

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
  - All arguments optional so entrypoint launch (`{}`) succeeds immediately and returns the current workspace index, discovered host roots, global dispatch status, and active subject/node.

#### App-Only Tools (`_meta: { "ui": { "visibility": ["app"] } }`)
Invisible to the LLM; called directly by the React UI via `app.callServerTool`:
1. `get_host_roots` — returns validated host workspace roots (from MCP `roots/list` or `--workspace-root`).
2. `list_subjects` — returns all saved subjects, active selection, global active worker count (`researching` | `verifying` across all subjects), and queued nodes for mount reconciliation.
3. `get_subject` — returns a subject's tree; evaluates fresh stat-cached staleness on `activeNodeId` (and persists any detected status update on that node) while returning stored `verification.status` on other nodes for tree badges without whole-tree I/O.
4. `get_subject_status` — lightweight polling endpoint returning `SubjectStatusSnapshot` (`{ subjectId, revision, nodeStatuses, nodeVerificationStatuses, activeNodeVerification, globalActiveSlotCount, queuedNodes }`) without serializing full `bodyMarkdown` for unchanged revisions.
5. `get_node` — returns a single node with fresh stat-cached `staleness.ts` `verification` and dynamically derived `absolutePath` on citations.
6. `create_subject` — accepts `{ initialQuestion, workspaceRoot?, title?, grounding? }`. When `grounding !== 'conceptual'`, validates `workspaceRoot` against `get_host_roots()` (rejecting if no host root contains it); when `grounding === 'conceptual'`, allows empty `workspaceRoot`. Initializes `rootNodeId` in `status: 'queued'` (`queuedKind: 'research'`) with a fresh `activeAttemptId`, returning `{ subject, rootNodeId, attemptId }`.
7. `create_pending_node` — creates a pending child node in `status: 'queued'` (`queuedKind: 'research'`) with a fresh `activeAttemptId` under `parentId`. Normalizes concept labels (case-insensitive, trimmed) across existing children of `parentId` and returns any matching existing child instead of creating a duplicate.
8. `mark_node_verifying` — snapshots `previousReadyState`, generates a new `activeAttemptId`, and transitions the node to `status: 'queued'` (`queuedKind: 'verify'`).
9. `mark_node_dispatched` — atomically checks `status === 'queued'`, `attemptId === node.activeAttemptId`, and `globalActiveSlotCount < 2`; transitions to `'researching'` or `'verifying'` with `dispatchedAt = now()`, or returns `{ dispatched: false, reason: 'capacity_full', globalActiveSlotCount }`.
10. `retry_node_work` — rotates `activeAttemptId`, clears `dispatchedAt`, and transitions an `'error'` or slow `'researching'`/`'verifying'` node back to `status: 'queued'` so any superseded worker is fenced out.
11. `mark_node_error` — records `{ errorMessage }` and transitions `'queued' | 'researching' | 'verifying'` to `status: 'error'` **only** when `app.sendMessage` rejects/fails at dispatch time.
12. `cancel_node_work` — cancels `'queued'`, `'researching'`, `'verifying'`, or `'error'` work: deletes an uncompleted pending child, restores `previousReadyState` on `Re-verify`, or deletes an uncompleted initial root subject.
13. `prune_subtree` — prunes a non-root node and its descendants; returns a `PrunedSubtreeSnapshot` for Undo.
14. `restore_subtree` — restores a previously pruned subtree snapshot from the in-memory undo buffer (returns a clean expired-undo error if unavailable).
15. `delete_subject` — deletes an entire saved subject.
16. `export_subject_json` / `import_subject_json` — exports or validates-and-imports a subject JSON payload (rejecting codebase-grounded imports whose `workspaceRoot` or `rebaseWorkspaceRoot` does not match an active host root).
17. `export_subject_markdown` — generates a clean Markdown export of the full tree.
18. `set_active_selection` — persists `{ activeSubjectId, activeNodeId }` in `index.json` so iframe reloads restore the exact view.

#### Model-Only Tools (`_meta: { "ui": { "visibility": ["model"] } }`)
Callable only by Antigravity's agent (blocked from direct UI invocation):
1. `get_branch_context` — accepts `{ subjectId, nodeId }` and returns the linear ancestor path (`Root -> ... -> Parent`), target question/concept, `activeAttemptId`, current node `bodyMarkdown` & `citations` (when `Re-verify`ing), `workspaceRoot`, and existing child concept labels.
2. `save_node_answer` — accepts `{ subjectId, nodeId, attemptId, title, summary, bodyMarkdown, grounding, citations, verificationNotes }`. Enforces `node.status === 'researching'` and `attemptId === node.activeAttemptId`; validates citations via `staleness.ts` (unless `grounding: "conceptual"`), records `fileSha256` & `spanSha256`, extracts `[[Concept]]` pills, clears `activeAttemptId` / `queuedKind` / `dispatchedAt`, and sets `status: "ready"`.
3. `create_and_save_child_node` — used in **Link Chat Mic** mode when the user speaks a follow-up in Antigravity's chat composer targeting an existing `parentNodeId`. Atomically creates the child node, validates citations, saves the answer, and returns the new `nodeId`.
4. `save_verification_result` — accepts `{ subjectId, nodeId, attemptId, verificationStatus, notes, discrepancySummary?, bodyMarkdown?, citations? }`. Enforces `node.status === 'verifying'` and `attemptId === node.activeAttemptId`. Validates any newly supplied `citations` against disk (when `verificationStatus === 'discrepancy_found'` and `citations` is omitted, keeps the prior citations so broken/deleted citations remain visibly flagged rather than blocking the discrepancy report), clears `previousReadyState` / `activeAttemptId` / `queuedKind` / `dispatchedAt`, and sets `status: "ready"`.

### 3.5 Skill (`skills/code-explorer/SKILL.md`)
Instructs Antigravity agents on the exact protocol whenever triggered by a Code Explorer prompt or branch context pill:
1. Call `get_branch_context` first to obtain the ancestor path, `workspaceRoot`, and `activeAttemptId`.
2. Read the real files in the workspace using Antigravity's file/search tools before making any claims.
3. Wrap key domain/code concepts in `[[Concept Name]]` markers inside `bodyMarkdown` so the UI renders interactive drill-down pills.
4. Provide accurate `citations` (`filePath`, `startLine`, `endLine`, `symbol`) for every codebase claim and always pass `attemptId` when calling `save_node_answer` or `save_verification_result`. If citation validation fails, re-read the file and fix the range before retrying.
5. Only set `grounding: "conceptual"` when the question is genuinely language/architecture theory unrelated to files in the workspace.
6. In `Re-verify` mode, independently verify every factual claim in the existing node against current source files — never rubber-stamp.
7. Output only a concise 1-line confirmation in chat (e.g., `✓ Saved "WebSockets" to Code Explorer (verified against 3 files).`) so the left panel stays uncluttered.

---

## 4. Data Flow & Generation Workflows

### 4.1 Zero-Chat Navigation & Pruning
- Clicking a subject in **Saved Subjects**, clicking any node in **Concept Map**, clicking `<` / `>`, `^ Parent`, `Root`, breadcrumbs, or clicking a **green** (already-explored) `[[Concept]]` pill updates local UI state and calls `get_node` / `set_active_selection`.
- Hovering a non-root node and clicking **Prune** calls `prune_subtree`, immediately removes the branch from the tree, switches selection to the parent node if the active node was inside the pruned subtree, and shows a 10-second **Undo** toast backed by `restore_subtree`.
- None of these actions invoke `sendMessage` or touch Antigravity's left panel.

### 4.2 Silent Background Generation & Server-Backed Queue (Default)
Triggered when the user:
- Creates a new root subject question
- Double-clicks a **purple** (unexplored) `[[Concept]]` pill
- Highlights any phrase in the article and clicks **"Branch on selection"**
- Submits a follow-up question in the bottom input bar
- Clicks **`Re-verify`** on an existing node

**Concurrency Cap, Mount Reconciliation & Sequence:**
1. UI calls `create_pending_node` (or `mark_node_verifying` for `Re-verify`), persisting the node on the server in `status: 'queued'` with a fresh `attemptId`. Pill clicks are debounced (500ms) and duplicate concepts jump straight to the existing child node.
2. Concept Map immediately shows the node with a `clock (queued)` indicator while the user stays free to read or browse other nodes.
3. **Global Max-2 Worker Dispatch (Server-Backed):** The max-2 concurrency cap spans globally across **all saved subjects**. When `app.getHostCapabilities().message` is present, the UI attempts `mark_node_dispatched(subjectId, nodeId, attemptId)` for queued nodes; if `globalActiveSlotCount < 2`, the server atomically transitions the node to `'researching'`/`'verifying'` with `dispatchedAt = now()`, and the UI immediately calls:
   ```ts
   await app.sendMessage({
     content: [{
       type: 'text',
       text: `Use the code-explorer skill to research and complete node "${nodeId}" in subject "${subjectId}" with attemptId "${attemptId}". Call get_branch_context first, verify all claims against the codebase, and call save_node_answer.`,
     }],
     _meta: {
       'com.google.antigravity/message': { target: 'new' },
     },
   });
   ```
   *(If `app.sendMessage` throws/rejects, the UI calls `mark_node_error` so the slot is freed and the user can Retry or Cancel.)*
4. Antigravity spawns an isolated background conversation in the same project. The worker calls `get_branch_context`, reads workspace files, and persists the verified answer with `attemptId`.
5. **Mount Reconciliation:** Whenever the `aux_pane` UI mounts or reloads, `list_subjects` / `get_subject_status` reports all `queued` nodes and active `dispatchedAt` timestamps across subjects. The UI resumes dispatching queued nodes up to `globalActiveSlotCount < 2` and resumes slow-elapsed tracking from server-persisted `dispatchedAt`.
6. **Polling & Completion:** While any node across the active subject (or global queue) is `'queued' | 'researching' | 'verifying'`, the UI polls `get_subject_status` every `1500ms` and stops automatically once none remain. Whenever `revision` increments, it fetches the updated node (`get_node`) or tree (`get_subject`), and dispatches the next `'queued'` node if a slot opened.
7. **Non-Terminal 120s Soft Timeout:** After 120s from `dispatchedAt`, the node remains in `'researching'` or `'verifying'` (still occupying its server slot and still able to accept a healthy late completion with the current `attemptId` so finished work is never thrown away). The UI shows a non-blocking **"Taking longer than expected"** indicator with **Retry** (`retry_node_work` rotating `attemptId` and returning to `'queued'`) and **Cancel** (`cancel_node_work`). Any late write from a superseded worker is rejected by the server's `attemptId` check.

### 4.3 Antigravity Built-In Microphone Bridge (`Link Chat Mic`)
Because sandboxed plugin iframes cannot directly invoke Antigravity's native microphone button, the plugin bridges it cleanly with `updateModelContext`:
1. The top toolbar displays a **`Link Chat Mic`** toggle whenever `app.getHostCapabilities().updateModelContext` is available.
2. When the user turns **`Link Chat Mic`** ON (or clicks a node while it is ON), the UI calls `app.updateModelContext` with a structured text block containing:
   - `subjectId`, `parentNodeId`, active node `title`, and the ancestor breadcrumb path
   - Instruction telling the agent to follow the `code-explorer` skill, verify against the codebase, save the answer via `create_and_save_child_node(subjectId, parentNodeId, ...)`, and reply in chat with only a 1-line confirmation.
3. Antigravity renders this attached context as a pill above the left chat composer. The user taps Antigravity's built-in microphone, speaks their question, and sends.
4. While **`Link Chat Mic`** is ON, the UI polls `get_subject_status` every `2000ms` for up to 5 minutes of inactivity (auto-pausing after 5m idle, with immediate refresh on `window` focus or manual refresh click) so newly created child nodes appear automatically in the Concept Map without runaway idle polling.
5. Turning **`Link Chat Mic`** OFF calls `app.updateModelContext({ content: [] })` to clear the pending pill.

---

## 5. Verification & Grounding Protocol

### 5.1 Two-Stage Grounding Guarantee
1. **Prompt-level discipline (`SKILL.md`):** Requires inspecting real files before answering and citing exact symbol names and line ranges.
2. **Server-level enforcement (`staleness.ts` + `tools.ts`):** `save_node_answer`, `create_and_save_child_node`, and `save_verification_result` (when citations are provided) refuse to save any node with `grounding: "codebase"` unless:
   - At least one citation is provided, **and**
   - Every cited `filePath` resolves via `realpath` inside `Subject.workspaceRoot` and `1 <= startLine <= endLine <= fileLineCount`.
   If validation fails, the tool returns `isError: true` with the specific invalid path or line range so the agent re-reads the file and corrects it before the node is marked `ready`.

### 5.2 Verification States & Visual Badges
| Badge | Color | Meaning |
| --- | --- | --- |
| **Verified** | Green | Codebase citations exist, all cited files exist, and each cited `spanSha256` matches (including exact match or benign ±100-line relocation; relocated ranges show a subtle info note). |
| **Stale** | Amber | One or more cited spans were modified (`span_modified`) or files deleted (`deleted`) since verification. Hover/details list `changedFiles`. |
| **Conceptual** | Blue | Explicit non-codebase explanation (no workspace file claims; skips citation hashing). |
| **Discrepancy Found** | Red | A `Re-verify` pass detected inaccuracies; takes precedence over `Verified`/`Stale`, with a collapsible banner detailing what changed. |

### 5.3 Clickable Source Citations
Every citation chip (`src/auth/session.ts:42-68`) under the **Verified Citations** strip constructs a properly percent-encoded `file://` URI from the dynamically derived `absolutePath` (`pathToFileURL(absPath).href`) and invokes:
```ts
await app.request(
  {
    method: 'com.google.antigravity/toggle-aux-pane',
    params: { tabType: 'fileView', uri: fileUri },
  },
  z.object({ isError: z.boolean().optional() }).passthrough(),
);
```
If the host returns `-32601` or `isError: true` (for example in the `global` full-page view), the UI displays a subtle inline toast showing the copyable `filePath:startLine-endLine` path so nothing breaks.

---

## 6. UI / UX Specification

Built with React, TypeScript, and Vite (`vite-plugin-singlefile`) using `@modelcontextprotocol/ext-apps/react` (`useApp`, `useHostStyles`).

### 6.1 Host Theming & Layout
- Applies `useHostStyles(app)` so `--color-background-*`, `--color-text-*`, `--color-border-*`, `--color-ring-*`, and `--font-sans` adapt live to Antigravity's light/dark theme, with clean fallbacks matching Concept Tree's crisp palette.
- **Collapsible Left Sidebar** (`width: 260px`, toggleable from the top bar):
  - `+ New Subject` primary button (opens inline prompt card for root question: when `get_host_roots()` returns 1 root it pre-selects it; when multiple roots exist it shows a selector dropdown plus a `Conceptual` option; when `get_host_roots()` returns `[]` it defaults to **Conceptual mode** with a clear notice that codebase-grounded subjects require an open workspace exposing MCP roots or `--workspace-root` in `mcp_config.json`, never prompting for an unverified arbitrary directory)
  - **Saved Subjects** list (title, node count badge, active highlight, delete subject icon with confirmation)
  - **Concept Map (`N nodes`)** collapsible tree:
    - Indented vertical guide lines + expand/collapse carets (`v` / `>`)
    - Active node highlight pill
    - Status indicators: clock (`queued`), subtle spinner (`researching`/`verifying`), slow warning badge (`> 120s` soft timeout), error icon (`error`), amber dot (`stale` from `nodeVerificationStatuses`), red dot (`discrepancy_found` from `nodeVerificationStatuses`)
    - Hover **Prune** button on non-root nodes (with 10s Undo toast)
  - Footer toolbar: **Export JSON**, **Import JSON** (file picker or paste modal, with host-root selector when rebasing codebase-grounded imports), **Export .MD**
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
      - **Purple pill** = unexplored concept (double-click spawns a new child node)
      - **Green pill** = already explored child concept (click jumps straight to that child node)
    - Highlighting any plain text phrase displays a floating **"Branch on selection"** popover button near the selection.
  - **Verified Citations** strip: clickable `file:line` chips + collapsible **Verification Notes** drawer (showing what files/symbols were checked, timestamp, relocation notices, and any `Re-verify` discrepancy summary).
  - **Pinned Bottom Question Bar:** Text input + **"Ask Branch"** submit button (`Enter` to submit) to ask any custom question branching from the current node (supports typing or macOS/system dictation).

### 6.2 Capability Gating (`aux_pane` vs `global`)
- **`aux_pane` (Side Pane):** Full interactive experience (`message`, `updateModelContext`, `toggle-aux-pane` all active).
- **`global` (Full-Page Sidebar View):** Host omits `message` and `updateModelContext` capabilities. The UI keeps reading, tree navigation, history, pruning/undo, and JSON/Markdown import/export 100% functional at full width, while disabling generation controls (`+ New Subject` ask submission, concept drill-down, `Re-verify`, bottom Ask input) with a clear banner/tooltip: *"Open Code Explorer in the side pane to ask new questions or re-verify."* (`Link Chat Mic` is hidden when `updateModelContext` is absent.)

---

## 7. Data Model Schema

```ts
export type NodeStatus = 'queued' | 'researching' | 'verifying' | 'ready' | 'error';
export type QueuedKind = 'research' | 'verify';
export type GroundingKind = 'codebase' | 'conceptual';
export type VerificationStatus = 'verified' | 'stale' | 'conceptual' | 'discrepancy_found';

export interface Citation {
  filePath: string;       // Workspace-relative path (canonical)
  absolutePath?: string;  // Derived dynamically on read; never persisted to JSON
  startLine: number;      // 1-based inclusive
  endLine: number;        // 1-based inclusive
  symbol?: string;
  fileSha256: string;     // Hex SHA-256 of full cited file at verification time
  spanSha256: string;     // Hex SHA-256 of whitespace-normalized startLine..endLine
}

export interface ChangedFileInfo {
  filePath: string;
  reason: 'span_modified' | 'deleted' | 'relocated';
  relocatedStartLine?: number;
  relocatedEndLine?: number;
}

export interface VerificationInfo {
  status: VerificationStatus;
  verifiedAt: string;       // ISO 8601 timestamp
  notes: string;
  changedFiles: ChangedFileInfo[];
  discrepancySummary?: string;
}

export interface ReadyNodeSnapshot {
  title: string;
  summary: string;
  bodyMarkdown: string;
  concepts: string[];
  grounding: GroundingKind;
  citations: Citation[];
  verification: VerificationInfo;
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
  queuedKind?: QueuedKind;
  dispatchedAt?: string;    // ISO 8601 timestamp when moved from queued to active
  activeAttemptId?: string;
  previousReadyState?: ReadyNodeSnapshot;
  errorMessage?: string;
  citations: Citation[];
  verification: VerificationInfo;
  createdAt: string;
  updatedAt: string;
}

export interface Subject {
  id: string;
  revision: number;         // Monotonically incremented on every atomic write
  title: string;
  workspaceRoot: string;    // Canonicalized realpath validated against host roots ("" if conceptual-only)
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
  revision: number;
  activeSubjectId: string | null;
  activeNodeId: string | null;
  subjects: SubjectSummary[];
}

export interface QueuedNodeRef {
  subjectId: string;
  nodeId: string;
  queuedKind: QueuedKind;
  attemptId: string;
}

export interface SubjectStatusSnapshot {
  subjectId: string;
  revision: number;
  nodeStatuses: Record<string, NodeStatus>;
  nodeVerificationStatuses: Record<string, VerificationStatus>;
  activeNodeVerification?: VerificationInfo;
  globalActiveSlotCount: number;
  queuedNodes: QueuedNodeRef[];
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
  activeAttemptId?: string;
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

- **Iframe Reload / Removal:** Because Antigravity does not send `ui/resource-teardown` and discards iframe storage on close/reload, the UI stores no durable state in `localStorage`/`IndexedDB`. Every mutation, queue transition, `dispatchedAt` timestamp, and active selection persists immediately on the MCP server, so remounting restores exact selection, resumes dispatching any `'queued'` nodes within the global max-2 cap, and resumes `isSlow` tracking from `dispatchedAt`.
- **Dispatch Failures, 120s Soft Timeout & Late Workers:** Only `sendMessage` rejection moves a node via `mark_node_error` to `status: 'error'`. Passing 120s from `dispatchedAt` displays a non-terminal slow indicator with **Retry** (`retry_node_work`) and **Cancel** (`cancel_node_work`), allowing healthy late workers with the active `attemptId` to complete without losing work. Once the user clicks **Retry** or **Cancel**, `activeAttemptId` rotates or the node is removed/restored, so superseded workers are deterministically rejected.
- **Invalid Citations & Symlink Escapes:** `staleness.ts` resolves paths via `fs.realpathSync`, rejects nonexistent files, outside-workspace symlinks, or out-of-range line numbers, and returns a descriptive error to the agent so it corrects citations before saving.
- **Duplicate Concept Protection:** `create_pending_node` normalizes concept labels (case-insensitive, trimmed) across existing children of `parentId`; if a match already exists, it returns the existing child node ID so double-clicking an already-explored concept jumps instead of duplicating.
- **Malformed JSON Import & Non-Contained Roots:** `import_subject_json` validates required fields, acyclic `parentId`/`childIds` structure, and valid `rootNodeId`. Conceptual-only imports succeed anywhere; codebase-grounded imports whose `workspaceRoot` (or `rebaseWorkspaceRoot`) does not reside inside an active host root are rejected with a clear error listing available host roots.
- **Auxiliary Pane Unavailable:** `toggle-aux-pane` failures (`-32601` or `isError`) fall back gracefully to displaying a toast with the copyable `filePath:startLine-endLine` path.

---

## 9. Testing Strategy (Strict TDD)

All server and UI modules will be developed test-first using **Vitest**:

1. **Server Unit & Integration Tests (`server/src/__tests__/`):**
   - `store.test.ts`: Atomic writes, per-subject/index mutex & lockfile concurrency (N interleaved `saveNodeAnswer` / `pruneSubtree` / `setActiveSelection` operations with zero lost updates), `queued` -> `markNodeDispatched` -> `researching`/`verifying` lifecycle, global cross-subject max-2 slot cap, `attemptId` lease validation & stale/cancelled rejection, late save acceptance after 120s soft timeout (no Retry), `markNodeVerifying` + `saveVerificationResult` + `cancelNodeWork` (child, verifying rollback, and pending root deletion), `getBranchContext` linear ancestor isolation, `pruneSubtree` + `restoreSubtree` (including expired/restarted undo handling), duplicate concept resolution, JSON export/import validation (cycles, invalid root, rejection of un-rebased non-contained codebase imports vs conceptual imports), and indented `.md` export.
   - `staleness.test.ts`: Authoritative host-root containment, `realpath` symlink escape rejection, missing file rejection, line-range boundary checks (`startLine < 1`, `startLine > endLine`, `endLine > totalLines`), `fileSha256` & `spanSha256` hashing, unrelated-edit non-staleness, ±100-line relocation detection, `span_modified` / `deleted` staleness, `discrepancy_found` & `conceptual` precedence, and stat-cache hit avoidance.
   - `tools.test.ts`: MCP tool registration, strict `_meta.ui.visibility` assertions (`["app"]` vs `["model"]`), `open_code_explorer` `{}` default behavior, `ui://code-explorer/app.html` resource serving with MIME `text/html;profile=mcp-app`, `get_subject_status` (`nodeVerificationStatuses` + `activeNodeVerification` + `globalActiveSlotCount`), and end-to-end flows (`get_branch_context` -> `save_node_answer`, `create_and_save_child_node`, `mark_node_verifying` -> `save_verification_result`).
2. **UI Component Tests (`ui/src/__tests__/` with React Testing Library):**
   - Tree expand/collapse, active highlight, amber/red tree badge updates from `nodeVerificationStatuses`, and node count display.
   - Concept pill rendering (`[[Concept]]` purple unexplored vs green explored jump) and `"Branch on selection"`.
   - Navigation controls (`<` Back, `>` Forward, `^ Parent`, `Root`, breadcrumbs) with zero `sendMessage` calls.
   - Background dispatch (`sendMessage` called with `target: "new"`), global max-2 worker slot queuing, mount-time reconciliation of `'queued'` and `> 120s` `dispatchedAt` nodes after remount, fake-timer 1500ms polling start/stop, non-terminal 120s slow indicator with Retry/Cancel, and `Re-verify` + `Discrepancy Found` banner.
   - Prune + 10-second Undo toast restoration.
   - `Link Chat Mic` (`updateModelContext` attach/clear, 2000ms poll detecting new child node, 5-minute idle backoff).
   - `+ New Subject` Conceptual-only behavior when `get_host_roots` returns `[]`.
   - Citation `toggle-aux-pane` dispatch + `-32601`/`isError` fallback toast, mount-time state restoration without `localStorage`/`IndexedDB`, and `global` vs `aux_pane` capability gating.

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
| **QA-1** | `npm --prefix server test -- store` | All `store.test.ts` assertions pass (0 failures/skips), including N interleaved concurrent writes (`revision` & mutex), `queued` -> `mark_node_dispatched` global max-2 slot cap, `attemptId` stale/cancelled rejection, late save accepted after 120s (`dispatchedAt` elapsed, no Retry), `cancel_node_work` (child, verifying rollback, pending root), `create_and_save_child_node`, `save_verification_result`, rejection of un-rebased non-contained codebase `import_subject_json` (and acceptance of conceptual-only import), and expired undo error handling. | Atomic concurrent persistence, server queue & global cap, lease tokens, full node lifecycle, ancestor isolation, prune/undo, import/export security. |
| **QA-2** | `npm --prefix server test -- staleness` | All `staleness.test.ts` assertions pass (0 failures/skips), including non-contained `workspaceRoot`, `realpath` symlink escape rejection, invalid line ranges, `spanSha256` unrelated-edit non-staleness, ±100-line `relocated` detection, `span_modified`/`deleted`, `discrepancy_found`/`conceptual` precedence, and stat cache behavior. | Citation security, dual-hash grounding, accurate staleness & verification precedence, stat caching. |
| **QA-3** | `npm --prefix server test -- tools` | All `tools.test.ts` assertions pass (0 failures/skips), including strict `["app"]` vs `["model"]` tool visibility, `open_code_explorer` `{}` launch, `get_subject_status` (`activeNodeVerification` + `nodeVerificationStatuses` + `globalActiveSlotCount`), and full `get_branch_context` -> `save_node_answer` / `save_verification_result` / `create_and_save_child_node` round-trips. | Tool boundary enforcement, entrypoints, end-to-end MCP server flows. |
| **QA-4** | `npm --prefix ui test` | All UI tests pass with mocked `app` and Vitest fake timers: navigation/pruning makes 0 `sendMessage` calls; generation dispatches `sendMessage` with `target: "new"` and enforces global max-2 cap; remount reconciles server `'queued'` and `> 120s` `dispatchedAt` nodes; 1500ms/2000ms polling starts and stops on `ready`; 120s shows non-terminal slow UI + Retry/Cancel; `Re-verify` renders `Discrepancy Found`; `toggle-aux-pane` handles `-32601`/`isError` fallback; `Link Chat Mic` attaches/clears `updateModelContext`; `+ New Subject` defaults to Conceptual when `get_host_roots` is `[]`; mount restores active selection without `localStorage`/`IndexedDB`; `global` mode gates generation controls. | Core Guarantee #1, server queue reconciliation, slow timeout UI, `Re-verify` UI, mic bridge, rootless behavior, citation opening, capability gating, reload safety. |
| **QA-5** | `npm --prefix server run build && npm --prefix ui run build && node -e "const fs=require('fs'),h=fs.readFileSync('ui/dist/index.html','utf8'); if(Buffer.byteLength(h)>=10*1024*1024) throw new Error('Too large'); if(/<script[^>]+src=|<link[^>]+rel=[\"']?stylesheet/i.test(h)) throw new Error('External asset violates CSP');"` | Builds succeed with 0 TS errors, `ui/dist/index.html` is under 10 MiB, and HTML regex check finds zero external `<script src>` or `<link rel="stylesheet">` tags. | TypeScript compilation, single-file CSP compliance (`default-src 'none'`). |
| **QA-6** | Scripted stdio smoke test spawning `node server/dist/index.js --data-dir=<tmp> --workspace-root=<repo>` | Sends JSON-RPC `initialize`, `tools/list`, `resources/read` (`ui://code-explorer/app.html` -> MIME `text/html;profile=mcp-app`), and `tools/call` (`create_subject` + `list_subjects`), then restarts the process with the same `--data-dir` and verifies persisted subject survives restart. | Stdio MCP protocol compliance, UI resource delivery, durable `--data-dir` persistence. |
| **QA-7** | `node -e "for(const p of ['server/package.json','ui/package.json']){const pkg=JSON.parse(require('fs').readFileSync(p,'utf8')); const deps=Object.keys({...pkg.dependencies,...pkg.devDependencies}); const banned=deps.filter(d=>/openai|anthropic|google\/generative-ai|deepgram|assemblyai|elevenlabs|firebase|supabase/i.test(d)); if(banned.length) throw new Error(p+': '+banned);}"` | Exits 0 with zero external LLM, paid STT, or cloud SDK dependencies in either `server/package.json` or `ui/package.json`. | No additional cost beyond Antigravity subscription; 100% local runtime. |
| **QA-8** | `node -e "const fs=require('fs'); const allowed=new Set(['name','displayName','description','version','logo','suggestedPrompts','author','homepage','repository','disabled']); const pj=JSON.parse(fs.readFileSync('plugin.json','utf8')); for(const k of Object.keys(pj)) if(!allowed.has(k)) throw new Error('Bad key '+k); const mc=JSON.parse(fs.readFileSync('mcp_config.json','utf8')); if(!JSON.stringify(mc).includes('\${PLUGIN_ROOT}')||!JSON.stringify(mc).includes('\${PLUGIN_DATA}')) throw new Error('Missing plugin vars'); const sk=fs.readFileSync('skills/code-explorer/SKILL.md','utf8'); if(!sk.startsWith('---')||!sk.includes('get_branch_context')||!sk.includes('save_node_answer')) throw new Error('Invalid SKILL.md');"` | Exits 0 confirming strict `plugin.json` allowlist, `${PLUGIN_ROOT}`/`${PLUGIN_DATA}` in `mcp_config.json`, and valid `SKILL.md` frontmatter and tool protocol. | Valid Antigravity plugin manifest & skill packaging. |
| **QA-9** | Manual Antigravity smoke test (`ln -s <repo> ~/.gemini/config/plugins/code-explorer`) | Plugin appears in Antigravity Customizations without restart; `Code Explorer` opens in both `aux_pane` and `global` sidebar; branching leaves left panel clean; `Link Chat Mic` attaches context pill and creates child node from voice; clicking citation opens file in Antigravity. | End-to-end Antigravity host integration & live plugin discovery. |
