import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, test, type Page } from "@playwright/test";
import { clickAtText, gotoEditor, waitForIdle } from "./helpers.js";

interface DumpNode {
  type: string;
  text?: string;
  content?: DumpNode[];
  attrs?: Record<string, unknown>;
  marks?: { type: string }[];
}

/** Mirrors gap-cursor.spec.ts's own fixture — a real, decodable 1x1 PNG, not a hand-typed guess. */
const TINY_PNG_SRC = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";

/** Loads an exact doc via the debug hook, bypassing typing/clicking — see gap-cursor.spec.ts/spellcheck.spec.ts's own copies of this helper for why the refocus is needed. */
async function loadDebugState(page: Page, doc: unknown, selection: unknown): Promise<void> {
  await page.evaluate(({ doc, selection }) => window.__blankSheetLoadDebugState(doc, selection), { doc, selection });
  await page.evaluate(() => document.querySelector("textarea")?.focus());
  await waitForIdle(page);
}

/** Saves via #saveBtn — includes the live `selection` JSON, unlike the recorder-based dump other specs use. Refocuses afterward since clicking any real DOM button steals focus from the hidden textarea. */
async function saveDoc(page: Page): Promise<{ doc: { content: DumpNode[] } }> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#saveBtn").click()]);
  const p = await download.path();
  if (!p) throw new Error("save download produced no path");
  const result = JSON.parse(fs.readFileSync(p, "utf8"));
  await page.evaluate(() => (document.querySelector("textarea") as HTMLTextAreaElement).focus());
  return result;
}

async function downloadMd(page: Page): Promise<string> {
  const [download] = await Promise.all([page.waitForEvent("download", { timeout: 30_000 }), page.locator("#exportMdBtn").click()]);
  const p = await download.path();
  if (!p) throw new Error("export MD produced no path");
  return fs.readFileSync(p, "utf8");
}

/** Writes markdown text to a real temp .md file and drives it through the actual #importMdBtn file-picker flow — proves the whole pipeline (marked -> parseHtmlToNodes -> loadDocument), not just the serializer in isolation. */
async function importMd(page: Page, markdown: string): Promise<void> {
  const tmpPath = path.join(os.tmpdir(), `md-import-${Date.now()}-${Math.random().toString(36).slice(2)}.md`);
  fs.writeFileSync(tmpPath, markdown);
  try {
    const [fileChooser] = await Promise.all([page.waitForEvent("filechooser"), page.locator("#importMdBtn").click()]);
    await fileChooser.setFiles(tmpPath);
    await waitForIdle(page);
    await page.waitForFunction(() => /^Imported/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 15_000 });
  } finally {
    fs.rmSync(tmpPath, { force: true });
  }
}

test.beforeEach(async ({ page }) => {
  await gotoEditor(page);
});

test("MD1: Export MD uses native syntax for headings/bold/italic/strike", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Section" }] },
      {
        type: "paragraph",
        content: [
          { type: "text", text: "Hello " },
          { type: "text", text: "bold", marks: [{ type: "strong" }] },
          { type: "text", text: " " },
          { type: "text", text: "italic", marks: [{ type: "em" }] },
          { type: "text", text: " " },
          { type: "text", text: "struck", marks: [{ type: "strike" }] },
          { type: "text", text: "." },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  expect(md).toContain("## Section");
  expect(md).toContain("**bold**");
  expect(md).toContain("*italic*");
  expect(md).toContain("~~struck~~");
});

test("MD2: Export MD falls back to raw inline HTML for underline/color (no native markdown syntax)", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "under", marks: [{ type: "underline" }] },
          { type: "text", text: " " },
          { type: "text", text: "red", marks: [{ type: "color", attrs: { color: "#ff0000" } }] },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  expect(md).toContain("<u>under</u>");
  expect(md).toContain('<span style="color:#ff0000">red</span>');
});

test("MD3: Export MD falls back to a raw HTML block only for non-default paragraph alignment, plain text otherwise", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "text", text: "Plain left text" }] },
      { type: "paragraph", attrs: { align: "center" }, content: [{ type: "text", text: "Centered text" }] },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  expect(md).toContain("Plain left text");
  expect(md).not.toContain("<p>Plain left text</p>");
  expect(md).toContain('<p style="text-align:center">Centered text</p>');
});

test("MD4: Export MD renders nested bullet/ordered lists with indentation", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      {
        type: "ordered_list",
        content: [
          {
            type: "list_item",
            content: [
              { type: "paragraph", content: [{ type: "text", text: "First" }] },
              {
                type: "bullet_list",
                content: [{ type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Nested" }] }] }],
              },
            ],
          },
          { type: "list_item", content: [{ type: "paragraph", content: [{ type: "text", text: "Second" }] }] },
        ],
      },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  expect(md).toContain("1. First");
  expect(md).toContain("2. Second");
  expect(md).toContain("- Nested");
  // Nested item must actually be indented under its parent, not flush left.
  expect(/\n\s+- Nested/.test(md)).toBe(true);
});

test("MD5: Export MD always renders tables as raw HTML, preserving colspan (GFM pipe syntax has no header-row concept or merge support)", async ({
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
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  expect(md).toContain('<table><tr><td colspan="2"><p>Wide</p></td></tr><tr><td><p>A1</p></td><td><p>B1</p></td></tr></table>');
});

test("MD6: Export MD renders a horizontal_rule as ---", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Before" }] }, { type: "horizontal_rule" }, { type: "paragraph", content: [{ type: "text", text: "After" }] }],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  const lines = md.split("\n").map((l) => l.trim());
  expect(lines).toContain("---");
});

test("MD7: Import MD replaces the whole document with real structure, not just visible text", async ({ page }) => {
  const before = await page.locator("#result").textContent();
  expect(before).not.toBeNull();

  const markdown = [
    "# Imported Heading",
    "",
    "Some **bold** text.",
    "",
    "- First item",
    "- Second item",
    "",
    "<table><tr><td><p>A1</p></td><td><p>B2</p></td></tr></table>",
    "",
  ].join("\n");
  await importMd(page, markdown);

  await clickAtText(page, "Imported Heading");
  await expect(page.locator("#h1Btn"), "markdown # heading became a real heading node").toHaveClass(/active/);

  await clickAtText(page, "bold");
  for (let i = 0; i < "bold".length; i++) await page.keyboard.press("Shift+ArrowRight");
  await expect(page.locator("#boldBtn"), "markdown **bold** became a real strong mark").toHaveClass(/active/);

  const saved = await saveDoc(page);
  const listNode = saved.doc.content.find((n) => n.type === "bullet_list");
  expect(listNode, "- item produced a real bullet_list node").not.toBeUndefined();
  const tableNode = saved.doc.content.find((n) => n.type === "table");
  expect(tableNode, "raw HTML <table> in the markdown source produced a real table node").not.toBeUndefined();
});

test("MD8: round-trip (export then reimport) preserves alignment, underline, and image dimensions via the raw-HTML fallback", async ({ page }) => {
  const doc = {
    type: "doc",
    content: [
      { type: "heading", attrs: { level: 1, align: "center" }, content: [{ type: "text", text: "Centered Heading" }] },
      { type: "paragraph", content: [{ type: "text", text: "under", marks: [{ type: "underline" }] }] },
      { type: "image", attrs: { src: TINY_PNG_SRC, mimeType: "image/png", widthPt: 100, heightPt: 50, naturalWidthPx: 133, naturalHeightPx: 67 } },
    ],
  };
  await loadDebugState(page, doc, { type: "text", anchor: 0, head: 0 });
  const md = await downloadMd(page);
  await importMd(page, md);

  const saved = await saveDoc(page);
  // Exactly 3 top-level nodes, no more — `marked`'s HTML output has real
  // newlines between block-level tags (unlike mammoth/odtImport.ts's HTML,
  // which has none), and without walkHtml treating a whitespace-only text
  // node as insignificant, each of those newlines used to materialize as an
  // extra spurious paragraph containing just "\n".
  expect(saved.doc.content).toHaveLength(3);
  const heading = saved.doc.content.find((n) => n.type === "heading");
  expect(heading?.attrs?.["align"]).toBe("center");
  const paragraph = saved.doc.content.find((n) => n.type === "paragraph" && n.content?.some((c) => c.marks?.some((m) => m.type === "underline")));
  expect(paragraph, "underline mark survived the round trip via <u>").not.toBeUndefined();
  expect(paragraph?.content?.map((c) => c.text).join(""), "no stray leading whitespace text node from marked's own HTML formatting").toBe("under");
  const image = saved.doc.content.find((n) => n.type === "image");
  expect(image?.attrs?.["widthPt"]).toBe(100);
  expect(image?.attrs?.["heightPt"]).toBe(50);
});

test("MD9: canvas and PDF rendering agree on markdown-imported content", async ({ page }) => {
  const logs: string[] = [];
  page.on("pageerror", (err) => logs.push("[pageerror] " + err.message));

  await importMd(page, "# Heading\n\nSome **bold** and *italic* text.\n\n- One\n- Two\n\n---\n");
  expect(logs).toHaveLength(0);

  await page.locator("#diffBtn").click();
  await page.waitForFunction(() => /Worst-page mismatch/.test(document.getElementById("result")?.textContent ?? ""), undefined, { timeout: 30_000 });
  const resultText = (await page.locator("#result").textContent()) ?? "";
  const match = /Worst-page mismatch: ([\d.]+)%/.exec(resultText);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(3);
});
