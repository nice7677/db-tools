import { inTauri } from "../api/db";
import { openDataSources } from "../features/datasources/dialogStore";
import { useGoto } from "../features/goto/gotoStore";
import { useTree } from "../features/tree/treeStore";
import { nodeId } from "../features/tree/treeModel";
import { shortcutLabel } from "../shortcuts";
import { ConnState, MenuItem, useStore } from "../store";
import { useTheme } from "../theme/theme";
import type { ThemePref } from "../theme/themeLogic";
import { Icon } from "./Icon";
import { newQueryConsole, refreshAll } from "./shellActions";

const THEMES: [ThemePref, string][] = [["light", "Light"], ["dark", "Dark"], ["system", "Sync with OS"]];

function themeItems(): MenuItem[] {
  const { pref, setPref } = useTheme.getState();
  return THEMES.map(([value, label]) => ({ label: `${pref === value ? "✓ " : " "}${label}`, onClick: () => setPref(value) }));
}

const below = (e: React.MouseEvent, alignRight = false) => {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: alignRight ? r.right - 200 : r.left, y: r.bottom + 4 };
};

function connColor(conn: ConnState | undefined): string {
  return conn?.status === "connected" ? "var(--success)" : conn?.status === "error" ? "var(--error)" : "var(--text-dim)";
}

/** The data source that actions without an explicit target apply to — the reactive twin of `currentDsId()`. */
export function useCurrentDataSource() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const contextDsId = useTree((s) => s.contextDsId);
  return dataSources.find((d) => d.id === contextDsId)
    ?? dataSources.find((d) => connections[d.id]?.status === "connected")
    ?? dataSources[0];
}

export function Toolbar() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const resolvedTheme = useTheme((s) => s.resolved);
  const current = useCurrentDataSource();
  const { showMenu } = useStore.getState();

  const appMenu = (e: React.MouseEvent) => {
    const p = below(e);
    showMenu(p.x, p.y, [
      { label: "New Data Source…", onClick: () => openDataSources({ create: true }) },
      { label: "Data Sources and Drivers…", shortcut: shortcutLabel.dataSources, onClick: () => openDataSources() },
      { separator: true },
      { label: "New Query Console", shortcut: shortcutLabel.newConsole, disabled: dataSources.length === 0, onClick: () => void newQueryConsole() },
      { label: "Go to Table…", shortcut: shortcutLabel.gotoTable, onClick: () => useGoto.getState().show() },
      { separator: true },
      { label: "Theme", submenu: themeItems() },
    ]);
  };

  const dataSourceMenu = (e: React.MouseEvent) => {
    const p = below(e);
    const pick = (id: string) => () => {
      useTree.getState().select(nodeId.ds(id));
      const s = useStore.getState();
      if (s.leftTool !== "database") s.setLeftTool("database");
    };
    showMenu(p.x, p.y, [
      ...dataSources.map((d): MenuItem => ({
        label: `${d.id === current?.id ? "✓ " : " "}${d.name}${d.readOnly ? "  (read-only)" : ""}`,
        shortcut: connections[d.id]?.status === "connected" ? "connected" : undefined,
        onClick: pick(d.id),
      })),
      ...(dataSources.length ? [{ separator: true } as MenuItem] : []),
      { label: "New Data Source…", onClick: () => openDataSources({ create: true }) },
      { label: "Data Sources and Drivers…", shortcut: shortcutLabel.dataSources, onClick: () => openDataSources() },
    ]);
  };

  return (
    <div data-tauri-drag-region className="app-toolbar">
      <button className="icon-btn" onClick={appMenu} style={{ fontWeight: 600, gap: 8 }} title="db-tools">
        <span className="app-badge"><Icon name="database" size={14} color="#fff" /></span>
        db-tools
        <Icon name="chevronDown" size={14} color="var(--text-muted)" />
      </button>
      <button className="icon-btn" onClick={dataSourceMenu} style={{ gap: 6, maxWidth: 320 }}
        title={current ? `Current data source: ${current.name}\nNew Query Console and Refresh apply to it` : "No data sources"}>
        <span className="status-dot" style={{ background: connColor(current ? connections[current.id] : undefined) }} />
        <span className="ellipsis">{current?.name ?? "No data source"}</span>
        {current?.readOnly && <Icon name="lock" size={13} color="var(--warning)" />}
        <Icon name="chevronDown" size={14} color="var(--text-muted)" />
      </button>

      <div data-tauri-drag-region style={{ flex: 1, alignSelf: "stretch" }} />

      <button className="icon-btn" title="New Data Source" onClick={() => openDataSources({ create: true })}><Icon name="plus" /></button>
      <button className="icon-btn" title={`New Query Console (${shortcutLabel.newConsole})`} disabled={dataSources.length === 0}
        onClick={() => void newQueryConsole()}><Icon name="console" color="var(--icon-green)" /></button>
      <button className="icon-btn" title={`Go to Table… (${shortcutLabel.gotoTable})`} onClick={() => useGoto.getState().show()}><Icon name="search" /></button>
      <button className="icon-btn" title="Refresh (reload data sources and the metadata of connected ones)"
        onClick={() => void refreshAll()}><Icon name="refresh" /></button>
      <span className="tool-sep" style={{ height: 18 }} />
      <button className="icon-btn" title="Theme" onClick={(e) => { const p = below(e, true); showMenu(p.x, p.y, themeItems()); }}>
        <Icon name={resolvedTheme === "dark" ? "moon" : "sun"} />
      </button>
    </div>
  );
}

export function StatusBar() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const activeTab = useStore((s) => s.tabs.find((t) => t.id === s.activeTabId));
  const fallback = useCurrentDataSource();
  // the active tab decides; without tabs it is the current data source of the tree
  const ds = activeTab ? dataSources.find((d) => d.id === activeTab.spec.dsId) : fallback;
  const conn = ds ? connections[ds.id] : undefined;
  const connected = dataSources.filter((d) => connections[d.id]?.status === "connected").length;
  const schema = activeTab && "schema" in activeTab.spec ? activeTab.spec.schema : null;

  return (
    <div className="app-statusbar muted">
      {activeTab && !ds && <span style={{ display: "flex", alignItems: "center", gap: 5, color: "var(--error)" }}><Icon name="warning" size={13} />Data source removed</span>}
      {ds && (
        <span className="ellipsis" style={{ display: "flex", alignItems: "center", gap: 6 }} title={`${ds.user}@${ds.host}:${ds.port}`}>
          <span className="status-dot" style={{ background: connColor(conn) }} />
          <span style={{ color: "var(--text)" }}>{ds.name}</span>
          {schema && <span>· {schema}</span>}
        </span>
      )}
      {ds && ds.readOnly && (
        <span className="ro-badge" title="Read-only data source: the server rejects every statement that changes data or schema">
          <Icon name="lock" size={12} />Read-only
        </span>
      )}
      {ds && (
        <span className="ellipsis" title={conn?.status === "error" ? conn.message : undefined} style={{ color: conn?.status === "error" ? "var(--error)" : undefined }}>
          {conn?.status === "connected" ? `${conn.info.version} · ${conn.info.currentUser}`
            : conn?.status === "connecting" ? "Connecting…"
            : conn?.status === "error" ? `Connection failed: ${conn.message}` : "Not connected"}
        </span>
      )}
      {conn?.status === "connecting" && <span className="spinner" />}
      <span style={{ flex: 1 }} />
      {!inTauri && <span title="Running in a browser: a fake backend answers every request">Mock backend</span>}
      <span>{dataSources.length === 0 ? "No data sources" : `${connected} of ${dataSources.length} connected`}</span>
    </div>
  );
}
