import { ReactNode, useEffect, useState } from "react";
import { Splitter } from "./Splitter";

const LEFT_WIDTH_KEY = "db-tools.leftWidth";
const clampLeft = (w: number) => Math.max(200, Math.min(900, w));

function readLeftWidth(): number {
  try {
    const n = Number(localStorage.getItem(LEFT_WIDTH_KEY));
    if (Number.isFinite(n) && n > 0) return clampLeft(n);
  } catch { /* storage unavailable */ }
  return 320;
}

/** IntelliJ-like frame: toolbar / [stripe | left tool window | editor] / bottom tool window / status bar */
export function Workbench(props: {
  toolbar: ReactNode; stripe: ReactNode; left: ReactNode | null; main: ReactNode; bottom: ReactNode | null; status: ReactNode;
}) {
  const [leftW, setLeftW] = useState(readLeftWidth);
  useEffect(() => {
    try { localStorage.setItem(LEFT_WIDTH_KEY, String(leftW)); } catch { /* storage unavailable */ }
  }, [leftW]);
  const [bottomH, setBottomH] = useState(300);
  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      {props.toolbar}
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        {props.stripe}
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0 }}>
          <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
            {props.left && <>
              <div style={{ width: leftW, minWidth: 200, background: "var(--panel)", display: "flex", flexDirection: "column" }}>
                {props.left}
              </div>
              <Splitter dir="x" onDrag={(d) => setLeftW((w) => clampLeft(w + d))} />
            </>}
            <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", background: "var(--bg)" }}>{props.main}</div>
          </div>
          {props.bottom && <>
            <Splitter dir="y" onDrag={(d) => setBottomH((h) => Math.max(120, Math.min(window.innerHeight - 200, h - d)))} />
            <div style={{ height: bottomH, background: "var(--panel)", display: "flex", flexDirection: "column", minHeight: 0 }}>
              {props.bottom}
            </div>
          </>}
        </div>
      </div>
      {props.status}
    </div>
  );
}
