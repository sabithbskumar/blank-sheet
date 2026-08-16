// Renderer-agnostic display list. Canonical unit: points (1/72"), y-down
// (page-local, origin at top-left), matching both screen/canvas convention
// and PDF page space modulo one y-flip applied uniformly by the PDF renderer.
//
// All numeric layout decisions (line breaks, page breaks, positions) happen
// exactly once, in the layout engine. Consumers of this structure must be
// mechanical: place the given outline at the given coordinates and fill it.
// No renderer may round, snap, or independently recompute a position.

export interface RGBA {
  r: number;
  g: number;
  b: number;
  a: number;
}

export interface FontRef {
  id: string;
  family: string;
  unitsPerEm: number;
}

/** Absolute glyph position, relative to the owning GlyphRunItem's origin. */
export interface PositionedGlyph {
  /** HarfBuzz glyph index == font glyph index (same font bytes parsed once). */
  glyphId: number;
  x: number;
  y: number;
  /** X-advance in points — needed for x-coordinate hit-testing/caret math. */
  advance: number;
  /**
   * Character offset from the owning GlyphRunItem's `docPosStart` — NOT an
   * absolute document position. Compute one as
   * `run.docPosStart + glyph.clusterOffset`.
   *
   * Deliberately relative rather than absolute: a glyph's shaped position
   * within its paragraph is a pure function of that paragraph's own text
   * and style runs, and never changes when an edit elsewhere in the
   * document shifts every later paragraph's absolute position by a
   * constant. Keeping this relative is what lets the layout engine reuse a
   * cached paragraph's glyph arrays by reference, unmodified, on every
   * render where only its position (not its content) has changed.
   */
  clusterOffset: number;
  /**
   * True for the synthetic glyph standing in for a literal tab character —
   * it carries a real cluster/x/advance (so hit-testing/caret math and
   * selection still work over it) but no meaningful glyphId to paint, since
   * a tab's advance is computed from the paragraph's tab stops, not the
   * font's own (usually zero-width or .notdef) tab glyph. Renderers must
   * skip painting when this is true. Undefined/false for every ordinary
   * glyph.
   */
  isTab?: boolean;
  /**
   * The exact source Unicode text this glyph paints, for building an
   * accurate PDF ToUnicode CMap (the mapping a PDF reader uses to turn
   * copied/selected glyph ids back into text). Set on the FIRST glyph of
   * each shaped cluster to that cluster's full source substring, and to
   * `CLUSTER_CONTINUATION_TEXT` on every subsequent glyph of a multi-glyph
   * cluster (e.g. a Malayalam consonant + reordering vowel sign, or any
   * ligature) — so a reader's copy of the whole cluster produces the
   * source text exactly once, not once per glyph. Left undefined only for
   * glyphs with no source text of their own to report (there are none as
   * of writing; kept optional so a renderer can still degrade gracefully
   * rather than require it). Renderers other than PDF export currently
   * ignore this.
   */
  text?: string;
}

/**
 * Placeholder `PositionedGlyph.text` for a cluster-continuation glyph —
 * deliberately NOT `""`. pdf.js's own text-extraction fallback is
 * `this.toUnicode.get(charcode) || charcode` (its font.js, confirmed by
 * reading the shipped `pdf.worker.mjs`): an empty string is falsy in JS, so
 * a `""` ToUnicode mapping is silently treated as "no mapping" and pdf.js
 * substitutes the raw glyph id as if it were a Unicode code point instead —
 * producing garbage ASCII characters on copy for exactly the multi-glyph
 * clusters this field exists to get right (confirmed directly: glyph ids
 * 65/64 in a real Malayalam conjunct came back as literal "A"/"@" on copy
 * before this constant replaced the empty string). A real, if invisible,
 * character is truthy and survives that fallback correctly.
 */
export const CLUSTER_CONTINUATION_TEXT = "​";

/** Fields shared by any paintable run of glyphs, real document content or not. */
interface GlyphRunFields {
  /** Baseline origin, page-local, points. */
  originX: number;
  originY: number;
  fontId: string;
  fontSizePt: number;
  /** Final line height for this run's line, multiplier already applied — the single source of truth for its vertical extent; consumers must never re-derive it from fontSizePt. */
  lineHeightPt: number;
  color: RGBA;
  /** Whether this whole run gets an underline/strikethrough line drawn under/through it — renderers derive the line's span from this run's own glyphs, not from font glyph outlines. */
  underline: boolean;
  strike: boolean;
  glyphs: PositionedGlyph[];
}

export interface GlyphRunItem extends GlyphRunFields {
  type: "glyphs";
  /** PM position at the start of this line. */
  docPosStart: number;
  /** PM position immediately after this line's last character. */
  docPosEnd: number;
  /**
   * Page-local bounding rect of the enclosing table cell, only set for runs
   * laid out inside a table. Lets hit-testing/caret code (hitTest.ts,
   * caretGeometry.ts) scope "same line" grouping to one cell instead of the
   * whole page — needed once cells in the same row can wrap to different
   * numbers of lines, which breaks the plain "nearest/matching originY on
   * the page" grouping those consumers otherwise rely on.
   */
  cellBounds?: { x: number; y: number; w: number; h: number; row: number; col: number };
}

/**
 * A footer line — same paintable shape as GlyphRunItem, but deliberately
 * carries no docPosStart/docPosEnd: it isn't real document content, and a
 * distinct `type` (rather than reusing "glyphs" with sentinel positions)
 * makes it structurally impossible for it to leak into hitTest.ts/
 * caretGeometry.ts's position-based logic, both of which filter strictly on
 * `type === "glyphs"`.
 */
export interface FooterGlyphRunItem extends GlyphRunFields {
  type: "footer-glyphs";
}

export interface RectItem {
  type: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
  fill: RGBA;
  /**
   * PM position right before/after the node this rect belongs to — set only
   * for a `horizontal_rule`'s own rule line (an atom/leaf node's own
   * nodeSize is 1, same docPosStart/docPosEnd convention `ImageItem` uses),
   * so hitTest.ts can resolve a click on/near the rule to the nearer
   * gap-cursor position. Left unset for every other "rect" use (table cell
   * borders) — those aren't a document position of their own, and setting
   * this on them would make a border click resolve into a bogus gap.
   */
  docPosStart?: number;
  docPosEnd?: number;
}

/**
 * A block-level image (see schema.ts's `image` node) — raw decoded bytes
 * live directly on the item, not in a separate registry the way fonts
 * are: an image realistically appears once per document, unlike a glyph
 * shape reused thousands of times, so the registry indirection buys
 * nothing here.
 */
export interface ImageItem {
  type: "image";
  x: number;
  y: number;
  w: number;
  h: number;
  /** PM position right before the image node, and right after it — a leaf/atom node's own nodeSize-1 span, same convention doc-position-bearing items use elsewhere. Lets hitTest.ts resolve a click on the image itself to the nearest gap-cursor position (before or after it), which — unlike a GlyphRunItem — this item otherwise carries nothing else position-related to hit-test against. */
  docPosStart: number;
  docPosEnd: number;
  bytes: Uint8Array;
  mimeType: "image/png" | "image/jpeg";
  /**
   * The node's own `src` attr (the full base64 data URI) — `emitImage`
   * re-decodes fresh `bytes` on every render (an image node isn't part of
   * the paragraph shape cache), so a renderer wanting to cache an
   * expensive derived resource (an on-screen `ImageBitmap`) needs a
   * stable key that doesn't depend on that fresh `Uint8Array`'s own
   * object identity.
   */
  cacheKey: string;
}

export type DisplayItem = GlyphRunItem | RectItem | FooterGlyphRunItem | ImageItem;

export interface PageDisplayList {
  pageIndex: number;
  size: { width: number; height: number };
  items: DisplayItem[];
}

export interface DisplayList {
  pages: PageDisplayList[];
  fonts: Record<string, FontRef>;
}
