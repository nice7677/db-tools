import { useEffect } from "react";
import "./components/shell.css";
import { ContextMenu } from "./components/ContextMenu";
import { DialogHost } from "./components/Dialog";
import { EditorTabs } from "./components/EditorTabs";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useShell } from "./components/shellStore";
import { ToolStripe } from "./components/ToolStripe";
import { StatusBar, Toolbar } from "./components/Toolbar";
import { Workbench } from "./components/Workbench";
import { ext } from "./extensions";
import { DataSourceDialog } from "./features/datasources/DataSourceDialog";
import { GotoPopup } from "./features/goto/GotoPopup";
import { Notifications } from "./features/notify/Notifications";
import { DatabaseToolWindow } from "./features/tree/DatabaseToolWindow";
import { shortcutLabel, useShortcuts } from "./shortcuts";
import { useStore } from "./store";

const LEFT_TOOL_KEY = "db-tools.leftTool";

/** The Database tool window stays hidden across restarts if it was hidden. */
function useRememberLeftTool() {
  useEffect(() => {
    try {
      if (localStorage.getItem(LEFT_TOOL_KEY) === "none") useStore.getState().setLeftTool(null);
    } catch { /* storage unavailable */ }
    return useStore.subscribe((s, prev) => {
      if (s.leftTool === prev.leftTool) return;
      try { localStorage.setItem(LEFT_TOOL_KEY, s.leftTool ?? "none"); } catch { /* storage unavailable */ }
    });
  }, []);
}

export default function App() {
  useShortcuts();
  useRememberLeftTool();
  useEffect(() => {
    void useStore.getState().loadDataSources().finally(() => useShell.setState({ dataSourcesLoaded: true }));
  }, []);
  const leftTool = useStore((s) => s.leftTool);

  return (
    <>
      <Workbench
        toolbar={<Toolbar />}
        stripe={<ToolStripe
          top={[{
            id: "database", icon: "database", title: `Database (${shortcutLabel.toggleDatabase})`, active: leftTool === "database",
            onClick: () => useStore.getState().setLeftTool(leftTool ? null : "database"),
          }]}
          bottom={[]} />}
        left={leftTool === "database" ? <ErrorBoundary label="Database"><DatabaseToolWindow /></ErrorBoundary> : null}
        main={<ErrorBoundary label="Editor"><EditorTabs /></ErrorBoundary>}
        bottom={null}
        status={<StatusBar />}
      />
      <ErrorBoundary label="Data Sources"><DataSourceDialog /></ErrorBoundary>
      <ErrorBoundary label="Go to Table"><GotoPopup /></ErrorBoundary>
      {ext.overlays.map((Overlay, i) => <ErrorBoundary key={i} label="Dialog"><Overlay /></ErrorBoundary>)}
      <ContextMenu />
      <DialogHost />
      <Notifications />
    </>
  );
}
