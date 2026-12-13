import "./grid.css";
import { memo, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type Ref } from "react";
import { flushSync } from "react-dom";
import type { Cell, ResultColumn } from "../../api/types";
import { Icon } from "../../components/Icon";
import { Splitter } from "../../components/Splitter";
import { isMac, modKey, useStore, type MenuItem } from "../../store";
import { copyText } from "./clipboard";
import { MARK_CHANGED, MARK_DEFAULT, type GridEditing, type RowState } from "./editing";
import { formatBlock, sliceBlock, type CopyFormat } from "./copy";
import { findMatches, highlightSegments, makeMatcher, matchIndexFrom } from "./find";
import { columnsSignature, displayText, fitColumnWidth, groupDigits, initialWidths, MIN_COL_W } from "./format";
import {
  cellCount, clampSelection, columnAt, columnOffsets, inRange, moveSelection, rangeOf, selectAll, selectColumns, selectRows, visibleRange,
  type CellPos, type MoveKey, type Range, type Selection,
} from "./selection";
import { chordLetter } from "./keys";
import { ValueViewer } from "./ValueViewer";

export const GRID_ROW_H = 22;
export const GRID_HEAD_H = 26;

export interface GridSort { /** column index */ column: number; dir: "asc" | "desc" }
export interface GridCellContext { row: number; col: number; value: Cell; column: ResultColumn; /** the whole row */ cells: Cell[] }
export interface GridHighlight { text: string; caseSensitive?: boolean; exact?: boolean }
export interface ResultGridHandle {
  focus(): void;
  /** the selected rectangle, or null */
  selection(): Range | null;
}

export interface ResultGridProps {
  columns: ResultColumn[];
  rows: Cell[][];
  /** false while the grid's tab is hidden (a hidden element has no size; the grid re-measures when shown again) */
  active?: boolean;
  /** number of rows before the first one (paging): row numbers start at `rowOffset + 1` */
  rowOffset?: number;
  /** sort indicators in the header, in priority order */
  sort?: GridSort[];
  /** header click (the caller re-queries); without it a header click selects the column */
  onHeaderClick?: (col: number, e: { alt: boolean; shift: boolean }) => void;
  /** extra context-menu items for a cell, shown above the copy actions */
  cellMenu?: (ctx: GridCellContext) => MenuItem[];
  /** cells to highlight (full-text search results); the grid's own Find takes precedence while open */
  highlight?: GridHighlight | null;
  /** target of "Copy as SQL INSERT", already quoted (e.g. `` `shop`.`orders` ``) */
  insertTable?: string | null;
  /** fade the rows while newer data is loading */
  dimmed?: boolean;
  emptyText?: string;
  /** makes the cells editable: double-click / Enter edits, changes are reported to the owner (see `GridEditing`) */
  edit?: GridEditing | null;
  /** identity of the loaded data: the grid goes back to the first row when it changes (default: the `rows` array) */
  dataKey?: unknown;
  ref?: Ref<ResultGridHandle>;
}

interface RowProps {
  r: number; num: number; cells: Cell[]; state?: RowState; marks?: Uint8Array; columns: ResultColumn[]; offsets: number[]; widths: number[];
  c0: number; c1: number; gutterW: number; width: number;
  selC0: number; selC1: number; focusCol: number; curCol: number;
  match: ((c: Cell) => boolean) | null; needle: string; caseSensitive: boolean; partial: boolean;
}

const Row = memo(function Row(p: RowProps) {
  const out: ReactNode[] = [];
  for (let c = p.c0; c <= p.c1; c++) {
    const v = p.cells[c];
    let cls = "g-cell";
    if (p.columns[c].category === "number") cls += " num";
    if (c >= p.selC0 && c <= p.selC1) cls += " sel";
    if (c === p.focusCol) cls += " focus";
    const mark = p.marks ? p.marks[c] : 0;
    if (mark === MARK_CHANGED) cls += " mod";
    let content: ReactNode;
    if (mark === MARK_DEFAULT) {
      cls += " null";
      content = "<default>";
    } else if (v == null) {
      cls += " null";
      content = "<null>";
    } else {
      const text = displayText(v);
      content = text;
      if (p.match && p.match(v)) {
        cls += c === p.curCol ? " hit cur" : " hit";
        if (p.partial) {
          const segs = highlightSegments(text, p.needle, p.caseSensitive);
          if (segs.length > 1 || segs[0]?.hit) content = segs.map((s, i) => (s.hit ? <span key={i} className="g-hit">{s.text}</span> : s.text));
        }
      }
    }
    out.push(<div key={c} className={cls} style={{ left: p.gutterW + p.offsets[c], width: p.widths[c] }}>{content}</div>);
  }
  return (
    <div className={p.state ? `g-row ${p.state}` : "g-row"} style={{ top: GRID_HEAD_H + p.r * GRID_ROW_H, width: p.width }}>
      <div className={"g-num" + (p.selC0 >= 0 ? " sel" : "")} style={{ width: p.gutterW }}>{p.state === "added" ? "+" : p.num}</div>
      {out}
    </div>
  );
});

const sameRange = (a: Range, b: Range) => a.r0 === b.r0 && a.r1 === b.r1 && a.c0 === b.c0 && a.c1 === b.c1;
const samePos = (a: CellPos, b: CellPos) => a.row === b.row && a.col === b.col;
const EMPTY: Range = { r0: 0, r1: -1, c0: 0, c1: -1 };

/**
 * Data grid: virtualized rows and columns, cell / range / row selection, keyboard navigation, copy in several
 * formats, find, and a value viewer for long values. Read-only unless the owner passes `edit`; even then the grid
 * never writes anything itself — it reports the changes and shows the pending state it is given.
 */
export function ResultGrid(props: ResultGridProps) {
  const { columns, rows, active = true, rowOffset = 0, sort, onHeaderClick, cellMenu, highlight, insertTable, dimmed, emptyText = "No rows", edit } = props;
  const dataKey = props.dataKey ?? rows;
  const nRows = rows.length;
  const nCols = columns.length;
  const scrollRef = useRef<HTMLDivElement>(null);
  const findRef = useRef<HTMLInputElement>(null);

  // —— column widths: kept while the column set stays the same (paging, sorting, refresh) ——
  const signature = useMemo(() => columnsSignature(columns), [columns]);
  const [ws, setWs] = useState(() => ({ sig: signature, widths: initialWidths(columns, rows), sampled: nRows > 0, touched: false }));
  let widths = ws.widths;
  if (ws.sig !== signature || (!ws.sampled && !ws.touched && nRows > 0)) {
    widths = initialWidths(columns, rows);
    setWs({ sig: signature, widths, sampled: nRows > 0, touched: false });
  }
  const offsets = useMemo(() => columnOffsets(widths), [widths]);
  const totalW = offsets[nCols] ?? 0;
  const gutterW = Math.max(38, String(rowOffset + nRows).length * 7 + 18);

  // —— virtualization ——
  const [range, setRange] = useState<Range>(EMPTY);
  const geo = useRef({ nRows, offsets, gutterW });
  geo.current = { nRows, offsets, gutterW };
  const activeRef = useRef(active);
  const savedScroll = useRef({ top: 0, left: 0 });
  const recompute = useCallback(() => {
    const el = scrollRef.current;
    if (!el || el.clientWidth === 0 || el.clientHeight === 0) return; // hidden tab: nothing to measure
    const g = geo.current;
    const next = visibleRange(
      { top: el.scrollTop, left: el.scrollLeft, width: Math.max(0, el.clientWidth - g.gutterW), height: Math.max(0, el.clientHeight - GRID_HEAD_H) },
      GRID_ROW_H, g.nRows, g.offsets);
    setRange((prev) => (sameRange(prev, next) ? prev : next));
  }, []);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => recompute());
    ro.observe(el);
    return () => ro.disconnect();
  }, [recompute]);

  // new data: back to the first row (the horizontal position stays — the user is looking at those columns).
  // Pending edits change `rows` without changing `dataKey`: the position stays, only the selection is kept in range.
  const lastData = useRef(dataKey);
  const lastCount = useRef(nRows);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (lastData.current !== dataKey) {
      lastData.current = dataKey;
      if (el) el.scrollTop = 0;
      savedScroll.current.top = 0;
      setEditing(null);
      setSelection(clampSelection(selRef.current, rows.length, columns.length));
    } else if (lastCount.current !== rows.length) {
      if (edit && rows.length > lastCount.current && columns.length) {
        // same data, more rows: the user just added one — select it and bring it into view
        const at = { row: rows.length - 1, col: Math.min(selRef.current?.focus.col ?? 0, columns.length - 1) };
        setSelection({ anchor: at, focus: at });
        geo.current = { nRows: rows.length, offsets, gutterW };
        if (el) el.scrollTop = Math.max(0, GRID_HEAD_H + rows.length * GRID_ROW_H - el.clientHeight);
      } else {
        setSelection(clampSelection(selRef.current, rows.length, columns.length));
      }
    }
    lastCount.current = rows.length;
    recompute();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, dataKey, offsets, gutterW, recompute]);

  // shown again after being hidden: restore the scroll position and measure
  useLayoutEffect(() => {
    activeRef.current = active;
    if (!active) return;
    const el = scrollRef.current;
    if (el) {
      if (Math.abs(el.scrollTop - savedScroll.current.top) > 1) el.scrollTop = savedScroll.current.top;
      if (Math.abs(el.scrollLeft - savedScroll.current.left) > 1) el.scrollLeft = savedScroll.current.left;
    }
    recompute();
  }, [active, recompute]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el || !activeRef.current || el.clientHeight === 0) return;
    savedScroll.current = { top: el.scrollTop, left: el.scrollLeft };
    flushSync(recompute);
  };

  // —— selection ——
  const [sel, setSel] = useState<Selection | null>(null);
  const selRef = useRef<Selection | null>(null);
  const setSelection = useCallback((next: Selection | null) => {
    const cur = selRef.current;
    if (cur === next || (cur && next && samePos(cur.anchor, next.anchor) && samePos(cur.focus, next.focus))) return;
    selRef.current = next;
    setSel(next);
  }, []);

  const reveal = useCallback((p: CellPos) => {
    const el = scrollRef.current;
    if (!el) return;
    const g = geo.current;
    const viewH = el.clientHeight - GRID_HEAD_H;
    const top = p.row * GRID_ROW_H;
    if (top < el.scrollTop) el.scrollTop = top;
    else if (top + GRID_ROW_H > el.scrollTop + viewH) el.scrollTop = top + GRID_ROW_H - viewH;
    const viewW = el.clientWidth - g.gutterW;
    const left = g.offsets[p.col] ?? 0;
    const right = g.offsets[p.col + 1] ?? left;
    if (left < el.scrollLeft || right - left > viewW) el.scrollLeft = left;
    else if (right > el.scrollLeft + viewW) el.scrollLeft = right - viewW;
  }, []);

  const focusGrid = useCallback(() => scrollRef.current?.focus({ preventScroll: true }), []);
  useImperativeHandle(props.ref, () => ({ focus: focusGrid, selection: () => (selRef.current ? rangeOf(selRef.current) : null) }), [focusGrid]);

  // —— editing (only with `edit`) ——
  const [editing, setEditing] = useState<{ row: number; col: number; text: string; initial: string } | null>(null);
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const startEdit = (p: CellPos, typed?: string) => {
    if (!edit || p.row >= nRows || p.col >= nCols) return false;
    const why = edit.blocked(p.row, p.col);
    if (why !== null) { useStore.getState().notify("info", "This cell cannot be edited", why); return false; }
    const initial = rows[p.row][p.col] ?? "";
    setSelection({ anchor: p, focus: p });
    reveal(p);
    setEditing({ row: p.row, col: p.col, text: typed ?? initial, initial });
    return true;
  };
  /** Ends the edit. An untouched editor changes nothing (so opening a NULL cell does not turn it into ''). */
  const finishEdit = (commit: boolean) => {
    const cur = editingRef.current;
    if (!cur) return;
    editingRef.current = null;
    setEditing(null);
    if (commit && edit && cur.text !== cur.initial) {
      const column = columns[cur.col];
      edit.setCell(cur.row, cur.col, cur.text === "" && column.category !== "text" ? null : cur.text);
    }
  };
  useLayoutEffect(() => {
    const el = editorRef.current;
    if (!editing || !el || document.activeElement === el) return;
    el.focus({ preventScroll: true });
    // typing started the edit: the caret goes after the typed character; otherwise the whole value is selected
    if (editing.text === editing.initial) el.select(); else el.setSelectionRange(editing.text.length, editing.text.length);
  }, [editing]);
  const selectedRows = (): number[] => {
    const s = selRef.current;
    if (!s) return [];
    const g = rangeOf(s);
    const out: number[] = [];
    for (let r = g.r0; r <= g.r1; r++) out.push(r);
    return out;
  };
  const setNull = () => {
    const s = selRef.current;
    if (!edit || !s) return;
    const g = rangeOf(s);
    for (let r = g.r0; r <= g.r1; r++) for (let c = g.c0; c <= g.c1; c++) if (edit.blocked(r, c) === null) edit.setCell(r, c, null);
  };
  const addRow = () => { if (edit) { finishEdit(true); edit.addRow(); focusGrid(); } };

  // —— find ——
  const [findOpen, setFindOpen] = useState(false);
  const [findText, setFindText] = useState("");
  const [needle, setNeedle] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [cur, setCur] = useState(-1);
  useEffect(() => {
    if (!findOpen) return;
    const t = setTimeout(() => setNeedle(findText), findText.length < 3 && nRows > 20_000 ? 250 : 120);
    return () => clearTimeout(t);
  }, [findText, findOpen, nRows]);
  const finding = findOpen && needle !== "";
  const matches = useMemo(() => (finding ? findMatches(rows, needle, { caseSensitive }) : []), [finding, rows, needle, caseSensitive]);
  useEffect(() => {
    if (!finding) { setCur(-1); return; }
    const i = matchIndexFrom(matches, selRef.current?.focus ?? null);
    setCur(i);
    if (i >= 0) { setSelection({ anchor: matches[i], focus: matches[i] }); reveal(matches[i]); }
  }, [matches, finding, setSelection, reveal]);
  const stepMatch = (delta: number) => {
    if (!matches.length) return;
    const i = ((cur < 0 ? (delta > 0 ? -1 : 0) : cur) + delta + matches.length) % matches.length;
    setCur(i);
    setSelection({ anchor: matches[i], focus: matches[i] });
    reveal(matches[i]);
  };
  const openFind = () => {
    setFindOpen(true);
    setTimeout(() => { findRef.current?.focus(); findRef.current?.select(); }, 0);
  };
  const closeFind = () => { setFindOpen(false); setNeedle(""); focusGrid(); };

  const hl: GridHighlight | null = finding ? { text: needle, caseSensitive } : highlight?.text ? highlight : null;
  const hlText = hl?.text ?? "";
  const hlCase = !!hl?.caseSensitive;
  const hlExact = !!hl?.exact;
  const match = useMemo(() => (hlText ? makeMatcher(hlText, { caseSensitive: hlCase, exact: hlExact }) : null), [hlText, hlCase, hlExact]);
  const curPos = finding && cur >= 0 ? matches[cur] : null;

  // —— value viewer ——
  const [viewer, setViewer] = useState(false);
  const [viewerW, setViewerW] = useState(380);

  // —— copy ——
  const selectionText = (format: CopyFormat): string | null => {
    const s = selRef.current;
    if (!s || !nCols || !nRows) return null;
    return formatBlock(sliceBlock(columns, rows, rangeOf(s)), format, insertTable);
  };
  const copy = (format: CopyFormat) => {
    const text = selectionText(format);
    if (text !== null) void copyText(text);
  };
  /** Edit → Copy from the native menu arrives as a `copy` event instead of a key press. */
  const onCopy = (e: React.ClipboardEvent) => {
    if (e.target !== scrollRef.current) return;
    const text = selectionText("tsv");
    if (text === null) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
  };

  // —— mouse ——
  type Hit = { zone: "cell" | "gutter"; row: number; col: number };
  const hitTest = (clientX: number, clientY: number, clampToGrid = false): Hit | null => {
    const el = scrollRef.current;
    if (!el || !nRows || !nCols) return null;
    const rect = el.getBoundingClientRect();
    const vx = clientX - rect.left;
    const vy = clientY - rect.top;
    if (!clampToGrid && (vx < 0 || vy < GRID_HEAD_H || vx >= el.clientWidth || vy >= el.clientHeight)) return null;
    const rawRow = Math.floor((vy - GRID_HEAD_H + el.scrollTop) / GRID_ROW_H);
    const x = vx - gutterW + el.scrollLeft;
    if (!clampToGrid && (rawRow >= nRows || (vx >= gutterW && x >= totalW))) return null;
    const row = Math.max(0, Math.min(nRows - 1, rawRow));
    if (vx < gutterW && !clampToGrid) return { zone: "gutter", row, col: 0 };
    return { zone: "cell", row, col: columnAt(offsets, Math.max(0, x)) };
  };

  const onMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    const h = hitTest(e.clientX, e.clientY);
    if (!h) return;
    const before = selRef.current;
    const gutter = h.zone === "gutter";
    const anchorRow = e.shiftKey && before ? before.anchor.row : h.row;
    const anchor: CellPos = e.shiftKey && before ? before.anchor : { row: h.row, col: h.col };
    setSelection(gutter ? selectRows(anchorRow, h.row, nCols) : { anchor, focus: { row: h.row, col: h.col } });
    const move = (ev: MouseEvent) => {
      const el = scrollRef.current;
      if (!el) return;
      // dragging past an edge scrolls
      const rect = el.getBoundingClientRect();
      if (ev.clientY > rect.bottom - 4) el.scrollTop += GRID_ROW_H * 2;
      else if (ev.clientY < rect.top + GRID_HEAD_H) el.scrollTop -= GRID_ROW_H * 2;
      if (!gutter) {
        if (ev.clientX > rect.right - 4) el.scrollLeft += 40;
        else if (ev.clientX < rect.left + gutterW) el.scrollLeft -= 40;
      }
      const p = hitTest(ev.clientX, ev.clientY, true);
      if (!p) return;
      setSelection(gutter ? selectRows(anchorRow, p.row, nCols) : { anchor, focus: { row: p.row, col: p.col } });
    };
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };

  const onDoubleClick = (e: React.MouseEvent) => {
    const h = hitTest(e.clientX, e.clientY);
    if (h?.zone !== "cell") return;
    // an editable cell is edited in place; everything else opens in the value viewer
    if (edit && edit.blocked(h.row, h.col) === null) startEdit({ row: h.row, col: h.col });
    else setViewer(true);
  };

  const copyItems = (): MenuItem[] => {
    const s = selRef.current;
    const n = s ? cellCount(rangeOf(s)) : 0;
    return [
      { label: n > 1 ? `Copy ${groupDigits(n)} Cells` : "Copy", shortcut: `${modKey}C`, disabled: !s, onClick: () => copy("tsv") },
      { label: "Copy with Headers", shortcut: isMac ? "⇧⌘C" : "Ctrl+Shift+C", disabled: !s, onClick: () => copy("tsv-header") },
      {
        label: "Copy as", disabled: !s, submenu: [
          { label: "CSV", onClick: () => copy("csv") },
          { label: "CSV with Headers", onClick: () => copy("csv-header") },
          { label: "TSV", onClick: () => copy("tsv") },
          { label: "TSV with Headers", onClick: () => copy("tsv-header") },
          { label: "JSON", onClick: () => copy("json") },
          { label: "SQL INSERT", onClick: () => copy("insert") },
        ],
      },
    ];
  };

  /** When a context menu closes, keyboard focus goes back to the grid (unless the action moved it elsewhere). */
  const refocusAfterMenu = () => {
    const un = useStore.subscribe((s) => {
      if (s.menu) return;
      un();
      setTimeout(() => { if (document.activeElement === document.body || document.activeElement === null) focusGrid(); }, 0);
    });
  };

  const onContextMenu = (e: React.MouseEvent) => {
    const h = hitTest(e.clientX, e.clientY);
    if (!h) return;
    e.preventDefault();
    const s = selRef.current;
    if (h.zone === "gutter") {
      const g = s && rangeOf(s);
      if (!g || h.row < g.r0 || h.row > g.r1 || g.c0 !== 0 || g.c1 !== nCols - 1) setSelection(selectRows(h.row, h.row, nCols));
    } else if (!s || !inRange(rangeOf(s), h.row, h.col)) {
      setSelection({ anchor: { row: h.row, col: h.col }, focus: { row: h.row, col: h.col } });
    }
    const items: MenuItem[] = [];
    if (edit) {
      const g = rangeOf(selRef.current!);
      const many = g.r1 > g.r0;
      if (h.zone === "cell") {
        items.push(
          { label: "Edit", shortcut: "Enter", disabled: edit.blocked(h.row, h.col) !== null, onClick: () => { startEdit({ row: h.row, col: h.col }); } },
          { label: "Set NULL", shortcut: isMac ? "⌥⌘N" : "Ctrl+Alt+N", onClick: setNull },
        );
      }
      items.push(
        { label: "Revert Selected", shortcut: isMac ? "⌥⌘Z" : "Ctrl+Alt+Z", disabled: !edit.dirty, onClick: () => edit.revert(g) },
        { separator: true },
        { label: "Add Row", shortcut: isMac ? "⌘N" : "Alt+Insert", onClick: addRow },
        { label: many ? `Delete ${groupDigits(g.r1 - g.r0 + 1)} Rows` : "Delete Row", shortcut: isMac ? "⌘⌫" : "Ctrl+Y", danger: true, onClick: () => edit.deleteRows(selectedRows()) },
        { separator: true },
      );
    }
    if (h.zone === "cell" && cellMenu) {
      const extra = cellMenu({ row: h.row, col: h.col, value: rows[h.row][h.col], column: columns[h.col], cells: rows[h.row] });
      if (extra.length) items.push(...extra, { separator: true });
    }
    items.push(...copyItems(), { separator: true });
    if (h.zone === "cell") items.push({ label: "View Value", shortcut: "Space", onClick: () => { setSelection({ anchor: { row: h.row, col: h.col }, focus: { row: h.row, col: h.col } }); setViewer(true); } });
    items.push({ label: "Find…", shortcut: `${modKey}F`, onClick: openFind }, { label: "Select All", shortcut: `${modKey}A`, onClick: () => setSelection(selectAll(nRows, nCols)) });
    focusGrid();
    refocusAfterMenu();
    useStore.getState().showMenu(e.clientX, e.clientY, items);
  };

  // —— header ——
  const setWidth = (c: number, w: number) => setWs((s) => {
    const next = s.widths.slice();
    next[c] = Math.max(MIN_COL_W, Math.round(w));
    return { ...s, widths: next, touched: true };
  });
  const fit = (c: number) => setWidth(c, fitColumnWidth(columns[c], rows, c, { from: Math.max(0, range.r0 - 500), sample: 2000, max: 900 }));
  const fitAll = () => setWs((s) => ({ ...s, touched: true, widths: columns.map((col, c) => fitColumnWidth(col, rows, c, { from: Math.max(0, range.r0 - 500), sample: 2000, max: 900 })) }));
  const [resizing, setResizing] = useState(-1);
  const startResize = (e: React.MouseEvent, c: number) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widths[c];
    setResizing(c);
    const move = (ev: MouseEvent) => setWidth(c, startW + ev.clientX - startX);
    const up = () => { window.removeEventListener("mousemove", move); window.removeEventListener("mouseup", up); document.body.style.cursor = ""; setResizing(-1); };
    document.body.style.cursor = "col-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  };
  const headerClick = (c: number, e: React.MouseEvent) => {
    if (onHeaderClick) { onHeaderClick(c, { alt: e.altKey, shift: e.shiftKey }); return; }
    if (!nRows) return;
    const s = selRef.current;
    setSelection(e.shiftKey && s ? selectColumns(s.anchor.col, c, nRows) : selectColumns(c, c, nRows));
    focusGrid();
  };
  const headerMenu = (c: number, e: React.MouseEvent) => {
    e.preventDefault();
    refocusAfterMenu();
    useStore.getState().showMenu(e.clientX, e.clientY, [
      { label: "Copy Column Name", onClick: () => { void copyText(columns[c].name); } },
      { label: "Select Column", disabled: !nRows, onClick: () => { setSelection(selectColumns(c, c, nRows)); focusGrid(); } },
      { separator: true },
      { label: "Fit Column Width", onClick: () => fit(c) },
      { label: "Fit All Columns", onClick: fitAll },
    ]);
  };

  // —— keyboard ——
  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const key = e.key;
    const letter = mod ? chordLetter(e) : "";
    if (mod && !e.altKey && !e.shiftKey && letter === "f") { e.preventDefault(); e.stopPropagation(); openFind(); return; }
    if (e.target !== scrollRef.current) return;
    if (key === "Escape") {
      if (viewer) { setViewer(false); e.stopPropagation(); }
      else if (findOpen) { closeFind(); e.stopPropagation(); }
      else if (sel && !samePos(sel.anchor, sel.focus)) setSelection({ anchor: sel.focus, focus: sel.focus });
      return;
    }
    if (edit) {
      const code = mod && e.altKey ? chordLetter({ key: "", code: e.code }) : "";
      if (mod && key === "Enter") { e.preventDefault(); edit.submit(); return; }
      if ((isMac && mod && !e.altKey && !e.shiftKey && letter === "n") || (e.altKey && key === "Insert")) { e.preventDefault(); addRow(); return; }
      if (nRows && nCols) {
        if (code === "n") { e.preventDefault(); setNull(); return; }
        if (code === "z") { e.preventDefault(); if (selRef.current) edit.revert(rangeOf(selRef.current)); return; }
        if ((mod && (key === "Backspace" || key === "Delete")) || (!isMac && mod && letter === "y")) { e.preventDefault(); edit.deleteRows(selectedRows()); return; }
        if (!mod && (key === "Enter" || key === "F2")) {
          e.preventDefault();
          startEdit(selRef.current?.focus ?? { row: 0, col: 0 });
          return;
        }
        // typing replaces the value (not while an input method is composing: the editor would miss the first key)
        if (!mod && !e.ctrlKey && !e.altKey && key.length === 1 && key !== " " && !e.nativeEvent.isComposing && e.keyCode !== 229 && selRef.current) {
          if (startEdit(selRef.current.focus, key)) e.preventDefault();
          return;
        }
      }
    }
    if (!nRows || !nCols) return;
    if (letter === "a") { e.preventDefault(); setSelection(selectAll(nRows, nCols)); return; }
    if (letter === "c") { e.preventDefault(); copy(e.shiftKey ? "tsv-header" : "tsv"); return; }
    if (key === " " || key === "Enter" || key === "F4") {
      e.preventDefault();
      if (!selRef.current) setSelection({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
      setViewer(key === " " ? (v) => !v : true);
      return;
    }
    if (key === "ArrowUp" || key === "ArrowDown" || key === "ArrowLeft" || key === "ArrowRight" || key === "Home" || key === "End" || key === "PageUp" || key === "PageDown") {
      e.preventDefault();
      const el = scrollRef.current;
      const page = el ? Math.floor((el.clientHeight - GRID_HEAD_H) / GRID_ROW_H) - 1 : 10;
      const base = selRef.current ?? { anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } };
      const next = selRef.current ? moveSelection(base, key as MoveKey, { rows: nRows, cols: nCols, page, extend: e.shiftKey, mod }) : base;
      setSelection(next);
      reveal(next.focus);
    }
  };

  // —— render ——
  const g = sel ? rangeOf(sel) : null;
  const r0 = range.r0;
  const r1 = Math.min(range.r1, nRows - 1);
  const c0 = range.c0;
  const c1 = Math.min(range.c1, nCols - 1);
  const rowEls: ReactNode[] = [];
  for (let r = r0; r <= r1; r++) {
    const inSel = !!g && r >= g.r0 && r <= g.r1;
    rowEls.push(
      <Row key={r} r={r} num={rowOffset + r + 1} cells={rows[r]} state={edit?.rowState[r]} marks={edit?.marks[r]} columns={columns} offsets={offsets} widths={widths}
        c0={c0} c1={c1} gutterW={gutterW} width={gutterW + totalW}
        selC0={inSel ? g.c0 : -1} selC1={inSel ? g.c1 : -1}
        focusCol={sel && sel.focus.row === r ? sel.focus.col : -1}
        curCol={curPos && curPos.row === r ? curPos.col : -1}
        match={match} needle={hlText} caseSensitive={hlCase} partial={!hlExact} />,
    );
  }
  const sortOf = (c: number) => { const i = sort ? sort.findIndex((s) => s.column === c) : -1; return i < 0 ? null : { dir: sort![i].dir, order: i + 1 }; };
  const colSelected = (c: number) => !!g && nRows > 0 && g.r0 === 0 && g.r1 === nRows - 1 && c >= g.c0 && c <= g.c1 && !(g.c0 === 0 && g.c1 === nCols - 1 && nCols > 1);
  const headEls: ReactNode[] = [];
  for (let c = c0; c <= c1; c++) {
    const col = columns[c];
    const so = sortOf(c);
    headEls.push(
      <div key={c} className={"g-hcell" + (onHeaderClick ? " clickable" : "") + (colSelected(c) ? " colsel" : "") + (so ? " sorted" : "")}
        style={{ left: gutterW + offsets[c], width: widths[c] }}
        title={`${col.name} — ${col.typeName}${col.table ? ` (${col.table})` : ""}${onHeaderClick ? `\nClick to sort, ${isMac ? "⌥" : "Alt+"}click to add to the sort order` : ""}`}
        onClick={(e) => headerClick(c, e)} onContextMenu={(e) => headerMenu(c, e)}>
        <span className="g-hname">{col.name}</span>
        {so && <span className="g-hsort"><Icon name={so.dir === "asc" ? "sortAsc" : "sortDesc"} size={12} />{sort!.length > 1 ? so.order : ""}</span>}
        <span className="g-htype">{col.typeName.toLowerCase()}</span>
      </div>,
      <div key={`r${c}`} className={"g-resize" + (resizing === c ? " dragging" : "")} style={{ left: gutterW + offsets[c + 1] - 5 }}
        onMouseDown={(e) => startResize(e, c)} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => { e.stopPropagation(); fit(c); }} />,
    );
  }

  const focus = sel?.focus;
  return (
    <div className="g-root" onKeyDown={onKeyDown}>
      {findOpen && (
        <div className="g-find">
          <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
            <span className="muted" style={{ position: "absolute", left: 7, top: 5 }}><Icon name="search" size={14} /></span>
            <input ref={findRef} value={findText} placeholder="Find in results" spellCheck={false}
              className={finding && matches.length === 0 ? "nomatch" : undefined}
              onChange={(e) => setFindText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") { e.preventDefault(); if (needle !== findText) setNeedle(findText); else stepMatch(e.shiftKey ? -1 : 1); }
                else if (e.key === "ArrowDown") { e.preventDefault(); stepMatch(1); }
                else if (e.key === "ArrowUp") { e.preventDefault(); stepMatch(-1); }
                else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeFind(); }
              }} />
          </div>
          <button className={"icon-btn" + (caseSensitive ? " active" : "")} title="Match Case" style={{ fontSize: 12, fontWeight: 600 }} onClick={() => setCaseSensitive((v) => !v)}>Aa</button>
          <span className="g-find-count">
            {!finding ? "" : matches.length === 0 ? "0 results" : `${cur >= 0 ? groupDigits(cur + 1) : "–"}/${groupDigits(matches.length)}${matches.length >= 100_000 ? "+" : ""}`}
          </span>
          <button className="icon-btn" title="Previous Occurrence (⇧Enter)" disabled={!matches.length} onClick={() => stepMatch(-1)}><Icon name="arrowUp" size={14} /></button>
          <button className="icon-btn" title="Next Occurrence (Enter)" disabled={!matches.length} onClick={() => stepMatch(1)}><Icon name="arrowDown" size={14} /></button>
          <span style={{ flex: 1 }} />
          <button className="icon-btn" title="Close (Esc)" onClick={closeFind}><Icon name="close" size={14} /></button>
        </div>
      )}
      <div className="g-body">
        <div ref={scrollRef} className="g-scroll" tabIndex={0} onScroll={onScroll} onMouseDown={onMouseDown} onDoubleClick={onDoubleClick} onContextMenu={onContextMenu} onCopy={onCopy}>
          {nCols === 0 ? <div className="g-empty">{emptyText}</div> : (
            <div className={"g-canvas" + (dimmed ? " dimmed" : "")} style={{ width: gutterW + totalW, minWidth: "100%", height: nRows ? GRID_HEAD_H + nRows * GRID_ROW_H : undefined }}>
              <div className="g-head">
                <div className="g-corner" style={{ width: gutterW }} title="Select All" onClick={() => { if (nRows) { setSelection(selectAll(nRows, nCols)); focusGrid(); } }} />
                {headEls}
              </div>
              {rowEls}
              {editing && editing.row < nRows && editing.col < nCols && (
                <textarea ref={editorRef} className={"g-editor" + (columns[editing.col].category === "number" ? " num" : "")} value={editing.text}
                  spellCheck={false} autoCapitalize="off" autoCorrect="off" wrap="off"
                  style={{
                    left: gutterW + offsets[editing.col], top: GRID_HEAD_H + editing.row * GRID_ROW_H,
                    width: Math.max(widths[editing.col], 120),
                    height: Math.min(8, editing.text.split("\n").length) * (GRID_ROW_H - 4) + 4,
                  }}
                  onChange={(e) => setEditing((cur) => (cur ? { ...cur, text: e.target.value } : cur))}
                  onMouseDown={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.stopPropagation()}
                  onBlur={() => finishEdit(true)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return; // the key belongs to the input method
                    const at = { row: editing.row, col: editing.col };
                    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finishEdit(false); focusGrid(); }
                    else if (e.key === "Enter" && !e.shiftKey && !e.altKey) {
                      e.preventDefault(); e.stopPropagation();
                      finishEdit(true); focusGrid();
                      if (isMac ? e.metaKey : e.ctrlKey) edit?.submit();
                    } else if (e.key === "Enter" && e.altKey) {
                      // ⌥Enter inserts a line break like ⇧Enter (the browser only does it for ⇧Enter)
                      e.preventDefault();
                      const el = e.currentTarget;
                      const text = el.value.slice(0, el.selectionStart) + "\n" + el.value.slice(el.selectionEnd);
                      const caret = el.selectionStart + 1;
                      setEditing((cur) => (cur ? { ...cur, text } : cur));
                      requestAnimationFrame(() => editorRef.current?.setSelectionRange(caret, caret));
                    } else if (e.key === "Tab") {
                      e.preventDefault(); e.stopPropagation();
                      finishEdit(true); focusGrid();
                      const next = { row: at.row, col: Math.max(0, Math.min(nCols - 1, at.col + (e.shiftKey ? -1 : 1))) };
                      setSelection({ anchor: next, focus: next });
                      reveal(next);
                    }
                  }} />
              )}
              {nRows === 0 && <div className="g-empty">{emptyText}</div>}
            </div>
          )}
        </div>
        {viewer && (
          <>
            <Splitter dir="x" invert onDrag={(d) => setViewerW((w) => Math.max(220, Math.min(1200, w + d)))} />
            <ValueViewer width={viewerW} onClose={() => { setViewer(false); focusGrid(); }}
              column={focus ? columns[focus.col] : undefined} value={focus && rows[focus.row] ? rows[focus.row][focus.col] : undefined}
              rowNumber={focus ? rowOffset + focus.row + 1 : 0} />
          </>
        )}
      </div>
    </div>
  );
}
