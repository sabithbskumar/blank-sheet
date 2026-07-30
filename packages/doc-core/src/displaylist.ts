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
  /** Absolute ProseMirror document position immediately before this glyph's character. */
  docPos: number;
}

export interface GlyphRunItem {
  type: "glyphs";
  /** Baseline origin, page-local, points. */
  originX: number;
  originY: number;
  fontId: string;
  fontSizePt: number;
  color: RGBA;
  glyphs: PositionedGlyph[];
  /** PM position at the start of this line. */
  docPosStart: number;
  /** PM position immediately after this line's last character. */
  docPosEnd: number;
}

export interface RectItem {
  type: "rect";
  x: number;
  y: number;
  w: number;
  h: number;
  fill: RGBA;
}

export type DisplayItem = GlyphRunItem | RectItem;

export interface PageDisplayList {
  pageIndex: number;
  size: { width: number; height: number };
  items: DisplayItem[];
}

export interface DisplayList {
  pages: PageDisplayList[];
  fonts: Record<string, FontRef>;
}
