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

**Trailing-paragraph invariant.** A table left as the doc's very last block
was a dead end: `doc` content is `block+` and `table` is a `block`-group
node like any other, so there was no textblock after a trailing table to
click into, arrow-down onto, or place a cursor in at all — no way to add a
paragraph below it. Rather than special-case this in `insertTable` alone
(which wouldn't cover a table becoming last via deleting whatever used to
follow it, or a paste), it's enforced as a ProseMirror `appendTransaction`
plugin: any transaction that leaves a table as `doc.lastChild` gets an empty
paragraph appended after it in the same `apply()` call, transparently,
regardless of which command caused it. This matches standard document-
editor convention (Google Docs, Word, and most ProseMirror-based table
implementations all maintain the same invariant) and needed no changes to
any individual table command.

## 5. Testing conventions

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
