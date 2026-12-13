// Pure editor-tab logic (no React, no store) so it can be unit-tested.
import type { Tab } from "../tabs";

type HasId = { id: string };

/**
 * Tab to activate after closing `closing`, IntelliJ style: the active tab stays if it survives,
 * otherwise the nearest surviving tab on its left, else the first surviving tab on its right.
 */
export function nextTabAfterClose(tabs: readonly HasId[], activeId: string | null, closing: readonly string[]): string | null {
  const gone = new Set(closing);
  if (activeId !== null && !gone.has(activeId) && tabs.some((t) => t.id === activeId)) return activeId;
  const at = tabs.findIndex((t) => t.id === activeId);
  if (at < 0) return tabs.find((t) => !gone.has(t.id))?.id ?? null;
  for (let i = at - 1; i >= 0; i--) if (!gone.has(tabs[i].id)) return tabs[i].id;
  for (let i = at + 1; i < tabs.length; i++) if (!gone.has(tabs[i].id)) return tabs[i].id;
  return null;
}

/** Next (`dir = 1`) or previous (`dir = -1`) tab, wrapping around. */
export function cycleTab(tabs: readonly HasId[], activeId: string | null, dir: 1 | -1): string | null {
  if (tabs.length === 0) return null;
  const at = tabs.findIndex((t) => t.id === activeId);
  if (at < 0) return tabs[dir === 1 ? 0 : tabs.length - 1].id;
  return tabs[(at + dir + tabs.length) % tabs.length].id;
}

/** Ids closed by "Close Others". */
export function otherTabIds(tabs: readonly HasId[], keepId: string): string[] {
  return tabs.filter((t) => t.id !== keepId).map((t) => t.id);
}

/**
 * Tabs whose title alone is ambiguous: another open tab has the same title but belongs to a different
 * data source (e.g. `orders` of two servers). Those get the data source name appended in the tab bar.
 */
export function ambiguousTabIds(tabs: readonly Tab[]): Set<string> {
  const byTitle = new Map<string, Tab[]>();
  for (const t of tabs) byTitle.set(t.title, [...(byTitle.get(t.title) ?? []), t]);
  const out = new Set<string>();
  for (const group of byTitle.values()) {
    if (new Set(group.map((t) => t.spec.dsId)).size > 1) group.forEach((t) => out.add(t.id));
  }
  return out;
}

/** Tooltip of a tab: what it shows and where it lives, e.g. "local-mariadb — shop.orders". */
export function tabTooltip(tab: Tab, dsName: string | undefined): string {
  const ds = dsName ?? "(removed data source)";
  const s = tab.spec;
  switch (s.kind) {
    case "console": return `${ds} — ${tab.title}${s.schema ? ` (${s.schema})` : ""}`;
    case "table": return `${ds} — ${s.schema}.${s.table}${s.where ? ` WHERE ${s.where}` : ""}`;
    case "ddl": return `${ds} — DDL of ${s.schema}.${s.name}`;
    case "search": return `${ds} — full-text search in ${s.schema}`;
  }
}
