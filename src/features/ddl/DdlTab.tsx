import { useCallback, useEffect, useRef, useState } from "react";
import Editor from "@monaco-editor/react";
import { api, errText } from "../../api/db";
import { Icon } from "../../components/Icon";
import { copyText } from "../../components/shellActions";
import type { EditorTabProps } from "../../extensions";
import { SQL_LANGUAGE } from "../../monacoSetup";
import { useConnection, useDataSource, useStore } from "../../store";
import type { TabSpec } from "../../tabs";
import { useEditorTheme } from "../../theme/theme";

type DdlSpec = Extract<TabSpec, { kind: "ddl" }>;

type State =
  | { status: "idle" }
  | { status: "connecting" }
  /** the data source could not be connected (wrong password, cancelled prompt, server down) */
  | { status: "disconnected" }
  | { status: "loading" }
  | { status: "ready"; ddl: string }
  | { status: "error"; message: string };

function Placeholder({ children }: { children: React.ReactNode }) {
  return (
    <div style={{ flex: 1, display: "grid", placeItems: "center", minHeight: 0, padding: 24 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, textAlign: "center", maxWidth: 460 }}>{children}</div>
    </div>
  );
}

function DdlView({ spec, active }: { spec: DdlSpec; active: boolean }) {
  const ds = useDataSource(spec.dsId);
  const conn = useConnection(spec.dsId);
  const theme = useEditorTheme();
  const [state, setState] = useState<State>({ status: "idle" });
  const [copied, setCopied] = useState(false);
  const started = useRef(false);
  const seq = useRef(0);
  const { dsId, schema, name, objectKind } = spec;

  const load = useCallback(async () => {
    const mine = ++seq.current;
    const set = (s: State) => { if (mine === seq.current) setState(s); };
    set({ status: "connecting" });
    // a tab restored from the last session usually belongs to a data source that is not connected yet
    if (!(await useStore.getState().ensureConnected(dsId))) { set({ status: "disconnected" }); return; }
    set({ status: "loading" });
    try {
      set({ status: "ready", ddl: await api.ddl(dsId, schema, name, objectKind) });
    } catch (e) {
      set({ status: "error", message: errText(e) });
    }
  }, [dsId, schema, name, objectKind]);

  // load on first show, not while the tab is still hidden (no password prompt for a tab nobody looks at)
  useEffect(() => {
    if (!active || started.current || !ds) return;
    started.current = true;
    void load();
  }, [active, ds, load]);

  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);

  const ddl = state.status === "ready" ? state.ddl : null;
  const busy = state.status === "connecting" || state.status === "loading";

  return (
    <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0, minWidth: 0 }}>
      <div className="tab-toolbar">
        <Icon name={objectKind === "view" ? "view" : "table"} size={15} color={objectKind === "view" ? "var(--icon-green)" : "var(--icon-blue)"} />
        <span className="ellipsis"><span className="muted">{schema}.</span>{name}</span>
        <span className="muted ellipsis" style={{ fontSize: 12 }}>{objectKind === "view" ? "view" : "table"} DDL{ds ? ` · ${ds.name}` : ""}</span>
        <span style={{ flex: 1 }} />
        <button className="icon-btn" title="Copy the DDL to the clipboard" disabled={ddl === null}
          onClick={async () => { if (ddl !== null && await copyText(ddl)) setCopied(true); }}>
          <Icon name={copied ? "check" : "copy"} color={copied ? "var(--success)" : undefined} />{copied ? "Copied" : "Copy"}
        </button>
        <button className="icon-btn" title="Reload" disabled={busy || !ds} onClick={() => void load()}><Icon name="refresh" /></button>
        <button className="icon-btn" title="Open Data" disabled={!ds}
          onClick={() => useStore.getState().openTab({ kind: "table", dsId, schema, table: name })}><Icon name="table" /></button>
      </div>

      {ddl !== null ? (
        <div style={{ flex: 1, minHeight: 0, minWidth: 0 }}>
          <Editor height="100%" language={SQL_LANGUAGE} theme={theme} value={ddl} loading={<span className="spinner" />}
            options={{
              readOnly: true, domReadOnly: true, minimap: { enabled: false }, fontSize: 13, lineHeight: 20,
              fontFamily: "'JetBrains Mono', 'SF Mono', Menlo, Consolas, 'D2Coding', monospace",
              scrollBeyondLastLine: false, automaticLayout: true, renderLineHighlight: "none", wordWrap: "on", wrappingIndent: "indent",
              contextmenu: false, occurrencesHighlight: "off", padding: { top: 8, bottom: 8 }, scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
            }} />
        </div>
      ) : !ds ? (
        <Placeholder>
          <Icon name="warning" size={26} color="var(--text-dim)" />
          <div style={{ fontWeight: 600 }}>Data source no longer exists</div>
          <div className="muted">The DDL of {schema}.{name} cannot be loaded because its data source has been removed.</div>
        </Placeholder>
      ) : state.status === "disconnected" ? (
        <Placeholder>
          <Icon name="plug" size={26} color="var(--text-dim)" />
          <div style={{ fontWeight: 600 }}>{ds.name} is not connected</div>
          <div className="muted" style={{ userSelect: "text", WebkitUserSelect: "text" }}>
            {conn?.status === "error" ? conn.message : `Connect to load the DDL of ${schema}.${name}.`}
          </div>
          <button className="btn primary" style={{ marginTop: 4 }} onClick={() => void load()}>Connect</button>
        </Placeholder>
      ) : state.status === "error" ? (
        <Placeholder>
          <Icon name="warning" size={26} color="var(--error)" />
          <div style={{ fontWeight: 600 }}>Cannot load the DDL of {schema}.{name}</div>
          <div className="mono" style={{ color: "var(--error)", fontSize: 12, userSelect: "text", WebkitUserSelect: "text", wordBreak: "break-word" }}>{state.message}</div>
          <button className="btn" style={{ marginTop: 4 }} onClick={() => void load()}>Retry</button>
        </Placeholder>
      ) : (
        <Placeholder>
          <span className="spinner" />
          <div className="muted">{state.status === "connecting" ? `Connecting to ${ds.name}…` : state.status === "loading" ? "Loading DDL…" : ""}</div>
        </Placeholder>
      )}
    </div>
  );
}

/** Read-only DDL of a table or view (`SHOW CREATE …`). */
export function DdlTab({ tab, active }: EditorTabProps) {
  if (tab.spec.kind !== "ddl") return null;
  return <DdlView spec={tab.spec} active={active} />;
}
