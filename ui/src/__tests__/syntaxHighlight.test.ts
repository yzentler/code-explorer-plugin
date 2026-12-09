import { describe, expect, it } from 'vitest';
import { tokenizeCodeLine } from '../syntaxHighlight.js';

describe('tokenizeCodeLine', () => {
  it('tokenizes keywords, strings, numbers, and line comments while preserving exact text', () => {
    const line = 'const count = 42; // answer "ok"';
    const tokens = tokenizeCodeLine(line, 'src/app.ts');

    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'const')).toBe(true);
    expect(tokens.some((t) => t.kind === 'number' && t.text === '42')).toBe(true);
    expect(tokens.some((t) => t.kind === 'comment' && t.text === '// answer "ok"')).toBe(true);
  });

  it('tokenizes Python # comments and string literals', () => {
    const line = 'def greet(name): return "hello" # comment';
    const tokens = tokenizeCodeLine(line, 'main.py');

    expect(tokens.map((t) => t.text).join('')).toBe(line);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'def')).toBe(true);
    expect(tokens.some((t) => t.kind === 'keyword' && t.text === 'return')).toBe(true);
    expect(tokens.some((t) => t.kind === 'string' && t.text === '"hello"')).toBe(true);
    expect(tokens.some((t) => t.kind === 'comment' && t.text === '# comment')).toBe(true);
  });
});
