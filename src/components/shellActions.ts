// Actions shared by the toolbar, the shortcuts, the tree and the Go to Table popup.
import { openDataSources } from "../features/datasources/dialogStore";
import { useTree } from "../features/tree/treeStore";
import { invalidateMeta } from "../meta";
import { useStore } from "../store";
import { cycleTab } from "./tabsLogic";

/**
 * The data source an action without an explicit target applies to: the current one (last selected in the tree
 * or shown by the last activated tab), else the first connected one, else the first one.
 */
export function currentDsId(): string | null {
  const { dataSources, connections } = useStore.getState();
  const ctx = useTree.getState().contextDsId;
  if (ctx && dataSources.some((d) => d.id === ctx)) return ctx;
  return (dataSources.find((d) => connections[d.id]?.status === "connected") ?? dataSources[0])?.id ?? null;
}

/** Opens a new query console for `dsId` (default: the current data source), connecting first if needed. */
export async function newQueryConsole(dsId?: string, schema?: string | null, initialSql?: string): Promise<void> {
  const target = dsId ?? currentDsId();
  if (!target) { openDataSources({ create: true }); return; }
  if (!(await useStore.getState().ensureConnected(target))) return;
  useStore.getState().newConsole(target, schema ?? null, initialSql);
}

export function closeActiveTab() {
  const s = useStore.getState();
  if (s.activeTabId) s.closeTab(s.activeTabId);
}

export function switchTab(dir: 1 | -1) {
  const s = useStore.getState();
  const next = cycleTab(s.tabs, s.activeTabId, dir);
  if (next && next !== s.activeTabId) s.setActiveTab(next);
}

const treeElement = () => document.querySelector<HTMLElement>("[data-db-tree]");

export function focusTree() {
  treeElement()?.focus();
}

/** ⌘1 like IntelliJ: show and focus the Database tool window; when it already has the focus, hide it. */
export function toggleDatabaseToolWindow() {
  const s = useStore.getState();
  if (s.leftTool !== "database") {
    s.setLeftTool("database");
    requestAnimationFrame(focusTree);
    return;
  }
  const tree = treeElement();
  if (tree && document.activeElement !== tree) tree.focus();
  else s.setLeftTool(null);
}

/** Reloads the data source list and drops cached metadata of every connected data source (the tree reloads what is expanded). */
export async function refreshAll() {
  await useStore.getState().loadDataSources();
  const { dataSources, connections } = useStore.getState();
  for (const ds of dataSources) {
    if (connections[ds.id]?.status !== "connected") continue;
    useTree.getState().clearErrors(ds.id);
    invalidateMeta(ds.id);
  }
}

/** Copies text to the clipboard; shows an error balloon when the clipboard is unavailable. */
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // clipboard API unavailable (unfocused document, insecure origin): fall back to a hidden textarea
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      if (ok) return true;
    } catch { /* fall through */ }
    useStore.getState().notify("error", "Cannot copy to the clipboard");
    return false;
  }
}
