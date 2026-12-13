// Execution history of the query consoles: the last 500 statements, kept in localStorage.
import { create } from "zustand";

export interface HistoryEntry {
  id: string;
  dsId: string;
  /** name at the time of execution (the data source may be renamed or removed later) */
  dsName: string;
  schema: string | null;
  sql: string;
  /** epoch milliseconds */
  at: number;
  elapsedMs: number;
  ok: boolean;
  /** error text when it failed */
  error?: string;
}

export const HISTORY_KEY = "db-tools.history";
export const HISTORY_LIMIT = 500;
/** Longer statements (pasted dumps) are not recorded: they would crowd everything else out of the storage. */
export const MAX_STATEMENT_CHARS = 50_000;

/**
 * Adds an entry at the front (newest first). Running the same statement on the same data source again and again
 * keeps one entry — the latest run — instead of filling the history with copies.
 */
export function addEntry(list: HistoryEntry[], e: HistoryEntry): HistoryEntry[] {
  if (!e.sql.trim() || e.sql.length > MAX_STATEMENT_CHARS) return list;
  const top = list[0];
  const rest = top && top.dsId === e.dsId && top.sql.trim() === e.sql.trim() ? list.slice(1) : list;
  return [e, ...rest].slice(0, HISTORY_LIMIT);
}

/** Entries whose statement (or data source / schema name) contains every word of the query, case-insensitively. */
export function filterHistory(list: HistoryEntry[], query: string, dsId?: string | null): HistoryEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return list.filter((e) => {
    if (dsId && e.dsId !== dsId) return false;
    if (!words.length) return true;
    const hay = `${e.sql}\n${e.dsName}\n${e.schema ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
}

function isEntry(v: unknown): v is HistoryEntry {
  const e = v as Partial<HistoryEntry> | null;
  return !!e && typeof e.sql === "string" && typeof e.dsId === "string" && typeof e.at === "number";
}

export function parseHistory(raw: string | null): HistoryEntry[] {
  try {
    const v = JSON.parse(raw ?? "null");
    if (!Array.isArray(v)) return [];
    return v.filter(isEntry).slice(0, HISTORY_LIMIT).map((e, i) => ({
      id: typeof e.id === "string" ? e.id : `h${i}`, dsId: e.dsId, dsName: typeof e.dsName === "string" ? e.dsName : "", schema: typeof e.schema === "string" ? e.schema : null,
      sql: e.sql, at: e.at, elapsedMs: typeof e.elapsedMs === "number" ? e.elapsedMs : 0, ok: e.ok !== false, error: typeof e.error === "string" ? e.error : undefined,
    }));
  } catch {
    return [];
  }
}

function load(): HistoryEntry[] {
  if (typeof window === "undefined") return []; // tests / non-browser
  try { return parseHistory(localStorage.getItem(HISTORY_KEY)); } catch { return []; }
}

function save(list: HistoryEntry[]) {
  // if the storage is full, keep the newer half rather than nothing
  for (let keep = list; ; keep = keep.slice(0, Math.floor(keep.length / 2))) {
    try { localStorage.setItem(HISTORY_KEY, JSON.stringify(keep)); return; } catch { if (keep.length <= 1) return; }
  }
}

interface HistoryState {
  entries: HistoryEntry[];
  add(e: HistoryEntry): void;
  clear(): void;
}

export const useHistory = create<HistoryState>((set, get) => ({
  entries: load(),
  add(e) {
    const entries = addEntry(get().entries, e);
    if (entries === get().entries) return;
    set({ entries });
    save(entries);
  },
  clear() {
    set({ entries: [] });
    try { localStorage.removeItem(HISTORY_KEY); } catch { /* storage unavailable */ }
  },
}));

// another window ran something: show it here too
if (typeof window !== "undefined") {
  window.addEventListener("storage", (ev) => { if (ev.key === HISTORY_KEY) useHistory.setState({ entries: parseHistory(ev.newValue) }); });
}
