import { useEffect, useMemo, useState } from "react";
import type { Cell, ResultColumn } from "../../api/types";
import { Icon } from "../../components/Icon";
import { copyText } from "./clipboard";
import { groupDigits } from "./format";
import { formatBytes, hexDump, parseBinaryCell, prettyJson } from "./valueFormat";

/** Above this the viewer first shows a leading part; "Show all" renders the rest. Copy always takes everything. */
const RENDER_LIMIT = 400_000;
const FORMAT_LIMIT = 8_000_000;

type Mode = "text" | "json" | "hex";

/** Read-only panel with the whole value of one cell: JSON re-indented, binary as a hex dump, text as is. */
export function ValueViewer({ column, value, rowNumber, width, onClose }: {
  column: ResultColumn | undefined; value: Cell | undefined; rowNumber: number; width: number; onClose: () => void;
}) {
  const [wrap, setWrap] = useState(true);
  const [raw, setRaw] = useState(false);
  const [showAll, setShowAll] = useState(false);
  useEffect(() => { setShowAll(false); }, [value]);

  const wide = width >= 600; // a 16-byte dump line needs about 580px
  const view = useMemo(() => {
    if (value == null) return { mode: "text" as Mode, text: "", note: null as string | null, bytes: null as number | null };
    const bin = column?.category === "binary" ? parseBinaryCell(value) : null;
    if (bin) {
      const bytes = bin.hex.length / 2;
      return {
        mode: "hex" as Mode, text: hexDump(bin.hex, wide ? 16 : 8), bytes: bytes + bin.omittedBytes,
        note: bin.omittedBytes ? `Showing the first ${groupDigits(bytes)} of ${groupDigits(bytes + bin.omittedBytes)} bytes — the rest was not loaded.` : null,
      };
    }
    if (value.length <= FORMAT_LIMIT && (column?.category === "json" || /^\s*[[{]/.test(value))) {
      const pretty = prettyJson(value);
      if (pretty !== null) return { mode: "json" as Mode, text: pretty, note: null, bytes: null };
    }
    return { mode: "text" as Mode, text: value, note: null, bytes: null };
  }, [value, column, wide]);

  const formatted = view.mode !== "text" && !raw;
  const full = value == null ? "" : formatted ? view.text : value;
  const cut = !showAll && full.length > RENDER_LIMIT;
  const shown = cut ? full.slice(0, RENDER_LIMIT) : full;
  const lines = useMemo(() => { let n = 1; for (let i = 0; i < full.length && n < 1_000_000; i++) if (full.charCodeAt(i) === 10) n++; return n; }, [full]);

  return (
    <div className="g-viewer" style={{ width }}>
      <div className="g-viewer-head">
        <span className="ellipsis" style={{ fontWeight: 600 }} title={column?.name}>{column?.name ?? "Value"}</span>
        {column && <span className="muted ellipsis" style={{ fontSize: 11 }}>{column.typeName.toLowerCase()}</span>}
        <span className="muted" style={{ fontSize: 11, flexShrink: 0 }}>· row {groupDigits(rowNumber)}</span>
        <span style={{ flex: 1 }} />
        {view.mode !== "text" && (
          <button className={"icon-btn" + (formatted ? " active" : "")} style={{ fontSize: 11, padding: "0 6px" }}
            title={view.mode === "json" ? "Formatted JSON / stored text" : "Hex dump / hex literal"} onClick={() => setRaw((v) => !v)}>
            {view.mode === "json" ? "{ }" : "HEX"}
          </button>
        )}
        <button className={"icon-btn" + (wrap ? " active" : "")} title="Soft-wrap" onClick={() => setWrap((v) => !v)}><Icon name="wrap" size={14} /></button>
        <button className="icon-btn" title="Copy the whole value" disabled={value == null} onClick={() => { if (value != null) void copyText(formatted && view.mode === "json" ? view.text : value); }}><Icon name="copy" size={14} /></button>
        <button className="icon-btn" title="Close (Esc)" onClick={onClose}><Icon name="close" size={14} /></button>
      </div>
      <div className="g-viewer-meta">
        {value === undefined ? <span>No cell selected</span> : value === null ? <span>NULL</span> : (
          <>
            {view.bytes !== null ? <span>{groupDigits(view.bytes)} bytes ({formatBytes(view.bytes)})</span> : <span>{groupDigits(value.length)} character{value.length === 1 ? "" : "s"}</span>}
            {view.mode !== "hex" && lines > 1 && <span>{groupDigits(lines)} lines</span>}
            {view.mode === "json" && <span>JSON</span>}
            {value === "" && <span>empty string</span>}
          </>
        )}
      </div>
      {value == null
        ? <pre className="g-viewer-text null">{value === null ? "<null>" : ""}</pre>
        : <pre className={"g-viewer-text" + (wrap && !(view.mode === "hex" && formatted) ? " wrap" : "")} tabIndex={0}>{shown}</pre>}
      {cut && (
        <div className="g-viewer-note">
          Showing the first {groupDigits(RENDER_LIMIT)} of {groupDigits(full.length)} characters.{" "}
          <button className="q-link" onClick={() => setShowAll(true)}>Show all</button>
        </div>
      )}
      {view.note && <div className="g-viewer-note">{view.note}</div>}
    </div>
  );
}
