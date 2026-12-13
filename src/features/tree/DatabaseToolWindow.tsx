import { Icon } from "../../components/Icon";
import { shortcutLabels } from "../../components/keymap";
import { newQueryConsole } from "../../components/shellActions";
import { useCurrentDataSource } from "../../components/Toolbar";
import { isMac, useStore } from "../../store";
import { openDataSources } from "../datasources/dialogStore";
import { refreshMeta } from "./actions";
import { DatabaseTree } from "./DatabaseTree";
import { useTree } from "./treeStore";

const keys = shortcutLabels(isMac);

/** The "Database" tool window: header actions + the tree. */
export function DatabaseToolWindow() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const hasExpanded = useTree((s) => s.expanded.size > 0);
  const current = useCurrentDataSource();
  const currentConnected = !!current && connections[current.id]?.status === "connected";

  return (
    <>
      <div className="panel-header">
        <span style={{ flex: 1 }}>Database</span>
        <button className="icon-btn tool-btn" title="New Data Source" onClick={() => openDataSources({ create: true })}><Icon name="plus" /></button>
        <button className="icon-btn tool-btn" title={`Data Source Properties (${keys.dataSources})`} disabled={dataSources.length === 0}
          onClick={() => openDataSources({ selectId: current?.id })}><Icon name="properties" /></button>
        <button className="icon-btn tool-btn" title={current ? `Refresh ${current.name}` : "Refresh"} disabled={!currentConnected}
          onClick={() => current && refreshMeta(current.id)}><Icon name="refresh" /></button>
        <button className="icon-btn tool-btn" title={`New Query Console (${keys.newConsole})`} disabled={dataSources.length === 0}
          onClick={() => void newQueryConsole()}><Icon name="console" /></button>
        <span className="tool-sep" />
        <button className="icon-btn tool-btn" title="Collapse All" disabled={!hasExpanded} onClick={() => useTree.getState().collapseAll()}><Icon name="collapseAll" /></button>
        <button className="icon-btn tool-btn" title={`Hide (${keys.toggleDatabase})`} onClick={() => useStore.getState().setLeftTool(null)}><Icon name="minus" /></button>
      </div>
      <DatabaseTree />
    </>
  );
}
