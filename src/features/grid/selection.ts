export interface CellPos { row: number; col: number }

/** A rectangular selection: `anchor` is where it started, `focus` is the current cell (keyboard moves it). */
export interface Selection { anchor: CellPos; focus: CellPos }

export interface Range { r0: number; r1: number; c0: number; c1: number }

export function rangeOf(sel: Selection): Range {
  return {
    r0: Math.min(sel.anchor.row, sel.focus.row), r1: Math.max(sel.anchor.row, sel.focus.row),
    c0: Math.min(sel.anchor.col, sel.focus.col), c1: Math.max(sel.anchor.col, sel.focus.col),
  };
}

export const inRange = (g: Range, row: number, col: number) => row >= g.r0 && row <= g.r1 && col >= g.c0 && col <= g.c1;

export const cellCount = (g: Range) => (g.r1 - g.r0 + 1) * (g.c1 - g.c0 + 1);

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

export type MoveKey = "ArrowUp" | "ArrowDown" | "ArrowLeft" | "ArrowRight" | "Home" | "End" | "PageUp" | "PageDown";

/**
 * Keyboard navigation. `extend` (Shift) keeps the anchor; `mod` (⌘/Ctrl) jumps to the edge
 * (for Home/End: to the first/last row as well). `page` is the number of fully visible rows.
 */
export function moveSelection(sel: Selection, key: MoveKey, o: { rows: number; cols: number; page: number; extend: boolean; mod: boolean }): Selection {
  let { row, col } = sel.focus;
  const lastRow = o.rows - 1;
  const lastCol = o.cols - 1;
  switch (key) {
    case "ArrowUp": row = o.mod ? 0 : row - 1; break;
    case "ArrowDown": row = o.mod ? lastRow : row + 1; break;
    case "ArrowLeft": col = o.mod ? 0 : col - 1; break;
    case "ArrowRight": col = o.mod ? lastCol : col + 1; break;
    case "Home": col = 0; if (o.mod) row = 0; break;
    case "End": col = lastCol; if (o.mod) row = lastRow; break;
    case "PageUp": row -= Math.max(1, o.page); break;
    case "PageDown": row += Math.max(1, o.page); break;
  }
  const focus = { row: clamp(row, 0, Math.max(0, lastRow)), col: clamp(col, 0, Math.max(0, lastCol)) };
  return { anchor: o.extend ? sel.anchor : focus, focus };
}

/** Whole rows `from..to`; the focus is the first cell of row `to`. */
export function selectRows(from: number, to: number, cols: number): Selection {
  return { anchor: { row: from, col: Math.max(0, cols - 1) }, focus: { row: to, col: 0 } };
}

/** Whole columns `from..to`; the focus is the first cell of column `to`. */
export function selectColumns(from: number, to: number, rows: number): Selection {
  return { anchor: { row: Math.max(0, rows - 1), col: from }, focus: { row: 0, col: to } };
}

export function selectAll(rows: number, cols: number): Selection {
  return { anchor: { row: Math.max(0, rows - 1), col: Math.max(0, cols - 1) }, focus: { row: 0, col: 0 } };
}

/** Keeps a selection valid after the data changed (fewer rows/columns); null when nothing is left. */
export function clampSelection(sel: Selection | null, rows: number, cols: number): Selection | null {
  if (!sel || rows === 0 || cols === 0) return null;
  const fix = (p: CellPos) => ({ row: clamp(p.row, 0, rows - 1), col: clamp(p.col, 0, cols - 1) });
  return { anchor: fix(sel.anchor), focus: fix(sel.focus) };
}

/** Prefix sums of the column widths: `offsets[i]` is the left edge of column i, the last entry the total width. */
export function columnOffsets(widths: number[]): number[] {
  const out = new Array<number>(widths.length + 1);
  out[0] = 0;
  for (let i = 0; i < widths.length; i++) out[i + 1] = out[i] + widths[i];
  return out;
}

/** Index of the column containing x (clamped to the first/last column). */
export function columnAt(offsets: number[], x: number): number {
  let lo = 0;
  let hi = offsets.length - 2;
  if (hi < 0) return 0;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offsets[mid] <= x) lo = mid; else hi = mid - 1;
  }
  return lo;
}

export interface Viewport { top: number; left: number; width: number; height: number }

/**
 * Rows and columns to render for a viewport (in content coordinates, sticky header/gutter already subtracted),
 * with a few extra on every side so fast scrolling does not show blanks.
 */
export function visibleRange(v: Viewport, rowH: number, rows: number, offsets: number[], overscanRows = 12, overscanCols = 2): Range {
  const cols = offsets.length - 1;
  const r0 = Math.max(0, Math.floor(v.top / rowH) - overscanRows);
  const r1 = Math.min(rows - 1, Math.ceil((v.top + v.height) / rowH) + overscanRows);
  const c0 = Math.max(0, columnAt(offsets, v.left) - overscanCols);
  const c1 = Math.min(cols - 1, columnAt(offsets, v.left + v.width) + overscanCols);
  return { r0, r1, c0, c1 };
}
