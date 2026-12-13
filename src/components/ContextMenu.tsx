import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { MenuItem, useStore } from "../store";
import { Icon } from "./Icon";

function MenuList({ items, x, y, onClose }: { items: MenuItem[]; x: number; y: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [sub, setSub] = useState<{ i: number; x: number; y: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({ x: Math.min(x, window.innerWidth - r.width - 4), y: Math.min(y, window.innerHeight - r.height - 4) });
  }, [x, y]);
  return (
    <div ref={ref} onMouseDown={(e) => e.stopPropagation()} style={{
      position: "fixed", left: pos.x, top: pos.y, minWidth: 200, background: "var(--panel)", border: "1px solid var(--border-strong)",
      borderRadius: 8, padding: "5px 0", boxShadow: "0 8px 24px var(--shadow)", zIndex: 1000,
    }}>
      {items.map((it, i) => it.separator ? (
        <div key={i} style={{ height: 1, background: "var(--border)", margin: "4px 0" }} />
      ) : (
        <div key={i} className="row" style={{
          margin: "0 5px", borderRadius: 4, padding: "0 10px", opacity: it.disabled ? 0.45 : 1,
          color: it.danger ? "var(--error)" : undefined, background: sub?.i === i ? "var(--selection)" : undefined,
        }}
          onMouseEnter={(e) => {
            if (it.submenu) { const r = e.currentTarget.getBoundingClientRect(); setSub({ i, x: r.right + 2, y: r.top - 5 }); } else setSub(null);
          }}
          onClick={() => { if (it.disabled || it.submenu) return; onClose(); it.onClick?.(); }}>
          <span style={{ flex: 1 }}>{it.label}</span>
          {it.shortcut && <span className="muted" style={{ marginLeft: 24 }}>{it.shortcut}</span>}
          {it.submenu && <Icon name="chevronRight" size={14} />}
        </div>
      ))}
      {sub && items[sub.i]?.submenu && <MenuList items={items[sub.i].submenu!} x={sub.x} y={sub.y} onClose={onClose} />}
    </div>
  );
}

export function ContextMenu() {
  const menu = useStore((s) => s.menu);
  const hide = useStore((s) => s.hideMenu);
  useEffect(() => {
    if (!menu) return;
    const close = () => hide();
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") hide(); };
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", key);
    return () => { window.removeEventListener("mousedown", close); window.removeEventListener("blur", close); window.removeEventListener("keydown", key); };
  }, [menu, hide]);
  if (!menu) return null;
  return <MenuList items={menu.items} x={menu.x} y={menu.y} onClose={hide} />;
}

export { MenuList };
