import { Fragment, Slice, type Mark, type Node as PMNode } from "prosemirror-model";
import type { EditorState } from "prosemirror-state";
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
    }
  });
  flushInline();
  return paragraphs.join("");
}

export function writeClipboard(clipboardData: DataTransfer, state: EditorState): void {
  const { from, to } = state.selection;
  const slice = state.doc.slice(from, to);
  clipboardData.setData("text/plain", state.doc.textBetween(from, to, "\n\n", "\n"));
  clipboardData.setData("text/html", serializeSliceToHtml(slice));
}

interface HtmlRun {
  text: string;
  strong: boolean;
  em: boolean;
}

/**
 * Walks a detached (never-attached-to-the-page) parsed HTML document into
 * paragraphs of styled text runs. Block tags and <br> mark paragraph
 * breaks; strong/em-ish tags mark inline style, inherited down the subtree.
 * Anything else (a, span, table, ul, img, ...) is dropped as a tag but its
 * text content is kept by default recursion — no special-casing needed and
 * nothing ever throws on unrecognized markup.
 */
function walkHtml(root: Node): HtmlRun[][] {
  const paragraphs: HtmlRun[][] = [[]];
  const current = (): HtmlRun[] => paragraphs[paragraphs.length - 1]!;
  const breakParagraph = (): void => {
    if (current().length) paragraphs.push([]);
  };

  function visit(node: Node, strong: boolean, em: boolean, depth: number): void {
    if (depth > MAX_HTML_DEPTH) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? "";
      if (text) current().push({ text, strong, em });
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (HTML_SKIP_TAGS.has(el.tagName)) return;
    if (el.tagName === "BR") {
      breakParagraph();
      return;
    }
    const nextStrong = strong || el.tagName === "STRONG" || el.tagName === "B";
    const nextEm = em || el.tagName === "EM" || el.tagName === "I";
    const isBlock = HTML_BLOCK_TAGS.has(el.tagName);
    for (const child of Array.from(el.childNodes)) visit(child, nextStrong, nextEm, depth + 1);
    if (isBlock) breakParagraph();
  }

  for (const child of Array.from(root.childNodes)) visit(child, false, false, 0);
  return paragraphs.filter((p, i) => p.length > 0 || i === 0);
}

function runsToParagraphNode(runs: HtmlRun[]): PMNode {
  const children = runs
    .filter((r) => r.text.length > 0)
    .map((r) => {
      const marks: Mark[] = [];
      if (r.strong) marks.push(schema.marks["strong"]!.create());
      if (r.em) marks.push(schema.marks["em"]!.create());
      return schema.text(r.text, marks);
    });
  return schema.node("paragraph", null, children);
}

/** Returns null when the HTML contains no usable text (e.g. an empty clipboard payload). */
export function parseHtmlToSlice(html: string): Slice | null {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const paragraphs = walkHtml(doc.body);
  const nodes = paragraphs.map(runsToParagraphNode);
  if (nodes.length === 0) return null;
  return new Slice(Fragment.from(nodes), 1, 1);
}

export function parsePlainTextToSlice(text: string, marks: readonly Mark[]): Slice {
  const nodes = text
    .split(/\r\n|\r|\n/)
    .map((line) => schema.node("paragraph", null, line ? [schema.text(line, marks.length ? marks : undefined)] : []));
  return new Slice(Fragment.from(nodes), 1, 1);
}
