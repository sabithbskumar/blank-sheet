import { Node as PMNode, type ResolvedPos } from "prosemirror-model";
import { schema } from "./schema.js";

/**
 * Extracted from state.ts so both state.ts and cellSelection.ts can depend on
 * these without a circular import (state.ts needs the CellSelection class,
 * cellSelection.ts needs these table-position helpers).
 */

export function buildEmptyCell(): PMNode {
  return schema.nodes["table_cell"]!.create(null, schema.nodes["paragraph"]!.create());
}

/** One real `table_cell` node, placed on the table's logical grid — the unit `computeTableGrid` reconstructs from a table's raw row/cell children. */
export interface GridCellPlacement {
  cell: PMNode;
  /** This cell's own offset within its ROW's content (row.forEach's own `offset`) — the last ingredient `cellNodeStart` needs to compute an absolute doc position, since a row's real children don't line up 1:1 with grid columns once an earlier cell in the same row has colspan > 1. */
  cellOffset: number;
  /** Grid row/col of this cell's own TOP-LEFT corner — always the row its node actually lives in (a cell's node is only ever a child of the row it starts in; rows it merely continues into via rowspan hold no node of their own for it). */
  row: number;
  col: number;
  colspan: number;
  rowspan: number;
}

export interface TableGrid {
  /** Grid width — the number of columns every row's cells' spans must sum to for a well-formed table. Derived as the MAX over every row (not just row 0) so a malformed/hand-authored doc degrades gracefully rather than crashing. */
  colCount: number;
  rowCount: number;
  /** `rows[r]` is every real cell that STARTS at grid row `r`, in left-to-right column order — a row fully covered by rowspans from above (see the schema's `table_row` content comment) has an empty array here, not a missing entry. */
  rows: GridCellPlacement[][];
}

/**
 * Reconstructs a table's logical (row, col) grid from its raw ProseMirror
 * structure — the "TableMap" concept every colspan/rowspan-aware table
 * implementation needs (prosemirror-tables has its own equivalent). Walks
 * rows top to bottom, cells left to right, skipping any grid column already
 * marked `occupied` by an earlier row's rowspan before placing the next real
 * cell — exactly how HTML's own `<td colspan>`/`<td rowspan>` layout
 * algorithm works.
 */
export function computeTableGrid(table: PMNode): TableGrid {
  const rowCount = table.childCount;
  const occupied: boolean[][] = [];
  const rows: GridCellPlacement[][] = [];
  let colCount = 0;
  table.forEach((row, _rowOffset, rowIndex) => {
    const placements: GridCellPlacement[] = [];
    let col = 0;
    row.forEach((cell, cellOffset) => {
      while (occupied[rowIndex]?.[col]) col++;
      const colspan = Math.max(1, (cell.attrs["colspan"] as number | undefined) ?? 1);
      const rowspan = Math.max(1, (cell.attrs["rowspan"] as number | undefined) ?? 1);
      for (let r = rowIndex; r < rowIndex + rowspan && r < rowCount; r++) {
        const occupiedRow = (occupied[r] ??= []);
        for (let c = col; c < col + colspan; c++) occupiedRow[c] = true;
      }
      placements.push({ cell, cellOffset, row: rowIndex, col, colspan, rowspan });
      col += colspan;
    });
    colCount = Math.max(colCount, col);
    rows.push(placements);
  });
  return { colCount, rowCount, rows };
}

/** The real cell covering grid position (row, col) — its own top-left may sit at an earlier row/col than the position asked for, when the position is covered by that cell's colspan/rowspan. Null for a position outside the grid, or (defensively) one no cell actually covers. */
export function placementAt(grid: TableGrid, row: number, col: number): GridCellPlacement | null {
  const topRow = Math.min(row, grid.rows.length - 1);
  for (let r = topRow; r >= 0; r--) {
    for (const p of grid.rows[r] ?? []) {
      if (row >= p.row && row < p.row + p.rowspan && col >= p.col && col < p.col + p.colspan) return p;
    }
  }
  return null;
}

export interface TableLocation {
  /** Absolute position immediately before the table node (doc.nodeAt(tablePos) === table). */
  tablePos: number;
  table: PMNode;
  /** Grid (row, col) of the covering cell's own top-left corner — see `placementAt`. */
  rowIndex: number;
  colIndex: number;
  cell: PMNode;
}

/**
 * Locates the table/row/cell containing an arbitrary resolved position, via
 * its ancestor depths — `$pos.index(depth)` gives the index of the child
 * (at depth+1) containing this position within the node at `depth`, so
 * `index(tableDepth)` is the row's own child index (always equal to its grid
 * row, since rows stay 1:1 with `table_row` children even once some are
 * empty from being fully rowspan-covered) and `index(rowDepth)` is this
 * cell's child index WITHIN its row — translated to its actual grid column
 * via `computeTableGrid`, since a literal child index only equals grid
 * column when nothing earlier in the row has colspan > 1. Exported as a
 * standalone, `$pos`-based function (rather than only a `state`-based one)
 * so callers that don't have a current selection to work from — e.g. a
 * column-resize drag, which starts from a raw mouse coordinate, not the
 * cursor — can still resolve "which table/cell is this" the same way.
 */
export function findTableLocationAt($pos: ResolvedPos): TableLocation | null {
  let cellDepth = -1;
  let rowDepth = -1;
  let tableDepth = -1;
  for (let d = $pos.depth; d > 0; d--) {
    const node = $pos.node(d);
    if (node.type === schema.nodes["table_cell"] && cellDepth === -1) cellDepth = d;
    else if (node.type === schema.nodes["table_row"] && rowDepth === -1) rowDepth = d;
    else if (node.type === schema.nodes["table"] && tableDepth === -1) {
      tableDepth = d;
      break;
    }
  }
  if (tableDepth === -1 || rowDepth === -1 || cellDepth === -1) return null;

  const table = $pos.node(tableDepth);
  const rowIndex = $pos.index(tableDepth);
  const cellChildIndex = $pos.index(rowDepth);
  const grid = computeTableGrid(table);
  const placement = grid.rows[rowIndex]?.[cellChildIndex];
  if (!placement) return null;

  return { tablePos: $pos.before(tableDepth), table, rowIndex: placement.row, colIndex: placement.col, cell: placement.cell };
}

/**
 * Absolute position right before the cell covering (rowIndex, colIndex)'s
 * own opening token in `table` (a node known to sit at `tablePos`) — the
 * COVERING cell, which may itself start at an earlier row/col than asked
 * for (see `placementAt`).
 */
export function cellNodeStart(tablePos: number, table: PMNode, rowIndex: number, colIndex: number): number {
  const grid = computeTableGrid(table);
  const placement = placementAt(grid, rowIndex, colIndex);
  const tableContentStart = tablePos + 1;
  if (!placement) return tableContentStart; // defensive: position outside the grid entirely
  let rowStart = tableContentStart;
  table.forEach((row, offset, i) => {
    if (i === placement.row) rowStart = tableContentStart + offset;
  });
  return rowStart + 1 + placement.cellOffset;
}

/**
 * Absolute position right after the (rowIndex, colIndex) cell's own opening
 * token — i.e. right before its first paragraph's opening token.
 * `TextSelection.near` on this snaps into the paragraph's actual text, the
 * same idiom `moveHorizontal` uses. Shared by every command that needs to
 * land the selection inside a specific cell, including after a structural
 * rebuild (add/delete row or column): `tr.replaceWith` doesn't preserve
 * where inside the OLD table the selection was, since ProseMirror's default
 * position-mapping for a whole-node replace just resolves the old selection
 * to the nearest position outside the replaced range — silently kicking the
 * cursor out of the table (and disabling the row/col toolbar buttons right
 * after using them) unless every mutating command explicitly re-anchors the
 * selection like this.
 */
export function posInCell(tablePos: number, table: PMNode, rowIndex: number, colIndex: number): number {
  return cellNodeStart(tablePos, table, rowIndex, colIndex) + 1;
}
