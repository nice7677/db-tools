import { isNumericLiteral, qualified, quoteIdent, sqlString } from "./quote";

export interface OrderKey { column: string; dir: "asc" | "desc" }

export interface TableQuery {
  schema: string;
  table: string;
  /** raw condition typed by the user, without the WHERE keyword */
  where?: string | null;
  orderBy?: OrderKey[];
  /** omit for "all rows" (export) */
  limit?: number | null;
  offset?: number;
}

/** What the user typed in the filter bar, ready to follow `WHERE`: no leading WHERE, no trailing `;`. */
export function cleanWhere(where: string | null | undefined): string {
  return (where ?? "").trim().replace(/^where\s+/i, "").replace(/[;\s]+$/, "");
}

export function orderByClause(orderBy: OrderKey[] | undefined): string {
  if (!orderBy?.length) return "";
  return "ORDER BY " + orderBy.map((k) => `${quoteIdent(k.column)} ${k.dir === "desc" ? "DESC" : "ASC"}`).join(", ");
}

/**
 * `SELECT * FROM schema.table [WHERE …] [ORDER BY …] [LIMIT n [OFFSET m]]`.
 * Every clause starts on its own line, so a `-- comment` at the end of the user's condition cannot swallow the rest.
 */
export function buildTableQuery(q: TableQuery): string {
  const lines = [`SELECT * FROM ${qualified(q.schema, q.table)}`];
  const where = cleanWhere(q.where);
  if (where) lines.push(`WHERE ${where}`);
  const order = orderByClause(q.orderBy);
  if (order) lines.push(order);
  if (q.limit != null) lines.push(`LIMIT ${Math.max(0, Math.floor(q.limit))}${q.offset ? ` OFFSET ${Math.max(0, Math.floor(q.offset))}` : ""}`);
  return lines.join("\n");
}

export function buildCountQuery(q: Pick<TableQuery, "schema" | "table" | "where">): string {
  const where = cleanWhere(q.where);
  return `SELECT COUNT(*) FROM ${qualified(q.schema, q.table)}${where ? `\nWHERE ${where}` : ""}`;
}

export type SearchMode = "contains" | "exact";

export interface SearchColumn {
  name: string;
  /** character column: compared as is; anything else goes through `CAST(col AS CHAR)` */
  text: boolean;
  /** numeric column: an exact search for a number compares numerically (and can use an index) */
  numeric?: boolean;
}

/** Escapes `\`, `%` and `_` so the text matches literally inside a LIKE pattern (default escape character `\`). */
export function likeEscape(text: string): string {
  return text.replace(/[\\%_]/g, (c) => "\\" + c);
}

/** `col LIKE '%text%'` (contains) or `col = 'text'` (exact) for one column. */
export function searchCondition(col: SearchColumn, text: string, mode: SearchMode): string {
  const name = quoteIdent(col.name);
  if (mode === "exact" && col.numeric && isNumericLiteral(text)) return `${name} = ${text}`;
  const expr = col.text ? name : `CAST(${name} AS CHAR)`;
  return mode === "exact" ? `${expr} = ${sqlString(text)}` : `${expr} LIKE ${sqlString(`%${likeEscape(text)}%`)}`;
}

/** The condition of a full-text search, also usable as a table-view filter. Empty when there are no columns. */
export function buildSearchWhere(columns: SearchColumn[], text: string, mode: SearchMode): string {
  return columns.map((c) => searchCondition(c, text, mode)).join(" OR ");
}

export function buildSearchQuery(q: { schema: string; table: string; columns: SearchColumn[]; text: string; mode: SearchMode; limit: number }): string {
  return `SELECT * FROM ${qualified(q.schema, q.table)}\nWHERE ${buildSearchWhere(q.columns, q.text, q.mode)}\nLIMIT ${Math.max(0, Math.floor(q.limit))}`;
}
