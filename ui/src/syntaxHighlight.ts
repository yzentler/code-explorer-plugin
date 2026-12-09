export type SyntaxTokenKind = 'plain' | 'keyword' | 'string' | 'comment' | 'number' | 'type';

export interface SyntaxToken {
  kind: SyntaxTokenKind;
  text: string;
}

const HASH_COMMENT_EXTS = new Set(['py', 'sh', 'bash', 'zsh', 'yml', 'yaml', 'toml', 'rb', 'r', 'pl', 'dockerfile']);

const KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'boolean', 'break', 'case', 'catch', 'class', 'const',
  'continue', 'def', 'default', 'del', 'delete', 'do', 'elif', 'else', 'enum', 'except', 'export',
  'extends', 'false', 'final', 'finally', 'fn', 'for', 'from', 'func', 'function', 'go', 'if',
  'implements', 'import', 'in', 'instanceof', 'interface', 'is', 'lambda', 'let', 'match', 'new',
  'nil', 'none', 'None', 'null', 'package', 'pass', 'private', 'protected', 'pub', 'public',
  'raise', 'readonly', 'return', 'self', 'static', 'struct', 'super', 'switch', 'this', 'throw',
  'throws', 'true', 'True', 'False', 'try', 'type', 'typeof', 'undefined', 'using', 'val', 'var',
  'void', 'while', 'with', 'yield',
]);

function usesHashComments(filePath: string): boolean {
  const base = filePath.split('/').pop()?.toLowerCase() ?? '';
  if (base === 'dockerfile' || base === 'makefile') return true;
  const ext = base.includes('.') ? base.split('.').pop() ?? '' : '';
  return HASH_COMMENT_EXTS.has(ext);
}

export function tokenizeCodeLine(line: string, filePath = ''): SyntaxToken[] {
  if (!line) return [];
  const hashComment = usesHashComments(filePath);
  const tokens: SyntaxToken[] = [];
  let i = 0;

  const push = (kind: SyntaxTokenKind, text: string) => {
    if (!text) return;
    const prev = tokens[tokens.length - 1];
    if (prev && prev.kind === kind) {
      prev.text += text;
    } else {
      tokens.push({ kind, text });
    }
  };

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    // Line comments: // or # (for hash-comment languages)
    if ((ch === '/' && next === '/') || (hashComment && ch === '#')) {
      push('comment', line.slice(i));
      break;
    }

    // Inline block comment /* ... */
    if (ch === '/' && next === '*') {
      const end = line.indexOf('*/', i + 2);
      const stop = end === -1 ? line.length : end + 2;
      push('comment', line.slice(i, stop));
      i = stop;
      continue;
    }

    // String literals: "...", '...', `...`
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === quote) {
          j += 1;
          break;
        }
        j += 1;
      }
      push('string', line.slice(i, j));
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]))) {
      let j = i + 1;
      while (j < line.length && /[0-9a-fA-FxX._]/.test(line[j])) j += 1;
      push('number', line.slice(i, j));
      i = j;
      continue;
    }

    // Identifiers / keywords / PascalCase types
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < line.length && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      if (KEYWORDS.has(word)) {
        push('keyword', word);
      } else if (/^[A-Z][A-Za-z0-9_]*$/.test(word) && word.length > 1) {
        push('type', word);
      } else {
        push('plain', word);
      }
      i = j;
      continue;
    }

    push('plain', ch);
    i += 1;
  }

  return tokens;
}
