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

export interface TableLocation {
  /** Absolute position immediately before the table node (doc.nodeAt(tablePos) === table). */
  tablePos: number;
  table: PMNode;
  rowIndex: number;
  colIndex: number;
}

/**
 * Locates the table/row/cell containing an arbitrary resolved position, via
 * its ancestor depths — `$pos.index(depth)` gives the index of the child
 * (at depth+1) containing this position within the node at `depth`, so
 * `index(tableDepth)` is the row index and `index(rowDepth)` is the column
 * index. Exported as a standalone, `$pos`-based function (rather than only
 * a `state`-based one) so callers that don't have a current selection to
 * work from — e.g. a column-resize drag, which starts from a raw mouse
 * coordinate, not the cursor — can still resolve "which table/cell is
 * this" the same way.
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

  return {
    tablePos: $pos.before(tableDepth),
    table: $pos.node(tableDepth),
    rowIndex: $pos.index(tableDepth),
    colIndex: $pos.index(rowDepth),
  };
}

/**
 * Absolute position right before the (rowIndex, colIndex) cell's own opening
 * token in `table` (a node known to sit at `tablePos`).
 */
export function cellNodeStart(tablePos: number, table: PMNode, rowIndex: number, colIndex: number): number {
  const tableContentStart = tablePos + 1;
  let rowStart = tableContentStart;
  table.forEach((row, offset, i) => {
    if (i === rowIndex) rowStart = tableContentStart + offset;
  });
  const row = table.child(rowIndex);
  const rowContentStart = rowStart + 1;
  let cellStart = rowContentStart;
  row.forEach((cell, offset, i) => {
    if (i === colIndex) cellStart = rowContentStart + offset;
  });
  return cellStart;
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
