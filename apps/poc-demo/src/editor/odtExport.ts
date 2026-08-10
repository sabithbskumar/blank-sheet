import JSZip from "jszip";
import type { Node as PMNode } from "prosemirror-model";
import { schema } from "./schema.js";
import { FONT_OPTIONS } from "../fixture.js";
import { computeTableGrid } from "./tableUtil.js";
import { pageSizeAt, orientationAt, marginAt, PAGE_SIZE_PRESETS } from "../pageSettings.js";

const OFFICE_NS = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const STYLE_NS = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
const TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const DRAW_NS = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";
const FO_NS = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const SVG_NS = "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0";
const META_NS = "urn:oasis:names:tc:opendocument:xmlns:meta:1.0";
const MANIFEST_NS = "urn:oasis:names:tc:opendocument:xmlns:manifest:1.0";

function escapeXmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replace(/"/g, "&quot;");
}

/**
 * ODF's text model preserves single spaces literally but expects a run of
 * TWO OR MORE consecutive spaces to be written as one literal leading space
 * followed by `<text:s text:c="N"/>` for the rest — that's the convention
 * every real ODF-generating tool (LibreOffice included) follows for
 * multi-space runs to survive display/reflow, and a literal tab character
 * has no XML text-content representation at all, needing `<text:tab/>`.
 */
function renderOdtText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\t") {
      out += "<text:tab/>";
      i++;
      continue;
    }
    if (ch === " ") {
      let j = i;
      while (j < text.length && text[j] === " ") j++;
      const runLen = j - i;
      out += runLen === 1 ? " " : ` <text:s text:c="${runLen - 1}"/>`;
      i = j;
      continue;
    }
    out += escapeXmlText(ch);
    i++;
  }
  return out;
}

interface BlockLayout {
  align: string;
  indentLeft: number;
  indentRight: number;
  indentFirstLine: number;
  tabStops: number[];
}

interface ParagraphStyleOpts {
  breakBefore?: boolean;
  borderBottom?: boolean;
}

/**
 * Everything this module needs to accumulate while walking the doc once:
 * generated automatic styles (deduped by a content key, same "reuse an
 * identical style rather than emitting a new one every time" convention
 * markdown.ts's renderMarkdownRun follows for its own inline styling), plus
 * the set of embedded images and font families actually used. Bundled into
 * one object (rather than a pile of closures) so the whole doc walk and the
 * final XML assembly can be split into separate top-level functions.
 */
interface OdtBuildState {
  paragraphStyleDefs: string[];
  paragraphStyleKeys: Map<string, string>;
  paragraphStyleCounter: number;
  textStyleDefs: string[];
  textStyleKeys: Map<string, string>;
  textStyleCounter: number;
  tableStyleDefs: string[];
  tableStyleCounter: number;
  tableColumnStyleDefs: string[];
  tableColumnStyleKeys: Map<number, string>;
  tableColumnStyleCounter: number;
  fontFaces: Set<string>;
  images: { fileName: string; base64: string; mimeType: string }[];
  imageCounter: number;
  usedBulletList: boolean;
  usedOrderedList: boolean;
  usedImageFrameStyle: boolean;
}

function newBuildState(): OdtBuildState {
  return {
    paragraphStyleDefs: [],
    paragraphStyleKeys: new Map(),
    paragraphStyleCounter: 0,
    textStyleDefs: [],
    textStyleKeys: new Map(),
    textStyleCounter: 0,
    tableStyleDefs: [],
    tableStyleCounter: 0,
    tableColumnStyleDefs: [],
    tableColumnStyleKeys: new Map(),
    tableColumnStyleCounter: 0,
    fontFaces: new Set(),
    images: [],
    imageCounter: 0,
    usedBulletList: false,
    usedOrderedList: false,
    usedImageFrameStyle: false,
  };
}

const DEFAULT_LAYOUT: BlockLayout = { align: "left", indentLeft: 0, indentRight: 0, indentFirstLine: 0, tabStops: [] };

function paragraphPropsXml(layout: BlockLayout, opts?: ParagraphStyleOpts): string {
  const attrs: string[] = [];
  if (layout.align !== "left") attrs.push(`fo:text-align="${layout.align}"`);
  if (layout.indentLeft !== 0) attrs.push(`fo:margin-left="${layout.indentLeft}pt"`);
  if (layout.indentRight !== 0) attrs.push(`fo:margin-right="${layout.indentRight}pt"`);
  if (layout.indentFirstLine !== 0) attrs.push(`fo:text-indent="${layout.indentFirstLine}pt"`);
  if (opts?.breakBefore) attrs.push(`fo:break-before="page"`);
  if (opts?.borderBottom) attrs.push(`fo:border-bottom="0.5pt solid #000000" fo:padding-bottom="0.1in"`);
  const tabStopsXml =
    layout.tabStops.length > 0
      ? `<style:tab-stops>${layout.tabStops.map((pt) => `<style:tab-stop style:position="${pt}pt" style:type="left"/>`).join("")}</style:tab-stops>`
      : "";
  if (attrs.length === 0 && !tabStopsXml) return "";
  return `<style:paragraph-properties${attrs.length > 0 ? ` ${attrs.join(" ")}` : ""}>${tabStopsXml}</style:paragraph-properties>`;
}

/** Returns null (no `text:style-name` needed at all) only when the layout is entirely schema-default AND no extra option was requested — same "omit for the default" convention clipboard.ts's alignStyleAttr/markdown.ts's blockLayoutAttrs both already follow. */
function getParagraphStyleName(state: OdtBuildState, layout: BlockLayout, opts?: ParagraphStyleOpts): string | null {
  const isDefaultLayout =
    layout.align === "left" && layout.indentLeft === 0 && layout.indentRight === 0 && layout.indentFirstLine === 0 && layout.tabStops.length === 0;
  if (isDefaultLayout && !opts?.breakBefore && !opts?.borderBottom) return null;
  const key = JSON.stringify([layout.align, layout.indentLeft, layout.indentRight, layout.indentFirstLine, layout.tabStops, !!opts?.breakBefore, !!opts?.borderBottom]);
  const existing = state.paragraphStyleKeys.get(key);
  if (existing) return existing;
  const name = `P${++state.paragraphStyleCounter}`;
  state.paragraphStyleKeys.set(key, name);
  state.paragraphStyleDefs.push(`<style:style style:name="${name}" style:family="paragraph">${paragraphPropsXml(layout, opts)}</style:style>`);
  return name;
}

function blockLayoutOf(node: PMNode): BlockLayout {
  return {
    align: node.attrs["align"] as string,
    indentLeft: node.attrs["indentLeft"] as number,
    indentRight: node.attrs["indentRight"] as number,
    indentFirstLine: node.attrs["indentFirstLine"] as number,
    tabStops: node.attrs["tabStops"] as number[],
  };
}

/**
 * Unlike HTML/markdown's nested-tag inline styling, ODF has no equivalent of
 * `<strong><em>...` — every run's full set of properties (bold, italic,
 * underline, ..., font family) collapses into ONE `style:text-properties`
 * element referenced by a single `<text:span>`, so this reads every mark
 * directly (rather than reusing clipboard.ts's tag-wrapping renderTextNode)
 * and dedupes on the combined tuple.
 */
function getTextStyleName(state: OdtBuildState, node: PMNode): string | null {
  const strongMark = schema.marks["strong"]!.isInSet(node.marks);
  const emMark = schema.marks["em"]!.isInSet(node.marks);
  const underlineMark = schema.marks["underline"]!.isInSet(node.marks);
  const strikeMark = schema.marks["strike"]!.isInSet(node.marks);
  const superMark = schema.marks["superscript"]!.isInSet(node.marks);
  const subMark = schema.marks["subscript"]!.isInSet(node.marks);
  const fontSizeMark = schema.marks["fontSize"]!.isInSet(node.marks);
  const colorMark = schema.marks["color"]!.isInSet(node.marks);
  const fontFamilyMark = schema.marks["fontFamily"]!.isInSet(node.marks);
  const allCapsMark = schema.marks["allCaps"]!.isInSet(node.marks);
  const smallCapsMark = schema.marks["smallCaps"]!.isInSet(node.marks);
  if (
    !strongMark &&
    !emMark &&
    !underlineMark &&
    !strikeMark &&
    !superMark &&
    !subMark &&
    !fontSizeMark &&
    !colorMark &&
    !fontFamilyMark &&
    !allCapsMark &&
    !smallCapsMark
  )
    return null;

  let fontFamilyName: string | null = null;
  if (fontFamilyMark) {
    const option = FONT_OPTIONS.find((o) => o.id === fontFamilyMark.attrs["family"]);
    if (option) fontFamilyName = option.family;
  }
  const fontSize = fontSizeMark ? (fontSizeMark.attrs["size"] as number) : null;
  const color = colorMark ? (colorMark.attrs["color"] as string) : null;
  const key = JSON.stringify([!!strongMark, !!emMark, !!underlineMark, !!strikeMark, !!superMark, !!subMark, fontSize, color, fontFamilyName, !!allCapsMark, !!smallCapsMark]);
  const existing = state.textStyleKeys.get(key);
  if (existing) return existing;
  const name = `T${++state.textStyleCounter}`;
  state.textStyleKeys.set(key, name);

  const props: string[] = [];
  if (strongMark) props.push('fo:font-weight="bold"');
  if (emMark) props.push('fo:font-style="italic"');
  if (underlineMark) props.push('style:text-underline-style="solid" style:text-underline-width="auto" style:text-underline-color="font-color"');
  if (strikeMark) props.push('style:text-line-through-style="solid"');
  if (superMark) props.push('style:text-position="super 58%"');
  if (subMark) props.push('style:text-position="sub 58%"');
  if (fontSize !== null) props.push(`fo:font-size="${fontSize}pt"`);
  if (color !== null) props.push(`fo:color="${color}"`);
  if (fontFamilyName !== null) {
    props.push(`style:font-name="${escapeXmlAttr(fontFamilyName)}"`);
    state.fontFaces.add(fontFamilyName);
  }
  if (allCapsMark) props.push('fo:text-transform="uppercase"');
  if (smallCapsMark) props.push('fo:font-variant="small-caps"');
  state.textStyleDefs.push(`<style:style style:name="${name}" style:family="text"><style:text-properties ${props.join(" ")}/></style:style>`);
  return name;
}

function renderRun(state: OdtBuildState, node: PMNode): string {
  const text = renderOdtText(node.text ?? "");
  const styleName = getTextStyleName(state, node);
  return styleName ? `<text:span text:style-name="${styleName}">${text}</text:span>` : text;
}

function renderInline(state: OdtBuildState, node: PMNode): string {
  let out = "";
  node.forEach((child) => {
    if (child.isText) out += renderRun(state, child);
  });
  return out;
}

function paragraphToOdt(state: OdtBuildState, node: PMNode): string {
  const styleName = getParagraphStyleName(state, blockLayoutOf(node));
  const attr = styleName ? ` text:style-name="${styleName}"` : "";
  return `<text:p${attr}>${renderInline(state, node)}</text:p>`;
}

function headingToOdt(state: OdtBuildState, node: PMNode): string {
  const level = node.attrs["level"] as number;
  const styleName = getParagraphStyleName(state, blockLayoutOf(node));
  const styleAttr = styleName ? ` text:style-name="${styleName}"` : "";
  return `<text:h${styleAttr} text:outline-level="${level}">${renderInline(state, node)}</text:h>`;
}

function hrToOdt(state: OdtBuildState): string {
  const styleName = getParagraphStyleName(state, DEFAULT_LAYOUT, { borderBottom: true })!;
  return `<text:p text:style-name="${styleName}"/>`;
}

function pageBreakToOdt(state: OdtBuildState): string {
  const styleName = getParagraphStyleName(state, DEFAULT_LAYOUT, { breakBefore: true })!;
  return `<text:p text:style-name="${styleName}"/>`;
}

/** `startValue` (ODF's `text:start-value`) is only ever set on a list's OWN first item — every real ODF-writing tool's convention for "this list doesn't start counting at 1", and the only item position `resumeOrderedList` on the import side needs to look at. */
function listItemToOdt(state: OdtBuildState, item: PMNode, startValue?: number): string {
  let inner = "";
  item.forEach((child) => {
    if (child.type === schema.nodes["paragraph"]) inner += paragraphToOdt(state, child);
    else if (child.type === schema.nodes["bullet_list"] || child.type === schema.nodes["ordered_list"]) inner += listToOdt(state, child);
  });
  const startAttr = startValue !== undefined ? ` text:start-value="${startValue}"` : "";
  return `<text:list-item${startAttr}>${inner}</text:list-item>`;
}

function listToOdt(state: OdtBuildState, list: PMNode): string {
  const ordered = list.type === schema.nodes["ordered_list"];
  if (ordered) state.usedOrderedList = true;
  else state.usedBulletList = true;
  const styleName = ordered ? "L_number" : "L_bullet";
  // Omitted for the schema default (1) — same "omit for the default"
  // convention every other attr here follows, and lets a plain list-style
  // starting at 1 stay untouched.
  const order = ordered ? (list.attrs["order"] as number) : 1;
  let items = "";
  let index = 0;
  list.forEach((item) => {
    items += listItemToOdt(state, item, index === 0 && order !== 1 ? order : undefined);
    index++;
  });
  return `<text:list text:style-name="${styleName}">${items}</text:list>`;
}

function getTableColumnStyleName(state: OdtBuildState, widthPt: number): string {
  const existing = state.tableColumnStyleKeys.get(widthPt);
  if (existing) return existing;
  const name = `TCol${++state.tableColumnStyleCounter}`;
  state.tableColumnStyleKeys.set(widthPt, name);
  state.tableColumnStyleDefs.push(`<style:style style:name="${name}" style:family="table-column"><style:table-column-properties style:column-width="${widthPt}pt"/></style:style>`);
  return name;
}

function getTableStyleName(state: OdtBuildState, colWidths: number[] | null): string {
  const name = `Tbl${++state.tableStyleCounter}`;
  const widthAttr = colWidths ? ` style:width="${colWidths.reduce((a, b) => a + b, 0)}pt"` : "";
  const alignAttr = colWidths ? ` table:align="left"` : ` table:align="margins"`;
  state.tableStyleDefs.push(`<style:style style:name="${name}" style:family="table"><style:table-properties${widthAttr}${alignAttr} table:border-model="collapsing"/></style:style>`);
  return name;
}

function tableCellToOdt(state: OdtBuildState, cell: PMNode, colspan: number, rowspan: number): string {
  let inner = "";
  cell.forEach((para) => {
    inner += paragraphToOdt(state, para);
  });
  const spanAttrs = `${colspan > 1 ? ` table:number-columns-spanned="${colspan}"` : ""}${rowspan > 1 ? ` table:number-rows-spanned="${rowspan}"` : ""}`;
  return `<table:table-cell${spanAttrs}>${inner}</table:table-cell>`;
}

/**
 * Walks `computeTableGrid`'s reconstructed grid (the same TableMap-style
 * structure `moveVertical`/column-resize already rely on) rather than the
 * table's raw row/cell children directly, since ODF requires an explicit
 * `<table:covered-table-cell/>` placeholder for every grid position a
 * rowspan from an earlier row covers — our own schema (like plain HTML)
 * carries no placeholder for those at all, so they have to be synthesized
 * here for the output to be a well-formed ODF table (LibreOffice needs each
 * row's real+covered cell count to sum to the table's declared column
 * count, or columns misalign on open).
 */
function tableToOdt(state: OdtBuildState, table: PMNode): string {
  const grid = computeTableGrid(table);
  const colWidths = table.attrs["colWidths"] as number[] | null;
  const columnsXml =
    colWidths && colWidths.length === grid.colCount
      ? colWidths.map((w) => `<table:table-column table:style-name="${getTableColumnStyleName(state, w)}"/>`).join("")
      : `<table:table-column table:number-columns-repeated="${grid.colCount}"/>`;

  let rowsXml = "";
  for (let r = 0; r < grid.rowCount; r++) {
    const placements = grid.rows[r] ?? [];
    let cellsXml = "";
    let col = 0;
    let pIdx = 0;
    while (col < grid.colCount) {
      const placement = placements[pIdx];
      if (placement && placement.col === col) {
        cellsXml += tableCellToOdt(state, placement.cell, placement.colspan, placement.rowspan);
        col += placement.colspan;
        pIdx++;
      } else {
        cellsXml += "<table:covered-table-cell/>";
        col++;
      }
    }
    rowsXml += `<table:table-row>${cellsXml}</table:table-row>`;
  }
  const tableStyleName = getTableStyleName(state, colWidths);
  return `<table:table table:style-name="${tableStyleName}">${columnsXml}${rowsXml}</table:table>`;
}

/**
 * Every image round-trips through a plain `<text:p>` holding a single
 * `text:anchor-type="as-char"` frame — the same technique most ODF-writing
 * converters use for a standalone image, since our schema's `image` node is
 * always its own block (never inline text), not embedded mid-paragraph.
 * `svg:width`/`svg:height` (native ODF geometry) carry this app's own
 * already-computed widthPt/heightPt verbatim, mirroring the
 * `data-width-pt`/`data-height-pt` HTML convention markdown.ts's image
 * export uses for the same reason.
 */
function imageToOdt(state: OdtBuildState, node: PMNode): string {
  const src = node.attrs["src"] as string;
  const mimeType = node.attrs["mimeType"] as string;
  const widthPt = node.attrs["widthPt"] as number;
  const heightPt = node.attrs["heightPt"] as number;
  const commaIdx = src.indexOf(",");
  const base64 = commaIdx >= 0 ? src.slice(commaIdx + 1) : "";
  const ext = mimeType === "image/jpeg" ? "jpg" : "png";
  const index = ++state.imageCounter;
  const fileName = `Pictures/image${index}.${ext}`;
  state.images.push({ fileName, base64, mimeType });
  state.usedImageFrameStyle = true;
  return `<text:p><draw:frame draw:style-name="fr1" draw:name="Image${index}" text:anchor-type="as-char" svg:width="${widthPt}pt" svg:height="${heightPt}pt"><draw:image xlink:href="${fileName}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/></draw:frame></text:p>`;
}

function blockToOdt(state: OdtBuildState, node: PMNode): string {
  if (node.type === schema.nodes["paragraph"]) return paragraphToOdt(state, node);
  if (node.type === schema.nodes["heading"]) return headingToOdt(state, node);
  if (node.type === schema.nodes["bullet_list"] || node.type === schema.nodes["ordered_list"]) return listToOdt(state, node);
  if (node.type === schema.nodes["table"]) return tableToOdt(state, node);
  if (node.type === schema.nodes["horizontal_rule"]) return hrToOdt(state);
  if (node.type === schema.nodes["page_break"]) return pageBreakToOdt(state);
  if (node.type === schema.nodes["image"]) return imageToOdt(state, node);
  return "";
}

function buildManifestXml(state: OdtBuildState): string {
  const entries = [
    `<manifest:file-entry manifest:full-path="/" manifest:version="1.2" manifest:media-type="application/vnd.oasis.opendocument.text"/>`,
    `<manifest:file-entry manifest:full-path="content.xml" manifest:media-type="text/xml"/>`,
    `<manifest:file-entry manifest:full-path="styles.xml" manifest:media-type="text/xml"/>`,
    `<manifest:file-entry manifest:full-path="meta.xml" manifest:media-type="text/xml"/>`,
    ...state.images.map((img) => `<manifest:file-entry manifest:full-path="${img.fileName}" manifest:media-type="${img.mimeType}"/>`),
  ];
  return `<?xml version="1.0" encoding="UTF-8"?>\n<manifest:manifest xmlns:manifest="${MANIFEST_NS}" manifest:version="1.2">${entries.join("")}</manifest:manifest>\n`;
}

function buildMetaXml(): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta xmlns:office="${OFFICE_NS}" xmlns:meta="${META_NS}" office:version="1.2"><office:meta><meta:generator>Blank Sheet POC</meta:generator></office:meta></office:document-meta>\n`;
}

function buildStylesXml(doc: PMNode): string {
  const preset = PAGE_SIZE_PRESETS[pageSizeAt(doc)] ?? PAGE_SIZE_PRESETS.a4;
  const orientation = orientationAt(doc);
  const [pageWidthPt, pageHeightPt] = orientation === "landscape" ? [preset.heightPt, preset.widthPt] : [preset.widthPt, preset.heightPt];
  const margin = marginAt(doc);
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-styles xmlns:office="${OFFICE_NS}" xmlns:style="${STYLE_NS}" xmlns:fo="${FO_NS}" office:version="1.2">
<office:automatic-styles><style:page-layout style:name="PL1"><style:page-layout-properties fo:page-width="${pageWidthPt}pt" fo:page-height="${pageHeightPt}pt" style:print-orientation="${orientation}" fo:margin-top="${margin.top}pt" fo:margin-bottom="${margin.bottom}pt" fo:margin-left="${margin.left}pt" fo:margin-right="${margin.right}pt"/></style:page-layout></office:automatic-styles>
<office:master-styles><style:master-page style:name="Standard" style:page-layout-name="PL1"/></office:master-styles>
</office:document-styles>
`;
}

/**
 * A nested `bullet_list`/`ordered_list` always emits its own fresh
 * `<text:list>` element (see `listItemToOdt`/`listToOdt`) — but confirmed
 * empirically against real LibreOffice rendering (`soffice --headless
 * --convert-to pdf`, not just this app's own lenient reader): the visual
 * bullet/number a CONSUMER shows at a given nesting depth is looked up by
 * DOCUMENT nesting depth into the referenced list-style's `text:level`
 * entries, not reset by each new `<text:list>` starting its own instance.
 * A list-style defining only `text:level="1"` rendered every level-2+ nested
 * list as a plain "1." fallback numbering — regardless of whether that
 * nested list was itself a bullet or number list — until every level up to
 * MAX_LIST_LEVEL got its own entry here. `text:space-before`, increasing
 * per level, is what actually produces the nested indent — omitting it
 * left every level rendering flush against the left margin.
 */
const MAX_LIST_LEVEL = 10;
const LIST_LEVEL_INDENT_IN = 0.25;

function bulletListStyleXml(): string {
  let levels = "";
  for (let level = 1; level <= MAX_LIST_LEVEL; level++) {
    levels += `<text:list-level-style-bullet text:level="${level}" text:bullet-char="•"><style:list-level-properties text:space-before="${(level - 1) * LIST_LEVEL_INDENT_IN}in" text:min-label-width="${LIST_LEVEL_INDENT_IN}in"/></text:list-level-style-bullet>`;
  }
  return `<text:list-style style:name="L_bullet">${levels}</text:list-style>`;
}

function numberListStyleXml(): string {
  let levels = "";
  for (let level = 1; level <= MAX_LIST_LEVEL; level++) {
    levels += `<text:list-level-style-number text:level="${level}" style:num-format="1" style:num-suffix="."><style:list-level-properties text:space-before="${(level - 1) * LIST_LEVEL_INDENT_IN}in" text:min-label-width="${LIST_LEVEL_INDENT_IN}in"/></text:list-level-style-number>`;
  }
  return `<text:list-style style:name="L_number">${levels}</text:list-style>`;
}

function buildContentXml(state: OdtBuildState, bodyXml: string): string {
  const fontFaceDeclsXml =
    state.fontFaces.size > 0
      ? `<office:font-face-decls>${Array.from(state.fontFaces)
          .map((f) => `<style:font-face style:name="${escapeXmlAttr(f)}" svg:font-family="${escapeXmlAttr(f)}"/>`)
          .join("")}</office:font-face-decls>`
      : "";
  const listStylesXml = (state.usedBulletList ? bulletListStyleXml() : "") + (state.usedOrderedList ? numberListStyleXml() : "");
  const frameStyleXml = state.usedImageFrameStyle
    ? `<style:style style:name="fr1" style:family="graphic"><style:graphic-properties style:vertical-pos="top" style:vertical-rel="line" style:wrap="none"/></style:style>`
    : "";
  const automaticStyles = `<office:automatic-styles>${state.paragraphStyleDefs.join("")}${state.textStyleDefs.join("")}${state.tableStyleDefs.join("")}${state.tableColumnStyleDefs.join("")}${listStylesXml}${frameStyleXml}</office:automatic-styles>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<office:document-content xmlns:office="${OFFICE_NS}" xmlns:style="${STYLE_NS}" xmlns:text="${TEXT_NS}" xmlns:table="${TABLE_NS}" xmlns:draw="${DRAW_NS}" xmlns:fo="${FO_NS}" xmlns:xlink="${XLINK_NS}" xmlns:svg="${SVG_NS}" office:version="1.2">
${fontFaceDeclsXml}${automaticStyles}
<office:body><office:text>${bodyXml}</office:text></office:body>
</office:document-content>
`;
}

/**
 * Converts a doc to a real, standalone .odt (a zip archive — the same
 * container format `odtImport.ts` already reads) by hand-rolling ODF's own
 * XML vocabulary, mirroring `serializeDocToHtml`/`serializeDocToMarkdown`'s
 * "walk the doc tree once" approach. Unlike markdown (which has to fall back
 * to raw embedded HTML for anything CommonMark can't express natively), ODF
 * has a native representation for everything this schema carries — no
 * fidelity compromise needed here.
 */
export async function serializeDocToOdt(doc: PMNode): Promise<ArrayBuffer> {
  const state = newBuildState();
  let bodyXml = "";
  doc.forEach((node) => {
    bodyXml += blockToOdt(state, node);
  });

  const zip = new JSZip();
  zip.file("mimetype", "application/vnd.oasis.opendocument.text", { compression: "STORE" });
  zip.folder("META-INF")!.file("manifest.xml", buildManifestXml(state));
  zip.file("content.xml", buildContentXml(state, bodyXml));
  zip.file("styles.xml", buildStylesXml(doc));
  zip.file("meta.xml", buildMetaXml());
  for (const img of state.images) zip.file(img.fileName, img.base64, { base64: true });
  return zip.generateAsync({ type: "arraybuffer" });
}
