import type { Cell, ResultColumn } from "../../api/types";

/** A grid cell never renders more than this many characters; the value viewer shows everything. */
export const MAX_CELL_CHARS = 300;

/** One-line text for a grid cell: at most `MAX_CELL_CHARS` characters, line breaks shown as `↵`, tabs as `→`. */
export function displayText(v: string): string {
  const cut = v.length > MAX_CELL_CHARS;
  const s = (cut ? v.slice(0, MAX_CELL_CHARS) : v).replace(/\r\n|\r|\n/g, "↵").replace(/\t/g, "→");
  return cut ? s + "…" : s;
}

/** `12345` → `12,345` without going through a JS number (COUNT(*) arrives as text). */
export function groupDigits(n: string | number): string {
  const s = String(n);
  const m = /^(-?)(\d+)(\..*)?$/.exec(s);
  return m ? m[1] + m[2].replace(/\B(?=(\d{3})+$)/g, ",") + (m[3] ?? "") : s;
}

export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)} s`;
  const m = Math.floor(ms / 60_000);
  return `${m} m ${Math.round((ms - m * 60_000) / 1000)} s`;
}

export const plural = (n: number, one: string, many = one + "s") => `${groupDigits(n)} ${n === 1 ? one : many}`;

// —— column widths ————————————————————————————————————————————————————————————————————————

export const MIN_COL_W = 40;
export const MAX_AUTO_COL_W = 420;
const CELL_PAD = 17; // 8px padding on both sides + the 1px grid line

/** Rough width of text in the 12px monospace cell font, for when a canvas is not available. */
function approxWidth(s: string): number {
  let w = 0;
  for (let i = 0; i < s.length; i++) w += s.charCodeAt(i) > 0x2e7f ? 12.4 : 7.25;
  return w;
}

let ctx: CanvasRenderingContext2D | null | undefined;
function measurer(font: string): (s: string) => number {
  if (ctx === undefined) {
    try { ctx = typeof document !== "undefined" ? document.createElement("canvas").getContext("2d") : null; } catch { ctx = null; }
  }
  if (!ctx) return approxWidth;
  const c = ctx;
  c.font = font;
  return (s) => c.measureText(s).width;
}

export const CELL_FONT = '12px "JetBrains Mono", "SF Mono", Menlo, Consolas, "D2Coding", monospace';
export const HEAD_FONT = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", "Inter", "Noto Sans KR", Roboto, sans-serif';

function headerWidth(c: ResultColumn): number {
  const m = measurer(HEAD_FONT);
  return m(c.name) + (c.typeName ? m(c.typeName.toLowerCase()) * 0.92 + 8 : 0) + 30; // padding + room for the sort arrow
}

/** Width that fits the header and the widest of the sampled values of column `col`. */
export function fitColumnWidth(column: ResultColumn, rows: Cell[][], col: number, opts: { from?: number; sample?: number; max?: number } = {}): number {
  const from = opts.from ?? 0;
  const to = Math.min(rows.length, from + (opts.sample ?? 200));
  const m = measurer(CELL_FONT);
  let w = 0;
  for (let r = from; r < to; r++) {
    const v = rows[r][col];
    const s = v === null ? "<null>" : displayText(v);
    // cannot beat the widest so far even if every character were a wide one: skip the measurement
    if (s.length * 13 <= w) continue;
    w = Math.max(w, m(s));
  }
  // +2: sub-pixel text widths must not end in an ellipsis
  return Math.ceil(Math.max(MIN_COL_W, Math.min(opts.max ?? MAX_AUTO_COL_W, Math.max(w + CELL_PAD + 2, headerWidth(column)))));
}

export function initialWidths(columns: ResultColumn[], rows: Cell[][]): number[] {
  return columns.map((c, i) => fitColumnWidth(c, rows, i, { sample: 100 }));
}

/** Identity of a column set: same names and types → keep the user's column widths across reloads. */
export const columnsSignature = (columns: ResultColumn[]) => columns.map((c) => `${c.name}\u0001${c.typeName}`).join("\u0002");
