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
layoutDocument(doc, ...)    (doc-core/layout.ts — pure function of
        │                    the doc + font set + page style + cache)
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

Layout runs on every dispatched transaction (`main.ts`'s `render()`), fresh
from the current `editorState.doc` — there is no incremental/diffed layout
step. What makes this affordable is aggressive caching *inside*
`layoutDocument` (below), not skipping the call.

## `doc-core/layout.ts`: the layout engine

`layoutDocument(doc, fontSet, pageStyle, cache) → DisplayList` walks the
ProseMirror doc tree once, top to bottom, maintaining a running `cursorY`
(current vertical position on the current page) and a `pages` array it
pushes completed `PageDisplayList`s onto (`flushPage()`).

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

### Caching: `LayoutCache`

`WeakMap<PMNode, CachedParagraph>`, keyed by the paragraph/heading node's
own object reference. ProseMirror reuses node references for subtrees a
transaction didn't touch, so an untouched paragraph anywhere in the
document is a free reference-equality cache hit on every keystroke
elsewhere — no content hashing needed. `CachedParagraph` stores
`{ depth, width, lines }`; both `depth` and `width` are part of the
effective key (checked on lookup, not just the WeakMap key) because:

- **depth** — `sinkListItem`/`liftListItem` (Tab/Shift+Tab) re-parent a
  list item's paragraph by reference at a new nesting depth without
  changing its identity, so depth alone isn't implied by the reference.
- **width** — a table cell's column width can change (Add/Delete Column)
  without depth, font, or page content width changing, and an untouched
  cell keeps its paragraph's exact reference across the table rebuild.

The cache is invalidated wholesale (fresh `WeakMap`) whenever the font set
or page content width changes, tracked via a `generation` string stamped
onto the cache and compared at the top of `layoutDocument`.

Within a cache hit, positions are still cheap to rebuild: `CachedLine`
glyph arrays store `clusterOffset` (relative to the paragraph's own text)
rather than absolute document positions, so a cache hit's *positions*
(`originY`, `docPosStart`) can be recomputed in O(lines) without touching
the O(glyphs) cached glyph arrays at all — this is what makes an edit
anywhere in a long document cheap for every *other* paragraph, not just
ones whose shape didn't change.

### Table layout: two-pass, row-major

`layoutTable` makes exactly one pagination decision per row — the whole row
moves to the next page if it doesn't fit; rows never split mid-row, with one
fallback (below) for a row too tall for any single page.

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

- **`fonts.ts`**: loads a font's bytes, wraps it in a HarfBuzz `Face`/`Font`
  (scale set to `unitsPerEm` so all positions come back in font design
  units, converted to points in exactly one place downstream), and exposes
  `glyphPath` for outline extraction (used by `canvasRenderer.ts`'s glyph
  shape cache and by `pdfRenderer.ts`'s glyph embedding).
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
  `paragraph | heading | bullet_list | ordered_list | table`; `list_item`
  is `paragraph block*` (a leading paragraph plus optional further block
  content — headings, more paragraphs, or a nested list); `table_cell` is
  `paragraph+`. `lineHeight` is a spacing-multiplier attr shared by
  `paragraph` and `heading` (so list items, whose leading child is that
  same paragraph type, get it for free). `table.attrs.colWidths` is
  nullable (null = auto equal-split).
- **`state.ts`** — every editing operation as a hand-written function
  building a `Transaction` (or, for structural table commands, taking
  `dispatch` directly): `insertText`, `deleteBackward`/`deleteForward`,
  `splitParagraph`/`splitHeadingToParagraph`, list/heading/line-height
  toggles, and the full table command set (`insertTable`, `addRowAfter`,
  `addColumnAfter`, `deleteRow`, `deleteColumn`, `deleteTable`,
  `setColumnWidths`, `moveToNextCell`). Also hosts the
  `ensureTrailingParagraphAfterTable` `appendTransaction` plugin (registered
  in both `createInitialState` and `createStateFromJSON`) that guarantees a
  table is never the doc's last block.
- **`input.ts`** — the textarea's `keydown`/`input`/`composition*`/
  `copy`/`cut`/`paste` listeners, dispatching the `state.ts` functions
  above; also markdown-style autoformat (`# ` → heading, `- `/`1. ` →
  list) triggered on a typed space.
- **`hitTest.ts`** — `hitTestPoint(displayList, page, x, y) → doc position`
  (mouse click → position), `moveVertical` (Up/Down arrow's "sticky x"
  line-to-line search), and `findColumnResizeTarget` (mouse point → which
  column boundary, if any, is under it — scans `GlyphRunItem.cellBounds`
  for a vertical match and an x-proximity match to that cell's right
  edge).
- **`caretGeometry.ts`** — the inverse direction: doc position → caret
  pixel rect / selection rects, for the overlay to draw.
- **`clipboard.ts`** — hand-rolled `text/plain` + `text/html`
  serialization (no `DOMSerializer`, since there's no live DOM editing
  surface) and HTML→slice parsing via a detached `DOMParser`.
- **`overlay.ts`** (`EditorOverlay`) — plain absolutely-positioned DOM
  `<div>`s for the caret and selection highlight, layered on top of each
  page's canvas. Deliberately never drawn into the `DisplayList`/canvas —
  they're editor chrome, not part of the document contract PDF export also
  reads from.
- **`recorder.ts`** — an always-on ring buffer (last ~2000 actions) of raw
  input events and the transactions they produced, for reproducing
  intermittent bugs; dumpable via a toolbar button, consumed by
  `scripts/verify-recording.ts` (headless determinism check) and
  `e2e/replay-recording.spec.ts` (visual browser replay).

## `apps/poc-demo/src/`: app shell and rendering

- **`main.ts`** — wires everything together: owns `editorState` and the
  single `dispatch()` chokepoint (apply transaction → re-layout → paint →
  sync recorder/textarea-selection), mouse handlers (click/drag selection,
  double/triple-click, column-resize drag, resize-cursor hover), and every
  toolbar button.
- **`canvasRenderer.ts`** — paints one page's `DisplayList` items into a 2D
  canvas context. Caches each distinct glyph's *local* (unpositioned)
  outline as a `Path2D`, reused via `addPath` + affine transform per
  occurrence — a glyph's shape is a pure function of `(font, glyphId)`,
  independent of layout, so this cache is never invalidated.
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
- **`pdfRenderer.ts`** — the export path: embeds each font variant once
  (unsubsetted — sidesteps subsetter glyph-remapping risk at the cost of a
  few hundred KB per variant), emits genuine PDF text objects (real
  `Tj` showing each glyph's own id as an Identity-H code) so exported text
  is actually selectable/searchable, not vector fills.
- **`diff.ts`** — rasterizes the exported PDF and pixel-compares it
  against the live canvas output per page, the automated check that the
  two renderers agree; used by the "Run Diff Check" button and by manual
  verification during development.
- **`async.ts`** — `yieldToBrowser()`, the one macrotask-yield primitive
  every chunked loop (PDF export, diff check, page-scheduler draining)
  shares.
- **`fixture.ts`** — the default document content and the stress-test
  document generator (`buildStressTestParagraphs`, ~200 pages) used for
  performance verification and the `e2e` suite's long-document scenarios.

## Testing

`apps/poc-demo/e2e/*.spec.ts` on `@playwright/test`, one file per feature
area, with shared helpers in `e2e/helpers.ts` (`clickAt`, `dispatchClipboard`,
`getPdfText` — extracts text from the exported PDF via `pdf.js`'s
`getTextContent()`, the same API real viewers use — caret-position readers,
and recorder-entry→Playwright-input converters). `pnpm test` at the repo
root runs every workspace project's test script.

`scripts/verify-recording.ts` is a separate, non-Playwright consumer of the
debugging recorder's dump format: re-applies recorded transaction steps
directly via `prosemirror-model`/`-transform` (no browser) and checks the
result matches what was actually captured live.
