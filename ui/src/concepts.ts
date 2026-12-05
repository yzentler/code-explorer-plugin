export type ConceptSegment =
  | { type: 'text'; text: string }
  | { type: 'concept'; label: string; exploredChildId: string | null };

export interface ChildLookupItem {
  id: string;
  title: string;
  question: string;
}

export function normalizeConceptLabel(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ');
}

export function parseConceptSegments(
  text: string,
  children: ChildLookupItem[],
): ConceptSegment[] {
  const childByNorm = new Map<string, string>();
  for (const child of children) {
    childByNorm.set(normalizeConceptLabel(child.title), child.id);
    childByNorm.set(normalizeConceptLabel(child.question), child.id);
  }

  const segments: ConceptSegment[] = [];
  const regex = /\[\[([^[\]\r\n]+)\]\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }
    const label = match[1].trim();
    const exploredChildId = childByNorm.get(normalizeConceptLabel(label)) ?? null;
    segments.push({ type: 'concept', label, exploredChildId });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return segments;
}

export function countWords(bodyMarkdown: string): number {
  const plain = bodyMarkdown.replace(/\[\[|\]\]/g, '').trim();
  if (!plain) return 0;
  return plain.split(/\s+/).length;
}
