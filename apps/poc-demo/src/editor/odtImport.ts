import JSZip from "jszip";

const OFFICE_NS = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const STYLE_NS = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
const TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const FO_NS = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0";

type ScriptValue = "normal" | "super" | "sub";
type TextAlign = "left" | "center" | "right" | "justify";
/** Mirrors clipboard.ts's own CapsValue — allCaps/smallCaps are mutually exclusive at the schema level, so one three-way value here (not two independent booleans) makes both-at-once structurally impossible. */
type CapsValue = "normal" | "all" | "small";

interface TextProps {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  script: ScriptValue;
  fontSizePt: number | null;
  color: string | null;
  caps: CapsValue;
}

const EMPTY_PROPS: TextProps = {
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  script: "normal",
  fontSizePt: null,
  color: null,
  caps: "normal",
};

interface StyleDef {
  parentName: string | null;
  displayName: string | null;
  outlineLevel: number | null;
  props: Partial<TextProps>;
  align: TextAlign | null;
}

function attr(el: Element, ns: string, local: string): string | null {
  return el.getAttributeNS(ns, local);
}

function children(el: Element, ns: string, local: string): Element[] {
  return Array.from(el.children).filter((c) => c.namespaceURI === ns && c.localName === local);
}

/**
 * ODF splits a run's formatting across a `style:style`'s own
 * `style:text-properties` (which may only set some fields, e.g. a heading
 * style setting just font-weight+font-size) and whatever `style:parent-style-name`
 * points to, recursively — same "nearest explicit value wins, otherwise
 * inherit" resolution CSS does. Returns a PARTIAL props object (only fields
 * some style in the chain actually set) rather than a fully-defaulted one,
 * so the caller can layer it onto DOM-nesting-inherited props (e.g. a
 * `text:span` overriding just italic inside an already-bold paragraph)
 * without an unset field here wrongly clobbering an inherited true/non-null
 * value with false/null.
 */
function parseTextProps(styleEl: Element): Partial<TextProps> {
  const tp = children(styleEl, STYLE_NS, "text-properties")[0];
  if (!tp) return {};
  const props: Partial<TextProps> = {};
  const weight = attr(tp, FO_NS, "font-weight");
  if (weight) props.bold = weight === "bold";
  const fontStyle = attr(tp, FO_NS, "font-style");
  if (fontStyle) props.italic = fontStyle === "italic";
  const underline = attr(tp, STYLE_NS, "text-underline-style");
  if (underline) props.underline = underline !== "none";
  const strike = attr(tp, STYLE_NS, "text-line-through-style");
  if (strike) props.strike = strike !== "none";
  const position = attr(tp, STYLE_NS, "text-position");
  if (position) props.script = /^super/.test(position) ? "super" : /^sub/.test(position) ? "sub" : "normal";
  const fontSize = attr(tp, FO_NS, "font-size");
  if (fontSize) {
    const m = /^([\d.]+)pt$/.exec(fontSize);
    if (m) props.fontSizePt = Number(m[1]);
  }
  const color = attr(tp, FO_NS, "color");
  if (color && /^#[0-9a-fA-F]{6}$/.test(color)) props.color = color.toLowerCase();
  // Confirmed via a real LibreOffice-generated .odt: ODF uses these exact
  // property names/values (fo:text-transform="uppercase",
  // fo:font-variant="small-caps") — same CSS property names odtImport.ts's
  // own HTML output and clipboard.ts's parser already share.
  const textTransform = attr(tp, FO_NS, "text-transform");
  const fontVariant = attr(tp, FO_NS, "font-variant");
  if (textTransform === "uppercase") props.caps = "all";
  else if (fontVariant === "small-caps") props.caps = "small";
  return props;
}

/**
 * ODF's `fo:text-align` (on `style:paragraph-properties`, a sibling of the
 * `style:text-properties` `parseTextProps` reads) uses the CSS
 * writing-mode-relative "start"/"end" alongside plain "center"/"justify" —
 * mapped here to physical left/right since this app has no
 * right-to-left/vertical writing-mode concept anywhere else either.
 */
function parseParagraphAlign(styleEl: Element): TextAlign | null {
  const pp = children(styleEl, STYLE_NS, "paragraph-properties")[0];
  if (!pp) return null;
  const raw = attr(pp, FO_NS, "text-align");
  if (raw === "start") return "left";
  if (raw === "end") return "right";
  if (raw === "center" || raw === "justify" || raw === "left" || raw === "right") return raw;
  return null;
}

function indexStyles(doc: Document, into: Map<string, StyleDef>): void {
  for (const el of Array.from(doc.getElementsByTagNameNS(STYLE_NS, "style"))) {
    const name = attr(el, STYLE_NS, "name");
    if (!name) continue;
    const outlineLevelRaw = attr(el, STYLE_NS, "default-outline-level");
    into.set(name, {
      parentName: attr(el, STYLE_NS, "parent-style-name"),
      displayName: attr(el, STYLE_NS, "display-name"),
      outlineLevel: outlineLevelRaw ? Number(outlineLevelRaw) : null,
      props: parseTextProps(el),
      align: parseParagraphAlign(el),
    });
  }
}

/** `text:list-style`'s own level-1 entry determines bullet vs. number for the whole list — real documents essentially never mix within one list-style, so this doesn't track per-level type. */
function indexListStyles(doc: Document, into: Map<string, "ordered" | "bullet">): void {
  for (const el of Array.from(doc.getElementsByTagNameNS(TEXT_NS, "list-style"))) {
    const name = attr(el, STYLE_NS, "name");
    if (!name) continue;
    const hasNumberLevel = Array.from(el.children).some((c) => c.namespaceURI === TEXT_NS && c.localName === "list-level-style-number");
    into.set(name, hasNumberLevel ? "ordered" : "bullet");
  }
}

const MAX_STYLE_DEPTH = 20;

function resolveStylePartial(styleName: string | null, styles: Map<string, StyleDef>): Partial<TextProps> {
  const chain: StyleDef[] = [];
  let name = styleName;
  let depth = 0;
  while (name && depth < MAX_STYLE_DEPTH) {
    const def = styles.get(name);
    if (!def) break;
    chain.push(def);
    name = def.parentName;
    depth++;
  }
  const result: Partial<TextProps> = {};
  for (const def of chain.reverse()) Object.assign(result, def.props);
  return result;
}

/**
 * A `text:h` carries its level directly (`text:outline-level`), but a
 * `text:p` produced by round-tripping through some other tool (confirmed
 * against a real LibreOffice-generated .odt from an HTML source) has no
 * `text:h` at all — headings there are plain `text:p` referencing a
 * paragraph style whose `style:parent-style-name` chain terminates at
 * "Heading_20_1" etc (ODF's `_20_` = escaped space). Checks the style's own
 * `style:default-outline-level` first (the native-Writer signal), then
 * falls back to name/display-name pattern matching up the same chain.
 */
function resolveHeadingLevel(styleName: string | null, styles: Map<string, StyleDef>): number {
  let name = styleName;
  let depth = 0;
  while (name && depth < MAX_STYLE_DEPTH) {
    const def = styles.get(name);
    if (!def) return 0;
    if (def.outlineLevel) return Math.min(6, def.outlineLevel);
    const match = /^Heading_20_(\d+)$/.exec(name) ?? (def.displayName ? /^Heading (\d+)$/i.exec(def.displayName) : null);
    if (match) return Math.min(6, Number(match[1]));
    name = def.parentName;
    depth++;
  }
  return 0;
}

/** Same nearest-explicit-wins chain walk as `resolveHeadingLevel`, but for `fo:text-align` — a paragraph style itself may leave it unset and expect a parent style (or ultimately the "left" schema default) to supply it. */
function resolveAlign(styleName: string | null, styles: Map<string, StyleDef>): TextAlign {
  let name = styleName;
  let depth = 0;
  while (name && depth < MAX_STYLE_DEPTH) {
    const def = styles.get(name);
    if (!def) break;
    if (def.align) return def.align;
    name = def.parentName;
    depth++;
  }
  return "left";
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Mirrors clipboard.ts's `renderTextNode` tag/style shape exactly, so the emitted HTML round-trips through the very same `walkHtml` parser docx import already uses. */
function wrapRun(text: string, props: TextProps): string {
  if (!text) return "";
  let out = escapeHtml(text);
  if (props.bold) out = `<strong>${out}</strong>`;
  if (props.italic) out = `<em>${out}</em>`;
  if (props.underline) out = `<u>${out}</u>`;
  if (props.strike) out = `<s>${out}</s>`;
  if (props.script === "super") out = `<sup>${out}</sup>`;
  if (props.script === "sub") out = `<sub>${out}</sub>`;
  const styleParts: string[] = [];
  if (props.fontSizePt !== null) styleParts.push(`font-size:${props.fontSizePt}pt`);
  if (props.color !== null) styleParts.push(`color:${props.color}`);
  if (props.caps === "all") styleParts.push("text-transform:uppercase");
  if (props.caps === "small") styleParts.push("font-variant:small-caps");
  if (styleParts.length > 0) out = `<span style="${styleParts.join(";")}">${out}</span>`;
  return out;
}

function walkInline(el: Element, styles: Map<string, StyleDef>, inherited: TextProps): string {
  let html = "";
  for (const node of Array.from(el.childNodes)) {
    if (node.nodeType === Node.TEXT_NODE) {
      html += wrapRun(node.textContent ?? "", inherited);
      continue;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) continue;
    const child = node as Element;
    if (child.namespaceURI === TEXT_NS && child.localName === "span") {
      const own = resolveStylePartial(attr(child, TEXT_NS, "style-name"), styles);
      html += walkInline(child, styles, { ...inherited, ...own });
    } else if (child.namespaceURI === TEXT_NS && child.localName === "s") {
      const count = Math.max(1, Number(attr(child, TEXT_NS, "c") ?? "1") || 1);
      html += wrapRun(" ".repeat(count), inherited);
    } else if (child.namespaceURI === TEXT_NS && child.localName === "tab") {
      html += wrapRun("\t", inherited);
    } else if (child.namespaceURI === TEXT_NS && child.localName === "line-break") {
      html += "<br>";
    } else {
      // Unrecognized inline element (bookmark, change-tracking marker, ...)
      // — recurse so its text isn't silently dropped, matching the
      // "degrade, don't crash" stance clipboard.ts's own HTML walk takes.
      html += walkInline(child, styles, inherited);
    }
  }
  return html;
}

function paragraphToHtml(el: Element, styles: Map<string, StyleDef>): string {
  const styleName = attr(el, TEXT_NS, "style-name");
  const baseProps: TextProps = { ...EMPTY_PROPS, ...resolveStylePartial(styleName, styles) };
  const inner = walkInline(el, styles, baseProps);
  const level = el.localName === "h" ? Math.min(6, Number(attr(el, TEXT_NS, "outline-level") ?? "1") || 1) : resolveHeadingLevel(styleName, styles);
  // Same "omit for the default" convention clipboard.ts's own alignStyleAttr
  // uses — the vocabulary clipboard.ts's parseTextAlign reads back in.
  const align = resolveAlign(styleName, styles);
  const styleAttr = align !== "left" ? ` style="text-align:${align}"` : "";
  return level > 0 ? `<h${level}${styleAttr}>${inner}</h${level}>` : `<p${styleAttr}>${inner}</p>`;
}

function blockChildToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">): string {
  if (el.localName === "p" || el.localName === "h") return paragraphToHtml(el, styles);
  if (el.localName === "list") return listToHtml(el, styles, listStyles);
  if (el.localName === "table") return tableToHtml(el, styles, listStyles);
  if (el.namespaceURI === TEXT_NS && el.localName === "section") return bodyToHtml(el, styles, listStyles);
  return "";
}

function listItemToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">): string {
  let inner = "";
  for (const child of Array.from(el.children)) inner += blockChildToHtml(child, styles, listStyles);
  return `<li>${inner}</li>`;
}

function listToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">): string {
  const styleName = attr(el, TEXT_NS, "style-name");
  const ordered = styleName !== null && listStyles.get(styleName) === "ordered";
  const tag = ordered ? "ol" : "ul";
  let items = "";
  for (const item of children(el, TEXT_NS, "list-item")) items += listItemToHtml(item, styles, listStyles);
  return `<${tag}>${items}</${tag}>`;
}

function tableToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">): string {
  let rows = "";
  for (const row of children(el, TABLE_NS, "table-row")) {
    let cells = "";
    for (const cell of children(row, TABLE_NS, "table-cell")) {
      const colspan = Math.max(1, Number(attr(cell, TABLE_NS, "number-columns-spanned") ?? "1") || 1);
      const rowspan = Math.max(1, Number(attr(cell, TABLE_NS, "number-rows-spanned") ?? "1") || 1);
      let inner = "";
      for (const child of Array.from(cell.children)) inner += blockChildToHtml(child, styles, listStyles);
      const spanAttrs = `${colspan > 1 ? ` colspan="${colspan}"` : ""}${rowspan > 1 ? ` rowspan="${rowspan}"` : ""}`;
      cells += `<td${spanAttrs}>${inner}</td>`;
    }
    // `table:covered-table-cell` (a merge placeholder under a rowspan/colspan
    // from a previous cell) is deliberately not matched by the `table-cell`
    // filter above, so it contributes no extra <td>.
    rows += `<tr>${cells}</tr>`;
  }
  return `<table>${rows}</table>`;
}

function bodyToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">): string {
  let html = "";
  for (const child of Array.from(el.children)) {
    if (child.namespaceURI !== TEXT_NS && child.namespaceURI !== TABLE_NS) continue;
    html += blockChildToHtml(child, styles, listStyles);
  }
  return html;
}

/**
 * Converts an in-memory .odt (a zip archive — same container format as
 * .docx, just OpenDocument's own XML schema inside) to the same HTML
 * vocabulary clipboard.ts's `walkHtml` already parses for paste and docx
 * import, so ODT import reuses that exact same downstream pipeline
 * (`parseHtmlToNodes`) rather than needing its own doc-node builder. There
 * is no mammoth-equivalent library for ODF, so this hand-rolls the
 * content.xml walk — grounded against a real LibreOffice-generated .odt
 * (`e2e/fixtures/sample.odt`), not a guessed-at shape.
 */
export async function convertOdtToHtml(arrayBuffer: ArrayBuffer): Promise<string> {
  const zip = await JSZip.loadAsync(arrayBuffer);
  const contentXml = await zip.file("content.xml")?.async("string");
  if (!contentXml) throw new Error("Not a valid .odt file (missing content.xml)");
  const stylesXml = await zip.file("styles.xml")?.async("string");

  const parser = new DOMParser();
  const contentDoc = parser.parseFromString(contentXml, "application/xml");
  if (contentDoc.getElementsByTagName("parsererror").length > 0) throw new Error("Couldn't parse content.xml — the .odt file may be corrupt");
  const stylesDoc = stylesXml ? parser.parseFromString(stylesXml, "application/xml") : null;

  const styles = new Map<string, StyleDef>();
  if (stylesDoc) indexStyles(stylesDoc, styles);
  indexStyles(contentDoc, styles);

  const listStyles = new Map<string, "ordered" | "bullet">();
  if (stylesDoc) indexListStyles(stylesDoc, listStyles);
  indexListStyles(contentDoc, listStyles);

  const bodyText = contentDoc.getElementsByTagNameNS(OFFICE_NS, "text")[0];
  if (!bodyText) throw new Error("Not a valid .odt file (missing office:text body)");

  return `<!DOCTYPE html>\n<html>\n<body>\n${bodyToHtml(bodyText, styles, listStyles)}\n</body>\n</html>\n`;
}
