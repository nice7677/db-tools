import { useEffect, useMemo, useRef, useState } from "react";
import { ext } from "../extensions";
import { openDataSources } from "../features/datasources/dialogStore";
import { shortcutLabel } from "../shortcuts";
import { useDataSource, useStore } from "../store";
import type { Tab, TabKind } from "../tabs";
import { ErrorBoundary } from "./ErrorBoundary";
import { Icon, IconName } from "./Icon";
import { useShell } from "./shellStore";
import { ambiguousTabIds, otherTabIds, tabTooltip } from "./tabsLogic";

const KIND_ICON: Record<TabKind, { name: IconName; color: string }> = {
  console: { name: "console", color: "var(--icon-green)" },
  table: { name: "table", color: "var(--icon-blue)" },
  ddl: { name: "ddl", color: "var(--icon-muted)" },
  search: { name: "search", color: "var(--icon-muted)" },
};

/** IntelliJ's empty editor: what you can do from here and how. */
function EmptyEditor() {
  const hasSources = useStore((s) => s.dataSources.length > 0);
  const hints: [string, string][] = [
    ["New Query Console", shortcutLabel.newConsole],
    ["Go to Table", shortcutLabel.gotoTable],
    ["Database Tool Window", shortcutLabel.toggleDatabase],
    ["Data Sources and Drivers", shortcutLabel.dataSources],
  ];
  return (
    <div style={{ flex: 1, display: "grid", placeItems: "center", minHeight: 0 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 22 }}>
        <div style={{ display: "grid", gridTemplateColumns: "auto auto", gap: "10px 20px", fontSize: 14 }}>
          {hints.map(([label, keys]) => [
            <div key={label} className="muted" style={{ textAlign: "right" }}>{label}</div>,
            <div key={label + keys} style={{ color: "var(--accent-hover)" }}>{keys}</div>,
          ])}
        </div>
        <div className="muted" style={{ fontSize: 13 }}>
          {hasSources ? "Double-click a table in the Database tree to open its data" : "Add a data source in the Database tool window to get started"}
        </div>
      </div>
    </div>
  );
}

function Centered({ icon, title, children }: { icon: IconName; title: string; children?: React.ReactNode }) {
  return (
    <div style={{ flex: 1, display: "grid", placeItems: "center", minHeight: 0, padding: 24 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, textAlign: "center", maxWidth: 440 }}>
        <Icon name={icon} size={28} color="var(--text-dim)" />
        <div style={{ fontWeight: 600 }}>{title}</div>
        {children}
      </div>
    </div>
  );
}

/**
 * One tab's content. The registered component is mounted once its data source is known and then stays mounted
 * (hidden while inactive). A tab restored for a data source that no longer exists never mounts its component;
 * a data source removed while the tab is open only adds a banner, so nothing on screen is lost.
 */
function TabHost({ tab, active }: { tab: Tab; active: boolean }) {
  const ds = useDataSource(tab.spec.dsId);
  const loaded = useShell((s) => s.dataSourcesLoaded);
  const [seen, setSeen] = useState(!!ds);
  if (ds && !seen) setSeen(true);
  const Comp = ext.editorTabs[tab.spec.kind];

  if (!ds && !seen) {
    if (!loaded) return null; // data sources are still loading
    return (
      <Centered icon="warning" title="Data source no longer exists">
        <div className="muted" style={{ lineHeight: 1.5 }}>
          The data source of <b>{tab.title}</b> has been removed, so this tab cannot load anything.
        </div>
        <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
          <button className="btn" onClick={() => useStore.getState().closeTab(tab.id)}>Close Tab</button>
          <button className="btn" onClick={() => openDataSources()}>Data Sources…</button>
        </div>
      </Centered>
    );
  }
  if (!Comp) {
    return (
      <Centered icon={KIND_ICON[tab.spec.kind]?.name ?? "info"} title={tab.title}>
        <div className="muted">No viewer is registered for “{tab.spec.kind}” tabs yet.</div>
      </Centered>
    );
  }
  return (
    <>
      {!ds && (
        <div className="tab-banner">
          <Icon name="warning" size={14} color="var(--warning)" />
          <span>The data source of this tab has been removed. Nothing can be loaded or run here any more.</span>
        </div>
      )}
      <ErrorBoundary label={tab.title}><Comp tab={tab} active={active} /></ErrorBoundary>
    </>
  );
}

function TabBar({ tabs, activeId }: { tabs: Tab[]; activeId: string | null }) {
  const dataSources = useStore((s) => s.dataSources);
  const { setActiveTab, closeTab, closeTabs, showMenu } = useStore.getState();
  const barRef = useRef<HTMLDivElement>(null);
  const ambiguous = useMemo(() => ambiguousTabIds(tabs), [tabs]);
  const dsName = (id: string) => dataSources.find((d) => d.id === id)?.name;

  // keep the active tab in view: when it changes, when tabs come and go, and when the bar is resized
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const reveal = () => bar.querySelector<HTMLElement>(".editor-tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(reveal);
    ro.observe(bar);
    return () => ro.disconnect();
  }, [activeId, tabs.length]);

  const menu = (e: React.MouseEvent, tab: Tab) => {
    e.preventDefault();
    const others = otherTabIds(tabs, tab.id);
    showMenu(e.clientX, e.clientY, [
      { label: "Close", shortcut: shortcutLabel.closeTab, onClick: () => closeTab(tab.id) },
      { label: "Close Others", disabled: others.length === 0, onClick: () => closeTabs(others) },
      { label: "Close All", onClick: () => closeTabs(tabs.map((t) => t.id)) },
    ]);
  };

  return (
    <div ref={barRef} className="editor-tabbar" role="tablist"
      onWheel={(e) => { if (e.deltaY && !e.deltaX && barRef.current) barRef.current.scrollLeft += e.deltaY; }}>
      {tabs.map((tab) => {
        const icon = KIND_ICON[tab.spec.kind] ?? { name: "file" as IconName, color: "var(--icon-muted)" };
        const name = dsName(tab.spec.dsId);
        return (
          <div key={tab.id} role="tab" aria-selected={tab.id === activeId} className={"editor-tab" + (tab.id === activeId ? " active" : "")}
            title={tabTooltip(tab, name)}
            onMouseDown={(e) => {
              if (e.button === 1) { e.preventDefault(); closeTab(tab.id); } // middle click closes
              else if (e.button === 0) setActiveTab(tab.id);
            }}
            onContextMenu={(e) => menu(e, tab)}>
            <Icon name={icon.name} size={14} color={icon.color} />
            <span>{tab.title}</span>
            {ambiguous.has(tab.id) && <span className="muted">[{name ?? "removed"}]</span>}
            <button className="icon-btn tab-close" title={`Close (${shortcutLabel.closeTab})`} aria-label={`Close ${tab.title}`}
              onMouseDown={(e) => e.stopPropagation()} onClick={() => closeTab(tab.id)}>
              <Icon name="close" size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/**
 * The editor area: a tab bar and every open tab's component (from `ext.editorTabs`). Inactive tabs stay
 * mounted with `display: none` so a console keeps its text, results and scroll position.
 */
export function EditorTabs() {
  const tabs = useStore((s) => s.tabs);
  const activeId = useStore((s) => s.activeTabId);
  if (tabs.length === 0) return <EmptyEditor />;
  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
      <TabBar tabs={tabs} activeId={activeId} />
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div key={tab.id} role="tabpanel" data-tab-id={tab.id} hidden={!active}
            style={{ display: active ? "flex" : "none", flex: 1, flexDirection: "column", minHeight: 0, minWidth: 0 }}>
            <TabHost tab={tab} active={active} />
          </div>
        );
      })}
    </div>
  );
}
