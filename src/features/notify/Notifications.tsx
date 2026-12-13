import { Icon } from "../../components/Icon";
import { useStore } from "../../store";

const COLOR = { success: "var(--success)", error: "var(--error)", info: "var(--accent-hover)", warning: "var(--warning)" };
const ICON = { success: "check", error: "warning", info: "info", warning: "warning" } as const;

export function Notifications() {
  const notes = useStore((s) => s.notes);
  const dismiss = useStore((s) => s.dismiss);
  return (
    <div style={{ position: "fixed", right: 14, bottom: 34, display: "flex", flexDirection: "column", gap: 8, zIndex: 980, width: 380, maxWidth: "calc(100vw - 28px)" }}>
      {notes.map((n) => (
        <div key={n.id} style={{ background: "var(--panel)", border: "1px solid var(--border-strong)", borderRadius: 8, padding: "10px 12px",
          boxShadow: "0 8px 24px var(--shadow)", display: "flex", gap: 10, alignItems: "flex-start" }}>
          <Icon name={ICON[n.kind]} color={COLOR[n.kind]} style={{ marginTop: 1 }} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontWeight: 600 }}>{n.title}</div>
            {n.body && <div className="muted" style={{ marginTop: 4, whiteSpace: "pre-wrap", wordBreak: "break-word", maxHeight: 160, overflow: "auto", userSelect: "text", WebkitUserSelect: "text", fontSize: 12 }}>{n.body}</div>}
          </div>
          <button className="icon-btn" style={{ height: 20, minWidth: 20, padding: 0 }} onClick={() => dismiss(n.id)}><Icon name="close" size={12} /></button>
        </div>
      ))}
    </div>
  );
}
