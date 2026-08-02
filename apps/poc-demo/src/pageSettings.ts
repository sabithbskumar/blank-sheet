import { Node as PMNode } from "prosemirror-model";
import type { PageStyle, RGBA } from "@blank-sheet/doc-core";

export type PageSizeId = "a4" | "letter" | "legal";
export type Orientation = "portrait" | "landscape";
export interface PageMargin {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

// Typography fields stay app-fixed (not user-editable by this feature) —
// kept separate from PageStyle's geometry fields, which are now derived
// per-document from doc attrs by buildPageStyle below.
export interface TypographyStyle {
  fontSizePt: number;
  lineHeightPt: number;
  paragraphSpacingPt: number;
  color: RGBA;
}

export const DEFAULT_MARGIN: PageMargin = { top: 72, right: 72, bottom: 72, left: 72 };

// Portrait dimensions only, in points — orientation is a pure derived swap
// applied in buildPageStyle, never a second stored width/height pair.
export const PAGE_SIZE_PRESETS: Record<PageSizeId, { widthPt: number; heightPt: number }> = {
  a4: { widthPt: 595.28, heightPt: 841.89 },
  letter: { widthPt: 612, heightPt: 792 },
  legal: { widthPt: 612, heightPt: 1008 },
};

export function pageSizeAt(doc: PMNode): PageSizeId {
  return (doc.attrs["pageSize"] as PageSizeId) ?? "a4";
}

export function orientationAt(doc: PMNode): Orientation {
  return (doc.attrs["orientation"] as Orientation) ?? "portrait";
}

export function marginAt(doc: PMNode): PageMargin {
  return (doc.attrs["margin"] as PageMargin) ?? DEFAULT_MARGIN;
}

export function footerTextAt(doc: PMNode): string {
  return (doc.attrs["footerText"] as string) ?? "";
}

export function buildPageStyle(doc: PMNode, typography: TypographyStyle): PageStyle {
  const preset = PAGE_SIZE_PRESETS[pageSizeAt(doc)] ?? PAGE_SIZE_PRESETS.a4;
  const orientation = orientationAt(doc);
  const [pageWidthPt, pageHeightPt] =
    orientation === "landscape" ? [preset.heightPt, preset.widthPt] : [preset.widthPt, preset.heightPt];
  const footerText = footerTextAt(doc);
  return {
    pageWidthPt,
    pageHeightPt,
    margin: marginAt(doc),
    footerText: footerText || undefined,
    ...typography,
  };
}

// Defensive: keeps the content area at least MIN_CONTENT_PT wide/tall so a
// hand-typed negative/huge margin can't collapse contentWidth/contentHeight
// to zero or negative in layout.ts.
const MIN_CONTENT_PT = 50;

export function clampMargin(pageStyle: { pageWidthPt: number; pageHeightPt: number }, margin: PageMargin): PageMargin {
  const maxHoriz = pageStyle.pageWidthPt - MIN_CONTENT_PT;
  const maxVert = pageStyle.pageHeightPt - MIN_CONTENT_PT;
  const left = Math.max(0, Math.min(margin.left, maxHoriz - 1));
  const right = Math.max(0, Math.min(margin.right, maxHoriz - left));
  const top = Math.max(0, Math.min(margin.top, maxVert - 1));
  const bottom = Math.max(0, Math.min(margin.bottom, maxVert - top));
  return { top, right, bottom, left };
}
