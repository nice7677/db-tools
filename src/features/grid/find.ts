import type { Cell } from "../../api/types";
import type { CellPos } from "./selection";

export interface FindOptions {
  caseSensitive?: boolean;
  /** the whole value must equal the text (used to highlight exact-match search results) */
  exact?: boolean;
}

/** Predicate for one cell. NULL never matches; an empty needle matches nothing. */
export function makeMatcher(needle: string, opts: FindOptions = {}): (cell: Cell) => boolean {
  if (!needle) return () => false;
  if (opts.caseSensitive) return opts.exact ? (c) => c === needle : (c) => c !== null && c.includes(needle);
  const n = needle.toLowerCase();
  if (opts.exact) return (c) => c !== null && c.length === needle.length && c.toLowerCase() === n;
  return (c) => c !== null && (c.includes(needle) || c.toLowerCase().includes(n));
}

/** Matching cells in reading order: row by row, left to right. Stops after `limit` matches. */
export function findMatches(rows: Cell[][], needle: string, opts: FindOptions = {}, limit = 100_000): CellPos[] {
  const out: CellPos[] = [];
  if (!needle) return out;
  const match = makeMatcher(needle, opts);
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    for (let c = 0; c < row.length; c++) {
      if (match(row[c])) {
        out.push({ row: r, col: c });
        if (out.length >= limit) return out;
      }
    }
  }
  return out;
}

/** Index of the first match at or after `from` in reading order (wraps to 0); -1 when there are none. */
export function matchIndexFrom(matches: CellPos[], from: CellPos | null): number {
  if (!matches.length) return -1;
  if (!from) return 0;
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const m = matches[mid];
    if (m.row < from.row || (m.row === from.row && m.col < from.col)) lo = mid + 1; else hi = mid;
  }
  return lo === matches.length ? 0 : lo;
}

export interface Segment { text: string; hit: boolean }

/** Splits the displayed text into plain and matching parts for highlighting. */
export function highlightSegments(text: string, needle: string, caseSensitive = false): Segment[] {
  if (!needle) return [{ text, hit: false }];
  const hay = caseSensitive ? text : text.toLowerCase();
  const n = caseSensitive ? needle : needle.toLowerCase();
  // lower-casing can change the length of unusual characters; fall back to "no partial highlight" then
  if (hay.length !== text.length || n.length !== needle.length) return [{ text, hit: false }];
  const out: Segment[] = [];
  let at = 0;
  for (;;) {
    const i = hay.indexOf(n, at);
    if (i < 0) break;
    if (i > at) out.push({ text: text.slice(at, i), hit: false });
    out.push({ text: text.slice(i, i + n.length), hit: true });
    at = i + n.length;
  }
  if (at < text.length) out.push({ text: text.slice(at), hit: false });
  return out;
}
