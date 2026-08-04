# blank-sheet: architecture

What the system is made of and how data flows through it. For *why* it's
built this way, see [DECISIONS.md](./DECISIONS.md) — this document is the
structural map; that one is the rationale.

## The one-sentence version

A ProseMirror document (data model only — no `prosemirror-view`) is laid out
once per render into a flat, renderer-agnostic `DisplayList`, which an
on-screen `<canvas>` pipeline and a PDF-export pipeline both paint from
identically, while all keyboard/mouse input is hand-translated into
ProseMirror transactions against a hidden, invisible `<textarea>`.

## Packages

```
packages/doc-core/   — layout engine + font/shaping + display-list types. No DOM, no ProseMirror schema knowledge beyond Node/Schema shape.
apps/poc-demo/       — the actual editor app: schema, input handling, rendering, PDF export, e2e tests.
```

`doc-core` depends on `prosemirror-model` (for `Node`/`Schema` types it walks
over) but not on any concrete schema — it detects bold/italic by mark *name*
convention (`"strong"`/`"em"`), not by importing the app's schema module, so
it stays reusable across any schema that follows that convention.

## Data flow, end to end

```
 keyboard / mouse / clipboard event
        │
        ▼
editor/input.ts, main.ts   (translate raw input into intent)
        │
        ▼
editor/state.ts            (build a ProseMirror Transaction)
        │
        ▼
EditorState.apply(tr)       (ProseMirror's own reducer; runs the
        │                    ensureTrailingParagraphAfterTable
        │                    appendTransaction plugin too)
        ▼
layoutDocument(doc, bodyFontSet, pageStyle, cache,
      familyFontSets, fallbackFontSets)
        │                    (doc-core/layout.ts — pure function of
        │                     the doc + up to three font "tiers" +
        │                     page style + cache, see below)
        ▼
      DisplayList            (flat, per-page paint items — the sole
        │                     interface layout hands to rendering)
        ├──────────────┬───────────────────────┐
        ▼              ▼                        ▼
 canvasRenderer.ts  pdfRenderer.ts        hitTest.ts / caretGeometry.ts
 (pageScheduler.ts   (renderToPdf,         (mouse→doc-position,
  drives on-screen    export button)        doc-position→caret pixel
  progressive paint)                        rect — also consumed by
                                             main.ts's selection logic)
```

**Font resolution is three-tiered**, all folded into one `Record<string, LoadedFont>` (`fontsRecord()` in `main.ts`) that both renderers key into purely by `fontId` string — neither renderer nor `pageScheduler.ts`'s repaint-diff needs to know which tier a glyph came from:

1. **`bodyFontSet`** — the document's default family (`fixture.ts`'s `FONT_OPTIONS[0]`), used for any run without an explicit `fontFamily` mark.
2. **`familyFontSets`** (`FamilyFontSets`, `Record<string, FontSet>`) — every other selectable family, resolved per-run when a `fontFamily` mark is present; falls back to `bodyFontSet` if the mark names a family not in this map.
3. **`fallbackFontSets`** (`FontSet[]`, ordered) — tried per missing-glyph span, not per selection: a bundled Noto Sans tier (always loaded) plus an optional second tier loaded from a user-uploaded font file (in-memory only, never persisted). See `shapeParagraph`'s fallback splicing below.

Layout runs on every dispatched transaction (`main.ts`'s `render()`), fresh
from the current `editorState.doc` — there is no incremental/diffed layout
step. What makes this affordable is aggressive caching *inside*
`layoutDocument` (below), not skipping the call.

## `doc-core/layout.ts`: the layout engine

`layoutDocument(doc, fontSet, pageStyle, cache, familyFontSets,
fallbackFontSets) → DisplayList` walks the ProseMirror doc tree once, top
to bottom, maintaining a running `cursorY` (current vertical position on
the current page) and a `pages` array it pushes completed
`PageDisplayList`s onto (`flushPage()`).

- **`layoutBlockChildren`** walks any block-group parent's children
  (`doc` itself, or — via `startIndex: 1` — a `list_item`'s tail after its
  leading paragraph), dispatching to `emitParagraph`, `layoutList`, or
  `layoutTable` by node type.
- **`emitParagraph`** shapes and paginates one paragraph/heading. Two
  modes: normal (pushes real `GlyphRunItem`s, advances the shared
  `cursorY`, and makes its own per-line page-break decision) and
  `measureOnly` (used by table layout's first pass — computes height only,
  pushes nothing, no `cursorY` side effects).
- **`layoutList`** walks a bullet/ordered list's items, tracking a
  per-list-instance counter (nested lists never share or compound it),
  emitting each item's leading paragraph plus a marker glyph run, then
  recursing into any further block content via `layoutBlockChildren`.
- **`layoutTable`** — see below, its own subsection; the most involved part
  of the file.
- A second pass after the main loop emits the **footer** (once
  `pages.length` is known, needed for the `{pages}` token) as a distinct
  `FooterGlyphRunItem` `DisplayItem` variant — deliberately not the same
  type as `GlyphRunItem`, so `hitTest.ts`/`caretGeometry.ts`'s strict
  `type === "glyphs"` filters make it structurally impossible for a footer
  run to leak into hit-testing or caret placement. Lives inside the
  existing bottom margin whenever it's generous enough to hold it, so
  enabling a footer on a document with default margins reflows nothing.

### Per-run style attributes

Every mark/attr that affects shaping or paint threads through the same
pipeline stage-by-stage: `StyleRun` (one maximal run of uniform styling,
built by `splitIntoStyleRuns`) → `ParagraphGlyph` (post-shaping) →
`LineGlyph` (post-line-break) → `CachedSubRun` (post-cache, one sub-run per
line per font/size/decoration boundary) → `GlyphRunItem` (final paint item).
`buildCachedLines` splits a line into sub-runs at any change in `fontId`,
`fontSizePt`, `underline`, `strike`, `color`, or `baselineShiftPt` — so a
line mixing fonts, sizes, or colors becomes multiple `GlyphRunItem`s
automatically, with zero renderer-side special-casing.

- **Bold/italic** pick a `LoadedFont` variant at shape time (`pickFont`);
  everything else below is resolved separately and carried through as
  plain data.
- **`fontSize`** (mark) — resolved per run (falls back to the block's own
  nominal size); `lineMetricsFor` widens a *line's* rendered height to fit
  its tallest run (shared baseline, taller line box) rather than using the
  block's flat nominal size, the same way a bigger inline element grows a
  CSS line box. `emitParagraph` and the oversized-row table fallback both
  go through this.
- **`color`** (mark, 6-digit hex or `null` = inherit) and **`underline`/
  `strike`** (marks, no attrs) are carried through unmodified from
  `StyleRun` to `GlyphRunItem` — they don't affect font selection, just
  paint-time fields both `canvasRenderer.ts` and `pdfRenderer.ts` read
  directly (a decoration line drawn at a `fontSizePt`-relative offset/
  thickness ratio, since `LoadedFont` doesn't expose real underline-
  position font metrics).
- **`fontFamily`** (mark, an id into `familyFontSets`) resolves to a
  `FontSet` at shape time via a `resolveFontSet` closure, same tier
  described above.
- **`superscript`/`subscript`** (mutually exclusive marks) shrink a run to
  `SCRIPT_SIZE_RATIO` (70%) of its resolved size and shift it off the
  line's shared `originY` via `baselineShiftPt` — the line's own height
  still comes from its largest *unscripted* run.
- **`allCaps`/`smallCaps`** (mutually exclusive marks) are resolved
  *before* shaping, not at paint time: the run's text is uppercased prior
  to the `shapeText` call (so ligatures reshape correctly instead of just
  being scaled), and for `smallCaps` specifically, each glyph whose
  *original* character was lowercase renders at `SMALL_CAPS_RATIO` (75%)
  of the run's size while already-uppercase/digits/punctuation stay full
  size — real small-caps typography, not a uniform shrink.

### Indentation and tab stops

`indentLeftOf`/`indentFirstLineOf`/`indentRightOf`/`tabStopsOf(node)`
mirror `alignOf`'s "read this node's attr" shape. In `emitParagraph`,
`indentLeft`/`indentRight` subtract from `widthAtDepth`/add to
`originXAtDepth` alongside list-nesting's own `INDENT_PT * depth` (table
cells are excluded — the `override` path used by `layoutTable` never
applies indent). `indentFirstLine` is a pure rendering *offset* for line 1
(added to `lineOriginX` only when `lineIndex === 0`) but the wrap engine
also gets a separate `firstLineWidthPt` (narrower when `indentFirstLine` is
positive, floored at `MIN_FIRST_LINE_WIDTH_PT`) — without this, line 1
would wrap as if the full body width were available and only get shifted
right after the fact, which can push an already-maximum-width line past
the page edge.

A literal tab character has no font-provided advance worth using:
`layoutParagraphLines` recomputes its advance as a jump to
`nextTabStop(cursorX, tabStopsRelativePt, DEFAULT_TAB_STOP_PT)` (36pt
default interval, or the paragraph's own ruler-placed stops, converted
from absolute page-left-relative points to paragraph-relative before the
wrap loop runs). The synthetic tab glyph carries a real
`x`/`advance`/`cluster` (`PositionedGlyph.isTab`) for hit-testing/caret
math, but both renderers skip painting it.

### Line-wrapping: cluster-atomic, not glyph-atomic

`layoutParagraphLines` groups `glyphs` into cluster-runs (glyphs sharing
one HarfBuzz `cluster` value — always contiguous in an LTR-shaped buffer)
*before* the greedy wrap loop, and treats each cluster-run as one
indivisible unit for both the break-opportunity check and the overflow/
forced-wrap decision. This matters once a script has multi-glyph
graphemes (a Malayalam consonant plus its reordering dependent vowel
sign, or a consonant+virama+ZWJ chillu formation): processing glyph-by-
glyph let either the soft break or the hard "no legal break, forced"
overflow wrap land strictly *inside* one grapheme, visually splitting a
single character across two lines. `applyJustify`/`charStart`/`charEnd`
computation are unaffected — they already worked off character offsets,
not glyph counts.

### Automatic per-glyph font fallback

`shapeParagraph` walks each run's HarfBuzz-shaped output looking for
`.notdef` glyphs (glyph id `0` — the standard "this font has no coverage"
signal), grouped into cluster-runs the same way the line-wrapper does
(critical: a font with zero understanding of a script can still assign a
real, non-`.notdef` glyph id to a lone invisible format character like ZWJ
inside an otherwise-uncovered grapheme — classifying by glyph instead of
by whole cluster would wrongly split it off and orphan the rest). A
contiguous run of missing clusters gets re-shaped, as one substring
(preserving fallback-side kerning), against `fallbackFontSets` in order —
the first tier that fully covers the substring wins; if none do, the last
tier's (still partly `.notdef`) result is kept. The substring's exact text
boundaries come from the *next* cluster-run's own cluster value (or the
run's text length), never from arithmetic on clusters inside the missing
span, since a shared cluster value can legitimately span more than one
source character. Each spliced-in glyph carries whichever font actually
shaped it (`fontId`, own `unitsPerEm`-derived scale) — nothing downstream
needs to know a fallback happened at all.

### Caching: `LayoutCache`

`WeakMap<PMNode, CachedParagraph>`, keyed by the paragraph/heading node's
own object reference. ProseMirror reuses node references for subtrees a
transaction didn't touch, so an untouched paragraph anywhere in the
document is a free reference-equality cache hit on every keystroke
elsewhere — no content hashing needed. `CachedParagraph` stores
`{ depth, width, align, tabStops, firstLineWidth, lines }`; all of these
are part of the effective key (checked on lookup, not just the WeakMap
key) because:

- **depth** — `sinkListItem`/`liftListItem` (Tab/Shift+Tab) re-parent a
  list item's paragraph by reference at a new nesting depth without
  changing its identity, so depth alone isn't implied by the reference.
- **width** — a table cell's column width can change (Add/Delete Column)
  without depth, font, or page content width changing, and an untouched
  cell keeps its paragraph's exact reference across the table rebuild.
- **align/tabStops/firstLineWidth** — toolbar/ruler commands that change
  these set a node attr, which changes the paragraph node's reference too
  *for that paragraph* — but they still need to be part of the checked key
  (not just relied on for cache-busting) since they feed the cached glyph
  positions directly (justify's redistributed x positions, tab jump
  targets) rather than being a pure per-render offset.

The whole cache is invalidated wholesale (fresh `WeakMap`) whenever the
body font set, any `familyFontSets`/`fallbackFontSets` entry, or the page
content width changes, tracked via a `generation` string (built from every
loaded `FontSet`'s own font-id tuple, joined) stamped onto the cache and
compared at the top of `layoutDocument` — this is also what makes
uploading a new custom fallback font immediately re-shape any paragraph
that had a `.notdef` glyph, without needing a manual cache-clear call.

Within a cache hit, positions are still cheap to rebuild: `CachedLine`
glyph arrays store `clusterOffset` (relative to the paragraph's own text)
rather than absolute document positions, so a cache hit's *positions*
(`originY`, `docPosStart`) can be recomputed in O(lines) without touching
the O(glyphs) cached glyph arrays at all — this is what makes an edit
anywhere in a long document cheap for every *other* paragraph, not just
ones whose shape didn't change.

### Table layout: two-pass, row-major

`layoutTable` makes exactly one pagination decision per **row group** — a
plain row is its own group, but a row containing a `rowspan > 1` cell
paginates as one atomic group spanning all the rows it covers, so a merged
cell is never split by a page break mid-span. Rows/groups never split
mid-row otherwise, with one fallback (below) for a row too tall for any
single page.

A table's *logical* grid (as opposed to its raw row/cell children, which
don't line up 1:1 with grid columns once any cell has `colspan`/`rowspan`
> 1) is reconstructed once by `computeTableGrid`/`placementAt`
(`tableUtil.ts` in the app, a schema-agnostic equivalent in `doc-core` for
layout's own use) — every table command (add/delete row/column, Tab
navigation, `CellSelection`'s `map`/`content`/`replace`) and the layout
engine key off this grid instead of assuming a naive child-index-to-column
mapping. Table borders are drawn per real cell (each cell independently
draws its own 4-sided outline) rather than a shared-edge-with-lookahead
scheme — simpler, and what makes a merged cell render with no interior
line for free.

`CellSelection` (`editor/cellSelection.ts`) is a real `prosemirror-state`
`Selection` subclass for a rectangular block of cells (drag-select),
normalized to grid coordinates via the same `computeTableGrid`; its own
`content()`/`replace()` make Backspace/Delete/Cut/Copy/Paste all route
correctly through it automatically, with no special-casing at each call
site.

1. **Measure pass**: every cell in every row is shaped at its own column's
   width via `emitParagraph(..., measureOnly: true)` (populates the shape
   cache, pushes nothing), recording each row's height (`max` of its cells'
   heights) up front — needed not just for that row's own fit decision but
   to look one row *ahead*, so a row's bottom border can be drawn whenever
   the *next* row lands on a different page (otherwise every page but the
   table's last would render visually unclosed at the bottom).
2. **Emit pass**: re-walks the same rows, re-calling `emitParagraph` for
   the same nodes/width (a cache hit from pass 1, effectively free) to
   actually push glyph/rect items, using the row heights already computed.

Column widths come from `resolveColWidths(table, colCount, widthAtDepth)`:
reads `table.attrs.colWidths` (an explicit per-column array, in points,
set once a column boundary has been dragged) or falls back to an equal
split when `null` or length-mismatched. `cumulativeOffsets` turns that into
an x-offset array reused for cell x-positions and grid-line separators.

**`emitOversizedRow`** — the fallback for a single row taller than a full
page (its own measured height exceeds `contentHeight`). Flattens every
cell's paragraphs into one linear stream of `{ line, metrics, gapAfterPt }`
entries, then packs them across as many page-segments as needed:

- Reuses whatever room is left on the *current* page for the row's first
  segment (only force-flushing first if there isn't room for even one
  line there) — a row's own overflow doesn't need to waste a page's worth
  of already-available space just because it isn't the first row on that
  page.
- Each segment's step size is `max` over still-active cells of
  `lineHeightPt + gapAfterPt`, but `gapAfterPt` (trailing space before a
  cell's *own* next paragraph) is only folded in when that cell actually
  has a next line — a cell that finishes early (e.g. a short/empty
  neighboring column) must not inflate the shared step for cells still
  producing lines.
- Always places at least one line per segment before checking whether it
  still fits, guaranteeing forward progress regardless of how tall a
  single line is.
- Each page-segment gets its own per-column `cellBounds` objects (patched
  with real height once the segment finishes packing) — needed so
  hit-testing, caret placement, and column-resize hit-testing all still
  work on an oversized row's overflow pages, not just its first.

`MIN_TABLE_COLUMN_WIDTH_PT` (exported) is the shared clamp both
`layout.ts` and `main.ts`'s drag-resize logic use, so a column can never be
dragged to zero/negative inner width.

## `doc-core/shape.ts`, `fonts.ts`, `linebreak.ts`

- **`fonts.ts`**: `loadFont(id, family, url)` fetches a font's bytes,
  wraps it in a HarfBuzz `Face`/`Font` (scale set to `unitsPerEm` so all
  positions come back in font design units, converted to points in
  exactly one place downstream), and exposes `glyphPath` for outline
  extraction (used by `canvasRenderer.ts`'s glyph shape cache and by
  `pdfRenderer.ts`'s glyph embedding). The same function loads every
  font tier — the body font, every selectable family, the bundled Noto
  Sans fallback, and a user-uploaded custom fallback font (the app just
  points it at a `URL.createObjectURL(file)` instead of a `/fonts/*.ttf`
  path — `loadFont`'s own `fetch()` handles a blob URL identically).
- **`shape.ts`**: one function, `shapeText(font, text)` — wraps a HarfBuzz
  buffer shape call, returns glyph id/cluster/advance/offset per glyph.
- **`linebreak.ts`**: UAX#14 break-opportunity detection (via the
  `linebreak` npm package, wrapped with local `.d.ts` types since it ships
  none), used by `layout.ts`'s line-wrapping to find valid break points
  within a shaped run.

## `apps/poc-demo/src/editor/`: the editing pipeline

**No `contenteditable`, anywhere.** The actual "cursor" the browser knows
about lives in an off-screen `<textarea>` (`input.ts`'s `setupInput`)
that exists purely as a flow-through buffer for native keyboard/IME input
and to make native copy/cut/paste events fire reliably. Every keystroke is
intercepted in its `keydown` handler and turned into an explicit
`state.tr.*` call; the paragraph text ProseMirror actually holds is never
what's rendered — the canvas/PDF output is.

- **`schema.ts`** — the ProseMirror schema: `doc > block+` where `block` is
  `paragraph | heading | bullet_list | ordered_list | table |
  horizontal_rule | page_break`; `list_item` is `paragraph block*` (a
  leading paragraph plus optional further block content — headings, more
  paragraphs, or a nested list); `table_row` is `table_cell*` (can be
  empty — a row fully covered by an earlier row's `rowspan`); `table_cell`
  is `paragraph+` with `colspan`/`rowspan` attrs (default 1). `horizontal_
  rule`/`page_break` are schema-empty leaf nodes (ProseMirror treats them
  as atoms automatically). The `doc` node itself carries page setup
  (`pageSize`, `orientation`, `margin`, `footerText`) as attrs, so it
  travels with the document through undo/redo and the JSON save/load
  round-trip for free.

  `lineHeight`/`align`/`indentLeft`/`indentFirstLine`/`indentRight`/
  `tabStops` are attrs shared by `paragraph` and `heading` (present-on-both
  convention — list items and table cells inherit them for free, since a
  list item's leading child and a cell's paragraphs are that same node
  type, no list/table-specific code needed). Marks: `strong`/`em`/
  `underline`/`strike` (no attrs); `fontSize` (`size` pt, `null` inherits);
  `color` (6-digit hex, `null` inherits); `fontFamily` (`family`, an id
  into `FONT_OPTIONS`, `null` inherits); `superscript`/`subscript` and
  `allCaps`/`smallCaps` (each pair mutually exclusive via schema
  `excludes`).
- **`state.ts`** — every editing operation as a hand-written function
  building a `Transaction` (or, for structural table commands, taking
  `dispatch` directly): `insertText`, `deleteBackward`/`deleteForward`,
  `splitParagraph`/`splitHeadingToParagraph`, list/heading/line-height/
  align toggles, per-selection mark setters (font size/color/family,
  super/subscript, all/small caps) mirroring bold/italic's shape,
  indent/tab-stop setters (`setIndent`, `setTabStops`) for the ruler, and
  the full table command set (`insertTable`, `addRowAfter`,
  `addColumnAfter`, `deleteRow`, `deleteColumn`, `deleteTable`,
  `setColumnWidths`, `moveToNextCell`, `mergeCells`, `splitCell`). Also
  hosts the `ensureTrailingParagraphAfterTable` `appendTransaction` plugin
  (registered in both `createInitialState` and `createStateFromJSON`,
  covers `horizontal_rule`/`page_break` too — anything with no textblock
  content of its own) that guarantees such a node is never the doc's last
  block.
- **`input.ts`** — the textarea's `keydown`/`input`/`composition*`/
  `copy`/`cut`/`paste` listeners, dispatching the `state.ts` functions
  above; markdown-style autoformat (`# ` → heading, `- `/`1. ` → list)
  triggered on a typed space; `Ctrl`/`Cmd`+`←`/`→` word navigation
  (continues seamlessly across paragraph/list-item/table-cell boundaries
  by walking one raw doc position at a time at a textblock's own edge, no
  schema-specific boundary width needed); a plain Tab inserts a literal
  tab character, but only once table-cell navigation and list sink/lift
  have both dry-run to "not applicable" first; `Ctrl+Enter` inserts a
  manual page break.
- **`hitTest.ts`** — `hitTestPoint(displayList, page, x, y) → doc position`
  (mouse click → position, interpolating proportionally across a
  ligature's advance width rather than snapping to its glyph's own start/
  end), `moveVertical` (Up/Down arrow's "sticky x" line-to-line search),
  and `findColumnResizeTarget` (mouse point → which column boundary, if
  any, is under it — scans `GlyphRunItem.cellBounds` for a vertical match
  and an x-proximity match to that cell's right edge, excluding a table's
  own outer-right edge, which has no neighboring column to trade width
  with).
- **`caretGeometry.ts`** — the inverse direction: doc position → caret
  pixel rect / selection rects (also ligature-aware, same interpolation as
  above), for the overlay to draw; also home to `lineBoundsFor` (soft-
  wrap-aware Home/End) and `cellSelectionRectsFor` for `CellSelection`'s
  rectangular highlight.
- **`clipboard.ts`** — hand-rolled `text/plain` + `text/html`
  serialization (no `DOMSerializer`, since there's no live DOM editing
  surface) and HTML→slice parsing via a detached `DOMParser`
  (`parseHtmlToSlice`/`parseHtmlToNodes`). This is the shared HTML
  vocabulary DOCX import (mammoth's output), ODT import
  (`odtImport.ts`'s own hand-rolled conversion), and paste/copy/Export
  HTML all funnel through — `text-align`, `margin-left`/`margin-right`/
  `text-indent`, `data-tab-stops`, `font-size:Npt`/`px`, `color`, hex/
  `rgb()`, `font-family`, `text-transform:uppercase`/`font-variant:
  small-caps`, `<u>`/`<s>`/`<sup>`/`<sub>`, `<ul>`/`<ol>`/`<li>` (including
  nesting), `<table>`, `<hr>`, and a `page-break-before:always` convention
  for page breaks. `walkHtml`'s internal block accumulator can split one
  source element's content into more than one `HtmlBlock` (a `<br>`, or a
  nested `<table>`/list/heading) — `applyBlockLayoutToRange` applies that
  source element's own align/indent/tab-stops to *every* block it split
  into, not just whichever one happened to be referenced at one point in
  time (a real bug: the piece after a `<br>` used to keep schema
  defaults instead of inheriting its paragraph's actual styling).
- **`odtImport.ts`** — `convertOdtToHtml(arrayBuffer)`: unzips a `.odt`
  (via `jszip`) and hand-rolls a `content.xml` walk (no mammoth-equivalent
  exists for ODF), resolving ODF's style-inheritance chain for bold/
  italic/underline/strike/sub/superscript/heading-level/alignment/indent/
  tab-stops/small-caps/all-caps, then converges on the exact same HTML
  vocabulary `clipboard.ts` already parses, reusing `parseHtmlToNodes`
  rather than needing its own doc-node builder. The generated HTML
  template has zero whitespace anywhere outside the interpolated body
  content (not just immediately inside it) — the HTML5 parsing spec
  reprocesses whitespace text seen *after* `</body>`/`</html>` as if still
  inside `<body>`, so a stray trailing newline there becomes a real
  (if invisible-looking) extra paragraph on every import.
- **`ruler.ts`** (`Ruler`) — the horizontal ruler above the document:
  a `<canvas>` for static tick marks/margin shading plus a DOM overlay
  layer for four draggable indent markers (First Line, Hanging, Left,
  Right — mirroring Word's own semantics, each moving a different
  combination of `indentLeft`/`indentFirstLine`) and one flag per tab
  stop (click empty track to add, click a flag to remove). Owns its own
  drag math against its last-`render()`-given state; `main.ts` only
  supplies "how to apply a change to the document." Sits in normal
  document flow (not `position:fixed`) directly above `#pages`, centered
  via `margin: 0 auto` against the same containing block `#pages` itself
  centers over — no scroll listener or rect-tracking needed. Hidden/
  disabled when the caret is in a table cell (indent/tab-stops are out of
  scope for cells).
- **`toc.ts`** — `buildToc(doc)`: every heading in the document, in order,
  independent of any rendering concern — consumed by the outline sidebar
  (`main.ts`), which re-renders it live while open and highlights whichever
  heading is nearest at-or-before the caret.
- **`find.ts`** — `findMatches(doc, query)`: every case-insensitive
  occurrence of a query string within the document's textblocks, in
  document order — a match never crosses a block boundary. Backs both the
  find bar's highlight/replace-all UI and the debug hooks
  (`__blankSheetPointForText`) most e2e specs use to click by content
  instead of hardcoded pixel offsets.
- **`tableUtil.ts`** — `computeTableGrid`/`placementAt`/`posInCell`:
  reconstructs a table's logical grid (row/col + span) from its raw
  row/cell children — see the layout engine's table section above. Shared
  by `state.ts` and `cellSelection.ts` (split out specifically to avoid a
  circular import between them).
- **`cellSelection.ts`** — `CellSelection`, a real `prosemirror-state`
  `Selection` subclass for a dragged rectangular block of table cells —
  see the layout engine's table section above.
- **`zoom.ts`** — the one place the on-screen pt→px ratio lives (previously
  hardcoded `96/72` independently in `main.ts` and `overlay.ts`, which
  would have silently desynced from actual rendering the moment zoom
  became real); `getCssPxPerPt()`/`getOnScreenPxPerPt()` (the latter also
  factoring in `devicePixelRatio` for crisp HiDPI canvas backing stores).
  Session-only, not persisted.
- **`overlay.ts`** (`EditorOverlay`) — plain absolutely-positioned DOM
  `<div>`s for the caret, selection highlight, and search-match
  highlights, layered on top of each page's canvas; also renders
  `CellSelection`'s rectangular highlight. Deliberately never drawn into
  the `DisplayList`/canvas — they're editor chrome, not part of the
  document contract PDF export also reads from. The caret only mounts
  while the hidden textarea is actually focused (tracked via focus/blur),
  so a freshly-loaded page doesn't visually look focused before the user
  clicks in.
- **`recorder.ts`** — an always-on ring buffer (last ~2000 actions) of raw
  input events (including `select` entries for `<select>`/toolbar
  controls) and the transactions they produced, for reproducing
  intermittent bugs; dumpable via a toolbar button, consumed by
  `scripts/verify-recording.ts` (headless determinism check) and
  `e2e/replay-recording.spec.ts` (visual browser replay).

## `apps/poc-demo/src/`: app shell and rendering

- **`main.ts`** — wires everything together: owns `editorState` and the
  single `dispatch()` chokepoint (apply transaction → re-layout → paint →
  sync recorder/textarea-selection), mouse handlers (click/drag selection,
  double/triple-click, column-resize drag, `CellSelection` drag,
  resize-cursor hover, ruler-marker drag), and every toolbar button/panel
  (Page Setup, find bar, TOC sidebar, zoom dropdown, right-click context
  menu, Upload Font). Loads every font tier eagerly at startup (`main()`)
  before the first render: `familyFontSets` (all `FONT_OPTIONS`) and
  `fallbackFontSet` (bundled Noto Sans) in parallel; `customFallbackFontSet`
  loads lazily on demand when a font file is uploaded, then triggers an
  immediate re-render so any character that was tofu a moment ago picks it
  up. `fontsRecord(familyFontSets, fallbackTiers())` flattens every tier's
  faces into the one lookup both renderers and PDF embedding key into.
  Also home to the debug hooks (`__blankSheetPointForText`/`ForPos`/
  `ForCell`/`FontIdForText`, `__blankSheetLoadDebugState`) most e2e specs
  use instead of hardcoded pixel offsets or DOM inspection.
- **`canvasRenderer.ts`** — paints one page's `DisplayList` items into a 2D
  canvas context. Caches each distinct glyph's *local* (unpositioned)
  outline as a `Path2D`, reused via `addPath` + affine transform per
  occurrence — a glyph's shape is a pure function of `(font, glyphId)`,
  independent of layout, so this cache is never invalidated. Draws
  underline/strike decoration lines itself (a `fontSizePt`-relative
  offset/thickness ratio) and skips painting any glyph with `isTab: true`.
- **`pageScheduler.ts`** (`PageScheduler`) — owns page-wrapper DOM
  lifecycle. Pages actually on screen (`IntersectionObserver`) repaint
  synchronously; everything else keeps its last-known (still correct)
  canvas visible and drains in the background in ~8ms chunks
  (`async.ts`'s `yieldToBrowser`, a real `setTimeout`-based macrotask
  boundary — `requestAnimationFrame` chunks were tried first and don't
  reliably yield). A page whose repaint is still pending gets promoted to
  an immediate paint the moment it scrolls into view. Skips repainting a
  page entirely when its `DisplayList` items compare structurally equal to
  its last-painted state (deliberately excluding absolute doc-position
  fields, which shift on almost every edit even when nothing painted
  actually changed).
- **`pdfRenderer.ts`** — the export path: embeds every font in the
  flattened `fontsRecord` once each (unsubsetted — sidesteps subsetter
  glyph-remapping risk at the cost of a few hundred KB per variant,
  including whichever fallback tiers are currently loaded, whether or not
  any glyph on the page actually used them), emits genuine PDF text
  objects (real `Tj` showing each glyph's own id as an Identity-H code) so
  exported text is actually selectable/searchable, not vector fills.
  Also draws underline/strike decoration lines (matching
  `canvasRenderer.ts`'s own ratios by hand, since the two renderers don't
  share a decoration helper) and emits the footer's `FooterGlyphRunItem`s
  the same way as body text.
- **`pageSettings.ts`** — `PageSizeId`/`Orientation`/`PageMargin` types,
  `PAGE_SIZE_PRESETS` (A4/Letter/Legal, portrait dimensions only —
  orientation is a pure derived swap, never a second stored dimension
  pair), and `buildPageStyle(doc, typography)` which derives a full
  `PageStyle` from the `doc` node's own page-setup attrs plus the
  app-fixed `TypographyStyle` (font size/line height/paragraph spacing/
  color — not user-editable by this feature).
- **`diff.ts`** — rasterizes the exported PDF and pixel-compares it
  against the live canvas output per page, the automated check that the
  two renderers agree; used by the "Run Diff Check" button and by manual
  verification during development.
- **`async.ts`** — `yieldToBrowser()`, the one macrotask-yield primitive
  every chunked loop (PDF export, diff check, page-scheduler draining)
  shares.
- **`fixture.ts`** — the default document content, `FONT_OPTIONS`
  (the user-selectable body font families — currently Source Serif 4 and
  PT Serif, each with real regular/bold/italic/boldItalic files under
  `public/fonts/`), and the stress-test document generator
  (`buildStressTestParagraphs`, ~200 pages) used for performance
  verification and the `e2e` suite's long-document scenarios. The bundled
  Noto Sans fallback font (also under `public/fonts/`, 4 weights) is
  loaded separately in `main.ts`, deliberately not through `FONT_OPTIONS`
  — it must never appear in the user-facing family picker.

## Testing

`apps/poc-demo/e2e/*.spec.ts` on `@playwright/test`, one file per feature
area (now including `import-docx.spec.ts`, `import-odt.spec.ts`,
`ruler.spec.ts`, `font-fallback.spec.ts`, `toc.spec.ts`,
`find-replace.spec.ts`, `page-settings.spec.ts`, `zoom.spec.ts`, alongside the original
per-editing-feature suites), with shared helpers in `e2e/helpers.ts`
(`clickAt`, `dispatchClipboard`, `getPdfText` — extracts text from the
exported PDF via `pdf.js`'s `getTextContent()`, the same API real viewers
use — `clickAtText`/`pointForText`/`pointForCell` built on `main.ts`'s
debug hooks, and recorder-entry→Playwright-input converters). `pnpm test`
at the repo root runs every workspace project's test script.

DOCX/ODT import tests are grounded against real files generated by
`soffice --headless --convert-to` (or, for cases needing a specific OOXML
shape, a hand-built minimal `.docx` zipped via `jszip`), never hand-
authored XML guessed to match the spec — several real import bugs
(a heading with no `<text:h>` element at all, ODF tab-stop positions being
page-margin-relative rather than paragraph-indent-relative) were only
findable this way. The font-fallback work extended this discipline one
step further: bugs were found and fixed against a real user-supplied
document and a real Malayalam font upload, not just synthetic test
strings.

`scripts/verify-recording.ts` is a separate, non-Playwright consumer of the
debugging recorder's dump format: re-applies recorded transaction steps
directly via `prosemirror-model`/`-transform` (no browser) and checks the
result matches what was actually captured live.
