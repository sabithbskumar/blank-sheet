import { Fragment, Slice, type Mark, type Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import { CellSelection, cellSelectionPlainText } from "./cellSelection.js";
import { schema } from "./schema.js";
import { FONT_OPTIONS } from "../fixture.js";

const MAX_HTML_DEPTH = 50;

const HTML_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "HEAD", "META", "LINK", "NOSCRIPT", "TEMPLATE", "TITLE"]);
const HTML_BLOCK_TAGS = new Set(["P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Aggregated inline style-attribute VALUE (no wrapping span, no quotes) for a
 * text node's fontSize/color/fontFamily/caps marks — shared by
 * `renderTextNode`'s HTML rendering and markdown.ts's own inline run
 * renderer, which wrap the identical result in the same `<span
 * style="...">` just around differently-represented strong/em/strike/
 * underline marks. Empty string when none of these marks are present.
 */
export function buildInlineStyleAttr(node: PMNode): string {
  const fontSizeMark = schema.marks["fontSize"]!.isInSet(node.marks);
  const colorMark = schema.marks["color"]!.isInSet(node.marks);
  const fontFamilyMark = schema.marks["fontFamily"]!.isInSet(node.marks);
  const allCapsMark = schema.marks["allCaps"]!.isInSet(node.marks);
  const smallCapsMark = schema.marks["smallCaps"]!.isInSet(node.marks);
  const styleParts: string[] = [];
  if (fontSizeMark) styleParts.push(`font-size:${fontSizeMark.attrs["size"] as number}pt`);
  if (colorMark) styleParts.push(`color:${colorMark.attrs["color"] as string}`);
  // Standard CSS properties, not a semantic tag (there isn't one) — also
  // what odtImport.ts reads/writes directly (ODF's own fo:text-transform/
  // fo:font-variant use these exact same names) and what main.ts's mammoth
  // styleMap for docx import is configured to emit.
  if (allCapsMark) styleParts.push("text-transform:uppercase");
  if (smallCapsMark) styleParts.push("font-variant:small-caps");
  // Written as the real, human-readable family name (not the mark's own
  // FontOption id) so pasting into another app carries a font-family an
  // ordinary browser can actually use — parseFontFamilyId reverses this by
  // matching the name back against FONT_OPTIONS on the way in. Single-quoted
  // (not double): the whole thing is later embedded inside an already
  // double-quoted `style="..."` HTML attribute (see renderTextNode below) —
  // a double-quoted value here would prematurely terminate that attribute
  // at the family name's own opening quote, corrupting the tag. Found via
  // odtExport.ts/odtImport.ts's own font-family round trip test, which was
  // the first thing to actually exercise this path.
  if (fontFamilyMark) {
    const option = FONT_OPTIONS.find((o) => o.id === fontFamilyMark.attrs["family"]);
    if (option) styleParts.push(`font-family:'${option.family}'`);
  }
  return styleParts.join(";");
}

export function renderTextNode(node: PMNode): string {
  let text = escapeHtml(node.text ?? "");
  if (schema.marks["strong"]!.isInSet(node.marks)) text = `<strong>${text}</strong>`;
  if (schema.marks["em"]!.isInSet(node.marks)) text = `<em>${text}</em>`;
  if (schema.marks["underline"]!.isInSet(node.marks)) text = `<u>${text}</u>`;
  if (schema.marks["strike"]!.isInSet(node.marks)) text = `<s>${text}</s>`;
  if (schema.marks["superscript"]!.isInSet(node.marks)) text = `<sup>${text}</sup>`;
  if (schema.marks["subscript"]!.isInSet(node.marks)) text = `<sub>${text}</sub>`;
  const styleAttr = buildInlineStyleAttr(node);
  if (styleAttr) text = `<span style="${styleAttr}">${text}</span>`;
  return text;
}

/** Omits the attribute entirely for "left" (the schema default) so plain unaligned content round-trips as plain `<p>`/`<h#>`, matching what `parseTextAlign` on the way back in treats as "no explicit alignment". */
function alignStyleAttr(align: string): string {
  return align && align !== "left" ? ` style="text-align:${align}"` : "";
}

/**
 * Hand-rolled serializer — avoids ProseMirror's DOMSerializer, which expects
 * a live DOM Document to build into, and this app has no DOM editing
 * surface to give it. Schema is small enough (paragraph + strong/em) that
 * walking it directly is simpler than adapting DOMSerializer to a detached
 * document.
 *
 * `doc.slice()`'s top-level content shape depends on what was selected: a
 * selection crossing a paragraph boundary produces `paragraph` nodes at the
 * top level (openStart/openEnd > 0 on the first/last one), but a selection
 * entirely within one paragraph produces the bare inline (text) nodes
 * directly, with no paragraph wrapper at all (openStart/openEnd = 0) — so
 * both shapes need handling here, not just the paragraph-wrapped one.
 */
export function serializeSliceToHtml(slice: Slice): string {
  const paragraphs: string[] = [];
  let inlineBuffer = "";
  const flushInline = (): void => {
    if (inlineBuffer) {
      paragraphs.push(`<p>${inlineBuffer}</p>`);
      inlineBuffer = "";
    }
  };
  slice.content.forEach((node) => {
    if (node.isText) {
      inlineBuffer += renderTextNode(node);
      return;
    }
    if (node.type === schema.nodes["paragraph"]) {
      flushInline();
      let inner = "";
      node.content.forEach((child) => {
        if (child.isText) inner += renderTextNode(child);
      });
      paragraphs.push(`<p${alignStyleAttr(node.attrs["align"] as string)}>${inner}</p>`);
    } else if (node.type === schema.nodes["heading"]) {
      flushInline();
      let inner = "";
      node.content.forEach((child) => {
        if (child.isText) inner += renderTextNode(child);
      });
      const level = node.attrs["level"] as number;
      paragraphs.push(`<h${level}${alignStyleAttr(node.attrs["align"] as string)}>${inner}</h${level}>`);
    } else if (node.type === schema.nodes["table"]) {
      flushInline();
      paragraphs.push(serializeTable(node));
    } else if (node.type === schema.nodes["bullet_list"] || node.type === schema.nodes["ordered_list"]) {
      flushInline();
      paragraphs.push(serializeList(node));
    } else if (node.type === schema.nodes["horizontal_rule"]) {
      flushInline();
      paragraphs.push("<hr>");
    } else if (node.type === schema.nodes["page_break"]) {
      flushInline();
      // The standard CSS print convention for a forced page break — also
      // what `walkHtml` below recognizes on the way back in.
      paragraphs.push('<div style="page-break-before:always"></div>');
    }
  });
  flushInline();
  return paragraphs.join("");
}

/** A list_item's own text lives directly in its (always-first) leading paragraph, not wrapped in a nested `<p>` — any further children are trailing paragraphs (rare — Enter never produces these; see input.ts's splitListItem/liftListItem comment) or a nested bullet_list/ordered_list, per the schema's `"paragraph block*"` content model. A `<br>` separates multiple paragraph children so `walkHtml` can split them back apart on paste instead of running their text together. */
function serializeListItem(item: PMNode): string {
  let inner = "";
  let sawParagraph = false;
  item.forEach((child) => {
    if (child.type === schema.nodes["bullet_list"] || child.type === schema.nodes["ordered_list"]) {
      inner += serializeList(child);
    } else if (child.type === schema.nodes["paragraph"]) {
      if (sawParagraph) inner += "<br>";
      sawParagraph = true;
      child.forEach((c) => {
        if (c.isText) inner += renderTextNode(c);
      });
    }
  });
  return `<li>${inner}</li>`;
}

function serializeList(list: PMNode): string {
  const ordered = list.type === schema.nodes["ordered_list"];
  const tag = ordered ? "ol" : "ul";
  // Omitted for the schema default (1) — same "omit for the default"
  // convention alignStyleAttr/every other attr-emitting helper here follows.
  // The standard HTML `start` attribute (what a browser's own "Copy" of an
  // `<ol start="N">` produces too) — parseListElement below reads it back.
  const order = list.attrs["order"] as number;
  const startAttr = ordered && order !== 1 ? ` start="${order}"` : "";
  let items = "";
  list.forEach((item) => {
    items += serializeListItem(item);
  });
  return `<${tag}${startAttr}>${items}</${tag}>`;
}

function serializeTableCell(cell: PMNode): string {
  let inner = "";
  cell.forEach((para) => {
    let paraInner = "";
    para.forEach((child) => {
      if (child.isText) paraInner += renderTextNode(child);
    });
    inner += `<p>${paraInner}</p>`;
  });
  const colspan = cell.attrs["colspan"] as number;
  const rowspan = cell.attrs["rowspan"] as number;
  const attrs = `${colspan > 1 ? ` colspan="${colspan}"` : ""}${rowspan > 1 ? ` rowspan="${rowspan}"` : ""}`;
  return `<td${attrs}>${inner}</td>`;
}

/** Exported for markdown.ts's own table serialization — a table always round-trips as a raw HTML `<table>` there too (see markdown.ts's own comment for why), so this exact same colspan/rowspan-aware shape is reused rather than duplicated. */
export function serializeTable(table: PMNode): string {
  let rows = "";
  table.forEach((row) => {
    let cells = "";
    row.forEach((cell) => {
      cells += serializeTableCell(cell);
    });
    rows += `<tr>${cells}</tr>`;
  });
  return `<table>${rows}</table>`;
}

export function writeClipboard(clipboardData: DataTransfer, state: EditorState): void {
  // A CellSelection's flat .from/.to span doesn't cover the actual
  // rectangle of selected cells (only the anchor-to-head span), so both the
  // slice and the plain-text payload need selection-type-aware construction
  // rather than the generic doc.slice/textBetween used below.
  if (state.selection instanceof CellSelection) {
    clipboardData.setData("text/plain", cellSelectionPlainText(state.selection));
    clipboardData.setData("text/html", serializeSliceToHtml(state.selection.content()));
    return;
  }
  const { from, to } = state.selection;
  const slice = state.doc.slice(from, to);
  clipboardData.setData("text/plain", state.doc.textBetween(from, to, "\n\n", "\n"));
  clipboardData.setData("text/html", serializeSliceToHtml(rewrapBareListItems(slice, state.doc, from)));
}

/**
 * A standalone, double-click-openable HTML document for the whole doc —
 * same slice-then-serialize pipeline `writeClipboard` uses for a full-doc
 * copy (including `rewrapBareListItems`, needed for the same reason: a doc
 * that's nothing but one list strips that list's own wrapper at the exact
 * content boundary), just with an `<html>/<head>/<body>` shell around the
 * result instead of handing it to the clipboard.
 */
export function serializeDocToHtml(doc: PMNode): string {
  const slice = doc.slice(0, doc.content.size);
  const body = serializeSliceToHtml(rewrapBareListItems(slice, doc, 0));
  return `<!DOCTYPE html>\n<html>\n<head>\n<meta charset="utf-8">\n<title>Document</title>\n</head>\n<body>\n${body}\n</body>\n</html>\n`;
}

/**
 * `doc.slice()` strips a node's own wrapper whenever the selection's
 * boundary sits exactly at that node's content edge — the same mechanism
 * that already produces bare inline text nodes (no `<p>` wrapper) for a
 * selection confined to one paragraph, just one level up: selecting an
 * entire list precisely (e.g. Ctrl+A on a document that's nothing but one
 * list) strips the bullet_list/ordered_list wrapper too, leaving bare
 * `list_item` nodes at the top level that `serializeSliceToHtml` has no
 * case for — they were silently dropped, producing empty HTML. Only
 * handles the fully-bare case (every top-level node is a list_item, which
 * is what an exact-boundary list selection actually produces); a slice
 * mixing list_items with other top-level nodes is a different, rarer
 * shape and stays out of scope here.
 */
function rewrapBareListItems(slice: Slice, doc: PMNode, from: number): Slice {
  const items: PMNode[] = [];
  slice.content.forEach((n) => {
    if (n.type === schema.nodes["list_item"]) items.push(n);
  });
  if (items.length !== slice.content.childCount) return slice;
  const parent = doc.resolve(from).parent;
  const listType = parent.type === schema.nodes["ordered_list"] ? schema.nodes["ordered_list"]! : schema.nodes["bullet_list"]!;
  return new Slice(Fragment.from([listType.create(null, items)]), 0, 0);
}

type ScriptValue = "normal" | "super" | "sub";

/** Mirrors ScriptValue's own tri-state shape — allCaps/smallCaps are mutually exclusive at the schema level (see schema.ts's `excludes`), so representing them as one three-way value here (rather than two independent booleans) makes it structurally impossible to ever end up with both flagged at once, the same reason `script` isn't two separate `superscript`/`subscript` booleans either. */
type CapsValue = "normal" | "all" | "small";

interface HtmlRun {
  text: string;
  strong: boolean;
  em: boolean;
  underline: boolean;
  strike: boolean;
  fontSize: number | null;
  color: string | null;
  fontFamily: string | null;
  script: ScriptValue;
  caps: CapsValue;
}

const PX_PER_PT = 4 / 3;

/**
 * Extracts a font size from an element's inline `style` attribute, in
 * points. `pt` is the shape `renderTextNode`'s own
 * `<span style="font-size:Npt">` emits, and what Google Docs/Word also
 * produce — but a plain webpage's "Copy" almost always carries computed
 * styles in `px` instead (browsers report/serialize computed font-size in
 * px, not pt), so without this branch pasting from an ordinary web page
 * silently lost size every time.
 */
function parseFontSizePt(el: Element): number | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const ptMatch = /font-size:\s*([\d.]+)pt/i.exec(style);
  if (ptMatch) return Number(ptMatch[1]);
  const pxMatch = /font-size:\s*([\d.]+)px/i.exec(style);
  if (pxMatch) return Number(pxMatch[1]) / PX_PER_PT;
  return null;
}

/**
 * Extracts a text color from an element's inline `style` attribute, as a
 * 6-digit lowercase hex string — the exact shape `renderTextNode`'s own
 * `<span style="color:#rrggbb">` emits, and what the `color` mark's attr
 * always holds. The `(?:^|;)` anchor keeps a bare substring search from
 * matching "background-color:" too. Browsers report/serialize computed
 * color as `rgb(r, g, b)`, not hex, so a plain webpage's "Copy" needs that
 * form handled too — same reason parseFontSizePt also accepts px.
 */
function parseColorHex(el: Element): string | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const match = /(?:^|;)\s*color:\s*([^;]+)/i.exec(style);
  if (!match) return null;
  const value = match[1]!.trim();
  const hexMatch = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(value);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    const full = hex.length === 3 ? hex.split("").map((c) => c + c).join("") : hex;
    return `#${full.toLowerCase()}`;
  }
  const rgbMatch = /^rgba?\(([^)]+)\)$/i.exec(value);
  if (rgbMatch) {
    const [r, g, b] = rgbMatch[1]!.split(",").map((s) => Number(s.trim()));
    if (r === undefined || g === undefined || b === undefined || [r, g, b].some((n) => Number.isNaN(n))) return null;
    const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
    return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
  }
  return null;
}

/**
 * Extracts a font family from an element's inline `style` attribute and
 * resolves it to one of fixture.ts's FontOption ids by matching the CSS
 * value against each option's real family name (case-insensitive; quotes
 * and a trailing generic-family fallback like `, serif` are stripped
 * first). A family this app doesn't have loaded — pasted from elsewhere,
 * or the first item of a `font-family` stack naming a font we don't
 * ship — has no id to resolve to, so it's silently dropped rather than
 * guessed at; the pasted text just inherits the document's default font,
 * same "unknown value falls back to default" convention layout.ts's own
 * `resolveFontSet` uses.
 */
function parseFontFamilyId(el: Element): string | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const match = /(?:^|;)\s*font-family:\s*([^;]+)/i.exec(style);
  if (!match) return null;
  const firstName = match[1]!.split(",")[0]!.trim().replace(/^["']|["']$/g, "");
  const option = FONT_OPTIONS.find((o) => o.family.toLowerCase() === firstName.toLowerCase());
  return option ? option.id : null;
}

/** `<span style="text-transform:uppercase">` — what renderTextNode/odtImport.ts both emit, and the mammoth styleMap in main.ts is configured to produce for a docx `w:caps` run. */
function parseTextTransformUppercase(el: Element): boolean {
  const style = el.getAttribute("style");
  return !!style && /(?:^|;)\s*text-transform:\s*uppercase/i.test(style);
}

/** `<span style="font-variant:small-caps">` (also accepts the newer `font-variant-caps` longhand some sources use) — what renderTextNode/odtImport.ts both emit, and the mammoth styleMap in main.ts is configured to produce for a docx `w:smallCaps` run. */
function parseFontVariantSmallCaps(el: Element): boolean {
  const style = el.getAttribute("style");
  return !!style && /(?:^|;)\s*font-variant(?:-caps)?:\s*small-caps/i.test(style);
}

type TextAlign = "left" | "center" | "right" | "justify";

/** Extracts a block's own alignment from its inline `style` attribute — the shape both mammoth's docx-to-HTML output and odtImport.ts's ODF-to-HTML output would use if they emitted it (mammoth currently doesn't; odtImport.ts does). */
function parseTextAlign(el: Element): TextAlign | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const match = /(?:^|;)\s*text-align:\s*([^;]+)/i.exec(style);
  if (!match) return null;
  const value = match[1]!.trim().toLowerCase();
  return value === "left" || value === "center" || value === "right" || value === "justify" ? value : null;
}

/**
 * Extracts a length in points from an element's inline `style` attribute for
 * an arbitrary CSS property name — `margin-left`/`margin-right`/`text-indent`
 * all need this exact same pt-or-px parsing (same dual-unit handling as
 * `parseFontSizePt`), so it's generalized over the property name rather than
 * three near-duplicate readers. Only odtImport.ts currently emits these
 * (mammoth's docx HTML doesn't), same "currently one producer" situation
 * `parseTextAlign` documents above.
 */
function parseStylePt(el: Element, prop: string): number | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const match = new RegExp(`(?:^|;)\\s*${prop}:\\s*(-?[\\d.]+)(pt|px)`, "i").exec(style);
  if (!match) return null;
  const value = Number(match[1]);
  return match[2]!.toLowerCase() === "px" ? value / PX_PER_PT : value;
}

/** `data-tab-stops="36,72"` — what odtImport.ts emits for a paragraph's ruler tab stops (CSS has no tab-stop concept to piggyback on, unlike text-align/margin-left, so this rides a plain data attribute instead of `style`). */
function parseTabStopsAttr(el: Element): number[] | null {
  const raw = el.getAttribute("data-tab-stops");
  if (!raw) return null;
  const stops = raw
    .split(",")
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n));
  return stops.length > 0 ? stops : null;
}

/** A paragraph/heading's own block-level layout attrs — same shape as the schema's own paragraph/heading attrs (minus `level`, which only heading has), so an `HtmlBlock`'s paragraph variant can be passed straight to `runsToParagraphNode`/`runsToBlockNode` without repacking. */
interface BlockLayout {
  align: TextAlign;
  indentLeft: number;
  indentFirstLine: number;
  indentRight: number;
  tabStops: number[];
}

type HtmlBlock =
  | ({ kind: "paragraph"; runs: HtmlRun[]; headingLevel: number } & BlockLayout)
  | { kind: "table"; el: Element }
  | { kind: "list"; el: Element }
  | { kind: "hr" }
  | { kind: "pagebreak" }
  | { kind: "image"; el: Element };

/** Fresh empty paragraph block with schema-default layout attrs — a factory (not a shared literal) so each block gets its own `tabStops` array. */
function emptyParagraphBlock(): Extract<HtmlBlock, { kind: "paragraph" }> {
  return { kind: "paragraph", runs: [], headingLevel: 0, align: "left", indentLeft: 0, indentFirstLine: 0, indentRight: 0, tabStops: [] };
}

/** Reads a block element's own align/indent/tab-stops off its inline style (and `data-tab-stops`) and applies whichever are present onto `target` — shared by `walkHtml`'s heading branch and its generic block-boundary handling so the same five properties aren't read out twice. */
function applyBlockLayout(el: Element, target: Extract<HtmlBlock, { kind: "paragraph" }>): void {
  const align = parseTextAlign(el);
  if (align) target.align = align;
  const indentLeft = parseStylePt(el, "margin-left");
  if (indentLeft !== null) target.indentLeft = indentLeft;
  const indentRight = parseStylePt(el, "margin-right");
  if (indentRight !== null) target.indentRight = indentRight;
  const indentFirstLine = parseStylePt(el, "text-indent");
  if (indentFirstLine !== null) target.indentFirstLine = indentFirstLine;
  const tabStops = parseTabStopsAttr(el);
  if (tabStops !== null) target.tabStops = tabStops;
}

/**
 * Same as `applyBlockLayout`, but applied to every paragraph-kind block
 * from `startIndex` through the current end of `blocks` — a single source
 * `<p style="text-align:center">Foo<br>Bar</p>` becomes TWO HtmlBlock
 * entries (the `<br>` handler below splits into a fresh block, same as any
 * other paragraph break), and both halves are still the SAME logical
 * paragraph for styling purposes. Applying to only whichever one block
 * happened to be referenced at a single point in time left the split-off
 * half stuck at schema defaults (align "left") even though its source
 * paragraph was centered — a real bug, found via an ODT import where a
 * `<text:line-break/>`-containing centered paragraph came through with its
 * first line centered and the line after the break left-aligned.
 */
function applyBlockLayoutToRange(el: Element, blocks: HtmlBlock[], startIndex: number): void {
  for (let i = startIndex; i < blocks.length; i++) {
    const block = blocks[i]!;
    if (block.kind === "paragraph") applyBlockLayout(el, block);
  }
}

/** Matches the `page-break-before:always`/`page-break-after:always` convention `serializeSliceToHtml` writes for a page_break node — also what Word/Google Docs' own HTML export uses, so a page break copied from either survives a paste into this app too. */
function isPageBreakElement(el: Element): boolean {
  const style = el.getAttribute("style");
  return !!style && /page-break-(before|after)\s*:\s*always/i.test(style);
}

/**
 * Walks a detached (never-attached-to-the-page) parsed HTML document into a
 * top-level sequence of paragraphs (styled text runs), tables, and lists.
 * Block tags and <br> mark paragraph breaks; strong/em-ish tags mark inline
 * style, inherited down the subtree. A <table> or <ul>/<ol> is captured
 * whole (not recursed into by the generic text walk — its structure gets
 * its own dedicated parse in `parseTableElement`/`parseListElement`,
 * keeping cell/item boundaries intact instead of flattening all its text
 * into one paragraph). Anything else (a, span, img, ...) is dropped as a
 * tag but its text content is kept by default recursion — no
 * special-casing needed and nothing ever throws on unrecognized markup.
 */
const HEADING_TAG_LEVEL: Record<string, number> = { H1: 1, H2: 2, H3: 3, H4: 4, H5: 5, H6: 6 };

function walkHtml(root: Node): HtmlBlock[] {
  const blocks: HtmlBlock[] = [emptyParagraphBlock()];
  const currentRuns = (): HtmlRun[] | null => {
    const last = blocks[blocks.length - 1]!;
    return last.kind === "paragraph" ? last.runs : null;
  };
  const breakParagraph = (): void => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === "paragraph" && last.runs.length > 0) blocks.push(emptyParagraphBlock());
  };

  function visit(
    node: Node,
    strong: boolean,
    em: boolean,
    underline: boolean,
    strike: boolean,
    fontSize: number | null,
    color: string | null,
    fontFamily: string | null,
    script: ScriptValue,
    caps: CapsValue,
    depth: number,
  ): void {
    if (depth > MAX_HTML_DEPTH) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      // A pure-whitespace text node shows up here two different ways, which
      // must NOT be treated alike. (1) Formatting between sibling
      // block-level tags — this app's own markdown-import HTML output
      // (`marked`) is pretty-printed with real newlines between block tags,
      // which would otherwise materialize as a spurious extra paragraph
      // containing just "\n" (same failure mode odtImport.ts's own doc
      // comment describes for a stray trailing "\n" turning into a visible
      // tofu paragraph); mammoth/odtImport.ts's own HTML builders never
      // emit this at all (they concatenate block strings with no
      // separator). (2) A single literal space sitting between two
      // adjacent INLINE elements in real-world externally-authored HTML —
      // e.g. `<span>word1</span> <span>word2</span>`, extremely common in
      // clipboard HTML copied from other sites/apps (confirmed via a real
      // bug report: pasting Malayalam text copied from elsewhere silently
      // dropped every inter-word space, merging words together). Case (1)
      // always contains a newline; case (2) never does — matching how
      // HTML's own whitespace-collapsing rules distinguish structural
      // indentation from meaningful inter-content spacing. So: a
      // whitespace-only node with a newline (or truly empty) is dropped, a
      // whitespace-only node with none collapses to one space rather than
      // vanishing. A node with real content that merely STARTS or ENDS
      // with a space is untouched either way.
      const isWhitespaceOnly = !text.trim();
      if (isWhitespaceOnly && (text.length === 0 || text.includes("\n"))) return;
      const runs = currentRuns();
      if (runs) runs.push({ text: isWhitespaceOnly ? " " : text, strong, em, underline, strike, fontSize, color, fontFamily, script, caps });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (HTML_SKIP_TAGS.has(el.tagName)) return;
    if (el.tagName === "BR") {
      breakParagraph();
      return;
    }
    if (el.tagName === "TABLE") {
      breakParagraph();
      blocks.push({ kind: "table", el });
      blocks.push(emptyParagraphBlock());
      return;
    }
    if (el.tagName === "HR") {
      breakParagraph();
      blocks.push({ kind: "hr" });
      blocks.push(emptyParagraphBlock());
      return;
    }
    if (isPageBreakElement(el)) {
      breakParagraph();
      blocks.push({ kind: "pagebreak" });
      blocks.push(emptyParagraphBlock());
      return;
    }
    // Only a data: URI produces a real image node — an external http(s) src
    // (an ordinary web page's own "Copy", or a bare markdown `![](url)`)
    // isn't something this app's renderer can paint (schema.ts: src is
    // always a base64 data: URI, never a blob: or remote URL), so it falls
    // through to the generic branch below and is silently dropped, same as
    // every IMG was before this existed. A data: URI here is either our own
    // markdown/HTML export round-tripping, or mammoth's docx conversion
    // (which embeds images as base64 data: URIs by default) — both cases
    // this app can actually render.
    if (el.tagName === "IMG" && (el.getAttribute("src") ?? "").startsWith("data:")) {
      breakParagraph();
      blocks.push({ kind: "image", el });
      blocks.push(emptyParagraphBlock());
      return;
    }
    if (el.tagName === "UL" || el.tagName === "OL") {
      breakParagraph();
      blocks.push({ kind: "list", el });
      blocks.push(emptyParagraphBlock());
      return;
    }
    const headingLevel = HEADING_TAG_LEVEL[el.tagName];
    if (headingLevel) {
      // A heading's own text is a block unto itself, never merged with
      // whatever precedes or follows it — close out any pending paragraph
      // first, visit this element's children into a fresh block, then tag
      // THAT block (not the next one) as the heading before moving on.
      breakParagraph();
      const headingStartIndex = blocks.length - 1;
      const nextFontSize = parseFontSizePt(el) ?? fontSize;
      const nextColor = parseColorHex(el) ?? color;
      const nextFontFamily = parseFontFamilyId(el) ?? fontFamily;
      const nextCaps: CapsValue = parseTextTransformUppercase(el) ? "all" : parseFontVariantSmallCaps(el) ? "small" : caps;
      for (const child of Array.from(el.childNodes))
        visit(child, strong, em, underline, strike, nextFontSize, nextColor, nextFontFamily, script, nextCaps, depth + 1);
      // A <br> inside a heading's own content (rare, but the same shape of
      // bug as the generic branch below) splits into more than one block —
      // every one of them is still this same heading.
      for (let i = headingStartIndex; i < blocks.length; i++) {
        const block = blocks[i]!;
        if (block.kind === "paragraph") block.headingLevel = headingLevel;
      }
      applyBlockLayoutToRange(el, blocks, headingStartIndex);
      blocks.push(emptyParagraphBlock());
      return;
    }
    const nextStrong = strong || el.tagName === "STRONG" || el.tagName === "B";
    const nextEm = em || el.tagName === "EM" || el.tagName === "I";
    const nextUnderline = underline || el.tagName === "U";
    const nextStrike = strike || el.tagName === "S" || el.tagName === "STRIKE" || el.tagName === "DEL";
    // Latest-wins (not OR'd like strong/em): a nested element's own explicit
    // size/color/family/script/caps overrides an ancestor's, matching real
    // CSS inheritance — a <sup> inside a <sub> (or vice versa) resolves to
    // whichever is innermost, same as the mutual-exclusion the marks
    // themselves enforce once applied to the document.
    const nextFontSize = parseFontSizePt(el) ?? fontSize;
    const nextColor = parseColorHex(el) ?? color;
    const nextFontFamily = parseFontFamilyId(el) ?? fontFamily;
    const nextScript: ScriptValue = el.tagName === "SUP" ? "super" : el.tagName === "SUB" ? "sub" : script;
    const nextCaps: CapsValue = parseTextTransformUppercase(el) ? "all" : parseFontVariantSmallCaps(el) ? "small" : caps;
    const isBlock = HTML_BLOCK_TAGS.has(el.tagName);
    // Captured before recursing so it still names the block this element's
    // own text landed in even after the children loop runs (which may push
    // further blocks of its own, e.g. a nested <table>) — same
    // "tag the block that was just filled, not whatever's current
    // afterward" concern the heading branch above handles by isolating into
    // a fresh block first; a plain P/DIV isn't isolated that way (its text
    // can merge with whatever preceded it), so this is a best-effort target,
    // sufficient for the common case (mammoth/odtImport.ts always emit a
    // clean top-level `<p style="text-align:...">` with nothing dangling
    // before it).
    const alignTargetIndex = isBlock ? blocks.length - 1 : -1;
    for (const child of Array.from(el.childNodes))
      visit(child, nextStrong, nextEm, nextUnderline, nextStrike, nextFontSize, nextColor, nextFontFamily, nextScript, nextCaps, depth + 1);
    // A <br> among this element's children (e.g. a centered <p>Foo<br>Bar</p>)
    // splits into more than one block, all still logically this same
    // paragraph — applying to the whole range (not just whichever single
    // block existed when we entered) keeps every split-off piece styled
    // consistently, see applyBlockLayoutToRange's own comment.
    if (isBlock) applyBlockLayoutToRange(el, blocks, alignTargetIndex);
    if (isBlock) breakParagraph();
  }

  for (const child of Array.from(root.childNodes)) visit(child, false, false, false, false, null, null, null, "normal", "normal", 0);
  // `blocks` always starts pre-seeded with one empty paragraph placeholder
  // (so `currentRuns()` always has somewhere to push text before the first
  // real paragraph break is seen) — dropped here like any other empty
  // paragraph unless it's the ONLY block collected, which is what actually
  // marks genuinely empty content (e.g. an all-whitespace clipboard
  // payload). Keeping it unconditionally (the previous `i === 0` special
  // case) meant HTML starting with a <table>/<ul>/<ol> — content that never
  // touches `currentRuns()` at all — parsed with a phantom empty paragraph
  // in front of it every time.
  const real = blocks.filter((b) => b.kind !== "paragraph" || b.runs.length > 0);
  return real.length > 0 ? real : blocks.slice(0, 1);
}

/** A cell's content is parsed the same way as top-level HTML, minus any (unsupported) nested table — table_cell's content model is "paragraph+" only. */
/** Reads a `<td>`/`<th>`'s own `colspan`/`rowspan` HTML attributes, clamped to >= 1 — an invalid/missing/non-numeric value (or a foreign page's `colspan="0"`, technically valid HTML but meaningless to our grid model) falls back to 1 rather than producing a zero-or-negative span. */
function parseSpanAttr(el: Element, name: string): number {
  const raw = Number(el.getAttribute(name));
  return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

function parseTableCell(cellEl: Element): PMNode {
  const paragraphBlocks = walkHtml(cellEl).filter((b): b is Extract<HtmlBlock, { kind: "paragraph" }> => b.kind === "paragraph" && b.runs.length > 0);
  const content = paragraphBlocks.length > 0 ? paragraphBlocks.map((b) => runsToParagraphNode(b.runs, b)) : [schema.node("paragraph")];
  const colspan = parseSpanAttr(cellEl, "colspan");
  const rowspan = parseSpanAttr(cellEl, "rowspan");
  return schema.node("table_cell", { colspan, rowspan }, content);
}

/**
 * `colspan`/`rowspan` round-trip through the standard HTML attributes (see
 * `serializeTableCell`/`parseTableCell`) — including from a FOREIGN table
 * (Word/Google Docs/a plain web page's own "Copy"), not just our own,
 * since colspan/rowspan there means the same thing. No thead-vs-tbody
 * sectioning awareness (`querySelectorAll("tr")` already finds every row
 * regardless of which section it's nested in, so this only matters for
 * exotic layouts like a `<tfoot>` meant to render separately) and no
 * malformed-grid repair (a foreign table whose declared spans don't sum
 * consistently row-to-row degrades to whatever `computeTableGrid`'s own
 * defensive MAX-based colCount produces, not a crash).
 */
function parseTableElement(tableEl: Element): PMNode | null {
  const rowEls = Array.from(tableEl.querySelectorAll("tr"));
  if (rowEls.length === 0) return null;
  const rows = rowEls.map((rowEl) => {
    const cellEls = Array.from(rowEl.querySelectorAll(":scope > td, :scope > th"));
    const cells = cellEls.length > 0 ? cellEls.map(parseTableCell) : [schema.node("table_cell", null, schema.node("paragraph"))];
    return schema.node("table_row", null, cells);
  });
  return schema.node("table", null, rows);
}

/**
 * `data-width-pt`/`data-height-pt` (what `imageToMarkdown`/a future
 * HTML-image-export path would emit — see markdown.ts) are preferred when
 * present since they're this app's own previously-computed, already-clamped
 * display size round-tripping verbatim, same "trust our own prior output"
 * convention `parseTabStopsAttr`/`colspan`/`rowspan` already follow. Falls
 * back to the standard `width`/`height` HTML attributes (px, per the HTML
 * spec) for a foreign data: URI image (e.g. one embedded by mammoth's docx
 * conversion) that only carries those. With neither, falls back to a fixed
 * placeholder size — there's no page geometry available here to clamp
 * against (unlike `loadImageAttrs` in main.ts, which sizes a freshly
 * inserted image against the live page's content box), and this is
 * inherently a rare edge case (a data: URI image with literally no size
 * hint anywhere). naturalWidthPx/naturalHeightPx are derived from the
 * resolved point size rather than actually decoded — schema.ts documents
 * they're "not read by layout itself", kept only for a future resize
 * feature's aspect-ratio math, so an approximation here is harmless and
 * keeps this parse fully synchronous (needed since `parseHtmlToSlice` is
 * also used by the synchronous paste path).
 */
function parseImageElement(el: Element): PMNode | null {
  const src = el.getAttribute("src");
  if (!src) return null;
  const mimeMatch = /^data:([^;,]+)[;,]/.exec(src);
  const mimeType = mimeMatch && mimeMatch[1] === "image/jpeg" ? "image/jpeg" : "image/png";
  const dataWidthPt = Number(el.getAttribute("data-width-pt"));
  const dataHeightPt = Number(el.getAttribute("data-height-pt"));
  const widthAttr = Number(el.getAttribute("width"));
  const heightAttr = Number(el.getAttribute("height"));
  const widthPt =
    Number.isFinite(dataWidthPt) && dataWidthPt > 0
      ? dataWidthPt
      : Number.isFinite(widthAttr) && widthAttr > 0
        ? widthAttr / PX_PER_PT
        : 200;
  const heightPt =
    Number.isFinite(dataHeightPt) && dataHeightPt > 0
      ? dataHeightPt
      : Number.isFinite(heightAttr) && heightAttr > 0
        ? heightAttr / PX_PER_PT
        : 150;
  return schema.node("image", {
    src,
    mimeType,
    widthPt,
    heightPt,
    naturalWidthPx: Math.round(widthPt * PX_PER_PT),
    naturalHeightPx: Math.round(heightPt * PX_PER_PT),
  });
}

/**
 * A list_item's content is `"paragraph block*"`: its leading paragraph
 * (own text, e.g. `<li>text<ul>...` or `<li><p>text</p>...`) followed by
 * either further trailing paragraphs or a nested bullet_list/ordered_list.
 * Reuses `walkHtml` on the `<li>` itself — it already knows how to break
 * out nested `<ul>/<ol>` as their own "list" blocks (same recursion that
 * handles a top-level list), so this just re-shapes that generic result
 * into the schema's specific child ordering, inserting an empty leading
 * paragraph if the item has no direct text (e.g. `<li><ul>...</ul></li>`).
 */
function parseListItemElement(liEl: Element): PMNode {
  const children: PMNode[] = [];
  for (const block of walkHtml(liEl)) {
    if (block.kind === "paragraph") children.push(runsToParagraphNode(block.runs, block));
    else if (block.kind === "list") {
      const listNode = parseListElement(block.el);
      if (listNode) children.push(listNode);
    }
  }
  if (children.length === 0 || children[0]!.type !== schema.nodes["paragraph"]) {
    children.unshift(schema.node("paragraph"));
  }
  return schema.node("list_item", null, children);
}

/** No nested-in-cell or malformed (missing `<li>`) handling beyond simply skipping non-`<li>` children — mirrors `parseTableElement`'s "degrade, don't crash" stance for foreign markup. */
function parseListElement(listEl: Element): PMNode | null {
  const itemEls = Array.from(listEl.children).filter((c) => c.tagName === "LI");
  if (itemEls.length === 0) return null;
  const items = itemEls.map(parseListItemElement);
  if (listEl.tagName !== "OL") return schema.node("bullet_list", null, items);
  // The standard HTML `<ol start="N">` attribute — what serializeList above
  // emits, what a browser's own "Copy" of a custom-numbered list produces,
  // and what odtImport.ts's own listToHtml emits from ODF's `text:start-value`.
  const startRaw = Number(listEl.getAttribute("start"));
  const order = Number.isFinite(startRaw) && startRaw >= 1 ? Math.floor(startRaw) : 1;
  return schema.node("ordered_list", { order }, items);
}

function runsToTextNodes(runs: HtmlRun[]): PMNode[] {
  return runs
    .filter((r) => r.text.length > 0)
    .map((r) => {
      const marks: Mark[] = [];
      if (r.strong) marks.push(schema.marks["strong"]!.create());
      if (r.em) marks.push(schema.marks["em"]!.create());
      if (r.underline) marks.push(schema.marks["underline"]!.create());
      if (r.strike) marks.push(schema.marks["strike"]!.create());
      if (r.fontSize !== null) marks.push(schema.marks["fontSize"]!.create({ size: r.fontSize }));
      if (r.color !== null) marks.push(schema.marks["color"]!.create({ color: r.color }));
      if (r.fontFamily !== null) marks.push(schema.marks["fontFamily"]!.create({ family: r.fontFamily }));
      if (r.script === "super") marks.push(schema.marks["superscript"]!.create());
      if (r.script === "sub") marks.push(schema.marks["subscript"]!.create());
      if (r.caps === "all") marks.push(schema.marks["allCaps"]!.create());
      if (r.caps === "small") marks.push(schema.marks["smallCaps"]!.create());
      return schema.text(r.text, marks);
    });
}

const DEFAULT_BLOCK_LAYOUT: BlockLayout = { align: "left", indentLeft: 0, indentFirstLine: 0, indentRight: 0, tabStops: [] };

/** Table cells and list items only ever hold plain paragraphs (their content models don't include heading) — any heading level walkHtml assigned in that context is deliberately dropped. */
function runsToParagraphNode(runs: HtmlRun[], layout: BlockLayout = DEFAULT_BLOCK_LAYOUT): PMNode {
  return schema.node("paragraph", layout, runsToTextNodes(runs));
}

/** Top-level (or nested-list-item-leading-text) content: a heading level > 0 produces a real `heading` node instead of a `paragraph`, so pasted `<h1>`-`<h6>` text keeps its level. */
function runsToBlockNode(runs: HtmlRun[], headingLevel: number, layout: BlockLayout = DEFAULT_BLOCK_LAYOUT): PMNode {
  const children = runsToTextNodes(runs);
  if (headingLevel > 0) return schema.node("heading", { level: headingLevel, ...layout }, children);
  return schema.node("paragraph", layout, children);
}

/**
 * Only a plain paragraph boundary should be "open" (merge with whatever
 * surrounds the paste point, e.g. inserting mid-sentence without splitting
 * it into a new block) — a table, list, or heading is already a complete,
 * closed structure, and marking that boundary open too risks ProseMirror's
 * replace-fitting silently unwrapping it into the surrounding textblock
 * instead of keeping it a distinct block. Concretely verified for both:
 * marking a list boundary open let a select-all paste-over-itself on a
 * document that's nothing but one list leave a stray leading empty
 * paragraph before the re-inserted list; marking a heading boundary open
 * let a pasted `<h2>` at a caret inside existing paragraph text get its
 * text silently merged into that paragraph, losing its heading-ness
 * entirely instead of becoming its own heading block.
 */
function isMergeableBoundary(node: PMNode): boolean {
  return node.type === schema.nodes["paragraph"];
}

/** Returns null when the HTML contains no usable text (e.g. an empty clipboard payload). */
export function parseHtmlToSlice(html: string): Slice | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks = walkHtml(doc.body);
  const nodes = blocks
    .map((b) => {
      if (b.kind === "table") return parseTableElement(b.el);
      if (b.kind === "list") return parseListElement(b.el);
      if (b.kind === "hr") return schema.node("horizontal_rule");
      if (b.kind === "pagebreak") return schema.node("page_break");
      if (b.kind === "image") return parseImageElement(b.el);
      return runsToBlockNode(b.runs, b.headingLevel, b);
    })
    .filter((n): n is PMNode => n !== null);
  if (nodes.length === 0) return null;
  const openStart = isMergeableBoundary(nodes[0]!) ? 1 : 0;
  const openEnd = isMergeableBoundary(nodes[nodes.length - 1]!) ? 1 : 0;
  return new Slice(Fragment.from(nodes), openStart, openEnd);
}

/**
 * Same HTML-to-doc-nodes walk as `parseHtmlToSlice`, minus the Slice
 * wrapper — used for whole-document import (docx-via-mammoth) rather than
 * paste-into-a-selection, where openStart/openEnd boundary-merging has no
 * meaning (there's no surrounding document to merge into). A Slice's
 * `content` is the same fully-formed top-level nodes regardless of its
 * openStart/openEnd, so this just re-flattens that Fragment into an array.
 */
export function parseHtmlToNodes(html: string): PMNode[] {
  const slice = parseHtmlToSlice(html);
  const nodes: PMNode[] = [];
  slice?.content.forEach((n) => nodes.push(n));
  return nodes;
}

export function parsePlainTextToSlice(text: string, marks: readonly Mark[]): Slice {
  const nodes = text
    .split(/\r\n|\r|\n/)
    .map((line) => schema.node("paragraph", null, line ? [schema.text(line, marks.length ? marks : undefined)] : []));
  return new Slice(Fragment.from(nodes), 1, 1);
}
