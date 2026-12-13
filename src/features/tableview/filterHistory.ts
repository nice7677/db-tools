// Recently applied WHERE filters per table (for the ↓ history of the filter bar).
const KEY = "db-tools.filters";
const PER_TABLE = 20;
const MAX_TABLES = 200;

type Store = Record<string, string[]>;

function read(): Store {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "null");
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Store) : {};
  } catch {
    return {};
  }
}

export const filterKey = (dsId: string, schema: string, table: string) => `${dsId}/${schema}/${table}`;

export function loadFilterHistory(key: string): string[] {
  const list = read()[key];
  return Array.isArray(list) ? list.filter((s) => typeof s === "string") : [];
}

/** Most recent first, no duplicates. */
export function pushFilter(list: string[], where: string): string[] {
  const w = where.trim();
  if (!w) return list;
  return [w, ...list.filter((x) => x !== w)].slice(0, PER_TABLE);
}

export function saveFilter(key: string, where: string): string[] {
  const all = read();
  const next = pushFilter(Array.isArray(all[key]) ? all[key] : [], where);
  delete all[key];
  const entries = [[key, next] as const, ...Object.entries(all)].slice(0, MAX_TABLES);
  try { localStorage.setItem(KEY, JSON.stringify(Object.fromEntries(entries))); } catch { /* storage unavailable */ }
  return next;
}
