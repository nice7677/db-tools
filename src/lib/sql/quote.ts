import type { ColumnCategory } from "../../api/types";
import { RESERVED } from "./keywords";

/** `name` → `` `name` `` (a backtick inside the name is doubled). Always use this for identifiers. */
export function quoteIdent(name: string): string {
  return "`" + name.replace(/`/g, "``") + "`";
}

/** `` `schema`.`table` `` */
export function qualified(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}

/** The name as typed by hand: quoted only when it has to be (reserved word, unusual characters, starts with a digit). */
export function quoteIdentIfNeeded(name: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !RESERVED.has(name.toUpperCase()) ? name : quoteIdent(name);
}

/** A string literal: `'` is doubled, `\` is escaped (default sql_mode treats it as the escape character), NUL becomes `\0`. */
export function sqlString(v: string): string {
  return "'" + v.replace(/\\/g, "\\\\").replace(/'/g, "''").replace(/\0/g, "\\0") + "'";
}

/** True when the text can be written into SQL as a number without changing its meaning (no quotes needed). */
export function isNumericLiteral(v: string): boolean {
  return /^-?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(v);
}

/** Binary cells arrive as `0x` + hex; a cut-off value ("0x…(+N bytes)") is not one. */
export function isHexLiteral(v: string): boolean {
  return /^0x([0-9A-Fa-f]{2})*$/.test(v);
}

/**
 * A cell value as a SQL literal. Cells are text, so the column category decides the form:
 * numbers unquoted (only if the text really is a plain number — precision is kept because the digits are copied),
 * binary as a hex literal, everything else as a string. `null` → `NULL`.
 */
export function sqlLiteral(value: string | null, category: ColumnCategory): string {
  if (value === null) return "NULL";
  if (category === "number" && isNumericLiteral(value)) return value;
  if (category === "binary" && isHexLiteral(value)) return value.length === 2 ? "''" : "0x" + value.slice(2);
  return sqlString(value);
}
