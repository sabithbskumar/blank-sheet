# blank-sheet: decision log

Why the codebase looks the way it does, in the order decisions were made. Each
section covers one arc of related commits; within a section, entries are
chronological. This is a synthesis of the commit history's own rationale
(`git log`), not a duplicate of it — read a commit's full message for exact
numbers/verification detail on any single change.

## 1. Foundational architecture

**No `prosemirror-view`, no `contenteditable`, ever.** ProseMirror is used
purely for its data layer — `Node`/`Schema`/`Transform`/`EditorState` — never
rendered to the DOM. The actual editing surface is a hidden, off-screen
`<textarea>` that exists only as a flow-through buffer for native
keyboard/IME input; every keystroke, click, and selection change is hand-
translated into a `Transaction` and dispatched against `EditorState`
manually (`editor/input.ts`, `main.ts`). Why: this project's actual goal is
pixel-faithful pagination (a real fixed-page-size document, not a scrolling
web page), and a real page-break-aware layout has to be computed once and
consumed identically by two different targets — an on-screen `<canvas>` and
an exported PDF. `prosemirror-view` renders straight to editable DOM with no
page concept; building pagination on top of it would mean fighting the view
layer instead of using it. Keeping ProseMirror to just the document model
lets the same `layoutDocument()` output (a flat `DisplayList` of
draw-agnostic paint items) drive `canvasRenderer.ts` and `pdfRenderer.ts`
identically, with a diff-check (`diff.ts`) that rasterizes the exported PDF
and pixel-compares it against the live canvas to catch any place the two
renderers silently diverge.

**Hand-written Transform calls instead of `prosemirror-commands`.** With a
schema this small, the generic node-type-aware command logic in
`prosemirror-commands` buys nothing over a few direct `state.tr.*` calls,
and avoiding it keeps the dependency list minimal. Exception: features that
map cleanly onto an existing, focused, view-independent package are reused
rather than reimplemented — `prosemirror-schema-list` for
wrap/lift/sink/split list commands, `prosemirror-history` for undo/redo.
The bar for "reuse a package" vs. "hand-roll it" is whether the package's
own logic is view-independent and narrowly scoped; anything that assumes a
live DOM view is out.

**`DisplayList` as the sole interface between layout and rendering.** A flat
list of paint-agnostic items (`GlyphRunItem`, `RectItem`, ...) per page,
built once by `layoutDocument()` and consumed identically by both renderers.
This is what makes "does the canvas match the exported PDF" a well-posed,
automatable question (the diff check) instead of an eyeballing exercise —
and it's why every new visual feature (table borders, resize handles) is
"add a `RectItem`" rather than a renderer-specific change.

**Position/selection-mapping discipline around whole-node `replaceWith`.**
A recurring theme across nearly every structural editing command added
after the MVP: ProseMirror's default selection mapping resolves an old
selection to the position "near" its mapped location using a
forward-biased `Selection.near`. For a whole-node replace (rebuilding a
table after Add/Delete Row/Column, inserting a table over the current
selection, resizing columns), the old selection was often *inside* the
replaced range, and forward-biased `Selection.near` doesn't just clamp to
the range boundary — it can walk forward past it into unrelated sibling
content (the next table cell, content after the table). Every command that
does a whole-node `replaceWith` in this codebase now explicitly
`tr.setSelection(...)` afterward, generally via the shared `posInCell`/
`findTableLocationAt` helpers in `editor/state.ts`. This was learned the
hard way three separate times (row/column mutation commands, Insert Table,
column resizing) before it became a standing convention applied by default
to every new table command.

## 2. Performance: fixing two freezes

The prototype worked but froze on realistically large documents (verified
against a ~198-page stress-test fixture, `fixture.ts`'s
`buildStressTestParagraphs`). Two independent freeze classes were found and
fixed, each needing more than one pass — every fix was measured
before/after via direct CPU profiling or timing, never assumed fixed from
reasoning alone.

**PDF export freeze (91.4s → ~5s on the 198-page doc).** First pass added
a macrotask-yielding page-building loop (`async.ts`'s `yieldToBrowser`) plus
progress/cancel support — necessary but not sufficient, since profiling
showed most of the stall was actually inside `pdf-lib`'s own `save()`
serialization, not the page-building loop. Root cause: every glyph
occurrence was re-emitting its full outline path, making every page's
content stream one giant PDF object, and `pdf-lib`'s `save()` only yields
between whole objects. Fixed by deduplicating glyph output via PDF Form
XObjects — each distinct glyph becomes a shared object invoked via `cm`+`Do`
per occurrence, geometrically verified identical to the old per-point
output. This also shrank file size 132.6MB → 5.0MB, since repeated glyphs
stopped being repeated data. A later pass replaced the Form-XObject
glyph-fill approach entirely with genuine PDF text objects (real `Tj`
showing each glyph's own id as an Identity-H code, one text matrix per
glyph) so the exported text is actually selectable/searchable — verified by
extracting it back out via `pdf.js`'s `getTextContent()`, the same API real
PDF viewers use, and diffing against the source. This traded a slightly
higher diff-mismatch baseline (0.97–1.3% vs. ~0.15–0.2%) for genuine text
fidelity — investigated rather than accepted at face value, and confirmed
as legitimate antialiasing-level divergence (pdf.js rasterizing through its
own font hinting) rather than a structural bug.

**Typing/editing freeze (5.6–6.9s per keystroke → 85–150ms on the same
doc).** Three compounding causes, found and fixed in sequence:

1. `layoutDocument` reshaped every paragraph via HarfBuzz on every call.
   Fixed with a `WeakMap<PMNode, Line[]>` cache keyed by paragraph node
   reference — ProseMirror reuses references for untouched subtrees, so
   this is a free reference-equality cache hit needing no content hashing.
2. `render()` rebuilt every page's canvas from scratch on every keystroke.
   Fixed by comparing each page's paint-relevant fields against the
   previous render and reusing unchanged page wrappers untouched
   (deliberately excluding `docPos` from that comparison, since it shifts
   for every trailing position on any edit even when the painted pixels
   are identical).
3. Repainting a genuinely-dirty page still rebuilt every glyph's path
   commands from scratch. Fixed the same way as the PDF freeze: cache each
   distinct glyph's shape once (`Path2D` in local coordinates), reuse via
   `addPath`+transform per occurrence — this let `resolveGlyphOutline`/
   `outline.ts` be deleted entirely, since both renderers now build from
   raw glyph shapes plus a transform.

Even after all three, Enter/line-wrap genuinely changes every downstream
page's content (pagination is a rigid top-to-bottom stack), so repainting
all of them synchronously still didn't scale with document length
(~6.5s for Enter at the start of a 198-page doc). Fixed by
`pageScheduler.ts`: repaint only pages actually on screen (tracked via
`IntersectionObserver`) synchronously, leave everything else showing its
still-correct last-known content and drain it in the background in small
chunks, promoted to an immediate paint the moment it scrolls into view.
First attempt at chunking used `requestAnimationFrame` and didn't actually
help — profiling showed the same cost regardless, because rAF callbacks
don't reliably create their own task boundary, so a burst of same-frame
chunks can still measure as one long task. Switched to the same
`setTimeout`-based `yieldToBrowser()` already used for PDF export/diff
chunking, which is what actually fixed it (~6.5s → ~548ms). A final pass
(`a873ba9`) found layout was still rebuilding every `GlyphRunItem`/
`PositionedGlyph` on every render even on a full shape-cache hit, because
absolute values (`originY`, `docPos`) were baked into cached data — any
edit shifts every later paragraph's absolute position by a constant, so
this touched every glyph in the doc on every keystroke. Fixed by storing
glyph positions relative to their run (`clusterOffset` instead of absolute
`docPos`) so cache hits only rebuild the few genuinely-per-render
item-level fields, dropping self-time for a keystroke from ~65ms to ~3ms.

**Lesson carried forward:** "yields inside a `requestAnimationFrame`
callback" is not a real macrotask boundary in this codebase's experience —
`setTimeout`-based yielding is the pattern that's actually been verified to
work, used consistently for PDF export, diff-check, and page-scheduler
chunking.

## 3. Editing features and their bugs

**Clipboard (copy/cut/paste).** Hand-rolled (`clipboard.ts`) rather than
`DOMSerializer`-based, since there's no live DOM editing surface to
serialize from/parse into. Serializes to both `text/plain` and `text/html`;
parses pasted HTML via a detached `DOMParser`, degrading gracefully on
unsupported markup. A real bug was found here: pasting used the raw
Transform-level `tr.replace(from, to, slice)`, whose selection mapping
resolves the old range to a *new* range spanning the just-inserted content,
not a collapsed caret after it — so a second paste just replaced the first
paste's own selection with itself, looking like paste was "stuck." Fixed by
switching to `tr.replaceSelection(slice)` (the Transaction-level API whose
whole purpose is "collapse after the inserted content"), the same one `cut`
was already using correctly, which is why cut never showed the symptom.

**Navigation (Home/End, Ctrl+Home/End/A, arrow keys).** All hand-dispatched
transactions, since there's nothing native to inherit this from. Home/End
are soft-wrap-aware (resolve against the visual line via
`lineBoundsFor`/`caretGeometry.ts`, not the paragraph). A boundary-condition
bug was caught during verification: `lineBoundsFor` initially reused the
same "bias toward the next line" logic `findRunContaining` uses for
Down-arrow (deliberate there), which made End jump into the *following*
line when pressed right after a Shift+End selection whose head already sits
exactly on the soft-wrap boundary. Fixed by resolving a boundary position to
the line it *terminates*, not the one it starts.

**Double-click word / triple-click paragraph selection.** Uses the browser's
native `MouseEvent.detail` multi-click counter rather than hand-rolled click
timing. Word ranges use `Intl.Segmenter` (zero extra dependency). Two edge
cases were caught during design validation, before writing code:
`Intl.Segmenter`'s last word segment doesn't cover the exact end-of-text
offset (clicking on/after a paragraph's last word silently collapsed to a
caret instead of selecting it — fixed by clamping the offset), and a
depth-0 resolved position (reachable via `hitTestPoint`'s existing
fallbacks) would crash the range helpers — fixed with an explicit guard.
Also surfaced a real pre-existing gap: mouse-driven selection dispatched
through `main.ts`'s own `dispatch()`, which never mirrored the selection
into the hidden textarea's real DOM selection the way `input.ts`'s internal
wrapper does — meaning native copy/cut could silently fail to fire after a
mouse-only selection (some browsers won't fire `copy` on a
focused-but-unselected control). Fixed by exposing `syncSelection()` on
`EditorController` and calling it from every mouse-driven dispatch too.

**Nested lists.** Built on `prosemirror-schema-list`
(`wrapInList`/`liftListItem`/`sinkListItem`/`splitListItem`) rather than
hand-rolled, matching the "reuse focused, view-independent packages"
precedent. `layout.ts`'s flat per-paragraph walk became a recursive
`layoutBlockChildren`/`layoutList`/`emitParagraph` walk; list markers are
just extra glyph runs through the existing shaping pipeline, so no renderer
changes were needed. Two bugs caught during design review before writing
code: a list item's marker must be emitted *after* its paragraph's own line
(so an empty item's caret lands on the real text anchor, not the marker),
and the paragraph shape cache needed to be keyed by nesting depth as well
as node identity, since sink/lift re-parent a paragraph by reference at a
new depth without creating a new object. Two more latent bugs this feature
would otherwise have exposed were fixed proactively: `Ctrl+Home` hardcoded
position 1 (throws once a list can be the doc's first child — now
`Selection.atStart`), and `wordRangeAt`/`paragraphRangeAt` hardcoded
paragraph depth as 1 (now resolved from the actual `$pos`).

Two real list bugs shipped after the feature and were fixed separately:

- An off-by-one in `layoutList`'s content-start computation for a list
  item's leading paragraph (missing the `+1` every other node-to-child
  content-start computation in the file has) tagged the real text run with
  doc positions one less than actual. Invisible to the existing test suite
  because every assertion checked document *content* (PDF text, copied
  selection), never the caret's actual on-screen position — the underlying
  model was always correct even while rendering wasn't. Closed that blind
  spot by adding a direct caret-x-position assertion (L10).
- `hitTestPoint`'s "click past every glyph on a line" fallback picked the
  *last-emitted* run, which is correct for plain text but wrong for a list
  item (whose marker, deliberately emitted after the item's own text, has
  `docPosEnd` always equal to the item's *start*). Any click past a list
  item's visible text landed the cursor at that item's start instead of its
  end — explaining three superficially different symptoms at once (typing
  silently prepending, Backspace lifting the item out instead of deleting a
  character, arrow keys appearing to "jump"). Fixed by picking the run with
  the largest `docPosEnd` among the line's runs instead of the last one in
  emission order.
- `Enter` on an empty, last-in-its-list item silently broke the list instead
  of exiting it. `splitListItem` deliberately bails without dispatching in
  that exact case (its own source comment: "let next command handle
  lifting"), but the Enter handler jumped straight to generic
  `splitParagraph` on failure instead of trying `liftListItem` next,
  producing a schema-valid but never-intended list_item shape (two sibling
  paragraphs). Compounded by a second bug: `layoutList` only recursed into
  a list item's post-leading-paragraph children when they were nested
  lists, silently dropping any further paragraph siblings — exactly the
  shape the first bug produced, so the edit was landing in the model
  correctly but never rendering, making the editor look frozen rather than
  wrong. Fixed both: Enter now tries `liftListItem` when `splitListItem`
  bails (matching the existing Backspace-lift convention and the standard
  "Enter twice exits the list" editing convention), and `layoutList`
  delegates its tail-content walk to the already-existing
  `layoutBlockChildren` instead of a partial inline reimplementation.

**Headings (H1–H6).** Mirrors the list feature's scoping: toolbar buttons
plus markdown autoformat (`# ` through `###### ` at the start of an empty
paragraph). Design was verified against the actually-installed
`prosemirror-transform`/`prosemirror-model` source rather than remembered
API docs — confirmed `setBlockType` always allocates a fresh node on any
real type/attrs change, so the reference-keyed layout cache needs no extra
tagging for headings (unlike lists, which needed the `depth` tag because
sink/lift preserve the node reference). A real geometry bug was caught
before shipping: caret/selection box height was derived from one global
line-height constant, which would have rendered a heading's caret at body
text height. Fixed by deriving line height per-run from each glyph run's
own font size instead.

**Scroll-caret-into-view.** Opt-in per dispatch (`{ scrollCaret?: boolean
}`), not automatic on every transaction — keyboard-driven actions opt in,
mouse-driven selection and toolbar clicks deliberately don't. This isn't
just a UX preference; it's load-bearing. The first attempt (scroll
unconditionally) broke mouse input entirely: `pagesEl`'s `mousedown` handler
dispatches a selection change and re-renders *before* the browser's own
`mouseup` completes, so a render-triggered scroll shifts page content out
from under the in-flight click — the queued `mouseup` then lands on
whatever those same fixed screen coordinates now point to (often nothing),
silently blurring the hidden textarea and dropping all further keyboard
input until the next click. Found via a real repro (Ctrl+A on a long doc,
then click) before switching to the opt-in design. Also surfaced a second
bug: `pageScheduler.ts`'s repaint used `wrapper.replaceChildren(canvas)`,
which deletes *any* existing children — including the caret/selection
overlay divs, if the editing surface currently sits on that page. Once the
caret could programmatically scroll a stale page into view mid-render, that
page's repaint could fire in the same tick and wipe the just-appended
caret. Fixed by swapping only the `<canvas>` child, leaving overlay children
untouched.

**Per-paragraph line height.** A toolbar control applying a spacing
multiplier to the selected paragraph(s)/heading(s), via a schema attr
shared by `paragraph` and `heading` (list items inherit it for free, since a
list item's leading paragraph is the same node type). This exposed a real
assumption that had gone unnoticed: `caretGeometry.ts` inferred a run's line
height purely from its font size ("same size implies same line height"),
which was exactly right for headings but becomes actively wrong once two
plain paragraphs at the identical body font size can have independently
different spacing. Fixed by storing the final, already-computed line height
directly on `GlyphRunItem` instead of re-deriving it downstream — this
simplified rather than complicated the callers, letting
`caretRectFor`/`selectionRectsFor` drop their style parameter entirely. The
extra vertical space from a multiplier is split evenly above/below the
baseline rather than added entirely below it, partly for appearance and
partly so a line's `originY` stays a pure function of its own multiplier —
keeping `pageScheduler`'s repaint-skip comparison correct by construction,
since a single-line paragraph with nothing after it on its page would
otherwise change its rendered spacing without changing any field that
comparison checks.

**Always-on debugging recorder.** A ring buffer of the last ~2000 user
actions (both raw input and resulting transactions), dumpable on demand —
built specifically for intermittent bugs the user can't reliably describe
or reproduce, since "always recording" doesn't depend on predicting the bug
before it happens. Two consumers: `scripts/verify-recording.ts` re-applies
recorded transaction steps headlessly and checks the result matches what
was actually captured (catches determinism bugs, distinct from rendering
bugs), and `e2e/replay-recording.spec.ts` replays the raw input against a
live browser for a faithful visual repro. Two correctness bugs were caught
during design review, before any code was written: the stress-test button's
whole-document swap bypassed the transaction pipeline entirely (would have
silently invalidated every checkpoint before it — fixed via a shared
`loadDocument()` chokepoint and a `docReset` entry type), and a naive
"checkpoint every N transactions" scheme could be outrun by a burst (a drag
dispatches on every `mousemove`), silently evicting un-checkpointed
history (fixed by tying checkpoint refresh directly to the eviction-safety
invariant it protects). A design gap was also caught mid-review by the
user: scoping keydown recording to the textarea's own listener would
capture nothing for exactly the "keystrokes silently dropped because focus
moved elsewhere" bug class already found once (the scroll/mousedown focus
race above) — moved to a window-level, capture-phase listener instead, plus
a `focus`-transition entry type, so a dropped-input bug now shows up
unambiguously as keydowns with no following entries, bracketed by where
focus actually went. This recorder later needed extending for `<select>`
controls (line-height's toolbar) once line height became real document
state rather than app-only UI state — clicking a `<select>` in a
browser-driven replay just opens/closes the native dropdown, so a distinct
`select` entry type/replay path was added.

## 4. Tables

**MVP scope, chosen deliberately.** Equal-width columns (no resize stored),
no rectangular multi-cell selection, normal linear text selection only —
explicitly named as the two largest scoped-out gaps at ship time. Layout
uses a two-pass row-major algorithm (`layoutTable`): measure every cell at
its column width (reusing `emitParagraph`'s existing `measureOnly` mode),
take the row's max height, make one whole-row pagination decision, then
emit — rows never split mid-row across a page break in the MVP. Cell-scoped
hit-testing/caret geometry needed a new `GlyphRunItem.cellBounds` field
(compared by *reference equality*, not value, throughout `hitTest.ts`/
`caretGeometry.ts`) once cells in the same row could wrap to different
numbers of lines — without it, "nearest line on the page" search could
spuriously match a different cell's line at a similar Y. Two bugs were
caught during manual verification, not by typecheck: the selection-mapping
gotcha described in §1 (first appearance, before it became a standing
convention), and a toolbar-overflow layout bug where 6 new table buttons
made the toolbar wider than the viewport, so clicking a now-overflowing
button auto-scrolled the whole page and broke unrelated tests that measure
page-wrapper bounding boxes once and reuse them.

**Page-break bugs.** Two related `layout.ts` bugs, both root-caused via
Playwright screenshot investigation. First: a row taller than a full page
had nowhere to go under the "whole row moves to the next page" rule —
`layoutTable`'s unconditional page-flush fired even on an already-empty
page (a spurious blank page), and the row was then drawn past the page's
pixel bounds anyway (intact in the doc, invisible on screen). Fixed with
`emitOversizedRow`, a fallback that splits just that one row line-by-line
across as many pages as needed, walking every cell's flattened line-stream
in lockstep so all columns break at the same line boundary and always make
at least one line of progress per page-segment. Second: a row landing last
on its page rendered with no bottom border, because the grid-line emitter
only ever closed the table's *true* final row, not whichever row happened
to precede a page break. Fixed by precomputing every row's height up front
so the layout pass can look one row ahead and know whether the next row
lands on the same page — this also matches standard document-editor
convention (confirmed by direct discussion): a table split across pages
gets a closed bottom border on the row before the break and a fresh top
border on the row after it, not one continuous unbroken table outline.
Also fixed, found separately: Backspace merging an empty second paragraph
in a table cell teleported the cursor into the *next* cell — the raw
delete removes the empty paragraph node entirely, and the old cursor
position (strictly inside that now-gone node) no longer resolves to a
textblock, so default forward-biased `Selection.near` mapping walked past
the cell's end into the next one. Fixed by explicitly re-resolving with a
backward bias after the delete.

**Stale wrap-cache and insert-cursor bugs.** Two more bugs, both surfaced
by the user right after the page-break fix. First: the shape/line-break
cache was keyed only by list-nesting depth, not by the actual width a node
was wrapped at. Add/Delete Column changes every remaining cell's width
without changing depth, font, or content, and an untouched cell keeps its
exact paragraph node reference across the table rebuild — so the cache kept
serving lines wrapped at the *old* column width. Visually this looked like
text overlapping into the next column; structurally it also broke
hit-testing, since clicking the visually-overlapped area of the next cell
resolved to the stale line in the first cell instead (matching the user's
two-part report: overlapping text on column insert, and "can't click on
the second column"). Fixed by adding width to the cache key. Second: Insert
Table had no explicit `setSelection` after its `replaceSelectionWith`, so
the cursor landed wherever default mapping resolved the old selection — not
inside the table's first cell as the user expected. Fixed by locating the
newly-inserted table by reference (since `replaceSelectionWith` can expand
the replaced range unpredictably, its resulting position can't be assumed)
and explicitly setting the selection into cell (0, 0).

**Column resizing.** Closed the larger of the two MVP scope gaps. Design
decision, made deliberately rather than asked: dragging a column boundary
always trades width between the *two adjacent columns only* — the table's
total width never changes, so no whole-table reflow/overflow logic is
needed. This is the simplest correct model and matches most editors'
baseline drag-to-resize feel. Data model: a nullable `colWidths` attr on
`table` (`null` = auto equal-split, zero migration burden for existing/
pasted tables; once resized, an explicit per-column array of outer widths
in points, summing to the table's fixed total width). This was the first
drag interaction anywhere in the codebase — no prior hit-test-a-boundary
concept, no hover-cursor affordance, no per-column geometry storage — so it
went through a full plan/research/approval cycle rather than being
implemented ad hoc, unlike most bug fixes in this log. `findColumnResizeTarget`
(`hitTest.ts`) scans a page's glyph runs for one whose `cellBounds`
vertically contains the point and whose *right edge* is within tolerance —
deliberately excluding a column's boundary when it's the table's own
outer-right edge, since there's no neighboring column to trade width with
there. The hover cursor is the *only* discoverability affordance for the
whole feature (no drag handle is drawn), so it was treated as core scope,
not polish — and needed to be set as an inline style directly on the
hovered `<canvas>` element rather than an ancestor, since `canvas.page`
declares its own `cursor: text` CSS rule that wins over anything inherited.
This pass also found and fixed a gap in the oversized-row fallback from the
earlier page-break fix: `emitOversizedRow` had never set `cellBounds` on
any glyph it emits (only the normal single-page row path did), so a column
boundary that only appears on an oversized row's overflow page had no
geometry for the resize hit-test to match against, and the resize cursor
silently never appeared there. Fixed by giving each page-segment its own
per-column `cellBounds` objects, with height patched in once the segment's
real height is known after it finishes packing lines.

**Trailing-paragraph invariant (superseded — see §15's gap cursor).** A
table left as the doc's very last block was a dead end: `doc` content is
`block+` and `table` is a `block`-group node like any other, so there was no
textblock after a trailing table to click into, arrow-down onto, or place a
cursor in at all — no way to add a paragraph below it. Originally enforced
as a ProseMirror `appendTransaction` plugin: any transaction that left a
table as `doc.lastChild` got an empty paragraph appended after it in the
same `apply()` call, transparently, regardless of which command caused it.
Functionally correct, but it permanently reserved a full line of vertical
space in the saved document whether or not it was ever used — replaced
outright by the gap cursor (§15), which reaches the same position with no
document mutation until the user actually types there. This same dead-end
shape (and fix) applies identically to `horizontal_rule`/`page_break`/
`image`, not just `table`.

## 5. Rich text formatting: size, color, family, decorations, alignment

**Per-selection marks, matching Bold/Italic's shape.** Font size, color,
and family each shipped as a new mark (`fontSize`/`color`/`fontFamily`)
using the exact same generic `toggleMark`/`isMarkActive`/direct-set
machinery Bold/Italic already established — the real work each time was in
`doc-core`, not the mark plumbing itself:

- **Font size** required the layout engine to stop assuming one font size
  per whole paragraph/heading block. `StyleRun`/`ParagraphGlyph`/
  `LineGlyph`/`CachedSubRun` all gained a resolved-size-per-run field, and
  a new `lineMetricsFor` widens a rendered *line* to fit its tallest run
  (shared baseline, taller line box) instead of using the block's flat
  nominal size — the same way a bigger inline element grows a CSS line
  box. `emitParagraph` and `emitOversizedRow` (table cells) both go
  through this, so mixed sizes work identically in body text and table
  cells with no per-callsite special-casing.
- **Color** turned out to need zero renderer changes: both renderers and
  `pageScheduler`'s repaint-diff already read a generic per-run
  `color: RGBA` field (previously always fed the uniform body color) — the
  mark was just wiring a real per-run source into a field that already
  existed end-to-end through the pipeline.
- **Font family** made `layoutDocument` accept an optional
  family-id→`FontSet` map; each style run resolves its own set via the
  mark, falling back to the document's default family. This replaced an
  earlier, cruder control that reloaded the *whole document's* font live —
  once family became a real per-selection mark, all font sets load eagerly
  up front so any mix renders immediately.
- **Underline/strike** don't affect font selection, so their state had to
  be threaded by hand through every stage of the shaping pipeline (unlike
  bold/italic, which just pick a different `LoadedFont` and are otherwise
  invisible to `doc-core`) purely so the renderer knows which runs get a
  decoration line — verified with a canvas/PDF diff-check test on the
  decoration lines themselves, not just glyph text, since a wrong offset/
  thickness ratio wouldn't show up in a text-content assertion at all.
- **Alignment** (`align` attr, not a mark — every paragraph always has
  *some* alignment, unlike bold which can be simply absent) needed
  `align` added to the paragraph layout cache key alongside depth/width,
  since justify redistributes inter-word spacing into cached glyph x
  positions rather than being a pure per-render offset. A real bug
  surfaced later: a wrapped line's own last glyph is often a trailing
  space (UAX #14 break positions mark the *start* of the next word, not
  the end of the current one), and `applyJustify` was stretching to that
  space's own right edge — visually, justified text's last visible word
  fell one space-width short of the margin. Fixed by finding the line's
  last *non-space* glyph as the stretch target, while the trailing space
  still receives the final cumulative shift so downstream position
  metrics stay consistent.

## 6. Clipboard and list round-trip fidelity

A cluster of real data-loss bugs, each found by actually copying and
pasting real content rather than only testing typed-in-app text:

- `serializeSliceToHtml` had no case for `bullet_list`/`ordered_list` at
  all — copying a list produced no HTML for it (silent loss on copy), and
  `walkHtml` had no `<ul>`/`<ol>`/`<li>` parsing, so pasted list markup
  (ours or foreign) degraded to flat paragraphs.
- Once list HTML existed, the right-click Paste path was still
  `navigator.clipboard.readText()`-only (a decision made before list
  copy/paste existed) — a 2-item list round-tripped as 3 paragraphs
  ("ITEMONE", "", "ITEMTWO") because the *plain-text* payload joins list
  items with a blank line. Fixed by reading the OS clipboard's
  `text/html` entry first via `navigator.clipboard.read()`, falling back
  to `readText()` only when no HTML entry exists.
- `doc.slice()` strips a node's own wrapper whenever a selection boundary
  sits exactly at that node's content edge (the same mechanism that
  already produces bare inline text with no `<p>` for a selection
  confined to one paragraph) — Ctrl+A on a document that's nothing but one
  list hit exactly that, producing bare `list_item` nodes at the slice's
  top level with no `ordered_list`/`bullet_list` wrapper, which the
  serializer had no case for and silently dropped (clipboard ended up
  `text/plain` only, and a real paste fell back to the flattening
  plain-text path). Fixed by re-wrapping a fully-bare `list_item` run
  using the list type resolved from the original selection's position.
- Fixing that exposed a second bug in the *paste* direction: `walkHtml`
  always pre-seeds its block accumulator with one empty-paragraph
  placeholder (so text has somewhere to land before the first real
  paragraph break), but kept it unconditionally even when the very first
  real content was a `<table>`/`<ul>`/`<ol>` that never touches it —
  every list-first paste got a stray leading blank paragraph. Fixed by
  only keeping the placeholder when it's the *sole* block collected.
  `parseHtmlToSlice` also always marked both ends of a parsed slice
  mergeable (open, depth 1), which makes sense for a paragraph boundary
  but not a self-contained table/list boundary — narrowed to paragraph
  (and later, heading) only. Also switched `selectAll` from a hardcoded
  `TextSelection(1, size-1)` to `AllSelection`, matching
  `prosemirror-commands`' own `selectAll`: the hardcoded positions assume
  the doc's first/last block is a textblock, which is exactly wrong once
  it's a structural node like a list or table instead — the same defect
  behind the previous bug.
- `walkHtml` had no heading handling at all, so pasting from a web page,
  Word, or anywhere outside this app flattened every `<h1>`–`<h6>` into a
  plain paragraph. `parseFontSizePt` also only recognized this app's own
  `font-size:Npt` serialization, not the `px` values an ordinary webpage's
  "Copy" almost always carries — both silently lost data on external
  paste. Fixing heading parsing exposed a *third*, previously-dead-code
  bug: `isMergeableBoundary` treated `heading` as mergeable alongside
  `paragraph`, letting a pasted heading's text get silently absorbed into
  surrounding text instead of becoming its own block — unreachable before
  since `walkHtml` never produced a heading node to exercise that path.

## 7. Document-level features

**Page settings** (size/orientation/margins/footer) live on the `doc`
node's own attrs, not app-global state, so they get undo/redo and the
debug-JSON round-trip for free — the same convention every other
document-level feature since has followed, and explicitly *not* the
pattern zoom uses (zoom is genuinely session/view state, not document
content). The footer needed a new `FooterGlyphRunItem` `DisplayItem`
variant, deliberately distinct from `GlyphRunItem` rather than reusing it
with sentinel doc positions — `hitTest.ts`/`caretGeometry.ts` both filter
strictly on `type === "glyphs"`, so a footer run is structurally incapable
of leaking into hit-testing or caret placement. It's emitted in a second
pass once `pages.length` (needed for the `{pages}` token) is actually
known, and lives inside the existing bottom margin whenever the margin is
generous enough to hold it, so enabling a footer on an already-72pt-margin
document reflows nothing. `pageScheduler`'s repaint-diff needed a real
(not no-op, as first assumed) update: reusing "glyphs" would have gotten
dirty-checking for free via the existing comparator, but the distinct type
needs its own `footerRunsEqual` check, or a footer-only text change would
silently be skipped.

**Find & replace**, **Save/Open** (`.json` round-trip via
`createStateFromJSON`, the same constructor the debug recorder-replay hook
already used), and **Export HTML** (reusing the exact
`serializeSliceToHtml`/`rewrapBareListItems` pipeline copy/paste already
relies on, just wrapped in a standalone `<html>`/`<body>` shell) are each
thin layers over machinery that already existed by the time they shipped —
none needed new `doc-core` work.

**Table of contents / outline sidebar** (`editor/toc.ts`'s `buildToc`,
independent of rendering) mirrors the find bar's own fixed-panel UI
pattern and "only recompute while visible" gating. A bug shipped and was
fixed same-day: clicking an entry moved the selection but never scrolled,
because `dispatch()` (which performs the scroll) ran *before*
`editorController.focus()` — the caret element only attaches to the DOM
once the textarea's own focus listener flips `overlay.focused` to true, so
`scrollCaretIntoView()` was a no-op on the triggering click. Fixed by
focusing before dispatching.

**Superscript/subscript** are mutually exclusive via schema `excludes` (so
toggling one clears the other automatically, no manual "clear the other
first" step anywhere they're set) and shrink to 70% of the run's resolved
size while shifting off the line's own baseline — the line's height itself
still comes from its largest *unscripted* run, matching real typesetting.

**Horizontal rule, page break, and table cell merging** landed together
because cell merging forced a real rethink of how a table's cells map to
its logical grid. `colspan`/`rowspan` attrs on `table_cell` (with
`table_row`'s content loosened to `table_cell*`, since a row fully covered
by an earlier row's `rowspan` has zero cells of its own, mirroring plain
HTML) meant every table command could no longer assume a naive 1:1
child-index-to-column mapping. A shared `computeTableGrid`/`placementAt`
"TableMap" utility — implemented once in `doc-core` (schema-agnostic,
matching attrs by name) and once in the app's `tableUtil.ts` — reconstructs
each table's logical grid from its raw row/cell structure, and became what
every table command (add/delete row/column, Tab navigation,
`CellSelection`'s `map`/`content`/`replace`) and the layout engine key off
of instead. `layoutTable` was rewritten around row *groups* (a rowspan's
whole span paginates as one atomic unit, never split by a page break
mid-span) and table borders switched from a shared-edge-with-lookahead
scheme to each real cell independently drawing its own 4-sided outline —
simpler, and what makes a merged cell render with no line through its
interior for free. Horizontal rule/page break themselves are new
schema-empty leaf block nodes (ProseMirror treats them as atoms
automatically); Backspace/Delete adjacent to either generalizes the
existing paragraph-join logic to "delete an adjacent leaf block sibling."

## 8. Multi-cell selection, zoom, and the context menu

**`CellSelection`** is a real `prosemirror-state` `Selection` subclass
(mirroring the extension-point shape `prosemirror-tables`' own
`CellSelection` uses) for a dragged rectangular block of cells, rather
than a parallel selection concept threaded separately through the app —
this way it flows through every existing `tr.setSelection(...)`/
`tr.deleteSelection()`/`tr.replaceSelection(slice)` call site for free,
so Backspace/Delete/Cut/Copy/Paste all route through its own `content()`/
`replace()` automatically with no per-command special-casing.

**Zoom** is deliberately session-only, not persisted to the doc — it's
view state, not document content, the opposite call from page settings
above. It replaced a hardcoded `96/72` pt→px ratio that had been
independently duplicated in `main.ts` and `overlay.ts`, which would have
visibly desynced from either the canvas or click targets the moment zoom
became real; `zoom.ts` is now the one place that ratio lives.

**The right-click context menu** fires real native `execCommand`-based
Cut/Copy events (reusing the existing clipboard listeners as-is) and a
`navigator.clipboard.readText()`-based Paste (Ctrl+V keeps full HTML
fidelity; the context-menu path stayed plain-text until the list-fidelity
work in §6 gave it real HTML too). Building it surfaced a latent bug: the
text-selection `mousedown` handler didn't check which mouse button was
pressed, so a right-click's own `mousedown` fired first and wiped out the
selection before the `contextmenu` handler ever saw it.

## 9. Sharper navigation, selection, and boundary-merge fixes

Several precision bugs, each caught via direct repro rather than assumed
from reading the code:

- **Word navigation** (`Ctrl`/`Cmd`+`←`/`→`) walks one raw doc position at
  a time whenever a word/punctuation-group scan hits a textblock's own
  edge, continuing seamlessly across paragraph/list-item/table-cell
  boundaries with no schema-specific boundary-width knowledge needed.
- **Typing after Ctrl+A kept re-selecting the whole document.**
  `Transaction.insertText(text, from, to)` only re-collapses its own
  resulting selection when that selection still looks like a plain caret
  at exactly `from + text.length`; `AllSelection.map()` unconditionally
  re-wraps to "select the entire new document" regardless of what the
  step did, so that check never matched. Switched to the no-position
  overload, which routes through `replaceSelectionWith`/
  `selectionToInsertionEnd` and positions the caret via the transaction's
  own step mapping instead of the selection's own `.map()`.
- **Caret/click inside a ligature glyph.** HarfBuzz shapes a ligature
  ("ff", "fi") into one glyph whose `clusterOffset` is only its first
  source character's offset. A doc position could still land strictly
  *between* the absorbed characters (arrow-key navigation is
  per-character; shaping is per-glyph) where no glyph's own offset
  matched exactly — the caret fell back to the line's start, and a click
  on the ligature could only resolve to before or after the whole glyph.
  Both now interpolate proportionally across the glyph's advance width.
  Reported via a list-item Delete-merge that happened to create a fresh
  "ff" pair right at the join point, but the root cause reproduces with
  plain typing and arrow keys, no lists involved.
- **Backspace/Delete across a plain paragraph boundary silently did
  nothing.** `tr.delete(from - 1, to)` only removed one of the two
  boundary tokens between adjacent textblocks, which ProseMirror silently
  rejects as an unbalanced range — no step got added, even though the
  caret still visually moved as if it had. Fixed with `tr.join`, which
  deletes the full two-token gap, whenever a same-type sibling exists to
  merge into.
- **Delete at the end of a list item didn't merge the next item
  forward.** The same single-position delete that bridges a one-token
  paragraph-to-paragraph boundary lands inside a *four*-token boundary
  between sibling `list_item`s (paragraph-close, list_item-close,
  list_item-open, paragraph-open) — a non-mergeable partial range, so
  the delete silently no-opped there too.

Also, once the suite had grown large, `e2e/helpers.ts` gained
content-addressed click helpers (`clickAtText`/`clickCell`, built on new
`window.__blankSheetPointForPos`/`ForText`/`ForCell` debug hooks that read
the real pixel/point location straight off the live display list) to
replace most hardcoded-pixel-offset clicks, which would have silently
broken on any future page-settings or typography change; genuinely
geometric clicks (double-click word boundaries, ligature sub-glyph x,
column-resize drag distances) stay hand-derived with a comment explaining
why no content-addressed equivalent exists. Separately, the suite's ~139
fixed `waitForTimeout` sleeps (pure guesswork margin, given the app's
dispatch→render pipeline is fully synchronous with no debounce anywhere)
were replaced with a shared `waitForIdle()` (two `requestAnimationFrame`
ticks, long enough to also drain `pageScheduler`'s
`IntersectionObserver`-driven paint promotion) and real condition polling
for font-load readiness.

## 10. Import: DOCX and ODT

**DOCX**, via `mammoth`, converts the picked file to HTML and feeds it
through the exact same HTML-to-doc-nodes walk Ctrl+V paste already uses
(`parseHtmlToNodes`) — so headings, bold/italic, lists, and tables carry
over the same way a paste from Word would. Deliberately one-way and lossy
(mammoth targets clean semantic HTML, not exact Word layout, and this app
re-paginates everything with its own layout engine regardless), but it
gets real document content in without hand-authoring it. Verified against
a real `.docx` (`soffice --headless`, not hand-crafted XML) rather than a
guessed-at shape.

**ODT** has no mammoth-equivalent library, so `odtImport.ts` hand-rolls
the `content.xml` walk directly (unzip via `jszip`, resolve ODF's full
style-inheritance chain for bold/italic/underline/strike/sub/superscript/
heading-level/alignment/indent/tab-stops/small-caps/all-caps, distinguish
ordered vs. bullet lists), converging on the *same* HTML vocabulary
`clipboard.ts` already parses so it reuses `parseHtmlToNodes` rather than
needing its own doc-node builder — this also meant extending that shared
vocabulary with `text-align` for the first time, since nothing previously
read or wrote it (DOCX import via mammoth strips alignment from its own
HTML output by design, so this had gone unnoticed until ODT import needed
it both ways). Grounded throughout against real LibreOffice-generated
`.odt` fixtures rather than guessed XML shapes — one confirmed a real-world
case `resolveHeadingLevel`'s style-chain walk exists specifically to
handle: a heading round-tripped through an HTML→ODT conversion has no
`<text:h>` element at all, just a `<text:p>` whose paragraph-style chain
terminates at `Heading_20_1`.

A later pass added indent/tab-stop extraction to ODT import
(`fo:margin-left`/`fo:margin-right`/`fo:text-indent`/`style:tab-stops` off
`style:paragraph-properties`, same parent-chain resolution as alignment),
which surfaced a latent whitespace bug: `convertOdtToHtml`'s own HTML
template placed a newline directly adjacent to the interpolated body
content, and `walkHtml` (unlike a browser's own layout engine) treats
whitespace-only text as real content — every ODT import silently got a
real leading/trailing whitespace paragraph. That first fix only closed
the gap on the *opening* side (`<body>` immediately followed by content);
the matching gap on the *closing* side (`</body>\n</html>\n`, which the
HTML5 parsing spec reprocesses as if the whitespace were still inside
`<body>`) wasn't found until the font-fallback work in §14 — see there.

## 11. Ruler: paragraph indent and tab stops

Shipped as four separate, independently-verified phases rather than one
large change, since tab stops in particular needed real new
pen-advancement logic in the layout engine that didn't exist at all
before.

**Phase 1, indent.** `indentLeft`/`indentFirstLine`/`indentRight` attrs,
following the existing "present on both paragraph and heading, generic
geometry code" convention `align`/`lineHeight` already established.
`indentFirstLine` is a delta from `indentLeft` applying to line 1 only
(negative = hanging indent), deliberately implemented as a pure rendering
offset that does *not* shrink line 1's own wrap width in this phase — the
same simplification CSS's own `text-indent` makes, avoiding a rework of
`layoutParagraphLines`' single `maxWidthPt` signature for what's usually a
small offset. (This simplification's real cost — overflow — was found and
fixed in phase 4, below.) Table cells are deliberately excluded; indent is
out of scope for cells in v1. Verified directly against the layout math
via a debug e2e reading back exact pt offsets for known indent attrs,
deleted after confirming.

**Phase 2, tab stops.** A literal tab character had no layout handling at
all before this. Its shaped advance from the font is ignored;
`layoutParagraphLines` recomputes it as a jump to the paragraph's nearest
ruler-placed tab stop (points from the page's own left edge, converted to
paragraph-relative before laying out) or the next 36pt-interval default —
deliberately never triggering the line-wrap check itself, since the jump
target depends on `cursorX`, which a wrap would itself change first (an
oversized tab just runs past the margin, the same simplification most
editors make). The Tab *key* itself was already fully claimed by
table-cell navigation and list sink/lift; only once both of those dry-run
to "not applicable" (a plain paragraph/heading) does Tab now insert a
literal tab character.

**Phase 3, the ruler UI.** `editor/ruler.ts` splits static tick
marks/margin shading (canvas) from four draggable indent markers plus one
flag per tab stop (DOM overlay) — the same canvas-for-static/DOM-for-
interactive split the page itself uses. The four markers' semantics were
verified against real Word behavior via a debug e2e before landing, since
the first pass had two of them backwards: First Line moves only
`indentFirstLine`; Hanging moves `indentLeft` while recomputing
`indentFirstLine` so the first-line marker's *absolute screen position*
stays fixed (only the body moves); Left (the square) moves `indentLeft`
with `indentFirstLine` held constant, so both markers move together; Right
inverts sign (dragging leftward increases `indentRight`). Positioning
ended up simpler than originally planned: the plan called for
`position:fixed` tracking the current page's on-screen box across scroll,
but verification found nothing in this app's toolbar/page chrome is
actually pinned during scroll at all — a fixed ruler would have drifted
off-screen the moment the page scrolled (confirmed via a debug e2e
showing the marker landing at `y=-18`). Switched to normal document flow,
centered via `margin: 0 auto` against the same containing block `#pages`
itself already centers over, needing no scroll listener or rect-tracking.

**Phase 4, bugs found via real usage** (beyond what phase 3's own debug
spec had covered): the phase-1 simplification (indent as a pure post-wrap
offset) meant a large first-line indent could push an already-maximum-
width line past the page edge entirely — fixed at the layout-engine root
by giving `layoutParagraphLines` a separate, narrower `firstLineWidthPt`
for line 1 (floored well above zero), with `applyJustify` and the
center/right align offset for line 1 both updated to match. Every
indent-marker drag now snaps to the ruler's own 18pt tick grid instead of
a continuous slider, is bounded to the ruler's visible content region
(never draggable into the shaded margins), and is mutually bounded by
whichever opposite marker it would otherwise cross, matching real Word —
this clamping went through two wrong attempts (clamped to the whole
physical page first, then bounded by a fixed minimum-gap buffer instead
of the actual margin edges) before landing on the right rule, each
correction driven by direct manual back-and-forth testing rather than
guessed on the first try. Also fixed: an inverted right-marker drag
direction (a sign-flip regression from adding the clamping above), and
the drag cursor not persisting once the mouse left the marker's own
few-pixel hit area during an active drag (fixed by forcing the cursor on
`document.body` for the drag's duration).

## 12. Small caps and all caps

The transform happens entirely in `doc-core`'s `shapeParagraph`, not in
either renderer: a run's text is uppercased *before* shaping (not just
painted differently), which is what makes a lowercase "fi" ligature
correctly reshape as separate "F"/"I" glyphs instead of a still-ligated,
merely-scaled mess; for `smallCaps` specifically, each glyph whose
*original* character was lowercase renders at 75% of the run's size while
already-uppercase/digits/punctuation stay full size, matching real
small-caps typography rather than a uniform shrink. Both marks are mutual
`excludes`, mirroring superscript/subscript's own pattern, and reuse the
existing generic `toggleMark` command plus `clipboard.ts`'s established
HTML-vocabulary pattern (`text-transform:uppercase`/`font-variant:
small-caps`), threaded through `walkHtml` as a single tri-state value
rather than two independent booleans — structurally impossible to end up
with both at once, rather than relying on schema `excludes` alone to sort
out a would-be conflict.

Import needed one asymmetric fix: mammoth parses `w:smallCaps`/`w:caps`
internally but — confirmed by direct inspection, unlike bold/italic/
underline/strikethrough/sub/superscript, which all fall back to a tag
even with no style map — has no default HTML mapping for either, so they
vanished from `convertToHtml`'s output entirely without one. Opted in via
a custom `styleMap` emitting the same inline-style vocabulary
`clipboard.ts` already parses. ODT import needed no new mechanism at all:
ODF's own `fo:text-transform="uppercase"`/`fo:font-variant="small-caps"`
(confirmed via a real LibreOffice-generated `.odt`) use the exact same
property names already in use.

## 13. Font fallback: bundled Noto Sans, user uploads, and three real-document bugs

**The problem**: neither bundled body font (Source Serif 4, PT Serif)
covers anything outside Latin/limited-extended ranges, so any
unsupported character rendered as a `.notdef` tofu box with no recovery
path. The `Local Font Access API` (`window.queryLocalFonts()`) was
considered and rejected — Chromium-only, permission-gated per session,
and unpredictable per-machine coverage — in favor of bundling a broad
fallback font, since both canvas rendering and PDF export need real font
*bytes* fed through the same HarfBuzz `Face`/`Font` path the existing
fonts use, not a CSS family name a browser resolves on its own.

**Design**: Noto Sans (4 weights, OFL-1.1, ~2 MiB — same order of
magnitude as what was already bundled) loads eagerly at startup as an
always-on fallback tier, silent and automatic — it's kept out of
`FONT_OPTIONS` specifically so it can never appear as a user-selectable
family. An "Upload Font" button additionally loads a user-picked file into
an in-memory (never persisted) second fallback tier, for scripts even
Noto Sans doesn't cover (e.g. Malayalam) without bundling every possible
script by default (a full CJK font alone typically runs 10–20MB+ per
weight). `shapeParagraph` tries each tier in order per missing-glyph span,
first full match wins; if none fully cover it, the last tier's (still
partly `.notdef`) result is kept rather than attempting a glyph-by-glyph
merge across tiers.

**Three real bugs**, each found and fixed only because the feature was
tested against real non-Latin text (first Ĳ/ĳ as an empirically-verified
missing-glyph probe, then real Malayalam strings from an actual user
document) rather than assumed correct from the design alone:

1. **Substring truncation at a shared cluster.** The missing-glyph span's
   text boundary was computed as `maxCluster + 1` — wrong whenever a
   complex script (Malayalam's reordering dependent vowel signs) groups
   more than one source character under one shared HarfBuzz cluster, even
   while every glyph in it is `.notdef`. "ല"+"െ" both shape to cluster 5,
   so `+1` sliced off only "ല", silently dropping "െ" from what got
   handed to the fallback font entirely. Fixed by deriving the boundary
   from the *next* cluster-run's own cluster value (or the run's text
   length), never from arithmetic on clusters inside the missing span.
2. **Glyph-level (not cluster-level) coverage classification.** A font
   with zero understanding of a script can still assign a real, non-
   `.notdef` glyph id to a lone invisible format character — confirmed
   directly: Source Serif 4 maps ZWJ (U+200D) to its own space glyph, even
   mid-Malayalam-conjunct, while the surrounding consonant/virama in the
   same grapheme are genuinely `.notdef`. Classifying coverage by
   individual glyph instead of by whole cluster split that one atomic
   grapheme into an orphaned "covered" fragment (painting a stray visible
   space) plus a truncated fallback span, losing the real characters.
   Fixed by grouping glyphs into cluster-runs first and classifying a
   whole cluster-run as missing if *any* of its glyphs are.
3. **Line-wrapping could split a multi-glyph cluster across two lines** —
   a related but structurally distinct bug in `layoutParagraphLines`
   rather than `shapeParagraph`. The greedy line-breaker processed one
   glyph at a time; a *forced overflow* wrap (no legal soft break found on
   the current line) could land between two glyphs sharing one cluster
   even when the soft-break recording itself had already been fixed to
   respect cluster boundaries — direct simulation across 7 line widths
   found violations at 2 of them even after that first, partial fix.
   Fixed properly by grouping glyphs into cluster-runs *before* the wrap
   loop entirely, treating each as one atomic unit for both the
   break-opportunity check and the overflow/forced-wrap decision (12
   violations before this version of the fix, 0 after, confirmed by the
   same simulation).

A fourth bug, found investigating a "two box characters at the end of the
document" report on the same real file, turned out to be unrelated to
font coverage at all: it was the matching gap (closing side) to the ODT
whitespace bug from §10 — `odtImport.ts`'s HTML template still had
whitespace *after* `</body>`/`</html>`, which the HTML5 parsing spec
reprocesses as if still inside `<body>`, producing a genuine trailing
text node with two literal newline characters that then shaped as visible
tofu glyphs. Confirmed with a 2-line minimal reproduction
(`parseFromString("<body><p>Hello</p></body>\n</html>\n")` producing a
real extra trailing text-node child of `body`) before fixing, and
confirmed it reproduced identically on the pre-fallback-feature code —
i.e. it predated this feature and had nothing to do with font coverage,
just happened to be found via the same real-document testing pass. All
three font-fallback bugs plus this one were verified against a real
user-supplied `.odt` file (never committed to the repo) and a real
Malayalam font upload, not just synthetic test strings — consistent with
this project's established discipline (§10, §5 below) of preferring real
fixtures over guessed-at shapes wherever the bug class makes that
possible.

**Addendum — Noto Sans Malayalam bundled as a first-class, user-selectable
family.** Every real Malayalam testing this file and §20 describe (both
the original three-bug hunt and the ToUnicode/CID work) depended on a
Malayalam font being loaded via the manual "Upload Font" fallback-tier
picker, since none was bundled — real, but not reachable from a fresh
page load, and not exercised by any committed regression test. Added
`NotoSansMalayalam-{Regular,Bold}.ttf` (SIL OFL 1.1, same license family
as the already-bundled Noto Sans; `OFL-NotoSansMalayalam.txt`) to
`fixture.ts`'s `FONT_OPTIONS` as a normal third family alongside Source
Serif 4 and PT Serif — appears in the font-family `<select>`, usable as
the PRIMARY font for a run (not just the invisible fallback tier), no
new code path. Noto Sans Malayalam ships no italic face (Malayalam has
no conventional italic form); `urls.italic`/`urls.boldItalic` reuse the
regular/bold files rather than leaving them unset, so an italic-marked
run in this font renders upright instead of erroring or silently
substituting a different family.

## 14. Testing conventions

- **Repro-then-regress workflow.** Nearly every bug fix in this log
  followed the same shape: build a throwaway Playwright script
  (`e2e/_repro.spec.ts`, never committed — created and deleted within the
  same session), reason precisely about the ProseMirror position/cache-key
  semantics involved, implement the minimal fix, verify with the repro
  script (often via a structural JSON dump from the recorder's "Dump Last
  Actions" button, or a screenshot), then port the confirmed repro into a
  permanent named regression test before deleting the scratch script.
- **Distinguishing test bugs from product bugs.** Several suspected
  regressions turned out to be bugs in the *test* (a PDF-text-extraction
  helper concatenating adjacent glyph runs with no separator at line-wrap
  boundaries, a wrong JSON-nesting-depth assertion, a hardcoded pixel
  baseline that belonged to an already-mutated table from an earlier
  exploratory script) — each was confirmed as a test bug via direct
  re-investigation before being "fixed" as such, specifically to avoid
  papering over a real product bug by loosening an assertion.
- **Playwright suite structure.** `e2e/*.spec.ts` files, one per feature
  area, with shared helpers in `e2e/helpers.ts` (`clickAt`, `dispatchClipboard`,
  `getPdfText`, caret-position readers, recorder-entry-to-Playwright-input
  converters). Suites whose scenarios intentionally build on each other's
  document state (clipboard, Home/End, click-select) bundle scenarios into
  one `test.step()`-per-suite; suites where cross-scenario pixel-position
  contamination matters (lists, tables) give each scenario its own fresh
  page instead.
- **Content-addressed test targeting.** `clickAtText`/`clickCell`/
  `pointForText`/`pointForCell` (built on `main.ts` debug hooks that read
  real positions straight off the live display list) replaced most
  hardcoded-pixel-offset clicks, which silently broke on any future
  page-settings or typography change; only genuinely geometric clicks
  (double-click word boundaries, ligature sub-glyph x, column-resize drag
  distances) stay hand-derived pixels, each with a comment explaining why
  no content-addressed equivalent exists.
- **Real-fixture grounding for import features.** DOCX/ODT import tests
  are verified against files actually produced by `soffice
  --headless --convert-to` (or a hand-built minimal `.docx` zipped via
  `jszip`, for a specific OOXML shape needed), never hand-authored XML
  guessed to match a spec — several real bugs (a heading with no
  `<text:h>` element, ODF tab-stop positions being page-margin-relative
  rather than paragraph-indent-relative) were only findable this way. The
  font-fallback work (§13) extended the same discipline to a real
  user-supplied document and a real uploaded font, not just synthetic
  probe strings — the three real bugs it found would not have been caught
  by testing only with characters known in advance to be missing.

## 15. Block-level images and the gap cursor

**Images, block-level only.** `image` is a new atom `block`-group node
(`src` a base64 data URI — the only format that survives `JSON.stringify
(doc.toJSON())` for Save/undo/redo/the debug recorder dump the same as
every other attr — plus `mimeType`/`widthPt`/`heightPt`/`naturalWidthPx`/
`naturalHeightPx`). Deliberately not inline/text-wrapping — that would need
float-like layout this engine's paragraph-at-a-time model doesn't have.
Uploaded natural pixel dimensions are converted at 96dpi (`PX_TO_PT =
72/96`) and clamped via one `Math.min(1, widthRatio, heightRatio)` scale
factor so an image always fits within a single page's content box in both
dimensions — a large portrait image otherwise overflowed past the bottom
margin even on an empty page. `canvasRenderer.ts`/`pageScheduler.ts`/
`diff.ts` all gained `async` paint paths for `createImageBitmap`, the one
genuinely asynchronous step in an otherwise fully-synchronous layout/paint
pipeline; `pdfRenderer.ts` embeds the same bytes via pdf-lib's `embedPng`/
`embedJpg`.

**Gap cursor — replaces an unconditional auto-inserted paragraph.** Images
(and, structurally, `table`/`horizontal_rule`/`page_break` too) are atom or
otherwise-dead-end block nodes with no textblock of their own — nowhere to
place an ordinary text caret directly adjacent to one when it's the
document's first/last child, or between two of them. Initial testing while
building the images feature found real bugs here: a leading image made the
document silently untypable-before, and `ArrowLeft` next to a leading image
visually teleported the caret to the bottom of the document — root-caused
to two compounding issues, both fixed:
- `findRunContaining`'s (`caretGeometry.ts`) fallback for "pos matches no
  glyph run" unconditionally picked the *last* run in the whole document —
  correct for genuine end-of-document, wrong for a mid-document dead-end
  gap (a leading image, in this case). Fixed to pick whichever run's own
  range is nearest `pos` by distance instead.
- `TextSelection.near(pos, dir)` does not always return a `TextSelection`
  despite its own type signature — confirmed via direct instrumentation
  that beside a leaf atom it can return a real `NodeSelection` selecting
  that atom instead, which this app had (and still has) zero rendering
  support for.

Rather than keep patching around `NodeSelection`, the actual fix was a
hand-rolled `GapCursor` — the view-independent half of what
`prosemirror-gapcursor` provides (that package itself can't be used
directly: it's a `prosemirror-view` decoration/keymap plugin, and this app
deliberately has no `prosemirror-view`, §1). `editor/gapCursor.ts` follows
the exact same "real `Selection` subclass wired through this app's own
hand-rolled dispatch/render pipeline" shape `CellSelection` already
established: `map`/`eq`/`toJSON`/`fromJSON` overrides, registered via
`Selection.jsonID`, with explicit `instanceof GapCursor` branches at the
handful of call sites that need it (`insertText`, `deleteBackward`/
`deleteForward`, `setSelectionAt`, `moveHorizontal`, `insertLeafBlock`).
Reaching a gap cursor causes **no document mutation** — only actually
typing there materializes a real paragraph, on demand, which is what makes
it strictly better than the trailing-paragraph invariant (§4) it replaces:
that invariant reserved a full line of vertical space in the saved document
unconditionally, whether or not the user ever used it.

Two further navigation gaps surfaced once the shallow (top-level,
one-hop-away) cases worked and deeper/orthogonal ones were tried:
- **Left/Right out of deeply nested dead-end structure (e.g. a table that's
  the document's very first child) appeared stuck.** Root cause:
  `TextSelection.near` can silently give up searching the *requested*
  direction when nothing is reachable that way at *any* enclosing depth,
  and transparently search the *opposite* direction instead — for a raw
  one-position step backward out of a table cell's first paragraph, that
  reversal quietly re-lands exactly back where the search started,
  looking like the key did nothing. Detected via a cheap signal (the
  result's position moved the "wrong" way relative to the requested bias)
  and, when it fires, resolved instead by `climbToGap` — walking outward
  through each enclosing block boundary checking for a dead-end neighbor,
  the same gap a shallower case reaches in one hop directly.
- **Up/Down arrow never stopped at a gap cursor at all**, unlike Left/Right
  — `moveVertical` (`hitTest.ts`) is purely glyph-run/line based, and a
  dead-end block contributes no glyph run of its own, so it was silently
  skipped rather than landing on the same gap a horizontal move would.
  Fixed by falling back to the same shared `climbToGap` whenever the line
  search finds nothing further in that direction.
- `setSelectionAt` also gained a direct `gapAllowed` check on the exact
  requested position *before* any bias-guessing — `selectionNear`'s bias is
  necessarily a guess when the caller didn't move character-by-character
  (Ctrl+Home/End, `moveVertical`'s own resolved target), and guessing wrong
  could walk an already-exact gap position back off it into adjacent real
  text instead.

Click-to-gap-cursor is in scope for images specifically (`hitTestPoint`
resolves a click inside an image's painted bounds to whichever edge —
before/after — is closer) but not yet generalized to the empty page-space
around a trailing table/hr/page_break, which has no single bounding-box
`DisplayItem` to hit-test against the way an image does — a stated, narrower
scope limit, not an oversight.

### 15.1 Follow-up bugs: table navigation, adjacent dead-ends, and undeletable blank lines

A follow-up pass (same session, after real-world use surfaced "cursor
behaves weirdly" and "cannot type text if two tables/images are adjacent")
found six more real bugs, none in the `GapCursor`/`climbToGap` machinery
itself — all in how table navigation and the dead-end-adjacency check
around it were (or weren't) wired up:

- **(A) Cross-table column collision.** `moveVertical`'s "same column,
  adjacent row" search (`hitTest.ts`) matched on grid column index alone —
  `cellBounds` carries no table identity — so it could walk straight from
  one table's last row into a same-column cell of a completely unrelated
  *later* table, skipping over real content (a paragraph) genuinely
  between them. Fixed by resolving each candidate's enclosing table via
  `findTableLocationAt` (the same disambiguation `caretGeometry.ts`'s
  `cellSelectionRectsFor` already used) and requiring it to match.
- **(B) Sticky-x re-hit landing in the wrong column.** `moveVertical`'s
  final re-hit-test called `hitTestPoint` with only `(pageIndex, x, y)`,
  discarding which cell the column search had already committed to —
  `hitTestPoint`'s own independent geometric x/y re-derivation could pick
  a *different* cell (e.g. sticky-x from a wide colspan header overshooting
  a narrower cell below). Fixed with an optional `preferredCellBounds`
  parameter that skips geometric re-derivation entirely when the caller
  already knows the exact cell.
- **(C) Direction inversion on uneven wrapped rows.** `layoutTable` emits
  row-major, but within one row each cell's own wrapped lines are pushed
  contiguously before the next cell's — so at a table's top/bottom row, an
  earlier column wrapping to more lines than the current column could sit
  earlier in array order despite being visually *below* the current line,
  making Up move the caret down (or vice versa). Fixed by making the
  fully-unrestricted line search direction-aware (page order first, then
  actual Y direction on the same page) instead of trusting raw emission
  order.
- **(D) `insertTable` silently dropping a second table.** Calling Insert
  Table while already inside another table's cell called
  `replaceSelectionWith` unconditionally — `table_cell`'s content is
  `"paragraph+"` and it's `defining: true`, so ProseMirror's fitting logic
  finds no valid slot for a nested `table` and drops the insert step
  entirely: no error, no visual change, nothing happens. Fixed by
  detecting the enclosing table (`findTableLocation`) and inserting the
  new table as a sibling right after it instead.
- **(E) The actual root cause of "cannot type between two adjacent dead-end
  blocks."** Every fix above still didn't explain the reported symptom for
  two tables with *nothing* between them — because `TextSelection.near`
  never bounces crossing straight from one table into a directly-adjacent
  one: real, reachable content (the next table's own first cell) sits
  right there, so the *existing* gap-cursor fallback (built entirely
  around "nothing reachable this way at all") never had a reason to fire.
  The boundary between the two tables was structurally unreachable by any
  means — not a corner case of the existing machinery, a genuine gap in
  it. Fixed with a new `climbToDeadEndAdjacency` (`gapCursor.ts`): like
  `climbToGap`, but only returns a stop when continuing further would lead
  straight into *another* dead-end block (or off the document edge) —
  critically NOT when a normal, directly-typable paragraph sits on the far
  side, which is what makes it safe to check *proactively*, before ever
  asking `TextSelection.near`, unlike every other gap-cursor check in this
  file which is reactive (only consulted after the normal search already
  came back empty). Wired into `moveHorizontal` (`state.ts`) directly, and
  into `moveVertical`'s "exiting this table" branch — seeded from the
  table's own known structural boundary there, not the raw sticky-x caret
  position, since `climbToGap`'s "is there more content this way" check
  only makes sense character-by-character, the way horizontal movement
  reaches it. Also closed the matching **click** gap: `hitTestPoint` gained
  `findTableGapAt`, which reconstructs each table's bounding rect by
  grouping this page's cell runs by enclosing table and checks proximity
  to top/bottom edges — retiring the "not yet generalized to tables" scope
  limit noted above.
- **(F) An empty paragraph next to a dead-end block had no way to be
  deleted.** `deleteForward`/`deleteBackward`'s "caret right before/after a
  leaf sibling" branch fires whenever the cursor sits at the start/end of
  its own paragraph — true for a genuinely *empty* paragraph too, since its
  content size is 0. So Delete on a blank line right before an image
  deleted the *image*, not the blank line — and Backspace couldn't help
  either when the blank line was the document's first block (nothing
  before it to merge into). There was no way to remove it at all. Fixed by
  checking for a genuinely empty textblock *first*: when it sits next to a
  `CURSOR_DEAD_END_TYPES` neighbor, Backspace/Delete now removes the empty
  block itself and leaves a `GapCursor` beside the dead-end block, the same
  place the same keystroke would land once the blank line is already gone.
  Scoped to top-level blocks only (`parentDepth === 0`) — a nested
  container like a `list_item` can require a leading paragraph
  specifically, which this doesn't try to second-guess.

Permanent regression coverage: `tables.spec.ts` T21-T25 (A-D), `gap-cursor
.spec.ts` G8-G12 (E, F).

### 15.2 Two more follow-ups: vertical navigation stuck at a gap, and horizontal_rule's missing click target

Continued real-world use surfaced two more bugs, both distinct from 15.1's
six:

- **(G) `moveVertical` re-deriving the SAME gap forever instead of
  continuing past it.** Reported as "insert two tables, go to the last
  cell of the first, press Down, the cursor doesn't move" — Down (and Up)
  from a `GapCursor` position got permanently stuck, for *any* dead-end
  adjacency, not just tables. Root cause: a gap position has no glyph run
  of its own, so `moveVertical`'s current-run lookup (`findRunContaining`)
  falls back to "nearest run by distance" — which resolves to the SAME
  side regardless of `direction` (whichever run happens to be closest,
  deterministic either way for a position exactly at a boundary), so every
  further press just re-derived the identical gap. Fixed by handling a gap
  starting position explicitly at the top of `moveVertical`, before the
  generic lookup: resolve the neighbor node in `direction` directly from
  the doc (`$pos.nodeAfter`/`nodeBefore`) and either land inside a `table`
  neighbor's first/last row (via `posInCell`, matching the same "enter at
  the near edge" convention `insertTable` already uses), or step to
  `pos ± 1` for anything else — correct for both an atomic leaf (image/hr/
  page_break, always nodeSize 1, so this lands exactly on its far
  boundary) and an ordinary block (landing just inside its first/last
  content), with the caller's own `gapAllowed`/`selectionNear` resolution
  downstream deciding whether that position is itself another gap or real
  text. This changed (corrected) how many keypresses it takes to cross a
  *trailing* gap specifically — entering a table from its own trailing
  edge now lands in the last row first, rather than skipping it via the
  old nearest-fallback's incidental (never deliberate) behavior — so
  `gap-cursor.spec.ts` G8 and `tables.spec.ts` T21/T25 were updated to
  loop-and-probe for the expected outcome rather than assume a fixed
  keypress count, the same defensive style G6 already used for Ctrl+End's
  own table-arithmetic-dependent landing.
- **(H) `horizontal_rule` had no click target at all.** Reported as "can't
  place the cursor between the rules if they're adjacent." Unlike an image
  (`ImageItem` carries its own `docPosStart`/`docPosEnd`) or a table (after
  15.1(E)'s `findTableGapAt`), a horizontal_rule's `emitHorizontalRule`
  pushed a bare `"rect"` `DisplayItem` with no document position
  whatsoever — explicitly documented as "invisible to hit-testing," a
  known, never-fixed limitation predating this session. A click near a
  rule always fell through to whichever paragraph line was nearest in Y,
  never a gap cursor — and between two *adjacent* rules there's no nearby
  paragraph at all to fall back to, so the click landed nowhere useful.
  Fixed by adding optional `docPosStart`/`docPosEnd` fields directly to
  `RectItem` (`displaylist.ts`) — left unset for the type's other use
  (table cell border rects), set only by `emitHorizontalRule` using the
  same atom/leaf convention `emitImage` already established (nodeSize 1,
  so `contentStart - 1`/`contentStart` are its only two boundary
  positions). `hitTest.ts` gained a `hitRule` check mirroring `hitImage`,
  with a generous vertical tolerance (the rule's own painted thickness is
  1pt, far smaller than the ~8pt gap actually reserved around it that a
  real click lands in). Keyboard navigation between adjacent rules already
  worked once (G) landed — this was purely the click path.

Permanent regression coverage: `gap-cursor.spec.ts` G13-G14 (G),
`horizontal-rule.spec.ts` HR6-HR9 (H).

### 15.3 Chains of three or more adjacent dead-end blocks

Both 15.2 fixes only handled a chain of exactly TWO adjacent dead-end
blocks — reported as "still can't place cursor between multiple horizontal
rulers, not by clicking nor by up/down or left/right" once real three-rule
documents were tried. Two more distinct bugs, one per remaining axis
(click was already fine — see below):

- **(I) `moveHorizontal` couldn't cross a SECOND internal boundary.** The
  proactive check only ran `!(selection instanceof GapCursor)` — so it
  caught the first gap in a chain (from real text) but, once already
  sitting in that gap, further presses fell straight to plain
  `selectionNear`, whose `TextSelection.near` walks through any number of
  further same-type dead-end blocks to whatever real text eventually
  follows — silently skipping every internal boundary after the first.
  Fixed with a second, `GapCursor`-specific branch: seed
  `climbToDeadEndAdjacency` from the immediate neighbor's own FAR boundary
  (`± neighbor.nodeSize`, not `± 1` — correct for a table neighbor too,
  not just an atomic one), so it can tell whether that neighbor is ALSO
  directly followed by another dead-end (stop) or by real content (fall
  through to the ordinary path, which then crosses straight into that real
  content in one step — an intentional, pre-existing asymmetry: crossing
  OUT of a chain into real text has never shown a separate "exit" gap, only
  entering one does; see G2's own comment on this).
- **(J) `moveVertical` had never actually handled a non-table dead-end
  block with real content beyond it AT ALL, chain or no chain.** This
  turned out to be more fundamental than 15.2(G): the line-search there
  finds the "next distinct Y" glyph run in `direction`, and a dead-end
  block other than a table contributes NO glyph run — so exiting a
  textblock straight toward even a SINGLE image/hr/page_break (not just a
  chain) silently skipped over it entirely, landing directly in whatever
  real text came after, no gap ever shown. (The already-fixed table case
  never had this problem: a table's own cells DO have glyph runs, so the
  search already "just finds" them.) Fixed by adding a same-textblock line
  search (mirroring the table-cell case) followed by, once that textblock's
  own lines are exhausted, a `climbToGap` check seeded from the
  textblock's own boundary — deliberately the PLAIN check, not
  `climbToDeadEndAdjacency`: a single adjacent dead-end needs to stop here
  (unlike 15.2(G)'s horizontal case), specifically excluding a table
  neighbor (which should keep entering directly via its own glyph runs,
  not stop at a gap first). Left as a stated, accepted simplification:
  unlike horizontal, this makes vertical stop once more when finally
  EXITING a chain into real text (no attempt was made to replicate
  horizontal's "skip the exit gap" behavior for vertical, which would
  require the custom display-list line-search to understand "keep
  searching past this atom for the next real line" — a materially bigger
  change for a difference few users would ever notice).
- Click was already fine for chains of three: 15.2(H)'s `hitRule` checks
  each rule's own `RectItem` independently, so it was never chain-length-
  dependent to begin with — confirmed, not fixed, via a new regression
  test (HR12).

Permanent regression coverage: `horizontal-rule.spec.ts` HR10 (I), HR11
(J), HR12 (click, confirms already-working).

### 15.4 Gap cursor between two adjacent rules was logically correct but rendered in the wrong place

Follow-up report after 15.3 landed: "the cursor position internally seems
correct — pressing Up twice and typing works — but visually the cursor is
below the bottom horizontal rule, not between them." A genuinely separate
bug from all of 15.1-15.3: `selectionNear`/`GapCursor` (`gapCursor.ts`) had
the right doc position the whole time (confirmed: HR7/HR9/HR10 all already
covered the *logical* position and passed); the bug was entirely in
`caretGeometry.ts`'s `gapCursorRectFor`, which computes the on-screen rect
for the little horizontal gap-cursor indicator. That function only had
doc-position-aware handling for `ImageItem` (added when block images
landed); a gap beside a `horizontal_rule` fell through to `caretRectFor`'s
generic "nearest glyph run" fallback — and since neither rule in a
`[hr, hr]` pair contributes a glyph run, "nearest run" resolved to whatever
real paragraph came after both rules, rendering the indicator down there
instead of in the visual gap between the rules.

Fixed by giving `gapCursorRectFor` a second doc-position-aware branch,
mirroring the existing `ImageItem` one, using the `RectItem.docPosStart`/
`docPosEnd` fields 15.2(H) already added to horizontal_rule's own paint
item for `hitTest.ts`'s click handling — no new fields needed, just a new
reader of the ones already there. A gap position that sits between two
adjacent rules matches BOTH the earlier rule's `docPosEnd` and the later
rule's `docPosStart` at once; the fix averages their edges so the indicator
centers in the visual gap rather than snapping to whichever rule the scan
happens to hit first. Table and page_break gaps still fall back to
`caretRectFor`'s approximation, same as before — out of scope for this fix,
not reported as broken.

Confirmed as a real regression (not just a hypothetical) by reverting the
fix locally and re-running the new test below against the unmodified
`caretGeometry.ts`: the rendered indicator's y-offset was off by ~21px
(snapped to the "After." paragraph) versus the y-offset an actual click on
the same gap reaches; with the fix, the two match.

Permanent regression coverage: `horizontal-rule.spec.ts` HR13 — reads the
real `.gap-cursor` DOM element's on-screen position after a keyboard
arrival and asserts it's within a few pixels of where an independent click
sweep proves the same gap is actually clickable, rather than trusting
`gapCursorRectFor`'s own output as ground truth.

### 15.5 The same mispositioning, for the gap cursor after a table

Immediate follow-up to 15.4, same report style: "inside a table the gap
cursor at the bottom is not rendering where it should be, it's currently
rendering inside at the top of the last cell." Identical root cause —
`gapCursorRectFor` had no doc-position-aware branch for `table` either (its
`DisplayItem`s carry no doc-position info of their own, same as before
15.4 fixed the `horizontal_rule` case) — but a different fix shape, since
unlike a rule's `RectItem`, a table has no single paint item covering its
whole extent to read `docPosStart`/`docPosEnd` off of.

Fixed with a new `tableRowBounds` helper that unions the `cellBounds`
already carried by every cell's own glyph runs (`GlyphRunItem.cellBounds`,
`{x,y,w,h,row,col}` — no schema/layout change needed, this data already
existed for cell-selection rendering) across the table's TOP row (for a gap
found before the table) or BOTTOM row (after it), matched to the correct
table via `findTableLocationAt` on each run's own doc position — necessary
because two different tables' cells share the same row/col numbering, so a
bare geometric union across the whole displayList would blend unrelated
tables together. `gapCursorRectFor`'s signature gained a `doc: PMNode`
parameter to support this (needed to resolve `pos`'s neighboring node type
and, for the "after" case, to walk back `tableNode.nodeSize` to the
table's own start) — its one caller (`main.ts`) updated to pass
`editorState.doc` through.

The "before a table" half of this fix is believed correct but currently
unreachable through any actual interaction: unlike horizontal_rule/image,
a table has real content of its own, so both `ArrowDown` and `Ctrl+Home`
already enter it directly (its first cell) rather than stopping at a gap
first — confirmed empirically (tried both, from a table-first document,
against current code) before deciding not to force a test around a state
nothing in the app can currently produce. If a future path ever creates
one (e.g. some new click-to-gap-above-a-table affordance), the code is
already there to render it correctly.

Confirmed as a real regression the same way as 15.4: reverted the fix
locally, re-ran the new test below against unmodified code, watched it
fail (indicator's y sat above the last row's own cell-center ground
truth, i.e. inside the cell, not below it), then confirmed it passes with
the fix restored.

Permanent regression coverage: `tables.spec.ts` T26 — same
`.gap-cursor`-vs-independent-ground-truth technique as HR13, using
`pointForCell` for the ground truth this time. One trap hit and fixed
while writing it: `pointForCell`'s `yPt` is in raw document points, and
`pointEntryToViewport` (which converts a point to real screen pixels)
scrolls the page wrapper into view as a side effect — reading
`.gap-cursor`'s own pixel position *before* calling it compared numbers
from two different scroll positions and silently passed even against the
buggy code. Reordered so the scroll-triggering call happens first and both
measurements are read once the page has settled.

### 15.6 Gap cursor visibility, and a real layout bug hiding underneath it

Two follow-up reports in quick succession. First: "the gap cursor has
lower visibility because it is appearing on the edge of something like an
image or table." Fixed with a pure CSS change (`index.html`'s
`.gap-cursor` rule) — thicker bar, a white halo (`box-shadow`) so it
reads against any underlying color including a dark photo, and small
end-cap ticks for a more standard gap-cursor silhouette. No position/
geometry changes; 15.4/15.5's placement fixes are untouched, and no test
needed updating since none inspect the element's rendered height.

Second, arriving right after: "i inserted an image and table, they are
placed very close, no gap between them." A genuinely different, deeper
bug than the visibility one — not about the *indicator*, but the
*document's own layout*. `layoutBlockChildren` (`layout.ts`) adds
`style.paragraphSpacingPt` after every block type except `image`:
paragraph/heading get it added directly at the call site, `table` and
`horizontal_rule` add their own internally — but `emitImage` never got
it, an oversight (not a deliberate design choice, unlike the
zero-gap-between-two-rules-INSIDE-their-own-fixed-band case, which is
intentional). The result: any block placed right after an image rendered
genuinely pixel-flush against it, not just "hard to see a cursor there"
— there was no blank space to render a cursor IN. Fixed with a one-line
addition at `layoutBlockChildren`'s single `emitImage` call site,
mirroring the pattern paragraph/heading already use.

Confirmed as a real, measurable layout bug (not just a cursor-rendering
one) by reading actual on-screen geometry before writing the fix: added
`window.__blankSheetPointForImage` (mirroring the existing
`__blankSheetPointForCell` debug hook) to read an image's own real
bottom edge off its `ImageItem`, then compared it against a following
table's first-row position. Measured 22px of separation unfixed vs.
35px fixed, for a 30pt-tall image with the default 10pt
`paragraphSpacingPt` — exactly the expected 10pt × (96/72) delta.

A click-reachability test (the G9/HR9 pattern used for 15.1-15.3) was
tried FIRST here and rejected after empirical testing showed it doesn't
actually discriminate: a click near an image's own edge already resolves
to a gap cursor via `hitTest.ts`'s tolerance-based image edge detection,
independent of whether real visual space exists there — so the
click-sweep version of this test passed identically on both the buggy
and fixed code. The real geometry comparison above is what actually
catches the bug; confirmed by reverting the fix locally and watching the
new test fail (22 vs. the same 28px threshold) before re-confirming it
passes restored.

Permanent regression coverage: `gap-cursor.spec.ts` G15, plus the new
`__blankSheetPointForImage` debug hook (`main.ts`) and its `pointForImage`
e2e wrapper (`helpers.ts`), both written to mirror the existing
per-cell/per-text equivalents rather than introduce a new pattern.

### 15.7 Gap-cursor indicator now centers in the space between two dead-end blocks, not flush on one edge

Immediate follow-up once 15.6's image spacing fix landed: "can you make
the gap cursor vertically centered since its now touching either top or
bottom." Before, `gapCursorRectFor` resolved an image/rule/table gap by
finding ONE side's edge and rendering flush against it — correct for a
leading/trailing gap at the document's own edge (nothing to center
against there), but for a gap flanked by two dead-end blocks on both
sides (the image-then-table case 15.6 just gave real blank space to,
plus the pre-existing two-rules case) it meant sitting right on top of
whichever block's edge the code happened to check first, rather than in
the middle of the space.

The two-rules case already averaged both sides (a special-cased branch
added in 15.4) — this generalizes that same idea into a single
`edgeAt(displayList, doc, pos, bias)` helper that resolves the near edge
of WHATEVER dead-end block sits on one side of `pos` (image/rule/table,
reusing 15.4-15.6's own per-type logic), called once for `before` and
once for `after`. `gapCursorRectFor` itself collapsed from three
sequential per-type loops into: read both sides, average when both
resolve, fall back to whichever one edge resolves when only one side has
a neighbor (the doc-edge case, unchanged — nothing to center against),
fall back to `caretRectFor`'s approximation when neither resolves
(page_break, still unhandled). This wasn't just additive — it's a real
simplification, since the old code's image/rule/table branches each
independently reimplemented roughly the same "does docPos match, which
side" logic the new helper now does once.

Verified the refactor didn't change behavior anywhere it shouldn't have
by re-running the FULL existing gap-cursor-position test suite (HR13,
T26, G1-G15) unchanged — all passed, since two-rules averaging and every
doc-edge flush case are exactly reproduced by the new general code path,
not just similar to it.

Permanent regression coverage: `gap-cursor.spec.ts` G16 — reads the real
`.gap-cursor` element's position for an image-then-table gap and asserts
it sits measurably below the image's own bottom edge AND measurably
above the table's first row, rather than flush against either; confirmed
failing against the pre-refactor code (indicator flush on the image's
edge) before verifying it passes with the fix.

## 16. Spellcheck

Requested outright ("implement spellcheck"), not a bug report. Scope was
confirmed up front rather than assumed: squiggly-underline detection
PLUS click-for-suggestions (a popup with up to 5 corrections, "Ignore",
"Add to Dictionary"), not detection-only.

**Real hunspell-style checking, not a flat word list.** `nspell` (pure
JS, one tiny dependency) plus the `en_US` hunspell dictionary from the
`dictionary-en` package — affix-rule based, so "running"/"cats"/
"editor's"/"don't" all check correctly via inflection rules rather than
needing every inflected form spelled out in a flat list. Chosen over a
plain `Set<string>` word list (e.g. `word-list`/`an-array-of-english-
words`) specifically because those over- and under-flag real inflected
forms; this project's own established tolerance for real dependencies
when they buy real correctness (HarfBuzz WASM for shaping, not a
hand-rolled approximation) made the more "real" choice the natural one
here too.

**The dictionary files are vendored as static assets, not imported as
the `dictionary-en` npm package at runtime.** `dictionary-en@4`'s own
JS entry point does `await fs.readFile(new URL(...))` at MODULE LOAD
TIME — `node:fs/promises`, Node-only, no browser equivalent, and Vite
can't bundle it for a browser target. Rather than fight that (a relative
path into `node_modules` bypassing the package's "exports" restriction
would work but is fragile — pnpm's node_modules layout, Vite's `fs.allow`
sandboxing), `index.aff`/`index.dic` are copied once into
`apps/poc-demo/public/dictionaries/en.{aff,dic}` (plus their license)
and fetched at runtime the exact same way `loadFont` already fetches
`/fonts/*.ttf` — same pattern, same directory-of-static-binary-assets-
checked-into-git convention already established for fonts. `nspell`
itself IS a normal npm dependency (`@types/nspell` too) — only the
dictionary DATA needed vendoring, not the spell-checking logic.

**Editor-only, never in the DisplayList or PDF export** — the squiggle
is a DOM overlay div, exactly like caret/selection/search-highlight
(`overlay.ts`'s own doc comment: "not drawn into the canvas or the
exported PDF... a deliberate boundary, not an oversight"). `renderSpell
check` is structurally `renderSearchHighlights` with one difference:
`pointer-events: auto` (every other overlay element is
`pointer-events: none`) so a squiggle can be clicked — its own
`mousedown` handler `stopPropagation`s/`preventDefault`s so that click
doesn't ALSO reach the canvas underneath and move the text caret.
Confirmed with a PDF/canvas diff-check test (SC7) that misspelled text
present in the doc doesn't change the diff's usual antialiasing-fuzz
baseline at all.

**Geometry**: `caretGeometry.ts`'s `spellcheckRectsFor` is structurally
`selectionRectsFor` (same per-run `xForPosInRun` clipping for a
`[from, to)` span) but positions the rect near the baseline
(`SPELLCHECK_OFFSET_RATIO = 0.22`, deliberately below
`canvasRenderer.ts`'s own `UNDERLINE_OFFSET_RATIO = 0.12`) so a squiggle
under underlined-and-misspelled text doesn't visually merge with the
underline itself. The squiggle shape itself is a small repeating SVG
wave tile as a CSS `background-image` (`.spellcheck-squiggle`), not a
straight line — reads unambiguously as "spelling issue" rather than
another underline/strike variant.

**Word tokenization is deliberately NOT `state.ts`'s existing
`classify`/`wordBoundaryForward` word-navigation tokenizer.** That one
has no reason to treat an apostrophe as part of a word (Ctrl+Right
stopping mid-contraction is fine); a spellchecker needs "don't" and
"editor's" tokenized as ONE unit or every contraction in normal prose
would falsely flag. `spellcheck.ts` has its own small
`[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*` pattern instead of reusing/
generalizing the navigation one.

**Performance: per-paragraph caching by node identity**, the exact same
free reference-equality trick `layout.ts`'s own `LayoutCache.paragraphs`
(`WeakMap<PMNode, CachedParagraph>`) already relies on — ProseMirror
reuses node references for any subtree a transaction didn't touch, so
re-running spellcheck after every keystroke only re-tokenizes and
re-checks the paragraph(s) that actually changed, not the whole
document. Cached values store positions RELATIVE to the paragraph's own
text (not absolute doc positions), so a cache hit stays valid regardless
of where the node currently sits after edits elsewhere shift positions
around it. The session's "Ignore" list is filtered in AFTER the cache
lookup rather than baked into the cached value, so ignoring a word never
needs to invalidate anything; "Add to Dictionary" (`spell.add`, which
really does change what the SAME word checks as everywhere) has no
cheap way to know which cached paragraphs reference it, so it drops the
whole cache at once (`resetMisspellingCache`) — the same wholesale-
invalidation trade-off `layout.ts`'s own cache makes on a font/width
change, justified the same way: rare action, cheap enough to just redo.

**Session-only state (ignored words, dictionary additions), matching
`zoom.ts`'s own explicit "session-only... not persisted to localStorage"
precedent** — this app has no other persisted-preference mechanism to be
inconsistent with, so introducing one just for spellcheck felt like
scope creep beyond what was asked. A natural follow-up if wanted.

**A real risk surfaced and specifically checked for, not just assumed
away**: the demo fixture's own prose text contains genuine dictionary
misses (HarfBuzz, WebAssembly, TrueType, OpenType, CFF, DOM, Bezier,
kerning, antialiasing, and a few more) — meaning many EXISTING e2e
tests, which load the default demo doc, now render squiggles over real
words in it. Since squiggles are the one overlay element with
`pointer-events: auto`, there was a real risk of a squiggle intercepting
a click some OTHER, unrelated test aims at a specific word. Checked by
running the entire existing suite unchanged after landing the feature —
215 passed (207 previously existing + 8 new), 0 failures — the
squiggle's own vertical positioning (low, near-baseline) versus where
existing tests click (line/cell CENTER, via `pointForText`/
`pointForCell`) turned out not to collide in practice, but this was
verified empirically, not assumed.

Permanent regression coverage: `spellcheck.spec.ts` SC1-SC8 — squiggle
appears for a misspelled word and not a correct one (SC1), clicking one
opens suggestions (SC2), clicking a suggestion replaces the word and
clears its squiggle (SC3), Ignore clears every occurrence without
touching doc text (SC4), Add to Dictionary clears it and stays clean for
a FRESH occurrence typed afterward — confirming a real dictionary
addition, not a one-off filter (SC5), a newly-typed misspelling is
flagged dynamically, not just at initial load (SC6), PDF/canvas diff
stays at its normal fuzz baseline with misspelled text present (SC7),
and Escape/outside-click closes the popup with no side effects (SC8).

## 17. Markdown import/export

Added `markdown.ts` (export) plus an `Import MD`/`Export MD` button pair
wired the same way as every other import/export path — `marked` converts
the picked `.md` to HTML, fed through the exact same `parseHtmlToNodes`
pipeline DOCX/ODT import already use; export walks the doc directly
(mirroring `serializeDocToHtml`'s own shape) and downloads the result.

**Fidelity choice, asked rather than assumed**: this schema supports
formatting CommonMark has no native syntax for at all — underline, super/
subscript, color, font family/size, small-caps/all-caps, paragraph
alignment and indentation, tab stops, page breaks, and merged table
cells. Two directions were on the table: drop all of it for clean,
portable plain-text markdown, or fall back to raw embedded HTML for
whatever markdown can't express (CommonMark passes inline/block HTML
through untouched by design, so this is a legitimate, spec-compliant
technique, not an abuse of the format). Asked the user directly; picked
**rich fidelity via embedded HTML**, matching the lossy-but-best-effort
stance DOCX/ODT import already take, just in the opposite direction.
Concretely: `**bold**`/`*italic*`/`~~strike~~` use native syntax;
underline/superscript/subscript/the aggregated font-size-color-family-
caps span use raw *inline* HTML tags (`<u>`, `<sup>`, `<span
style="...">`) mixed directly into an otherwise-markdown-syntax line —
CommonMark recognizes a raw HTML tag appearing inline and keeps
processing the REST of that line as ordinary markdown around it, so
`**bold with <u>underline</u> inside**` still gets bold-parsed. A
paragraph/heading with non-default alignment/indent/tab-stops has no
per-run way to express that at all, so the whole block is emitted as a
raw HTML *block* instead (`<p style="...">`/`<h#
style="...">`, exactly `odtImport.ts`'s own `paragraphToHtml` shape) —
which matters because a `<p>`/`<h1>`-`<h6>` tag STARTING a line is one of
CommonMark's own HTML-block tag names, and content inside an HTML block
is taken as literal HTML through to the next blank line, NOT reprocessed
as markdown. That distinction (inline raw HTML vs. block-starting raw
HTML) is why `renderMarkdownRun` (markdown-syntax-aware) and
`renderTextNode` (pure HTML, re-exported from `clipboard.ts`) are two
separate functions rather than one — mixing markdown syntax inside a
raw HTML block would come through as literal, unrendered asterisks.

**Tables are always a raw HTML `<table>`**, reusing `serializeTable`
from `clipboard.ts` unchanged — never GFM's pipe-table syntax. This
schema has no header-row concept at all (no `table_row` is ever marked
as a header), and GFM's pipe syntax mandates exactly one header row
followed by a delimiter row; forcing the first row into that role would
misrepresent an ordinary data table as having header semantics it
doesn't have, and pipe tables have no way to carry `colspan`/`rowspan`
either. Reusing `serializeTable` directly (rather than a parallel
implementation) means table export can't drift from HTML export's own.

**Images round-trip via `data-width-pt`/`data-height-pt`**, the same
"custom data attribute for something CSS/HTML has no vocabulary for"
convention `data-tab-stops` already established for the ruler. Standard
`width`/`height` px attributes are ALSO emitted (derived from the same
pt values) so a foreign renderer — GitHub, a plain-text viewer's HTML
passthrough — still displays a sensibly-sized image, not just this
app's own reimport path. This needed genuinely new capability, not just
reuse: `walkHtml` (`clipboard.ts`) previously dropped every `<img>` tag
outright ("anything else... is dropped as a tag"), meaning DOCX/ODT
import silently lost embedded images too — now fixed as a side effect,
since the same `parseImageElement` path serves all three importers. Only
a `data:` URI produces a real image node (an external `http(s)` src
isn't something this app's renderer can paint per schema.ts's own "src
is always a base64 data: URI, never a blob: or remote URL" invariant),
so a plain web page's own "Copy" — which paste already had to handle —
is unaffected; `naturalWidthPx`/`naturalHeightPx` are derived from the
resolved point size rather than actually decoded (schema.ts already
documents those two attrs as "not read by layout itself", kept only for
a future resize feature), keeping `parseHtmlToSlice` fully synchronous,
which the Ctrl+V paste path it's shared with requires.

**A latent whitespace bug, generalized and fixed at its root this time**:
`walkHtml` never filtered whitespace-only text nodes, but every existing
HTML producer (mammoth, `odtImport.ts`, this app's own `serializeSliceToHtml`)
concatenates block-level HTML with no separator, so the gap went
unexercised until now — §10 above documents the SAME class of bug hit
twice already (`convertOdtToHtml`'s own template literal, fixed at the
*producer*, twice, once for the leading gap and once for the trailing
one found later in §14). `marked`'s own HTML output is pretty-printed
with real newlines between block tags, and without a fix, EVERY block
boundary in an imported markdown doc would materialize as a spurious
extra paragraph containing just `"\n"`. Fixed once at the *consumer*
this time (`walkHtml` itself skips a text node whose content is entirely
whitespace) rather than patching another producer — closes the gap for
every current and future HTML source, not just this one. Verified via
the project's usual revert-and-confirm-fail discipline: reverting the
one-line filter reproduces exactly 2 extra spurious paragraphs in a
3-node round-trip doc (MD8 asserts `content` has length 3, not 5).

Permanent regression coverage: `markdown.spec.ts` MD1-MD9 — native
syntax for headings/bold/italic/strike (MD1), raw inline HTML fallback
for underline/color (MD2), raw HTML block fallback only for non-default
paragraph alignment, plain text otherwise (MD3), nested list indentation
(MD4), tables always raw HTML with colspan preserved (MD5), `---` for
`horizontal_rule` (MD6), import produces real structure — heading/bold/
list/table nodes, not just visible text, mirroring `import-docx.spec.ts`'s
own ID1 pattern (MD7), a full export-then-reimport round trip preserving
alignment/underline/image dimensions AND catching the whitespace
regression above (MD8), and canvas/PDF rendering agreement on imported
content, mirroring ID2 (MD9).

## 18. ODT export

Added `odtExport.ts` (`serializeDocToOdt`) plus an `Export ODT` button.
Unlike markdown, ODF has a native representation for everything this
schema carries — bold/italic/underline/strike/super/subscript, color,
font size/family, small-caps/all-caps, paragraph alignment/indent/tab
stops, headings, nested lists, tables with `colspan`/`rowspan`, images,
horizontal rules, and page breaks — so there's no HTML-fallback
compromise to make here the way markdown export needed. The output is a
real `.odt` (a zip built with `JSZip`, the same library `odtImport.ts`
already reads with): a `mimetype` entry stored uncompressed and written
first (per the ODF spec, so format-sniffing tools can read it without
inflating anything), `META-INF/manifest.xml`, `content.xml`,
`styles.xml` (a minimal `office:document-styles` carrying the doc's own
page size/orientation/margin from `pageSettings.ts`, so the exported
file's page geometry matches what this app actually shows), `meta.xml`,
and one `Pictures/imageN.png`/`.jpg` per embedded image.

**Flat text-properties, not nested tags**: ODF has no equivalent of
`<strong><em>...` — every run's full mark set (bold, italic, underline,
strike, super/subscript, size, color, family, caps) collapses into ONE
`style:text-properties` element, referenced by a single `<text:span
text:style-name="Tn">`. `getTextStyleName` reads every mark directly
(rather than reusing `clipboard.ts`'s tag-wrapping `renderTextNode`) and
dedupes on the combined tuple, same "reuse an identical style" instinct
`markdown.ts`'s run renderer already has, just applied to ODF's
flat-style model instead of nested HTML tags.

**Tables reconstruct ODF's covered-cell placeholders from
`computeTableGrid`**: this schema's `table_row` (like plain HTML) has no
placeholder for a grid position covered by an earlier row's `rowspan` —
`computeTableGrid` (`tableUtil.ts`, the same TableMap-style structure
`moveVertical`/column-resize already rely on) is what reconstructs which
positions those are. ODF, unlike HTML, actually requires an explicit
`<table:covered-table-cell/>` for each one, or a real consumer's column
count goes out of sync. `tableToOdt` walks the grid column-by-column per
row, emitting a real `<table:table-cell>` (with
`table:number-columns-spanned`/`-rows-spanned`) wherever a placement
starts, and a `<table:covered-table-cell/>` everywhere else.

**A confirmed, non-obvious ODF rendering bug, found via real LibreOffice
output, not just this app's own reader**: a nested list rendered as a
plain "1." fallback numbering in LibreOffice — even a bullet nested
under a bullet — until every `text:list-style` referenced by ANY nested
list defined an entry for every nesting depth actually used, not just
`text:level="1"`. A brand-new `<text:list>` starting inside a
`text:list-item` does NOT reset which level of its referenced
list-style gets looked up; the DOCUMENT's nesting depth picks the level,
regardless of how many separate `<text:list>` elements are involved.
Confirmed by hand-editing a real exported `.odt`'s `content.xml` and
round-tripping it through `soffice --headless --convert-to pdf`
(rendering to actual pixels, not trusting a text-only conversion) both
before and after adding a `text:level="2"` entry. A second, separate
fix was needed even after that: nesting depth also needs increasing
`text:space-before` per level, or every depth renders flush against the
same left margin. `bulletListStyleXml`/`numberListStyleXml` pre-define
`MAX_LIST_LEVEL` (10) levels for exactly this reason — not simply
"reuse the same style name for dedup" the way `getParagraphStyleName`/
`getTextStyleName` dedup elsewhere, but a required workaround for how a
real ODF consumer resolves nesting depth.

**A latent quote-escaping bug in `clipboard.ts`, found via this
feature's own round-trip test**: `buildInlineStyleAttr` (shared by HTML
export and `markdown.ts`'s own run renderer) wrote a run's font-family
as `font-family:"Family Name"` — double-quoted — then wrapped the whole
style string in an ALSO double-quoted `style="..."` HTML attribute. The
family name's own opening quote prematurely terminates the `style`
attribute, corrupting the tag; nothing before this session ever
exercised a font-family round trip through HTML/clipboard/markdown to
notice. `odtImport.ts`'s own new `wrapRun` font-family branch (added for
this feature, to let export→reimport preserve `fontFamily` via ODF's
native `style:font-name`) was written copying that exact same buggy
pattern before the bug was caught. Fixed in both places by single-
quoting the CSS value instead (`parseFontFamilyId`'s existing quote-
stripping regex already handled both quote styles on the read side, so
no read-side change was needed). Verified via the usual revert-and-
confirm-fail discipline: reverting `odtImport.ts`'s fix alone (leaving
`clipboard.ts`'s fixed) reproduces ODT7's exact failure — the
`fontFamily` mark silently missing after a real export→reimport round
trip through the `#importOdtBtn` file picker, not just a unit-level
string check.

**Scope cut, matching `odtImport.ts`'s own existing coverage**:
`horizontal_rule` exports as a paragraph with a bottom border
(`fo:border-bottom`), and `page_break` as an empty paragraph with
`fo:break-before="page"` (confirmed via a real `soffice --headless
--convert-to pdf` render that this actually forces a second page) — but
neither round-trips back through `odtImport.ts` as its own node type on
reimport, same pre-existing gap DOCX/ODT import already has for these
two node types (nothing here regresses it, and nothing here was asked
to fix it either).

Permanent regression coverage: `export-odt.spec.ts` ODT1-ODT8 — the
downloaded file is a real ODF zip with `mimetype` stored uncompressed
first (ODT1), every mark folds into one merged `text:span`/style rather
than nested tags (ODT2), heading level via `text:outline-level` and
alignment via `fo:text-align` (ODT3), the list-level/indent regression
above (ODT4), table `colspan` via `number-columns-spanned` plus a
correctly-placed `covered-table-cell` for a `rowspan` (ODT5),
`horizontal_rule`/`page_break` shapes (ODT6), a full export-then-
reimport round trip through the real `#importOdtBtn` file picker
preserving heading level/alignment, bold/underline/color/`fontFamily`,
nested list depth, table structure, and image dimensions — the test
that caught the quote-escaping bug above (ODT7), and canvas/PDF
rendering agreement on ODT-imported content, mirroring MD9/ID2 (ODT8).
Additionally spot-checked outside the permanent suite (not something
Playwright/jsdom can assert on): a real doc exercising every one of the
above was round-tripped through actual LibreOffice (`soffice --headless
--convert-to pdf`, then rendered to PNG via `pdftoppm`) to visually
confirm bold/underline/color/heading-alignment/nested-bullet-indent/
page-break all render correctly to a real ODF consumer, not just this
app's own lenient reader.

**Addendum — `ordered_list`'s custom `order` (start number) round trip.**
A follow-up bug report: an `ordered_list` starting at a custom number
(e.g. from the "3. " markdown autoformat — see input.ts's
`maybeAutoformatList`) reset to 1 on ODT export→reimport.
`odtExport.ts` never wrote the number at all, and — a deeper gap — even
the SHARED `clipboard.ts` HTML list parser/serializer that
`odtImport.ts` funnels through didn't round-trip it either, meaning
Export HTML and copy/paste of a custom-numbered list lost it too, not
just ODT. Fixed at all three layers: `odtExport.ts`'s `listToOdt` writes
ODF's `text:start-value` on a list's own first `text:list-item` when
`order !== 1`; `odtImport.ts`'s `listToHtml` reads it back off that
first item and re-expresses it as the standard HTML `<ol start="N">`;
`clipboard.ts`'s `serializeList`/`parseListElement` now read/write that
same `start` attribute. Verified against real LibreOffice rendering
(not just this app's own reader) that a custom start value actually
renders starting at the right number. Regression: `export-odt.spec.ts`
ODT4b.

## 19. DOCX export

Added `docxExport.ts` (`serializeDocToDocx`) plus an `Export DOCX`
button, mirroring `odtExport.ts`'s "walk the doc once, hand-roll the
XML, zip it with `JSZip`" shape. The two formats differ in exactly the
two places OOXML's document model is structurally different from ODF's:

**No style-registry needed for run/paragraph formatting.** ODF's
`text:span`/paragraph automatic styles are named, indirect, and have to
be deduped in a registry (`odtExport.ts`'s `getTextStyleName`/
`getParagraphStyleName`); OOXML allows fully local `w:rPr`/`w:pPr` on
every single run/paragraph, so `runPropsXml`/`paragraphPrXml` just
inline the XML directly, no registry at all. `w:rPr`'s children DO have
a required schema order though (rFonts, b, i, caps, smallCaps, strike,
color, sz, u, vertAlign) — `runPropsXml` builds them in exactly that
order, verified via `export-docx.spec.ts`'s DX2 asserting the emitted
order matches a sorted-by-position check, not just presence.

**List nesting flattens to `w:ilvl`, not nested elements.** ODF/HTML
express a nested list as its own element wrapped inside the parent's
`text:list-item`/`<li>`; OOXML has no such nesting at all — EVERY item
of an entire multi-level list, at any depth, is a flat sibling `<w:p>`
in the body, distinguished only by `w:ilvl` on a shared `w:numId`. That
numId's own `w:abstractNum` fixes ONE format per level, globally, for
the whole list tree — `listToDocx` walks the doc's nested
`bullet_list`/`ordered_list` structure once to `collectLevelInfo` (which
type, and which `order`, is used at each depth — first occurrence wins
if a depth is genuinely mixed, a shape unreachable via this app's own
Tab/Shift+Tab nesting), builds one fresh `w:abstractNum`+`w:num` pair
per TOP-LEVEL list (never shared, unlike ODF's reusable L_bullet/
L_number), then a separate `flattenListItems` walk emits the actual flat
`<w:p>` sequence. A custom `order` (see §18's addendum for the identical
ODF feature) becomes `w:start` directly on that dedicated abstractNum's
own level definition — no separate numbering-instance override needed,
since the abstractNum is already exclusive to this one list.

**Headings need a named `Heading1`-`Heading6` style, unlike ODF.**
`<text:h>` is ODF's own distinct element — every ODF-consuming app
(confirmed: real LibreOffice) applies built-in bold/size formatting to
it automatically even with no explicit style reference. OOXML has no
such distinct element at all; a "heading" is just a `<w:p>` that
conventionally references a named paragraph style. Without one, a
reader has nothing telling it to render the text any differently from
body text. `word/styles.xml` explicitly defines `Heading1`-`Heading6`
(`w:styleId` and `w:name` matching Word's own real built-in IDs/names,
so this doesn't rely on a foreign reader's own defaults either) with
`w:b` and a size taken directly from doc-core's own exported
`HEADING_FONT_SIZES` — the single source of truth for what this app
itself actually renders a heading at, so the exported visual weight
can't silently drift from what the canvas/PDF show.

**Tables reuse `computeTableGrid`** (this app's own TableMap-equivalent,
already shared by `moveVertical`/column-resize/`odtExport.ts`'s own
table walk) to reconstruct which grid positions a `rowspan` covers.
OOXML's placeholder for a covered position is
`<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>` — `w:vMerge` with no
`w:val` defaults to "continue" a merge started by an earlier row's
`w:val="restart"`; Word requires at least one block inside every
`w:tc`, so the empty `<w:p/>` isn't optional the way ODF's bare
`<table:covered-table-cell/>` is. `colspan` needs no placeholder in
either format — `w:gridSpan`/`table:number-columns-spanned` both claim
those columns directly on the real cell. Borders (`w:tblBorders`, gray
`#999999`, matching layout.ts's own `TABLE_BORDER_COLOR`) are explicit,
since a bare `<w:tbl>` with no border properties renders borderless in
Word by default — this app's own canvas/PDF rendering always shows
table borders (`layout.ts`'s `TABLE_BORDER_PT`/`TABLE_BORDER_COLOR`), so
omitting them would be a real visual regression versus what the app
itself displays.

**A real bug, found via a genuinely useful design accident**: a
`w:tblBorders` edge (`w:top`/`w:left`/.../`w:insideV`) takes `sz`/
`space`/`color` as its OWN flat attributes
(`<w:top w:val="single" w:sz="6" w:space="0" w:color="999999"/>`) — NOT
nested child elements the way ODF's `fo:border-bottom` shorthand-string
convention might suggest by analogy. The first draft wrote
`<w:top w:val="single" ${borderEdge}/>` with `borderEdge` itself being
`<w:sz.../><w:space.../><w:color.../>` — malformed XML
(`<w:top w:val="single" <w:sz .../>`, missing a `>` to close `w:top`
before the next tag starts). This app's own `parseHtmlToSlice`/DOMParser
pipeline never exercises `word/document.xml` directly (docx import goes
through `mammoth`, which reads the raw XML with its own strict parser)
so nothing in this app's own rendering would ever have caught it — it
was caught by driving the file through mammoth's real (strict) XML
parser via the actual `#importDocxBtn` picker, which threw
`[xmldom error] element parse error: Error: invalid attribute:<w:sz`.
Confirmed as a genuine regression test (not just an incidental catch):
reverting the fix and rerunning DX7 (the real-file-picker round-trip
test) reproduces that exact same parse error and DX7 times out waiting
for "Imported"; every other DX test still passes, since only DX7 drives
the XML through an actual strict parser rather than regex-matching
fragments of it.

**`mammoth`'s own lossy-by-design HTML conversion limits what round-
trips back through this app's own DOCX import** — same "one-way and
lossy" characterization docx import already carries (§10). Confirmed
empirically (not assumed) via a real export→reimport: heading/paragraph
alignment, run color, an ordered list's custom start number, and an
image's exact width/height ALL still get lost on reimport, even though
the exported XML correctly carries all of them (confirmed separately by
inspecting the raw XML and by rendering through real LibreOffice) —
mammoth's own semantic-HTML-focused conversion simply doesn't expose or
map those particular OOXML properties, the same reason `DOCX_STYLE_MAP`
already had to exist at all for caps. Two of the four turned out to be
fixable the same way: mammoth's documented "direct formatting" selector
syntax (already used for `all-caps`/`small-caps`) also covers
`u => u`/`strike => s` — added to `DOCX_STYLE_MAP` in `main.ts`, fixing
underline/strike loss on reimport for free. Alignment/color/custom-
start/image-dimensions have no equivalent mammoth hook and are accepted,
documented, pre-existing import limitations — not a defect in the
exported file itself (LibreOffice renders all of them correctly; only
this app's own mammoth-based reimport can't see them).

Permanent regression coverage: `export-docx.spec.ts` DX1-DX8 — the
downloaded file is a valid OOXML zip with the required package parts
(DX1), every mark folds into one run's `w:rPr` in schema-required child
order (DX2), a heading references its named `HeadingN` style rather than
direct formatting (DX3), nested lists flatten to `w:ilvl` on a shared
`numId` with a custom `order` applied via `w:start` (DX4), table
`colspan`/`rowspan` via `gridSpan`/`vMerge` restart-and-continue
placeholders (DX5), `horizontal_rule`/`page_break` shapes (DX6), a full
export-then-reimport round trip through the real `#importDocxBtn` file
picker preserving what mammoth actually can (heading level, bold/
italic/underline/strike, nested list depth, table structure) — the test
that caught the border-attribute bug above (DX7), and canvas/PDF
rendering agreement on DOCX-imported content, mirroring ODT8/MD9 (DX8).
Additionally spot-checked outside the permanent suite: a real doc
exercising every feature (rich-formatted heading/paragraph, a
custom-start nested list, a colspan+rowspan table, hr, a page break, an
image) was round-tripped through actual LibreOffice
(`soffice --headless --convert-to pdf`, rendered to PNG via `pdftoppm`)
to visually confirm every one of them — including the page break
actually producing a second page and the rowspan cell actually
merging — renders correctly to a real OOXML consumer.

## 20. PDF export: ToUnicode CMap correctness for complex-script/ligature copy-paste

**The problem**, reported by a real user: loading a Malayalam font,
typing Malayalam text, exporting to PDF, and copying the text back out
produced wrong letters — sometimes stray ASCII garbage.

**Root cause**: `pdfRenderer.ts` already paints exactly the glyph ids
HarfBuzz's real shaping pass chose (see this file's own header comment on
why — avoiding a second, independent shaping pass through pdf-lib/
fontkit). But the PDF's ToUnicode CMap (the reverse glyph-id -> text
mapping a reader uses on copy/select) was left to `@cantoo/pdf-lib`'s
default `CustomFontEmbedder.embedUnicodeCmap`, which builds it by
iterating the font's `characterSet` and calling `glyphForCodePoint` per
*isolated* codepoint — an entirely different, un-contextual "shaping"
pass. For a complex script, HarfBuzz's real shaping routinely produces
glyphs only reachable contextually (a Malayalam conjunct/reordered
cluster, or even an ordinary Latin ligature like "ft") that this
per-codepoint lookup can never produce. Confirmed directly with a real
Malayalam font (`NotoSansMalayalam-Regular.ttf`, not committed — same
"real font, never committed" convention as §13's original fallback-font
bug hunt) and a real user-shaped phrase: glyph ids with no reachable
per-codepoint mapping came back on copy as literal wrong ASCII letters.

**The fix, three layers, two of them found only because a real user kept
testing past the first "fix"**:

1. **doc-core now tags every painted glyph with its own source text**
   (`PositionedGlyph.text` in `displaylist.ts`). `buildCachedLines` and
   `shapeMarkerGlyphs` (`layout.ts`) group each style run's shaped glyphs
   into cluster-runs (same "consecutive glyphs sharing one HarfBuzz
   `cluster` value" technique §13 already established for coverage
   classification and line-wrap safety) and set the FIRST glyph of each
   cluster to that cluster's exact source substring.

2. **First attempt — a bug found via real testing.** A cluster's
   non-first glyphs (e.g. the second glyph of a two-glyph Malayalam
   conjunct) initially mapped to `""`, the natural "produces no text on
   copy" PDF convention, and `pdfRenderer.ts` built a ToUnicode CMap keyed
   directly by native glyph id, first-non-empty-mapping-wins. `""`
   reproduced the *exact same* wrong-letter symptom the fix was supposed
   to solve. Traced by reading `pdf.worker.mjs` directly: pdf.js's own
   text-extraction fallback is `this.toUnicode.get(charcode) || charcode`
   — `""` is falsy in JS, so pdf.js treats an empty mapping as "no
   mapping" and substitutes the raw glyph id as if it were a Unicode code
   point (confirmed: glyph ids 65/64 came back as literal "A"/"@", i.e.
   `String.fromCharCode(65/64)`). Fixed by mapping continuation glyphs to
   `CLUSTER_CONTINUATION_TEXT` (`displaylist.ts`, a zero-width space) — a
   real but invisible, and therefore truthy, character — instead of `""`.
   `layout.ts`'s `clusterText` helper also guards the *first* glyph of a
   cluster against ever computing an empty slice (a hypothetical
   non-monotonic cluster ordering from some other script, not observed
   with real data), for the same reason.

3. **Second attempt — a deeper, structural bug, again found only by a
   real user testing a second, different real phrase after "fix" #2**:
   copying `ഇവിടെ മലയാളം എഴുതാം. ഇത് കൊള്ളാലോ` still came back with wrong
   letters — `ഇത്` came back as `ഇതാം`, `കൊള്ളാലോ` came back as
   `ടെള്ളാലോ`. Traced with a real glyph/text dump: HarfBuzz's shaper
   legitimately reuses ONE native glyph id for DIFFERENT clusters in
   different words — glyph id 38 painted `"താം"` in one word and
   `"ത്"` in another; glyph id 71 painted `"ടെ"` in one word and
   `"കൊ"` in another. A PDF ToUnicode CMap can only give one CID one
   meaning for the *entire* document, so "first mapping for this glyph id
   wins" was structurally guaranteed to corrupt every later reuse with a
   different meaning — not a rare edge case, this specific short test
   sentence hit it twice. Not fixable by any smarter merge heuristic
   ("most common wins" would still corrupt the minority occurrences,
   unpredictably) — the CID space itself has to grow. Fixed properly in
   `pdfRenderer.ts`'s `GlyphCidAssigner`: a native glyph id keeps itself
   as its own CID the first time it's used (identity, the overwhelmingly
   common case — most glyphs mean one thing throughout a document); a
   *reuse* with different text gets a fresh synthetic CID, numbered
   starting just above the font's own real glyph count
   (`embedder.font.numGlyphs`, via `@pdf-lib/fontkit`'s real API, so it
   can never collide with a real glyph id). This makes `CIDToGIDMap:
   'Identity'` (pdf-lib's hardcoded default, assumed by its own
   `computeWidths` too) no longer sufficient — `installCidRemapOverride`
   additionally replaces `embedCIDFontDict` wholesale with one that
   writes an explicit `CIDToGIDMap` stream (each synthetic CID resolved
   back to its real glyph for outline lookup) and a `W` widths array
   rebuilt from `@pdf-lib/fontkit`'s own `getGlyph(gid).advanceWidth`,
   keyed by the new CID numbering instead of raw glyph id. Rendering
   itself (glyph outlines/positions) is completely unaffected — this is
   purely a PDF *encoding*-layer concern, resolved back to the same real
   glyph either way.

None of `pdfRenderer.ts`'s two private-embedder reaches (`embedUnicodeCmap`,
`embedCIDFontDict`) have a public pdf-lib API equivalent; reimplementing the
surrounding FontDescriptor/font-stream embedding to avoid the reach
entirely felt like far more risk than overriding two methods pdf-lib
itself created (`embedFontDescriptor`, called from the override, is
reused unmodified).

**A separate, NOT fixed, limitation found during this investigation**:
copying text adjacent to any single glyph whose ToUnicode maps to more
than one character (any ligature, not just complex scripts) can still
lose or gain a whitespace character on copy. Root cause identified (not
just observed): pdf.js's `getTextContent` heuristically inserts a
literal space whenever the geometric gap between two consecutive
glyph-positioning operations falls in a "looks like an inter-word gap"
range (`spaceInFlowMin`/`spaceInFlowMax`, `pdf.worker.mjs`) — a heuristic
tuned for PDF generators that rely on natural font-declared advances,
which doesn't hold for this app's deliberate one-`Tm`-per-glyph painting
strategy (see `pdfRenderer.ts`'s header comment) once a glyph's declared
width no longer corresponds 1:1 with its ToUnicode character count.
Confirmed to reproduce identically with plain Source Serif 4 Latin text
("craft word" extracts as "craftword", losing the real space) — i.e. not
Malayalam-specific and not introduced by this fix (this fix touches zero
positioning code); pre-existing and orthogonal to character-identity
correctness. Left as a known gap: fixing it for real would mean changing
how glyphs within one styled run are painted (e.g. one `TJ` array per
run instead of `N` separate absolute `Tm`+`Tj` calls), a materially
larger change to a hot rendering path, out of scope for this fix.

Permanent regression coverage: `font-fallback.spec.ts` FF5 — Source
Serif 4's own "ft" ligature (one glyph, two source characters) round-
trips exactly through PDF copy, with no adjacent whitespace so the test
targets character identity specifically, not the separate whitespace
limitation above. No Malayalam-specific test is committed (no Malayalam
font is bundled in this repo, matching §13's precedent) — verified
manually instead with a real Malayalam font and a real Malayalam phrase,
per this project's established "real fixtures over guessed-at shapes"
discipline (§13, §10).

**A regression this fix itself introduced, caught by the existing full
test suite, not new testing**: `PositionedGlyph.text` was first computed
in `buildCachedLines`, sliced out of `node.textContent` — the RAW,
stored document text. That's wrong whenever what's actually painted
differs from what's stored, which allCaps/smallCaps does on purpose
(`shapeParagraph`'s own `shapedText = run.text.toUpperCase()`) —
`caps.spec.ts`'s C2 already asserted the established, correct contract
("PDF text extraction shows the transform"), and started failing:
copying small-caps/all-caps text returned the ORIGINAL lowercase, not
what was visually shown. Fixed by moving `text` computation to where the
correctly-transformed string is still in scope — `shapeParagraph`'s own
`shapedText`/fallback `substring`, via a new shared `glyphTexts` helper —
and threading it straight through `ParagraphGlyph` -> `LineGlyph` ->
`PositionedGlyph` unchanged, rather than reconstructing it later from a
string that's sometimes the wrong one. `buildCachedLines` no longer
takes a `text` parameter at all. Caught by `caps.spec.ts` C2/C4/C5/C6/C7
(five tests, all failing identically) on a routine full-suite rerun
before this fix was considered done — a reminder that "the new field
only has one write site" doesn't mean "that write site has the right
string in scope."

## Addendum — clipboard paste dropped inter-word spaces from external HTML

**The problem**, reported by the same user in the same investigation:
copying Malayalam text from elsewhere and pasting it into the editor
silently dropped every space between words.

**Root cause**: `clipboard.ts`'s `walkHtml` (the shared HTML-to-doc-nodes
walk behind paste, and behind every import path that goes through
`parseHtmlToNodes`) dropped any whitespace-only text node outright
(`if (!text.trim()) return;`). That's correct for ONE of the two real
shapes a whitespace-only node takes — pretty-printed indentation between
sibling BLOCK tags (this app's own markdown-import HTML, via `marked`,
uses real newlines there) — but wrong for the other: a single literal
space sitting between two adjacent INLINE elements in real,
externally-authored HTML (`<span>word1</span> <span>word2</span>`,
extremely common in clipboard HTML copied from other sites/apps). Fixed
by distinguishing the two the same way HTML's own whitespace-collapsing
algorithm does: a whitespace-only node containing a newline (or truly
empty) is structural and gets dropped; one with no newline collapses to
a single space rather than vanishing. Verified via the existing
`clipboard.spec.ts`/`markdown.spec.ts` suites (14 tests, all still
passing) — the markdown-import path this distinction exists to protect
was exercised by MD7/MD8/MD9 and stayed correct.
