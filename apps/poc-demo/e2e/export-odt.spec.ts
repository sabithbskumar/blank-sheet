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

/** Mirrors markdown.spec.ts's own fixture — a real, decodable 1x1 PNG, not a hand-typed guess. */
const TINY_PNG_SRC =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/** Loads an exact doc via the debug hook, bypassing typing/clicking — see gap-cursor.spec.ts/markdown.spec.ts's own copies of this helper for why the refocus is needed. */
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

interface OdtParts {
  bytes: Buffer;
  contentXml: string;
  manifestXml: string;
}

async function downloadOdt(page: Page): Promise<OdtParts> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#exportOdtBtn").click()]);
  const p = await download.path();
  if (!p) throw new Error("export ODT produced no path");
  const bytes = fs.readFileSync(p);
  const zip = await JSZip.loadAsync(bytes);
  const contentXml = await zip.file("content.xml")?.async("string");
  const manifestXml = await zip.file("META-INF/manifest.xml")?.async("string");
  if (!contentXml || !manifestXml) throw new Error("exported .odt is missing content.xml or manifest.xml");
  return { bytes, contentXml, manifestXml };
}

/** Drives the real #importOdtBtn file-picker flow with a Buffer written to a temp file — proves the whole pipeline (JSZip -> convertOdtToHtml -> parseHtmlToNodes -> loadDocument), not just the serializer in isolation. */
async function importOdtBytes(page: Page, bytes: Buffer): Promise<void> {
  const os = await import("node:os");
  const path = await import("node:path");
  const tmpPath = path.join(os.tmpdir(), `odt-import-${Date.now()}-${Math.random().toString(36).slice(2)}.odt`);
  fs.writeFileSync(tmpPath, bytes);
  try {
    const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importOdtBtn").click()]);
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

test("ODT1: Export ODT downloads a valid OpenDocument zip with mimetype stored uncompressed as the first entry", async ({ page }) => {
  await loadDebugState(page, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Hello" }] }] }, { type: "text", anchor: 0, head: 0 });
  const { bytes, manifestXml } = await downloadOdt(page);
  // ZIP local file header for the very first entry: signature (4 bytes),
  // then at offset 8 the compression method (2 bytes, little-endian) — 0
  // means STORE (uncompressed), required by the ODF spec for "mimetype" so
  // a plain `file` command (or any tool reading just the first bytes) can
  // sniff the format without inflating anything.
  expect(bytes.readUInt32LE(0)).toBe(0x04034b50);
  const compressionMethod = bytes.readUInt16LE(8);
  expect(compressionMethod).toBe(0);
  const nameLength = bytes.readUInt16LE(26);
  const name = bytes.subarray(30, 30 + nameLength).toString("ascii");
  expect(name).toBe("mimetype");
  expect(manifestXml).toContain("application/vnd.oasis.opendocument.text");
});

test("ODT2: Export ODT collapses every mark into one merged text:span/style, not nested tags", async ({ page }) => {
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
  const { contentXml } = await downloadOdt(page);
  expect(contentXml).toContain("<text:span");
  expect(contentXml).toMatch(/fo:font-weight="bold"/);
  expect(contentXml).toMatch(/fo:font-style="italic"/);
  expect(contentXml).toMatch(/style:text-underline-style="solid"/);
  expect(contentXml).toMatch(/fo:color="#ff0000"/);
  expect(contentXml).toMatch(/fo:font-size="18pt"/);
  expect(contentXml).toMatch(/style:font-name="Source Serif 4"/);
  // Exactly one text:span wraps "styled" — every mark folded into that
  // single span's style, not five nested tags the way HTML/markdown export
  // would render the same run.
  expect((contentXml.match(/<text:span[^>]*>styled<\/text:span>/g) ?? []).length).toBe(1);
});

test("ODT3: Export ODT sets text:outline-level for a heading and fo:text-align for centered content", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2, align: "center" }, content: [{ type: "text", text: "Title" }] },
      { type: "paragraph", content: [{ type: "text", text: "Plain" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { contentXml } = await downloadOdt(page);
  expect(contentXml).toMatch(/<text:h[^>]*text:outline-level="2"[^>]*>Title<\/text:h>/);
  expect(contentXml).toMatch(/fo:text-align="center"/);
  // The plain paragraph gets no style attribute at all — same "omit for the
  // default" convention every other exporter in this app follows.
  expect(contentXml).toContain("<text:p>Plain</text:p>");
});

test("ODT4: Export ODT defines every list-style level up to a real nesting depth, with increasing indent (regression: LibreOffice renders a bare 'text:level=1' style as plain '1.' fallback numbering at any deeper nesting)", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [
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
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { contentXml } = await downloadOdt(page);
  expect(contentXml).toContain('text:list-level-style-bullet text:level="1"');
  expect(contentXml).toContain('text:list-level-style-bullet text:level="2"');
  // Level 2's own space-before must be greater than level 1's (0in) for the
  // nested bullet to actually indent, not just render at the correct glyph.
  const level2Match = /text:list-level-style-bullet text:level="2"[^>]*>\s*<style:list-level-properties text:space-before="([\d.]+)in"/.exec(contentXml);
  expect(level2Match).not.toBeNull();
  expect(Number(level2Match![1])).toBeGreaterThan(0);
});

test("ODT4b: an ordered_list with a non-default `order` round-trips through export and reimport (regression: numbering used to reset to 1)", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "ordered_list",
        attrs: { order: 3 },
        content: [
          { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Three" }] }] },
          { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Four" }] }] },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { bytes, contentXml } = await downloadOdt(page);
  // `text:start-value` belongs on the list's own FIRST item only — a second
  // one on "Four" would double-apply the offset to LibreOffice's own
  // continuing counter.
  expect(contentXml).toMatch(/<text:list-item text:start-value="3">\s*<text:p>Three<\/text:p>/);
  expect(contentXml).toMatch(/<text:list-item>\s*<text:p>Four<\/text:p>/);

  await importOdtBytes(page, bytes);
  const saved = await saveDoc(page);
  const list = saved.doc.content.find((n) => n.type === "ordered_list");
  expect(list?.attrs?.["order"]).toBe(3);
});

test("ODT5: Export ODT renders table colspan via number-columns-spanned and synthesizes covered-table-cell placeholders for a rowspan", async ({
  page,
}) => {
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
              { type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "B1" }] }] },
            ],
          },
          { type: "table_row", content: [{ type: "table_cell", content: [{ type: "paragraph", content: [{ type: "text", text: "B2" }] }] }] },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { contentXml } = await downloadOdt(page);
  expect(contentXml).toMatch(/<table:table-cell table:number-rows-spanned="2">\s*<text:p>Tall<\/text:p>\s*<\/table:table-cell>/);
  // Row 2 has only one real <table_cell> (B2) at grid col 1 — col 0 is
  // covered by row 1's rowspan, so it needs exactly one covered-table-cell
  // placeholder ahead of B2's own cell for the row's column count to add up.
  expect(contentXml).toMatch(/<table:table-row><table:covered-table-cell\/><table:table-cell>\s*<text:p>B2<\/text:p>/);
});

test("ODT6: Export ODT renders horizontal_rule as a bordered paragraph and page_break as fo:break-before=page", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Before" }] }, { type: "horizontal_rule" }, { type: "page_break" }, { type: "paragraph", content: [{ type: "text", text: "After" }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { contentXml } = await downloadOdt(page);
  expect(contentXml).toMatch(/fo:border-bottom="[^"]+" fo:padding-bottom="[^"]+"/);
  expect(contentXml).toMatch(/fo:break-before="page"/);
});

test("ODT7: round-trip (export then reimport via the real .odt file picker) preserves heading level/alignment, bold/underline/color/fontFamily, nested list depth, table structure, and image dimensions", async ({
  page,
}) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1, align: "center" }, content: [{ type: "text", text: "Centered Heading" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "bold", marks: [{ type: "strong" }] },
          { type: "text", text: " " },
          { type: "text", text: "under", marks: [{ type: "underline" }] },
          { type: "text", text: " " },
          { type: "text", text: "styled", marks: [{ type: "color", attrs: { color: "#00ff00" } }, { type: "fontFamily", attrs: { family: "source-serif-4" } }] },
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
            content: [{ type: "table_cell", attrs: { colspan: 2 }, content: [{ type: "paragraph", content: [{ type: "text", text: "Wide" }] }] }],
          },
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
  const { bytes } = await downloadOdt(page);
  await importOdtBytes(page, bytes);

  const saved = await saveDoc(page);
  const heading = saved.doc.content.find((n) => n.type === "heading");
  expect(heading?.attrs?.["level"]).toBe(1);
  expect(heading?.attrs?.["align"]).toBe("center");

  const paragraph = saved.doc.content.find((n) => n.type === "paragraph" && n.content?.some((c) => c.marks?.some((m) => m.type === "strong")));
  expect(paragraph, "bold mark survived the round trip").not.toBeUndefined();
  expect(paragraph?.content?.some((c) => c.marks?.some((m) => m.type === "underline")), "underline mark survived the round trip").toBe(true);
  const styledRun = paragraph?.content?.find((c) => c.marks?.some((m) => m.type === "color"));
  expect(styledRun?.marks?.find((m) => m.type === "color")).toMatchObject({ type: "color", attrs: { color: "#00ff00" } });
  expect(styledRun?.marks?.find((m) => m.type === "fontFamily"), "fontFamily mark survived the round trip via style:font-name").toMatchObject({
    type: "fontFamily",
    attrs: { family: "source-serif-4" },
  });

  const outerList = saved.doc.content.find((n) => n.type === "bullet_list");
  expect(outerList, "top-level bullet_list survived").not.toBeUndefined();
  const outerItem = outerList!.content!.find((n) => n.type === "list_item")!;
  const nestedList = outerItem.content!.find((n) => n.type === "bullet_list");
  expect(nestedList, "nested bullet_list survived as a real nested list node, not flattened").not.toBeUndefined();

  const table = saved.doc.content.find((n) => n.type === "table");
  expect(table, "table survived").not.toBeUndefined();
  const wideCell = table!.content![0]!.content![0]!;
  expect(wideCell.attrs?.["colspan"]).toBe(2);

  const image = saved.doc.content.find((n) => n.type === "image");
  expect(image?.attrs?.["widthPt"]).toBe(100);
  expect(image?.attrs?.["heightPt"]).toBe(50);
  expect(image?.attrs?.["src"]).toBe(TINY_PNG_SRC);
});

test("ODT8: canvas and PDF rendering agree on ODT-imported content", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: "Heading" }] },
      { type: "paragraph", content: [{ type: "text", text: "Some " }, { type: "text", text: "bold", marks: [{ type: "strong" }] }, { type: "text", text: " text." }] },
      { type: "bullet_list", content: [{ type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "One" }] }] }, { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Two" }] }] }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const { bytes } = await downloadOdt(page);

  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await importOdtBytes(page, bytes);
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(3);
});
