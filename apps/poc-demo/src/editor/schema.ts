import { Schema } from "prosemirror-model";

// Paragraphs of text with bold/italic marks, plus nested bullet/ordered
// lists. list_item's content is always exactly one leading paragraph (the
// item's own text) optionally followed by further block-group content —
// i.e. nested lists — matching prosemirror-schema-list's own documented
// convention for combining with a custom schema. `defining: true` on
// list_item matches prosemirror-schema-list's own reference spec (affects
// paste/replace boundary behavior, worth matching exactly since this
// project has custom clipboard code in editor/clipboard.ts).
export const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    // lineHeight is a spacing multiplier (1 = single, matching today's
    // exact geometry) — present on both paragraph and heading with
    // identical meaning, which is what lets list items (whose leading
    // child is literally this same paragraph type) and the layout engine
    // (layout.ts's emitParagraph) both support it for free, with no
    // list- or heading-specific code.
    paragraph: { content: "text*", group: "block", attrs: { lineHeight: { default: 1, validate: "number" } } },
    bullet_list: { content: "list_item+", group: "block" },
    ordered_list: { content: "list_item+", group: "block", attrs: { order: { default: 1, validate: "number" } } },
    list_item: { content: "paragraph block*", defining: true },
    // Top-level only, by convention (no command ever creates one anywhere
    // else). `group: "block"` also technically matches list_item's own
    // block* tail slot (the same slot a nested list occupies) — unreachable
    // today since only sinkListItem produces that shape, but worth knowing
    // if a future command ever touches that slot.
    heading: {
      content: "text*",
      group: "block",
      attrs: { level: { default: 1, validate: "number" }, lineHeight: { default: 1, validate: "number" } },
    },
    // Minimal table support: fixed equal-width columns (no per-column width
    // attr — nothing stores/resizes them yet), no rectangular multi-cell
    // selection. table_cell's content is "paragraph+" (not just
    // "paragraph") so Enter inside a cell can add a line within it via the
    // ordinary generic splitParagraph fallback in input.ts, the same way
    // list_item's tail allows further block content — just narrowed to
    // paragraphs only, since nested lists/headings/tables inside a cell are
    // out of scope for this pass.
    table: { content: "table_row+", group: "block" },
    table_row: { content: "table_cell+" },
    table_cell: { content: "paragraph+", defining: true },
    text: {},
  },
  marks: {
    strong: {},
    em: {},
  },
});
