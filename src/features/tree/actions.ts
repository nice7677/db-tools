// What the Database tree does: connect, open tabs, refresh, and the context menu of each node kind.
import { errText } from "../../api/db";
import { copyText, newQueryConsole } from "../../components/shellActions";
import { shortcutLabels } from "../../components/keymap";
import { ensureSchemas, ensureTableDetails, ensureTables, invalidateMeta } from "../../meta";
import { isMac, MenuItem, useStore } from "../../store";
import { removeDataSource } from "../datasources/actions";
import { openDataSources } from "../datasources/dialogStore";
import { qualifiedName, selectAllFrom } from "./names";
import type { LoadRequest, TreeRow } from "./treeModel";
import { useTree } from "./treeStore";

const keys = shortcutLabels(isMac);

export function connectDs(dsId: string) {
  const s = useStore.getState();
  if (s.connections[dsId]?.status === "connecting") return;
  void s.connect(dsId);
}

export function disconnectDs(dsId: string) {
  void useStore.getState().disconnect(dsId);
}

/** Drops cached metadata of a data source (or one schema); the tree then reloads whatever is expanded. */
export function refreshMeta(dsId: string, schema?: string) {
  useTree.getState().clearErrors(dsId);
  invalidateMeta(dsId, schema);
}

const loading = new Set<string>();

/** Starts loading the children of `parentId` (once at a time); a failure is shown as an error row under it. */
export function startLoad(parentId: string, load: LoadRequest) {
  if (loading.has(parentId)) return;
  loading.add(parentId);
  const run = load.type === "schemas" ? ensureSchemas(load.dsId)
    : load.type === "tables" ? ensureTables(load.dsId, load.schema)
    : ensureTableDetails(load.dsId, load.schema, load.table);
  run
    .then(() => useTree.getState().setError(parentId, null))
    .catch((e) => useTree.getState().setError(parentId, errText(e)))
    .finally(() => loading.delete(parentId));
}

/** Retry after a failed load: forget the failure, the tree asks again. */
export function retryLoad(parentId: string) {
  useTree.getState().setError(parentId, null);
}

export function openTableData(dsId: string, schema: string, table: string) {
  useStore.getState().openTab({ kind: "table", dsId, schema, table });
}

export function showDdl(dsId: string, schema: string, name: string, objectKind: "table" | "view") {
  useStore.getState().openTab({ kind: "ddl", dsId, schema, name, objectKind });
}

export function fullTextSearch(dsId: string, schema: string, tables?: string[]) {
  useStore.getState().openTab(tables ? { kind: "search", dsId, schema, tables } : { kind: "search", dsId, schema });
}

/** Context menu of a tree row (IntelliJ's vocabulary). Query-only: nothing here changes data or schema. */
export function treeMenu(row: TreeRow): MenuItem[] {
  const { dataSources, connections } = useStore.getState();
  const connected = connections[row.dsId]?.status === "connected";
  const { dsId, schema, table } = row;
  const sep: MenuItem = { separator: true };

  switch (row.kind) {
    case "ds": {
      const ds = dataSources.find((d) => d.id === dsId);
      return [
        connected
          ? { label: "Disconnect", onClick: () => disconnectDs(dsId) }
          : { label: "Connect", disabled: connections[dsId]?.status === "connecting", onClick: () => connectDs(dsId) },
        { label: "New Query Console", shortcut: keys.newConsole, onClick: () => void newQueryConsole(dsId) },
        { label: "Refresh", disabled: !connected, onClick: () => refreshMeta(dsId) },
        sep,
        { label: "Copy Name", onClick: () => void copyText(row.label) },
        sep,
        { label: "Properties…", onClick: () => openDataSources({ selectId: dsId }) },
        { label: "Remove…", danger: true, disabled: !ds, onClick: () => { if (ds) void removeDataSource(ds); } },
      ];
    }
    case "schema":
      return [
        { label: "New Query Console", shortcut: keys.newConsole, onClick: () => void newQueryConsole(dsId, schema) },
        { label: "Full-Text Search…", onClick: () => fullTextSearch(dsId, schema!) },
        sep,
        { label: "Copy Name", onClick: () => void copyText(row.label) },
        sep,
        { label: "Refresh", onClick: () => refreshMeta(dsId, schema) },
      ];
    case "folder":
      return [
        { label: "New Query Console", shortcut: keys.newConsole, onClick: () => void newQueryConsole(dsId, schema) },
        { label: "Full-Text Search…", onClick: () => fullTextSearch(dsId, schema!) },
        sep,
        { label: "Refresh", onClick: () => refreshMeta(dsId, schema) },
      ];
    case "table":
      return [
        { label: "Open Data", shortcut: "↵", onClick: () => openTableData(dsId, schema!, table!) },
        { label: "New Query Console", onClick: () => void newQueryConsole(dsId, schema, selectAllFrom(table!)) },
        { label: "Show DDL", onClick: () => showDdl(dsId, schema!, table!, row.tableKind ?? "table") },
        { label: "Full-Text Search…", onClick: () => fullTextSearch(dsId, schema!, [table!]) },
        sep,
        { label: "Copy Name", shortcut: isMac ? "⌘C" : "Ctrl+C", onClick: () => void copyText(table!) },
        { label: "Copy Qualified Name", onClick: () => void copyText(qualifiedName(schema!, table!)) },
        sep,
        { label: "Refresh", onClick: () => refreshMeta(dsId, schema) },
      ];
    case "group":
      return [
        { label: "Open Data", onClick: () => openTableData(dsId, schema!, table!) },
        sep,
        { label: "Refresh", onClick: () => refreshMeta(dsId, schema) },
      ];
    case "column":
    case "index":
    case "fk":
      return [{ label: "Copy Name", shortcut: isMac ? "⌘C" : "Ctrl+C", onClick: () => void copyText(row.label) }];
    case "error":
      return row.parentId ? [{ label: "Retry", onClick: () => retryLoad(row.parentId!) }] : [];
    default:
      return [];
  }
}

/** Context menu of the empty area below the tree. */
export function treeBackgroundMenu(): MenuItem[] {
  return [
    { label: "New Data Source…", onClick: () => openDataSources({ create: true }) },
    { label: "Data Sources and Drivers…", shortcut: keys.dataSources, onClick: () => openDataSources() },
  ];
}
