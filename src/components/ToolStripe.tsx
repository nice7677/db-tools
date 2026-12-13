import { Icon, IconName } from "./Icon";

export interface StripeItem { id: string; icon: IconName; title: string; active: boolean; onClick: () => void }

export function ToolStripe({ top, bottom }: { top: StripeItem[]; bottom: StripeItem[] }) {
  const render = (it: StripeItem) => (
    <button key={it.id} className={"icon-btn" + (it.active ? " active" : "")} title={it.title} onClick={it.onClick}
      style={{ width: 30, height: 30, justifyContent: "center" }}>
      <Icon name={it.icon} size={18} />
    </button>
  );
  return (
    <div style={{ width: 40, background: "var(--panel)", borderRight: "1px solid var(--border)", display: "flex",
      flexDirection: "column", alignItems: "center", padding: "6px 0", gap: 4, flexShrink: 0 }}>
      {top.map(render)}
      <div style={{ flex: 1 }} />
      {bottom.map(render)}
    </div>
  );
}
