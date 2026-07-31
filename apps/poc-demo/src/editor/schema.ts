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
    paragraph: { content: "text*", group: "block" },
    bullet_list: { content: "list_item+", group: "block" },
    ordered_list: { content: "list_item+", group: "block", attrs: { order: { default: 1, validate: "number" } } },
    list_item: { content: "paragraph block*", defining: true },
    // Top-level only, by convention (no command ever creates one anywhere
    // else). `group: "block"` also technically matches list_item's own
    // block* tail slot (the same slot a nested list occupies) — unreachable
    // today since only sinkListItem produces that shape, but worth knowing
    // if a future command ever touches that slot.
    heading: { content: "text*", group: "block", attrs: { level: { default: 1, validate: "number" } } },
    text: {},
  },
  marks: {
    strong: {},
    em: {},
  },
});
