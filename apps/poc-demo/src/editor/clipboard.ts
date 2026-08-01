import { Fragment, Slice, type Mark, type Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
import { CellSelection, cellSelectionPlainText } from "./cellSelection.js";
import { schema } from "./schema.js";

const MAX_HTML_DEPTH = 50;

const HTML_SKIP_TAGS = new Set(["SCRIPT", "STYLE", "HEAD", "META", "LINK", "NOSCRIPT", "TEMPLATE", "TITLE"]);
const HTML_BLOCK_TAGS = new Set(["P", "DIV", "LI", "TR", "H1", "H2", "H3", "H4", "H5", "H6", "BLOCKQUOTE"]);

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function renderTextNode(node: PMNode): string {
  let text = escapeHtml(node.text ?? "");
  if (schema.marks["strong"]!.isInSet(node.marks)) text = `<strong>${text}</strong>`;
  if (schema.marks["em"]!.isInSet(node.marks)) text = `<em>${text}</em>`;
  const fontSizeMark = schema.marks["fontSize"]!.isInSet(node.marks);
  if (fontSizeMark) text = `<span style="font-size:${fontSizeMark.attrs["size"] as number}pt">${text}</span>`;
  return text;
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
      paragraphs.push(`<p>${inner}</p>`);
    } else if (node.type === schema.nodes["heading"]) {
      flushInline();
      let inner = "";
      node.content.forEach((child) => {
        if (child.isText) inner += renderTextNode(child);
      });
      const level = node.attrs["level"] as number;
      paragraphs.push(`<h${level}>${inner}</h${level}>`);
    } else if (node.type === schema.nodes["table"]) {
      flushInline();
      paragraphs.push(serializeTable(node));
    }
  });
  flushInline();
  return paragraphs.join("");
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
  return `<td>${inner}</td>`;
}

function serializeTable(table: PMNode): string {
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
  clipboardData.setData("text/html", serializeSliceToHtml(slice));
}

interface HtmlRun {
  text: string;
  strong: boolean;
  em: boolean;
  fontSize: number | null;
}

/** Extracts `font-size:Npt` from an element's inline `style` attribute — the shape `renderTextNode`'s own `<span style="font-size:Npt">` emits, and what most modern clipboard sources (Google Docs included) already produce for size. */
function parseFontSizePt(el: Element): number | null {
  const style = el.getAttribute("style");
  if (!style) return null;
  const match = /font-size:\s*([\d.]+)pt/i.exec(style);
  return match ? Number(match[1]) : null;
}

type HtmlBlock = { kind: "paragraph"; runs: HtmlRun[] } | { kind: "table"; el: Element };

/**
 * Walks a detached (never-attached-to-the-page) parsed HTML document into a
 * top-level sequence of paragraphs (styled text runs) and tables. Block tags
 * and <br> mark paragraph breaks; strong/em-ish tags mark inline style,
 * inherited down the subtree. A <table> is captured whole (not recursed
 * into by the generic text walk — its rows/cells get their own dedicated
 * parse in `parseTableElement`, keeping cell boundaries intact instead of
 * flattening all its text into one paragraph). Anything else (a, span, ul,
 * img, ...) is dropped as a tag but its text content is kept by default
 * recursion — no special-casing needed and nothing ever throws on
 * unrecognized markup.
 */
function walkHtml(root: Node): HtmlBlock[] {
  const blocks: HtmlBlock[] = [{ kind: "paragraph", runs: [] }];
  const currentRuns = (): HtmlRun[] | null => {
    const last = blocks[blocks.length - 1]!;
    return last.kind === "paragraph" ? last.runs : null;
  };
  const breakParagraph = (): void => {
    const last = blocks[blocks.length - 1];
    if (last?.kind === "paragraph" && last.runs.length > 0) blocks.push({ kind: "paragraph", runs: [] });
  };

  function visit(node: Node, strong: boolean, em: boolean, fontSize: number | null, depth: number): void {
    if (depth > MAX_HTML_DEPTH) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      const runs = currentRuns();
      if (text && runs) runs.push({ text, strong, em, fontSize });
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
      blocks.push({ kind: "paragraph", runs: [] });
      return;
    }
    const nextStrong = strong || el.tagName === "STRONG" || el.tagName === "B";
    const nextEm = em || el.tagName === "EM" || el.tagName === "I";
    // Latest-wins (not OR'd like strong/em): a nested element's own explicit
    // size overrides an ancestor's, matching real CSS font-size inheritance.
    const nextFontSize = parseFontSizePt(el) ?? fontSize;
    const isBlock = HTML_BLOCK_TAGS.has(el.tagName);
    for (const child of Array.from(el.childNodes)) visit(child, nextStrong, nextEm, nextFontSize, depth + 1);
    if (isBlock) breakParagraph();
  }

  for (const child of Array.from(root.childNodes)) visit(child, false, false, null, 0);
  return blocks.filter((b, i) => b.kind === "table" || b.runs.length > 0 || i === 0);
}

/** A cell's content is parsed the same way as top-level HTML, minus any (unsupported) nested table — table_cell's content model is "paragraph+" only. */
function parseTableCell(cellEl: Element): PMNode {
  const paragraphBlocks = walkHtml(cellEl).filter((b): b is { kind: "paragraph"; runs: HtmlRun[] } => b.kind === "paragraph" && b.runs.length > 0);
  const content = paragraphBlocks.length > 0 ? paragraphBlocks.map((b) => runsToParagraphNode(b.runs)) : [schema.node("paragraph")];
  return schema.node("table_cell", null, content);
}

/** No colspan/rowspan/thead-vs-tbody handling — foreign tables using them degrade to a ragged (but non-crashing) grid, which is out of scope for this pass. */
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

function runsToParagraphNode(runs: HtmlRun[]): PMNode {
  const children = runs
    .filter((r) => r.text.length > 0)
    .map((r) => {
      const marks: Mark[] = [];
      if (r.strong) marks.push(schema.marks["strong"]!.create());
      if (r.em) marks.push(schema.marks["em"]!.create());
      if (r.fontSize !== null) marks.push(schema.marks["fontSize"]!.create({ size: r.fontSize }));
      return schema.text(r.text, marks);
    });
  return schema.node("paragraph", null, children);
}

/** Returns null when the HTML contains no usable text (e.g. an empty clipboard payload). */
export function parseHtmlToSlice(html: string): Slice | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const blocks = walkHtml(doc.body);
  const nodes = blocks
    .map((b) => (b.kind === "table" ? parseTableElement(b.el) : runsToParagraphNode(b.runs)))
    .filter((n): n is PMNode => n !== null);
  if (nodes.length === 0) return null;
  return new Slice(Fragment.from(nodes), 1, 1);
}

export function parsePlainTextToSlice(text: string, marks: readonly Mark[]): Slice {
  const nodes = text
    .split(/\r\n|\r|\n/)
    .map((line) => schema.node("paragraph", null, line ? [schema.text(line, marks.length ? marks : undefined)] : []));
  return new Slice(Fragment.from(nodes), 1, 1);
}
