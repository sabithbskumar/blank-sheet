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
    // Page setup lives on the doc node so it travels with the document
    // through undo/redo and the debug JSON round-trip for free, the same
    // way any other node attr does — no separate persistence mechanism
    // needed. Defaults reproduce today's hardcoded PAGE_STYLE exactly
    // (apps/poc-demo/src/fixture.ts) so every existing doc/recorder dump,
    // none of which carry these attrs, gets identical geometry via
    // ProseMirror's own default-filling.
    doc: {
      content: "block+",
      attrs: {
        pageSize: { default: "a4", validate: "string" },
        orientation: { default: "portrait", validate: "string" },
        margin: { default: { top: 72, right: 72, bottom: 72, left: 72 } },
        footerText: { default: "", validate: "string" },
      },
    },
    // lineHeight is a spacing multiplier (1 = single, matching today's
    // exact geometry) — present on both paragraph and heading with
    // identical meaning, which is what lets list items (whose leading
    // child is literally this same paragraph type) and the layout engine
    // (layout.ts's emitParagraph) both support it for free, with no
    // list- or heading-specific code. `align` ("left"/"center"/"right"/
    // "justify") follows the same present-on-both convention for the same
    // reason.
    paragraph: {
      content: "text*",
      group: "block",
      attrs: {
        lineHeight: { default: 1, validate: "number" },
        align: { default: "left", validate: "string" },
        // Ruler-driven indentation, points, additive on top of list-nesting
        // depth's own fixed indent. indentFirstLine is a DELTA from
        // indentLeft applying to line 1 only (negative = hanging indent) —
        // see doc-core's emitParagraph for how these three combine.
        indentLeft: { default: 0, validate: "number" },
        indentFirstLine: { default: 0, validate: "number" },
        indentRight: { default: 0, validate: "number" },
        // Ruler-placed tab stops, points from the page's own physical left
        // edge (the same coordinate space the ruler's own ticks and
        // originX/originXAtDepth use — NOT offset further by margin.left),
        // sorted ascending.
        // A literal Tab character advances to the first one past the
        // cursor, or the 36pt default interval if none/past the last one.
        tabStops: { default: [] },
      },
    },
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
      attrs: {
        level: { default: 1, validate: "number" },
        lineHeight: { default: 1, validate: "number" },
        align: { default: "left", validate: "string" },
        indentLeft: { default: 0, validate: "number" },
        indentFirstLine: { default: 0, validate: "number" },
        indentRight: { default: 0, validate: "number" },
        tabStops: { default: [] },
      },
    },
    // table_cell's content is "paragraph+" (not just "paragraph") so Enter
    // inside a cell can add a line within it via the ordinary generic
    // splitParagraph fallback in input.ts, the same way list_item's tail
    // allows further block content — just narrowed to paragraphs only,
    // since nested lists/headings/tables inside a cell are out of scope for
    // this pass. `colWidths` is null until the user drags a column
    // boundary — null means "auto equal division" (layout.ts falls back to
    // splitting the available width evenly); once set, it's an array of
    // per-column OUTER widths in points (border-to-border, including each
    // cell's own padding), one entry per column, summing to the table's
    // total content width. Resizing only ever trades width between two
    // adjacent columns, so that sum never needs to change after the fact.
    table: { content: "table_row+", group: "block", attrs: { colWidths: { default: null } } },
    // "table_cell*" (not "table_cell+"): a row can end up with ZERO real
    // cells of its own once every one of its grid columns is covered by a
    // rowspan cell that started in an earlier row — the same shape a plain
    // HTML `<tr>` allows. `computeTableGrid` (tableUtil.ts / doc-core's
    // layout.ts) is what reconstructs each row's actual grid columns from
    // this, skipping positions covered by an earlier row's rowspan.
    table_row: { content: "table_cell*" },
    // `colspan`/`rowspan` (both default 1) are how a merged cell claims more
    // than one grid slot — see the mergeCells/splitCell commands in state.ts
    // and computeTableGrid in tableUtil.ts for how they're interpreted.
    table_cell: { content: "paragraph+", defining: true, attrs: { colspan: { default: 1 }, rowspan: { default: 1 } } },
    // Leaf block nodes (no `content` spec — schema-empty, so ProseMirror
    // treats them as atoms automatically). All three are "dead ends" for a
    // cursor the same way `table` is, so `ensureParagraphAroundDeadEndBlocks`
    // in state.ts covers them too — see its own comment.
    horizontal_rule: { group: "block" },
    page_break: { group: "block" },
    // Block-level only (own line, like horizontal_rule) — not inline/
    // text-wrapping, a deliberate v1 scope cut (paragraph content is
    // "text*", no other inline node exists). `src` is a base64 data: URI,
    // never a blob: URL — it has to survive JSON.stringify(doc.toJSON())
    // (Save, undo/redo history, the debug recorder dump) with zero extra
    // persistence machinery, the same way every other attr already does.
    // widthPt/heightPt are the DISPLAYED size (computed once at insert
    // time, clamped to fit the page's content width); naturalWidthPx/
    // naturalHeightPx are the intrinsic size, kept for a future resize
    // feature's aspect-ratio math — not read by layout itself.
    image: {
      group: "block",
      attrs: {
        src: { default: "" },
        mimeType: { default: "image/png" },
        widthPt: { default: 0 },
        heightPt: { default: 0 },
        naturalWidthPx: { default: 0 },
        naturalHeightPx: { default: 0 },
      },
    },
    text: {},
  },
  marks: {
    strong: {},
    em: {},
    // `size` is null when created without an explicit value (never happens
    // in practice — every real `.create()` call passes one), points.
    // Default mark exclusion (a mark type excludes other marks of its own
    // name) makes tr.addMark/addStoredMark automatically replace an old
    // fontSize mark with a new one in the same range — no manual "remove
    // the old mark first" step needed anywhere.
    fontSize: { attrs: { size: { default: null } } },
    underline: {},
    strike: {},
    // `color` is a 6-digit lowercase hex string (e.g. "#ff0000"), the exact
    // shape `<input type="color">` produces/accepts — null means "inherit
    // the document's default text color" rather than any particular color,
    // same "null = inherit" convention as fontSize's `size`.
    color: { attrs: { color: { default: null } } },
    // `family` is one of fixture.ts's FontOption ids (e.g. "source-serif-4")
    // — an indirection, not a raw font-family string, since doc-core needs
    // an already-loaded FontSet (four real font files) to render one, not
    // just a CSS-style family name. null means "inherit the document's
    // default font", same "null = inherit" convention as fontSize/color.
    fontFamily: { attrs: { family: { default: null } } },
    // Mutually exclusive with each other (never both at once) — `excludes`
    // lists every mark name this one excludes from co-applying to the same
    // range, defaulting to just its own name; naming the other one here too
    // makes `tr.addMark`/`addStoredMark` automatically drop an existing
    // subscript mark when superscript is applied (and vice versa), no
    // manual "clear the other one first" step needed anywhere that sets it.
    superscript: { excludes: "superscript subscript" },
    subscript: { excludes: "superscript subscript" },
    // Same mutual-exclusion convention as superscript/subscript — Word's
    // own Font dialog treats "Small caps" and "All caps" as alternatives,
    // never both applied to the same run.
    allCaps: { excludes: "allCaps smallCaps" },
    smallCaps: { excludes: "allCaps smallCaps" },
  },
});
