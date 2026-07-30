import type { Node as PMNode } from "prosemirror-model";
import { pickFont, type FontSet, type LoadedFont } from "./fonts.js";
import { shapeText } from "./shape.js";
import { findBreakOpportunities } from "./linebreak.js";
import type { DisplayList, FontRef, GlyphRunItem, PageDisplayList, PositionedGlyph, RGBA } from "./displaylist.js";

export interface PageStyle {
  pageWidthPt: number;
  pageHeightPt: number;
  margin: { top: number; right: number; bottom: number; left: number };
  fontSizePt: number;
  lineHeightPt: number;
  paragraphSpacingPt: number;
  color: RGBA;
}

/** A maximal run of paragraph text sharing the same bold/italic state. */
interface StyleRun {
  text: string;
  /** Character offset into the paragraph's full text where this run starts. */
  startOffset: number;
  bold: boolean;
  italic: boolean;
}

/** A shaped glyph, still paragraph-relative (not yet placed on a line). */
interface ParagraphGlyph {
  glyphId: number;
  /** Character offset into the paragraph's text this glyph originated from. */
  cluster: number;
  /** X-advance in points, already scaled by this glyph's own font's unitsPerEm. */
  advance: number;
  fontId: string;
}

interface LineGlyph {
  glyphId: number;
  x: number;
  advance: number;
  cluster: number;
  fontId: string;
}

interface Line {
  glyphs: LineGlyph[];
  /** Character offset range [charStart, charEnd) this line covers in the paragraph text. */
  charStart: number;
  charEnd: number;
}

/** A maximal run of one line's glyphs sharing one font (a bold/italic boundary). */
interface CachedSubRun {
  fontId: string;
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
      const boundary = i === line.glyphs.length || line.glyphs[i]!.fontId !== line.glyphs[subStart]!.fontId;
      if (!boundary) continue;

      const subGlyphs = line.glyphs.slice(subStart, i);
      const charStart = subGlyphs[0]!.cluster;
      const charEnd = i < line.glyphs.length ? line.glyphs[i]!.cluster : line.charEnd;

      subRuns.push({
        fontId: subGlyphs[0]!.fontId,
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
 * Caches each paragraph's shaped-and-line-broken-and-sub-run-split result,
 * keyed by the paragraph node's own object reference rather than a content
 * hash. ProseMirror reuses node references for subtrees a transaction
 * didn't touch, so an untouched paragraph is a free reference-equality
 * cache hit — no hashing needed. `CachedLine` stays an internal type; only
 * this opaque handle is public. Invalidated wholesale (see
 * `layoutDocument`) whenever the font set or content width changes, since a
 * cached `CachedLine[]` was shaped/wrapped against a specific font and
 * width.
 */
export interface LayoutCache {
  paragraphs: WeakMap<PMNode, CachedLine[]>;
  generation: string;
}

export function createLayoutCache(): LayoutCache {
  return { paragraphs: new WeakMap(), generation: "" };
}

// Bold/italic detection is convention-based (matches mark type names, not a
// specific schema object) so doc-core doesn't need to depend on the app's
// schema module — any schema naming its marks "strong"/"em" works.
function isBold(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "strong");
}
function isItalic(node: PMNode): boolean {
  return node.marks.some((m) => m.type.name === "em");
}

/**
 * Splits a paragraph's inline content into maximal runs of uniform
 * bold/italic state. Adjacent text nodes sharing the same style are merged
 * (ProseMirror doesn't guarantee same-mark text nodes stay joined across
 * edits), so typing doesn't fragment shaping into many tiny runs.
 */
function splitIntoStyleRuns(paragraph: PMNode): StyleRun[] {
  const runs: StyleRun[] = [];
  let offset = 0;
  paragraph.forEach((child) => {
    const text = child.isText ? (child.text ?? "") : "";
    if (text.length > 0) {
      const bold = isBold(child);
      const italic = isItalic(child);
      const last = runs[runs.length - 1];
      if (last && last.bold === bold && last.italic === italic) {
        last.text += text;
      } else {
        runs.push({ text, startOffset: offset, bold, italic });
      }
    }
    offset += child.nodeSize;
  });
  if (runs.length === 0) runs.push({ text: "", startOffset: 0, bold: false, italic: false });
  return runs;
}

/**
 * Shapes each style run separately (HarfBuzz can't shape mixed-font text in
 * one call) and concatenates the results into one paragraph-relative glyph
 * stream. Cross-run kerning loss at a style boundary is correct, expected
 * behavior — there's no such thing as kerning between two different font
 * files. Each glyph's advance uses its own run's font's unitsPerEm, since
 * bold/italic variants of a family aren't guaranteed to share it with regular.
 */
function shapeParagraph(runs: StyleRun[], fontSet: FontSet, fontSizePt: number): ParagraphGlyph[] {
  const out: ParagraphGlyph[] = [];
  for (const run of runs) {
    if (run.text.length === 0) continue;
    const font = pickFont(fontSet, run.bold, run.italic);
    const scale = fontSizePt / font.unitsPerEm;
    for (const g of shapeText(font, run.text)) {
      out.push({
        glyphId: g.glyphId,
        cluster: run.startOffset + g.cluster,
        advance: g.xAdvance * scale,
        fontId: font.id,
      });
    }
  }
  return out;
}

/**
 * Greedy line breaking over an already-shaped, paragraph-relative glyph
 * stream (see shapeParagraph): walk the glyphs against UAX #14 break
 * opportunities, cutting at the last legal break whenever the next glyph
 * would overflow maxWidthPt. Run boundaries (style changes) don't affect
 * this — it's unaware of which font any glyph came from.
 */
function layoutParagraphLines(text: string, glyphs: ParagraphGlyph[], maxWidthPt: number): Line[] {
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

    lineGlyphs.push({ glyphId: g.glyphId, x: cursorX, advance, cluster: g.cluster, fontId: g.fontId });
    cursorX += advance;
  }
  rawLines.push(lineGlyphs);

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

export function layoutDocument(
  doc: PMNode,
  fontSet: FontSet,
  style: PageStyle,
  cache?: LayoutCache,
): DisplayList {
  const contentWidth = style.pageWidthPt - style.margin.left - style.margin.right;
  const contentHeight = style.pageHeightPt - style.margin.top - style.margin.bottom;
  // Baseline is one value per line, from the regular variant's ascender —
  // mixed bold/regular text on a line shares a single baseline, matching
  // real typesetting, regardless of per-glyph font metrics.
  const ascenderPt = fontSet.regular.ascender * (style.fontSizePt / fontSet.regular.unitsPerEm);

  if (cache) {
    const generation =
      `${fontSet.regular.id}:${fontSet.bold.id}:${fontSet.italic.id}:${fontSet.boldItalic.id}:` +
      `${style.fontSizePt}:${contentWidth}`;
    if (cache.generation !== generation) {
      cache.paragraphs = new WeakMap();
      cache.generation = generation;
    }
  }

  const pages: PageDisplayList[] = [];
  let items: GlyphRunItem[] = [];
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

  let runningPos = 0;
  doc.forEach((child) => {
    const contentStart = runningPos + 1; // entering the block node consumes 1 position

    let cachedLines = cache?.paragraphs.get(child);
    if (!cachedLines) {
      const text = child.textContent;
      const styleRuns = splitIntoStyleRuns(child);
      const paragraphGlyphs = shapeParagraph(styleRuns, fontSet, style.fontSizePt);
      const lines = layoutParagraphLines(text, paragraphGlyphs, contentWidth);
      cachedLines = buildCachedLines(lines);
      cache?.paragraphs.set(child, cachedLines);
    }

    for (const line of cachedLines) {
      // Pagination bookkeeping is NOT part of the cache — a paragraph's own
      // shape never changes, but which page its lines fall on can (earlier
      // content may have grown/shrunk by whole lines), so this stays a
      // per-render, per-line check even on a full cache hit.
      if (cursorY + style.lineHeightPt > contentHeight) flushPage();
      const originY = style.margin.top + cursorY + ascenderPt;

      if (line.subRuns.length === 0) {
        // Empty line (empty paragraph) — still needs an anchor run so
        // hit-testing/caret placement has somewhere to land.
        items.push({
          type: "glyphs",
          originX: style.margin.left,
          originY,
          fontId: fontSet.regular.id,
          fontSizePt: style.fontSizePt,
          color: style.color,
          glyphs: EMPTY_GLYPHS as PositionedGlyph[],
          docPosStart: contentStart + line.charStart,
          docPosEnd: contentStart + line.charEnd,
        });
      } else {
        for (const subRun of line.subRuns) {
          items.push({
            type: "glyphs",
            originX: style.margin.left,
            originY,
            fontId: subRun.fontId,
            fontSizePt: style.fontSizePt,
            color: style.color,
            // Reused by reference, unmodified — the entire point of caching
            // clusterOffset instead of an absolute docPos. Zero per-glyph
            // allocation on a shape-cache hit.
            glyphs: subRun.glyphs,
            docPosStart: contentStart + subRun.charStart,
            docPosEnd: contentStart + subRun.charEnd,
          });
        }
      }
      cursorY += style.lineHeightPt;
    }
    cursorY += style.paragraphSpacingPt;
    runningPos += child.nodeSize;
  });
  flushPage();

  const fonts: Record<string, FontRef> = {};
  const allFonts: LoadedFont[] = [fontSet.regular, fontSet.bold, fontSet.italic, fontSet.boldItalic];
  for (const f of allFonts) {
    fonts[f.id] = { id: f.id, family: f.family, unitsPerEm: f.unitsPerEm };
  }

  return { pages, fonts };
}
