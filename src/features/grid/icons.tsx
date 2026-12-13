// Small icons the shared Icon set does not have, drawn in the same 16px stroke style.
import type { CSSProperties } from "react";

const P = {
  firstPage: "M4.5 4v8 M11 4.5L7.5 8l3.5 3.5",
  lastPage: "M11.5 4v8 M5 4.5L8.5 8L5 11.5",
  ddl: "M5.5 4.5L2.5 8l3 3.5 M10.5 4.5l3 3.5-3 3.5 M9 3.5l-2 9",
  runAll: "M2.5 3.2v9.6l6-4.8z M8.5 3.2v9.6l6-4.8z",
  count: "M3 5.5h10 M3 10.5h10 M6.5 2.5l-1 11 M10.5 2.5l-1 11",
  cancel: "M8 2.2a5.8 5.8 0 1 0 0 11.6a5.8 5.8 0 0 0 0-11.6z M4 4l8 8",
  checkAll: "M2.5 8.5l2.5 2.5 5-6 M8.5 11l1 1 4.5-5.5",
};

export type QIconName = keyof typeof P;

export function QIcon({ name, size = 16, color, style }: { name: QIconName; size?: number; color?: string; style?: CSSProperties }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round"
      style={{ flexShrink: 0, stroke: color ?? "currentColor", ...style }}>
      <path d={P[name]} />
    </svg>
  );
}
