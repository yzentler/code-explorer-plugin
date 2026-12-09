import type { ReactNode } from 'react';
import { parseConceptSegments } from '../concepts.js';
import type { Citation, TreeNode } from '../types.js';

export interface MarkdownBodyProps {
  markdown: string;
  childrenNodes: TreeNode[];
  citations?: Citation[];
  canGenerate: boolean;
  onJumpToNode: (nodeId: string) => void;
  onBranchConcept: (label: string) => void;
  onOpenCitation?: (citation: Citation) => void;
  onOpenCodeReference?: (reference: string) => void;
}

type Block =
  | { type: 'heading'; level: 1 | 2 | 3 | 4 | 5 | 6; text: string }
  | { type: 'code'; lang: string; code: string }
  | { type: 'ul'; items: string[] }
  | { type: 'ol'; items: string[] }
  | { type: 'blockquote'; lines: string[] }
  | { type: 'hr' }
  | { type: 'paragraph'; text: string };

function parseBlocks(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = line.match(/^```(\S*)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? '';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ type: 'code', lang, code: codeLines.join('\n') });
      continue;
    }

    // Heading
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length as 1 | 2 | 3 | 4 | 5 | 6;
      blocks.push({ type: 'heading', level, text: headingMatch[2].trim() });
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^\s*(?:---+|===+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    // Blockquote
    if (/^\s*>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        quoteLines.push(lines[i].replace(/^\s*>\s?/, ''));
        i += 1;
      }
      blocks.push({ type: 'blockquote', lines: quoteLines });
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ul', items });
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ''));
        i += 1;
      }
      blocks.push({ type: 'ol', items });
      continue;
    }

    // Paragraph (collect until blank line or block start)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i]) &&
      !/^#{1,6}\s+/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i]) &&
      !/^\s*(?:---+|===+|\*\*\*+|___+)\s*$/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ type: 'paragraph', text: paraLines.join('\n') });
  }

  return blocks;
}

const INLINE_RE = /(`[^`]+`|\*\*[^*]+\*\*|__[^_]+__|\*[^*\n]+\*|_[^_\n]+_|\[[^\]]+\]\([^)]+\))/g;

const FILE_REF_RE =
  /^([A-Za-z0-9_./ -]+\.[A-Za-z][A-Za-z0-9]{0,7})(?::(\d+)(?:-(\d+))?)?$/;

function resolveInlineCodeCitation(codeText: string, citations: Citation[]): Citation | null {
  const trimmed = codeText.trim();
  if (!trimmed) return null;

  // 1. Match explicit filePath[:start[-end]] against known citations
  const fileMatch = trimmed.match(FILE_REF_RE);
  if (fileMatch) {
    const refPath = fileMatch[1];
    const parsedStart = fileMatch[2] ? Number.parseInt(fileMatch[2], 10) : undefined;
    const parsedEnd = fileMatch[3] ? Number.parseInt(fileMatch[3], 10) : parsedStart;

    const exact = citations.find(
      (c) => c.filePath === refPath || c.filePath.endsWith(`/${refPath}`),
    );
    if (exact) {
      return parsedStart
        ? { ...exact, startLine: parsedStart, endLine: parsedEnd ?? parsedStart }
        : exact;
    }

    // Explicit path with directory separator or line numbers (avoid matching plain "foo.bar" expressions)
    if (refPath.includes('/') || parsedStart !== undefined) {
      return {
        filePath: refPath,
        startLine: parsedStart ?? 1,
        endLine: parsedEnd ?? parsedStart ?? 1,
        fileSha256: '',
        spanSha256: '',
      };
    }
  }

  // 2. Match cited function / symbol name (e.g. `verifySession()`, `syncEngine.processQueue()`)
  const cleanSymbol = trimmed.replace(/\(\)$/, '');
  const shortSymbol = cleanSymbol.includes('.') ? cleanSymbol.split('.').pop()! : cleanSymbol;
  const symMatch = citations.find((c) => {
    if (!c.symbol) return false;
    const cSym = c.symbol.replace(/\(\)$/, '');
    const cShort = cSym.includes('.') ? cSym.split('.').pop()! : cSym;
    return cSym === cleanSymbol || cShort === shortSymbol || cSym === shortSymbol;
  });
  return symMatch ?? null;
}

const FUNC_CALL_RE = /^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)*\(\)$/;
const KNOWN_FILE_EXT_RE =
  /^[A-Za-z0-9_./-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|java|kt|go|rs|rb|php|cs|cpp|c|h|hpp|swift|scala|sql|json|yaml|yml|toml|xml|html|css|scss|md|sh|bash|zsh|rules|env|gradle|properties)$/i;

function isResolvableCodeReference(codeText: string): boolean {
  const trimmed = codeText.trim();
  return FUNC_CALL_RE.test(trimmed) || KNOWN_FILE_EXT_RE.test(trimmed);
}

function renderInlineFormatting(
  text: string,
  keyPrefix: string,
  citations: Citation[],
  onOpenCitation?: (citation: Citation) => void,
  onOpenCodeReference?: (reference: string) => void,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let matchIdx = 0;

  for (const match of text.matchAll(INLINE_RE)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      nodes.push(<span key={`${keyPrefix}-t-${matchIdx}`}>{text.slice(lastIndex, idx)}</span>);
    }
    const token = match[0];
    const key = `${keyPrefix}-m-${matchIdx++}`;
    if (token.startsWith('`') && token.endsWith('`')) {
      const codeText = token.slice(1, -1);
      const matched = onOpenCitation ? resolveInlineCodeCitation(codeText, citations) : null;
      if (matched && onOpenCitation) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="ce-code-link"
            title={`View ${matched.filePath}:${matched.startLine}-${matched.endLine}`}
            onClick={() => onOpenCitation(matched)}
          >
            <code>{codeText}</code>
          </button>,
        );
      } else if (onOpenCodeReference && isResolvableCodeReference(codeText)) {
        nodes.push(
          <button
            key={key}
            type="button"
            className="ce-code-link"
            title={`Locate ${codeText} in workspace`}
            onClick={() => onOpenCodeReference(codeText)}
          >
            <code>{codeText}</code>
          </button>,
        );
      } else {
        nodes.push(<code key={key}>{codeText}</code>);
      }
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>);
    } else if (
      (token.startsWith('*') && token.endsWith('*')) ||
      (token.startsWith('_') && token.endsWith('_'))
    ) {
      nodes.push(<em key={key}>{token.slice(1, -1)}</em>);
    } else if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (linkMatch && /^https?:\/\//i.test(linkMatch[2])) {
        nodes.push(
          <a key={key} href={linkMatch[2]} target="_blank" rel="noreferrer">
            {linkMatch[1]}
          </a>,
        );
      } else {
        nodes.push(<span key={key}>{token}</span>);
      }
    }
    lastIndex = idx + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(<span key={`${keyPrefix}-tail`}>{text.slice(lastIndex)}</span>);
  }

  return nodes;
}

export function MarkdownBody({
  markdown,
  childrenNodes,
  citations = [],
  canGenerate,
  onJumpToNode,
  onBranchConcept,
  onOpenCitation,
  onOpenCodeReference,
}: MarkdownBodyProps) {
  const renderTextWithConcepts = (text: string, keyPrefix: string): ReactNode[] => {
    const segments = parseConceptSegments(text, childrenNodes);
    return segments.map((seg, sIdx) => {
      if (seg.type === 'text') {
        return (
          <span key={`${keyPrefix}-${sIdx}`}>
            {renderInlineFormatting(
              seg.text,
              `${keyPrefix}-${sIdx}`,
              citations,
              onOpenCitation,
              onOpenCodeReference,
            )}
          </span>
        );
      }
      if (seg.exploredChildId) {
        return (
          <button
            key={`${keyPrefix}-${sIdx}`}
            type="button"
            className="ce-pill is-explored"
            onClick={() => onJumpToNode(seg.exploredChildId!)}
          >
            {seg.label}
          </button>
        );
      }
      return (
        <button
          key={`${keyPrefix}-${sIdx}`}
          type="button"
          className="ce-pill is-unexplored"
          disabled={!canGenerate}
          onDoubleClick={() => canGenerate && onBranchConcept(seg.label)}
        >
          {seg.label}
        </button>
      );
    });
  };

  const blocks = parseBlocks(markdown);

  return (
    <>
      {blocks.map((block, bIdx) => {
        const key = `b-${bIdx}`;
        switch (block.type) {
          case 'heading': {
            const Tag = `h${block.level}` as const;
            return <Tag key={key}>{renderTextWithConcepts(block.text, key)}</Tag>;
          }
          case 'code':
            return (
              <pre key={key} className="ce-md-pre">
                <code className={block.lang ? `language-${block.lang}` : undefined}>
                  {block.code}
                </code>
              </pre>
            );
          case 'hr':
            return <hr key={key} className="ce-md-hr" />;
          case 'blockquote':
            return (
              <blockquote key={key} className="ce-md-quote">
                {block.lines.map((l, lIdx) => (
                  <p key={`${key}-${lIdx}`}>{renderTextWithConcepts(l, `${key}-${lIdx}`)}</p>
                ))}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key} className="ce-md-list">
                {block.items.map((item, iIdx) => (
                  <li key={`${key}-${iIdx}`}>{renderTextWithConcepts(item, `${key}-${iIdx}`)}</li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} className="ce-md-list">
                {block.items.map((item, iIdx) => (
                  <li key={`${key}-${iIdx}`}>{renderTextWithConcepts(item, `${key}-${iIdx}`)}</li>
                ))}
              </ol>
            );
          case 'paragraph':
            return <p key={key}>{renderTextWithConcepts(block.text, key)}</p>;
        }
      })}
    </>
  );
}
