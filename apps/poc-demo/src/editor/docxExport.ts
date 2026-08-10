import JSZip from "jszip";
import type { Node as PMNode } from "prosemirror-model";
import { HEADING_FONT_SIZES } from "@blank-sheet/doc-core";
import { schema } from "./schema.js";
import { FONT_OPTIONS } from "../fixture.js";
import { computeTableGrid } from "./tableUtil.js";
import { pageSizeAt, orientationAt, marginAt, PAGE_SIZE_PRESETS } from "../pageSettings.js";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const WP_NS = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing";
const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const PIC_NS = "http://schemas.openxmlformats.org/drawingml/2006/picture";

const TWIPS_PER_PT = 20;
const EMU_PER_PT = 12700;
const TABLE_BORDER_COLOR = "999999"; // matches layout.ts's own TABLE_BORDER_COLOR (0.6,0.6,0.6 gray)

function ptToTwips(pt: number): number {
  return Math.round(pt * TWIPS_PER_PT);
}

function escapeXmlText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeXmlAttr(text: string): string {
  return escapeXmlText(text).replace(/"/g, "&quot;");
}

interface BlockLayout {
  align: string;
  indentLeft: number;
  indentRight: number;
  indentFirstLine: number;
  tabStops: number[];
}

const DEFAULT_LAYOUT: BlockLayout = { align: "left", indentLeft: 0, indentRight: 0, indentFirstLine: 0, tabStops: [] };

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
 * Everything this module accumulates while walking the doc once: relationship
 * IDs and binary payloads for embedded images, and every list this doc uses
 * (each becomes its own `w:abstractNum`+`w:num` pair in numbering.xml — see
 * `listToDocx`'s own comment for why DOCX can't share one definition the way
 * odtExport.ts's shared L_bullet/L_number ODF list-styles do).
 */
interface DocxBuildState {
  images: { relId: string; fileName: string; base64: string; mimeType: string }[];
  imageCounter: number;
  abstractNumDefs: string[];
  numDefs: string[];
  numCounter: number;
  contentWidthPt: number;
}

function newBuildState(contentWidthPt: number): DocxBuildState {
  return { images: [], imageCounter: 0, abstractNumDefs: [], numDefs: [], numCounter: 0, contentWidthPt };
}

/** OOXML's `w:jc` uses "both" for justify, not "justify" — the one value that doesn't map 1:1 onto this schema's own align vocabulary. */
function jcXml(align: string): string {
  if (align === "left") return "";
  return `<w:jc w:val="${align === "justify" ? "both" : align}"/>`;
}

function tabsXml(tabStops: number[]): string {
  if (tabStops.length === 0) return "";
  return `<w:tabs>${tabStops.map((pt) => `<w:tab w:val="left" w:pos="${ptToTwips(pt)}"/>`).join("")}</w:tabs>`;
}

/**
 * One `<w:ind>` covers both this paragraph's own ruler indent (`layout`) and
 * (inside a list item) the list nesting's own nesting/hanging indent — OOXML
 * allows only one `w:ind` element per paragraph, so the two have to be
 * combined rather than emitted as two independent indent mechanisms the way
 * ODF/CSS can (ODF's list nesting indent lives on the LIST STYLE, entirely
 * separate from a paragraph's own `fo:margin-left`). A non-zero
 * `indentFirstLine` (this app's own ruler feature) takes over the
 * first-line/hanging role entirely when set, overriding the list's own
 * default hanging indent — an accepted simplification for the rare case of
 * a ruler-adjusted list item, not attempting to compose both.
 */
function indXml(layout: BlockLayout, listLeftTwips: number, listHangingTwips: number | null): string {
  const leftTwips = listLeftTwips + ptToTwips(layout.indentLeft);
  const rightTwips = ptToTwips(layout.indentRight);
  let firstLineAttr = "";
  if (layout.indentFirstLine !== 0) {
    const fl = ptToTwips(Math.abs(layout.indentFirstLine));
    firstLineAttr = layout.indentFirstLine < 0 ? ` w:hanging="${fl}"` : ` w:firstLine="${fl}"`;
  } else if (listHangingTwips !== null) {
    firstLineAttr = ` w:hanging="${listHangingTwips}"`;
  }
  const attrParts: string[] = [];
  if (leftTwips !== 0) attrParts.push(`w:left="${leftTwips}"`);
  if (rightTwips !== 0) attrParts.push(`w:right="${rightTwips}"`);
  if (firstLineAttr) attrParts.push(firstLineAttr.trim());
  return attrParts.length > 0 ? `<w:ind ${attrParts.join(" ")}/>` : "";
}

/**
 * Every property this run needs collapses into ONE `w:rPr`, in the schema's
 * own required child order (rFonts, b, i, caps, smallCaps, strike, color,
 * sz, u, vertAlign) — same flat-properties shape odtExport.ts's
 * `getTextStyleName` already uses for ODF's `style:text-properties`, just
 * inlined directly per run since OOXML (unlike ODF) allows local run
 * formatting with no named-style indirection required.
 */
function runPropsXml(node: PMNode): string {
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

  const props: string[] = [];
  if (fontFamilyMark) {
    const option = FONT_OPTIONS.find((o) => o.id === fontFamilyMark.attrs["family"]);
    if (option) props.push(`<w:rFonts w:ascii="${escapeXmlAttr(option.family)}" w:hAnsi="${escapeXmlAttr(option.family)}" w:cs="${escapeXmlAttr(option.family)}"/>`);
  }
  if (strongMark) props.push("<w:b/>");
  if (emMark) props.push("<w:i/>");
  if (allCapsMark) props.push("<w:caps/>");
  if (smallCapsMark) props.push("<w:smallCaps/>");
  if (strikeMark) props.push("<w:strike/>");
  if (colorMark) props.push(`<w:color w:val="${(colorMark.attrs["color"] as string).replace("#", "").toUpperCase()}"/>`);
  if (fontSizeMark) props.push(`<w:sz w:val="${Math.round((fontSizeMark.attrs["size"] as number) * 2)}"/>`);
  if (underlineMark) props.push('<w:u w:val="single"/>');
  if (superMark) props.push('<w:vertAlign w:val="superscript"/>');
  if (subMark) props.push('<w:vertAlign w:val="subscript"/>');
  return props.length > 0 ? `<w:rPr>${props.join("")}</w:rPr>` : "";
}

/**
 * A literal tab character has no meaning inside `<w:t>` (Word expects a
 * dedicated `<w:tab/>` run for an actual tab-stop-advancing character, the
 * same reason odtExport.ts's `renderOdtText` special-cases it for ODF's
 * `<text:tab/>`) — unlike ODF, though, `xml:space="preserve"` alone is
 * enough to keep runs of plain spaces intact, no `<text:s c="N"/>`-style
 * run-length encoding needed.
 */
function renderRun(node: PMNode): string {
  const rPr = runPropsXml(node);
  const text = node.text ?? "";
  if (!text.includes("\t")) return `<w:r>${rPr}<w:t xml:space="preserve">${escapeXmlText(text)}</w:t></w:r>`;
  const parts = text.split("\t");
  let out = "";
  parts.forEach((part, i) => {
    if (i > 0) out += `<w:r>${rPr}<w:tab/></w:r>`;
    if (part) out += `<w:r>${rPr}<w:t xml:space="preserve">${escapeXmlText(part)}</w:t></w:r>`;
  });
  return out;
}

function renderInline(node: PMNode): string {
  let out = "";
  node.forEach((child) => {
    if (child.isText) out += renderRun(child);
  });
  return out;
}

interface ParaOpts {
  pStyle?: string;
  numId?: number;
  ilvl?: number;
  listLeftTwips?: number;
  listHangingTwips?: number | null;
  pBdrBottom?: boolean;
}

function paragraphPrXml(layout: BlockLayout, opts?: ParaOpts): string {
  const parts: string[] = [];
  if (opts?.pStyle) parts.push(`<w:pStyle w:val="${opts.pStyle}"/>`);
  if (opts?.numId !== undefined) parts.push(`<w:numPr><w:ilvl w:val="${opts.ilvl ?? 0}"/><w:numId w:val="${opts.numId}"/></w:numPr>`);
  if (opts?.pBdrBottom) parts.push(`<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="auto"/></w:pBdr>`);
  parts.push(tabsXml(layout.tabStops));
  parts.push(indXml(layout, opts?.listLeftTwips ?? 0, opts?.listHangingTwips ?? null));
  parts.push(jcXml(layout.align));
  const joined = parts.join("");
  return joined ? `<w:pPr>${joined}</w:pPr>` : "";
}

function paragraphToDocx(node: PMNode, opts?: ParaOpts): string {
  return `<w:p>${paragraphPrXml(blockLayoutOf(node), opts)}${renderInline(node)}</w:p>`;
}

function headingToDocx(node: PMNode): string {
  const level = node.attrs["level"] as number;
  return `<w:p>${paragraphPrXml(blockLayoutOf(node), { pStyle: `Heading${level}` })}${renderInline(node)}</w:p>`;
}

function hrToDocx(): string {
  return `<w:p>${paragraphPrXml(DEFAULT_LAYOUT, { pBdrBottom: true })}</w:p>`;
}

function pageBreakToDocx(): string {
  return `<w:p><w:r><w:br w:type="page"/></w:r></w:p>`;
}

/**
 * Every image round-trips as its own inline `w:drawing` inside a fresh
 * paragraph — same "standalone image gets its own paragraph" technique
 * odtExport.ts's `imageToOdt` uses, since this schema's `image` node is
 * always its own block, never inline text. Sizes convert points to EMUs
 * (914400 EMU/inch = 12700 EMU/pt), OOXML's own drawing-geometry unit.
 */
function imageToDocx(state: DocxBuildState, node: PMNode): string {
  const src = node.attrs["src"] as string;
  const mimeType = node.attrs["mimeType"] as string;
  const widthPt = node.attrs["widthPt"] as number;
  const heightPt = node.attrs["heightPt"] as number;
  const commaIdx = src.indexOf(",");
  const base64 = commaIdx >= 0 ? src.slice(commaIdx + 1) : "";
  const ext = mimeType === "image/jpeg" ? "jpeg" : "png";
  const index = ++state.imageCounter;
  const relId = `rIdImage${index}`;
  const fileName = `media/image${index}.${ext}`;
  state.images.push({ relId, fileName, base64, mimeType });

  const cx = Math.round(widthPt * EMU_PER_PT);
  const cy = Math.round(heightPt * EMU_PER_PT);
  const drawing = `<w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="${WP_NS}"><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${index}" name="Image${index}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="${A_NS}" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="${A_NS}"><a:graphicData uri="${PIC_NS}"><pic:pic xmlns:pic="${PIC_NS}"><pic:nvPicPr><pic:cNvPr id="${index}" name="Image${index}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${relId}" xmlns:r="${R_NS}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing>`;
  return `<w:p><w:r>${drawing}</w:r></w:p>`;
}

function tableCellToDocx(cell: PMNode | null, colspan: number, rowspan: number, covered: boolean): string {
  if (covered) return `<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>`;
  let inner = "";
  cell!.forEach((para) => {
    inner += paragraphToDocx(para);
  });
  const tcPrParts: string[] = [];
  if (colspan > 1) tcPrParts.push(`<w:gridSpan w:val="${colspan}"/>`);
  if (rowspan > 1) tcPrParts.push(`<w:vMerge w:val="restart"/>`);
  const tcPr = tcPrParts.length > 0 ? `<w:tcPr>${tcPrParts.join("")}</w:tcPr>` : "";
  return `<w:tc>${tcPr}${inner}</w:tc>`;
}

/**
 * Reconstructs the grid the same way odtExport.ts's `tableToOdt` does (via
 * `computeTableGrid`, this app's own TableMap-equivalent) and, like ODF,
 * needs an explicit placeholder for every grid position a `rowspan` covers
 * — OOXML's own version is `<w:tc><w:tcPr><w:vMerge/></w:tcPr><w:p/></w:tc>`
 * (an otherwise-empty cell; Word requires at least one block per `w:tc`,
 * so the empty `<w:p/>` isn't optional) rather than ODF's
 * `<table:covered-table-cell/>`. `colspan` needs no placeholder of its own
 * either format — `w:gridSpan`/`table:number-columns-spanned` both claim
 * those columns directly on the real cell.
 */
function tableToDocx(state: DocxBuildState, table: PMNode): string {
  const grid = computeTableGrid(table);
  const colWidths = table.attrs["colWidths"] as number[] | null;
  const widths =
    colWidths && colWidths.length === grid.colCount
      ? colWidths
      : new Array(grid.colCount).fill(state.contentWidthPt / Math.max(1, grid.colCount));
  const gridXml = widths.map((w) => `<w:gridCol w:w="${ptToTwips(w)}"/>`).join("");

  let rowsXml = "";
  for (let r = 0; r < grid.rowCount; r++) {
    const placements = grid.rows[r] ?? [];
    let cellsXml = "";
    let col = 0;
    let pIdx = 0;
    while (col < grid.colCount) {
      const placement = placements[pIdx];
      if (placement && placement.col === col) {
        cellsXml += tableCellToDocx(placement.cell, placement.colspan, placement.rowspan, false);
        col += placement.colspan;
        pIdx++;
      } else {
        cellsXml += tableCellToDocx(null, 1, 1, true);
        col++;
      }
    }
    rowsXml += `<w:tr>${cellsXml}</w:tr>`;
  }
  // Unlike ODF's `fo:border-*` (a CSS-shorthand-style string value), a
  // `w:tblBorders` edge is one element with sz/space/color as its OWN flat
  // attributes — no nested child elements.
  const borderEdge = `w:val="single" w:sz="6" w:space="0" w:color="${TABLE_BORDER_COLOR}"`;
  const tblBorders = `<w:tblBorders><w:top ${borderEdge}/><w:left ${borderEdge}/><w:bottom ${borderEdge}/><w:right ${borderEdge}/><w:insideH ${borderEdge}/><w:insideV ${borderEdge}/></w:tblBorders>`;
  return `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/>${tblBorders}</w:tblPr><w:tblGrid>${gridXml}</w:tblGrid>${rowsXml}</w:tbl>`;
}

interface LevelInfo {
  ordered: boolean;
  order: number;
}

/**
 * OOXML numbering has no per-`<text:list>`-instance nesting the way
 * ODF/HTML do (a nested `bullet_list`/`ordered_list` there is its own
 * element, wrapped inside the parent's `text:list-item`/`<li>`) — instead
 * EVERY item of an entire multi-level list, at any depth, is a flat
 * sibling `<w:p>` in the body, distinguished only by `w:ilvl` on a shared
 * `w:numId`. That numId's `w:abstractNum` fixes ONE bullet-or-ordered
 * format per level, globally for every item at that depth in this list
 * tree — so if two different branches nest a different type at the same
 * relative depth (bullet under one item, ordered under a sibling item, both
 * at ilvl 1), only the FIRST one encountered wins for that whole level; an
 * accepted simplification for a shape that isn't reachable through this
 * app's own Tab/Shift+Tab nesting (which always continues the same type)
 * and matters only for a hand-authored or foreign-imported mixed list.
 */
function collectLevelInfo(list: PMNode, depth: number, info: Map<number, LevelInfo>): void {
  if (!info.has(depth)) {
    const ordered = list.type === schema.nodes["ordered_list"];
    info.set(depth, { ordered, order: ordered ? (list.attrs["order"] as number) : 1 });
  }
  list.forEach((item) => {
    item.forEach((child) => {
      if (child.type === schema.nodes["bullet_list"] || child.type === schema.nodes["ordered_list"]) {
        collectLevelInfo(child, depth + 1, info);
      }
    });
  });
}

interface FlatListItem {
  ilvl: number;
  paragraphs: PMNode[];
}

function flattenListItems(list: PMNode, depth: number, out: FlatListItem[]): void {
  list.forEach((item) => {
    const paragraphs: PMNode[] = [];
    const nestedLists: PMNode[] = [];
    item.forEach((child) => {
      if (child.type === schema.nodes["paragraph"]) paragraphs.push(child);
      else if (child.type === schema.nodes["bullet_list"] || child.type === schema.nodes["ordered_list"]) nestedLists.push(child);
    });
    out.push({ ilvl: depth, paragraphs });
    for (const nested of nestedLists) flattenListItems(nested, depth + 1, out);
  });
}

const LIST_INDENT_TWIPS_PER_LEVEL = 720; // 0.5in/level, standard Word list default
const LIST_HANGING_TWIPS = 360; // 0.25in, standard Word list default

function buildNumLevelXml(ilvl: number, level: LevelInfo): string {
  const leftTwips = (ilvl + 1) * LIST_INDENT_TWIPS_PER_LEVEL;
  const numFmt = level.ordered ? "decimal" : "bullet";
  // Just this level's own counter (e.g. "%2." at ilvl 1), not a compound
  // "1.1." chain — matches layout.ts's own nested-list semantics, where
  // every nesting depth restarts its own independent counter (see L6's own
  // "independent restarting counter" regression test).
  const lvlText = level.ordered ? `%${ilvl + 1}.` : "•";
  const startXml = level.ordered ? `<w:start w:val="${level.order}"/>` : "";
  return `<w:lvl w:ilvl="${ilvl}">${startXml}<w:numFmt w:val="${numFmt}"/><w:lvlText w:val="${escapeXmlAttr(lvlText)}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${leftTwips}" w:hanging="${LIST_HANGING_TWIPS}"/></w:pPr></w:lvl>`;
}

/**
 * A top-level `bullet_list`/`ordered_list` becomes one fresh
 * `w:abstractNum`+`w:num` pair (never shared across separate top-level
 * lists, unlike odtExport.ts's shared L_bullet/L_number ODF list-styles) —
 * each list's own per-level formats/`order` start value are baked directly
 * into that dedicated `w:abstractNum`'s own `w:lvl` defs via `w:start`,
 * with no separate numbering-instance override needed.
 */
function listToDocx(state: DocxBuildState, list: PMNode): string {
  const levelInfo = new Map<number, LevelInfo>();
  collectLevelInfo(list, 0, levelInfo);
  const maxLevel = Math.max(...levelInfo.keys());
  const abstractNumId = state.abstractNumDefs.length;
  const numId = ++state.numCounter;

  let levelsXml = "";
  for (let lvl = 0; lvl <= maxLevel; lvl++) {
    levelsXml += buildNumLevelXml(lvl, levelInfo.get(lvl) ?? { ordered: false, order: 1 });
  }
  state.abstractNumDefs.push(`<w:abstractNum w:abstractNumId="${abstractNumId}"><w:multiLevelType w:val="multilevel"/>${levelsXml}</w:abstractNum>`);
  state.numDefs.push(`<w:num w:numId="${numId}"><w:abstractNumId w:val="${abstractNumId}"/></w:num>`);

  const flatItems: FlatListItem[] = [];
  flattenListItems(list, 0, flatItems);
  let out = "";
  for (const item of flatItems) {
    const leftTwips = (item.ilvl + 1) * LIST_INDENT_TWIPS_PER_LEVEL;
    item.paragraphs.forEach((para, i) => {
      out +=
        i === 0
          ? paragraphToDocx(para, { numId, ilvl: item.ilvl, listLeftTwips: leftTwips, listHangingTwips: LIST_HANGING_TWIPS })
          : paragraphToDocx(para, { listLeftTwips: leftTwips, listHangingTwips: null });
    });
  }
  return out;
}

function blockToDocx(state: DocxBuildState, node: PMNode): string {
  if (node.type === schema.nodes["paragraph"]) return paragraphToDocx(node);
  if (node.type === schema.nodes["heading"]) return headingToDocx(node);
  if (node.type === schema.nodes["bullet_list"] || node.type === schema.nodes["ordered_list"]) return listToDocx(state, node);
  if (node.type === schema.nodes["table"]) return tableToDocx(state, node);
  if (node.type === schema.nodes["horizontal_rule"]) return hrToDocx();
  if (node.type === schema.nodes["page_break"]) return pageBreakToDocx();
  if (node.type === schema.nodes["image"]) return imageToDocx(state, node);
  return "";
}

/** `sz` is half-points (Word's own run-font-size unit) — `HEADING_FONT_SIZES` (doc-core's own per-level heading sizes, what layout.ts actually renders) is the single source of truth this mirrors, so a heading's exported visual weight can't silently drift from what this app itself shows. */
function headingStylesXml(): string {
  let styles = "";
  for (let level = 1; level <= 6; level++) {
    const sz = Math.round((HEADING_FONT_SIZES[level] ?? 11) * 2);
    styles += `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:sz w:val="${sz}"/></w:rPr></w:style>`;
  }
  return styles;
}

function buildStylesXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W_NS}">
<w:docDefaults><w:rPrDefault><w:rPr><w:sz w:val="22"/></w:rPr></w:rPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
${headingStylesXml()}
</w:styles>
`;
}

function buildNumberingXml(state: DocxBuildState): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${W_NS}">
${state.abstractNumDefs.join("")}
${state.numDefs.join("")}
</w:numbering>
`;
}

function buildContentTypesXml(state: DocxBuildState): string {
  const imageExts = new Set(state.images.map((img) => (img.mimeType === "image/jpeg" ? "jpeg" : "png")));
  const imageDefaults = Array.from(imageExts)
    .map((ext) => `<Default Extension="${ext}" ContentType="image/${ext}"/>`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
<Default Extension="xml" ContentType="application/xml"/>
${imageDefaults}
<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>
<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
<Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/>
</Types>
`;
}

function buildPackageRelsXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
<Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/>
</Relationships>
`;
}

function buildDocumentRelsXml(state: DocxBuildState): string {
  const imageRels = state.images.map((img) => `<Relationship Id="${img.relId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="${img.fileName}"/>`).join("");
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
<Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
<Relationship Id="rIdNumbering" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>
${imageRels}
</Relationships>
`;
}

function buildCoreXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Blank Sheet POC</dc:creator></cp:coreProperties>
`;
}

function buildAppXml(): string {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Blank Sheet POC</Application></Properties>
`;
}

function buildDocumentXml(doc: PMNode, bodyXml: string): string {
  const preset = PAGE_SIZE_PRESETS[pageSizeAt(doc)] ?? PAGE_SIZE_PRESETS.a4;
  const orientation = orientationAt(doc);
  const [pageWidthPt, pageHeightPt] = orientation === "landscape" ? [preset.heightPt, preset.widthPt] : [preset.widthPt, preset.heightPt];
  const margin = marginAt(doc);
  const orientAttr = orientation === "landscape" ? ' w:orient="landscape"' : "";
  const sectPr = `<w:sectPr><w:pgSz w:w="${ptToTwips(pageWidthPt)}" w:h="${ptToTwips(pageHeightPt)}"${orientAttr}/><w:pgMar w:top="${ptToTwips(margin.top)}" w:right="${ptToTwips(margin.right)}" w:bottom="${ptToTwips(margin.bottom)}" w:left="${ptToTwips(margin.left)}" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}">
<w:body>${bodyXml}${sectPr}</w:body>
</w:document>
`;
}

/**
 * Converts a doc to a real, standalone .docx (a zip archive, same container
 * format `mammoth` already reads on import — see main.ts's `importDocxBtn`
 * handler) by hand-rolling WordprocessingML, mirroring odtExport.ts's own
 * "walk the doc once" shape. The two formats differ in exactly the two
 * places OOXML's own document model is structurally different from ODF's:
 * run formatting needs no separate style registry (local `w:rPr`/`w:pPr` on
 * every run/paragraph is always valid, unlike ODF's named automatic
 * styles), and list nesting is flattened to `w:ilvl` on sibling paragraphs
 * rather than nested elements (see `listToDocx`'s own comment).
 */
export async function serializeDocToDocx(doc: PMNode): Promise<ArrayBuffer> {
  const preset = PAGE_SIZE_PRESETS[pageSizeAt(doc)] ?? PAGE_SIZE_PRESETS.a4;
  const orientation = orientationAt(doc);
  const [pageWidthPt] = orientation === "landscape" ? [preset.heightPt, preset.widthPt] : [preset.widthPt, preset.heightPt];
  const margin = marginAt(doc);
  const contentWidthPt = pageWidthPt - margin.left - margin.right;

  const state = newBuildState(contentWidthPt);
  let bodyXml = "";
  doc.forEach((node) => {
    bodyXml += blockToDocx(state, node);
  });

  const zip = new JSZip();
  zip.file("[Content_Types].xml", buildContentTypesXml(state));
  zip.folder("_rels")!.file(".rels", buildPackageRelsXml());
  const wordFolder = zip.folder("word")!;
  wordFolder.file("document.xml", buildDocumentXml(doc, bodyXml));
  wordFolder.file("styles.xml", buildStylesXml());
  wordFolder.file("numbering.xml", buildNumberingXml(state));
  wordFolder.folder("_rels")!.file("document.xml.rels", buildDocumentRelsXml(state));
  const mediaFolder = wordFolder.folder("media")!;
  for (const img of state.images) mediaFolder.file(img.fileName.replace("media/", ""), img.base64, { base64: true });
  const docPropsFolder = zip.folder("docProps")!;
  docPropsFolder.file("core.xml", buildCoreXml());
  docPropsFolder.file("app.xml", buildAppXml());

  return zip.generateAsync({ type: "arraybuffer" });
}
