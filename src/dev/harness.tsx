// Development harness for the query features (table data tab, console, full-text search, result grid).
// It stands in for the app shell: a plain tab strip over the same store, with the mock backend answering.
// Open /harness.html on a dev server — nothing in the production entry (index.html → main.tsx) imports this file.
import React, { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import "../theme/tokens.css";
import "../theme/base.css";
import "../monacoSetup";
import "../theme/theme";
import "../features/register";
import { api } from "../api/db";
import type { Cell, ResultColumn } from "../api/types";
import { ContextMenu } from "../components/ContextMenu";
import { DialogHost } from "../components/Dialog";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { Icon } from "../components/Icon";
import { ext } from "../extensions";
import { Notifications } from "../features/notify/Notifications";
import { ResultGrid } from "../features/grid/ResultGrid";
import { useHistory } from "../features/history/history";
import { useMeta } from "../meta";
import { useStore } from "../store";
import { useTheme } from "../theme/theme";

const DS = "mock-1";
const RO = "mock-2";

/** 5,000 × 30 with every awkward value the grid has to show faithfully. */
function syntheticData(): { columns: ResultColumn[]; rows: Cell[][] } {
  const columns: ResultColumn[] = [
    { name: "id", typeName: "BIGINT UNSIGNED", category: "number", table: "wide" },
    { name: "big", typeName: "BIGINT UNSIGNED", category: "number", table: "wide" },
    { name: "dec", typeName: "DECIMAL", category: "number", table: "wide" },
    { name: "nullable", typeName: "VARCHAR", category: "text", table: "wide" },
    { name: "long_text", typeName: "LONGTEXT", category: "text", table: "wide" },
    { name: "doc", typeName: "JSON", category: "json", table: "wide" },
    { name: "bin", typeName: "BLOB", category: "binary", table: "wide" },
    { name: "at", typeName: "DATETIME", category: "datetime", table: "wide" },
    ...Array.from({ length: 22 }, (_, i): ResultColumn => ({ name: `c${i + 1}`, typeName: i % 3 === 0 ? "INT" : "VARCHAR", category: i % 3 === 0 ? "number" : "text", table: "wide" })),
  ];
  const mega = "Lorem ipsum dolor sit amet, 한글 텍스트 ".repeat(40_000); // ≈ 1.3 MB in one cell
  const rows = Array.from({ length: 5000 }, (_, r): Cell[] => [
    String(r + 1),
    r % 4 === 0 ? "18446744073709551615" : String(9007199254740993n + BigInt(r)),
    r % 5 === 0 ? "12345678901234567890123456789012345.123456789012345678901234567890" : (r * 1.25).toFixed(2),
    r % 3 === 0 ? null : r % 3 === 1 ? "" : "NULL",
    r === 2 ? mega : r % 7 === 0 ? `line one\nline two\r\nline three\ttabbed  two spaces` : `text ${r}`,
    JSON.stringify({ id: 12345678901234567890n.toString(), n: r, nested: { tags: ["a", "b"], price: "1.10" } }).replace('"12345678901234567890"', "12345678901234567890"),
    r % 6 === 0 ? null : r % 6 === 1 ? "0x" : r % 6 === 2 ? "0x89504E470D0A1A0A0000000D49484452…(+123456 bytes)" : "0x89504E470D0A1A0A0000000D4948445200000100000001000806000000",
    r % 9 === 0 ? "0000-00-00 00:00:00" : `2026-12-${String((r % 28) + 1).padStart(2, "0")} 10:00:00`,
    ...Array.from({ length: 22 }, (_, i) => (i % 3 === 0 ? String(r * (i + 1)) : `r${r}c${i + 1}`)),
  ]);
  return { columns, rows };
}

function Harness() {
  const tabs = useStore((s) => s.tabs);
  const activeTabId = useStore((s) => s.activeTabId);
  const conn = useStore((s) => s.connections);
  const { resolved, setPref } = useTheme();
  const [grid, setGrid] = useState(false);
  const synthetic = useMemo(() => (grid ? syntheticData() : null), [grid]);
  const { openTab, newConsole, closeTab, setActiveTab } = useStore.getState();

  useEffect(() => { void useStore.getState().loadDataSources(); }, []);

  const open = (f: () => void) => () => { setGrid(false); f(); };
  const actions: [string, () => void][] = [
    ["orders", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "orders" }))],
    ["customers", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "customers" }))],
    ["customers (filtered)", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "customers", where: "city LIKE '%Seoul%'" }))],
    ["products", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "products" }))],
    ["view", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "v_order_summary" }))],
    ["posts", open(() => openTab({ kind: "table", dsId: DS, schema: "blog", table: "posts" }))],
    ["no such table", open(() => openTab({ kind: "table", dsId: DS, schema: "shop", table: "missing" }))],
    ["console", open(() => newConsole(DS, "shop", "SELECT * FROM `orders`;\n\nSELECT * FROM customers c WHERE c.city = 'Seoul';\n\nSELECT sleep(20);\n\nUPDATE orders SET status = 'X' WHERE id = 1;\n\nSELECT syntaxerror;\n"))],
    ["console (read-only ds)", open(() => newConsole(RO, null, "SELECT * FROM shop.customers;\nDELETE FROM shop.customers;\n"))],
    ["table (read-only ds)", open(() => openTab({ kind: "table", dsId: RO, schema: "shop", table: "products" }))],
    ["search shop", open(() => openTab({ kind: "search", dsId: DS, schema: "shop" }))],
    ["search orders only", open(() => openTab({ kind: "search", dsId: DS, schema: "shop", tables: ["orders"] }))],
    ["removed data source", open(() => openTab({ kind: "table", dsId: "gone", schema: "shop", table: "orders" }))],
    ["removed ds console", open(() => openTab({ kind: "console", dsId: "gone", consoleId: "gone-console", schema: null, initialSql: "SELECT 1" }, "console (gone)"))],
  ];

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4, padding: "6px 8px", background: "var(--panel)", borderBottom: "1px solid var(--border)", fontSize: 12 }}>
        <b style={{ marginRight: 6 }}>Track C harness</b>
        {actions.map(([label, f]) => <button key={label} className="btn" style={{ height: 22, padding: "0 8px" }} onClick={f}>{label}</button>)}
        <button className="btn" style={{ height: 22, padding: "0 8px" }} onClick={() => setGrid(true)}>grid 5,000 × 30</button>
        <span style={{ flex: 1 }} />
        <span className="muted">{DS}: {conn[DS]?.status ?? "disconnected"}</span>
        <button className="btn" style={{ height: 22, padding: "0 8px" }} onClick={() => void useStore.getState().disconnect(DS)}>disconnect</button>
        <button className="btn" style={{ height: 22, padding: "0 8px" }} onClick={() => setPref(resolved === "light" ? "dark" : "light")}>{resolved === "light" ? "dark" : "light"} theme</button>
      </div>
      <div className="tabs" style={{ padding: "0 6px", borderBottom: "1px solid var(--border)", background: "var(--panel)", flexShrink: 0, overflowX: "auto" }}>
        {tabs.map((t) => (
          <div key={t.id} className={"tab" + (!grid && t.id === activeTabId ? " active" : "")} style={{ gap: 6, whiteSpace: "nowrap" }}
            onClick={() => { setGrid(false); setActiveTab(t.id); }} title={t.id}>
            {t.title}
            <span onClick={(e) => { e.stopPropagation(); closeTab(t.id); }} style={{ display: "inline-flex" }}><Icon name="close" size={12} /></span>
          </div>
        ))}
        {grid && <div className="tab active">synthetic grid</div>}
      </div>
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: "var(--bg)" }}>
        {tabs.map((t) => {
          const C = ext.editorTabs[t.spec.kind];
          const active = !grid && t.id === activeTabId;
          return (
            <div key={t.id} style={{ flex: 1, minHeight: 0, minWidth: 0, display: active ? "flex" : "none", flexDirection: "column" }}>
              <ErrorBoundary label={t.title}>{C ? <C tab={t} active={active} /> : <div className="muted" style={{ padding: 16 }}>No renderer registered for “{t.spec.kind}” tabs (owned by another track).</div>}</ErrorBoundary>
            </div>
          );
        })}
        {synthetic && <ResultGrid columns={synthetic.columns} rows={synthetic.rows} insertTable="`wide`" />}
        {!grid && tabs.length === 0 && <div className="muted" style={{ padding: 24 }}>Open something from the bar above.</div>}
      </div>
      <ContextMenu />
      <DialogHost />
      <Notifications />
    </div>
  );
}

// handles for poking at the app from the browser console / automated checks
Object.assign(window, { __h: { useStore, useMeta, useTheme, useHistory, api } });

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    <Harness />
  </React.StrictMode>,
);
