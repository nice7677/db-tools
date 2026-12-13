// Pure state logic of the table data tab: sort cycling, value filters, paging labels.
import type { Cell, ColumnCategory, ForeignKeyInfo, ResultColumn } from "../../api/types";
import { keywordOf, tokenize } from "../../lib/sql/lex";
import { cleanWhere, type OrderKey } from "../../lib/sql/page";
import { isHexLiteral, quoteIdent, sqlLiteral, sqlString } from "../../lib/sql/quote";

/** Values longer than this are not turned into a filter literal (the statement would be enormous). */
const MAX_FILTER_VALUE = 8192;

/**
 * Header click: ascending → descending → not sorted. A plain click sorts by that column only;
 * with `multi` (Alt/⌥) the column is added to / cycled within the existing sort order.
 */
export function sortCycle(sort: OrderKey[], column: string, multi: boolean): OrderKey[] {
  const cur = sort.find((k) => k.column === column);
  const next: OrderKey["dir"] | null = !cur ? "asc" : cur.dir === "asc" ? "desc" : null;
  if (!multi) return next ? [{ column, dir: next }] : [];
  if (!cur) return [...sort, { column, dir: "asc" }];
  return next ? sort.map((k) => (k.column === column ? { column, dir: next } : k)) : sort.filter((k) => k.column !== column);
}

export interface ConditionOptions {
  /** "Exclude This Value": rows where the column is anything else, NULL included */
  exclude?: boolean;
  /** MariaDB stores JSON as text; MySQL needs the literal cast to JSON to compare */
  mariaDb?: boolean;
}

/**
 * `col = value` for a cell (`IS NULL` for NULL). Returns null when the value cannot be written as a literal:
 * a binary value the backend cut off, or a very long text.
 */
export function valueCondition(column: string, value: Cell, category: ColumnCategory, o: ConditionOptions = {}): string | null {
  const name = quoteIdent(column);
  if (value === null) return `${name} IS ${o.exclude ? "NOT " : ""}NULL`;
  if (value.length > MAX_FILTER_VALUE) return null;
  if (category === "binary" && !isHexLiteral(value)) return null;
  const literal = category === "json" && !o.mariaDb ? `CAST(${sqlString(value)} AS JSON)` : sqlLiteral(value, category);
  // `<=>` is NULL-safe equality: excluding 5 keeps the rows where the column is NULL
  return o.exclude ? `NOT (${name} <=> ${literal})` : `${name} = ${literal}`;
}

/** True when ANDing something onto the condition needs parentheses around it (top-level OR / XOR, or a comment). */
function needsParens(where: string): boolean {
  let depth = 0;
  const toks = tokenize(where);
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.type === "comment") return true;
    if (t.type === "punct") {
      const c = where[t.start];
      if (c === "(") depth++;
      else if (c === ")") depth--;
      else if (c === "|" && where[t.start + 1] === "|" && depth === 0) return true;
    } else if (depth === 0 && t.type === "word") {
      const w = keywordOf(where, t);
      if (w === "OR" || w === "XOR") return true;
    }
  }
  return false;
}

/** ANDs a condition onto what is already in the filter bar. Adding the same condition twice changes nothing. */
export function addFilter(where: string | null | undefined, condition: string): string {
  const cur = cleanWhere(where);
  if (!cur) return condition;
  if (cur === condition || cur.endsWith(` AND ${condition}`) || cur.includes(` AND ${condition} AND `) || cur.startsWith(`${condition} AND `)) return cur;
  if (!needsParens(cur)) return `${cur} AND ${condition}`;
  // a trailing line comment must not swallow the closing parenthesis
  return `(${cur}${/(--|#)[^\n]*$/.test(cur) ? "\n" : ""}) AND ${condition}`;
}

/** "Filter by This Value" / "Exclude This Value". Returns null when the value cannot be filtered on. */
export function addFilterByValue(where: string | null | undefined, column: string, value: Cell, category: ColumnCategory, o: ConditionOptions = {}): string | null {
  const cond = valueCondition(column, value, category, o);
  return cond === null ? null : addFilter(where, cond);
}

/**
 * Filter that selects the row a foreign key points at: `ref_col = value [AND …]`.
 * Null when a key column is missing from the result or its value is NULL (there is no referenced row).
 */
export function referencedRowWhere(fk: ForeignKeyInfo, columns: ResultColumn[], cells: Cell[]): string | null {
  const parts: string[] = [];
  for (let i = 0; i < fk.columns.length; i++) {
    const at = columns.findIndex((c) => c.name === fk.columns[i]);
    if (at < 0 || cells[at] === null || fk.refColumns[i] === undefined) return null;
    const cond = valueCondition(fk.refColumns[i], cells[at], columns[at].category);
    if (cond === null) return null;
    parts.push(cond);
  }
  return parts.length ? parts.join(" AND ") : null;
}

export interface PageInfo {
  /** rows before this page */
  offset: number;
  /** rows on this page */
  shown: number;
  /** the query found more rows after this page */
  hasMore: boolean;
  /** COUNT(*) result for the current filter, as text */
  exact: string | null;
  /** information_schema estimate of the whole table */
  estimate: number | null;
  /** a WHERE filter is applied (the table estimate says nothing then) */
  filtered: boolean;
}

/** "1–500" and "of ~12,345" parts of the paging label. `known` = the total is exact, no need to count. */
export function pageLabel(p: PageInfo, group: (n: string | number) => string): { range: string; total: string; known: boolean } {
  const end = p.offset + p.shown;
  const range = p.shown === 0 ? "0" : `${group(p.offset + 1)}–${group(end)}`;
  if (p.exact !== null) return { range, total: group(p.exact), known: true };
  if (!p.hasMore) return { range, total: group(end), known: true };
  if (!p.filtered && p.estimate !== null) return { range, total: `~${group(Math.max(p.estimate, end + 1))}`, known: false };
  return { range, total: `${group(end)}+`, known: false };
}

/** "status DESC, id" for the ORDER BY display. */
export function orderByText(sort: OrderKey[]): string {
  return sort.map((k) => `${k.column}${k.dir === "desc" ? " DESC" : ""}`).join(", ");
}

/** Tab title for a table opened with a preset filter, so it can be told apart from the plain table tab. */
export function filteredTitle(table: string, where: string): string {
  const w = where.replace(/`/g, "").replace(/\s+/g, " ").trim();
  return `${table} [${w.length > 28 ? w.slice(0, 27) + "…" : w}]`;
}
