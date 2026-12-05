import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type {
  ChangedFileInfo,
  Citation,
  CitationInput,
  TreeNode,
  VerificationInfo,
  VerificationStatus,
} from './types.js';

/** Returns true if `candidate` equals `root` or resides strictly inside `root`. */
export function isPathContained(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Resolves `requestedRoot` via `realpathSync` and verifies it equals or sits
 * strictly inside one of the host-advertised `hostRoots`.
 */
export function resolveHostRoot(requestedRoot: string, hostRoots: string[]): string {
  if (!requestedRoot || hostRoots.length === 0) {
    throw new Error('No host root available to validate workspaceRoot.');
  }

  let realRequested: string;
  try {
    realRequested = fs.realpathSync(requestedRoot);
  } catch {
    throw new Error(`Requested workspaceRoot does not exist: ${requestedRoot}`);
  }

  if (!fs.statSync(realRequested).isDirectory()) {
    throw new Error(`Requested workspaceRoot is not a directory: ${requestedRoot}`);
  }

  const realHostRoots = hostRoots
    .map((r) => {
      try {
        return fs.realpathSync(r);
      } catch {
        return null;
      }
    })
    .filter((r): r is string => r !== null);

  for (const hostRoot of realHostRoots) {
    if (isPathContained(realRequested, hostRoot)) {
      return realRequested;
    }
  }

  throw new Error(
    `workspaceRoot "${requestedRoot}" is outside allowed host roots: [${realHostRoots.join(', ')}]`,
  );
}

const DISALLOWED_EXACT_ROOTS = new Set(['/var', '/private/var', '/private', '/tmp', '/private/tmp']);
const DISALLOWED_SYSTEM_PREFIXES = [
  '/etc',
  '/private/etc',
  '/System',
  '/Library',
  '/usr',
  '/bin',
  '/sbin',
  '/dev',
  '/proc',
  '/sys',
];

/**
 * Validates and canonicalizes a user-supplied local workspace folder when the
 * MCP host exposes no roots, blocking system paths, `/`, `$HOME`, and hidden
 * dot-directories inside `$HOME`.
 */
export function validateUserWorkspaceRoot(requestedRoot: string): string {
  const trimmed = requestedRoot.trim();
  if (!trimmed) {
    throw new Error('Workspace folder path is required.');
  }

  let expanded = trimmed;
  if (trimmed === '~') {
    expanded = os.homedir();
  } else if (trimmed.startsWith('~/')) {
    expanded = path.join(os.homedir(), trimmed.slice(2));
  }

  let realRequested: string;
  try {
    realRequested = fs.realpathSync(expanded);
  } catch {
    throw new Error(`Workspace folder does not exist: ${requestedRoot}`);
  }

  if (!fs.statSync(realRequested).isDirectory()) {
    throw new Error(`Workspace folder is not a directory: ${requestedRoot}`);
  }

  const realHome = fs.realpathSync(os.homedir());
  if (realRequested === '/' || realRequested === realHome) {
    throw new Error(`Workspace folder cannot be root or home directory: ${requestedRoot}`);
  }

  if (DISALLOWED_EXACT_ROOTS.has(realRequested)) {
    throw new Error(`Workspace folder cannot be a generic system temp/var root: ${requestedRoot}`);
  }

  for (const prefix of DISALLOWED_SYSTEM_PREFIXES) {
    if (isPathContained(realRequested, prefix)) {
      throw new Error(`Workspace folder cannot be inside system directory "${prefix}": ${requestedRoot}`);
    }
    try {
      const realPrefix = fs.realpathSync(prefix);
      if (isPathContained(realRequested, realPrefix)) {
        throw new Error(`Workspace folder cannot be inside system directory "${prefix}": ${requestedRoot}`);
      }
    } catch {
      // Prefix does not exist on this OS
    }
  }

  if (isPathContained(realRequested, realHome)) {
    const rel = path.relative(realHome, realRequested);
    const firstSegment = rel.split(path.sep)[0];
    if (firstSegment && firstSegment.startsWith('.')) {
      throw new Error(`Workspace folder cannot be inside hidden home directory: ${requestedRoot}`);
    }
  }

  return realRequested;
}

function sha256Hex(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function splitNormalizedLines(content: string): string[] {
  const normalized = content.replace(/\r\n/g, '\n');
  if (normalized.length === 0) return [];
  const trimmedTrailingNewline = normalized.endsWith('\n')
    ? normalized.slice(0, -1)
    : normalized;
  return trimmedTrailingNewline.split('\n');
}

function hashSpan(lines: string[], startLine: number, endLine: number): string {
  const span = lines
    .slice(startLine - 1, endLine)
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ''))
    .join('\n');
  return sha256Hex(span);
}

function resolveContainedFile(filePath: string, realWorkspaceRoot: string): string {
  if (!filePath || path.isAbsolute(filePath)) {
    throw new Error(`Citation filePath must be a workspace-relative path: "${filePath}"`);
  }

  const candidate = path.resolve(realWorkspaceRoot, filePath);
  if (!isPathContained(candidate, realWorkspaceRoot)) {
    throw new Error(
      `Citation filePath escapes workspaceRoot: "${filePath}"`,
    );
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    throw new Error(`Cited file does not exist: "${filePath}"`);
  }

  if (!isPathContained(realTarget, realWorkspaceRoot)) {
    throw new Error(
      `Citation symlink resolves outside workspaceRoot: "${filePath}"`,
    );
  }

  const stat = fs.statSync(realTarget);
  if (!stat.isFile()) {
    throw new Error(`Cited path is not a regular file: "${filePath}"`);
  }

  return realTarget;
}

/**
 * Validates every citation against disk and computes `fileSha256` and
 * whitespace-normalized `spanSha256`. Persisted citations omit `absolutePath`.
 */
export function validateAndHashCitations(
  inputs: CitationInput[],
  workspaceRoot: string,
): Citation[] {
  if (!workspaceRoot) {
    throw new Error('Cannot validate codebase citations without an authoritative workspaceRoot.');
  }
  const realRoot = fs.realpathSync(workspaceRoot);

  return inputs.map((input) => {
    const realFile = resolveContainedFile(input.filePath, realRoot);
    const content = fs.readFileSync(realFile, 'utf8');
    const lines = splitNormalizedLines(content);
    const totalLines = lines.length;

    if (
      !Number.isInteger(input.startLine) ||
      !Number.isInteger(input.endLine) ||
      input.startLine < 1 ||
      input.startLine > input.endLine ||
      input.endLine > totalLines
    ) {
      throw new Error(
        `Invalid line range ${input.startLine}..${input.endLine} for "${input.filePath}" (file has ${totalLines} lines).`,
      );
    }

    const canonicalRelPath = path.relative(realRoot, realFile).split(path.sep).join('/');

    return {
      filePath: canonicalRelPath,
      startLine: input.startLine,
      endLine: input.endLine,
      ...(input.symbol !== undefined ? { symbol: input.symbol } : {}),
      fileSha256: sha256Hex(content),
      spanSha256: hashSpan(lines, input.startLine, input.endLine),
    };
  });
}

/**
 * Dynamically derives an absolute file path from `workspaceRoot` + `citation.filePath`
 * (never persisted in JSON). Enforces path containment.
 */
export function deriveCitationAbsolutePath(citation: Citation, workspaceRoot: string): string {
  if (!workspaceRoot || !citation.filePath || path.isAbsolute(citation.filePath)) {
    throw new Error(`Invalid citation path for absolute derivation: "${citation.filePath}"`);
  }
  const realRoot = fs.realpathSync(workspaceRoot);
  const candidate = path.resolve(realRoot, citation.filePath);
  if (!isPathContained(candidate, realRoot)) {
    throw new Error(`Citation filePath escapes workspaceRoot: "${citation.filePath}"`);
  }
  try {
    const realTarget = fs.realpathSync(candidate);
    if (!isPathContained(realTarget, realRoot)) {
      throw new Error(`Citation symlink escapes workspaceRoot: "${citation.filePath}"`);
    }
    return realTarget;
  } catch (err) {
    if (err instanceof Error && err.message.includes('escapes workspaceRoot')) {
      throw err;
    }
    return candidate;
  }
}

export interface StatCacheEntry {
  fileSha256: string;
  lines: string[];
}

export interface StatCache {
  readCount: number;
  getOrRead(realPath: string): StatCacheEntry;
  clear(): void;
}

/**
 * In-memory stat cache keyed by `(realPath, mtimeMs, size)` so unchanged
 * files are not re-read or re-hashed during polling.
 */
export function createStatCache(): StatCache {
  const entries = new Map<string, StatCacheEntry>();
  return {
    readCount: 0,
    getOrRead(realPath: string): StatCacheEntry {
      const stat = fs.statSync(realPath);
      const key = `${realPath}:${stat.mtimeMs}:${stat.size}`;
      const cached = entries.get(key);
      if (cached) return cached;
      const content = fs.readFileSync(realPath, 'utf8');
      this.readCount += 1;
      const entry: StatCacheEntry = {
        fileSha256: sha256Hex(content),
        lines: splitNormalizedLines(content),
      };
      entries.set(key, entry);
      return entry;
    },
    clear(): void {
      entries.clear();
    },
  };
}

function findRelocatedSpan(
  lines: string[],
  startLine: number,
  endLine: number,
  expectedSpanSha256: string,
): { relocatedStartLine: number; relocatedEndLine: number } | null {
  const spanLen = endLine - startLine + 1;
  const maxStart = lines.length - spanLen + 1;
  if (maxStart < 1) return null;

  for (let delta = 1; delta <= 100; delta += 1) {
    for (const candidateStart of [startLine + delta, startLine - delta]) {
      if (candidateStart < 1 || candidateStart > maxStart) continue;
      const candidateEnd = candidateStart + spanLen - 1;
      if (hashSpan(lines, candidateStart, candidateEnd) === expectedSpanSha256) {
        return { relocatedStartLine: candidateStart, relocatedEndLine: candidateEnd };
      }
    }
  }
  return null;
}

/**
 * Evaluates live citation staleness for `node` against `workspaceRoot` using
 * dual hashing (`fileSha256` + `spanSha256`), ±100-line relocation search, and
 * strict precedence (`conceptual` -> `discrepancy_found` -> `stale` -> `verified`).
 */
export function evaluateNodeStaleness(
  node: TreeNode,
  workspaceRoot: string,
  statCache?: StatCache,
): VerificationInfo {
  if (node.grounding === 'conceptual') {
    return {
      ...node.verification,
      status: 'conceptual',
      changedFiles: [],
    };
  }

  const realRoot = workspaceRoot ? fs.realpathSync(workspaceRoot) : '';
  const changedFiles: ChangedFileInfo[] = [];

  for (const citation of node.citations) {
    if (!realRoot) {
      changedFiles.push({ filePath: citation.filePath, reason: 'deleted' });
      continue;
    }

    let realFile: string;
    try {
      realFile = resolveContainedFile(citation.filePath, realRoot);
    } catch {
      changedFiles.push({ filePath: citation.filePath, reason: 'deleted' });
      continue;
    }

    const entry = statCache
      ? statCache.getOrRead(realFile)
      : (() => {
          const content = fs.readFileSync(realFile, 'utf8');
          return { fileSha256: sha256Hex(content), lines: splitNormalizedLines(content) };
        })();

    if (entry.fileSha256 === citation.fileSha256) {
      continue;
    }

    const currentSpanMatches =
      citation.endLine <= entry.lines.length &&
      hashSpan(entry.lines, citation.startLine, citation.endLine) === citation.spanSha256;

    if (currentSpanMatches) {
      continue;
    }

    const relocated = findRelocatedSpan(
      entry.lines,
      citation.startLine,
      citation.endLine,
      citation.spanSha256,
    );
    if (relocated) {
      changedFiles.push({
        filePath: citation.filePath,
        reason: 'relocated',
        relocatedStartLine: relocated.relocatedStartLine,
        relocatedEndLine: relocated.relocatedEndLine,
      });
    } else {
      changedFiles.push({ filePath: citation.filePath, reason: 'span_modified' });
    }
  }

  let status: VerificationStatus;
  if (node.verification.status === 'discrepancy_found') {
    status = 'discrepancy_found';
  } else if (
    changedFiles.some((f) => f.reason === 'span_modified' || f.reason === 'deleted')
  ) {
    status = 'stale';
  } else {
    status = 'verified';
  }

  return {
    ...node.verification,
    status,
    changedFiles,
  };
}
