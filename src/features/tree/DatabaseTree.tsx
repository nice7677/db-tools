import { useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Icon, IconName } from "../../components/Icon";
import { copyText } from "../../components/shellActions";
import { useShell } from "../../components/shellStore";
import { useMeta } from "../../meta";
import { ConnState, useStore } from "../../store";
import { openDataSources } from "../datasources/dialogStore";
import { connectDs, openTableData, retryLoad, startLoad, treeBackgroundMenu, treeMenu } from "./actions";
import {
  expansionFor, flattenVisibleRows, isRealNode, matchRange, nextSpeedMatch, parentIndex, speedSearchMatches, TreeRow,
} from "./treeModel";
import { useTree } from "./treeStore";

const ROW = 24;

function rowIcon(row: TreeRow): { name: IconName; color: string } {
  switch (row.kind) {
    case "ds": return { name: "database", color: row.conn === "connected" ? "var(--icon-blue)" : "var(--icon-muted)" };
    case "schema": return { name: "schema", color: row.system ? "var(--text-dim)" : "var(--icon-muted)" };
    case "folder": case "group": return { name: "folder", color: "var(--icon-muted)" };
    case "table": return row.tableKind === "view" ? { name: "view", color: "var(--icon-green)" } : { name: "table", color: "var(--icon-blue)" };
    case "column":
      if (row.columnRole === "pk") return { name: "key", color: "var(--warning)" };
      if (row.columnRole === "fk") return { name: "key", color: "var(--icon-blue)" };
      return { name: "column", color: row.columnRole === "index" ? "var(--icon-blue)" : "var(--icon-muted)" };
    case "index": return { name: "index", color: "var(--icon-muted)" };
    case "fk": return { name: "link", color: "var(--icon-blue)" };
    default: return { name: "info", color: "var(--icon-muted)" };
  }
}

function rowTitle(row: TreeRow, conn: ConnState | undefined): string | undefined {
  switch (row.kind) {
    case "ds":
      return `${row.label}${row.readOnly ? " — read-only" : ""}\n${conn?.status === "connected" ? `Connected · ${conn.info.version} · ${conn.info.currentUser}`
        : conn?.status === "connecting" ? "Connecting…" : conn?.status === "error" ? `Connection failed: ${conn.message}` : "Not connected — double-click to connect"}`;
    case "column": {
      const c = row.column!;
      const role = row.columnRole === "pk" ? "primary key" : row.columnRole === "fk" ? "foreign key" : row.columnRole === "index" ? "indexed" : "";
      return [`${c.name} ${c.columnType}${c.nullable ? "" : " NOT NULL"}${c.defaultValue !== null ? ` DEFAULT ${c.defaultValue}` : ""}${c.extra ? ` ${c.extra}` : ""}`, role, c.comment].filter(Boolean).join("\n");
    }
    case "table": return `${row.schema}.${row.label}${row.hint ? `\n${row.hint} (estimate)` : ""}`;
    case "error": return row.label;
    default: return row.hint ? `${row.label} ${row.hint}` : row.label;
  }
}

function Label({ text, query }: { text: string; query: string }) {
  const r = matchRange(text, query);
  if (!r) return <>{text}</>;
  return <>{text.slice(0, r[0])}<span className="speed-hl">{text.slice(r[0], r[1])}</span>{text.slice(r[1])}</>;
}

function StatusDot({ conn }: { conn: ConnState | undefined }) {
  if (!conn || conn.status === "connecting") return null;
  return <span className="ds-dot" style={{ background: conn.status === "connected" ? "var(--success)" : "var(--error)" }} />;
}

function EmptyState() {
  return (
    <div style={{ flex: 1, display: "grid", placeItems: "center", padding: 20, textAlign: "center" }}>
      <div style={{ maxWidth: 240, display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
        <Icon name="database" size={36} color="var(--text-dim)" style={{ strokeWidth: 1 }} />
        <div style={{ fontWeight: 600 }}>No data sources yet</div>
        <div className="muted" style={{ lineHeight: 1.5 }}>Add a MySQL or MariaDB data source to browse its schemas, open table data and run queries.</div>
        <button className="btn primary" style={{ marginTop: 4, display: "inline-flex", alignItems: "center", gap: 6 }} onClick={() => openDataSources({ create: true })}>
          <Icon name="plus" size={14} /> New Data Source
        </button>
      </div>
    </div>
  );
}

export function DatabaseTree() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const schemas = useMeta((s) => s.schemas);
  const tables = useMeta((s) => s.tables);
  const details = useMeta((s) => s.details);
  const expanded = useTree((s) => s.expanded);
  const selectedId = useTree((s) => s.selectedId);
  const errors = useTree((s) => s.errors);
  const loaded = useShell((s) => s.dataSourcesLoaded);
  const [query, setQuery] = useState("");
  const scrollRef = useRef<HTMLDivElement>(null);

  const rows = useMemo(
    () => flattenVisibleRows({ dataSources, connections, schemas, tables, details, expanded, errors }),
    [dataSources, connections, schemas, tables, details, expanded, errors],
  );
  const selIndex = useMemo(() => rows.findIndex((r) => r.id === selectedId), [rows, selectedId]);
  const matches = useMemo(() => speedSearchMatches(rows, query), [rows, query]);

  const virt = useVirtualizer({ count: rows.length, getScrollElement: () => scrollRef.current, estimateSize: () => ROW, overscan: 20 });

  // lazy loading: whatever became visible without cached children gets loaded
  useEffect(() => {
    for (const r of rows) if (r.kind === "loading" && r.load && r.parentId) startLoad(r.parentId, r.load);
  }, [rows]);

  if (dataSources.length === 0) {
    return loaded ? <EmptyState /> : <div style={{ flex: 1, display: "grid", placeItems: "center" }}><span className="spinner" /></div>;
  }

  const { select, setExpanded } = useTree.getState();

  const selectIndex = (i: number) => {
    const r = rows[i];
    if (!r) return;
    select(r.id);
    virt.scrollToIndex(i, { align: "auto" });
  };

  const toggle = (row: TreeRow, open?: boolean) => {
    if (!row.expandable) return;
    const want = open ?? !row.expanded;
    if (row.kind === "ds" && row.conn !== "connected") {
      // expanding a disconnected data source connects it; the tree opens once it is connected
      if (want) connectDs(row.dsId);
      return;
    }
    if (want) { setExpanded(expansionFor(row), true); return; }
    setExpanded([row.id], false);
    // a selection inside the collapsed node moves up to it
    for (let i = selIndex; i >= 0; i = parentIndex(rows, i)) {
      if (rows[i].id === row.id) { if (i !== selIndex) select(row.id); break; }
    }
  };

  const activate = (row: TreeRow) => {
    if (row.kind === "table") openTableData(row.dsId, row.schema!, row.table!);
    else if (row.kind === "error" && row.parentId) retryLoad(row.parentId);
    else if (row.kind === "ds" && row.conn !== "connected") connectDs(row.dsId);
    else toggle(row);
  };

  const move = (from: number, dir: 1 | -1, steps = 1) => {
    let at = from, last = -1;
    for (let i = from + dir; i >= 0 && i < rows.length; i += dir) {
      if (!isRealNode(rows[i])) continue;
      last = i;
      if (--steps === 0) break;
    }
    if (last >= 0) at = last;
    if (at >= 0 && at !== from) selectIndex(at);
  };

  const search = (q: string, from: number, inclusive: boolean) => {
    setQuery(q);
    const i = nextSpeedMatch(speedSearchMatches(rows, q), from, 1, inclusive);
    if (i >= 0) selectIndex(i);
  };

  const openMenuAt = (row: TreeRow, x: number, y: number) => {
    const items = treeMenu(row);
    if (items.length) useStore.getState().showMenu(x, y, items);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const row = selIndex >= 0 ? rows[selIndex] : undefined;
    const mod = e.metaKey || e.ctrlKey;

    if (query) {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setQuery(""); return; }
      if (e.key === "Backspace") { e.preventDefault(); search(query.slice(0, -1), Math.max(selIndex, 0), true); return; }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const i = nextSpeedMatch(matches, selIndex, e.key === "ArrowDown" ? 1 : -1, false);
        if (i >= 0) selectIndex(i);
        return;
      }
    }
    // speed search: just start typing
    if (!mod && !e.altKey && e.key.length === 1 && (e.key !== " " || query)) {
      e.preventDefault();
      search(query + e.key, Math.max(selIndex, 0), true);
      return;
    }

    const page = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? ROW * 10) / ROW) - 1);
    switch (e.key) {
      case "ArrowDown": e.preventDefault(); move(selIndex, 1); break;
      case "ArrowUp": e.preventDefault(); if (selIndex < 0) move(-1, 1); else move(selIndex, -1); break;
      case "PageDown": e.preventDefault(); move(selIndex, 1, page); break;
      case "PageUp": e.preventDefault(); move(Math.max(selIndex, 0), -1, page); break;
      case "Home": e.preventDefault(); move(-1, 1); break;
      case "End": e.preventDefault(); move(rows.length, -1); break;
      case "ArrowRight":
        if (!row) break;
        e.preventDefault();
        if (row.expandable && !row.expanded) toggle(row, true);
        else if (row.expanded) move(selIndex, 1);
        break;
      case "ArrowLeft": {
        if (!row) break;
        e.preventDefault();
        if (row.expanded) toggle(row, false);
        else { const p = parentIndex(rows, selIndex); if (p >= 0) selectIndex(p); }
        break;
      }
      case "Enter": if (row) { e.preventDefault(); activate(row); } break;
      case " ": e.preventDefault(); break; // no page-wise scrolling of the tree on Space
      case "c": case "C":
        if (mod && !e.shiftKey && row && isRealNode(row)) { e.preventDefault(); void copyText(row.label); }
        break;
      case "ContextMenu": case "F10": {
        if (!row || (e.key === "F10" && !e.shiftKey)) break;
        e.preventDefault();
        const el = scrollRef.current?.querySelector<HTMLElement>(`[data-index="${selIndex}"]`);
        const r = el?.getBoundingClientRect();
        if (r) openMenuAt(row, r.left + 40 + row.depth * 16, r.bottom);
        break;
      }
    }
  };

  const noneConnected = !dataSources.some((d) => connections[d.id]);

  return (
    <div style={{ flex: 1, minHeight: 0, position: "relative", display: "flex", flexDirection: "column" }}>
      <div ref={scrollRef} data-db-tree tabIndex={0} role="tree" aria-label="Database" className="focus-within-sel db-tree"
        onKeyDown={onKeyDown} onBlur={() => setQuery("")}
        onContextMenu={(e) => { e.preventDefault(); useStore.getState().showMenu(e.clientX, e.clientY, treeBackgroundMenu()); }}
        style={{ flex: 1, overflow: "auto", outline: "none", minHeight: 0 }}>
        <div style={{ height: virt.getTotalSize(), position: "relative" }}>
          {virt.getVirtualItems().map((vi) => {
            const row = rows[vi.index];
            if (!row) return null;
            const conn = row.kind === "ds" ? connections[row.dsId] : undefined;
            const real = isRealNode(row);
            const icon = rowIcon(row);
            return (
              <div key={row.id} data-index={vi.index} role="treeitem" aria-expanded={row.expandable ? row.expanded : undefined} aria-selected={row.id === selectedId}
                className={"row tree-row" + (row.id === selectedId ? " selected" : "") + (real ? "" : " placeholder")}
                title={rowTitle(row, conn)}
                style={{ position: "absolute", top: 0, left: 0, right: 0, transform: `translateY(${vi.start}px)`, paddingLeft: 4 + row.depth * 16, paddingRight: 8 }}
                onMouseDown={(e) => { if (real && (e.button === 0 || e.button === 2)) select(row.id); }}
                onDoubleClick={() => activate(row)}
                onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); if (real) select(row.id); openMenuAt(row, e.clientX, e.clientY); }}>
                <span className="tree-chevron"
                  onMouseDown={(e) => { if (row.expandable && e.button === 0) { e.stopPropagation(); select(row.id); toggle(row); } }}
                  onDoubleClick={(e) => e.stopPropagation()}>
                  {row.expandable && <Icon name={row.expanded ? "chevronDown" : "chevronRight"} size={14} color="var(--text-muted)" />}
                </span>

                {row.kind === "loading" && <><span className="spinner" style={{ margin: "0 3px" }} /><span className="muted">{row.label}</span></>}
                {row.kind === "empty" && <span className="muted" style={{ fontStyle: "italic", paddingLeft: 2 }}>{row.label}</span>}
                {row.kind === "error" && <>
                  <Icon name="warning" size={14} color="var(--error)" />
                  <span className="ellipsis" style={{ color: "var(--error)", minWidth: 0 }}>{row.label}</span>
                  <span className="tree-link" onMouseDown={(e) => e.stopPropagation()} onClick={() => row.parentId && retryLoad(row.parentId)}>Retry</span>
                </>}

                {real && <>
                  {conn?.status === "connecting"
                    ? <span className="spinner" style={{ margin: "0 3px" }} />
                    : <span style={{ position: "relative", display: "inline-flex" }}>
                        <Icon name={icon.name} size={16} color={icon.color} />
                        {row.kind === "ds" && <StatusDot conn={conn} />}
                      </span>}
                  <span className="ellipsis" style={{ flex: "0 1 auto", minWidth: 0, color: row.system || row.kind === "folder" || row.kind === "group" ? "var(--text-muted)" : undefined }}>
                    <Label text={row.label} query={query} />
                  </span>
                  {row.kind === "ds" && row.readOnly && <Icon name="lock" size={13} color="var(--warning)" />}
                  {/* hints only use the space the name leaves over (basis 0), so a name is never cut short for its hint */}
                  {row.hint && <span className="muted ellipsis tree-hint" style={{ flex: "1 1 0", minWidth: 0 }}>{row.hint}</span>}
                  {conn?.status === "error" && <span className="ellipsis tree-hint" style={{ flex: "1 1 0", minWidth: 0, color: "var(--error)" }}>connection failed</span>}
                </>}
              </div>
            );
          })}
        </div>
        {noneConnected && <div className="muted" style={{ padding: "10px 14px", fontSize: 12, lineHeight: 1.5 }}>Double-click a data source to connect.</div>}
      </div>
      {query && (
        <div className="speed-search" style={{ color: matches.length ? undefined : "var(--error)" }}>
          <Icon name="search" size={13} color="var(--text-muted)" />
          <span style={{ whiteSpace: "pre" }}>{query}</span>
          <span className="muted">{matches.length ? `${Math.max(1, matches.indexOf(selIndex) + 1)}/${matches.length}` : "no match"}</span>
        </div>
      )}
    </div>
  );
}
