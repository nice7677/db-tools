// State of the Database tree: what is expanded / selected and which data source is "current".
import { create } from "zustand";
import { useStore } from "../../store";
import { connectExpansion, dsIdOfNode, nodeId, pruneExpanded } from "./treeModel";

const EXPANDED_KEY = "db-tools.tree.expanded";
const DS_KEY = "db-tools.tree.dataSource";

function readExpanded(): Set<string> {
  try {
    const v = JSON.parse(localStorage.getItem(EXPANDED_KEY) ?? "null");
    if (Array.isArray(v)) return new Set(v.filter((x): x is string => typeof x === "string"));
  } catch { /* nothing saved, or storage unavailable */ }
  return new Set();
}
function readDs(): string | null {
  try { return localStorage.getItem(DS_KEY) || null; } catch { return null; }
}

interface TreeState {
  /** node ids (see `nodeId`); a data source in here shows its children only while it is connected */
  expanded: Set<string>;
  selectedId: string | null;
  /**
   * The data source toolbar actions (New Query Console, Refresh) apply to: the one last selected in the tree
   * or shown by the last activated tab. Remembered across restarts.
   */
  contextDsId: string | null;
  /** load failures by the id of the node whose children could not be loaded */
  errors: Record<string, string>;

  setExpanded(ids: Iterable<string>, open: boolean): void;
  collapseAll(): void;
  select(id: string | null): void;
  setContextDs(dsId: string | null): void;
  setError(id: string, message: string | null): void;
  /** Forget load failures of a data source so its expanded nodes load again. */
  clearErrors(dsId: string): void;
}

const initialDs = readDs();

export const useTree = create<TreeState>((set, get) => ({
  expanded: readExpanded(),
  selectedId: initialDs ? nodeId.ds(initialDs) : null,
  contextDsId: initialDs,
  errors: {},

  setExpanded(ids, open) {
    const next = new Set(get().expanded);
    let changed = false;
    for (const id of ids) {
      if (open ? !next.has(id) : next.has(id)) { changed = true; if (open) next.add(id); else next.delete(id); }
    }
    if (changed) set({ expanded: next });
  },
  collapseAll() { if (get().expanded.size) set({ expanded: new Set() }); },
  select(id) {
    const dsId = id ? dsIdOfNode(id) : null;
    set(dsId ? { selectedId: id, contextDsId: dsId } : { selectedId: id });
  },
  setContextDs(dsId) { if (dsId !== get().contextDsId) set({ contextDsId: dsId }); },
  setError(id, message) {
    const errors = { ...get().errors };
    if (message === null) { if (!(id in errors)) return; delete errors[id]; } else errors[id] = message;
    set({ errors });
  },
  clearErrors(dsId) {
    const entries = Object.entries(get().errors);
    const kept = entries.filter(([id]) => dsIdOfNode(id) !== dsId);
    if (kept.length !== entries.length) set({ errors: Object.fromEntries(kept) });
  },
}));

// expanded nodes and the current data source survive a restart
useTree.subscribe((s, prev) => {
  try {
    if (s.expanded !== prev.expanded) localStorage.setItem(EXPANDED_KEY, JSON.stringify([...s.expanded]));
    if (s.contextDsId !== prev.contextDsId) {
      if (s.contextDsId) localStorage.setItem(DS_KEY, s.contextDsId); else localStorage.removeItem(DS_KEY);
    }
  } catch { /* storage unavailable */ }
});

// follow the app store: connections, removed data sources, the active tab
useStore.subscribe((s, prev) => {
  const tree = useTree.getState();

  if (s.connections !== prev.connections) {
    for (const ds of s.dataSources) {
      const now = s.connections[ds.id]?.status;
      const was = prev.connections[ds.id]?.status;
      if (now === "connected" && was !== "connected") {
        // first connect (or reconnect after an explicit disconnect): open the default schema;
        // a data source remembered as expanded keeps the nodes it had open
        if (!tree.expanded.has(nodeId.ds(ds.id))) tree.setExpanded(connectExpansion(ds), true);
        tree.clearErrors(ds.id);
      } else if (was === "connected" && now === undefined) {
        tree.setExpanded([nodeId.ds(ds.id)], false);
        tree.clearErrors(ds.id);
      }
    }
  }

  if (s.dataSources !== prev.dataSources) {
    const live = new Set(s.dataSources.map((d) => d.id));
    const removed = prev.dataSources.filter((d) => !live.has(d.id));
    if (removed.length > 0) {
      const now = useTree.getState();
      const expanded = pruneExpanded(now.expanded, live);
      const selectedDs = now.selectedId ? dsIdOfNode(now.selectedId) : null;
      useTree.setState({
        expanded: expanded.size === now.expanded.size ? now.expanded : expanded,
        selectedId: selectedDs && !live.has(selectedDs) ? null : now.selectedId,
        contextDsId: now.contextDsId && !live.has(now.contextDsId) ? null : now.contextDsId,
      });
      removed.forEach((d) => useTree.getState().clearErrors(d.id));
    }
  }

  if (s.activeTabId !== prev.activeTabId && s.activeTabId) {
    const tab = s.tabs.find((t) => t.id === s.activeTabId);
    if (tab && s.dataSources.some((d) => d.id === tab.spec.dsId)) useTree.getState().setContextDs(tab.spec.dsId);
  }
});
