// Which tables and columns a full-text search looks at, and a small "at most N at a time" runner.
import type { TableColumns } from "../../api/types";
import { isNumericLiteral } from "../../lib/sql/quote";
import type { SearchColumn } from "../../lib/sql/page";
import { categoryOfColumnType } from "../../lib/sql/types";

/** Never more than this many search statements run at once. */
export const SEARCH_CONCURRENCY = 3;

/** Could this text appear in a date / time value? (digits and the punctuation of dates only) */
const looksLikeDatePart = (text: string) => /^[0-9:\-/. ]+$/.test(text) && /\d/.test(text);

/**
 * Columns worth searching for `text`:
 * - character columns (and JSON, and types this app does not know) always;
 * - number columns only when the text is a number;
 * - date/time columns only when the text could be part of a date;
 * - binary columns never.
 */
export function searchableColumns(columns: { name: string; columnType: string }[], text: string): SearchColumn[] {
  const numeric = isNumericLiteral(text.trim());
  const dateLike = looksLikeDatePart(text.trim());
  const out: SearchColumn[] = [];
  for (const c of columns) {
    switch (categoryOfColumnType(c.columnType)) {
      case "text": out.push({ name: c.name, text: true }); break;
      case "number": if (numeric) out.push({ name: c.name, text: false, numeric: true }); break;
      case "datetime": if (dateLike) out.push({ name: c.name, text: false }); break;
      case "binary": break;
      default: out.push({ name: c.name, text: false }); // json, uuid, inet6, …: compared as text
    }
  }
  return out;
}

export interface SearchTarget { table: string; kind: "table" | "view"; columns: SearchColumn[] }

/**
 * The tables to search, in the given order: the selected ones, without views unless asked for.
 * A target with no columns has nothing that could match and is reported as skipped by the caller.
 */
export function planSearch(tables: TableColumns[], text: string, selected: ReadonlySet<string>, includeViews: boolean): SearchTarget[] {
  return tables
    .filter((t) => selected.has(t.table) && (includeViews || t.kind !== "view"))
    .map((t) => ({ table: t.table, kind: t.kind, columns: searchableColumns(t.columns, text) }));
}

/**
 * Runs `worker` over the items with at most `limit` running at any moment, in order.
 * `stopped()` is checked before each start: once it returns true nothing new starts (running ones finish
 * or are cancelled by the caller). A worker that throws does not stop the others.
 */
export async function runPool<T>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>, stopped: () => boolean = () => false): Promise<void> {
  let next = 0;
  const lane = async () => {
    while (next < items.length && !stopped()) {
      const i = next++;
      try { await worker(items[i], i); } catch { /* the worker reports its own errors */ }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, lane));
}
