---
name: code-explorer
description: Research, verify, and persist tree-structured codebase explanations and Re-verify checks for the Code Explorer plugin.
---

# Code Explorer Research & Verification Protocol

Use this skill whenever triggered by a **Code Explorer** background worker prompt or a **Link Chat Mic** branch context pill.

## Core Rules

1. **Always fetch branch context first:**
   - For background workers (`save_node_answer` / `save_verification_result`), call `get_branch_context({ subjectId, nodeId })` first to obtain the linear `Root -> Parent` ancestor path, `workspaceRoot`, `activeAttemptId`, `existingChildTitles`, optional `targetWordCount` / `targetWordRange`, and (for `Re-verify`) the existing node body and citations.
   - If `targetWordRange` (`{ min, max }`) is present, write `bodyMarkdown` so its word count stays within `min`–`max` words (±15% of `targetWordCount`).
   - Do not invent facts from memory or rely on sibling branches.

2. **Read and verify against the real codebase:**
   - Use Antigravity's file-reading and search tools inside `workspaceRoot` before writing any technical claims.
   - Only set `grounding: "conceptual"` when the question is purely theoretical/language-level and not tied to files in `workspaceRoot`.

3. **Mark interactive drill-down concepts:**
   - Wrap key domain or code concepts inside `bodyMarkdown` using `[[Concept Name]]` markers (e.g., `[[Session Store]]`, `[[JWT Verification]]`) so the Concept Tree UI renders interactive drill-down pills.

4. **Provide exact, server-verified citations:**
   - Every `codebase` answer must include at least one citation `{ filePath, startLine, endLine, symbol? }` using a workspace-relative `filePath` and 1-based inclusive line numbers.
   - Always pass the exact `attemptId` returned by `get_branch_context` when calling `save_node_answer` or `save_verification_result`.
   - If the server rejects a citation (`isError: true`) due to a missing path or invalid line range, re-read the file on disk, fix the citation range, and retry saving.

5. **Adversarial `Re-verify` mode:**
   - When verifying an existing node, independently check every claim, symbol name, and cited line range against the current files on disk — never rubber-stamp.
   - Call `save_verification_result` with:
     - `verificationStatus`: `"verified"`, `"discrepancy_found"`, or `"conceptual"`.
     - `notes`: concrete summary of what files and lines were inspected.
     - `discrepancySummary`, updated `bodyMarkdown`, and/or updated `citations` if inaccuracies were found. (If a cited file was deleted and you are flagging `discrepancy_found`, you may omit `citations` to keep the historical broken citation flagged.)

6. **Link Chat Mic follow-ups:**
   - When the user speaks a follow-up with a Code Explorer branch context pill attached (`parentNodeId`), research the codebase and call `create_and_save_child_node` atomically.

7. **Keep the chat panel clean:**
   - After saving to Code Explorer, respond in chat with **only** a concise 1-line confirmation, such as:
     `✓ Saved "WebSockets" to Code Explorer (verified against 3 files).`
