// Pending changes of the table data tab (edited cells, new rows, rows marked for deletion) and the SQL that
// applies them. Nothing here talks to the database: the tab shows the statements and runs them in one transaction.
import type { Cell, ResultColumn, TableDetails } from "../../api/types";
import { isHexLiteral, qualified, quoteIdent, sqlLiteral } from "../../lib/sql/quote";
import { MARK_CHANGED, MARK_DEFAULT, type RowState } from "../grid/editing";

export { MARK_CHANGED, MARK_DEFAULT, type RowState };

export interface Edits {
  /** loaded row index → column index → new value */
  updates: Record<number, Record<number, Cell>>;
  /** loaded row indexes marked for deletion */
  deleted: Record<number, true>;
  /** new rows, shown below the loaded ones: column index → value; a column that is absent takes its DEFAULT */
  added: Record<number, Cell>[];
}

export const NO_EDITS: Edits = { updates: {}, deleted: {}, added: [] };

export function hasEdits(e: Edits): boolean {
  return e.added.length > 0 || Object.keys(e.deleted).length > 0 || Object.keys(e.updates).length > 0;
}

/** Rows per kind of change. A row that is both edited and marked for deletion counts as deleted only. */
export function editCounts(e: Edits): { updated: number; deleted: number; added: number; total: number } {
  const deleted = Object.keys(e.deleted).length;
  const updated = Object.keys(e.updates).filter((r) => !e.deleted[Number(r)]).length;
  return { updated, deleted, added: e.added.length, total: updated + deleted + e.added.length };
}

/** "2 updated, 1 added" */
export function editSummary(e: Edits): string {
  const c = editCounts(e);
  const parts: string[] = [];
  if (c.updated) parts.push(`${c.updated} updated`);
  if (c.added) parts.push(`${c.added} added`);
  if (c.deleted) parts.push(`${c.deleted} deleted`);
  return parts.join(", ");
}

/**
 * The columns that identify a row: the primary key, else the first unique index whose columns are all NOT NULL.
 * Null when the table has neither — its rows cannot be addressed one by one, so it is not editable.
 */
export function keyColumns(details: TableDetails): string[] | null {
  const primary = details.indexes.find((i) => i.name === "PRIMARY");
  if (primary?.columns.length) return primary.columns;
  const pri = details.columns.filter((c) => c.key === "PRI").map((c) => c.name);
  if (pri.length) return pri;
  const notNull = new Set(details.columns.filter((c) => !c.nullable).map((c) => c.name));
  const unique = details.indexes.find((i) => i.unique && i.columns.length > 0 && i.columns.every((c) => notNull.has(c)));
  return unique ? unique.columns : null;
}

/** Generated columns are computed by the server ("VIRTUAL GENERATED", "STORED GENERATED", MariaDB "PERSISTENT"). */
export function isGeneratedColumn(extra: string): boolean {
  return /\b(VIRTUAL|STORED|PERSISTENT)\b/i.test(extra);
}

/** A binary value the backend cut off ("0x…(+N bytes)") cannot be written back as a literal. */
export function isCutOff(value: Cell, column: ResultColumn): boolean {
  return value !== null && column.category === "binary" && !isHexLiteral(value);
}

/** What the editor's text means for a column: an empty text is NULL everywhere except in text columns. */
export function parseInput(text: string, column: ResultColumn): Cell {
  return text === "" && column.category !== "text" ? null : text;
}

// —— changing the pending set (all functions return a new object, or the same one when nothing changed) ——

/** Sets a cell. `original` is the loaded value: setting a loaded cell back to it removes the change. */
export function setCell(e: Edits, loaded: number, row: number, col: number, value: Cell, original?: Cell): Edits {
  if (row >= loaded) {
    const at = row - loaded;
    if (at >= e.added.length) return e;
    const added = e.added.slice();
    added[at] = { ...added[at], [col]: value };
    return { ...e, added };
  }
  const rowEdits = { ...e.updates[row] };
  if (value === original) delete rowEdits[col]; else rowEdits[col] = value;
  const updates = { ...e.updates };
  if (Object.keys(rowEdits).length) updates[row] = rowEdits; else delete updates[row];
  return { ...e, updates };
}

export function addRow(e: Edits, values: Record<number, Cell> = {}): Edits {
  return { ...e, added: [...e.added, values] };
}

/** Marks loaded rows for deletion; a new row that was never saved simply goes away. */
export function deleteRows(e: Edits, loaded: number, rows: number[]): Edits {
  const deleted = { ...e.deleted };
  const gone = new Set<number>();
  for (const r of rows) {
    if (r < 0) continue;
    if (r < loaded) deleted[r] = true; else gone.add(r - loaded);
  }
  return { ...e, deleted, added: gone.size ? e.added.filter((_, i) => !gone.has(i)) : e.added };
}

/**
 * Undoes the pending changes inside a rectangle of cells: edited cells get their loaded value back, rows marked
 * for deletion are kept again, a new row is removed when the rectangle covers it entirely (else its cells go
 * back to DEFAULT).
 */
export function revertRange(e: Edits, loaded: number, g: { r0: number; r1: number; c0: number; c1: number }, nCols: number): Edits {
  const updates = { ...e.updates };
  const deleted = { ...e.deleted };
  const wholeRow = g.c0 <= 0 && g.c1 >= nCols - 1;
  const gone = new Set<number>();
  const added = e.added.slice();
  for (let r = g.r0; r <= g.r1; r++) {
    if (r < loaded) {
      delete deleted[r];
      const rowEdits = updates[r];
      if (!rowEdits) continue;
      const left = Object.fromEntries(Object.entries(rowEdits).filter(([c]) => Number(c) < g.c0 || Number(c) > g.c1));
      if (Object.keys(left).length) updates[r] = left; else delete updates[r];
    } else if (r - loaded < added.length) {
      if (wholeRow) gone.add(r - loaded);
      else added[r - loaded] = Object.fromEntries(Object.entries(added[r - loaded]).filter(([c]) => Number(c) < g.c0 || Number(c) > g.c1));
    }
  }
  return { updates, deleted, added: added.filter((_, i) => !gone.has(i)) };
}

// —— what the grid shows ——

export interface EditView {
  /** loaded rows with the edits applied, followed by the new rows */
  rows: Cell[][];
  /** sparse, by row */
  state: (RowState | undefined)[];
  /** sparse, by row: one mark per column */
  marks: (Uint8Array | undefined)[];
}

/** Rows without changes keep their array, so the grid re-renders only what changed. */
export function buildView(rows: Cell[][], e: Edits, nCols: number): EditView {
  if (!hasEdits(e)) return { rows, state: [], marks: [] };
  const out = rows.slice();
  const state: (RowState | undefined)[] = [];
  const marks: (Uint8Array | undefined)[] = [];
  for (const [key, rowEdits] of Object.entries(e.updates)) {
    const r = Number(key);
    if (r >= rows.length) continue;
    const cells = rows[r].slice();
    const m = new Uint8Array(nCols);
    for (const [c, v] of Object.entries(rowEdits)) { cells[Number(c)] = v; m[Number(c)] = MARK_CHANGED; }
    out[r] = cells;
    marks[r] = m;
  }
  for (const key of Object.keys(e.deleted)) if (Number(key) < rows.length) state[Number(key)] = "deleted";
  e.added.forEach((values, i) => {
    const cells = new Array<Cell>(nCols).fill(null);
    const m = new Uint8Array(nCols).fill(MARK_DEFAULT);
    for (const [c, v] of Object.entries(values)) { cells[Number(c)] = v; m[Number(c)] = MARK_CHANGED; }
    out.push(cells);
    state[rows.length + i] = "added";
    marks[rows.length + i] = m;
  });
  return { rows: out, state, marks };
}

// —— SQL ——

export interface EditTarget {
  schema: string;
  table: string;
  columns: ResultColumn[];
  /** the loaded rows, unedited */
  rows: Cell[][];
  /** indexes (into `columns`) of the columns that identify a row */
  key: number[];
}

/** `key1 = v1 AND key2 = v2` from the loaded (unedited) values of the row. */
export function rowWhere(t: EditTarget, row: number): string {
  return t.key.map((k) => {
    const v = t.rows[row][k];
    return v === null ? `${quoteIdent(t.columns[k].name)} IS NULL` : `${quoteIdent(t.columns[k].name)} = ${sqlLiteral(v, t.columns[k].category)}`;
  }).join(" AND ");
}

/** True when the row's key values can be written into a WHERE clause (none of them was cut off). */
export function rowAddressable(t: EditTarget, row: number): boolean {
  return t.key.length > 0 && t.key.every((k) => !isCutOff(t.rows[row][k], t.columns[k]));
}

export interface EditStatement { kind: "delete" | "update" | "insert"; sql: string }

/**
 * One statement per changed row: deletions first (so a unique value they free can be reused), then updates,
 * then inserts. Every UPDATE and DELETE addresses exactly one row by its key.
 */
export function buildStatements(e: Edits, t: EditTarget): EditStatement[] {
  const name = qualified(t.schema, t.table);
  const out: EditStatement[] = [];
  const byRow = (a: string, b: string) => Number(a) - Number(b);
  for (const key of Object.keys(e.deleted).sort(byRow)) {
    const r = Number(key);
    if (r < t.rows.length) out.push({ kind: "delete", sql: `DELETE FROM ${name} WHERE ${rowWhere(t, r)}` });
  }
  for (const key of Object.keys(e.updates).sort(byRow)) {
    const r = Number(key);
    if (r >= t.rows.length || e.deleted[r]) continue;
    const sets = Object.entries(e.updates[r]).sort(([a], [b]) => byRow(a, b))
      .map(([c, v]) => `${quoteIdent(t.columns[Number(c)].name)} = ${sqlLiteral(v, t.columns[Number(c)].category)}`);
    if (sets.length) out.push({ kind: "update", sql: `UPDATE ${name} SET ${sets.join(", ")} WHERE ${rowWhere(t, r)}` });
  }
  for (const values of e.added) {
    const cols = Object.keys(values).sort(byRow).map(Number);
    out.push({
      kind: "insert",
      sql: `INSERT INTO ${name} (${cols.map((c) => quoteIdent(t.columns[c].name)).join(", ")}) VALUES (${cols.map((c) => sqlLiteral(values[c], t.columns[c].category)).join(", ")})`,
    });
  }
  return out;
}
