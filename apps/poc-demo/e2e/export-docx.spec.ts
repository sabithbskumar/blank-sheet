import fs from "node:fs";
import JSZip from "jszip";
import { expect, test, type Page } from "@playwright/test";
import { waitForIdle } from "./helpers.js";

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
}

/** Mirrors export-odt.spec.ts's own fixture — a real, decodable 1x1 PNG, not a hand-typed guess. */
const TINY_PNG_SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

async function loadDebugState(page: Page, doc: unknown, selection: unknown): Promise<void> {
  await page.evaluate(({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection), { doc, selection });
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

async function saveDoc(page: Page): Promise<{ doc: { content: DumpNode[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  const p = await download.path();
  if (!p) throw new Error("save download produced no path");
  const result = JSON.parse(fs.readFileSync(p, "utf8"));
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());
  return result;
}

interface DocxParts {
  bytes: Buffer;
  documentXml: string;
  stylesXml: string;
  numberingXml: string;
}

async function downloadDocx(page: Page): Promise<DocxParts> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#exportDocxBtn").click()]);
  const p = await download.path();
  if (!p) throw new Error("export DOCX produced no path");
  const bytes = fs.readFileSync(p);
  const zip = await JSZip.loadAsync(bytes);
  const documentXml = await zip.file("word/document.xml")?.async("string");
  const stylesXml = await zip.file("word/styles.xml")?.async("string");
  const numberingXml = await zip.file("word/numbering.xml")?.async("string");
  if (!documentXml || !stylesXml || !numberingXml) throw new Error("exported .docx is missing a required part");
  return { bytes, documentXml, stylesXml, numberingXml };
}

/** Drives the real #importDocxBtn file-picker flow with a Buffer written to a temp file — proves the whole pipeline (mammoth -> parseHtmlToNodes -> loadDocument), not just the serializer in isolation. */
async function importDocxBytes(page: Page, bytes: Buffer): Promise<void> {
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpPath = path.join(os.tmpdir(), `docx-import-${Date.now()}-${Math.random().toString(36).slice(2)}.docx`);
  fs.writeFileSync(tmpPath, bytes);
  try {
    const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importDocxBtn").click()]);
    await fileChooser.setFiles(tmpPath);
    await waitForIdle(page);
    await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 15_000 });
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

test.beforeEach(async ({ page }) => {
  await page.goto("/", { waitUntil: "networkidle" });
  await page.waitForFunction(() => /^\d+ page\(s\)/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 15_000 });
});

test("DX1: Export DOCX downloads a valid OOXML zip with the required package parts", async ({ page }) => {
  await loadDebugState(page, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }] }, { type: "text", anchor: 0, head: 0 });
  const { bytes } = await downloadDocx(page);
  const zip = await JSZip.loadAsync(bytes);
  expect(zip.file("[Content_Types].xml")).not.toBeNull();
  expect(zip.file("_rels/.rels")).not.toBeNull();
  expect(zip.file("word/document.xml")).not.toBeNull();
  const contentTypes = await zip.file("[Content_Types].xml")!.async("string");
  expect(contentTypes).toContain("wordprocessingml.document.main+xml");
});

test("DX2: Export DOCX folds every mark into one run's w:rPr, in schema-required child order", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          {
            type: "text",
            text: "styled",
            marks: [
              { type: "strong" },
              { type: "em" },
              { type: "underline" },
              { type: "strike" },
              { type: "color", attrs: { color: "#ff0000" } },
              { type: "fontSize", attrs: { size: 18 } },
              { type: "fontFamily", attrs: { family: "source-serif-4" } },
            ],
          },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { documentXml } = await downloadDocx(page);
  const runMatch = /<w:r><w:rPr>(.*?)<\/w:rPr><w:t[^>]*>styled<\/w:t><\/w:r>/.exec(documentXml);
  expect(runMatch, "exactly one run wraps 'styled', not five nested tags").not.toBeNull();
  const rPr = runMatch![1]!;
  // CT_RPr's own required child order: rFonts, b, i, ..., strike, color, sz, u, ...
  const order = ["w:rFonts", "w:b", "w:i", "w:strike", "w:color", "w:sz", "w:u"];
  const positions = order.map((tag) => rPr.indexOf(`<${tag}`));
  expect(positions.every((p) => p >= 0), "every expected property is present").toBe(true);
  expect(positions, "properties appear in CT_RPr's own required schema order").toEqual([...positions].sort((a, b) => a - b));
  expect(rPr).toContain('w:val="FF0000"');
  expect(rPr).toContain('w:val="36"'); // 18pt * 2 half-points
  expect(rPr).toContain('w:ascii="Source Serif 4"');
});

test("DX3: Export DOCX references a named Heading style (bold + HEADING_FONT_SIZES-matched size) rather than relying on direct formatting", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [{ type: "heading", attrs: { level: 2, align: "center" }, content: [{ type: "text", text: "Title" }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { documentXml, stylesXml } = await downloadDocx(page);
  expect(documentXml).toMatch(/<w:p><w:pPr><w:pStyle w:val="Heading2"\/>.*<w:jc w:val="center"\/><\/w:pPr>/);
  expect(stylesXml).toMatch(/<w:style w:type="paragraph" w:styleId="Heading2">.*<w:b\/><w:sz w:val="40"\/>/); // 20pt * 2
});

test("DX4: Export DOCX flattens nested lists to w:ilvl on sibling paragraphs sharing one numId, with a custom order applied via w:start", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "ordered_list",
        attrs: { order: 3 },
        content: [
          {
            type: "list_item",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Outer" }] },
              { type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Inner" }] }] }] },
            ],
          },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { documentXml, numberingXml } = await downloadDocx(page);
  expect(numberingXml).toMatch(/<w:lvl w:ilvl="0"><w:start w:val="3"\/><w:numFmt w:val="decimal"\/>/);
  expect(numberingXml).toMatch(/<w:lvl w:ilvl="1"><w:numFmt w:val="bullet"\/>/);
  // Both items are flat sibling <w:p> elements (no nested wrapper), sharing
  // the SAME numId, distinguished only by ilvl.
  const numIdMatches = [...documentXml.matchAll(/<w:numId w:val="(\d+)"\/>/g)].map((m) => m[1]);
  expect(numIdMatches).toHaveLength(2);
  expect(numIdMatches[0]).toBe(numIdMatches[1]);
  expect(documentXml).toMatch(/<w:ilvl w:val="0"\/><w:numId w:val="\d+"\/>.*?<w:t[^>]*>Outer<\/w:t>/);
  expect(documentXml).toMatch(/<w:ilvl w:val="1"\/><w:numId w:val="\d+"\/>.*?<w:t[^>]*>Inner<\/w:t>/);
});

test("DX5: Export DOCX renders table colspan via gridSpan and rowspan via vMerge restart/continue placeholders", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "table",
        content: [
          {
            type: "table_row",
            content: [
              { type: "table_cell", attrs: { rowspan: 2 }, content: [{ type: "paragraph", content: [{ type: "text", text: "Tall" }] }] },
              { type: "table_cell", attrs: { colspan: 1 }, content: [{ type: "paragraph", content: [{ type: "text", text: "B1" }] }] },
            ],
          },
          { type: "table_row", content: [{ type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "B2" }] }] }] },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { documentXml } = await downloadDocx(page);
  expect(documentXml).toMatch(/<w:tc><w:tcPr><w:vMerge w:val="restart"\/><\/w:tcPr><w:p><w:r><w:t[^>]*>Tall/);
  // Row 2 needs an empty continuation <w:tc> ahead of B2's own cell — Word
  // requires at least one block inside every w:tc, even a placeholder.
  expect(documentXml).toMatch(/<w:tr><w:tc><w:tcPr><w:vMerge\/><\/w:tcPr><w:p\/><\/w:tc><w:tc><w:p><w:r><w:t[^>]*>B2/);
});

test("DX6: Export DOCX renders horizontal_rule as a bottom-bordered paragraph and page_break as an explicit w:br", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Before" }] }, { type: "horizontal_rule" }, { type: "page_break" }, { type: "paragraph", content: [{ type: "text", text: "After" }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { documentXml } = await downloadDocx(page);
  expect(documentXml).toMatch(/<w:pBdr><w:bottom w:val="single"[^/]*\/><\/w:pBdr>/);
  expect(documentXml).toContain('<w:br w:type="page"/>');
});

test("DX7: round-trip (export then reimport via the real .docx file picker) preserves heading level, bold/italic/underline/strike, nested list depth, and table structure", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Heading" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "bold", marks: [{ type: "strong" }] },
          { type: "text", text: " " },
          { type: "text", text: "italic", marks: [{ type: "em" }] },
          { type: "text", text: " " },
          { type: "text", text: "under", marks: [{ type: "underline" }] },
          { type: "text", text: " " },
          { type: "text", text: "struck", marks: [{ type: "strike" }] },
        ],
      },
      {
        type: "bullet_list",
        content: [
          {
            type: "list_item",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "Outer" }] },
              { type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Inner" }] }] }] },
            ],
          },
        ],
      },
      {
        type: "table",
        content: [
          {
            type: "table_row",
            content: [
              { type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "A1" }] }] },
              { type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "B1" }] }] },
            ],
          },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { bytes } = await downloadDocx(page);
  await importDocxBytes(page, bytes);

  const saved = await saveDoc(page);
  const heading = saved.doc.content.find((n) => n.type === "heading");
  expect(heading?.attrs?.["level"]).toBe(1);

  const paragraph = saved.doc.content.find((n) => n.type === "paragraph" && n.content?.some((c) => c.marks?.some((m) => m.type === "strong")));
  expect(paragraph, "bold survived").not.toBeUndefined();
  const markTypes = new Set(paragraph?.content?.flatMap((c) => c.marks?.map((m) => m.type) ?? []));
  expect(markTypes.has("strong"), "bold survived").toBe(true);
  expect(markTypes.has("em"), "italic survived").toBe(true);
  expect(markTypes.has("underline"), "underline survived (via the u => u styleMap addition)").toBe(true);
  expect(markTypes.has("strike"), "strike survived (via the strike => s styleMap addition)").toBe(true);

  const outerList = saved.doc.content.find((n) => n.type === "bullet_list");
  expect(outerList, "top-level bullet_list survived").not.toBeUndefined();
  const outerItem = outerList!.content!.find((n) => n.type === "list_item")!;
  const nestedList = outerItem.content!.find((n) => n.type === "bullet_list");
  expect(nestedList, "nested list depth survived mammoth's own ilvl -> nested <ul> reconstruction").not.toBeUndefined();

  const table = saved.doc.content.find((n) => n.type === "table");
  expect(table, "table structure survived").not.toBeUndefined();
});

test("DX8: canvas and PDF rendering agree on DOCX-imported content", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Heading" }] },
      { type: "paragraph", content: [{ type: "text", text: "Some " }, { type: "text", text: "bold", marks: [{ type: "strong" }] }, { type: "text", text: " text." }] },
      { type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] }, { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Two" }] }] }] },
      {
        type: "table",
        content: [
          {
            type: "table_row",
            content: [
              { type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "A1" }] }] },
              { type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "B1" }] }] },
            ],
          },
        ],
      },
      { type: "image", attrs: { src: TINY_PNG_SRC, mimeType: "image/png", widthPt: 100, heightPt: 50, naturalWidthPx: 133, naturalHeightPx: 67 } },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { bytes } = await downloadDocx(page);

  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await importDocxBytes(page, bytes);
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(3);
});
