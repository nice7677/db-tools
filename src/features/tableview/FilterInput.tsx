import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { tokenize } from "../../lib/sql/lex";
import { quoteIdent, quoteIdentIfNeeded } from "../../lib/sql/quote";
import { CELL_FONT } from "../grid/format";

const WORDS = ["AND", "OR", "NOT", "IN", "IS NULL", "IS NOT NULL", "LIKE", "NOT LIKE", "BETWEEN", "NULL", "REGEXP", "EXISTS", "TRUE", "FALSE"];

interface Item { label: string; insert: string; detail?: string }
interface Suggest { kind: "suggest" | "history"; items: Item[]; from: number; to: number }

/** What can be completed at the caret: the identifier being typed (bare or after an opening backtick). */
export function completionAt(text: string, caret: number, columns: { name: string; type?: string }[]): { items: Item[]; from: number; to: number } | null {
  const toks = tokenize(text.slice(0, caret));
  const last = toks[toks.length - 1];
  if (!last || last.end !== caret) return null;
  let prefix: string;
  let quoted = false;
  if (last.type === "word") prefix = text.slice(last.start, caret);
  else if (last.type === "ident" && !(caret - last.start > 1 && text[caret - 1] === "`")) { prefix = text.slice(last.start + 1, caret).replace(/``/g, "`"); quoted = true; }
  else return null;
  // not after a dot-qualified name or inside a number
  if (!quoted && /^\d/.test(prefix)) return null;
  const p = prefix.toLowerCase();
  const starts: Item[] = [];
  const contains: Item[] = [];
  for (const c of columns) {
    const n = c.name.toLowerCase();
    if (!quoted && n === p) continue;
    const item = { label: c.name, insert: quoted ? quoteIdent(c.name) : quoteIdentIfNeeded(c.name), detail: c.type };
    if (n.startsWith(p)) starts.push(item); else if (p.length >= 2 && n.includes(p)) contains.push(item);
  }
  const words = quoted || !p ? [] : WORDS.filter((w) => w.toLowerCase().startsWith(p) && w.toLowerCase() !== p).map((w) => ({ label: w, insert: w }));
  const items = [...starts, ...contains, ...words].slice(0, 12);
  return items.length ? { items, from: last.start, to: caret } : null;
}

let measureCtx: CanvasRenderingContext2D | null = null;
function textWidth(s: string): number {
  try {
    measureCtx ??= document.createElement("canvas").getContext("2d");
    if (!measureCtx) return s.length * 7.2;
    measureCtx.font = CELL_FONT;
    return measureCtx.measureText(s).width;
  } catch {
    return s.length * 7.2;
  }
}

/**
 * One-line SQL condition input for the WHERE filter bar: Enter applies, column names complete while typing
 * (Tab accepts; Enter accepts only after ↑/↓ picked an entry), ↓ on a closed popup opens the filter history.
 */
export function FilterInput({ value, onChange, onApply, columns, history, placeholder, invalid, dirty }: {
  value: string; onChange: (v: string) => void; onApply: (v: string) => void;
  columns: { name: string; type?: string }[]; history: string[]; placeholder?: string; invalid?: boolean; dirty?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [pop, setPop] = useState<Suggest | null>(null);
  const [index, setIndex] = useState(0);
  const [picked, setPicked] = useState(false);
  const [left, setLeft] = useState(0);
  const pendingCaret = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (pendingCaret.current !== null && ref.current) {
      ref.current.setSelectionRange(pendingCaret.current, pendingCaret.current);
      pendingCaret.current = null;
    }
  }, [value]);

  useEffect(() => {
    if (!pop || !ref.current) return;
    const el = ref.current;
    const x = pop.kind === "history" ? 0 : 8 + textWidth(value.slice(0, pop.from)) - el.scrollLeft;
    setLeft(Math.max(0, Math.min(el.clientWidth - 220, x)));
  }, [pop, value]);

  const suggest = (text: string, caret: number) => {
    const c = completionAt(text, caret, columns);
    setPop(c ? { kind: "suggest", ...c } : null);
    setIndex(0);
    setPicked(false);
  };

  const accept = (item: Item) => {
    if (!pop) return;
    if (pop.kind === "history") {
      onChange(item.insert);
      setPop(null);
      onApply(item.insert);
      return;
    }
    const next = value.slice(0, pop.from) + item.insert + value.slice(pop.to);
    pendingCaret.current = pop.from + item.insert.length;
    onChange(next);
    setPop(null);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (pop) {
        e.preventDefault();
        const n = pop.items.length;
        setIndex((i) => (picked || pop.kind === "history" ? (i + (e.key === "ArrowDown" ? 1 : n - 1)) % n : e.key === "ArrowDown" ? 0 : n - 1));
        setPicked(true);
      } else if (e.key === "ArrowDown" && history.length) {
        e.preventDefault();
        setPop({ kind: "history", items: history.map((h) => ({ label: h, insert: h })), from: 0, to: value.length });
        setIndex(0);
        setPicked(true);
      }
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      if (pop && picked && pop.items[index]) accept(pop.items[index]);
      else { setPop(null); onApply(value); }
      return;
    }
    if (e.key === "Tab" && pop?.kind === "suggest" && pop.items.length) {
      e.preventDefault();
      accept(pop.items[picked ? index : 0]);
      return;
    }
    if (e.key === "Escape" && pop) {
      e.preventDefault();
      e.stopPropagation();
      setPop(null);
    }
  };

  return (
    <div style={{ position: "relative", flex: 1, minWidth: 120, display: "flex", alignItems: "center" }}>
      <input ref={ref} value={value} placeholder={placeholder} spellCheck={false} autoComplete="off" autoCorrect="off" autoCapitalize="off"
        className="mono"
        style={{
          width: "100%", height: 24, padding: dirty ? "0 92px 0 8px" : "0 8px", fontSize: 12, background: "transparent", boxShadow: "none",
          border: invalid ? "1px solid var(--error)" : "1px solid transparent",
        }}
        onChange={(e) => { onChange(e.target.value); suggest(e.target.value, e.target.selectionStart ?? e.target.value.length); }}
        onKeyDown={onKeyDown}
        onBlur={() => setPop(null)} />
      {dirty && <span className="muted" style={{ position: "absolute", right: 8, fontSize: 11, pointerEvents: "none" }}>Enter to apply</span>}
      {pop && (
        <div onMouseDown={(e) => e.preventDefault()} style={{
          position: "absolute", top: 27, left, minWidth: 220, maxWidth: pop.kind === "history" ? "100%" : 420, maxHeight: 264, overflow: "auto", zIndex: 60,
          background: "var(--panel)", border: "1px solid var(--border-strong)", borderRadius: 6, padding: "4px 0", boxShadow: "0 8px 24px var(--shadow)",
        }}>
          {pop.kind === "history" && <div className="muted" style={{ padding: "2px 10px 4px", fontSize: 11 }}>Recent filters</div>}
          {pop.items.map((it, i) => (
            <div key={i} className="row mono" onClick={() => accept(it)}
              style={{ height: 22, margin: "0 4px", padding: "0 8px", borderRadius: 4, fontSize: 12, gap: 12, background: picked && i === index ? "var(--selection)" : i === 0 && !picked ? "var(--row-hover)" : undefined }}>
              <span className="ellipsis" style={{ flex: 1 }}>{it.label}</span>
              {it.detail && <span className="muted" style={{ fontSize: 11 }}>{it.detail}</span>}
            </div>
          ))}
          {pop.kind === "suggest" && <div className="muted" style={{ padding: "4px 10px 2px", fontSize: 11, borderTop: "1px solid var(--border)", marginTop: 4 }}>Tab to insert · ↑↓ to choose</div>}
        </div>
      )}
    </div>
  );
}
