import { useEffect, useMemo, useRef, useState } from "react";
import { Modal } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import { copyText } from "../grid/clipboard";
import { formatElapsed } from "../grid/format";
import { filterHistory, useHistory, type HistoryEntry } from "./history";

const pad = (n: number) => String(n).padStart(2, "0");

export function formatWhen(at: number, now = Date.now()): string {
  const d = new Date(at);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const today = new Date(now);
  if (d.toDateString() === today.toDateString()) return time;
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${time}`;
}

const firstLine = (sql: string) => sql.replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * Query History: every statement the consoles ran (latest first). Type to filter, ↑↓ to choose,
 * Enter pastes the statement into the console it was opened from.
 */
export function HistoryPopup({ dsId, dsName, onPick, onClose }: { dsId: string; dsName: string; onPick: (sql: string) => void; onClose: () => void }) {
  const entries = useHistory((s) => s.entries);
  const [query, setQuery] = useState("");
  const [onlyThis, setOnlyThis] = useState(false);
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const shown = useMemo(() => filterHistory(entries, query, onlyThis ? dsId : null), [entries, query, onlyThis, dsId]);
  const current: HistoryEntry | undefined = shown[Math.min(index, shown.length - 1)];

  useEffect(() => { setIndex(0); }, [query, onlyThis]);
  useEffect(() => { inputRef.current?.focus(); }, []);
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${Math.min(index, shown.length - 1)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index, shown.length]);

  const pick = (e: HistoryEntry | undefined) => { if (e) { onClose(); onPick(e.sql); } };
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") { e.preventDefault(); setIndex((i) => Math.min(shown.length - 1, i + 1)); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)); }
    else if (e.key === "PageDown") { e.preventDefault(); setIndex((i) => Math.min(shown.length - 1, i + 10)); }
    else if (e.key === "PageUp") { e.preventDefault(); setIndex((i) => Math.max(0, i - 10)); }
    else if (e.key === "Enter") { e.preventDefault(); pick(current); }
  };

  return (
    <Modal title="Query History" onClose={onClose} width={820} footer={<>
      <label className="muted" style={{ display: "flex", alignItems: "center", gap: 6, marginRight: "auto", fontSize: 12 }}>
        <input type="checkbox" checked={onlyThis} onChange={(e) => setOnlyThis(e.target.checked)} style={{ accentColor: "var(--accent)" }} /> Only {dsName}
      </label>
      <button className="btn" disabled={!current} onClick={() => { if (current) void copyText(current.sql); }}>Copy</button>
      <button className="btn" onClick={onClose}>Close</button>
      <button className="btn primary" disabled={!current} onClick={() => pick(current)}>Paste into Console</button>
    </>}>
      <div onKeyDown={onKeyDown} style={{ display: "flex", flexDirection: "column", gap: 8, height: "min(560px, calc(100vh - 220px))" }}>
        <div style={{ position: "relative", flexShrink: 0 }}>
          <span className="muted" style={{ position: "absolute", left: 8, top: 6 }}><Icon name="search" size={14} /></span>
          <input ref={inputRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search statements" spellCheck={false}
            style={{ width: "100%", height: 28, padding: "0 8px 0 28px" }} />
        </div>
        <div ref={listRef} style={{ flex: "1 1 55%", minHeight: 80, overflow: "auto", border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)" }}>
          {shown.length === 0 && (
            <div className="muted" style={{ padding: 24, textAlign: "center" }}>{entries.length === 0 ? "Nothing has been run yet" : "No statements match"}</div>
          )}
          {shown.map((e, i) => (
            <div key={e.id} data-i={i} className={"row" + (e === current ? " selected focused" : "")} style={{ gap: 8, padding: "0 8px" }}
              onMouseDown={() => setIndex(i)} onDoubleClick={() => pick(e)} title={e.ok ? undefined : e.error}>
              <Icon name={e.ok ? "check" : "warning"} size={13} color={e.ok ? "var(--success)" : "var(--error)"} />
              <span className="mono ellipsis" style={{ flex: 1, fontSize: 12 }}>{firstLine(e.sql)}</span>
              <span className="muted ellipsis" style={{ fontSize: 11, maxWidth: 170, flexShrink: 0 }}>{e.dsName}{e.schema ? ` · ${e.schema}` : ""}</span>
              <span className="muted" style={{ fontSize: 11, width: 62, textAlign: "right", flexShrink: 0 }}>{formatElapsed(e.elapsedMs)}</span>
              <span className="muted" style={{ fontSize: 11, width: 122, textAlign: "right", flexShrink: 0, fontVariantNumeric: "tabular-nums" }}>{formatWhen(e.at)}</span>
            </div>
          ))}
        </div>
        <pre className="mono" style={{
          flex: "1 1 45%", minHeight: 60, margin: 0, padding: "8px 10px", overflow: "auto", fontSize: 12, lineHeight: "18px", whiteSpace: "pre-wrap", overflowWrap: "anywhere",
          border: "1px solid var(--border)", borderRadius: 6, background: "var(--bg)", userSelect: "text", WebkitUserSelect: "text",
        }}>
          {current ? current.sql : ""}
          {current && !current.ok && current.error ? <span style={{ color: "var(--error)" }}>{"\n\n"}{current.error}</span> : null}
        </pre>
        <div className="muted" style={{ fontSize: 11, flexShrink: 0 }}>
          {shown.length} of {entries.length} statement{entries.length === 1 ? "" : "s"} · ↑↓ to choose · Enter to paste
        </div>
      </div>
    </Modal>
  );
}
