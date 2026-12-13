import { useCallback } from "react";

/** Drag handle. `dir="x"` resizes width (vertical bar), `dir="y"` resizes height (horizontal bar). */
export function Splitter({ dir, onDrag, invert = false }: { dir: "x" | "y"; onDrag: (delta: number) => void; invert?: boolean }) {
  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    let last = dir === "x" ? e.clientX : e.clientY;
    const move = (ev: MouseEvent) => {
      const cur = dir === "x" ? ev.clientX : ev.clientY;
      const d = cur - last;
      last = cur;
      onDrag(invert ? -d : d);
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      document.body.style.cursor = "";
    };
    document.body.style.cursor = dir === "x" ? "col-resize" : "row-resize";
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }, [dir, onDrag, invert]);

  return (
    <div onMouseDown={onMouseDown} style={{
      flexShrink: 0,
      ...(dir === "x" ? { width: 1, cursor: "col-resize", margin: "0 -2px", borderLeft: "2px solid transparent", borderRight: "2px solid transparent" }
                      : { height: 1, cursor: "row-resize", margin: "-2px 0", borderTop: "2px solid transparent", borderBottom: "2px solid transparent" }),
      background: "var(--border)", backgroundClip: "content-box", zIndex: 5,
    }} />
  );
}
