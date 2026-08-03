import type { Node as PMNode } from "prosemirror-model";
import { pickFont, type FontSet, type LoadedFont } from "./fonts.js";
import { shapeText } from "./shape.js";
import { findBreakOpportunities } from "./linebreak.js";
import type {
  DisplayItem,
  DisplayList,
  FontRef,
  FooterGlyphRunItem,
  GlyphRunItem,
  PageDisplayList,
  PositionedGlyph,
  RGBA,
} from "./displaylist.js";

export interface PageStyle {
  pageWidthPt: number;
  pageHeightPt: number;
  margin: { top: number; right: number; bottom: number; left: number };
  fontSizePt: number;
  lineHeightPt: number;
  paragraphSpacingPt: number;
  color: RGBA;
  /** Footer template rendered on every page, e.g. "Page {page} of {pages}". Undefined/empty = no footer. */
  footerText?: string;
}

// Fixed footer typography — not user-configurable in v1, kept simple and
// small relative to body text.
const FOOTER_FONT_SIZE_PT = 9;
const FOOTER_LINE_HEIGHT_PT = 12;
const FOOTER_BOTTOM_GAP_PT = 6;
/** Vertical space reserved for the footer, anchored a fixed distance from the physical page bottom. */
const FOOTER_RESERVE_PT = FOOTER_LINE_HEIGHT_PT + FOOTER_BOTTOM_GAP_PT;

/** A maximal run of paragraph text sharing the same bold/italic/font-size/underline/strike/color/family/script state. */
interface StyleRun {
  text: string;
  /** Character offset into the paragraph's full text where this run starts. */
  startOffset: number;
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  /** From an explicit fontSize mark; null means "inherit the block's own default size". */
  fontSizePt: number | null;
  /** From an explicit color mark, a 6-digit lowercase hex string; null means "inherit the page's default color". */
  color: string | null;
  /** From an explicit fontFamily mark, an app-defined family id (e.g. "source-serif-4"); null means "inherit the page's default font set". Resolved to an actual FontSet by `resolveFontSet` in `shapeParagraph` — nothing past that point needs to know it existed. */
  family: string | null;
  /** From a superscript/subscript mark (mutually exclusive at the schema level, via `excludes`); "normal" means neither. Shrinks the run's resolved font size and shifts its baseline — see shapeParagraph. */
  script: ScriptValue;
}

type ScriptValue = "normal" | "super" | "sub";

// Word-processor-ish approximations (fonts.ts's LoadedFont doesn't expose
// real script metrics), same "fraction of font size" convention as
// canvasRenderer.ts's underline/strike offset ratios. Applied to the run's
// own UNSCALED size (fontSize mark or block default), not the shrunk result,
// so the shift is proportional to the surrounding text's actual size.
const SCRIPT_SIZE_RATIO = 0.7;
const SUPERSCRIPT_SHIFT_RATIO = 1 / 3;
const SUBSCRIPT_SHIFT_RATIO = 1 / 6;

/** A shaped glyph, still paragraph-relative (not yet placed on a line). */
interface ParagraphGlyph {
  glyphId: number;
  /** Character offset into the paragraph's text this glyph originated from. */
  cluster: number;
  /** X-advance in points, already scaled by this glyph's own font's unitsPerEm. */
  advance: number;
  fontId: string;
  /** This glyph's own resolved size (run's fontSizePt, or the block default already substituted in). */
  fontSizePt: number;
  /**
   * Carried straight through from the owning StyleRun (unlike bold/italic,
   * which are consumed by font SELECTION and then dropped): underline/strike
   * don't pick a font, they're a decoration the renderer draws separately,
   * so they need to survive all the way to the GlyphRunItem the renderer
   * actually reads.
   */
  underline: boolean;
  strike: boolean;
  /** Same carried-through-unmodified treatment as underline/strike (see above) — color doesn't pick a font either, it's a paint-time field the renderer reads straight off the eventual GlyphRunItem. */
  color: string | null;
  /** Offset (points, +down) from the line's shared baseline — 0 for normal text, negative for superscript, positive for subscript. Baked in by shapeParagraph from the run's own (unscaled) size, already reflected in this glyph's `fontSizePt` too. */
  baselineShiftPt: number;
}

interface LineGlyph {
  glyphId: number;
  x: number;
  advance: number;
  cluster: number;
  fontId: string;
  fontSizePt: number;
  underline: boolean;
  strike: boolean;
  color: string | null;
  baselineShiftPt: number;
}

interface Line {
  glyphs: LineGlyph[];
  /** Character offset range [charStart, charEnd) this line covers in the paragraph text. */
  charStart: number;
  charEnd: number;
}

/** A maximal run of one line's glyphs sharing one font, size, underline, strike, color, and baseline-shift state (a bold/italic/fontSize/underline/strike/color/script boundary). */
interface CachedSubRun {
  fontId: string;
  /** This sub-run's own resolved font size — may differ from a sibling sub-run on the same line. */
  fontSizePt: number;
  underline: boolean;
  strike: boolean;
  color: string | null;
  /** Same meaning as ParagraphGlyph.baselineShiftPt — added to the line's shared originY when this sub-run's items are pushed. */
  baselineShiftPt: number;
  /** Paragraph-relative char offset range (add the paragraph's contentStart at render time). */
  charStart: number;
  charEnd: number;
  /**
   * Finished, paragraph-relative glyph positions (see `PositionedGlyph.
   * clusterOffset`). Reused BY REFERENCE across every render for as long as
   * this paragraph stays a shape/line-break cache hit — never mutated,
   * never copied. Assigned directly to `GlyphRunItem.glyphs`.
   */
  glyphs: PositionedGlyph[];
}

/** One visually-broken line, pre-split into font-boundary sub-runs. */
interface CachedLine {
  charStart: number;
  charEnd: number;
  /** Empty for a blank line (empty paragraph, or a zero-glyph line). */
  subRuns: CachedSubRun[];
}

/** Per-line font/spacing metrics for one paragraph or heading — see `computeLineMetrics`. */
interface LineMetrics {
  fontSizePt: number;
  lineHeightPt: number;
  extraLeadingPt: number;
  ascenderPt: number;
  forceBold: boolean;
}

/** Shared, never-mutated placeholder for a blank line's glyph array — avoids allocating a fresh empty array on every render. */
const EMPTY_GLYPHS: readonly PositionedGlyph[] = [];

/**
 * Converts UAX#14-broken lines (flat LineGlyph[] per line, from
 * layoutParagraphLines) into the structure LayoutCache stores: each line
 * pre-split into font-boundary sub-runs, each holding its finished,
 * paragraph-relative glyph positions. This is exactly the work
 * layoutDocument's render loop used to redo on every single call (the
 * font-boundary-detection scan plus one allocation per glyph) — moving it
 * here means it only reruns when this paragraph's own shape/line-break
 * result changes, not on every keystroke elsewhere in the document.
 */
function buildCachedLines(lines: Line[]): CachedLine[] {
  return lines.map((line) => {
    if (line.glyphs.length === 0) {
      return { charStart: line.charStart, charEnd: line.charEnd, subRuns: [] };
    }

    const subRuns: CachedSubRun[] = [];
    let subStart = 0;
    for (let i = 1; i <= line.glyphs.length; i++) {
      const boundary =
        i === line.glyphs.length ||
        line.glyphs[i]!.fontId !== line.glyphs[subStart]!.fontId ||
        line.glyphs[i]!.fontSizePt !== line.glyphs[subStart]!.fontSizePt ||
        line.glyphs[i]!.underline !== line.glyphs[subStart]!.underline ||
        line.glyphs[i]!.strike !== line.glyphs[subStart]!.strike ||
        line.glyphs[i]!.color !== line.glyphs[subStart]!.color ||
        line.glyphs[i]!.baselineShiftPt !== line.glyphs[subStart]!.baselineShiftPt;
      if (!boundary) continue;

      const subGlyphs = line.glyphs.slice(subStart, i);
      const charStart = subGlyphs[0]!.cluster;
      const charEnd = i < line.glyphs.length ? line.glyphs[i]!.cluster : line.charEnd;

      subRuns.push({
        fontId: subGlyphs[0]!.fontId,
        fontSizePt: subGlyphs[0]!.fontSizePt,
        underline: subGlyphs[0]!.underline,
        strike: subGlyphs[0]!.strike,
        color: subGlyphs[0]!.color,
        baselineShiftPt: subGlyphs[0]!.baselineShiftPt,
        charStart,
        charEnd,
        glyphs: subGlyphs.map((g) => ({
          glyphId: g.glyphId,
          x: g.x,
          y: 0,
          advance: g.advance,
          clusterOffset: g.cluster - charStart,
        })),
      });
      subStart = i;
    }
    return { charStart: line.charStart, charEnd: line.charEnd, subRuns };
  });
}

/**
 * A paragraph's cached layout, tagged with the list-nesting depth it was
 * wrapped at. Depth matters here in a way font/width generation doesn't:
 * `sinkListItem`/`liftListItem` (Tab/Shift+Tab) re-parent a list_item via a
 * ReplaceAroundStep whose "gap" is the original content spliced in BY
 * REFERENCE — the paragraph leaf keeps its exact same object identity
 * across an indent/outdent, just at a new depth, with no font/width change
 * to trigger the wholesale generation-based invalidation below. Without
 * this depth tag, an indent/outdent would silently keep serving lines
 * wrapped at the OLD width until some unrelated edit happened to replace
 * this paragraph's reference.
 */
interface CachedParagraph {
  depth: number;
  width: number;
  /** Part of the key for the same reason `width` is (see above): "justify" bakes its inter-word stretch directly into cached glyph x positions, so switching a paragraph between align modes at the same width/depth must still bust the cache, or it would keep serving glyph positions shaped for the OLD align value. */
  align: AlignValue;
  lines: CachedLine[];
}

type AlignValue = "left" | "center" | "right" | "justify";
const VALID_ALIGNS = new Set<string>(["left", "center", "right", "justify"]);

/** A block's horizontal text alignment, read directly off its own node attrs — same "read straight from the node, no threaded parameter" convention as lineHeight (see computeLineMetrics). Defaults to "left" for anything missing/invalid (e.g. a hand-crafted debug doc). */
function alignOf(node: PMNode): AlignValue {
  const raw = node.attrs["align"] as string | undefined;
  return raw && VALID_ALIGNS.has(raw) ? (raw as AlignValue) : "left";
}

/** A cached line's own shaped width — 0 for a blank line. */
function lineWidthOf(line: CachedLine): number {
  if (line.subRuns.length === 0) return 0;
  const lastRun = line.subRuns[line.subRuns.length - 1]!;
  const lastGlyph = lastRun.glyphs[lastRun.glyphs.length - 1];
  return lastGlyph ? lastGlyph.x + lastGlyph.advance : 0;
}

/** Extra left-offset for one line's own originX. "left" and "justify" need none — justify's stretch is already baked into each glyph's own x by applyJustify; "center"/"right" shift the whole (unstretched) line within its available width. */
function alignOffsetFor(align: AlignValue, availableWidthPt: number, line: CachedLine): number {
  if (align === "center") return Math.max(0, (availableWidthPt - lineWidthOf(line)) / 2);
  if (align === "right") return Math.max(0, availableWidthPt - lineWidthOf(line));
  return 0;
}

/**
 * Caches each paragraph's shaped-and-line-broken-and-sub-run-split result,
 * keyed by the paragraph node's own object reference rather than a content
 * hash. ProseMirror reuses node references for subtrees a transaction
 * didn't touch, so an untouched paragraph is a free reference-equality
 * cache hit — no hashing needed. `CachedLine`/`CachedParagraph` stay
 * internal types; only this opaque handle is public. Invalidated wholesale
 * (see `layoutDocument`) whenever the font set or content width changes,
 * since a cached `CachedLine[]` was shaped/wrapped against a specific font
 * and width.
 *
 * `width` (not just `depth`) is part of the per-node key: a table cell's
 * column width is a function of the table's column COUNT, which can change
 * (Add/Delete Column) without the depth, font, or page content width
 * changing, and — since only the added/removed column's own cells are new
 * nodes — an untouched cell's paragraph keeps its exact object identity
 * across that mutation. Without tracking width here too, that untouched
 * cell would keep serving lines wrapped at the OLD column width, visually
 * overlapping into the neighboring cell until some unrelated edit finally
 * replaced its node reference.
 */
export interface LayoutCache {
  paragraphs: WeakMap<PMNode, CachedParagraph>;
  generation: string;
}

export function createLayoutCache(): LayoutCache {
  return { paragraphs: new WeakMap(), generation: "" };
}

// Bold/italic/underline/strike/fontSize/color/fontFamily detection is
// convention-based (matches mark type names, not a specific schema object)
// so doc-core doesn't need to depend on the app's schema module — any
// schema naming its marks "strong"/"em"/"underline"/"strike"/"fontSize"
// (numeric `size` attr)/"color" (`color` attr)/"fontFamily" (`family` attr)
// works.
function isBold(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "strong");
}
function isItalic(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "em");
}
function isUnderline(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "underline");
}
function isStrike(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "strike");
}
/** superscript/subscript are schema-level mutually exclusive (see schema.ts's `excludes`), so a node never carries both — "super" wins if it somehow did. */
function scriptOf(node: PMNode): ScriptValue {
  if (node.marks.some((m) => m.type.name === "superscript")) return "super";
  if (node.marks.some((m) => m.type.name === "subscript")) return "sub";
  return "normal";
}
function fontSizeOf(node: PMNode): number | null {
  const mark = node.marks.find((m) => m.type.name === "fontSize");
  return mark ? (mark.attrs["size"] as number) : null;
}
function colorOf(node: PMNode): string | null {
  const mark = node.marks.find((m) => m.type.name === "color");
  return mark ? (mark.attrs["color"] as string | null) : null;
}
function familyOf(node: PMNode): string | null {
  const mark = node.marks.find((m) => m.type.name === "fontFamily");
  return mark ? (mark.attrs["family"] as string | null) : null;
}

/** A 6-digit lowercase hex string ("#rrggbb", the shape the `color` mark's attr and `<input type="color">` both always produce) to the renderer's own RGBA, 0-1 floats. */
function parseHexColor(hex: string): RGBA {
  const clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16) / 255,
    g: parseInt(clean.slice(2, 4), 16) / 255,
    b: parseInt(clean.slice(4, 6), 16) / 255,
    a: 1,
  };
}

/**
 * Splits a paragraph's inline content into maximal runs of uniform
 * bold/italic/underline/strike/font-size state. Adjacent text nodes sharing
 * the same style are merged (ProseMirror doesn't guarantee same-mark text
 * nodes stay joined across edits), so typing doesn't fragment shaping into
 * many tiny runs.
 */
function splitIntoStyleRuns(paragraph: PMNode, forceBold: boolean): StyleRun[] {
  const runs: StyleRun[] = [];
  let offset = 0;
  paragraph.forEach((child) => {
    const text = child.isText ? (child.text ?? "") : "";
    if (text.length > 0) {
      const bold = forceBold || isBold(child);
      const italic = isItalic(child);
      const underline = isUnderline(child);
      const strike = isStrike(child);
      const fontSizePt = fontSizeOf(child);
      const color = colorOf(child);
      const family = familyOf(child);
      const script = scriptOf(child);
      const last = runs[runs.length - 1];
      if (
        last &&
        last.bold === bold &&
        last.italic === italic &&
        last.underline === underline &&
        last.strike === strike &&
        last.fontSizePt === fontSizePt &&
        last.color === color &&
        last.family === family &&
        last.script === script
      ) {
        last.text += text;
      } else {
        runs.push({ text, startOffset: offset, bold, italic, underline, strike, fontSizePt, color, family, script });
      }
    }
    offset += child.nodeSize;
  });
  if (runs.length === 0) {
    runs.push({
      text: "",
      startOffset: 0,
      bold: false,
      italic: false,
      underline: false,
      strike: false,
      fontSizePt: null,
      color: null,
      family: null,
      script: "normal",
    });
  }
  return runs;
}

/**
 * Shapes each style run separately (HarfBuzz can't shape mixed-font text in
 * one call) and concatenates the results into one paragraph-relative glyph
 * stream. Cross-run kerning loss at a style boundary is correct, expected
 * behavior — there's no such thing as kerning between two different font
 * files. Each glyph's advance uses its own run's font's unitsPerEm, since
 * bold/italic variants of a family aren't guaranteed to share it with
 * regular — and, now, its own resolved size (an explicit fontSize mark, or
 * the block's own default when the run doesn't have one).
 */
function shapeParagraph(runs: StyleRun[], resolveFontSet: (family: string | null) => FontSet, blockFontSizePt: number): ParagraphGlyph[] {
  const out: ParagraphGlyph[] = [];
  for (const run of runs) {
    if (run.text.length === 0) continue;
    const font = pickFont(resolveFontSet(run.family), run.bold, run.italic);
    const baseFontSizePt = run.fontSizePt ?? blockFontSizePt;
    const scripted = run.script !== "normal";
    const runFontSizePt = scripted ? baseFontSizePt * SCRIPT_SIZE_RATIO : baseFontSizePt;
    const baselineShiftPt =
      run.script === "super" ? -baseFontSizePt * SUPERSCRIPT_SHIFT_RATIO : run.script === "sub" ? baseFontSizePt * SUBSCRIPT_SHIFT_RATIO : 0;
    const scale = runFontSizePt / font.unitsPerEm;
    for (const g of shapeText(font, run.text)) {
      out.push({
        glyphId: g.glyphId,
        cluster: run.startOffset + g.cluster,
        fontSizePt: runFontSizePt,
        advance: g.xAdvance * scale,
        fontId: font.id,
        underline: run.underline,
        strike: run.strike,
        color: run.color,
        baselineShiftPt,
      });
    }
  }
  return out;
}

/**
 * Shapes a list marker ("•" / "3.") through the same shapeText/scale
 * pipeline as body text, but every glyph gets clusterOffset 0 — a marker
 * isn't real document content, so every glyph in it must resolve back to
 * the exact same single anchor position (its list item's paragraph
 * contentStart) rather than to distinct positions of its own.
 */
function shapeMarkerGlyphs(text: string, font: LoadedFont, fontSizePt: number): PositionedGlyph[] {
  const scale = fontSizePt / font.unitsPerEm;
  const out: PositionedGlyph[] = [];
  let x = 0;
  for (const g of shapeText(font, text)) {
    const advance = g.xAdvance * scale;
    out.push({ glyphId: g.glyphId, x, y: 0, advance, clusterOffset: 0 });
    x += advance;
  }
  return out;
}

/**
 * Builds one page's footer item, substituting {page}/{pages} tokens and
 * centering the result horizontally. Uses shapeMarkerGlyphs rather than the
 * full shapeParagraph/splitIntoStyleRuns machinery — footer text carries no
 * marks, since it isn't document content at all.
 */
function buildFooterItem(
  pageNumber: number,
  totalPages: number,
  style: PageStyle,
  fontSet: FontSet,
  contentWidth: number,
): FooterGlyphRunItem {
  const text = style
    .footerText!.replace(/\{page\}/g, String(pageNumber))
    .replace(/\{pages\}/g, String(totalPages));
  const font = fontSet.regular;
  const glyphs = shapeMarkerGlyphs(text, font, FOOTER_FONT_SIZE_PT);
  const last = glyphs[glyphs.length - 1];
  const textWidth = last ? last.x + last.advance : 0;
  const ascenderPt = font.ascender * (FOOTER_FONT_SIZE_PT / font.unitsPerEm);
  return {
    type: "footer-glyphs",
    originX: style.margin.left + (contentWidth - textWidth) / 2,
    originY: style.pageHeightPt - FOOTER_RESERVE_PT + ascenderPt,
    fontId: font.id,
    fontSizePt: FOOTER_FONT_SIZE_PT,
    lineHeightPt: FOOTER_LINE_HEIGHT_PT,
    color: style.color,
    underline: false,
    strike: false,
    glyphs,
  };
}

/**
 * Stretches every line except the last to fill maxWidthPt exactly, by
 * distributing the shortfall evenly across each inter-word space on that
 * line — the standard "justify" convention (a paragraph's final line stays
 * left-aligned, and a line with no internal spaces can't be stretched at
 * all, so it's left as-is too). Runs on the raw, not-yet-cached glyph
 * arrays, before buildCachedLines copies them into the shared LayoutCache —
 * safe to mutate in place here since these arrays are still exclusively
 * owned by this one call.
 */
function applyJustify(rawLines: LineGlyph[][], text: string, maxWidthPt: number): void {
  for (let i = 0; i < rawLines.length - 1; i++) {
    const line = rawLines[i]!;
    if (line.length === 0) continue;
    const lastGlyph = line[line.length - 1]!;
    const extra = maxWidthPt - (lastGlyph.x + lastGlyph.advance);
    if (extra <= 0) continue;

    const gapIndices: number[] = [];
    for (let g = 0; g < line.length; g++) {
      if (text[line[g]!.cluster] === " ") gapIndices.push(g);
    }
    if (gapIndices.length === 0) continue;

    const perGap = extra / gapIndices.length;
    let shift = 0;
    let gapPtr = 0;
    for (let g = 0; g < line.length; g++) {
      line[g]!.x += shift;
      if (gapPtr < gapIndices.length && gapIndices[gapPtr] === g) {
        shift += perGap;
        gapPtr++;
      }
    }
  }
}

/**
 * Greedy line breaking over an already-shaped, paragraph-relative glyph
 * stream (see shapeParagraph): walk the glyphs against UAX #14 break
 * opportunities, cutting at the last legal break whenever the next glyph
 * would overflow maxWidthPt. Run boundaries (style changes) don't affect
 * this — it's unaware of which font any glyph came from.
 */
function layoutParagraphLines(text: string, glyphs: ParagraphGlyph[], maxWidthPt: number, justify: boolean): Line[] {
  if (text.length === 0) return [{ glyphs: [], charStart: 0, charEnd: 0 }];

  const breakPositions = new Set(findBreakOpportunities(text).map((b) => b.position));

  const rawLines: LineGlyph[][] = [];
  let lineGlyphs: LineGlyph[] = [];
  let cursorX = 0;
  // Index into lineGlyphs (not `glyphs`) of the last legal break on this line, and the x at that point.
  let lastBreakIndex = -1;
  let lastBreakX = 0;

  for (const g of glyphs) {
    const advance = g.advance;

    if (lineGlyphs.length > 0 && breakPositions.has(g.cluster)) {
      lastBreakIndex = lineGlyphs.length;
      lastBreakX = cursorX;
    }

    if (cursorX + advance > maxWidthPt && lineGlyphs.length > 0) {
      if (lastBreakIndex > 0) {
        const overflow = lineGlyphs.slice(lastBreakIndex);
        rawLines.push(lineGlyphs.slice(0, lastBreakIndex));
        lineGlyphs = overflow.map((og) => ({ ...og, x: og.x - lastBreakX }));
        cursorX -= lastBreakX;
      } else {
        // No legal break on this line (single overlong word) — hard break.
        rawLines.push(lineGlyphs);
        lineGlyphs = [];
        cursorX = 0;
      }
      lastBreakIndex = -1;
      lastBreakX = 0;
    }

    lineGlyphs.push({
      glyphId: g.glyphId,
      x: cursorX,
      advance,
      cluster: g.cluster,
      fontId: g.fontId,
      fontSizePt: g.fontSizePt,
      underline: g.underline,
      strike: g.strike,
      color: g.color,
      baselineShiftPt: g.baselineShiftPt,
    });
    cursorX += advance;
  }
  rawLines.push(lineGlyphs);
  if (justify) applyJustify(rawLines, text, maxWidthPt);

  // charStart/charEnd are derived from character offsets, not glyph count, so
  // ligatures (one glyph covering multiple source characters) don't corrupt
  // the position mapping used for hit-testing/caret placement.
  return rawLines.map((lg, i) => {
    const nextGlyphs = rawLines[i + 1];
    const charStart = lg[0]?.cluster ?? text.length;
    const charEnd = nextGlyphs?.[0]?.cluster ?? text.length;
    return { glyphs: lg, charStart, charEnd };
  });
}

/** Indentation per list-nesting level. Not a PageStyle field — a fixed layout constant, like pageScheduler.ts's CHUNK_BUDGET_MS. */
const INDENT_PT = 18;
/** Gap between a list marker's own left edge and the indent stop it sits in front of. */
const MARKER_GAP_PT = 4;
/**
 * Per-heading-level font size, fixed layout constants like INDENT_PT — line
 * height is derived from these via the body style's own ratio, not a second
 * hardcoded table. Exported so app code (state.ts's `fontSizeAt`) can show
 * a heading's real natural size in the font-size toolbar control instead of
 * hand-duplicating this table.
 */
export const HEADING_FONT_SIZES: Record<number, number> = { 1: 24, 2: 20, 3: 17, 4: 14, 5: 12, 6: 11 };
/** Inner padding between a table cell's border and its text, each side. */
const CELL_PADDING_PT = 4;
/** Table grid line thickness. */
const TABLE_BORDER_PT = 0.75;
const TABLE_BORDER_COLOR: RGBA = { r: 0.6, g: 0.6, b: 0.6, a: 1 };
/**
 * Smallest allowed OUTER column width (border-to-border, including the
 * cell's own padding) when dragging a column boundary — comfortably above
 * `CELL_PADDING_PT * 2` so a column's inner text width never goes negative,
 * and wide enough to fit a few characters. Exported so the drag-resize UI
 * (apps/poc-demo/src/main.ts) clamps against the exact same number rather
 * than hand-duplicating it.
 */
export const MIN_TABLE_COLUMN_WIDTH_PT = 30;

/**
 * A table's per-column OUTER widths (see the `colWidths` schema attr
 * comment), falling back to an equal split of the available width when the
 * table has never been resized (`colWidths` is null) or — defensively —
 * when a stored array's length doesn't match the table's actual current
 * column count (e.g. a hand-authored or otherwise corrupted doc): degrade
 * to equal-split rather than divide against a mismatched array.
 */
function resolveColWidths(table: PMNode, colCount: number, widthAtDepth: number): number[] {
  const stored = table.attrs["colWidths"] as number[] | null;
  if (stored && stored.length === colCount) return stored;
  return new Array(colCount).fill(widthAtDepth / colCount) as number[];
}

/** Running sum of each preceding column's width — `offsets[i]` is how far column `i` starts from the table's left edge. */
function cumulativeOffsets(widths: number[]): number[] {
  const offsets: number[] = [];
  let sum = 0;
  for (const w of widths) {
    offsets.push(sum);
    sum += w;
  }
  return offsets;
}

/** `family:` mark → FontSet, for runs carrying an explicit `fontFamily` mark. A family id absent from this map (or the mark itself absent) falls back to the page's own default `fontSet`. */
export type FamilyFontSets = Record<string, FontSet>;

function fontSetKey(fontSet: FontSet): string {
  return `${fontSet.regular.id}:${fontSet.bold.id}:${fontSet.italic.id}:${fontSet.boldItalic.id}`;
}

export function layoutDocument(
  doc: PMNode,
  fontSet: FontSet,
  style: PageStyle,
  cache?: LayoutCache,
  familyFontSets?: FamilyFontSets,
): DisplayList {
  const contentWidth = style.pageWidthPt - style.margin.left - style.margin.right;
  // The footer lives inside the existing bottom margin whenever the margin
  // is generous enough (default 72pt: enabling a footer reflows nothing);
  // contentHeight only shrinks when a smaller bottom margin can't hold it,
  // guaranteeing the footer can never visually collide with the last body
  // line.
  const effectiveBottomMargin = style.footerText ? Math.max(style.margin.bottom, FOOTER_RESERVE_PT) : style.margin.bottom;
  const contentHeight = style.pageHeightPt - style.margin.top - effectiveBottomMargin;

  // A run with an explicit fontFamily mark not present (or not yet loaded)
  // in familyFontSets silently falls back to the page's own default font —
  // same "degrade gracefully rather than crash" convention as an unknown
  // heading level falling back to bodyFontSizePt elsewhere in this file.
  const resolveFontSet = (family: string | null): FontSet => (family && familyFontSets?.[family]) || fontSet;

  if (cache) {
    const familyKeys = familyFontSets
      ? Object.keys(familyFontSets)
          .sort()
          .map((id) => `${id}=${fontSetKey(familyFontSets[id]!)}`)
          .join(",")
      : "";
    const generation = `${fontSetKey(fontSet)}:${style.fontSizePt}:${contentWidth}:${familyKeys}`;
    if (cache.generation !== generation) {
      cache.paragraphs = new WeakMap();
      cache.generation = generation;
    }
  }

  const pages: PageDisplayList[] = [];
  let items: DisplayItem[] = [];
  let cursorY = 0;

  const flushPage = () => {
    pages.push({
      pageIndex: pages.length,
      size: { width: style.pageWidthPt, height: style.pageHeightPt },
      items,
    });
    items = [];
    cursorY = 0;
  };

  function getCachedLines(
    node: PMNode,
    depth: number,
    widthAtDepth: number,
    fontSizePt: number,
    forceBold: boolean,
    align: AlignValue,
  ): CachedLine[] {
    const existing = cache?.paragraphs.get(node);
    if (existing && existing.depth === depth && existing.width === widthAtDepth && existing.align === align) return existing.lines;

    const text = node.textContent;
    const styleRuns = splitIntoStyleRuns(node, forceBold);
    const paragraphGlyphs = shapeParagraph(styleRuns, resolveFontSet, fontSizePt);
    const lines = layoutParagraphLines(text, paragraphGlyphs, widthAtDepth, align === "justify");
    const built = buildCachedLines(lines);
    cache?.paragraphs.set(node, { depth, width: widthAtDepth, align, lines: built });
    return built;
  }

  /**
   * Extracts a paragraph/heading node's per-line font/spacing metrics —
   * shared by `emitParagraph`'s normal path and `emitOversizedRow`'s
   * line-by-line fallback, so both compute identical metrics from identical
   * inputs rather than risking two independently-maintained formulas
   * drifting apart.
   */
  /** A single line's natural (multiplier-1) line height at an arbitrary font size, via the body style's own size-to-line-height ratio — generalizes the heading-specific ratio this function used to inline. */
  function naturalLineHeightPt(fontSizePt: number): number {
    return fontSizePt * (style.lineHeightPt / style.fontSizePt);
  }

  function computeLineMetrics(node: PMNode, level: number): LineMetrics {
    const isHeading = level > 0;
    const fontSizePt = isHeading ? (HEADING_FONT_SIZES[level] ?? style.fontSizePt) : style.fontSizePt;
    const forceBold = isHeading;
    // Read directly off the node rather than threaded as a parameter like
    // `level`: unlike level (where the caller must decide "is this even a
    // heading", since a plain paragraph has no level attr at all),
    // lineHeight exists with identical meaning on every node type this
    // function ever receives, so there's nothing for a caller to decide.
    // Clamped defensively — unreachable through the toolbar (which only
    // ever offers 1/1.15/1.5/2), only relevant to a hand-crafted debug doc
    // (main.ts's window.__blankSheetLoadDebugState) — so a stray
    // NaN/0/negative value can't propagate into pagination math.
    const lineHeightMultiplier = Math.max(0.1, (node.attrs["lineHeight"] as number | undefined) ?? 1);
    // Exact for ordinary text at multiplier 1 — 11 * (15/11) !== 15 in
    // IEEE754 doubles, so only take the ratio-derived path when a heading
    // is actually involved.
    const baseLineHeightPt = isHeading ? naturalLineHeightPt(fontSizePt) : style.lineHeightPt;
    const lineHeightPt = baseLineHeightPt * lineHeightMultiplier;
    // Split evenly above/below rather than added entirely below: keeps
    // multi-line text from looking top-heavy within its own taller line
    // slot at a large multiplier, and makes a line's own originY a direct
    // function of its own multiplier — which is what keeps pageScheduler's
    // glyphRunsEqual repaint-skip comparison correct by construction for a
    // single-line paragraph with nothing after it on its page, not just by
    // coincidence.
    const extraLeadingPt = lineHeightPt - baseLineHeightPt;
    // Baseline is one value per line, from the regular variant's ascender at
    // this block's own font size — mixed bold/regular text on a line shares
    // a single baseline, matching real typesetting, regardless of per-glyph
    // font metrics.
    const ascenderPt = fontSet.regular.ascender * (fontSizePt / fontSet.regular.unitsPerEm);
    return { fontSizePt, lineHeightPt, extraLeadingPt, ascenderPt, forceBold };
  }

  /**
   * A rendered LINE's effective metrics, widened to fit its tallest run —
   * `computeLineMetrics` above is per-BLOCK (one nominal size for a whole
   * paragraph/heading); this is what actually makes a line containing a
   * larger font-size run visibly taller than its neighbors, the same way an
   * inline element with a bigger font grows the CSS line box around it.
   * `blockMetrics` still supplies the paragraph's own lineHeight multiplier
   * and heading forceBold — both stay block-level, orthogonal to any one
   * run's size.
   */
  function lineMetricsFor(line: CachedLine, blockMetrics: LineMetrics): LineMetrics {
    if (line.subRuns.length === 0) return blockMetrics; // blank line — nothing to widen for
    const maxSizePt = Math.max(...line.subRuns.map((r) => r.fontSizePt));
    if (maxSizePt === blockMetrics.fontSizePt) return blockMetrics; // common case: no mixed sizes on this line
    const lineHeightMultiplier = blockMetrics.lineHeightPt / naturalLineHeightPt(blockMetrics.fontSizePt);
    const baseLineHeightPt = naturalLineHeightPt(maxSizePt);
    const lineHeightPt = baseLineHeightPt * lineHeightMultiplier;
    return {
      fontSizePt: maxSizePt,
      lineHeightPt,
      extraLeadingPt: lineHeightPt - baseLineHeightPt,
      ascenderPt: fontSet.regular.ascender * (maxSizePt / fontSet.regular.unitsPerEm),
      forceBold: blockMetrics.forceBold,
    };
  }

  /**
   * Pushes one cached line's glyph run(s) (plus an optional list marker on
   * its first line) into `items` at an already-computed baseline `originY`.
   * Extracted out of `emitParagraph` so `emitOversizedRow` can push lines
   * one at a time, interleaved across several cells, using the exact same
   * item-shape logic instead of a second hand-maintained copy. `metrics`
   * must be this specific LINE's own effective metrics (`lineMetricsFor`),
   * not the block's nominal ones — its `lineHeightPt` is shared by every
   * item pushed here (the line's common baseline slot), but each sub-run's
   * OWN `fontSizePt` (not `metrics.fontSizePt`) drives that run's glyph
   * scale, so mixed sizes on one line each render correctly.
   */
  function pushLineItems(
    line: CachedLine,
    contentStart: number,
    lineIndex: number,
    originXAtDepth: number,
    originY: number,
    metrics: LineMetrics,
    marker: string | null,
    depth: number,
    cellBounds: GlyphRunItem["cellBounds"] | undefined,
  ): void {
    const { fontSizePt, lineHeightPt, forceBold } = metrics;
    if (line.subRuns.length === 0) {
      // Empty line (empty paragraph) — still needs an anchor run so
      // hit-testing/caret placement has somewhere to land.
      const font = forceBold ? pickFont(fontSet, true, false) : fontSet.regular;
      items.push({
        type: "glyphs",
        originX: originXAtDepth,
        originY,
        fontId: font.id,
        fontSizePt,
        lineHeightPt,
        color: style.color,
        // An empty line has no text to underline/strike through.
        underline: false,
        strike: false,
        glyphs: EMPTY_GLYPHS as PositionedGlyph[],
        docPosStart: contentStart + line.charStart,
        docPosEnd: contentStart + line.charEnd,
        cellBounds,
      });
    } else {
      for (const subRun of line.subRuns) {
        items.push({
          type: "glyphs",
          originX: originXAtDepth,
          // Superscript/subscript runs shift off the line's shared baseline
          // by their own precomputed offset (0 for ordinary text) — every
          // other sub-run on the line keeps sitting exactly on `originY`.
          originY: originY + subRun.baselineShiftPt,
          fontId: subRun.fontId,
          // This sub-run's OWN resolved size (may differ from a sibling
          // sub-run sharing this line), not the line-level `fontSizePt`
          // above — `lineHeightPt` (the line's shared height/baseline
          // slot) stays uniform across every item on the line; the glyph
          // scale doesn't.
          fontSizePt: subRun.fontSizePt,
          lineHeightPt,
          color: subRun.color ? parseHexColor(subRun.color) : style.color,
          underline: subRun.underline,
          strike: subRun.strike,
          // Reused by reference, unmodified — the entire point of caching
          // clusterOffset instead of an absolute docPos. Zero per-glyph
          // allocation on a shape-cache hit.
          glyphs: subRun.glyphs,
          docPosStart: contentStart + subRun.charStart,
          docPosEnd: contentStart + subRun.charEnd,
          cellBounds,
        });
      }
    }

    // Pushed AFTER this line's own item(s), deliberately: on an EMPTY
    // list item, this marker and the empty-line anchor run above share
    // the identical zero-width [contentStart, contentStart) doc range.
    // findRunContaining's exact-docPosEnd fallback pass is first-match-
    // wins, so emitting the marker second lets the real per-line item
    // (with the correct, indented originX) win that tie — the caret on
    // an empty list item lands after the bullet, not on top of it. When
    // the line is non-empty, order doesn't matter: its non-empty range
    // always wins outright in findRunContaining's first (half-open) pass.
    if (marker !== null && lineIndex === 0) {
      const font = pickFont(fontSet, false, false);
      items.push({
        type: "glyphs",
        originX: style.margin.left + INDENT_PT * (depth - 1) + MARKER_GAP_PT,
        originY,
        fontId: font.id,
        fontSizePt,
        lineHeightPt,
        color: style.color,
        // A list marker (bullet/number) is never underlined/struck through.
        underline: false,
        strike: false,
        glyphs: shapeMarkerGlyphs(marker, font, fontSizePt),
        docPosStart: contentStart,
        docPosEnd: contentStart,
      });
    }
  }

  /**
   * Lays out one paragraph's lines at `depth`, optionally attaching a list
   * marker (bullet/number) to its first line. `marker` is non-null only
   * when this paragraph is a list_item's own leading paragraph. `level`
   * (0 = plain paragraph, 1-6 = heading) selects per-block font metrics —
   * headings are top-level only, so `level` and `marker` are never both
   * non-default at once.
   *
   * `override` is set only when called from `layoutTable` (see below): it
   * replaces the depth-derived width/origin with the calling cell's own
   * column width/x, replaces the shared page `cursorY` with a per-cell
   * running Y the caller manages itself (table row layout makes its own,
   * whole-row pagination decision before any cell is emitted, so per-line
   * `flushPage` here would be wrong), and — when `measureOnly` is set —
   * skips pushing any items at all, used by `layoutTable`'s first pass to
   * learn a cell's content height (shape-cache hit, so this costs nothing
   * extra on the second, real pass). Returns the total height consumed, so
   * `layoutTable` can measure/stack multiple paragraphs within one cell.
   */
  function emitParagraph(
    node: PMNode,
    contentStart: number,
    depth: number,
    marker: string | null,
    level: number,
    override?: { originX: number; startY: number; widthPt: number; cellBounds?: GlyphRunItem["cellBounds"]; measureOnly: boolean },
  ): number {
    const metrics = computeLineMetrics(node, level);
    const { forceBold } = metrics;
    const widthAtDepth = override ? override.widthPt : contentWidth - INDENT_PT * depth;
    const originXAtDepth = override ? override.originX : style.margin.left + INDENT_PT * depth;
    const align = alignOf(node);
    const cachedLines = getCachedLines(node, depth, widthAtDepth, metrics.fontSizePt, forceBold, align);
    let consumed = 0;

    cachedLines.forEach((line, lineIndex) => {
      // Widened to fit this line's own tallest run when it contains a
      // larger font-size mark than the block's own nominal size — the
      // common case (no mixed sizes) is just `metrics` again, no extra cost.
      const lineMetrics = lineMetricsFor(line, metrics);
      const { lineHeightPt, extraLeadingPt, ascenderPt } = lineMetrics;

      // Pagination bookkeeping is NOT part of the cache — a paragraph's own
      // shape never changes, but which page its lines fall on can (earlier
      // content may have grown/shrunk by whole lines), so this stays a
      // per-render, per-line check even on a full cache hit. Skipped under
      // `override`: layoutTable already made one whole-row pagination
      // decision before calling us, and manages its own running Y.
      if (!override) {
        if (cursorY + lineHeightPt > contentHeight) flushPage();
      }
      const y = override ? override.startY + consumed : style.margin.top + cursorY;
      const originY = y + extraLeadingPt / 2 + ascenderPt;
      const lineOriginX = originXAtDepth + alignOffsetFor(align, widthAtDepth, line);

      if (!override?.measureOnly) {
        pushLineItems(line, contentStart, lineIndex, lineOriginX, originY, lineMetrics, marker, depth, override?.cellBounds);
      }

      consumed += lineHeightPt;
      if (!override) cursorY += lineHeightPt;
    });

    return consumed;
  }

  /**
   * Walks any block-group parent's children (the doc itself, or a
   * list_item's post-paragraph tail, via `startIndex: 1` — the schema
   * allows "paragraph block*", so a list_item can have further paragraphs/
   * headings/nested lists after its leading paragraph, not just lists).
   */
  function layoutBlockChildren(parent: PMNode, parentContentStart: number, depth: number, startIndex = 0): void {
    parent.forEach((child, offsetInParent, index) => {
      if (index < startIndex) return;
      const childContentStart = parentContentStart + offsetInParent + 1;
      if (child.type.name === "paragraph") {
        emitParagraph(child, childContentStart, depth, null, 0);
        cursorY += style.paragraphSpacingPt;
      } else if (child.type.name === "heading") {
        emitParagraph(child, childContentStart, depth, null, child.attrs["level"] as number);
        cursorY += style.paragraphSpacingPt;
      } else if (child.type.name === "bullet_list" || child.type.name === "ordered_list") {
        layoutList(child, childContentStart, depth + 1);
      } else if (child.type.name === "table") {
        layoutTable(child, childContentStart, depth);
      }
    });
  }

  /** Walks a bullet_list/ordered_list's list_items, tracking a counter local to this list instance (nested lists never share or compound it). */
  function layoutList(listNode: PMNode, listContentStart: number, itemDepth: number): void {
    const ordered = listNode.type.name === "ordered_list";
    let counter = ordered ? (listNode.attrs["order"] as number) : 1;

    listNode.forEach((item, offsetInList) => {
      const itemContentStart = listContentStart + offsetInList + 1;
      const markerText = ordered ? `${counter}.` : "•";
      counter += 1;

      // Schema guarantees list_item content is "paragraph block*".
      // itemContentStart is the list_item's OWN content start, i.e. the
      // leading paragraph's opening boundary — its content start is one
      // further in, same as every other node-to-child content-start step
      // elsewhere in this file (parentContentStart + offset + 1).
      const leadingParagraph = item.firstChild;
      if (leadingParagraph) {
        emitParagraph(leadingParagraph, itemContentStart + 1, itemDepth, markerText, 0);
        cursorY += style.paragraphSpacingPt;
      }

      // Everything after the leading paragraph (further paragraphs/
      // headings/nested lists — the schema's "paragraph block*" allows all
      // of it, e.g. via Shift+Enter inside a list item), not just nested
      // lists.
      layoutBlockChildren(item, itemContentStart, itemDepth, 1);
    });
  }

  /**
   * Pushes thin filled RectItems for one row's grid lines: a top border
   * spanning the table's full width, a vertical separator at each column
   * boundary spanning just this row's height, and — when `isLastRowOnPage`
   * is set — one more horizontal strip along the bottom. Called once per row
   * from inside layoutTable's per-page-aware loop; whichever row starts a
   * new page redraws its own top border there for free, but the bottom
   * border needs the caller to explicitly say when a row is the last one
   * landing on its particular page (true final table row, OR immediately
   * followed by a page break) — otherwise a row that happens to fall right
   * before a page break renders with no bottom edge at all.
   */
  function emitTableRowGridLines(
    originXAtDepth: number,
    widthAtDepth: number,
    rowTopY: number,
    rowHeight: number,
    colWidths: number[],
    isLastRowOnPage: boolean,
  ): void {
    const top = style.margin.top + rowTopY;
    const bottom = top + rowHeight;
    items.push({ type: "rect", x: originXAtDepth, y: top, w: widthAtDepth, h: TABLE_BORDER_PT, fill: TABLE_BORDER_COLOR });
    if (isLastRowOnPage) {
      items.push({ type: "rect", x: originXAtDepth, y: bottom - TABLE_BORDER_PT, w: widthAtDepth, h: TABLE_BORDER_PT, fill: TABLE_BORDER_COLOR });
    }
    const colOffsets = cumulativeOffsets(colWidths);
    for (let col = 0; col < colWidths.length; col++) {
      items.push({ type: "rect", x: originXAtDepth + colOffsets[col]!, y: top, w: TABLE_BORDER_PT, h: rowHeight, fill: TABLE_BORDER_COLOR });
    }
    // Right edge — same convention as each separator above (drawn starting
    // AT the boundary x, extending further right by TABLE_BORDER_PT), so
    // this matches the original uniform-width code's col === colCount case
    // exactly rather than shifting the border inward.
    items.push({ type: "rect", x: originXAtDepth + widthAtDepth, y: top, w: TABLE_BORDER_PT, h: rowHeight, fill: TABLE_BORDER_COLOR });
  }

  /**
   * Fallback for a row whose own content is taller than a full page — the
   * normal "whole row moves to the next page as a unit" rule has no page
   * that row could ever fit on, so this splits that ONE row (never the
   * whole table) across as many pages as it needs, line by line, walking
   * every cell's flattened line-stream in lockstep so every column breaks
   * at the same page boundary. Always emits at least one line per page
   * segment (even if that single line alone is taller than a page) so
   * forward progress is guaranteed and this can never infinite-loop.
   *
   * Starts on a fresh page when the current one isn't already empty, to
   * give the (necessarily multi-page) row the most room possible — an
   * oversized row sharing a page with prior content would just waste one
   * of its own page-segments on whatever little space is left.
   *
   * Every segment except the last is immediately followed by a forced
   * `flushPage`, so it's always alone on its own page and always gets a
   * bottom border. The last segment is the only one where a following row
   * might still land on the same page — `nextRowHeight` (the table's
   * already-measured next row, or null past the table's last row) lets it
   * apply the same lookahead `layoutTable` uses for ordinary rows.
   */
  function emitOversizedRow(
    row: PMNode,
    rowContentStart: number,
    originXAtDepth: number,
    widthAtDepth: number,
    colWidths: number[],
    depth: number,
    rowIndex: number,
    isLastTableRow: boolean,
    nextRowHeight: number | null,
  ): void {
    interface FlatLine {
      contentStart: number;
      line: CachedLine;
      lineIndex: number;
      metrics: LineMetrics;
      gapAfterPt: number;
      /** Already includes this line's own align offset — computed here (where innerColWidth/align are in scope) rather than at push time. */
      originX: number;
    }

    const colOffsets = cumulativeOffsets(colWidths);
    const cellStreams: FlatLine[][] = [];
    row.forEach((cell, cellOffset, colIndex) => {
      const cellContentStart = rowContentStart + cellOffset + 1;
      const innerColWidth = colWidths[colIndex]! - CELL_PADDING_PT * 2;
      const cellX = originXAtDepth + colOffsets[colIndex]! + CELL_PADDING_PT;
      const stream: FlatLine[] = [];
      cell.forEach((para, paraOffset) => {
        const paraContentStart = cellContentStart + paraOffset + 1;
        const metrics = computeLineMetrics(para, 0);
        const align = alignOf(para);
        const cachedLines = getCachedLines(para, depth, innerColWidth, metrics.fontSizePt, metrics.forceBold, align);
        cachedLines.forEach((line, lineIndex) => {
          stream.push({
            contentStart: paraContentStart,
            line,
            lineIndex,
            // Per-LINE, not the paragraph's flat nominal metrics — same
            // mixed-size widening as emitParagraph's normal path.
            metrics: lineMetricsFor(line, metrics),
            gapAfterPt: lineIndex === cachedLines.length - 1 ? style.paragraphSpacingPt : 0,
            originX: cellX + alignOffsetFor(align, innerColWidth, line),
          });
        });
      });
      cellStreams.push(stream);
    });

    const cursors: number[] = cellStreams.map(() => 0);
    const allExhausted = () => cellStreams.every((stream, i) => cursors[i]! >= stream.length);

    // Reuse whatever room remains on the CURRENT page for the row's first
    // page-segment, instead of always starting the split on a fresh page —
    // an oversized row midway down a page (e.g. the table's second row)
    // would otherwise waste all the remaining space on that page and jump
    // straight to the top of the next one. Only forces a flush first when
    // there isn't even room for the row's own first line here, so the
    // "always place >=1 line per segment" progress guarantee below still
    // holds on this very first segment too.
    if (cursorY > 0) {
      const firstStepPt = Math.max(
        0,
        ...cellStreams.filter((stream) => stream.length > 0).map((stream) => stream[0]!.metrics.lineHeightPt + stream[0]!.gapAfterPt),
      );
      if (cursorY + CELL_PADDING_PT * 2 + firstStepPt > contentHeight) flushPage();
    }

    while (!allExhausted()) {
      const rowTopY = cursorY;
      let segY = CELL_PADDING_PT;

      // One cellBounds object per column for this segment, shared by every
      // line pushed into that column below — its `h` isn't known until the
      // segment finishes packing (below), so it starts at 0 and gets
      // patched in place afterward. Every already-pushed GlyphRunItem picks
      // up the corrected height for free, since they all hold the same
      // object reference rather than a copy — matching this codebase's
      // established cellBounds convention (hitTest.ts/caretGeometry.ts
      // already compare cellBounds by reference, not value). Without this,
      // an oversized row's glyphs carried no cellBounds at all, silently
      // opting them out of cell-scoped hit-testing/caret AND out of the
      // column-resize hover/drag hit-test, which both depend on it.
      const segCellBounds = colWidths.map((w, c) => ({
        x: originXAtDepth + colOffsets[c]!,
        y: style.margin.top + rowTopY,
        w,
        h: 0,
        row: rowIndex,
        col: c,
      }));

      for (;;) {
        let maxStep = 0;
        let anyRemaining = false;
        for (let c = 0; c < cellStreams.length; c++) {
          const stream = cellStreams[c]!;
          const idx = cursors[c]!;
          if (idx >= stream.length) continue;
          anyRemaining = true;
          // gapAfterPt (space before this cell's OWN next paragraph) only
          // belongs in the shared step when that next line actually exists
          // in this cell's stream. On a cell's absolute last line — e.g. a
          // short/empty neighboring cell finishing early while another
          // cell's paragraph keeps going — there's nothing after it in this
          // cell to justify the extra space, so folding it in here would
          // inflate the row's shared advance for every cell, not just this
          // one, even though this cell contributes no more lines at all.
          const hasMoreInThisCell = idx + 1 < stream.length;
          const step = stream[idx]!.metrics.lineHeightPt + (hasMoreInThisCell ? stream[idx]!.gapAfterPt : 0);
          if (step > maxStep) maxStep = step;
        }
        if (!anyRemaining) break;
        // Only allow breaking the segment once at least one line has been
        // placed — otherwise a single line taller than a full page would
        // never fit and this would flush pages forever without progress.
        if (segY > CELL_PADDING_PT && rowTopY + segY + maxStep > contentHeight) break;

        for (let c = 0; c < cellStreams.length; c++) {
          const stream = cellStreams[c]!;
          const idx = cursors[c]!;
          if (idx >= stream.length) continue;
          const fl = stream[idx]!;
          const y = style.margin.top + rowTopY + segY;
          const originY = y + fl.metrics.extraLeadingPt / 2 + fl.metrics.ascenderPt;
          pushLineItems(fl.line, fl.contentStart, fl.lineIndex, fl.originX, originY, fl.metrics, null, depth, segCellBounds[c]);
          cursors[c] = idx + 1;
        }
        segY += maxStep;
      }

      const segHeight = segY + CELL_PADDING_PT;
      for (const cb of segCellBounds) cb.h = segHeight;
      const stillMore = !allExhausted();
      const nextRowFitsHere = !stillMore && nextRowHeight !== null && nextRowHeight <= contentHeight && rowTopY + segHeight + nextRowHeight <= contentHeight;
      const isLastRowOnPage = stillMore || isLastTableRow || !nextRowFitsHere;
      emitTableRowGridLines(originXAtDepth, widthAtDepth, rowTopY, segHeight, colWidths, isLastRowOnPage);
      cursorY = rowTopY + segHeight;

      if (stillMore) flushPage();
    }
  }

  /**
   * Two-pass row layout: every row makes exactly one pagination decision
   * (the whole row moves to the next page if it doesn't fit — rows never
   * split mid-row), which requires knowing the row's height — the max of
   * its cells' independently-wrapped content heights — before any cell is
   * emitted. Pass 1 shapes every cell in every row at its own column's width
   * via emitParagraph's `measureOnly` mode (populates the shape cache,
   * pushes nothing) and records every row's height up front — needed not
   * just for this row's own pagination decision, but to look one row ahead
   * and know whether THIS row is the last one landing on its page, since a
   * row's bottom border must be drawn explicitly whenever the next row
   * lands on a different page (otherwise the table looks visually unclosed
   * at the bottom of every page but the last). Pass 2 re-calls emitParagraph
   * for the same nodes/width (a cache hit, so effectively free) to actually
   * push glyph items at each row's now-known Y. Columns can have different
   * widths (see the `colWidths` schema attr / `resolveColWidths`), fixed at
   * table level — not per-row.
   *
   * A row whose own content is taller than a full page (`rowHeight >
   * contentHeight`) has no page it could ever fit on as a unit — that rare
   * case is delegated to `emitOversizedRow`, which splits just that one
   * row line-by-line instead.
   */
  function layoutTable(table: PMNode, tableContentStart: number, depth: number): void {
    const widthAtDepth = contentWidth - INDENT_PT * depth;
    const originXAtDepth = style.margin.left + INDENT_PT * depth;
    const colCount = table.firstChild?.childCount ?? 0;
    if (colCount === 0) return;
    const colWidths = resolveColWidths(table, colCount, widthAtDepth);
    const colOffsets = cumulativeOffsets(colWidths);
    const rowCount = table.childCount;

    const rowHeights: number[] = [];
    table.forEach((row) => {
      const cellHeights: number[] = [];
      row.forEach((cell, _cellOffset, colIndex) => {
        const innerColWidth = colWidths[colIndex]! - CELL_PADDING_PT * 2;
        let h = 0;
        cell.forEach((para) => {
          h += emitParagraph(para, 0, depth, null, 0, { originX: 0, startY: 0, widthPt: innerColWidth, measureOnly: true });
          h += style.paragraphSpacingPt;
        });
        cellHeights.push(h);
      });
      rowHeights.push(Math.max(...cellHeights) + CELL_PADDING_PT * 2);
    });

    table.forEach((row, rowOffset, rowIndex) => {
      const rowContentStart = tableContentStart + rowOffset + 1;
      const rowHeight = rowHeights[rowIndex]!;
      const isLastTableRow = rowIndex === rowCount - 1;
      const nextRowHeight = isLastTableRow ? null : rowHeights[rowIndex + 1]!;

      if (rowHeight > contentHeight) {
        emitOversizedRow(row, rowContentStart, originXAtDepth, widthAtDepth, colWidths, depth, rowIndex, isLastTableRow, nextRowHeight);
        return;
      }

      if (cursorY + rowHeight > contentHeight) flushPage();
      const rowTopY = cursorY;

      row.forEach((cell, cellOffset, colIndex) => {
        const cellContentStart = rowContentStart + cellOffset + 1;
        const outerColWidth = colWidths[colIndex]!;
        const innerColWidth = outerColWidth - CELL_PADDING_PT * 2;
        const cellX = originXAtDepth + colOffsets[colIndex]! + CELL_PADDING_PT;
        const cellBounds = {
          x: cellX - CELL_PADDING_PT,
          y: style.margin.top + rowTopY,
          w: outerColWidth,
          h: rowHeight,
          row: rowIndex,
          col: colIndex,
        };
        let y = style.margin.top + rowTopY + CELL_PADDING_PT;
        cell.forEach((para, paraOffset) => {
          const consumed = emitParagraph(para, cellContentStart + paraOffset + 1, depth, null, 0, {
            originX: cellX,
            startY: y,
            widthPt: innerColWidth,
            cellBounds,
            measureOnly: false,
          });
          y += consumed + style.paragraphSpacingPt;
        });
      });

      // The next row's top border doubles as this row's bottom border only
      // when both land on the same page — so this row needs its own
      // explicit bottom border whenever it's the last one on its page,
      // whether that's because it's the table's true final row, or because
      // the next row won't fit here (including an oversized next row, which
      // always starts on a fresh page of its own).
      const nextRowFitsHere = nextRowHeight !== null && nextRowHeight <= contentHeight && rowTopY + rowHeight + nextRowHeight <= contentHeight;
      const isLastRowOnPage = isLastTableRow || !nextRowFitsHere;

      emitTableRowGridLines(originXAtDepth, widthAtDepth, rowTopY, rowHeight, colWidths, isLastRowOnPage);
      cursorY = rowTopY + rowHeight;
    });

    cursorY += style.paragraphSpacingPt;
  }

  layoutBlockChildren(doc, 0, 0);
  flushPage();

  // Two-pass: the footer's {pages} token needs the FINAL page count, only
  // known once every flushPage() above has run.
  if (style.footerText) {
    const totalPages = pages.length;
    for (const page of pages) {
      page.items.push(buildFooterItem(page.pageIndex + 1, totalPages, style, fontSet, contentWidth));
    }
  }

  const fonts: Record<string, FontRef> = {};
  const allFonts: LoadedFont[] = [fontSet.regular, fontSet.bold, fontSet.italic, fontSet.boldItalic];
  for (const f of allFonts) {
    fonts[f.id] = { id: f.id, family: f.family, unitsPerEm: f.unitsPerEm };
  }

  return { pages, fonts };
}
