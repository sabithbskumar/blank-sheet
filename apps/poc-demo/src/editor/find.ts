import type { Node as PMNode } from "prosemirror-model";

/** A found occurrence's document position range — half-open, same convention as everywhere else in this codebase (paragraphRangeAt, wordRangeAt). */
export interface TextMatch {
  from: number;
  to: number;
}

/**
 * Every case-insensitive occurrence of `query` within the document's own
 * textblocks (paragraph, heading, and — since `descendants` walks the whole
 * tree — a list item's or table cell's own paragraph too, no list/table-
 * specific code needed, same convention as align/lineHeight). A match never
 * crosses a block boundary: two adjacent blocks' text is never treated as
 * contiguous, matching how real word processors search. Returned in
 * document order, since `descendants` visits nodes in that order already.
 *
 * Case-folding via `toLowerCase()` is a stated simplification — no
 * accent-insensitive or locale-aware matching, and a case-fold that changes
 * a string's length (rare, e.g. Turkish dotless i) would misalign offsets;
 * out of scope for a find bar, not worth the complexity.
 */
export function findMatches(doc: PMNode, query: string): TextMatch[] {
  if (!query) return [];
  const needle = query.toLowerCase();
  const matches: TextMatch[] = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textContent.toLowerCase();
    const blockStart = pos + 1; // pos is the textblock's OWN position; its content starts one past that, same as $pos.start().
    let idx = text.indexOf(needle);
    while (idx !== -1) {
      matches.push({ from: blockStart + idx, to: blockStart + idx + query.length });
      idx = text.indexOf(needle, idx + 1);
    }
    return false; // a textblock has no textblock descendants of its own — nothing further to walk into
  });
  return matches;
}
