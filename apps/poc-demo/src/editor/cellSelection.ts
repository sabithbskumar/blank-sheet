import { Fragment, Node as PMNode, Slice } from "prosemirror-model";
import { Selection, TextSelection, type Transaction } from "prosemirror-state";
import type { Mappable } from "prosemirror-transform";
import { schema } from "./schema.js";
import { computeTableGrid, placementAt, posInCell } from "./tableUtil.js";

/**
 * A rectangular block of table cells — the selection produced by dragging
 * from one cell to a different cell of the same table. `anchorRow`/`anchorCol`
 * /`headRow`/`headCol` are always logical GRID coordinates (see
 * tableUtil.ts's `computeTableGrid`), normalized to [minRow,maxRow] x
 * [minCol,maxCol] — a cell whose own colspan/rowspan makes it cover more
 * than one grid slot is included whenever ANY of its covered slots falls in
 * that rectangle (see `content()`/`replace()`'s own dedup-by-reference).
 *
 * A real `Selection` subclass (mirroring the extension point
 * `prosemirror-tables`' own `CellSelection` uses) rather than a parallel
 * selection concept threaded separately through the app — this way it flows
 * through every existing `tr.setSelection(...)` / `tr.deleteSelection()` /
 * `tr.replaceSelection(slice)` call for free. `replace()` is the load-
 * bearing override: it's what makes Backspace/Delete/Cut/Paste all correct
 * automatically, since `Transaction.deleteSelection()` and
 * `.replaceSelection(slice)` both call `this.selection.replace(this, ...)`
 * internally. Two call sites elsewhere (state.ts's `insertText`,
 * clipboard.ts's `writeClipboard`) read `.from`/`.to` directly instead of
 * going through the `Selection` contract and need their own explicit
 * `instanceof CellSelection` branch — see their own comments.
 */
export class CellSelection extends Selection {
  readonly tablePos: number;
  readonly anchorRow: number;
  readonly anchorCol: number;
  readonly headRow: number;
  readonly headCol: number;

  private constructor(tablePos: number, anchorRow: number, anchorCol: number, headRow: number, headCol: number, doc: PMNode) {
    const table = doc.nodeAt(tablePos) as PMNode;
    const $anchor = doc.resolve(posInCell(tablePos, table, anchorRow, anchorCol));
    const $head = doc.resolve(posInCell(tablePos, table, headRow, headCol));
    super($anchor, $head);
    this.tablePos = tablePos;
    this.anchorRow = anchorRow;
    this.anchorCol = anchorCol;
    this.headRow = headRow;
    this.headCol = headCol;
  }

  get minRow(): number {
    return Math.min(this.anchorRow, this.headRow);
  }
  get maxRow(): number {
    return Math.max(this.anchorRow, this.headRow);
  }
  get minCol(): number {
    return Math.min(this.anchorCol, this.headCol);
  }
  get maxCol(): number {
    return Math.max(this.anchorCol, this.headCol);
  }

  static create(doc: PMNode, tablePos: number, anchorRow: number, anchorCol: number, headRow: number, headCol: number): CellSelection {
    return new CellSelection(tablePos, anchorRow, anchorCol, headRow, headCol, doc);
  }

  /**
   * Re-resolves by (row, col) rather than relying on generic position
   * mapping — a whole-table rebuild (every table-mutating command in
   * state.ts) invalidates raw positions anyway, but row/col indices survive
   * a resize or an edit elsewhere in the doc unchanged. Falls back to a
   * plain caret if the table shrank below the stored indices, or the node
   * at the mapped position is no longer a table at all (e.g. the whole
   * table got deleted out from under this selection).
   */
  map(doc: PMNode, mapping: Mappable): Selection {
    const tablePos = mapping.map(this.tablePos);
    const table = doc.nodeAt(tablePos);
    const colCount = table ? computeTableGrid(table).colCount : 0;
    if (!table || table.type !== schema.nodes["table"] || this.maxRow >= table.childCount || this.maxCol >= colCount) {
      return Selection.near(doc.resolve(mapping.map(this.head)));
    }
    return CellSelection.create(doc, tablePos, this.anchorRow, this.anchorCol, this.headRow, this.headCol);
  }

  eq(other: Selection): boolean {
    return (
      other instanceof CellSelection &&
      other.tablePos === this.tablePos &&
      other.anchorRow === this.anchorRow &&
      other.anchorCol === this.anchorCol &&
      other.headRow === this.headRow &&
      other.headCol === this.headCol
    );
  }

  toJSON(): unknown {
    return {
      type: "cell",
      tablePos: this.tablePos,
      anchorRow: this.anchorRow,
      anchorCol: this.anchorCol,
      headRow: this.headRow,
      headCol: this.headCol,
    };
  }

  static fromJSON(doc: PMNode, json: { tablePos: number; anchorRow: number; anchorCol: number; headRow: number; headCol: number }): CellSelection {
    return CellSelection.create(doc, json.tablePos, json.anchorRow, json.anchorCol, json.headRow, json.headCol);
  }

  /**
   * A synthetic, fully-closed `table` node containing only the selected
   * rows, each trimmed to the selected columns — reused by both Copy
   * (clipboard.ts) and Cut (via `replace()`'s default no-content case
   * going through the same rebuild below, so this exact shape isn't
   * re-derived there, just for clarity: `content()` and `replace()` are
   * independent, deliberately not sharing code, since `replace()` needs
   * the ORIGINAL columns' full row/col span rebuilt with cleared cells,
   * not a trimmed-down copy).
   *
   * Grid-aware (via `computeTableGrid`/`placementAt`), so a merged cell
   * fully inside the rectangle copies as one cell with its own
   * colspan/rowspan (clamped down if it sticks out past the rectangle's own
   * edge). Stated scope limit: a merged cell whose own top-left starts
   * ABOVE/LEFT of the selection rectangle but dips into it is silently
   * skipped for the row/column it would otherwise contribute to (real word
   * processors auto-expand the selection to fully include it instead — out
   * of scope here, since it only affects an already-merged region, not
   * plain-cell copying).
   */
  content(): Slice {
    const table = this.tableNode();
    const grid = computeTableGrid(table);
    const rows: PMNode[] = [];
    for (let r = this.minRow; r <= this.maxRow; r++) {
      const cells: PMNode[] = [];
      let c = this.minCol;
      while (c <= this.maxCol) {
        const p = placementAt(grid, r, c);
        if (!p || p.row !== r) {
          c++;
          continue;
        }
        const colspan = Math.min(p.colspan, this.maxCol - p.col + 1);
        const rowspan = Math.min(p.rowspan, this.maxRow - p.row + 1);
        const attrs = colspan === p.colspan && rowspan === p.rowspan ? p.cell.attrs : { ...p.cell.attrs, colspan, rowspan };
        cells.push(p.cell.type.create(attrs, p.cell.content, p.cell.marks));
        c = p.col + p.colspan;
      }
      rows.push(schema.nodes["table_row"]!.create(null, cells));
    }
    const existingColWidths = table.attrs["colWidths"] as number[] | null;
    const colWidths = existingColWidths ? existingColWidths.slice(this.minCol, this.maxCol + 1) : null;
    const newTable = schema.nodes["table"]!.create({ colWidths }, rows);
    return new Slice(Fragment.from(newTable), 0, 0);
  }

  /**
   * Clears every selected cell's content back to a single empty paragraph
   * (rebuilding the whole table node, the same idiom every table-mutating
   * command in state.ts uses — not a sequence of per-cell step edits).
   * Matches the common editor convention: Backspace/Delete/Cut over a
   * block of cells clears them, it doesn't delete the cells/rows/table —
   * nor does it un-merge an already-merged cell it clears, so each
   * cleared cell keeps its own original colspan/rowspan attrs (unlike
   * `buildEmptyCell()`, which always builds a plain 1x1 cell). A cell
   * counts as "selected" whenever ANY of its grid slots falls in the
   * rectangle, not just its own top-left — the standard "a partially
   * covered merged cell is treated as fully selected" convention.
   * When `content` is non-empty (the paste case), it's inserted into the
   * now-empty anchor cell; the resulting selection is always a caret in
   * the anchor cell.
   */
  replace(tr: Transaction, content: Slice = Slice.empty): void {
    const table = tr.doc.nodeAt(this.tablePos);
    if (!table || table.type !== schema.nodes["table"]) return;
    const grid = computeTableGrid(table);
    const rows: PMNode[] = [];
    grid.rows.forEach((placements) => {
      const cells = placements.map((p) => {
        const intersects = p.row <= this.maxRow && p.row + p.rowspan - 1 >= this.minRow && p.col <= this.maxCol && p.col + p.colspan - 1 >= this.minCol;
        return intersects ? p.cell.type.create(p.cell.attrs, schema.nodes["paragraph"]!.create()) : p.cell;
      });
      rows.push(schema.nodes["table_row"]!.create(null, cells));
    });
    const newTable = schema.nodes["table"]!.create(table.attrs, rows);
    tr.replaceWith(this.tablePos, this.tablePos + table.nodeSize, newTable);
    const anchorPos = posInCell(this.tablePos, newTable, this.anchorRow, this.anchorCol);
    if (content.size > 0) {
      tr.replace(anchorPos, anchorPos, content);
      tr.setSelection(TextSelection.near(tr.doc.resolve(anchorPos + content.size)));
    } else {
      tr.setSelection(TextSelection.near(tr.doc.resolve(anchorPos)));
    }
  }

  private tableNode(): PMNode {
    return this.$anchor.doc.nodeAt(this.tablePos) as PMNode;
  }
}

Selection.jsonID("cell", CellSelection);

/** Tab-separated cells, newline-separated rows — the standard spreadsheet/table plain-text copy convention. Grid-aware, same "one entry per real cell, skip a rowspan continuation from above the rectangle" approach as `content()`. */
export function cellSelectionPlainText(selection: CellSelection): string {
  const table = selection.$anchor.doc.nodeAt(selection.tablePos) as PMNode;
  const grid = computeTableGrid(table);
  const lines: string[] = [];
  for (let r = selection.minRow; r <= selection.maxRow; r++) {
    const cellsText: string[] = [];
    let c = selection.minCol;
    while (c <= selection.maxCol) {
      const p = placementAt(grid, r, c);
      if (!p || p.row !== r) {
        c++;
        continue;
      }
      cellsText.push(p.cell.textBetween(0, p.cell.content.size, "\n"));
      c = p.col + p.colspan;
    }
    lines.push(cellsText.join("\t"));
  }
  return lines.join("\n");
}
