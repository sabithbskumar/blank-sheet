import {
  PDFDocument,
  PDFHexString,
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
import type { DisplayList } from "@blank-sheet/doc-core";
import type { LoadedFont } from "@blank-sheet/doc-core";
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

/**
 * Renders a DisplayList to PDF bytes as real, selectable/searchable text —
 * each font variant is embedded once (whole file, not subsetted: pdf-lib
 * always writes CIDToGIDMap=Identity when not subsetting, so CID equals
 * our own glyph id directly, with no subsetter glyph-renumbering table to
 * reverse-engineer), and every glyph is shown via its own explicit text
 * matrix + Tj with its glyph id encoded directly as the 2-byte Identity-H
 * code. Deliberately not using pdf-lib's embedFont().encodeText()/drawText,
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

      for (const glyph of item.glyphs) {
        // A tab's synthetic glyph carries a real position/advance for
        // hit-testing but paints nothing — its own shaped glyphId is
        // meaningless.
        if (glyph.isTab) continue;
        const x = item.originX + glyph.x;
        const y = pageHeight - (item.originY + glyph.y);
        ops.push(setTextMatrix(1, 0, 0, 1, x, y));
        ops.push(showText(PDFHexString.of(glyph.glyphId.toString(16).padStart(4, "0"))));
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

  return pdfDoc.save();
}
