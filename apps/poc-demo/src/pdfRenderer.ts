import {
  PDFDocument,
  PDFHexString,
  PDFString,
  rgb,
  pushGraphicsState,
  popGraphicsState,
  beginText,
  endText,
  setFontAndSize,
  setTextMatrix,
  showText,
  setFillingColor,
  type PDFFont,
  type PDFName,
  type PDFOperator,
} from "@cantoo/pdf-lib";
import fontkit from "@pdf-lib/fontkit";
import type { DisplayList, LoadedFont } from "@blank-sheet/doc-core";
import { throwIfAborted, yieldToBrowser, type Progress } from "./async.js";

export interface RenderToPdfOptions {
  onProgress?: (progress: Progress) => void;
  signal?: AbortSignal;
}

// Same fractions of fontSizePt as canvasRenderer.ts's paintDecorations —
// kept in sync by hand since the two renderers don't share a decoration
// helper, matching how glyph painting itself is independently implemented
// in each (Path2D fill vs. PDF text operators).
const UNDERLINE_OFFSET_RATIO = 0.12;
const STRIKE_OFFSET_RATIO = -0.3;
const DECORATION_THICKNESS_RATIO = 0.06;

interface DecoratableGlyphRun {
  originX: number;
  originY: number;
  fontSizePt: number;
  color: { r: number; g: number; b: number };
  underline: boolean;
  strike: boolean;
  glyphs: { x: number; advance: number }[];
}

function runWidth(item: DecoratableGlyphRun): number {
  const last = item.glyphs[item.glyphs.length - 1];
  if (!last) return 0;
  const first = item.glyphs[0]!;
  return last.x + last.advance - first.x;
}

function utf16CodeUnitsHex(text: string): string {
  let hex = "";
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, "0");
  return hex;
}

const BFCHAR_CHUNK_SIZE = 100;

/** A PDF ToUnicode CMap (PostScript-ish CMap syntax, same shape pdf-lib's own default one uses) mapping our own glyph id -> exact source text, chunked to the spec's 100-entries-per-beginbfchar block limit. */
function buildToUnicodeCmap(glyphUnicode: Map<number, string>): string {
  const entries = [...glyphUnicode.entries()].sort((a, b) => a[0] - b[0]);
  const lines = entries.map(([glyphId, text]) => `<${glyphId.toString(16).padStart(4, "0")}> <${utf16CodeUnitsHex(text)}>`);
  let blocks = "";
  for (let i = 0; i < lines.length; i += BFCHAR_CHUNK_SIZE) {
    const chunk = lines.slice(i, i + BFCHAR_CHUNK_SIZE);
    blocks += `${chunk.length} beginbfchar\n${chunk.join("\n")}\nendbfchar\n`;
  }
  return `/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<0000><ffff>
endcodespacerange
${blocks}endcmap
CMapName currentdict /CMap defineresource pop
end
end`;
}

/** The subset of PDFContext's public API these overrides need. */
interface PdfLibContextLike {
  flateStream: (contents: string | Uint8Array) => unknown;
  register: (obj: unknown) => unknown;
  obj: (literal: Record<string, unknown>) => unknown;
}

/**
 * Assigns each painted (native glyph id, source text) pair actually used by
 * one font a PDF CID (the code this file writes into each `Tj`/`showText`
 * call). A native glyph id gets to keep itself as its own CID — the
 * overwhelmingly common case, and what makes `CIDToGIDMap` stay a pure
 * identity pass-through for every glyph used consistently. Only a native
 * glyph id reused with a genuinely DIFFERENT source text (HarfBuzz legally
 * reuses one glyph shape across unrelated clusters/words — confirmed with
 * real Malayalam text: the same glyph id painted "ടെ" in one word and
 * "കൊ" in another) gets a fresh, synthetic CID starting just above the
 * font's own real glyph count — so it can never collide with a real
 * glyph id. This is what makes per-occurrence-correct ToUnicode possible
 * at all: a PDF ToUnicode CMap can only give one CID one meaning for the
 * WHOLE document, so two different meanings for what HarfBuzz calls "the
 * same glyph" must become two different CIDs, not one glyph id doing
 * double duty.
 */
class GlyphCidAssigner {
  private readonly firstTextByGlyph = new Map<number, string>();
  private readonly cidByPair = new Map<string, number>();
  private nextSyntheticCid: number;
  readonly cidToGid = new Map<number, number>();
  readonly cidToText = new Map<number, string>();

  constructor(numGlyphs: number) {
    this.nextSyntheticCid = numGlyphs;
  }

  cidFor(glyphId: number, text: string): number {
    const key = `${glyphId} ${text}`;
    const existing = this.cidByPair.get(key);
    if (existing !== undefined) return existing;

    const firstText = this.firstTextByGlyph.get(glyphId);
    const cid = firstText === undefined ? glyphId : this.nextSyntheticCid++;
    if (firstText === undefined) this.firstTextByGlyph.set(glyphId, text);
    this.cidByPair.set(key, cid);
    this.cidToGid.set(cid, glyphId);
    this.cidToText.set(cid, text);
    return cid;
  }
}

/**
 * Replaces pdf-lib's own ToUnicode CMap AND CIDToGIDMap/widths construction
 * (`CustomFontEmbedder.embedUnicodeCmap`/`embedCIDFontDict`, called
 * internally during `pdfDoc.save()`) with ones built from `assigner`'s own
 * ground truth. pdf-lib's default ToUnicode CMap is built by iterating the
 * font's `characterSet` and doing an isolated, single-codepoint
 * `glyphForCodePoint` lookup per character — a different, un-contextual
 * "shaping" pass from the real HarfBuzz pass `shape.ts` already ran to pick
 * the glyph ids this file paints (see this file's own header comment), and
 * its default `CIDToGIDMap: 'Identity'` (assumed by `computeWidths` too)
 * can't express the same glyph id meaning two different things depending
 * on where it's used. There's no public pdf-lib API for either, so this
 * reaches into the embedder instance pdf-lib itself created and swaps in
 * our own before `pdfDoc.save()` invokes it.
 */
function installCidRemapOverride(pdfFont: PDFFont, assigner: GlyphCidAssigner): void {
  if (assigner.cidToGid.size === 0) return;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const embedder = (pdfFont as any).embedder;

  const cmapText = buildToUnicodeCmap(assigner.cidToText);

  const cidGidEntries = [...assigner.cidToGid.entries()].sort((a, b) => a[0] - b[0]);
  const maxCid = cidGidEntries[cidGidEntries.length - 1]![0];
  const cidToGidBytes = new Uint8Array((maxCid + 1) * 2);
  for (const [cid, gid] of cidGidEntries) {
    cidToGidBytes[cid * 2] = (gid >> 8) & 0xff;
    cidToGidBytes[cid * 2 + 1] = gid & 0xff;
  }

  // Same `1000 / unitsPerEm` convention CustomFontEmbedder's own
  // constructor uses for its `scale` field — CID font widths are always
  // expressed in a 1000-unit em, independent of the font's real unitsPerEm.
  const scale = 1000 / embedder.font.unitsPerEm;
  const widths: (number | number[])[] = [];
  for (const [cid, gid] of cidGidEntries) {
    const glyph = embedder.font.getGlyph(gid);
    widths.push(cid, [glyph.advanceWidth * scale]);
  }

  embedder.embedUnicodeCmap = (context: PdfLibContextLike) => context.register(context.flateStream(cmapText));

  embedder.embedCIDFontDict = async (context: PdfLibContextLike) => {
    const fontDescriptorRef = await embedder.embedFontDescriptor(context);
    const cidToGidMapRef = context.register(context.flateStream(cidToGidBytes));
    const cidFontDict = context.obj({
      Type: "Font",
      Subtype: embedder.font.cff ? "CIDFontType0" : "CIDFontType2",
      CIDToGIDMap: cidToGidMapRef,
      BaseFont: embedder.baseFontName,
      CIDSystemInfo: { Registry: PDFString.of("Adobe"), Ordering: PDFString.of("Identity"), Supplement: 0 },
      FontDescriptor: fontDescriptorRef,
      W: widths,
    });
    return context.register(cidFontDict);
  };
}

/**
 * Renders a DisplayList to PDF bytes as real, selectable/searchable text —
 * each font variant is embedded once (whole file, not subsetted), and every
 * glyph is shown via its own explicit text matrix + Tj with a CID encoded
 * directly as the 2-byte Identity-H code. That CID equals the glyph's own
 * HarfBuzz-chosen glyph id for the overwhelmingly common case; only when
 * the very same glyph id gets reused for genuinely different source text
 * elsewhere in the document (real, not rare, for a complex script — see
 * GlyphCidAssigner) does it get its own synthetic CID instead, resolved
 * back to the real glyph via installCidRemapOverride's own explicit
 * CIDToGIDMap (pdf-lib's default assumes CIDToGIDMap=Identity when not
 * subsetting, i.e. CID always equals glyph id — true almost everywhere,
 * but not sufficient for correct copy-paste on its own). Deliberately not
 * using pdf-lib's embedFont().encodeText()/drawText,
 * which shape a JS string through fontkit's own layout — a second,
 * independently computed shaping pass, exactly what this project has
 * avoided everywhere else. Setting each glyph's position via its own Tm
 * (rather than relying on the reader's automatic advance between glyphs in
 * one Tj) makes it exactly what we computed, with no dependency on whether
 * the reader's declared-width advance math agrees with HarfBuzz's
 * kerning-aware positions — the text-operator analogue of the cm+Do-per-
 * instance approach used for glyph placement everywhere else in this file.
 *
 * Note: Tm does NOT need a fontSizePt/unitsPerEm scale factor the way the
 * vector path renderer did — Tf's size argument together with the reader's
 * own use of the embedded font's unitsPerEm already produces correctly
 * sized glyphs. Only position (e, f) varies per glyph.
 *
 * Yields to the browser once per page (see async.ts) — a large document
 * run as one uninterrupted loop is what makes a tab look frozen,
 * independent of total run time.
 */
export async function renderToPdf(
  displayList: DisplayList,
  fonts: Record<string, LoadedFont>,
  options?: RenderToPdfOptions,
): Promise<Uint8Array> {
  const pdfDoc = await PDFDocument.create();
  pdfDoc.registerFontkit(fontkit);
  const total = displayList.pages.length;

  // Embed each distinct font once, up front, so the per-page loop below
  // never has to await mid-page.
  const embeddedFonts = new Map<string, PDFFont>();
  for (const [fontId, font] of Object.entries(fonts)) {
    embeddedFonts.set(fontId, await pdfDoc.embedFont(font.bytes, { subset: false }));
  }

  // One CID assigner per font, seeded with that font's own real glyph
  // count (fontkit's own `numGlyphs`, via the same private embedder reach
  // installCidRemapOverride needs anyway) so synthetic disambiguation CIDs
  // can never collide with a real glyph id.
  const cidAssigners = new Map<string, GlyphCidAssigner>();
  for (const [fontId, pdfFont] of embeddedFonts) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const numGlyphs = (pdfFont as any).embedder.font.numGlyphs as number;
    cidAssigners.set(fontId, new GlyphCidAssigner(numGlyphs));
  }

  for (const page of displayList.pages) {
    const pdfPage = pdfDoc.addPage([page.size.width, page.size.height]);
    const pageHeight = page.size.height;

    // Per page: the resource name a font was registered under in *this*
    // page's Resources dict (resource dicts are per-page).
    const pageFontNames = new Map<string, PDFName>();

    for (const item of page.items) {
      if (item.type === "rect") {
        // Rects (table borders) have no per-glyph Tm positioning constraint
        // the text path above needs — pdf-lib's standard page-level helper
        // is the right level of abstraction here, not a style mismatch.
        pdfPage.drawRectangle({
          x: item.x,
          y: pageHeight - item.y - item.h,
          width: item.w,
          height: item.h,
          color: rgb(item.fill.r, item.fill.g, item.fill.b),
          opacity: item.fill.a,
        });
        continue;
      }
      if (item.type === "image") {
        // Embedded lazily, per occurrence — unlike fonts, an image
        // realistically appears once per document, so no dedup-by-bytes
        // cache is worth the complexity here.
        const embeddedImage = item.mimeType === "image/png" ? await pdfDoc.embedPng(item.bytes) : await pdfDoc.embedJpg(item.bytes);
        pdfPage.drawImage(embeddedImage, { x: item.x, y: pageHeight - item.y - item.h, width: item.w, height: item.h });
        continue;
      }
      const embedded = embeddedFonts.get(item.fontId);
      if (!embedded) continue;

      let fontName = pageFontNames.get(item.fontId);
      if (!fontName) {
        fontName = pdfPage.node.newFontDictionary("F", embedded.ref);
        pageFontNames.set(item.fontId, fontName);
      }

      const ops: PDFOperator[] = [
        pushGraphicsState(),
        setFillingColor(rgb(item.color.r, item.color.g, item.color.b)),
        beginText(),
        setFontAndSize(fontName, item.fontSizePt),
      ];

      const assigner = cidAssigners.get(item.fontId)!;
      for (const glyph of item.glyphs) {
        // A tab's synthetic glyph carries a real position/advance for
        // hit-testing but paints nothing — its own shaped glyphId is
        // meaningless.
        if (glyph.isTab) continue;
        const x = item.originX + glyph.x;
        const y = pageHeight - (item.originY + glyph.y);
        ops.push(setTextMatrix(1, 0, 0, 1, x, y));
        const cid = glyph.text !== undefined ? assigner.cidFor(glyph.glyphId, glyph.text) : glyph.glyphId;
        ops.push(showText(PDFHexString.of(cid.toString(16).padStart(4, "0"))));
      }

      ops.push(endText(), popGraphicsState());
      pdfPage.pushOperators(...ops);

      if (item.underline || item.strike) {
        const width = runWidth(item);
        if (width > 0) {
          const startX = item.originX + item.glyphs[0]!.x;
          const thickness = item.fontSizePt * DECORATION_THICKNESS_RATIO;
          const color = rgb(item.color.r, item.color.g, item.color.b);
          if (item.underline) {
            const yTop = item.originY + item.fontSizePt * UNDERLINE_OFFSET_RATIO - thickness / 2;
            pdfPage.drawRectangle({ x: startX, y: pageHeight - yTop - thickness, width, height: thickness, color });
          }
          if (item.strike) {
            const yTop = item.originY + item.fontSizePt * STRIKE_OFFSET_RATIO - thickness / 2;
            pdfPage.drawRectangle({ x: startX, y: pageHeight - yTop - thickness, width, height: thickness, color });
          }
        }
      }
    }

    options?.onProgress?.({ done: page.pageIndex + 1, total });
    throwIfAborted(options?.signal);
    await yieldToBrowser();
  }

  for (const [fontId, pdfFont] of embeddedFonts) {
    installCidRemapOverride(pdfFont, cidAssigners.get(fontId)!);
  }

  return pdfDoc.save();
}
