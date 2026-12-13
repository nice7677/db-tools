import { useEffect, useMemo, useRef, useState } from "react";
import { errText } from "../../api/db";
import { Icon, IconName } from "../../components/Icon";
import { ensureSchemaColumns, ensureSchemas, useMeta } from "../../meta";
import { useStore } from "../../store";
import { openDataSources } from "../datasources/dialogStore";
import { useGoto } from "./gotoStore";
import { collectItems, GotoHit, GotoItem, searchItems } from "./match";

const LIMIT = 100;
const ICON: Record<GotoItem["kind"], { name: IconName; color: string }> = {
  table: { name: "table", color: "var(--icon-blue)" },
  view: { name: "view", color: "var(--icon-green)" },
  column: { name: "column", color: "var(--icon-muted)" },
};

function Highlighted({ text, ranges }: { text: string; ranges: [number, number][] }) {
  if (ranges.length === 0) return <>{text}</>;
  const out: React.ReactNode[] = [];
  let at = 0;
  ranges.forEach(([from, to], i) => {
    if (from > at) out.push(text.slice(at, from));
    out.push(<span key={i} className="goto-hl">{text.slice(from, to)}</span>);
    at = to;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

function open(item: GotoItem) {
  // a table or view opens its data; a column opens the table it belongs to
  useStore.getState().openTab({ kind: "table", dsId: item.dsId, schema: item.schema, table: item.table });
}

function Popup() {
  const dataSources = useStore((s) => s.dataSources);
  const connections = useStore((s) => s.connections);
  const schemas = useMeta((s) => s.schemas);
  const columns = useMeta((s) => s.columns);
  const hide = useGoto((s) => s.hide);
  const [q, setQ] = useState("");
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(0);
  const [failures, setFailures] = useState<string[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const connectedIds = useMemo(
    () => new Set(dataSources.filter((d) => connections[d.id]?.status === "connected").map((d) => d.id)),
    [dataSources, connections],
  );
  const connectedKey = [...connectedIds].join("\u0000");

  // load what is not cached yet: the schemas of every connected data source, then the columns of each user schema
  useEffect(() => {
    let alive = true;
    const names = new Map(dataSources.map((d) => [d.id, d.name]));
    const track = (label: string, p: Promise<unknown>) => {
      setLoading((n) => n + 1);
      return p
        .catch((e) => { if (alive) setFailures((f) => [...f, `${label}: ${errText(e)}`]); })
        .finally(() => { if (alive) setLoading((n) => n - 1); });
    };
    setFailures([]);
    setLoading(0); // loads of a previous run no longer count (they only decrement while `alive`)
    for (const dsId of connectedIds) {
      const name = names.get(dsId) ?? dsId;
      void track(name, ensureSchemas(dsId).then((list) => {
        if (!alive) return;
        for (const s of list) if (!s.isSystem) void track(`${name}.${s.name}`, ensureSchemaColumns(dsId, s.name));
      }));
    }
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connectedKey]);

  // click outside closes
  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (useStore.getState().dialog) return; // the password prompt of "Connect" sits on top of the popup
      if (!rootRef.current?.contains(e.target as Node)) hide();
    };
    window.addEventListener("mousedown", down);
    return () => window.removeEventListener("mousedown", down);
  }, [hide]);

  const items = useMemo(() => collectItems(dataSources, connectedIds, schemas, columns), [dataSources, connectedIds, schemas, columns]);
  const { hits, total } = useMemo(() => searchItems(items, q, LIMIT), [items, q]);
  const current = Math.min(active, Math.max(0, hits.length - 1));
  const manySources = connectedIds.size > 1;

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${current}"]`)?.scrollIntoView({ block: "nearest" });
  }, [current, hits]);

  const choose = (hit: GotoHit | undefined) => {
    if (!hit) return;
    hide();
    open(hit.item);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); hide(); }
    else if (e.key === "ArrowDown") { e.preventDefault(); setActive(hits.length ? (current + 1) % hits.length : 0); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setActive(hits.length ? (current - 1 + hits.length) % hits.length : 0); }
    else if (e.key === "PageDown") { e.preventDefault(); setActive(Math.min(hits.length - 1, current + 10)); }
    else if (e.key === "PageUp") { e.preventDefault(); setActive(Math.max(0, current - 10)); }
    else if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); choose(hits[current]); }
  };

  const disconnected = dataSources.filter((d) => !connectedIds.has(d.id));

  return (
    <div ref={rootRef} className="goto-popup" role="dialog" aria-label="Go to Table" onKeyDown={onKeyDown}
      // clicking a row must not take the focus (and with it the keyboard) away from the search field
      onMouseDown={(e) => { if (!(e.target instanceof HTMLInputElement)) e.preventDefault(); }}>
      <div className="goto-input">
        <Icon name="search" size={15} color="var(--text-muted)" />
        <input autoFocus value={q} spellCheck={false} placeholder="Table, view or column name — e.g. ordit, orders.cust"
          onChange={(e) => { setQ(e.target.value); setActive(0); }} />
        {loading > 0 && <span className="spinner" title="Loading tables and columns…" />}
      </div>
      <div ref={listRef} className="goto-list">
        {hits.map((hit, i) => {
          const { item } = hit;
          const icon = ICON[item.kind];
          return (
            <div key={`${item.dsId}\u0000${item.schema}\u0000${item.table}\u0000${item.kind === "column" ? item.name : ""}`} data-index={i}
              className="row goto-row" style={{ background: i === current ? "var(--selection)" : undefined }}
              onMouseMove={() => { if (i !== current) setActive(i); }} onClick={() => choose(hit)}>
              <Icon name={icon.name} size={15} color={icon.color} />
              <span className="ellipsis" style={{ flex: "0 1 auto", minWidth: 0 }}>
                {item.kind === "column" && <span className="muted">{item.table}.</span>}
                <Highlighted text={item.name} ranges={hit.ranges} />
              </span>
              <span className="muted ellipsis" style={{ flex: "1 1 0", minWidth: 0, fontSize: 12 }}>{item.columnType ?? ""}</span>
              <span className="muted" style={{ flexShrink: 0, fontSize: 12, maxWidth: "45%", overflow: "hidden", textOverflow: "ellipsis" }}>{item.schema}{manySources ? ` · ${item.dsName}` : ""}</span>
            </div>
          );
        })}

        {loading > 0 && (
          <div className="row goto-row muted" style={{ pointerEvents: "none" }}><span className="spinner" style={{ margin: "0 3px" }} />Loading tables and columns…</div>
        )}
        {failures.map((f, i) => (
          <div key={i} className="row goto-row" style={{ color: "var(--error)", pointerEvents: "none" }} title={f}>
            <Icon name="warning" size={14} /><span className="ellipsis">{f}</span>
          </div>
        ))}
        {hits.length === 0 && loading === 0 && connectedIds.size > 0 && (
          <div className="goto-empty muted">{q.trim() ? `Nothing matches “${q.trim()}”` : "No tables in the connected data sources"}</div>
        )}

        {connectedIds.size === 0 && (
          <div className="goto-empty">
            <div className="muted" style={{ marginBottom: 8 }}>
              {dataSources.length === 0 ? "There are no data sources yet." : "Go to Table searches connected data sources. Connect one:"}
            </div>
            {dataSources.length === 0 && <button className="btn primary" onClick={() => { hide(); openDataSources({ create: true }); }}>New Data Source</button>}
            {disconnected.map((d) => {
              const connecting = connections[d.id]?.status === "connecting";
              return (
                <div key={d.id} className="row goto-row goto-connect" style={{ margin: 0 }} onClick={() => { if (!connecting) void useStore.getState().connect(d.id); }}>
                  {connecting ? <span className="spinner" style={{ margin: "0 3px" }} /> : <Icon name="plug" size={15} color="var(--icon-muted)" />}
                  <span className="ellipsis">{d.name}</span>
                  {d.readOnly && <Icon name="lock" size={12} color="var(--warning)" />}
                  <span style={{ flex: 1 }} />
                  <span className="muted" style={{ fontSize: 12 }}>{connecting ? "Connecting…" : "Connect"}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>
      <div className="goto-footer muted">
        <span>{total > hits.length ? `Showing ${hits.length} of ${total} — keep typing to narrow down` : total > 0 ? `${total} ${total === 1 ? "result" : "results"}` : " "}</span>
        <span style={{ flex: 1 }} />
        <span>↑↓ select · ↵ open data · Esc close</span>
      </div>
    </div>
  );
}

/** Go to Table (⌘O): find a table, view or column of the connected data sources by part of its name. */
export function GotoPopup() {
  const open = useGoto((s) => s.open);
  return open ? <Popup /> : null;
}
