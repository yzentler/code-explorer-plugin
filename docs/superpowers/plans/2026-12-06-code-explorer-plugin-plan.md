# Code Explorer — TDD Implementation Plan

**Date:** 2026-12-06  
**Design Spec:** [2026-12-06-code-explorer-plugin-design.md](file:///Users/yuvalzentler/Downloads/codeExplorerPlugin/docs/superpowers/specs/2026-12-06-code-explorer-plugin-design.md) (commit `c35af7c`)  
**AI Arena Verification Contract:** `runId: 20261206-0018-code-explorer-branching-discussion-plugi` (`APPROVED` / `validated`)  
**Target Toolchain:** Node `v22.23.5`, npm `10.9.9`, TypeScript, React 19, Vite + `vite-plugin-singlefile@^2.3.4`, `@modelcontextprotocol/sdk@^1.32.2`, `@modelcontextprotocol/ext-apps@^2.0.4`, `vitest@^5.1.2`

---

## 1. Pre-Agreed TDD Seams (Confirm Before Phase 0)

Per the `tdd` skill, all tests live at public boundaries (**seams**) rather than internal helper functions or private state. No test or implementation code will be written until these 5 seams are confirmed:

| Seam | Public Interface Under Test | Test Double / Environment | QA Coverage |
| --- | --- | --- | --- |
| **Seam 1 — Grounding & Staleness** (`server/src/staleness.ts`) | `resolveHostRoot`, `validateAndHashCitations`, `evaluateNodeStaleness`, `createStatCache` | Real temporary workspace directories, files, and symlinks on disk (`fs.mkdtempSync`) | `QA-2` |
| **Seam 2 — Atomic Store & Lifecycle** (`server/src/store.ts`) | `ExplorerStore` public methods (`createSubject`, `createPendingNode`, `markNodeDispatched`, `saveNodeAnswer`, `createAndSaveChildNode`, `markNodeVerifying`, `saveVerificationResult`, `retryNodeWork`, `markNodeError`, `cancelNodeWork`, `getBranchContext`, `pruneSubtree`, `restoreSubtree`, `exportSubjectJson`, `importSubjectJson`, `exportSubjectMarkdown`, `getSubject`, `getSubjectStatus`, `getNode`, `setActiveSelection`) | Real temporary `--data-dir` directories on disk (`fs.mkdtempSync`); no mocked `fs` | `QA-1` |
| **Seam 3 — MCP Server Protocol & Visibility** (`server/src/tools.ts`) | `createExplorerServer` wired over `@modelcontextprotocol/sdk` `InMemoryTransport` + MCP `Client` (`initialize`, `tools/list`, `resources/read`, `tools/call`, `roots/list`) | Real `ExplorerStore` + temp workspace/data dirs + MCP `Client` | `QA-3` |
| **Seam 4 — Concept Tree React MCP App** (`ui/src/concepts.ts`, `ui/src/App.tsx`) | `parseConceptSegments` / `countWords` and `<App />` rendered via React Testing Library | Mocked MCP `App` host bridge (`callServerTool`, `sendMessage`, `updateModelContext`, `request`, `getHostCapabilities`) + Vitest fake timers | `QA-4` |
| **Seam 5 — Bundle, Stdio Restart Persistence & Packaging** | `ui/dist/index.html` single-file build, spawned `node server/dist/index.js`, `package.json`, `plugin.json`, `mcp_config.json`, `skills/code-explorer/SKILL.md` | Spawned child stdio process + JSON-RPC frames + Antigravity plugin symlink | `QA-5`–`QA-9` |

### Strict Vertical-Slice TDD Rules
1. **Red before green:** Write one failing test at a confirmed seam, verify it fails for the expected reason, then write only the minimal code to pass it.
2. **Vertical slices only:** Never write all tests upfront or all implementation at once. Complete one test → implementation cycle before starting the next.
3. **Independent expected values:** Assert against known literals, worked fixtures, or spec contracts — never recompute expected results with the same logic as the implementation.
4. **No premature refactoring:** Keep the red → green cycle minimal; polish structure only after tests are green.

---

## 2. Target Repository Layout

```text
codeExplorerPlugin/
├── .gitignore
├── plugin.json
├── mcp_config.json
├── README.md
├── assets/
│   └── logo.svg
├── skills/
│   └── code-explorer/
│       └── SKILL.md
├── docs/
│   └── superpowers/
│       ├── specs/2026-12-06-code-explorer-plugin-design.md
│       └── plans/2026-12-06-code-explorer-plugin-plan.md
├── server/
│   ├── package.json
│   ├── package-lock.json
│   ├── tsconfig.json
│   ├── vitest.config.ts
│   ├── src/
│   │   ├── index.ts
│   │   ├── types.ts
│   │   ├── staleness.ts
│   │   ├── store.ts
│   │   ├── tools.ts
│   │   └── __tests__/
│   │       ├── staleness.test.ts
│   │       ├── store.test.ts
│   │       └── tools.test.ts
│   └── dist/
└── ui/
    ├── package.json
    ├── package-lock.json
    ├── tsconfig.json
    ├── vite.config.ts
    ├── index.html
    ├── src/
    │   ├── main.tsx
    │   ├── concepts.ts
    │   ├── api.ts
    │   ├── styles.css
    │   ├── App.tsx
    │   ├── components/
    │   │   ├── Sidebar.tsx
    │   │   ├── TopNav.tsx
    │   │   ├── ArticleCanvas.tsx
    │   │   ├── NewSubjectDialog.tsx
    │   │   └── ImportModal.tsx
    │   └── __tests__/
    │       ├── concepts.test.ts
    │       ├── navigation.test.tsx
    │       ├── branching.test.tsx
    │       ├── lifecycle.test.tsx
    │       └── integrations.test.tsx
    └── dist/
        └── index.html
```

---

## 3. Phased Implementation Schedule

### Phase 0: Project Tooling & Shared Types
**Files:** `.gitignore`, `server/package.json`, `server/tsconfig.json`, `server/vitest.config.ts`, `server/src/types.ts`, `ui/package.json`, `ui/tsconfig.json`, `ui/vite.config.ts`, `ui/index.html`

- Configure `.gitignore` to exclude `node_modules/`, `server/dist/`, `ui/dist/`, `.arena/`, and `*.tsbuildinfo`.
- Scaffold `server/` (TypeScript ESM, `"type": "module"`, dependencies: `@modelcontextprotocol/sdk@^1.32.2`, `zod`; devDependencies: `typescript`, `vitest@^5.1.2`, `@types/node`).
- Scaffold `ui/` (React 19, Vite, `vite-plugin-singlefile@^2.3.4`, `@modelcontextprotocol/ext-apps@^2.0.4`, `zod`; devDependencies: `typescript`, `vitest@^5.1.2`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `jsdom`, `@vitejs/plugin-react`).
  - Zero external LLM SDKs, paid STT APIs, or cloud backends (`QA-7`).
- Create `server/src/types.ts` containing the exact §7 schema (`NodeStatus` including `'queued'`, `QueuedKind`, `GroundingKind`, `VerificationStatus`, `Citation` without persisted `absolutePath`, `ChangedFileInfo` with `'span_modified' | 'deleted' | 'relocated'`, `VerificationInfo`, `ReadyNodeSnapshot`, `TreeNode`, `Subject`, `SubjectSummary`, `WorkspaceIndex`, `QueuedNodeRef`, `SubjectStatusSnapshot`, `PrunedSubtreeSnapshot`, `BranchContext`).

**Gate Check:**
```bash
npm --prefix server ci
npm --prefix ui ci
node -e "for(const p of ['server/package.json','ui/package.json']){const pkg=JSON.parse(require('fs').readFileSync(p,'utf8')); const deps=Object.keys({...pkg.dependencies,...pkg.devDependencies}); const banned=deps.filter(d=>/openai|anthropic|google\/generative-ai|deepgram|assemblyai|elevenlabs|firebase|supabase/i.test(d)); if(banned.length) throw new Error(p+': '+banned);}"
```

---

### Phase 1: Citation Validation, Dual Hashing & Staleness (`server/src/staleness.ts` — Seam 1)
Execute in **6 vertical TDD slices** inside `server/src/__tests__/staleness.test.ts`:

1. **Slice 1.1 — Host Root Containment:**
   - Test `resolveHostRoot` canonicalizes valid roots via `fs.realpathSync` and rejects uncontained paths, `..` traversal, symlinks pointing outside host roots, `/`, `$HOME`, and `process.cwd()` when not in host roots.
2. **Slice 1.2 — Citation Path Containment & Line-Range Bounds:**
   - Test `validateAndHashCitations` rejects absolute paths, `..` escapes, symlinks escaping `workspaceRoot`, missing files, directories, `startLine < 1`, `startLine > endLine`, and `endLine > totalLines`, producing errors naming the offending `filePath` and actual line count.
3. **Slice 1.3 — Dual SHA-256 Hashing & Dynamic `absolutePath`:**
   - Test `validateAndHashCitations` computes `fileSha256` (full file) and `spanSha256` (lines `startLine..endLine`, normalizing `\r\n` -> `\n` and trimming per-line leading/trailing horizontal whitespace), omits `absolutePath` from stored citations, and derives `absolutePath` dynamically via `deriveCitationAbsolutePath`.
4. **Slice 1.4 — Live Staleness Evaluation & Relocation:**
   - Test `evaluateNodeStaleness`:
     - Unrelated edit elsewhere in cited file (`fileSha256` changed, `spanSha256` unchanged at same lines) -> stays `verified` with `changedFiles: []`.
     - Lines inserted above cited span shifting match within ±100 lines -> stays `verified` and records `{ filePath, reason: 'relocated', relocatedStartLine, relocatedEndLine }`.
     - Edit inside cited span or shift > 100 lines -> `stale` with `reason: 'span_modified'`.
     - Missing cited file -> `stale` with `reason: 'deleted'`.
5. **Slice 1.5 — Verification Precedence:**
   - Test `grounding === 'conceptual'` skips disk checks and preserves `conceptual`.
   - Test `verification.status === 'discrepancy_found'` preserves `'discrepancy_found'` even when cited files match OR become modified/deleted (still attaching `changedFiles[]`).
6. **Slice 1.6 — Stat Cache:**
   - Test `createStatCache` keyed by `(realPath, mtimeMs, size)` returns cached hash/lines without re-reading disk when `mtimeMs` & `size` are unchanged, and invalidates immediately when file content/mtime changes.

**Phase Gate (`QA-2`):** `npm --prefix server test -- staleness`

---

### Phase 2: Atomic Store, Concurrency, Lease Lifecycle & Import/Export (`server/src/store.ts` — Seam 2)
Execute in **8 vertical TDD slices** inside `server/src/__tests__/store.test.ts`:

1. **Slice 2.1 — Subject CRUD, Atomic Writes & Revisioning:**
   - Test `createSubject` initializes `rootNodeId` in `status: 'queued'` (`queuedKind: 'research'`) with UUID `activeAttemptId`, validates codebase `workspaceRoot` against host roots (or allows empty root for `conceptual`), writes `index.json` + `subjects/<id>.json` atomically with `revision: 1`, updates `listSubjects` and `setActiveSelection`, and `deleteSubject` removes the subject cleanly.
2. **Slice 2.2 — Per-Key Async Mutex & `O_CREAT | O_EXCL` Lockfile Concurrency:**
   - Test running N (e.g., 20) interleaved async `saveNodeAnswer` / `pruneSubtree` / `setActiveSelection` mutations concurrently against the same subject & index asserts zero lost updates and monotonically increasing `revision`, plus stale-lockfile eviction (`> 5s`) recovery.
3. **Slice 2.3 — Pending Child Dedup & Global Max-2 Dispatch Cap:**
   - Test `createPendingNode` normalizes concept labels (trimmed, case-insensitive) and returns matching existing children instead of duplicating.
   - Test `markNodeDispatched` enforces `status === 'queued'`, matching `attemptId`, and global cross-subject cap of 2 active nodes (`'researching' | 'verifying'` across multiple subjects), returning `{ dispatched: false, reason: 'capacity_full' }` on the 3rd node.
4. **Slice 2.4 — Lease Tokens, Soft-Timeout Late Saves, Retry, Error & Cancel:**
   - Test `saveNodeAnswer` & `saveVerificationResult` require `'researching'`/`'verifying'` and matching `attemptId`, rejecting stale/cancelled/superseded writes.
   - Test a slow worker whose `dispatchedAt` is `> 120s` old (without Retry/Cancel) still succeeds via `saveNodeAnswer` and releases its slot.
   - Test `retryNodeWork` rotates `activeAttemptId`, clears `dispatchedAt`, returns node to `'queued'`, and fences out late writes carrying the old `attemptId`.
   - Test `markNodeError` moves node to `'error'` only on dispatch failure and frees the slot.
   - Test `markNodeVerifying` snapshots `previousReadyState`; `saveVerificationResult` with `discrepancy_found` and omitted `citations` preserves prior citations; `cancelNodeWork` removes a pending child, restores `previousReadyState` on verifying, and deletes an uncompleted initial root subject while clearing `activeSubjectId`/`activeNodeId`.
5. **Slice 2.5 — Linear Context Isolation & Atomic Mic Child Save:**
   - Test `getBranchContext` returns only Root -> Parent ancestors (never sibling branches), `workspaceRoot`, `activeAttemptId`, `existingChildTitles`, and current body/citations when verifying.
   - Test `createAndSaveChildNode` atomically creates and verifies/hashes a child node in one call.
6. **Slice 2.6 — Subtree Pruning & Bounded In-Memory Undo:**
   - Test `pruneSubtree` recursively deletes target non-root node + descendants, preserves sibling order, enforces max-20 undo buffer, `restoreSubtree` restores at exact `parentId`/`insertIndex`, and a fresh `ExplorerStore` instance (simulating server restart) returns a clean expired-undo error.
7. **Slice 2.7 — JSON & Markdown Import/Export:**
   - Test `importSubjectJson` rejects cycles and invalid `rootNodeId`, assigns fresh IDs on collision, rejects codebase-grounded imports whose root (or `rebaseWorkspaceRoot`) is outside host roots (listing available roots), accepts valid rebasing, and accepts conceptual-only imports without host roots.
   - Test `exportSubjectMarkdown` generates an indented TOC, hierarchical sections, citations, and verification badges.
8. **Slice 2.8 — Active-Only `getSubject` & Lightweight `getSubjectStatus`:**
   - Test `getSubject` evaluates live staleness only on `activeNodeId` (updating its stored status if changed) while preserving stored `verification.status` on other nodes; `getSubjectStatus` returns `SubjectStatusSnapshot` (`nodeStatuses`, `nodeVerificationStatuses`, `activeNodeVerification`, `globalActiveSlotCount`, `queuedNodes`) with no `bodyMarkdown`.

**Phase Gate (`QA-1`):** `npm --prefix server test -- store`

---

### Phase 3: MCP Server Protocol, Tool Visibility & Entrypoint (`server/src/tools.ts`, `server/src/index.ts` — Seam 3)
Execute in **5 vertical TDD slices** inside `server/src/__tests__/tools.test.ts`:

1. **Slice 3.1 — UI Resource Serving:**
   - Test `resources/read` for `ui://code-explorer/app.html` returns MIME `text/html;profile=mcp-app`, `_meta.ui.prefersBorder === false`, and reads from `CODE_EXPLORER_APP_HTML` or `ui/dist/index.html`.
2. **Slice 3.2 — Tool Registration, Visibility & Entrypoint Metadata:**
   - Test `tools/list` asserts all 18 app-only tools carry `_meta.ui.visibility: ["app"]`, all 4 model-only tools carry `_meta.ui.visibility: ["model"]`, and `open_code_explorer` declares `ui.resourceUri: "ui://code-explorer/app.html"` and `com.google.antigravity/ui.entrypoints` for both `aux_pane` and `global`.
3. **Slice 3.3 — `open_code_explorer({})` & Host Roots Discovery:**
   - Test `open_code_explorer` with `{}` succeeds and returns index, host roots (from MCP `roots/list` with `--workspace-root` fallback), global dispatch status, and active selection.
4. **Slice 3.4 — End-to-End Tool Round-Trips & Citation Error Enforcement:**
   - Test full MCP round-trips: `create_subject` -> `mark_node_dispatched` -> `get_branch_context` -> `save_node_answer` (including `isError: true` naming path & line count when invalid citation is passed), `create_and_save_child_node`, `mark_node_verifying` -> `mark_node_dispatched` -> `save_verification_result`, and `get_subject_status`.
5. **Slice 3.5 — CLI Entrypoint (`server/src/index.ts`):**
   - Implement `--data-dir` and `--workspace-root` argument parsing and `StdioServerTransport` startup.

**Phase Gate (`QA-3`):** `npm --prefix server test -- tools`

---

### Phase 4: Concept Tree React MCP App UI (`ui/src/` — Seam 4)
**Mandatory Prerequisite:** Before authoring HTML/CSS/popover/dialog/tree components, run `modern-web-guidance` searches (`confirmation modal dialog`, `text selection popover`, `accessible tree view`, `light dark color tokens`) and follow applicable modern HTML/CSS patterns (native `<dialog>`, CSS custom properties with fallbacks, accessible `role="tree"` / `aria-expanded` / keyboard navigation).

Execute in **6 vertical TDD slices**:

1. **Slice 4.1 (`concepts.test.ts` -> `ui/src/concepts.ts`):**
   - Test `parseConceptSegments` extracts `[[Concept]]` pills, classifies **green** (matching an existing child's normalized title/question) vs **purple** (unexplored), and `countWords` computes display word counts.
2. **Slice 4.2 (`navigation.test.tsx` -> `Sidebar.tsx`, `TopNav.tsx`, `App.tsx`):**
   - Test collapsible sidebar, Saved Subjects list, Concept Map expand/collapse + active highlight + node count, `<` Back / `>` Forward / `^ Parent` / `Root` / breadcrumbs, zero `sendMessage` calls on navigation, and mount restoration via `open_code_explorer` without reading/writing `localStorage` or `IndexedDB`.
3. **Slice 4.3 (`branching.test.tsx` -> `NewSubjectDialog.tsx`, `ArticleCanvas.tsx`, `App.tsx`):**
   - Test `+ New Subject` (pre-selected host root, multi-root selector, Conceptual-only mode with notice when `get_host_roots` returns `[]` — never asking for arbitrary directory), double-clicking purple pill (500ms debounce + duplicate jump), clicking green pill to jump, highlighting text for `"Branch on selection"`, bottom Ask Branch form, `sendMessage` with `_meta["com.google.antigravity/message"].target === "new"`, global max-2 dispatch queuing (`clock`), and `mark_node_error` on `sendMessage` rejection.
4. **Slice 4.4 (`lifecycle.test.tsx` -> `App.tsx`, `Sidebar.tsx`, `ArticleCanvas.tsx`):**
   - Test Vitest fake-timer `1500ms` `get_subject_status` polling starting when active/queued nodes exist and stopping on `ready`, `> 120s` non-terminal `"Taking longer than expected"` UI with Retry & Cancel, remount reconciliation of server `'queued'` and `> 120s` `dispatchedAt` nodes, `Re-verify` + `Discrepancy Found` precedence banner, Prune + 10s Undo toast calling `restore_subtree`, and non-active tree amber/red badge dots updated from `nodeVerificationStatuses`.
5. **Slice 4.5 (`integrations.test.tsx` -> `TopNav.tsx`, `ArticleCanvas.tsx`, `ImportModal.tsx`, `App.tsx`):**
   - Test `Link Chat Mic` toggle (`updateModelContext` attach on toggle/node switch, clear `{ content: [] }` on toggle off, `2000ms` poll detecting new child node, 5-minute idle auto-pause, window focus refresh), citation chip `toggle-aux-pane` with `file://` URI + `-32601`/`isError` toast fallback, Export/Import JSON (including rebase root selector) + Export `.MD`, and `global` mode capability gating (`!capabilities.message` disabling ask/branch/`Re-verify` with banner; `!capabilities.updateModelContext` hiding `Link Chat Mic`).
6. **Slice 4.6 (`styles.css` + `useHostStyles`):**
   - Apply `@modelcontextprotocol/ext-apps/react` `useApp` + `useHostStyles` with Antigravity `--color-*` / `--font-sans` variables and crisp Concept Tree light/dark fallbacks.

**Phase Gate (`QA-4`):** `npm --prefix ui test`

---

### Phase 5: Plugin Manifest, Skill & Full Verification (`QA-5`–`QA-9` — Seam 5)
**Files:** `plugin.json`, `mcp_config.json`, `assets/logo.svg`, `skills/code-explorer/SKILL.md`, `README.md`

1. Author `plugin.json` (strictly documented top-level keys only), `mcp_config.json` (`${PLUGIN_ROOT}` and `${PLUGIN_DATA}`), `assets/logo.svg` (square >= 128x128 with ~10% margin, high contrast), `skills/code-explorer/SKILL.md` (with YAML frontmatter and full verification/citation/`attemptId`/`[[Concept]]`/1-line-reply protocol), and `README.md`.
2. Run full build & automated QA suite (`QA-1` through `QA-8`):
   - `QA-1`–`QA-4`: `npm --prefix server test` and `npm --prefix ui test`
   - `QA-5`: `npm --prefix server run build && npm --prefix ui run build` + single-file size (`< 10 MiB`) & zero-external-script/stylesheet CSP check on `ui/dist/index.html`
   - `QA-6`: Scripted stdio smoke test (`initialize`, `tools/list`, `resources/read`, `tools/call` `create_subject` + `list_subjects`, restart with same `--data-dir` verifying durability)
   - `QA-7`: `package.json` zero-external-API dependency check
   - `QA-8`: `plugin.json` allowlist, `mcp_config.json` variables, and `SKILL.md` check
3. Symlink `~/.gemini/config/plugins/code-explorer` to `/Users/yuvalzentler/Downloads/codeExplorerPlugin` and verify Antigravity live plugin discovery + execute `QA-9` manual smoke checklist (`aux_pane`, `global`, zero left-panel clutter, `Link Chat Mic`, clickable citations).

---

## 4. Antigravity Guardrails & Common Pitfalls

- **Default CSP (`default-src 'none'`):** All JS/CSS must inline into `ui/dist/index.html` via `vite-plugin-singlefile`; never emit external `<script src>` or `<link rel="stylesheet">` URLs.
- **No durable iframe storage:** Never use `localStorage`, `IndexedDB`, or cookies; persist selection and queue state on the MCP server.
- **No `ui/resource-teardown`:** Never defer persistence to teardown; persist eagerly on every mutation.
- **URI encoding for workspace paths with spaces:** Always construct `toggle-aux-pane` `file://` URIs via `pathToFileURL` / `encodeURI` rather than string concatenation.
- **`plugin.json` strict keys:** Never add undocumented top-level keys (loader silently drops unknown fields).
- **Explicit v1 non-goals (`R6`–`R9`):** Do not implement `EN/עב` toggle, `Glosses`, `Listen` TTS, or cloud sync.
