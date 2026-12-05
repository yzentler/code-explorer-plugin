import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  createStatCache,
  deriveCitationAbsolutePath,
  evaluateNodeStaleness,
  resolveHostRoot,
  validateAndHashCitations,
  validateUserWorkspaceRoot,
} from '../staleness.js';
import type { TreeNode } from '../types.js';

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('staleness — Slice 1.1: resolveHostRoot', () => {
  it('canonicalizes a valid subdirectory inside hostRoots via realpathSync', () => {
    const base = makeTempDir('ce-root-');
    const repoPath = path.join(base, 'repo');
    fs.mkdirSync(path.join(repoPath, 'packages', 'app'), { recursive: true });
    const actualHost = fs.realpathSync(repoPath);
    const subDir = path.join(actualHost, 'packages', 'app');

    expect(resolveHostRoot(subDir, [actualHost])).toBe(fs.realpathSync(subDir));
    expect(resolveHostRoot(actualHost, [actualHost])).toBe(actualHost);
  });

  it('rejects uncontained paths, /, $HOME, .. traversal, and symlinks escaping hostRoots', () => {
    const base = makeTempDir('ce-root-esc-');
    const repoDir = path.join(base, 'repo');
    const outsideDir = path.join(base, 'outside');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    const symlinkEscape = path.join(repoDir, 'escape-link');
    fs.symlinkSync(outsideDir, symlinkEscape);

    const realRepo = fs.realpathSync(repoDir);

    expect(() => resolveHostRoot(outsideDir, [realRepo])).toThrow(/host root/i);
    expect(() => resolveHostRoot(symlinkEscape, [realRepo])).toThrow(/host root/i);
    expect(() => resolveHostRoot(path.join(realRepo, '..', 'outside'), [realRepo])).toThrow(/host root/i);
    expect(() => resolveHostRoot('/', [realRepo])).toThrow(/host root/i);
    expect(() => resolveHostRoot(os.homedir(), [realRepo])).toThrow(/host root/i);
    expect(() => resolveHostRoot(realRepo, [])).toThrow(/host root/i);
  });
});

describe('staleness — Slice 1.2: validateAndHashCitations containment & bounds', () => {
  it('rejects absolute paths, .. traversal, symlink escapes, directories, missing files, and out-of-range lines with filePath and line count', () => {
    const base = makeTempDir('ce-cite-bounds-');
    const repo = path.join(base, 'repo');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });

    const sampleFile = path.join(repo, 'src', 'auth.ts');
    fs.writeFileSync(sampleFile, 'line 1\nline 2\nline 3\n', 'utf8');
    const outsideFile = path.join(outside, 'secret.txt');
    fs.writeFileSync(outsideFile, 'secret\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(repo, 'src', 'evil-link.ts'));

    const root = fs.realpathSync(repo);

    expect(() =>
      validateAndHashCitations([{ filePath: sampleFile, startLine: 1, endLine: 2 }], root),
    ).toThrow(/relative/i);

    expect(() =>
      validateAndHashCitations([{ filePath: '../outside/secret.txt', startLine: 1, endLine: 1 }], root),
    ).toThrow(/escape|outside|contain/i);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src/evil-link.ts', startLine: 1, endLine: 1 }], root),
    ).toThrow(/escape|outside|contain/i);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src', startLine: 1, endLine: 1 }], root),
    ).toThrow(/regular file/i);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src/missing.ts', startLine: 1, endLine: 1 }], root),
    ).toThrow(/src\/missing\.ts/);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src/auth.ts', startLine: 0, endLine: 2 }], root),
    ).toThrow(/src\/auth\.ts.*3 lines/i);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src/auth.ts', startLine: 3, endLine: 2 }], root),
    ).toThrow(/src\/auth\.ts.*3 lines/i);

    expect(() =>
      validateAndHashCitations([{ filePath: 'src/auth.ts', startLine: 1, endLine: 5 }], root),
    ).toThrow(/src\/auth\.ts.*3 lines/i);
  });
});

describe('staleness — Slice 1.3: dual hashing & dynamic absolutePath', () => {
  it('computes fileSha256 and whitespace-normalized spanSha256, omits absolutePath, and derives absolutePath dynamically', () => {
    const base = makeTempDir('ce-cite-hash-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'session.ts');
    fs.writeFileSync(file, 'export const a = 1;\r\n  export function login() { return true; }  \r\nexport const b = 2;\r\n', 'utf8');

    const root = fs.realpathSync(repo);
    const [citation] = validateAndHashCitations(
      [{ filePath: 'src/session.ts', startLine: 2, endLine: 2, symbol: 'login' }],
      root,
    );

    expect(citation.filePath).toBe('src/session.ts');
    expect(citation.absolutePath).toBeUndefined();
    expect(citation.fileSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(citation.spanSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(citation.spanSha256).not.toBe(citation.fileSha256);

    // Same span with LF and no leading/trailing horizontal whitespace yields identical spanSha256
    const file2 = path.join(repo, 'src', 'session2.ts');
    fs.writeFileSync(file2, 'other\nexport function login() { return true; }\nother2\n', 'utf8');
    const [citation2] = validateAndHashCitations(
      [{ filePath: 'src/session2.ts', startLine: 2, endLine: 2 }],
      root,
    );
    expect(citation2.spanSha256).toBe(citation.spanSha256);

    // Dynamic absolutePath derivation
    expect(deriveCitationAbsolutePath(citation, root)).toBe(fs.realpathSync(file));
  });
});

function makeCodebaseNode(citations: ReturnType<typeof validateAndHashCitations>, overrides: Partial<TreeNode> = {}): TreeNode {
  const now = '2026-12-06T00:00:00.000Z';
  return {
    id: 'n1',
    subjectId: 's1',
    parentId: null,
    childIds: [],
    question: 'How does auth work?',
    title: 'Auth flow',
    summary: 'Validates session tokens.',
    bodyMarkdown: 'Uses [[JWT]].',
    concepts: ['JWT'],
    grounding: 'codebase',
    status: 'ready',
    citations,
    verification: {
      status: 'verified',
      verifiedAt: now,
      notes: 'Checked auth.ts',
      changedFiles: [],
    },
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('staleness — Slice 1.4: live staleness & relocation', () => {
  it('stays verified on unrelated edits outside span, detects ±100-line relocation as verified, and marks span_modified or deleted as stale', () => {
    const base = makeTempDir('ce-stale-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'auth.ts');
    const initialLines = [
      'export const header = 1;',
      'export function verifyToken(tok: string) {',
      '  return tok.length > 0;',
      '}',
      'export const footer = 2;',
    ];
    fs.writeFileSync(file, initialLines.join('\n') + '\n', 'utf8');
    const root = fs.realpathSync(repo);

    const citations = validateAndHashCitations(
      [{ filePath: 'src/auth.ts', startLine: 2, endLine: 4 }],
      root,
    );
    const node = makeCodebaseNode(citations);

    // 1. Unrelated edit on line 5 (footer) -> span intact at lines 2..4 -> still verified!
    fs.writeFileSync(
      file,
      [initialLines[0], initialLines[1], initialLines[2], initialLines[3], 'export const footer = 999;'].join('\n') + '\n',
      'utf8',
    );
    const v1 = evaluateNodeStaleness(node, root);
    expect(v1.status).toBe('verified');
    expect(v1.changedFiles).toEqual([]);

    // 2. Insert 5 lines above -> shifted to lines 7..9 (within ±100) -> stays verified with relocated info!
    fs.writeFileSync(
      file,
      ['// a', '// b', '// c', '// d', '// e', ...initialLines].join('\n') + '\n',
      'utf8',
    );
    const v2 = evaluateNodeStaleness(node, root);
    expect(v2.status).toBe('verified');
    expect(v2.changedFiles).toEqual([
      { filePath: 'src/auth.ts', reason: 'relocated', relocatedStartLine: 7, relocatedEndLine: 9 },
    ]);

    // 3. Modify cited span itself -> stale with span_modified
    fs.writeFileSync(
      file,
      [
        initialLines[0],
        'export function verifyToken(tok: string) {',
        '  return tok.length > 10;',
        '}',
        initialLines[4],
      ].join('\n') + '\n',
      'utf8',
    );
    const v3 = evaluateNodeStaleness(node, root);
    expect(v3.status).toBe('stale');
    expect(v3.changedFiles).toEqual([{ filePath: 'src/auth.ts', reason: 'span_modified' }]);

    // 4. Delete cited file -> stale with deleted
    fs.unlinkSync(file);
    const v4 = evaluateNodeStaleness(node, root);
    expect(v4.status).toBe('stale');
    expect(v4.changedFiles).toEqual([{ filePath: 'src/auth.ts', reason: 'deleted' }]);
  });
});

describe('staleness — Slice 1.5: verification precedence', () => {
  it('skips disk checks for conceptual nodes and preserves discrepancy_found over verified/stale with changedFiles populated', () => {
    const base = makeTempDir('ce-prec-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'db.ts');
    fs.writeFileSync(file, 'export const db = 1;\n', 'utf8');
    const root = fs.realpathSync(repo);

    // Conceptual node with empty workspaceRoot stays conceptual
    const conceptualNode = makeCodebaseNode([], {
      grounding: 'conceptual',
      verification: {
        status: 'conceptual',
        verifiedAt: '2026-12-06T00:00:00.000Z',
        notes: 'Theory only',
        changedFiles: [],
      },
    });
    expect(evaluateNodeStaleness(conceptualNode, '').status).toBe('conceptual');

    // Discrepancy found remains discrepancy_found when files match OR when cited file changes
    const citations = validateAndHashCitations([{ filePath: 'src/db.ts', startLine: 1, endLine: 1 }], root);
    const discNode = makeCodebaseNode(citations, {
      verification: {
        status: 'discrepancy_found',
        verifiedAt: '2026-12-06T00:00:00.000Z',
        notes: 'Claim contradicted code',
        discrepancySummary: 'Uses pool size 5, not 10',
        changedFiles: [],
      },
    });

    const stillMatch = evaluateNodeStaleness(discNode, root);
    expect(stillMatch.status).toBe('discrepancy_found');
    expect(stillMatch.changedFiles).toEqual([]);

    fs.writeFileSync(file, 'export const db = 2;\n', 'utf8');
    const afterEdit = evaluateNodeStaleness(discNode, root);
    expect(afterEdit.status).toBe('discrepancy_found');
    expect(afterEdit.changedFiles).toEqual([{ filePath: 'src/db.ts', reason: 'span_modified' }]);
  });

  it('treats shifts larger than 100 lines as span_modified (stale)', () => {
    const base = makeTempDir('ce-shift-101-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'big.ts');
    fs.writeFileSync(file, 'export const target = 42;\n', 'utf8');
    const root = fs.realpathSync(repo);

    const citations = validateAndHashCitations([{ filePath: 'src/big.ts', startLine: 1, endLine: 1 }], root);
    const node = makeCodebaseNode(citations);

    const padding = Array.from({ length: 105 }, (_, i) => `// pad ${i}`).join('\n');
    fs.writeFileSync(file, `${padding}\nexport const target = 42;\n`, 'utf8');
    const res = evaluateNodeStaleness(node, root);
    expect(res.status).toBe('stale');
    expect(res.changedFiles).toEqual([{ filePath: 'src/big.ts', reason: 'span_modified' }]);
  });
});

describe('staleness — Slice 1.6: stat cache', () => {
  it('avoids re-reading unchanged files and invalidates when mtime/size change', () => {
    const base = makeTempDir('ce-statcache-');
    const repo = path.join(base, 'repo');
    fs.mkdirSync(path.join(repo, 'src'), { recursive: true });
    const file = path.join(repo, 'src', 'cached.ts');
    fs.writeFileSync(file, 'export const x = 1;\n', 'utf8');
    const root = fs.realpathSync(repo);

    const citations = validateAndHashCitations([{ filePath: 'src/cached.ts', startLine: 1, endLine: 1 }], root);
    const node = makeCodebaseNode(citations);
    const cache = createStatCache();

    evaluateNodeStaleness(node, root, cache);
    expect(cache.readCount).toBe(1);

    // Repeated poll without file change hits cache (readCount stays 1)
    evaluateNodeStaleness(node, root, cache);
    evaluateNodeStaleness(node, root, cache);
    expect(cache.readCount).toBe(1);

    // Modify file with different length -> size changes -> cache miss -> readCount becomes 2
    fs.writeFileSync(file, 'export const x = 123456;\n', 'utf8');
    const res = evaluateNodeStaleness(node, root, cache);
    expect(cache.readCount).toBe(2);
    expect(res.status).toBe('stale');
  });
});

describe('staleness — validateUserWorkspaceRoot', () => {
  it('canonicalizes valid directories and expands leading ~/', () => {
    const base = makeTempDir('ce-user-root-');
    const symlinkBase = path.join(base, 'repo-link');
    const actualRepo = path.join(base, 'repo');
    fs.mkdirSync(actualRepo, { recursive: true });
    fs.symlinkSync(actualRepo, symlinkBase);

    expect(validateUserWorkspaceRoot(`  ${symlinkBase}  `)).toBe(fs.realpathSync(actualRepo));

    const homeTemp = fs.mkdtempSync(path.join(os.homedir(), 'ce-home-test-'));
    try {
      const tildePath = `~/${path.basename(homeTemp)}`;
      expect(validateUserWorkspaceRoot(tildePath)).toBe(fs.realpathSync(homeTemp));
    } finally {
      fs.rmSync(homeTemp, { recursive: true, force: true });
    }
  });

  it('rejects empty paths, missing dirs, regular files, /, $HOME, system dirs, and hidden home dirs', () => {
    const base = makeTempDir('ce-user-root-bad-');
    const regularFile = path.join(base, 'file.txt');
    fs.writeFileSync(regularFile, 'hi\n', 'utf8');

    expect(() => validateUserWorkspaceRoot('')).toThrow(/required/i);
    expect(() => validateUserWorkspaceRoot('   ')).toThrow(/required/i);
    expect(() => validateUserWorkspaceRoot(path.join(base, 'does-not-exist'))).toThrow(/does not exist/i);
    expect(() => validateUserWorkspaceRoot(regularFile)).toThrow(/not a directory/i);
    expect(() => validateUserWorkspaceRoot('/')).toThrow();
    expect(() => validateUserWorkspaceRoot(os.homedir())).toThrow();
    expect(() => validateUserWorkspaceRoot('~')).toThrow();
    expect(() => validateUserWorkspaceRoot('/etc')).toThrow();
    expect(() => validateUserWorkspaceRoot('/tmp')).toThrow();

    if (fs.existsSync('/etc/ssh')) {
      expect(() => validateUserWorkspaceRoot('/etc/ssh')).toThrow();
    }

    const hiddenHomeDir = fs.mkdtempSync(path.join(os.homedir(), '.ce-dot-test-'));
    try {
      expect(() => validateUserWorkspaceRoot(hiddenHomeDir)).toThrow(/hidden/i);
    } finally {
      fs.rmSync(hiddenHomeDir, { recursive: true, force: true });
    }
  });
});
