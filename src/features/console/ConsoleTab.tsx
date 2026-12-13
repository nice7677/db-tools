import "./console.css";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, asDbError, errText, newId } from "../../api/db";
import type { RowsResult } from "../../api/types";
import { Modal } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import { Splitter } from "../../components/Splitter";
import type { EditorTabProps } from "../../extensions";
import { firstKeyword, isReadOnlyStatement, parseUse } from "../../lib/sql/classify";
import { splitStatements, statementAt, type Statement } from "../../lib/sql/split";
import { ensureSchemaColumns, ensureSchemas, invalidateMeta, useMeta } from "../../meta";
import { monaco, SQL_LANGUAGE } from "../../monacoSetup";
import { isMac, modKey, useStore } from "../../store";
import type { TabSpec } from "../../tabs";
import { useEditorTheme } from "../../theme/theme";
import { dropIfNotConnected, shouldTakeFocus, useDsGate } from "../grid/connection";
import { useCsvExport } from "../grid/exportCsv";
import { formatElapsed, groupDigits, plural } from "../grid/format";
import { QIcon } from "../grid/icons";
import { ResultGrid } from "../grid/ResultGrid";
import { HistoryPopup } from "../history/HistoryPopup";
import { useHistory } from "../history/history";
import { extractTableRefs } from "./completion";
import { attachCompletion } from "./completionProvider";
import { forgetConsole, loadConsoleSchema, loadConsoleText, loadRowLimit, ROW_LIMITS, saveConsoleSchema, saveConsoleText, saveRowLimit } from "./consoleStorage";

type ConsoleSpec = Extract<TabSpec, { kind: "console" }>;

interface ResultTab {
  id: string;
  title: string;
  sql: string;
  /** schema the statement ran in (Load all / Export use the same one) */
  schema: string | null;
  result: RowsResult;
  maxRows: number;
}

interface LogLine { id: number; at: number; kind: "sql" | "ok" | "info" | "error"; text: string; schema?: string | null }

type RunMode = "caret" | "all" | "explain";

/** "Load all" stops here; beyond this, export to a file instead of holding the rows in memory. */
const LOAD_ALL_LIMIT = 1_000_000;
const MAX_LOG_LINES = 400;
const SCHEMA_CHANGING = new Set(["CREATE", "ALTER", "DROP", "RENAME"]);

const pad = (n: number) => String(n).padStart(2, "0");
const clock = (at: number) => { const d = new Date(at); return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const preview = (sql: string, max = 1500) => (sql.length > max ? `${sql.slice(0, max)}… (${groupDigits(sql.length - max)} more characters)` : sql);

function resultTitle(sql: string, plan: boolean, taken: string[]): string {
  let base = "Result";
  if (plan) base = "Plan";
  else {
    const kw = firstKeyword(sql);
    const refs = kw === "SELECT" || kw === "WITH" || kw === "TABLE" ? extractTableRefs(sql) : [];
    if (refs.length) base = refs[0].table;
    else if (kw === "TABLE") base = /table\s+`?([^\s`;]+)/i.exec(sql)?.[1] ?? base;
  }
  if (base !== "Result" && !taken.includes(base)) return base;
  for (let n = base === "Result" ? 1 : 2; ; n++) if (!taken.includes(`${base} ${n}`)) return `${base} ${n}`;
}

export function ConsoleTab({ tab, active }: EditorTabProps) {
  if (tab.spec.kind !== "console") return null;
  return <ConsoleView spec={tab.spec} tabId={tab.id} active={active} />;
}

function ConsoleView({ spec, tabId, active }: { spec: ConsoleSpec; tabId: string; active: boolean }) {
  const { dsId, consoleId } = spec;
  const gate = useDsGate(dsId, active);
  const theme = useEditorTheme();
  const schemas = useMeta((s) => s.schemas[dsId]);

  const [schema, setSchemaState] = useState<string | null>(() => { const saved = loadConsoleSchema(consoleId); return saved === undefined ? spec.schema : saved; });
  const schemaRef = useRef(schema);
  const setSchema = useCallback((v: string | null) => { schemaRef.current = v; setSchemaState(v); saveConsoleSchema(consoleId, v); }, [consoleId]);
  const [limit, setLimit] = useState(loadRowLimit);
  const limitRef = useRef(limit);
  limitRef.current = limit;

  const [running, setRunning] = useState(false);
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [, setTick] = useState(0);
  const [results, setResults] = useState<ResultTab[]>([]);
  const [log, setLog] = useState<LogLine[]>([]);
  const [shown, setShown] = useState("output");
  const [everRan, setEverRan] = useState(false);
  const [editorH, setEditorH] = useState(240);
  const [confirm, setConfirm] = useState<{ statements: string[]; total: number; resolve: (ok: boolean) => void } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [late, setLate] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const outputRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const alive = useRef(true);
  const runningRef = useRef(false);
  const stopRef = useRef(false);
  const currentQuery = useRef<string | null>(null);
  const sessionUsed = useRef(false);
  const logSeq = useRef(0);
  const csv = useCsvExport();

  const appendLog = useCallback((kind: LogLine["kind"], text: string, schemaOfLine?: string | null) => {
    setLog((l) => [...l, { id: ++logSeq.current, at: Date.now(), kind, text, schema: schemaOfLine }].slice(-MAX_LOG_LINES));
  }, []);

  // —— running statements ——
  const execute = async (stmts: { sql: string }[], opts: { plan?: boolean; replace?: ResultTab; maxRows?: number } = {}) => {
    if (runningRef.current || !stmts.length) return;
    const ds = useStore.getState().dataSources.find((d) => d.id === dsId);
    if (!ds) return;
    setEverRan(true);
    const writes = stmts.filter((s) => !isReadOnlyStatement(s.sql));
    if (writes.length) {
      if (ds.readOnly) {
        // the backend would reject it too; do not even ask
        appendLog("error", `${ds.name} is read-only. Not executed:\n${preview(writes[0].sql, 400)}`);
        setShown("output");
        useStore.getState().notify("warning", "Data source is read-only",
          `${writes.length === 1 ? "The statement modifies data or structure and was" : `${writes.length} statements modify data or structure and were`} not executed.`);
        return;
      }
      const ok = await new Promise<boolean>((resolve) => setConfirm({ statements: writes.map((w) => w.sql), total: stmts.length, resolve }));
      if (!ok || !alive.current || runningRef.current) return;
    }
    runningRef.current = true;
    stopRef.current = false;
    setRunning(true);
    setStartedAt(Date.now());
    const fresh: ResultTab[] = [];
    let failed = false;
    try {
      if (!(await useStore.getState().ensureConnected(dsId))) {
        appendLog("error", `Not connected to ${ds.name}.`);
        failed = true;
        return;
      }
      for (let i = 0; i < stmts.length; i++) {
        if (stopRef.current) {
          appendLog("info", `Stopped. ${plural(stmts.length - i, "statement")} not executed.`);
          failed = true;
          break;
        }
        const sql = stmts[i].sql;
        const usedSchema = opts.replace ? opts.replace.schema : schemaRef.current;
        const maxRows = opts.maxRows ?? limitRef.current;
        const queryId = newId();
        const at = Date.now();
        currentQuery.current = queryId;
        sessionUsed.current = true;
        appendLog("sql", preview(sql), usedSchema);
        const record = (ok: boolean, elapsedMs: number, error?: string) =>
          useHistory.getState().add({ id: queryId, dsId, dsName: ds.name, schema: usedSchema, sql, at, elapsedMs, ok, error });
        try {
          const res = await api.execute({ dsId, sessionId: consoleId, schema: usedSchema, sql, maxRows, queryId });
          currentQuery.current = null;
          if (!alive.current) return;
          record(true, res.elapsedMs);
          if (res.kind === "rows") {
            appendLog("ok", `${plural(res.rows.length, "row")} retrieved in ${formatElapsed(res.elapsedMs)}${res.truncated ? " — more rows are available" : ""}`);
            if (opts.replace) {
              const next: ResultTab = { ...opts.replace, result: res, maxRows };
              setResults((rs) => rs.map((r) => (r.id === next.id ? next : r)));
            } else {
              const tab: ResultTab = { id: newId(), title: resultTitle(sql, !!opts.plan, fresh.map((f) => f.title)), sql, schema: usedSchema, result: res, maxRows };
              fresh.push(tab);
              setResults([...fresh]);
              if (fresh.length === 1) setShown(tab.id);
            }
          } else {
            appendLog("ok", `${plural(res.affectedRows, "row")} affected in ${formatElapsed(res.elapsedMs)}`);
          }
          const target = parseUse(sql);
          if (target !== null) {
            const known = useMeta.getState().schemas[dsId]?.find((s) => s.name.toLowerCase() === target.toLowerCase());
            setSchema(known?.name ?? target);
          }
          if (SCHEMA_CHANGING.has(firstKeyword(sql))) invalidateMeta(dsId);
        } catch (e) {
          currentQuery.current = null;
          if (!alive.current) return;
          const err = asDbError(e);
          record(false, Date.now() - at, errText(e));
          if (err.code === "CANCELLED") appendLog("info", "Cancelled.");
          else if (err.code === "READ_ONLY") appendLog("error", `${ds.name} is read-only: the statement was rejected.`);
          else appendLog("error", errText(e));
          if (await dropIfNotConnected(e, dsId)) appendLog("info", "The connection was lost. Run again to reconnect.");
          if (stmts.length - i - 1 > 0) appendLog("info", `${plural(stmts.length - i - 1, "statement")} not executed.`);
          failed = true;
          break;
        }
      }
    } finally {
      runningRef.current = false;
      currentQuery.current = null;
      if (alive.current) {
        setRunning(false);
        setStartedAt(null);
        // rows of the previous run stay until new rows arrive; the outcome of this run is in Output
        if (!opts.replace && (failed || !fresh.length)) setShown("output");
      }
    }
  };

  const flash = (s: Statement) => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model) return;
    const a = model.getPositionAt(s.start);
    const b = model.getPositionAt(s.end);
    const deco = editor.createDecorationsCollection([{ range: new monaco.Range(a.lineNumber, a.column, b.lineNumber, b.column), options: { className: "cs-flash" } }]);
    editor.revealRangeInCenterIfOutsideViewport(new monaco.Range(a.lineNumber, a.column, a.lineNumber, a.column));
    setTimeout(() => deco.clear(), 650);
  };

  /** Selection → every statement in it; otherwise the statement at the caret. `all` → the whole script. */
  const run = async (mode: RunMode) => {
    const editor = editorRef.current;
    const model = editor?.getModel();
    if (!editor || !model || runningRef.current) return;
    const text = model.getValue();
    const selection = editor.getSelection();
    let stmts: Statement[];
    if (mode === "all") {
      stmts = splitStatements(text);
    } else if (selection && !selection.isEmpty()) {
      const from = model.getOffsetAt(selection.getStartPosition());
      const to = model.getOffsetAt(selection.getEndPosition());
      stmts = splitStatements(text.slice(from, to)).map((s) => ({ sql: s.sql, start: s.start + from, end: s.end + from }));
    } else {
      const pos = editor.getPosition();
      const s = statementAt(text, pos ? model.getOffsetAt(pos) : 0);
      stmts = s ? [s] : [];
      if (s) flash(s);
    }
    if (!stmts.length) {
      useStore.getState().notify("info", "Nothing to run", "The console has no statement at the caret.");
      return;
    }
    if (mode === "explain") {
      const s = stmts[0];
      const kw = firstKeyword(s.sql);
      await execute([{ sql: kw === "EXPLAIN" || kw === "DESCRIBE" || kw === "DESC" || kw === "ANALYZE" ? s.sql : `EXPLAIN ${s.sql}` }], { plan: true });
    } else {
      await execute(stmts);
    }
  };
  const actions = useRef({ run });
  actions.current = { run };

  const stop = () => {
    stopRef.current = true;
    const q = currentQuery.current;
    if (q) api.cancel(q).catch(() => { /* already finished */ });
  };

  // —— editor ——
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    alive.current = true;
    const uri = monaco.Uri.parse(`inmemory://db-tools/console/${encodeURIComponent(consoleId)}.sql`);
    monaco.editor.getModel(uri)?.dispose();
    const saved = loadConsoleText(consoleId);
    // `initialSql` seeds a brand-new console only; from then on the saved text wins
    const model = monaco.editor.createModel(saved ?? spec.initialSql ?? "", SQL_LANGUAGE, uri);
    if (saved === null) saveConsoleText(consoleId, model.getValue());
    const editor = monaco.editor.create(host, {
      model, theme, automaticLayout: true,
      fontFamily: "JetBrains Mono, SF Mono, Menlo, Consolas, D2Coding, monospace", fontSize: 13, lineHeight: 20,
      minimap: { enabled: false }, scrollBeyondLastLine: false, stickyScroll: { enabled: false }, renderLineHighlight: "line",
      padding: { top: 6, bottom: 6 }, tabSize: 2, insertSpaces: true, wordWrap: "off", folding: false, lineNumbersMinChars: 3,
      fixedOverflowWidgets: true, quickSuggestions: { other: true, comments: false, strings: false },
      suggest: { showWords: false }, unicodeHighlight: { ambiguousCharacters: false, invisibleCharacters: false },
      overviewRulerLanes: 0, scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
    });
    editorRef.current = editor;
    const detach = attachCompletion(model, { dsId, schema: () => schemaRef.current });
    let timer: number | undefined;
    const sub = model.onDidChangeContent(() => {
      if (timer !== undefined) clearTimeout(timer);
      timer = window.setTimeout(() => { timer = undefined; saveConsoleText(consoleId, model.getValue()); }, 400);
    });
    const keys = editor.onKeyDown((e) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      if (mod && e.keyCode === monaco.KeyCode.Enter) {
        e.preventDefault();
        e.stopPropagation();
        void actions.current.run(e.shiftKey ? "all" : "caret");
      }
    });
    return () => {
      alive.current = false;
      if (timer !== undefined) clearTimeout(timer);
      const text = model.getValue();
      keys.dispose();
      sub.dispose();
      detach();
      editor.dispose();
      model.dispose();
      editorRef.current = null;
      // the tab was closed for good → forget its text; an app reload or re-mount keeps it
      if (useStore.getState().tabs.some((t) => t.id === tabId)) saveConsoleText(consoleId, text); else forgetConsole(consoleId);
      // stop what is still running, then release the console's server session
      const q = currentQuery.current;
      const used = sessionUsed.current;
      sessionUsed.current = false;
      void (async () => {
        if (q) await api.cancel(q).catch(() => undefined);
        if (used) await api.closeSession(dsId, consoleId).catch(() => undefined);
      })();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consoleId, dsId, tabId]);

  useEffect(() => { monaco.editor.setTheme(theme); }, [theme]);

  // shown again: a hidden editor has no size
  useEffect(() => {
    if (!active) return;
    const editor = editorRef.current;
    editor?.layout();
    const t = setTimeout(() => { if (shouldTakeFocus(rootRef.current)) editor?.focus(); }, 0);
    return () => clearTimeout(t);
  }, [active]);

  // metadata for the schema list and completion (cached; only while this console is visible and connected)
  useEffect(() => {
    if (!active || !gate.connected) return;
    ensureSchemas(dsId).catch(() => undefined);
    if (schema) ensureSchemaColumns(dsId, schema).catch(() => undefined);
  }, [active, gate.connected, dsId, schema]);

  // elapsed-time ticker: only while running and visible
  useEffect(() => {
    if (!running || !active) return;
    const t = setInterval(() => setTick((n) => n + 1), 200);
    return () => clearInterval(t);
  }, [running, active]);

  useEffect(() => { const t = setTimeout(() => setLate(true), 1500); return () => clearTimeout(t); }, []);
  useEffect(() => { const el = outputRef.current; if (el) el.scrollTop = el.scrollHeight; }, [log, shown]);

  const pasteFromHistory = (sql: string) => {
    const editor = editorRef.current;
    if (!editor) return;
    const sel = editor.getSelection();
    if (sel) editor.executeEdits("history", [{ range: sel, text: sql, forceMoveMarkers: true }]);
    editor.focus();
  };

  const ds = gate.ds;
  const current = results.find((r) => r.id === shown);
  const schemaOptions = (() => {
    const names = (schemas ?? []).slice().sort((a, b) => Number(a.isSystem) - Number(b.isSystem)).map((s) => s.name);
    if (schema && !names.includes(schema)) names.unshift(schema);
    return names;
  })();
  const canRun = !!ds && !running;
  const elapsed = running && startedAt ? Date.now() - startedAt : 0;

  return (
    <div ref={rootRef} className="cs-root">
      <div className="q-toolbar">
        <button className="icon-btn cs-run" disabled={!canRun} title={`Execute the statement at the caret, or the selection (${modKey}Enter)`} onClick={() => void run("caret")}><Icon name="play" /></button>
        <button className="icon-btn cs-run" disabled={!canRun} title={`Execute All (${isMac ? "⇧⌘Enter" : "Ctrl+Shift+Enter"})`} onClick={() => void run("all")}><QIcon name="runAll" /></button>
        <button className="icon-btn cs-stop" disabled={!running} title="Stop" onClick={stop}><Icon name="stop" /></button>
        <span className="q-sep" />
        <button className="icon-btn" disabled={!canRun} title="Explain Plan for the statement at the caret" onClick={() => void run("explain")}><Icon name="explain" /><span>Explain Plan</span></button>
        <button className="icon-btn" title="Query History" onClick={() => setHistoryOpen(true)}><Icon name="history" /><span>History</span></button>
        <span className="q-sep" />
        <span className="cs-label">Schema</span>
        <select value={schema ?? ""} title="Current schema of this console" style={{ maxWidth: 200 }} onChange={(e) => setSchema(e.target.value || null)}>
          <option value="">&lt;none&gt;</option>
          {schemaOptions.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        <span className="cs-label" style={{ marginLeft: 10 }}>Limit</span>
        <select value={limit} title="Rows to fetch per result" onChange={(e) => { const n = Number(e.target.value); setLimit(n); saveRowLimit(n); }}>
          {ROW_LIMITS.map((n) => <option key={n} value={n}>{groupDigits(n)} rows</option>)}
        </select>
        <span style={{ flex: 1 }} />
        <span className="q-status">
          {running ? <><span className="spinner" /> Running… {formatElapsed(elapsed)}</>
            : ds ? <span className="ellipsis" style={{ maxWidth: 260 }}><Icon name="database" size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />{ds.name}</span>
              : late ? <span style={{ color: "var(--warning)" }} title="The data source of this console no longer exists. Statements cannot be run; the text is still here to copy."><Icon name="warning" size={13} style={{ verticalAlign: "-2px", marginRight: 4 }} />Data source removed</span> : null}
          {ds?.readOnly && <span className="q-badge" title="This data source is read-only: statements that modify data are not executed"><Icon name="lock" size={12} /> Read-only</span>}
        </span>
      </div>
      {ds && gate.attempted && !gate.connected && !gate.connecting && (
        <div className="q-banner">
          <Icon name="database" size={14} color="var(--icon-muted)" />
          <span>Not connected to <b>{ds.name}</b>.</span>
          <button className="q-link" onClick={() => void gate.connect()}>Connect</button>
        </div>
      )}
      <div ref={hostRef} className={"cs-editor" + (everRan ? "" : " fill")} style={everRan ? { height: editorH, maxHeight: "calc(100% - 160px)", flexShrink: 0 } : undefined} />
      {everRan && (
        <>
          <Splitter dir="y" onDrag={(d) => setEditorH((h) => Math.max(60, Math.min(2000, h + d)))} />
          <div className="cs-results">
            <div className="cs-tabs">
              <div className="cs-tabs-scroll">
                <div className={"cs-tab" + (shown === "output" ? " active" : "")} onClick={() => setShown("output")}><Icon name="log" size={13} />Output</div>
                {results.map((r) => (
                  <div key={r.id} className={"cs-tab" + (shown === r.id ? " active" : "")} title={r.sql.length > 600 ? r.sql.slice(0, 600) + "…" : r.sql} onClick={() => setShown(r.id)}>
                    <Icon name="table" size={13} /><span className="ellipsis">{r.title}</span>
                  </div>
                ))}
              </div>
              <span style={{ flex: 1 }} />
              {current && (
                <span className="q-status" style={{ flexShrink: 0 }}>
                  {csv.exporting ? <><span className="spinner" /> Exporting… <button className="q-link" onClick={csv.cancel}>Cancel</button></>
                    : <>{plural(current.result.rows.length, "row")}{current.result.truncated ? "+" : ""} · {formatElapsed(current.result.elapsedMs)}</>}
                  <button className="icon-btn" style={{ height: 24 }} disabled={csv.exporting || !isReadOnlyStatement(current.sql)} title="Run the statement again and write every row to a CSV file"
                    onClick={() => void csv.start({ dsId, schema: current.schema, sql: current.sql, suggestedName: current.title })}><Icon name="export" size={14} /></button>
                </span>
              )}
            </div>
            <div className="cs-pane" style={{ display: shown === "output" ? "flex" : "none" }}>
              <div ref={outputRef} className="cs-output">
                {log.length === 0 && <span className="muted">Nothing has been run yet.</span>}
                {log.map((l) => (
                  <div key={l.id} className={`cs-line ${l.kind}`}>
                    {l.kind === "sql" && <span className="cs-time">[{clock(l.at)}] {l.schema ? `${l.schema}> ` : "> "}</span>}
                    {l.text}
                  </div>
                ))}
              </div>
            </div>
            {results.map((r) => (
              <div key={r.id} className="cs-pane" style={{ display: shown === r.id ? "flex" : "none" }}>
                {r.result.truncated && (
                  <div className="q-banner">
                    <span>First {groupDigits(r.result.rows.length)} rows.</span>
                    {r.maxRows < LOAD_ALL_LIMIT && isReadOnlyStatement(r.sql) && (
                      <button className="q-link" disabled={running} title={`Run the statement again and fetch up to ${groupDigits(LOAD_ALL_LIMIT)} rows`}
                        onClick={() => void execute([{ sql: r.sql }], { replace: r, maxRows: LOAD_ALL_LIMIT })}>Load all</button>
                    )}
                    {isReadOnlyStatement(r.sql) && (
                      <button className="q-link" disabled={csv.exporting} onClick={() => void csv.start({ dsId, schema: r.schema, sql: r.sql, suggestedName: r.title })}>Export to CSV…</button>
                    )}
                  </div>
                )}
                <ResultGrid columns={r.result.columns} rows={r.result.rows} active={active && shown === r.id} emptyText="The statement returned no rows" />
              </div>
            ))}
          </div>
        </>
      )}
      {confirm && (
        <ConfirmWrite dsName={ds?.name ?? ""} statements={confirm.statements} total={confirm.total}
          onDone={(ok) => { const c = confirm; setConfirm(null); c.resolve(ok); editorRef.current?.focus(); }} />
      )}
      {historyOpen && ds && <HistoryPopup dsId={dsId} dsName={ds.name} onPick={pasteFromHistory} onClose={() => { setHistoryOpen(false); editorRef.current?.focus(); }} />}
      {historyOpen && !ds && <HistoryPopup dsId={dsId} dsName="this data source" onPick={pasteFromHistory} onClose={() => setHistoryOpen(false)} />}
    </div>
  );
}

/** Asked before anything that is not read-only runs: shows exactly what will be executed. */
function ConfirmWrite({ dsName, statements, total, onDone }: { dsName: string; statements: string[]; total: number; onDone: (ok: boolean) => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => { cancelRef.current?.focus(); }, []);
  const many = statements.length > 1;
  const listed = statements.slice(0, 20);
  return (
    <Modal title={many ? `Execute ${statements.length} modifying statements?` : "Execute modifying statement?"} width={620} onClose={() => onDone(false)} footer={<>
      <button ref={cancelRef} className="btn" onClick={() => onDone(false)}>Cancel</button>
      <button className="btn primary" style={{ background: "var(--error)", borderColor: "var(--error)" }} onClick={() => onDone(true)}>Execute</button>
    </>}>
      <div style={{ lineHeight: 1.5 }}>
        {total > statements.length
          ? <>{statements.length} of the {total} statements to run {many ? "are" : "is"} not read-only and will change data or structure on <b>{dsName}</b>:</>
          : <>{many ? "These statements are" : "This statement is"} not read-only and will change data or structure on <b>{dsName}</b>.</>}
      </div>
      <div className="cs-confirm-sql">
        {listed.map((s, i) => <div key={i}>{preview(s)}</div>)}
        {statements.length > listed.length && <div className="muted">… and {statements.length - listed.length} more</div>}
      </div>
    </Modal>
  );
}
