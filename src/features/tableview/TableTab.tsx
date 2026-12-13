import "./tableview.css";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, errText, newId } from "../../api/db";
import type { Cell, RowsResult } from "../../api/types";
import { Modal } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import type { EditorTabProps } from "../../extensions";
import { buildCountQuery, buildTableQuery, cleanWhere, type OrderKey } from "../../lib/sql/page";
import { qualified } from "../../lib/sql/quote";
import { ensureTableDetails, ensureTables, schemaKey, tableKey, useMeta } from "../../meta";
import { confirmDialog, isMac, useConnection, useStore, type MenuItem } from "../../store";
import type { TabSpec } from "../../tabs";
import { ConnectPlaceholder, dropIfNotConnected, MissingDataSource, shouldTakeFocus, useDsGate } from "../grid/connection";
import type { GridEditing } from "../grid/editing";
import { useCsvExport } from "../grid/exportCsv";
import { formatElapsed, groupDigits } from "../grid/format";
import { QIcon } from "../grid/icons";
import { chordLetter } from "../grid/keys";
import { ResultGrid, type GridCellContext, type ResultGridHandle } from "../grid/ResultGrid";
import { QuerySlot } from "../grid/runner";
import {
  addRow, buildStatements, buildView, deleteRows, editCounts, editSummary, hasEdits, isCutOff, isGeneratedColumn, keyColumns, NO_EDITS,
  revertRange, rowAddressable, setCell, type Edits, type EditStatement, type EditTarget,
} from "./edits";
import { filterKey, loadFilterHistory, saveFilter } from "./filterHistory";
import { FilterInput } from "./FilterInput";
import { addFilter, filteredTitle, orderByText, pageLabel, referencedRowWhere, sortCycle, valueCondition } from "./tableState";

type TableSpec = Extract<TabSpec, { kind: "table" }>;

const PAGE_SIZES = [100, 500, 1000];
const PAGE_SIZE_KEY = "db-tools.table.pageSize";

function loadPageSize(): number {
  try {
    const n = Number(localStorage.getItem(PAGE_SIZE_KEY));
    return PAGE_SIZES.includes(n) ? n : 500;
  } catch {
    return 500;
  }
}

/** What the grid currently shows was loaded with these. */
interface Params { where: string; sort: OrderKey[]; offset: number; pageSize: number }
interface Page extends Params { result: RowsResult; sql: string }

export function TableTab({ tab, active }: EditorTabProps) {
  if (tab.spec.kind !== "table") return null;
  return <TableView spec={tab.spec} active={active} />;
}

function TableView({ spec, active }: { spec: TableSpec; active: boolean }) {
  const { dsId, schema, table } = spec;
  const gate = useDsGate(dsId, active);
  const conn = useConnection(dsId);
  const mariaDb = conn?.status === "connected" ? conn.info.isMariaDb : gate.ds?.kind === "mariadb";
  const info = useMeta((s) => s.tables[schemaKey(dsId, schema)])?.find((t) => t.name === table);
  const details = useMeta((s) => s.details[tableKey(dsId, schema, table)]);

  const [page, setPage] = useState<Page | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState(() => cleanWhere(spec.where));
  const [pageSize, setPageSize] = useState(loadPageSize);
  const [count, setCount] = useState<{ where: string; value: string } | null>(null);
  const [counting, setCounting] = useState(false);
  const [history, setHistory] = useState(() => loadFilterHistory(filterKey(dsId, schema, table)));
  // pending changes of the page on screen; nothing reaches the database before Submit
  const [edits, setEditsState] = useState<Edits>(NO_EDITS);
  const editsRef = useRef<Edits>(NO_EDITS);
  const setEdits = useCallback((next: Edits | ((cur: Edits) => Edits)) => {
    editsRef.current = typeof next === "function" ? next(editsRef.current) : next;
    setEditsState(editsRef.current);
  }, []);
  const [preview, setPreview] = useState<EditStatement[] | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // the parameters of the page on screen; a failed load never replaces them
  const params = useRef<Params>({ where: cleanWhere(spec.where), sort: [], offset: 0, pageSize });
  const slot = useRef(new QuerySlot()).current;
  const countSlot = useRef(new QuerySlot()).current;
  const seq = useRef(0);
  const started = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<ResultGridHandle>(null);
  const csv = useCsvExport();

  const load = useCallback(async (patch: Partial<Params> = {}) => {
    // loading another page (or the same one again) replaces the rows the pending changes belong to
    if (hasEdits(editsRef.current)) {
      const n = editCounts(editsRef.current).total;
      const ok = await confirmDialog("Discard Changes", `${n} row${n === 1 ? " has" : "s have"} changes that were not submitted (${editSummary(editsRef.current)}). Discard them?`, { okLabel: "Discard", danger: true });
      if (!ok) return;
    }
    const q: Params = { ...params.current, ...patch };
    const mine = ++seq.current;
    setLoading(true);
    try {
      if (!(await useStore.getState().ensureConnected(dsId))) {
        if (mine === seq.current) { setLoading(false); setError("Not connected."); }
        return;
      }
      if (mine !== seq.current) return; // a newer request started while connecting
      const sql = buildTableQuery({ schema, table, where: q.where, orderBy: q.sort, limit: q.pageSize + 1, offset: q.offset });
      // LIMIT pageSize + 1 with maxRows = pageSize: `truncated` tells whether there is a next page, no COUNT(*) needed
      const res = await slot.run({ dsId, sessionId: null, schema, sql, maxRows: q.pageSize });
      if (res === null || mine !== seq.current) return; // superseded or cancelled: newer state owns the screen
      if (res.kind !== "rows") throw new Error("The statement did not return rows.");
      params.current = q;
      setEdits(NO_EDITS);
      setPage({ ...q, result: res, sql });
      setError(null);
      setLoading(false);
      if (q.where) setHistory(saveFilter(filterKey(dsId, schema, table), q.where));
    } catch (e) {
      if (mine !== seq.current) return;
      await dropIfNotConnected(e, dsId);
      setError(errText(e));
      setLoading(false);
    }
  }, [dsId, schema, table, slot, setEdits]);

  const cancelLoad = () => { seq.current++; slot.cancel(); setLoading(false); };

  // first load: only once the tab is visible and the data source is connected
  useEffect(() => {
    if (!active || !gate.connected || started.current) return;
    started.current = true;
    void load();
    ensureTables(dsId, schema).catch(() => { /* estimate and kind are optional */ });
    ensureTableDetails(dsId, schema, table).catch(() => { /* foreign keys and completion are optional */ });
  }, [active, gate.connected, load, dsId, schema, table]);

  // closing the tab stops whatever is still running
  // (`started` is reset so a re-mount — React StrictMode mounts twice in development — loads again)
  useEffect(() => () => { seq.current++; slot.cancel(); countSlot.cancel(); started.current = false; }, [slot, countSlot]);

  // shown again: keyboard goes to the grid unless something in the tab already has it
  useEffect(() => {
    if (!active) return;
    const t = setTimeout(() => { if (shouldTakeFocus(rootRef.current)) gridRef.current?.focus(); }, 0);
    return () => clearTimeout(t);
  }, [active, page === null]);

  const applyWhere = (text: string) => {
    const where = cleanWhere(text);
    setDraft(where);
    void load({ where, offset: 0 });
  };
  const refresh = () => { setCount(null); void load(); };
  const changePageSize = (n: number) => {
    setPageSize(n);
    try { localStorage.setItem(PAGE_SIZE_KEY, String(n)); } catch { /* storage unavailable */ }
    // keep the first visible row on the new page
    void load({ pageSize: n, offset: Math.floor(params.current.offset / n) * n });
  };

  const runCount = async () => {
    const where = params.current.where;
    setCounting(true);
    try {
      if (!(await useStore.getState().ensureConnected(dsId))) return;
      const res = await countSlot.run({ dsId, sessionId: null, schema, sql: buildCountQuery({ schema, table, where }), maxRows: 1 });
      if (res?.kind === "rows" && res.rows[0]?.[0] != null) setCount({ where, value: res.rows[0][0] });
    } catch (e) {
      useStore.getState().notify("error", "Cannot count rows", errText(e));
    } finally {
      setCounting(false);
    }
  };

  const columns = page?.result.columns;
  const rows = page?.result.rows;
  const gridSort = useMemo(() => {
    if (!page) return [];
    return page.sort.map((k) => ({ column: page.result.columns.findIndex((c) => c.name === k.column), dir: k.dir })).filter((s) => s.column >= 0);
  }, [page]);

  const onHeaderClick = useCallback((col: number, e: { alt: boolean }) => {
    const name = columns?.[col]?.name;
    if (name) void load({ sort: sortCycle(params.current.sort, name, e.alt), offset: 0 });
  }, [columns, load]);

  const cellMenu = useCallback((ctx: GridCellContext): MenuItem[] => {
    const name = ctx.column.name;
    const eq = valueCondition(name, ctx.value, ctx.column.category, { mariaDb });
    const ne = valueCondition(name, ctx.value, ctx.column.category, { mariaDb, exclude: true });
    const items: MenuItem[] = [
      { label: "Filter by This Value", disabled: eq === null, onClick: () => eq && applyWhere(addFilter(params.current.where, eq)) },
      { label: "Exclude This Value", disabled: ne === null, onClick: () => ne && applyWhere(addFilter(params.current.where, ne)) },
      { label: "Clear Filter", disabled: !params.current.where, onClick: () => applyWhere("") },
    ];
    for (const fk of details?.foreignKeys ?? []) {
      if (!fk.columns.includes(name) || !columns) continue;
      const where = referencedRowWhere(fk, columns, ctx.cells);
      items.push({
        label: `Go to Referenced Row in ${fk.refTable}`, disabled: where === null,
        onClick: () => where && useStore.getState().openTab({ kind: "table", dsId, schema: fk.refSchema, table: fk.refTable, where }, filteredTitle(fk.refTable, where)),
      });
    }
    return items;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [details, columns, mariaDb, dsId, load]);

  // —— editing ——
  // A row can only be changed when it can be addressed: the table needs a primary key (or a NOT NULL unique key).
  const key = useMemo(() => {
    const names = details && keyColumns(details);
    if (!names || !columns) return null;
    const at = names.map((n) => columns.findIndex((c) => c.name === n));
    return at.every((i) => i >= 0) ? at : null;
  }, [details, columns]);
  const readOnlyWhy = gate.ds?.readOnly ? "The data source is read-only."
    : !gate.ds ? "The data source was removed."
      : info?.kind === "view" ? "Views cannot be edited here."
        : !details ? "The table structure is still loading."
          : !key ? "The table has no primary key (or NOT NULL unique key), so its rows cannot be addressed one by one."
            : null;
  const generated = useMemo(() => {
    const byName = new Map(details?.columns.map((c) => [c.name, isGeneratedColumn(c.extra)]));
    return columns?.map((c) => byName.get(c.name) === true) ?? [];
  }, [details, columns]);
  const target = useMemo<EditTarget | null>(
    () => (columns && rows && key ? { schema, table, columns, rows, key } : null), [schema, table, columns, rows, key]);
  const view = useMemo(() => (rows && columns ? buildView(rows, edits, columns.length) : null), [rows, columns, edits]);

  const submit = useCallback(() => {
    if (!target || !hasEdits(editsRef.current)) return;
    setPreview(buildStatements(editsRef.current, target));
  }, [target]);

  const runSubmit = async (statements: EditStatement[]) => {
    setPreview(null);
    if (!statements.length || submitting) return;
    setSubmitting(true);
    // a session of its own: the statements share one connection, hence one transaction
    const sessionId = newId();
    const exec = (sql: string) => api.execute({ dsId, sessionId, schema, sql, maxRows: 1, queryId: newId() });
    let failed: string | null = null;
    let missed = 0;
    try {
      if (!(await useStore.getState().ensureConnected(dsId))) return;
      await exec("START TRANSACTION");
      try {
        for (const st of statements) {
          failed = st.sql;
          const res = await exec(st.sql);
          const n = res.kind === "update" ? res.affectedRows : 0;
          if (st.kind !== "insert" && n > 1) throw new Error(`The statement changed ${n} rows instead of one.`);
          if (st.kind !== "insert" && n === 0) missed++;
        }
        failed = null;
        await exec("COMMIT");
      } catch (e) {
        try { await exec("ROLLBACK"); } catch { /* the connection is gone: the server rolled back already */ }
        throw e;
      }
      const summary = editSummary(editsRef.current);
      setEdits(NO_EDITS);
      setCount(null);
      useStore.getState().notify(missed ? "warning" : "success", `Changes saved to ${table}`,
        missed ? `${summary}. ${missed} statement${missed === 1 ? "" : "s"} matched no row — the row was probably changed or removed by someone else.` : summary);
      void load();
    } catch (e) {
      await dropIfNotConnected(e, dsId);
      useStore.getState().notify("error", "Changes were not saved", `${errText(e)}${failed ? `\n\n${failed}` : ""}\n\nNothing was changed: the transaction was rolled back.`);
    } finally {
      api.closeSession(dsId, sessionId).catch(() => { /* nothing to close */ });
      setSubmitting(false);
    }
  };

  const gridEdit = useMemo<GridEditing | null>(() => {
    if (readOnlyWhy !== null || !target || !view) return null;
    const loaded = target.rows.length;
    return {
      rowState: view.state,
      marks: view.marks,
      dirty: hasEdits(edits),
      blocked: (row, col) => {
        if (generated[col]) return "The column is generated by the server.";
        if (row >= loaded) return null;
        if (edits.deleted[row]) return "The row is marked for deletion. Revert it first.";
        if (!rowAddressable(target, row)) return "The row's key value is too large to address the row.";
        if (isCutOff(target.rows[row][col], target.columns[col])) return "The value is too large to edit here.";
        return null;
      },
      setCell: (row, col, value: Cell) => setEdits((cur) => setCell(cur, loaded, row, col, value, target.rows[row]?.[col])),
      addRow: () => setEdits((cur) => addRow(cur)),
      deleteRows: (list) => setEdits((cur) => deleteRows(cur, loaded, list.filter((r) => r >= loaded || rowAddressable(target, r)))),
      revert: (g) => setEdits((cur) => revertRange(cur, loaded, g, target.columns.length)),
      submit,
    };
  }, [readOnlyWhy, target, view, edits, generated, setEdits, submit]);

  const completionColumns = useMemo(
    () => details?.columns.map((c) => ({ name: c.name, type: c.columnType })) ?? columns?.map((c) => ({ name: c.name, type: c.typeName.toLowerCase() })) ?? [],
    [details, columns]);

  // a data source removed while the tab is open: what is on screen stays (the shell explains); nothing new can load
  if (!gate.ds && !page) return <MissingDataSource what={`${schema}.${table}`} />;
  if (!page && !gate.connected && !loading) return <ConnectPlaceholder gate={gate} what={`load ${schema}.${table}`} />;

  const shown = rows?.length ?? 0;
  const pending = editCounts(edits);
  const editTitle = (what: string) => (readOnlyWhy ? `${what} — not available: ${readOnlyWhy}` : what);
  const deleteSelected = () => {
    const g = gridRef.current?.selection();
    if (!g || !gridEdit) return;
    const list: number[] = [];
    for (let r = g.r0; r <= g.r1; r++) list.push(r);
    gridEdit.deleteRows(list);
    gridRef.current?.focus();
  };
  const label = page ? pageLabel({
    offset: page.offset, shown, hasMore: page.result.truncated,
    exact: count && count.where === page.where ? count.value : null,
    estimate: info?.rowsEstimate ?? null, filtered: !!page.where,
  }, groupDigits) : null;
  const where = page?.where ?? params.current.where;
  const sort = page?.sort ?? [];
  const dirty = cleanWhere(draft) !== where;
  const size = page?.pageSize ?? pageSize;

  const onKeyDown = (e: React.KeyboardEvent) => {
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (e.key === "F5" || (mod && !e.shiftKey && !e.altKey && chordLetter(e) === "r")) { e.preventDefault(); refresh(); }
  };

  return (
    <div ref={rootRef} className="tv-root" onKeyDown={onKeyDown}>
      <div className="q-toolbar">
        <button className="icon-btn" title={`Reload Page (${isMac ? "⌘R" : "F5"})`} onClick={refresh}><Icon name="refresh" /></button>
        <span className="q-sep" />
        <button className="icon-btn" title="First Page" disabled={!page || page.offset === 0} onClick={() => void load({ offset: 0 })}><QIcon name="firstPage" /></button>
        <button className="icon-btn" title="Previous Page" disabled={!page || page.offset === 0} onClick={() => void load({ offset: Math.max(0, page!.offset - size) })}><Icon name="chevronLeft" /></button>
        <span className="tv-page">
          {label ? (
            <>
              <span>{label.range}</span>
              <span className="muted">of</span>
              {label.known ? <span>{label.total}</span>
                : counting ? <><span className="muted">{label.total}</span><span className="spinner" /></>
                  : <button className="tv-count" title="Click to count the rows exactly (runs SELECT COUNT(*))" onClick={() => void runCount()}>{label.total}</button>}
            </>
          ) : <span className="muted">–</span>}
        </span>
        <button className="icon-btn" title="Next Page" disabled={!page || !page.result.truncated} onClick={() => void load({ offset: page!.offset + size })}><Icon name="chevronRight" /></button>
        <span className="q-sep" />
        <select value={size} title="Page size" onChange={(e) => changePageSize(Number(e.target.value))}>
          {PAGE_SIZES.map((n) => <option key={n} value={n}>{n} rows</option>)}
        </select>
        <span className="q-sep" />
        <button className="icon-btn" title={editTitle(`Add Row (${isMac ? "⌘N" : "Alt+Insert"})`)} disabled={!gridEdit || submitting}
          onClick={() => { gridEdit?.addRow(); gridRef.current?.focus(); }}><Icon name="plus" /></button>
        <button className="icon-btn" title={editTitle(`Delete Selected Rows (${isMac ? "⌘⌫" : "Ctrl+Y"})`)} disabled={!gridEdit || submitting || shown + edits.added.length === 0}
          onClick={deleteSelected}><Icon name="minus" /></button>
        <button className="icon-btn" title="Revert All Changes" disabled={!gridEdit || submitting || pending.total === 0} onClick={() => setEdits(NO_EDITS)}><Icon name="rollback" /></button>
        <button className="icon-btn" title={editTitle(`Submit Changes (${isMac ? "⌘Enter" : "Ctrl+Enter"}) — shows the SQL first`)} disabled={!gridEdit || submitting || pending.total === 0} onClick={submit}>
          <Icon name="check" color={pending.total ? "var(--success)" : undefined} /><span>Submit{pending.total ? ` (${pending.total})` : ""}</span>
        </button>
        <span className="q-sep" />
        <button className="icon-btn" title="Export all rows matching the filter to a CSV file" disabled={!page || csv.exporting}
          onClick={() => void csv.start({ dsId, schema, sql: buildTableQuery({ schema, table, where, orderBy: sort }), suggestedName: table })}>
          <Icon name="export" /><span>Export CSV</span>
        </button>
        <button className="icon-btn" title="Show the CREATE statement"
          onClick={() => useStore.getState().openTab({ kind: "ddl", dsId, schema, name: table, objectKind: info?.kind ?? "table" })}>
          <QIcon name="ddl" /><span>DDL</span>
        </button>
        <span style={{ flex: 1 }} />
        <span className="q-status">
          {csv.exporting && <><span className="spinner" /> Exporting… <button className="q-link" onClick={csv.cancel}>Cancel</button></>}
          {submitting && <><span className="spinner" /> Saving…</>}
          {pending.total > 0 && !submitting && <span className="tv-pending" title="Not saved yet. Submit writes them to the database; Revert drops them.">{editSummary(edits)} · not submitted</span>}
          {loading ? <><span className="spinner" /> Loading… <button className="q-link" onClick={cancelLoad}>Cancel</button></>
            : page && !csv.exporting && !submitting && pending.total === 0 ? <span title={page.sql}>{groupDigits(shown)} row{shown === 1 ? "" : "s"} · {formatElapsed(page.result.elapsedMs)}</span> : null}
          {gate.ds?.readOnly && <span className="q-badge" title="This data source is read-only"><Icon name="lock" size={12} /> Read-only</span>}
        </span>
      </div>
      <div className="tv-filter">
        <span className={"tv-kw" + (where ? " on" : "")}>WHERE</span>
        <FilterInput value={draft} onChange={setDraft} onApply={applyWhere} columns={completionColumns} history={history}
          placeholder="Filter rows with a SQL condition, e.g.  status = 'NEW' AND qty > 1" invalid={!!error && dirty === false} dirty={dirty} />
        {(draft || where) && <button className="icon-btn tv-x" title="Clear Filter" onClick={() => applyWhere("")}><Icon name="close" size={12} /></button>}
        {sort.length > 0 && (
          <>
            <span className="q-sep" />
            <span className="tv-kw on">ORDER BY</span>
            <span className="tv-order" title={orderByText(sort)}>{orderByText(sort)}</span>
            <button className="icon-btn tv-x" title="Clear Sorting" onClick={() => void load({ sort: [], offset: 0 })}><Icon name="close" size={12} /></button>
          </>
        )}
      </div>
      {error && <div className="q-error">{error}</div>}
      {columns && rows ? (
        <ResultGrid ref={gridRef} columns={columns} rows={view?.rows ?? rows} dataKey={rows} edit={gridEdit} active={active} rowOffset={page.offset} sort={gridSort} dimmed={loading || submitting}
          onHeaderClick={onHeaderClick} cellMenu={cellMenu} insertTable={qualified(schema, table)}
          emptyText={where ? "No rows match the filter" : "The table is empty"} />
      ) : (
        <div style={{ flex: 1, display: "grid", placeItems: "center" }} className="muted">
          {loading ? <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}><span className="spinner" /> Loading {schema}.{table}…</span>
            : error ? <button className="btn" onClick={refresh}>Retry</button> : null}
        </div>
      )}
      {preview && (
        <Modal title={`Submit Changes to ${schema}.${table}`} width={760} onClose={() => setPreview(null)} footer={<>
          <button className="btn" onClick={() => setPreview(null)}>Cancel</button>
          <button className="btn primary" autoFocus onClick={() => void runSubmit(preview)}>Submit</button>
        </>}>
          <div style={{ lineHeight: 1.5 }}>
            {preview.length} statement{preview.length === 1 ? "" : "s"} ({editSummary(edits)}) will run in one transaction on <b>{gate.ds?.name}</b>.
            If one fails, none is applied.
          </div>
          <pre className="tv-sql">{preview.slice(0, 300).map((s) => s.sql + ";").join("\n")}{preview.length > 300 ? `\n-- … and ${preview.length - 300} more` : ""}</pre>
        </Modal>
      )}
    </div>
  );
}
