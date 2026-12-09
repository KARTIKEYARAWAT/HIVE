import type { SourceEdit, TextPoint } from "./types.js";

function advancePoint(start: TextPoint, text: string, from: number, to: number): TextPoint {
  let row = start.row;
  let column = start.column;

  for (let i = from; i < to; i += 1) {
    if (text.charCodeAt(i) === 10 /* \n */) {
      row += 1;
      column = 0;
    } else {
      column += 1;
    }
  }

  return { row, column };
}

/**
 * Computes a single-span Tree-sitter SourceEdit between two strings.
 * Returns null if the strings are identical.
 */
export function computeSourceEdit(previousText: string, nextText: string): SourceEdit | null {
  if (previousText === nextText) {
    return null;
  }

  const minLen = Math.min(previousText.length, nextText.length);
  let prefixLen = 0;
  while (prefixLen < minLen && previousText.charCodeAt(prefixLen) === nextText.charCodeAt(prefixLen)) {
    prefixLen += 1;
  }

  let oldSuffixStart = previousText.length;
  let newSuffixStart = nextText.length;
  while (
    oldSuffixStart > prefixLen &&
    newSuffixStart > prefixLen &&
    previousText.charCodeAt(oldSuffixStart - 1) === nextText.charCodeAt(newSuffixStart - 1)
  ) {
    oldSuffixStart -= 1;
    newSuffixStart -= 1;
  }

  const startPosition = advancePoint({ row: 0, column: 0 }, previousText, 0, prefixLen);
  const oldEndPosition = advancePoint(startPosition, previousText, prefixLen, oldSuffixStart);
  const newEndPosition = advancePoint(startPosition, nextText, prefixLen, newSuffixStart);

  return {
    startIndex: prefixLen,
    oldEndIndex: oldSuffixStart,
    newEndIndex: newSuffixStart,
    startPosition,
    oldEndPosition,
    newEndPosition,
  };
}
