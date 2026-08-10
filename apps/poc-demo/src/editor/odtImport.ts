import JSZip from "jszip";

const OFFICE_NS = "urn:oasis:names:tc:opendocument:xmlns:office:1.0";
const STYLE_NS = "urn:oasis:names:tc:opendocument:xmlns:style:1.0";
const TEXT_NS = "urn:oasis:names:tc:opendocument:xmlns:text:1.0";
const TABLE_NS = "urn:oasis:names:tc:opendocument:xmlns:table:1.0";
const FO_NS = "urn:oasis:names:tc:opendocument:xmlns:xsl-fo-compatible:1.0";
const DRAW_NS = "urn:oasis:names:tc:opendocument:xmlns:drawing:1.0";
const XLINK_NS = "http://www.w3.org/1999/xlink";
const SVG_NS = "urn:oasis:names:tc:opendocument:xmlns:svg-compatible:1.0";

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
  fontFamily: string | null;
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
  fontFamily: null,
  caps: "normal",
};

interface ParagraphIndent {
  left: number | null;
  right: number | null;
  firstLine: number | null;
}

interface StyleDef {
  parentName: string | null;
  displayName: string | null;
  outlineLevel: number | null;
  props: Partial<TextProps>;
  align: TextAlign | null;
  indent: ParagraphIndent;
  tabStops: number[] | null;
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
  // `style:font-name` is a reference into `office:font-face-decls`, but
  // odtExport.ts (this app's own writer) always uses the real family name
  // as the reference id itself, so it can be read back directly here with
  // no font-face-decls lookup needed — same "trust our own prior output"
  // convention parseTabStopsAttr/colspan/rowspan already follow elsewhere.
  const fontName = attr(tp, STYLE_NS, "font-name");
  if (fontName) props.fontFamily = fontName;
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

/**
 * ODF lengths can be authored in any absolute unit (cm/mm/in/pt/pc) — a real
 * docx->odt round trip via `soffice --headless --convert-to odt` emits
 * "1in"/"0.5in" for what originated as `w:ind` twips, confirmed against a
 * generated fixture, not always "pt" the way `parseTextProps`' font-size
 * reader (which only ever sees Writer-authored pt values) assumes. Returns
 * null for anything unparseable (percentages, missing attributes, ...).
 */
function parseLengthPt(raw: string | null): number | null {
  if (!raw) return null;
  const m = /^(-?[\d.]+)(cm|mm|in|pt|pc)$/.exec(raw.trim());
  if (!m) return null;
  const value = Number(m[1]);
  if (!Number.isFinite(value)) return null;
  switch (m[2]) {
    case "pt":
      return value;
    case "in":
      return value * 72;
    case "cm":
      return (value / 2.54) * 72;
    case "mm":
      return (value / 25.4) * 72;
    case "pc":
      return value * 12;
    default:
      return null;
  }
}

/**
 * ODF's `fo:margin-left`/`fo:margin-right`/`fo:text-indent` on
 * `style:paragraph-properties` map onto this app's own
 * indentLeft/indentRight/indentFirstLine with no translation needed:
 * `fo:text-indent` is already a DELTA relative to margin-left (negative for
 * a hanging indent) — the same relationship CSS's own `text-indent` has to
 * `margin-left`, which is why these are emitted below as plain inline
 * `margin-left`/`margin-right`/`text-indent` CSS on the `<p>`/`<h#>`.
 */
function parseParagraphIndent(styleEl: Element): ParagraphIndent {
  const pp = children(styleEl, STYLE_NS, "paragraph-properties")[0];
  if (!pp) return { left: null, right: null, firstLine: null };
  return {
    left: parseLengthPt(attr(pp, FO_NS, "margin-left")),
    right: parseLengthPt(attr(pp, FO_NS, "margin-right")),
    firstLine: parseLengthPt(attr(pp, FO_NS, "text-indent")),
  };
}

/**
 * `style:tab-stops`' own `style:position` is measured from the page's left
 * margin — the same absolute coordinate space this app's `tabStops` node
 * attr already uses (see layout.ts's `tabStopsOf`) — not from the
 * paragraph's own indent. Confirmed empirically: a real docx `w:tab
 * pos="2880"` (OOXML measures tab positions from the page margin) round
 * tripped through `soffice --headless --convert-to odt` as
 * `style:position="2in"` unchanged, even on a paragraph whose own
 * `fo:margin-left` was 1in — which would have had to become "1in" instead
 * of "2in" if ODF's coordinate space were paragraph-relative.
 * Only `style:type="left"` (or unset, which defaults to left) stops are
 * kept — this app's ruler only supports left-aligned tab stops (see the
 * ruler plan's v1 scope decisions), so a center/right/decimal ODF tab stop
 * is dropped rather than mis-rendered as a left one.
 */
function parseTabStops(styleEl: Element): number[] | null {
  const pp = children(styleEl, STYLE_NS, "paragraph-properties")[0];
  if (!pp) return null;
  const tabStopsEl = children(pp, STYLE_NS, "tab-stops")[0];
  if (!tabStopsEl) return null;
  const stops: number[] = [];
  for (const stopEl of children(tabStopsEl, STYLE_NS, "tab-stop")) {
    const type = attr(stopEl, STYLE_NS, "type");
    if (type && type !== "left") continue;
    const pos = parseLengthPt(attr(stopEl, STYLE_NS, "position"));
    if (pos !== null) stops.push(pos);
  }
  return stops.sort((a, b) => a - b);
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
      indent: parseParagraphIndent(el),
      tabStops: parseTabStops(el),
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

/**
 * Same nearest-explicit-wins chain walk as `resolveAlign`, but resolves all
 * three indent fields together since a style may set only some of them and
 * leave the rest to keep inheriting (e.g. a style setting just
 * `fo:margin-left`, letting `text-indent` keep inheriting from its parent).
 */
function resolveIndent(styleName: string | null, styles: Map<string, StyleDef>): { left: number; right: number; firstLine: number } {
  let name = styleName;
  let depth = 0;
  let left: number | null = null;
  let right: number | null = null;
  let firstLine: number | null = null;
  while (name && depth < MAX_STYLE_DEPTH && (left === null || right === null || firstLine === null)) {
    const def = styles.get(name);
    if (!def) break;
    if (left === null) left = def.indent.left;
    if (right === null) right = def.indent.right;
    if (firstLine === null) firstLine = def.indent.firstLine;
    name = def.parentName;
    depth++;
  }
  return { left: left ?? 0, right: right ?? 0, firstLine: firstLine ?? 0 };
}

/**
 * Same nearest-explicit-wins chain walk as `resolveAlign` — unlike indent's
 * three independently-inherited fields, a tab-stop set is taken whole from
 * whichever style in the chain defines one at all (ODF has no way to
 * distinguish "this style deliberately has zero tab stops" from "unset,
 * keep inheriting", so no partial-merge concern here).
 */
function resolveTabStops(styleName: string | null, styles: Map<string, StyleDef>): number[] {
  let name = styleName;
  let depth = 0;
  while (name && depth < MAX_STYLE_DEPTH) {
    const def = styles.get(name);
    if (!def) break;
    if (def.tabStops !== null) return def.tabStops;
    name = def.parentName;
    depth++;
  }
  return [];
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
  // Single-quoted — see clipboard.ts's buildInlineStyleAttr for why a
  // double-quoted value here would corrupt the enclosing style="..." attribute.
  if (props.fontFamily !== null) styleParts.push(`font-family:'${props.fontFamily}'`);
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
  // uses — the vocabulary clipboard.ts's parseTextAlign/parseStylePt read
  // back in.
  const align = resolveAlign(styleName, styles);
  const indent = resolveIndent(styleName, styles);
  const tabStops = resolveTabStops(styleName, styles);
  const styleParts: string[] = [];
  if (align !== "left") styleParts.push(`text-align:${align}`);
  if (indent.left !== 0) styleParts.push(`margin-left:${indent.left}pt`);
  if (indent.right !== 0) styleParts.push(`margin-right:${indent.right}pt`);
  if (indent.firstLine !== 0) styleParts.push(`text-indent:${indent.firstLine}pt`);
  const styleAttr = styleParts.length > 0 ? ` style="${styleParts.join(";")}"` : "";
  // CSS has no tab-stop concept to piggyback on the way text-align/margin-left
  // do, so this rides along as a plain data attribute instead.
  const tabStopsAttr = tabStops.length > 0 ? ` data-tab-stops="${tabStops.join(",")}"` : "";
  return level > 0
    ? `<h${level}${styleAttr}${tabStopsAttr}>${inner}</h${level}>`
    : `<p${styleAttr}${tabStopsAttr}>${inner}</p>`;
}

/**
 * A `text:p` whose ENTIRE content is a single `draw:frame`/`draw:image`
 * (exactly what `odtExport.ts`'s own `imageToOdt` produces for every image,
 * and also what real ODF-writing tools commonly do for a standalone image)
 * is treated as an image block rather than a paragraph — `getElementsByTagNameNS`
 * finds a nested frame regardless of depth, but a paragraph genuinely mixing
 * real text with an inline image (rare, and not something this app's own
 * writer ever produces) falls through to the ordinary text path below and
 * loses the image, same "degrade, don't crash" stance the rest of this file
 * takes for shapes it doesn't specifically model.
 */
function findSoleImageElement(el: Element): Element | null {
  const imageEls = Array.from(el.getElementsByTagNameNS(DRAW_NS, "image"));
  return imageEls.length === 1 ? imageEls[0]! : null;
}

/**
 * `data-width-pt`/`data-height-pt` — the exact convention clipboard.ts's
 * `parseImageElement` already prefers on the way in (see its own comment),
 * populated here from ODF's native `svg:width`/`svg:height` on the
 * enclosing `draw:frame` rather than a round trip through CSS px.
 */
function imageElementToHtml(imageEl: Element, images: Map<string, string>): string | null {
  const href = attr(imageEl, XLINK_NS, "href");
  if (!href) return null;
  const dataUri = images.get(href);
  if (!dataUri) return null;
  const frameEl = imageEl.parentElement;
  const widthPt = frameEl ? parseLengthPt(attr(frameEl, SVG_NS, "width")) : null;
  const heightPt = frameEl ? parseLengthPt(attr(frameEl, SVG_NS, "height")) : null;
  const dims = widthPt !== null && heightPt !== null ? ` data-width-pt="${widthPt}" data-height-pt="${heightPt}"` : "";
  return `<img src="${dataUri}"${dims}>`;
}

function blockChildToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">, images: Map<string, string>): string {
  if (el.localName === "p") {
    const imageEl = findSoleImageElement(el);
    if (imageEl) {
      const html = imageElementToHtml(imageEl, images);
      if (html) return html;
    }
    return paragraphToHtml(el, styles);
  }
  if (el.localName === "h") return paragraphToHtml(el, styles);
  if (el.localName === "list") return listToHtml(el, styles, listStyles, images);
  if (el.localName === "table") return tableToHtml(el, styles, listStyles, images);
  if (el.namespaceURI === TEXT_NS && el.localName === "section") return bodyToHtml(el, styles, listStyles, images);
  return "";
}

function listItemToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">, images: Map<string, string>): string {
  let inner = "";
  for (const child of Array.from(el.children)) inner += blockChildToHtml(child, styles, listStyles, images);
  return `<li>${inner}</li>`;
}

function listToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">, images: Map<string, string>): string {
  const styleName = attr(el, TEXT_NS, "style-name");
  const ordered = styleName !== null && listStyles.get(styleName) === "ordered";
  const tag = ordered ? "ol" : "ul";
  const itemEls = children(el, TEXT_NS, "list-item");
  // `text:start-value` (what odtExport.ts's own writer emits — see its own
  // comment) only ever appears on a list's own FIRST item — the standard
  // HTML `<ol start="N">` attribute clipboard.ts's parseListElement already
  // reads on the way in, matching how a hand-typed CommonMark ordered list
  // uses its own first item's number the same way.
  const startValueRaw = itemEls.length > 0 ? attr(itemEls[0]!, TEXT_NS, "start-value") : null;
  const startAttr = ordered && startValueRaw ? ` start="${startValueRaw}"` : "";
  let items = "";
  for (const item of itemEls) items += listItemToHtml(item, styles, listStyles, images);
  return `<${tag}${startAttr}>${items}</${tag}>`;
}

function tableToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">, images: Map<string, string>): string {
  let rows = "";
  for (const row of children(el, TABLE_NS, "table-row")) {
    let cells = "";
    for (const cell of children(row, TABLE_NS, "table-cell")) {
      const colspan = Math.max(1, Number(attr(cell, TABLE_NS, "number-columns-spanned") ?? "1") || 1);
      const rowspan = Math.max(1, Number(attr(cell, TABLE_NS, "number-rows-spanned") ?? "1") || 1);
      let inner = "";
      for (const child of Array.from(cell.children)) inner += blockChildToHtml(child, styles, listStyles, images);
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

function bodyToHtml(el: Element, styles: Map<string, StyleDef>, listStyles: Map<string, "ordered" | "bullet">, images: Map<string, string>): string {
  let html = "";
  for (const child of Array.from(el.children)) {
    if (child.namespaceURI !== TEXT_NS && child.namespaceURI !== TABLE_NS) continue;
    html += blockChildToHtml(child, styles, listStyles, images);
  }
  return html;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg" };

/**
 * Pre-resolves every `draw:image`'s zip-relative `xlink:href` to a base64
 * `data:` URI BEFORE the (synchronous) HTML walk below runs — `bodyToHtml`'s
 * whole call tree stays synchronous this way (it's shared with the
 * synchronous paste path via `parseHtmlToSlice` elsewhere), rather than
 * threading async/Promise.all through every one of blockChildToHtml's five
 * mutually-recursive functions just for this one leaf case.
 */
async function resolveImageAssets(doc: Document, zip: JSZip): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const imageEls = Array.from(doc.getElementsByTagNameNS(DRAW_NS, "image"));
  await Promise.all(
    imageEls.map(async (el) => {
      const href = attr(el, XLINK_NS, "href");
      if (!href || map.has(href)) return;
      const entry = zip.file(href);
      if (!entry) return;
      const base64 = await entry.async("base64");
      const ext = href.split(".").pop()?.toLowerCase() ?? "";
      const mimeType = IMAGE_MIME_BY_EXT[ext] ?? "image/png";
      map.set(href, `data:${mimeType};base64,${base64}`);
    }),
  );
  return map;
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

  const images = await resolveImageAssets(contentDoc, zip);

  // No whitespace directly around the interpolated body, AND none after
  // </body> either: walkHtml (unlike a browser's own layout engine) visits
  // every child node including whitespace-only text, and per the HTML5
  // parsing spec, whitespace character tokens seen in the "after body"/
  // "after after body" insertion modes get reprocessed as if still inside
  // <body> — so "\n" characters placed AFTER </body> (or after </html>,
  // trailing) land right back inside doc.body as one merged trailing text
  // node too, not just whitespace placed directly inside the tag. Confirmed
  // directly: parsing "<body><p>Hello</p></body>\n</html>\n" produces a
  // genuine extra trailing text-node child of body with content "\n\n" —
  // which showed up as a real, visible tofu-box-rendering paragraph at the
  // end of an imported document.
  return `<!DOCTYPE html><html><body>${bodyToHtml(bodyText, styles, listStyles, images)}</body></html>`;
}
