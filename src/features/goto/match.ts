// Pure matching and ranking for the Go to Table popup (no React, no store).
import type { SchemaInfo, TableColumns } from "../../api/types";

export interface NameMatch {
  /** higher is better; see the SCORE table */
  score: number;
  /** matched character ranges in the name, `[start, end)`, for highlighting */
  ranges: [number, number][];
}

export const SCORE = { exact: 1000, prefix: 900, wordStart: 700, initials: 600, initialsSkipping: 550, inside: 500 } as const;

const isAlnum = (ch: string) => /[\p{L}\p{N}]/u.test(ch);
const isUpper = (ch: string) => ch !== ch.toLowerCase() && ch === ch.toUpperCase();

/** Offsets where a word starts: after `_`/space/punctuation and at a lower→Upper camel hump. */
export function wordStarts(name: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    if (!isAlnum(ch)) continue;
    const prev = i > 0 ? name[i - 1] : "";
    if (i === 0 || !isAlnum(prev) || (isUpper(ch) && !isUpper(prev))) out.push(i);
  }
  return out;
}

/**
 * Matches the query as consecutive word prefixes: `ordit` → `ORDer_ITems`, `cuId` → `CUstomerID`.
 * Words may be skipped (`oid` → `Order_item_ID`), which ranks lower.
 */
function matchInitials(q: string, name: string, lower: string): NameMatch | null {
  const starts = wordStarts(name);
  if (starts.length < 2) return null;
  const wordEnd = (w: number) => {
    let end = starts[w];
    const limit = w + 1 < starts.length ? starts[w + 1] : name.length;
    while (end < limit && isAlnum(name[end])) end++;
    return end;
  };
  const walk = (qi: number, w: number): [number, number][] | null => {
    if (qi === q.length) return [];
    for (let i = w; i < starts.length; i++) {
      let len = 0;
      const max = wordEnd(i) - starts[i];
      while (len < max && qi + len < q.length && lower[starts[i] + len] === q[qi + len]) len++;
      // prefer the longest prefix of this word, but back off when the rest then fails to match
      for (; len > 0; len--) {
        const rest = walk(qi + len, i + 1);
        if (rest) return [[starts[i], starts[i] + len], ...rest];
      }
    }
    return null;
  };
  const ranges = walk(0, 0);
  if (!ranges || ranges.length < 2) return null;
  const used = ranges.map((r) => starts.indexOf(r[0]));
  const consecutive = used[0] === 0 && used.every((w, i) => i === 0 || w === used[i - 1] + 1);
  return { score: consecutive ? SCORE.initials : SCORE.initialsSkipping, ranges };
}

/**
 * How well `query` matches `name` (case-insensitive), or null: exact > prefix > at the start of a word >
 * word-initials abbreviation > anywhere inside. An empty query matches everything with score 0.
 */
export function matchName(query: string, name: string): NameMatch | null {
  const q = query.trim().toLowerCase();
  if (!q) return { score: 0, ranges: [] };
  const lower = name.toLowerCase();
  if (lower === q) return { score: SCORE.exact, ranges: [[0, name.length]] };
  if (lower.startsWith(q)) return { score: SCORE.prefix, ranges: [[0, q.length]] };

  let inside = -1;
  if (lower.length === name.length) { // offsets only line up when lower-casing kept the length
    const starts = new Set(wordStarts(name));
    for (let at = lower.indexOf(q); at >= 0; at = lower.indexOf(q, at + 1)) {
      if (starts.has(at)) return { score: SCORE.wordStart, ranges: [[at, at + q.length]] };
      if (inside < 0) inside = at;
    }
    const compact = q.replace(/[^\p{L}\p{N}]+/gu, "");
    const initials = compact ? matchInitials(compact, name, lower) : null;
    if (initials) return initials;
  } else {
    inside = lower.indexOf(q);
  }
  return inside >= 0 ? { score: SCORE.inside, ranges: lower.length === name.length ? [[inside, inside + q.length]] : [] } : null;
}

export interface GotoItem {
  kind: "table" | "view" | "column";
  /** the table / view name, or the column name */
  name: string;
  /** table the item is (or belongs to) */
  table: string;
  /** kind of that table — a column of a view opens the view */
  tableKind: "table" | "view";
  schema: string;
  dsId: string;
  dsName: string;
  /** columns only */
  columnType?: string;
}

export interface GotoHit { item: GotoItem; score: number; ranges: [number, number][] }

/** Tables rank above columns at a similar match quality — this is "Go to Table" first. */
const TABLE_BONUS = 250;

function compareHits(a: GotoHit, b: GotoHit): number {
  if (a.score !== b.score) return b.score - a.score;
  const ak = a.item.kind === "column" ? 1 : 0, bk = b.item.kind === "column" ? 1 : 0;
  if (ak !== bk) return ak - bk;
  if (a.item.name.length !== b.item.name.length) return a.item.name.length - b.item.name.length;
  return cmp(a.item.name.toLowerCase(), b.item.name.toLowerCase()) || cmp(a.item.table, b.item.table) || cmp(a.item.schema, b.item.schema) || cmp(a.item.dsName, b.item.dsName);
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Ranked matches, best first, at most `limit` (`total` counts all of them).
 * - empty query: every table and view by name (no columns);
 * - `qualifier.name`: the part before the last dot must match the schema (tables) or the table (columns),
 *   e.g. `shop.ord`, `orders.cust`, `orders.` (all columns of orders).
 */
export function searchItems(items: readonly GotoItem[], query: string, limit = 100): { hits: GotoHit[]; total: number } {
  const text = query.trim();
  const hits: GotoHit[] = [];
  if (!text) {
    for (const item of items) if (item.kind !== "column") hits.push({ item, score: 0, ranges: [] });
  } else {
    const dot = text.lastIndexOf(".");
    const qualifier = dot > 0 ? text.slice(0, dot) : "";
    const namePart = dot > 0 ? text.slice(dot + 1) : text;
    for (const item of items) {
      let score = 0;
      if (qualifier) {
        const q = matchName(qualifier, item.kind === "column" ? item.table : item.schema);
        if (!q) continue;
        score += q.score / 100;
      }
      const m = matchName(namePart, item.name);
      if (!m) continue;
      hits.push({ item, score: score + m.score + (item.kind === "column" ? 0 : TABLE_BONUS), ranges: m.ranges });
    }
    // a dotted query can also be a plain name that contains a dot
    if (qualifier) {
      const seen = new Set(hits.map((h) => h.item));
      for (const item of items) {
        if (seen.has(item)) continue;
        const m = matchName(text, item.name);
        if (m) hits.push({ item, score: m.score + (item.kind === "column" ? 0 : TABLE_BONUS), ranges: m.ranges });
      }
    }
  }
  if (text) hits.sort(compareHits);
  else hits.sort((x, y) => cmp(x.item.name.toLowerCase(), y.item.name.toLowerCase()) || cmp(x.item.schema, y.item.schema) || cmp(x.item.dsName, y.item.dsName));
  return { hits: hits.slice(0, limit), total: hits.length };
}

/** Everything Go to Table can find: tables, views and columns of the cached schemas of connected data sources. */
export function collectItems(
  dataSources: readonly { id: string; name: string }[],
  connectedIds: ReadonlySet<string>,
  schemas: Readonly<Record<string, SchemaInfo[] | undefined>>,
  columns: Readonly<Record<string, TableColumns[] | undefined>>,
): GotoItem[] {
  const out: GotoItem[] = [];
  for (const ds of dataSources) {
    if (!connectedIds.has(ds.id)) continue;
    for (const s of schemas[ds.id] ?? []) {
      if (s.isSystem) continue;
      for (const t of columns[`${ds.id}/${s.name}`] ?? []) {
        const base = { table: t.table, tableKind: t.kind, schema: s.name, dsId: ds.id, dsName: ds.name };
        out.push({ ...base, kind: t.kind, name: t.table });
        for (const c of t.columns) out.push({ ...base, kind: "column", name: c.name, columnType: c.columnType });
      }
    }
  }
  return out;
}
