// What a grid needs from its owner to let the user edit cells. The grid only collects the changes and shows
// them; the owner keeps the pending set and decides how they reach the database.
import type { Cell } from "../../api/types";
import type { Range } from "./selection";

export type RowState = "added" | "deleted";

export const MARK_CHANGED = 1;
/** a cell of a new row that was not filled in: the server applies the column default */
export const MARK_DEFAULT = 2;

export interface GridEditing {
  /** sparse, by row */
  rowState: readonly (RowState | undefined)[];
  /** sparse, by row: one mark per column (`MARK_CHANGED`, `MARK_DEFAULT`) */
  marks: readonly (Uint8Array | undefined)[];
  /** there are changes waiting to be submitted */
  dirty: boolean;
  /** null when the cell can be edited, otherwise the reason it cannot */
  blocked(row: number, col: number): string | null;
  setCell(row: number, col: number, value: Cell): void;
  addRow(): void;
  deleteRows(rows: number[]): void;
  revert(range: Range): void;
  submit(): void;
}
