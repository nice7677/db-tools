// Text forms of a block of cells for the clipboard. Cells are text; nothing here goes through a JS number,
// so BIGINT UNSIGNED and wide DECIMAL values come out digit for digit.
import type { Cell, ResultColumn } from "../../api/types";
import { quoteIdent, sqlLiteral } from "../../lib/sql/quote";
import type { Range } from "./selection";

export type CopyFormat = "tsv" | "tsv-header" | "csv" | "csv-header" | "json" | "insert";

export interface Block { columns: ResultColumn[]; rows: Cell[][] }

/** The selected rectangle as its own block. */
export function sliceBlock(columns: ResultColumn[], rows: Cell[][], g: Range): Block {
  const out: Cell[][] = [];
  for (let r = g.r0; r <= g.r1 && r < rows.length; r++) out.push(rows[r].slice(g.c0, g.c1 + 1));
  return { columns: columns.slice(g.c0, g.c1 + 1), rows: out };
}

function delimited(b: Block, header: boolean, sep: string, mustQuote: RegExp): string {
  const field = (v: Cell) => (v === null ? "" : mustQuote.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = b.rows.map((r) => r.map(field).join(sep));
  if (header) lines.unshift(b.columns.map((c) => field(c.name)).join(sep));
  return lines.join("\n");
}

/** RFC 4180: fields with a comma, quote or line break are quoted, quotes doubled. NULL is an empty field. */
export function toCsv(b: Block, header = false): string {
  return delimited(b, header, ",", /[",\r\n]|^\s|\s$/);
}

/**
 * Tab-separated, as spreadsheets paste it: a field is quoted only when it has to be — it contains a tab or a line
 * break, or starts with a quote (which a spreadsheet would read as an opening quote). NULL is empty.
 */
export function toTsv(b: Block, header = false): string {
  return delimited(b, header, "\t", /[\t\r\n]|^"/);
}

/** JSON number grammar, and the text survives a round trip through a double unchanged. */
function isSafeJsonNumber(v: string): boolean {
  return /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(v) && String(Number(v)) === v;
}

/** Column names as object keys; repeated names (joins) get a numeric suffix so no value is lost. */
export function uniqueNames(columns: ResultColumn[]): string[] {
  const seen = new Map<string, number>();
  const taken = new Set(columns.map((c) => c.name));
  return columns.map((c) => {
    const n = seen.get(c.name) ?? 0;
    seen.set(c.name, n + 1);
    if (n === 0) return c.name;
    let k = n + 1;
    let name = `${c.name}_${k}`;
    while (taken.has(name)) name = `${c.name}_${++k}`;
    taken.add(name);
    return name;
  });
}

/**
 * An array of objects. Numbers that a double represents exactly are written as JSON numbers; every other value
 * (big integers, decimals with trailing zeros, dates, JSON text, hex) stays a string so no digit changes.
 */
export function toJson(b: Block): string {
  const keys = uniqueNames(b.columns).map((k) => JSON.stringify(k));
  const rows = b.rows.map((r) => {
    const fields = r.map((v, i) => {
      const value = v === null ? "null" : b.columns[i].category === "number" && isSafeJsonNumber(v) ? v : JSON.stringify(v);
      return `    ${keys[i]}: ${value}`;
    });
    return `  {\n${fields.join(",\n")}\n  }`;
  });
  return rows.length ? `[\n${rows.join(",\n")}\n]` : "[]";
}

/** One `INSERT INTO … VALUES (…);` per row. `table` is written as given (already quoted) or `MY_TABLE`. */
export function toInsert(b: Block, table?: string | null): string {
  const cols = b.columns.map((c) => quoteIdent(c.name)).join(", ");
  const target = table || "MY_TABLE";
  return b.rows.map((r) => `INSERT INTO ${target} (${cols}) VALUES (${r.map((v, i) => sqlLiteral(v, b.columns[i].category)).join(", ")});`).join("\n");
}

export function formatBlock(b: Block, format: CopyFormat, table?: string | null): string {
  // a single cell is copied as the bare value, whatever it contains
  if ((format === "tsv" || format === "csv") && b.rows.length === 1 && b.rows[0].length === 1) return b.rows[0][0] ?? "";
  switch (format) {
    case "tsv": return toTsv(b);
    case "tsv-header": return toTsv(b, true);
    case "csv": return toCsv(b);
    case "csv-header": return toCsv(b, true);
    case "json": return toJson(b);
    case "insert": return toInsert(b, table);
  }
}
