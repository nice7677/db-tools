import { useCallback, useEffect, useRef, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { api, asDbError, errText, inTauri, newId } from "../../api/db";
import { useStore } from "../../store";
import { groupDigits } from "./format";

export interface CsvExportRequest {
  dsId: string;
  schema: string | null;
  /** a read-only statement; the backend streams its whole result to the file */
  sql: string;
  /** file name offered in the save dialog, without extension */
  suggestedName: string;
}

/** Characters that are safe in a file name on every platform. */
export const safeFileName = (name: string) => name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, "_").replace(/^\.+/, "").trim() || "export";

/**
 * Export a statement's full result to CSV: asks for the file (inside the app), streams on the backend, reports
 * the row count. `exporting` drives the toolbar state; `cancel` stops a running export.
 */
export function useCsvExport() {
  const [exporting, setExporting] = useState(false);
  const running = useRef<string | null>(null);
  useEffect(() => () => { if (running.current) api.cancel(running.current).catch(() => {}); }, []);

  const start = useCallback(async (req: CsvExportRequest) => {
    if (running.current) return;
    const { notify, ensureConnected } = useStore.getState();
    let path: string | null = `${safeFileName(req.suggestedName)}.csv`;
    if (inTauri) {
      try {
        path = await save({ title: "Export to CSV", defaultPath: path, filters: [{ name: "CSV", extensions: ["csv"] }] });
      } catch (e) {
        notify("error", "Export failed", errText(e));
        return;
      }
      if (!path) return;
    }
    if (!(await ensureConnected(req.dsId))) return;
    const queryId = newId();
    running.current = queryId;
    setExporting(true);
    try {
      const rows = await api.exportCsv(req.dsId, req.schema, req.sql, path, queryId);
      notify("success", `Exported ${groupDigits(rows)} row${rows === 1 ? "" : "s"}`, path);
    } catch (e) {
      if (asDbError(e).code === "CANCELLED") notify("info", "Export cancelled");
      else notify("error", "Export failed", errText(e));
    } finally {
      running.current = null;
      setExporting(false);
    }
  }, []);

  const cancel = useCallback(() => { if (running.current) api.cancel(running.current).catch(() => {}); }, []);
  return { exporting, start, cancel };
}
