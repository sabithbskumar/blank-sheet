import type { Node as PMNode } from "prosemirror-model";
import { buildInlineStyleAttr, renderTextNode as renderHtmlRunForMarkdown, serializeTable } from "./clipboard.js";
import { schema } from "./schema.js";

const PX_PER_PT = 4 / 3;

/**
 * Escapes CommonMark-significant characters in raw run text — backslash,
 * backtick, asterisk, underscore, tilde, square brackets, and `<` (which
 * would otherwise risk being parsed as the start of a raw HTML tag). Applied
 * per text-node (before any mark-wrapping below), same "escape then wrap"
 * order `renderTextNode`'s HTML-entity escaping uses. Blanket-escapes even
 * mid-word (e.g. "well_known" becomes "well\_known") rather than trying to
 * detect whether a given underscore/asterisk would actually be read as
 * emphasis — noisier output, but correct on every input, matching this
 * app's general "round-trip fidelity over cosmetic minimalism" stance (see
 * the small-caps/all-caps CSS-property workaround in clipboard.ts).
 */
function escapeMarkdownText(text: string): string {
  return text.replace(/[\\`*_~[\]<]/g, (m) => "\\" + m);
}

/**
 * A paragraph's fully-assembled inline markdown text, if it happens to start
 * with `#`, `-`, `+`, or a `N.` ordered-marker pattern, would be misread as
 * a heading/list marker on re-import — escaping the leading character keeps
 * it as plain text. Only applied once, to the whole rendered line (not
 * per-run), since only the very first character of the line matters for
 * CommonMark block-start detection.
 */
function escapeMarkdownLineStart(text: string): string {
  return text.replace(/^[#\-+]/, "\\$&").replace(/^(\d+)\.(\s)/, "$1\\.$2");
}

/**
 * Wraps `text` in a markdown emphasis marker (`**`, `*`, or `~~`), hoisting
 * any leading/trailing whitespace OUTSIDE the delimiters first — CommonMark
 * requires a left/right-flanking delimiter run to sit directly against
 * non-whitespace content, so `** bold**` (a space right after the opening
 * `**`) silently fails to parse as emphasis at all. A bold/italic run
 * including its own trailing space (e.g. selecting "word " before pressing
 * Ctrl+B) is common enough that this isn't an edge case worth leaving
 * broken.
 */
function wrapMarkdownEmphasis(text: string, marker: string): string {
  const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(text)!;
  const [, lead, core, trail] = match as unknown as [string, string, string, string];
  if (!core) return text;
  return `${lead}${marker}${core}${marker}${trail}`;
}

/**
 * Renders one text node as markdown: native syntax for bold/italic/strike
 * (`**`/`*`/`~~`), raw inline HTML for underline/superscript/subscript/the
 * aggregated font-size-color-family-caps span — CommonMark has no native
 * syntax for any of those, but recognizes (and passes through unchanged) a
 * raw HTML tag appearing INLINE within an otherwise-markdown-syntax line,
 * distinct from a raw HTML BLOCK (see `blockLayoutHtml` below for why that
 * distinction matters). `buildInlineStyleAttr` is the exact same helper
 * `renderTextNode` in clipboard.ts uses for its own HTML-only rendering, so
 * the two stay in sync for free.
 */
function renderMarkdownRun(node: PMNode): string {
  let text = escapeMarkdownText(node.text ?? "");
  if (!text) return "";
  if (schema.marks["underline"]!.isInSet(node.marks)) text = `<u>${text}</u>`;
  if (schema.marks["superscript"]!.isInSet(node.marks)) text = `<sup>${text}</sup>`;
  if (schema.marks["subscript"]!.isInSet(node.marks)) text = `<sub>${text}</sub>`;
  const styleAttr = buildInlineStyleAttr(node);
  if (styleAttr) text = `<span style="${styleAttr}">${text}</span>`;
  if (schema.marks["strike"]!.isInSet(node.marks)) text = wrapMarkdownEmphasis(text, "~~");
  if (schema.marks["em"]!.isInSet(node.marks)) text = wrapMarkdownEmphasis(text, "*");
  if (schema.marks["strong"]!.isInSet(node.marks)) text = wrapMarkdownEmphasis(text, "**");
  return text;
}

/** Same style-attribute shape odtImport.ts's `paragraphToHtml` and clipboard.ts's `alignStyleAttr`/`parseStylePt`/`parseTabStopsAttr` already read/write — reused here as a raw HTML block wrapper rather than a new vocabulary. */
function blockLayoutAttrs(node: PMNode): string {
  const align = node.attrs["align"] as string;
  const indentLeft = node.attrs["indentLeft"] as number;
  const indentRight = node.attrs["indentRight"] as number;
  const indentFirstLine = node.attrs["indentFirstLine"] as number;
  const tabStops = node.attrs["tabStops"] as number[];
  const styleParts: string[] = [];
  if (align !== "left") styleParts.push(`text-align:${align}`);
  if (indentLeft !== 0) styleParts.push(`margin-left:${indentLeft}pt`);
  if (indentRight !== 0) styleParts.push(`margin-right:${indentRight}pt`);
  if (indentFirstLine !== 0) styleParts.push(`text-indent:${indentFirstLine}pt`);
  const styleAttr = styleParts.length > 0 ? ` style="${styleParts.join(";")}"` : "";
  const tabStopsAttr = tabStops.length > 0 ? ` data-tab-stops="${tabStops.join(",")}"` : "";
  return `${styleAttr}${tabStopsAttr}`;
}

function hasNonDefaultLayout(node: PMNode): boolean {
  return (
    node.attrs["align"] !== "left" ||
    node.attrs["indentLeft"] !== 0 ||
    node.attrs["indentRight"] !== 0 ||
    node.attrs["indentFirstLine"] !== 0 ||
    (node.attrs["tabStops"] as number[]).length > 0
  );
}

/**
 * A paragraph/heading with non-default align/indent/tab-stops has no native
 * markdown syntax to carry that in, so it's emitted as a raw HTML block
 * (`<p style="...">`/`<h# style="...">`) instead — the exact same shape
 * odtImport.ts's `paragraphToHtml` produces. Unlike an inline raw HTML tag
 * (see `renderMarkdownRun`), a `<p>`/`<h1>`-`<h6>` tag starting a line is one
 * of CommonMark's own HTML-block tag names: everything up to the next blank
 * line is taken as literal HTML, NOT reprocessed as markdown — so the runs
 * inside MUST use `renderTextNode`'s pure-HTML rendering (imported as
 * `renderHtmlRun` below), not `renderMarkdownRun`'s markdown-syntax one,
 * or `**`/`*`/`~~` inside would come through as literal asterisks.
 */
function paragraphOrHeadingToMarkdown(node: PMNode, headingLevel: number, renderHtmlRun: (n: PMNode) => string): string {
  if (hasNonDefaultLayout(node)) {
    let inner = "";
    node.forEach((child) => {
      if (child.isText) inner += renderHtmlRun(child);
    });
    const attrs = blockLayoutAttrs(node);
    const tag = headingLevel > 0 ? `h${headingLevel}` : "p";
    return `<${tag}${attrs}>${inner}</${tag}>`;
  }
  let inner = "";
  node.forEach((child) => {
    if (child.isText) inner += renderMarkdownRun(child);
  });
  if (!inner) return "";
  inner = escapeMarkdownLineStart(inner);
  return headingLevel > 0 ? `${"#".repeat(headingLevel)} ${inner}` : inner;
}

/**
 * A list_item's own text lives in its always-first leading paragraph;
 * further trailing paragraphs (rare — see clipboard.ts's own
 * `serializeListItem` comment) are appended with a literal `<br>`, the same
 * convention that HTML export already uses for the identical shape, rather
 * than attempting CommonMark's own indented-continuation-paragraph syntax
 * for what the app's own UI never actually produces.
 */
function listItemToMarkdown(item: PMNode, marker: string): string {
  let text = "";
  let sawFirstParagraph = false;
  let nested = "";
  item.forEach((child) => {
    if (child.type === schema.nodes["paragraph"]) {
      let t = "";
      child.forEach((c) => {
        if (c.isText) t += renderMarkdownRun(c);
      });
      if (!sawFirstParagraph) {
        text = t;
        sawFirstParagraph = true;
      } else {
        text += text ? `<br>${t}` : t;
      }
    } else if (child.type === schema.nodes["bullet_list"]) {
      nested = listToMarkdown(child, false);
    } else if (child.type === schema.nodes["ordered_list"]) {
      nested = listToMarkdown(child, true);
    }
  });
  const contIndent = " ".repeat(marker.length + 1);
  const lines = [`${marker} ${text}`];
  if (nested) lines.push(...nested.split("\n").map((l) => `${contIndent}${l}`));
  return lines.join("\n");
}

/**
 * Nested nesting depth is handled purely by recursion — each level's own
 * `listItemToMarkdown` call indents whatever its nested list returns by
 * exactly one `contIndent`, so no explicit depth parameter is needed; the
 * cumulative indentation falls out of the recursive prefixing itself.
 */
function listToMarkdown(list: PMNode, ordered: boolean): string {
  const lines: string[] = [];
  let n = 1;
  list.forEach((item) => {
    const marker = ordered ? `${n++}.` : "-";
    lines.push(listItemToMarkdown(item, marker));
  });
  return lines.join("\n");
}

/**
 * Round-trips as `data-width-pt`/`data-height-pt` (this app's own already-
 * computed, already-clamped display size, read back verbatim by
 * `parseImageElement` in clipboard.ts) alongside standard `width`/`height`
 * px attributes so a foreign markdown renderer (GitHub, a plain-text
 * viewer's HTML passthrough) still displays a sensibly-sized image, not just
 * this app's own reimport path.
 */
function imageToMarkdown(node: PMNode): string {
  const src = node.attrs["src"] as string;
  const widthPt = node.attrs["widthPt"] as number;
  const heightPt = node.attrs["heightPt"] as number;
  const widthPx = Math.round(widthPt * PX_PER_PT);
  const heightPx = Math.round(heightPt * PX_PER_PT);
  return `<img src="${src}" width="${widthPx}" height="${heightPx}" data-width-pt="${widthPt}" data-height-pt="${heightPt}">`;
}

/**
 * Whole-document markdown export — mirrors `serializeDocToHtml`'s "own
 * top-level node walk" shape but emits CommonMark/GFM-flavored text instead
 * of an HTML document. Per the project's "rich fidelity via embedded HTML"
 * choice (see docs/DECISIONS.md), constructs with no native markdown syntax
 * (underline/superscript/subscript/color/font/caps, paragraph alignment and
 * indentation, page breaks, table cell merges) fall back to raw inline or
 * block HTML rather than being silently dropped — the same lossy-but-
 * best-effort stance this app's docx/odt import already takes, just in the
 * opposite direction. A table is ALWAYS emitted as a raw HTML `<table>`
 * (reusing `serializeTable` from clipboard.ts unchanged) rather than a GFM
 * pipe table: this schema has no header-row concept at all (no row is ever
 * marked as a header), and GFM's pipe-table syntax mandates exactly one
 * header row followed by a delimiter row — forcing the first row into that
 * role would misrepresent a plain data table as having header semantics it
 * doesn't have, and would also have no way to carry colspan/rowspan at all.
 */
export function serializeDocToMarkdown(doc: PMNode): string {
  const parts: string[] = [];
  doc.forEach((node) => {
    if (node.type === schema.nodes["paragraph"]) {
      const md = paragraphOrHeadingToMarkdown(node, 0, renderHtmlRunForMarkdown);
      if (md) parts.push(md);
    } else if (node.type === schema.nodes["heading"]) {
      const md = paragraphOrHeadingToMarkdown(node, node.attrs["level"] as number, renderHtmlRunForMarkdown);
      if (md) parts.push(md);
    } else if (node.type === schema.nodes["bullet_list"]) {
      parts.push(listToMarkdown(node, false));
    } else if (node.type === schema.nodes["ordered_list"]) {
      parts.push(listToMarkdown(node, true));
    } else if (node.type === schema.nodes["table"]) {
      parts.push(serializeTable(node));
    } else if (node.type === schema.nodes["horizontal_rule"]) {
      parts.push("---");
    } else if (node.type === schema.nodes["page_break"]) {
      // Same `page-break-before:always` convention clipboard.ts's own HTML
      // export/import already share with Word/Google Docs' own HTML output.
      parts.push('<div style="page-break-before:always"></div>');
    } else if (node.type === schema.nodes["image"]) {
      parts.push(imageToMarkdown(node));
    }
  });
  return parts.join("\n\n") + "\n";
}
