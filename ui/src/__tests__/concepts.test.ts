import { describe, expect, it } from 'vitest';
import { countWords, parseConceptSegments } from '../concepts.js';

describe('concepts — Slice 4.1: [[Concept]] pill parsing & word count', () => {
  it('tokenizes [[Concept]] markers and classifies explored (green) vs unexplored (purple) child concepts', () => {
    const body = 'Cloud Firestore uses [[NoSQL Document Database]] and [[Vector Search]] together.';
    const children = [
      { id: 'c1', title: 'vector search', question: 'Vector Search' },
    ];

    const segments = parseConceptSegments(body, children);
    expect(segments).toEqual([
      { type: 'text', text: 'Cloud Firestore uses ' },
      { type: 'concept', label: 'NoSQL Document Database', exploredChildId: null },
      { type: 'text', text: ' and ' },
      { type: 'concept', label: 'Vector Search', exploredChildId: 'c1' },
      { type: 'text', text: ' together.' },
    ]);
  });

  it('computes clean word count stripping [[ ]] brackets', () => {
    expect(countWords('Uses [[JWT Tokens]] for auth.')).toBe(5);
    expect(countWords('')).toBe(0);
  });
});
