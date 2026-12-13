import "./search.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, asDbError, errText, newId } from "../../api/db";
import type { RowsResult } from "../../api/types";
import { Icon } from "../../components/Icon";
import { Splitter } from "../../components/Splitter";
import type { EditorTabProps } from "../../extensions";
import { buildSearchQuery, buildSearchWhere, type SearchMode } from "../../lib/sql/page";
import { qualified } from "../../lib/sql/quote";
import { ensureSchemaColumns, schemaKey, useMeta } from "../../meta";
import { useStore } from "../../store";
import type { TabSpec } from "../../tabs";
import { ConnectPlaceholder, dropIfNotConnected, MissingDataSource, shouldTakeFocus, useDsGate } from "../grid/connection";
import { formatElapsed, groupDigits, plural } from "../grid/format";
import { GRID_HEAD_H, GRID_ROW_H, ResultGrid } from "../grid/ResultGrid";
import { planSearch, runPool, SEARCH_CONCURRENCY } from "./plan";

type SearchSpec = Extract<TabSpec, { kind: "search" }>;

type TableStatus =
  | { state: "pending" }
  | { state: "running" }
  | { state: "done"; result: RowsResult; where: string }
  | { state: "error"; message: string }
  /** no column of the table can hold the text */
  | { state: "skipped" }
  | { state: "stopped" };

interface Run { text: string; mode: SearchMode; limit: number; tables: string[]; startedAt: number; finishedAt: number | null }
interface Control { id: number; stopped: boolean; queryIds: Set<string>; done: Promise<void> }

const SECTION_ROWS = 12;

export function SearchTab({ tab, active }: EditorTabProps) {
  if (tab.spec.kind !== "search") return null;
  return <SearchView spec={tab.spec} active={active} />;
}

function SearchView({ spec, active }: { spec: SearchSpec; active: boolean }) {
  const { dsId, schema } = spec;
  const gate = useDsGate(dsId, active);
  const tables = useMeta((s) => s.columns[schemaKey(dsId, schema)]);
  const [metaError, setMetaError] = useState<string | null>(null);

  const [text, setText] = useState("");
  const [mode, setMode] = useState<SearchMode>("contains");
  const [limit, setLimit] = useState(50);
  const [includeViews, setIncludeViews] = useState(false);
  const [checked, setChecked] = useState<Set<string> | null>(null);
  const [scopeFilter, setScopeFilter] = useState("");
  const [scopeW, setScopeW] = useState(290);

  const [run, setRun] = useState<Run | null>(null);
  const [status, setStatus] = useState<Record<string, TableStatus>>({});
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const control = useRef<Control | null>(null);
  const seq = useRef(0);
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const sectionsRef = useRef<HTMLDivElement>(null);

  // metadata: once visible and connected
  const loadMeta = useCallback(() => {
    setMetaError(null);
    ensureSchemaColumns(dsId, schema).catch((e) => setMetaError(errText(e)));
  }, [dsId, schema]);
  useEffect(() => { if (active && gate.connected && !tables) loadMeta(); }, [active, gate.connected, tables, loadMeta]);

  // initial scope: the tables named by the tab, otherwise everything (views take part only when included)
  useEffect(() => {
    if (!tables || checked) return;
    if (spec.tables?.length) {
      setChecked(new Set(spec.tables));
      if (tables.some((t) => t.kind === "view" && spec.tables!.includes(t.table))) setIncludeViews(true);
    } else {
      setChecked(new Set(tables.map((t) => t.table)));
    }
  }, [tables, checked, spec.tables]);

  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => { if (shouldTakeFocus(rootRef.current)) inputRef.current?.focus(); }, 0);
    return () => clearTimeout(t);
  }, [active, !!tables]);

  const stop = useCallback(() => {
    const c = control.current;
    if (!c || c.stopped) return;
    c.stopped = true;
    for (const id of c.queryIds) api.cancel(id).catch(() => { /* already finished */ });
  }, []);
  // closing the tab stops the search
  useEffect(() => () => { stop(); seq.current++; }, [stop]);

  const searching = !!run && run.finishedAt === null;

  const start = async () => {
    const needle = text;
    if (!needle || !tables || !checked) return;
    // the previous search must be fully out of the way first: never more than SEARCH_CONCURRENCY statements at once
    const mine = ++seq.current;
    const prev = control.current;
    if (prev) { stop(); await prev.done; }
    if (mine !== seq.current) return;
    if (!(await useStore.getState().ensureConnected(dsId)) || mine !== seq.current) return;

    const targets = planSearch(tables, needle, checked, includeViews);
    const max = Math.max(1, Math.min(10_000, Math.floor(limit) || 50));
    const initial: Record<string, TableStatus> = {};
    for (const t of targets) initial[t.table] = t.columns.length ? { state: "pending" } : { state: "skipped" };
    setStatus(initial);
    setCollapsed(new Set());
    setRun({ text: needle, mode, limit: max, tables: targets.map((t) => t.table), startedAt: Date.now(), finishedAt: null });

    let finish!: () => void;
    const ctl: Control = { id: mine, stopped: false, queryIds: new Set(), done: new Promise<void>((r) => { finish = r; }) };
    control.current = ctl;
    const current = () => seq.current === mine;
    const put = (table: string, st: TableStatus) => { if (current()) setStatus((s) => ({ ...s, [table]: st })); };

    await runPool(targets.filter((t) => t.columns.length), SEARCH_CONCURRENCY, async (t) => {
      const queryId = newId();
      ctl.queryIds.add(queryId);
      put(t.table, { state: "running" });
      try {
        const sql = buildSearchQuery({ schema, table: t.table, columns: t.columns, text: needle, mode, limit: max + 1 });
        const res = await api.execute({ dsId, sessionId: null, schema, sql, maxRows: max, queryId });
        if (res.kind === "rows") put(t.table, { state: "done", result: res, where: buildSearchWhere(t.columns, needle, mode) });
        else put(t.table, { state: "error", message: "The statement did not return rows." });
      } catch (e) {
        // one table failing (no privilege, a broken view…) is shown on its row; the others go on
        put(t.table, asDbError(e).code === "CANCELLED" ? { state: "stopped" } : { state: "error", message: errText(e) });
        if (await dropIfNotConnected(e, dsId)) ctl.stopped = true;
      } finally {
        ctl.queryIds.delete(queryId);
      }
    }, () => ctl.stopped);

    finish();
    if (control.current === ctl) control.current = null;
    if (!current()) return;
    setStatus((s) => {
      const next = { ...s };
      for (const k of Object.keys(next)) if (next[k].state === "pending" || next[k].state === "running") next[k] = { state: "stopped" };
      return next;
    });
    setRun((r) => (r ? { ...r, finishedAt: Date.now() } : r));
  };

  const visibleTables = useMemo(() => {
    const f = scopeFilter.trim().toLowerCase();
    return (tables ?? []).filter((t) => (includeViews || t.kind !== "view") && (!f || t.table.toLowerCase().includes(f)));
  }, [tables, includeViews, scopeFilter]);
  const scopeCount = useMemo(() => (tables ?? []).filter((t) => (includeViews || t.kind !== "view") && checked?.has(t.table)).length, [tables, includeViews, checked]);

  const summary = useMemo(() => {
    if (!run) return null;
    let finished = 0, hits = 0, rows = 0, failed = 0, more = false;
    for (const name of run.tables) {
      const st = status[name];
      if (!st) continue;
      if (st.state === "done" || st.state === "error" || st.state === "skipped") finished++;
      if (st.state === "error") failed++;
      if (st.state === "done" && st.result.rows.length) { hits++; rows += st.result.rows.length; more ||= st.result.truncated; }
    }
    return { finished, hits, rows, failed, more, total: run.tables.length };
  }, [run, status]);

  // a data source removed while the tab is open: results on screen stay; without metadata there is nothing to show
  if (!gate.ds && !tables) return <MissingDataSource what={`Search in ${schema}`} />;
  if (!tables) {
    if (!gate.connected) return <ConnectPlaceholder gate={gate} what={`search in ${schema}`} />;
    return (
      <div style={{ flex: 1, display: "grid", placeItems: "center" }} className="muted">
        {metaError
          ? <div style={{ textAlign: "center" }}><div style={{ color: "var(--error)", marginBottom: 10, userSelect: "text", WebkitUserSelect: "text" }}>{metaError}</div><button className="btn" onClick={loadMeta}>Retry</button></div>
          : <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><span className="spinner" /> Loading tables of {schema}…</span>}
      </div>
    );
  }

  const toggle = (name: string) => setChecked((prev) => {
    const next = new Set(prev ?? []);
    if (next.has(name)) next.delete(name); else next.add(name);
    return next;
  });
  const setAll = (on: boolean) => setChecked((prev) => {
    const next = new Set(prev ?? []);
    for (const t of visibleTables) { if (on) next.add(t.table); else next.delete(t.table); }
    return next;
  });
  const jumpTo = (name: string) => {
    setCollapsed((c) => { if (!c.has(name)) return c; const n = new Set(c); n.delete(name); return n; });
    requestAnimationFrame(() => sectionsRef.current?.querySelector<HTMLElement>(`[data-table="${CSS.escape(name)}"]`)?.scrollIntoView({ block: "start" }));
  };
  const openInTable = (name: string, where: string) =>
    useStore.getState().openTab({ kind: "table", dsId, schema, table: name, where }, `${name} [${run && run.text.length > 20 ? run.text.slice(0, 19) + "…" : run?.text ?? "search"}]`);

  const matched = run ? run.tables.filter((n) => { const st = status[n]; return st?.state === "done" && st.result.rows.length > 0; }) : [];
  const canSearch = text !== "" && scopeCount > 0;

  return (
    <div ref={rootRef} className="fs-root">
      <div className="fs-form">
        <div style={{ position: "relative", flex: 1, minWidth: 160, maxWidth: 560 }}>
          <span className="muted" style={{ position: "absolute", left: 8, top: 7 }}><Icon name="search" size={14} /></span>
          <input ref={inputRef} type="text" value={text} placeholder={`Text to find in ${schema}`} spellCheck={false} autoComplete="off"
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && canSearch) { e.preventDefault(); void start(); }
              else if (e.key === "Escape" && searching) { e.preventDefault(); e.stopPropagation(); stop(); }
            }} />
        </div>
        <select value={mode} onChange={(e) => setMode(e.target.value as SearchMode)} title="How a value must match the text">
          <option value="contains">Contains</option>
          <option value="exact">Exact match</option>
        </select>
        <label className="muted" style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12 }}>
          Rows per table
          <input type="number" min={1} max={10000} value={limit} style={{ width: 70 }} onChange={(e) => setLimit(Number(e.target.value))} />
        </label>
        {searching
          ? <button className="btn" onClick={stop} style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><Icon name="stop" size={12} color="var(--error)" />Stop</button>
          : <button className="btn primary" disabled={!canSearch} onClick={() => void start()}>Search</button>}
        <span style={{ flex: 1 }} />
        {gate.ds?.readOnly && <span className="q-badge"><Icon name="lock" size={12} /> Read-only</span>}
      </div>
      <div className="fs-body">
        <div className="fs-scope" style={{ width: scopeW }}>
          <div className="fs-scope-head">
            <b>Search in</b>
            <span className="muted">{groupDigits(scopeCount)} of {groupDigits((tables ?? []).filter((t) => includeViews || t.kind !== "view").length)}</span>
            <span style={{ flex: 1 }} />
            <button className="q-link" onClick={() => setAll(true)}>All</button>
            <button className="q-link" onClick={() => setAll(false)}>None</button>
          </div>
          <div style={{ padding: "0 10px 6px 12px", display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
            <input value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value)} placeholder="Filter tables" spellCheck={false} style={{ flex: 1, minWidth: 0, height: 24, padding: "0 8px", fontSize: 12 }} />
            <label className="muted" style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 12, whiteSpace: "nowrap" }} title="Views can be slow to search; they are left out unless included here">
              <input type="checkbox" checked={includeViews} onChange={(e) => setIncludeViews(e.target.checked)} style={{ accentColor: "var(--accent)", margin: 0 }} /> Views
            </label>
          </div>
          <div className="fs-scope-list">
            {visibleTables.map((t) => {
              const st = run?.tables.includes(t.table) ? status[t.table] : undefined;
              const hit = st?.state === "done" && st.result.rows.length > 0;
              return (
                <div key={t.table}>
                  <div className={"fs-item" + (hit ? " linked" : "")} onClick={hit ? () => jumpTo(t.table) : undefined} title={hit ? "Show the matching rows" : undefined}>
                    <input type="checkbox" checked={!!checked?.has(t.table)} onClick={(e) => e.stopPropagation()} onChange={() => toggle(t.table)} />
                    <Icon name={t.kind === "view" ? "view" : "table"} size={14} color={t.kind === "view" ? "var(--icon-muted)" : "var(--icon-blue)"} />
                    <span className="fs-item-name" title={t.table}>{t.table}</span>
                    {st && <StateBadge st={st} />}
                  </div>
                  {st?.state === "error" && <div className="fs-item-error">{st.message}</div>}
                </div>
              );
            })}
            {visibleTables.length === 0 && <div className="muted" style={{ padding: "10px 12px", fontSize: 12 }}>{tables.length ? "No tables match" : `${schema} has no tables`}</div>}
          </div>
        </div>
        <Splitter dir="x" onDrag={(d) => setScopeW((w) => Math.max(200, Math.min(600, w + d)))} />
        <div className="fs-results">
          {run && summary ? (
            <>
              <div className="fs-summary">
                {searching && <span className="spinner" />}
                <span>
                  {searching ? "Searching" : summary.finished < summary.total ? "Stopped after" : "Searched"} {groupDigits(summary.finished)} of {plural(summary.total, "table")}
                </span>
                <span>·</span>
                <span style={{ color: summary.hits ? "var(--text)" : undefined }}>
                  {summary.hits ? `${groupDigits(summary.rows)}${summary.more ? "+" : ""} row${summary.rows === 1 ? "" : "s"} in ${plural(summary.hits, "table")}` : "no matches"}
                </span>
                {summary.failed > 0 && <><span>·</span><span style={{ color: "var(--error)" }}>{summary.failed} failed</span></>}
                {run.finishedAt !== null && <><span>·</span><span>{formatElapsed(run.finishedAt - run.startedAt)}</span></>}
                <span style={{ flex: 1 }} />
                <span className="mono ellipsis" style={{ maxWidth: 320 }} title={run.text}>{run.mode === "exact" ? "= " : "contains "}“{run.text}”</span>
              </div>
              <div className="fs-progress"><div style={{ width: `${summary.total ? (summary.finished / summary.total) * 100 : 100}%`, opacity: searching ? 1 : 0 }} /></div>
              {matched.length === 0 ? (
                <div className="fs-hint">
                  {searching ? "No matches yet…" : summary.failed === summary.total && summary.total > 0 ? "Every table failed — see the messages in the table list." : `Nothing in ${plural(summary.total, "table")} ${run.mode === "exact" ? "equals" : "contains"} “${run.text}”.`}
                </div>
              ) : (
                <div ref={sectionsRef} className="fs-sections">
                  {matched.map((name) => {
                    const st = status[name];
                    if (st?.state !== "done") return null;
                    const n = st.result.rows.length;
                    const open = !collapsed.has(name);
                    return (
                      <div key={name} className={"fs-section" + (matched.length === 1 && open ? " fill" : "")} data-table={name}>
                        <div className="fs-section-head" onClick={() => setCollapsed((c) => { const next = new Set(c); if (open) next.add(name); else next.delete(name); return next; })}>
                          <Icon name={open ? "chevronDown" : "chevronRight"} size={14} />
                          <Icon name="table" size={14} color="var(--icon-blue)" />
                          <b>{name}</b>
                          <span className="muted" style={{ fontSize: 12 }}>{groupDigits(n)}{st.result.truncated ? "+" : ""} row{n === 1 ? "" : "s"} · {formatElapsed(st.result.elapsedMs)}</span>
                          <span style={{ flex: 1 }} />
                          <button className="q-link" style={{ fontSize: 12 }} title="Open the table with this search as its filter" onClick={(e) => { e.stopPropagation(); openInTable(name, st.where); }}>Open in table view</button>
                        </div>
                        {open && (
                          <div className="fs-section-grid" style={matched.length === 1 ? undefined : { height: GRID_HEAD_H + Math.min(n, SECTION_ROWS) * GRID_ROW_H + 14 }}>
                            <ResultGrid columns={st.result.columns} rows={st.result.rows} active={active} insertTable={qualified(schema, name)}
                              highlight={{ text: run.text, exact: run.mode === "exact" }} />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : (
            <div className="fs-hint">
              <div>
                Type a value and press Enter to look for it in every selected table of <b>{schema}</b>.
                <div style={{ fontSize: 12, marginTop: 6 }}>Text columns are always searched; number and date columns only when the text could be a number or a date. Binary columns are skipped.</div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function StateBadge({ st }: { st: TableStatus }) {
  switch (st.state) {
    case "pending": return <span className="fs-item-state" title="Waiting">…</span>;
    case "running": return <span className="fs-item-state"><span className="spinner" /></span>;
    case "done": {
      const n = st.result.rows.length;
      return n ? <span className="fs-item-state hit">{groupDigits(n)}{st.result.truncated ? "+" : ""}</span> : <span className="fs-item-state" title="No matches">0</span>;
    }
    case "error": return <span className="fs-item-state err" title={st.message}><Icon name="warning" size={12} />failed</span>;
    case "skipped": return <span className="fs-item-state" title="No column of this table can hold the text">skipped</span>;
    case "stopped": return <span className="fs-item-state" title="Not searched">stopped</span>;
  }
}
