import type { Node as PMNode } from "prosemirror-model";
import { schema } from "./schema.js";

/** One heading in the document — `pos` is the heading node's own position, same convention `TocEntry` consumers use to seed a TextSelection (content starts at `pos + 1`, matching `findMatches`'s `blockStart`). */
export interface TocEntry {
  level: number;
  text: string;
  pos: number;
}

/**
 * Every heading in the document, in document order — the outline shown in
 * the table-of-contents sidebar. Headings are top-level-only by convention
 * (see schema.ts), but this walks the whole tree rather than assuming that,
 * the same defensive approach `findMatches` takes for textblocks.
 */
export function buildToc(doc: PMNode): TocEntry[] {
  const entries: TocEntry[] = [];
  doc.descendants((node, pos) => {
    if (node.type === schema.nodes["heading"]) {
      entries.push({ level: node.attrs["level"] as number, text: node.textContent, pos });
      return false; // a heading has no heading descendants of its own
    }
    return true;
  });
  return entries;
}
