// Shared by the table, console and search tabs: tabs can be restored before their data source is connected
// (or after it was removed), so each tab connects on first show and offers a compact "Connect" placeholder.
import { useCallback, useEffect, useRef, useState } from "react";
import { asDbError } from "../../api/db";
import type { DataSource } from "../../api/types";
import { Icon } from "../../components/Icon";
import { useConnection, useDataSource, useStore } from "../../store";

export interface DsGate {
  /** undefined once the data source was removed (or while the list is still loading right after start) */
  ds: DataSource | undefined;
  connected: boolean;
  connecting: boolean;
  /** the first automatic attempt has finished (successfully or not) */
  attempted: boolean;
  /** Connects if needed (may ask for the password). Resolves false when it failed or was cancelled. */
  connect(): Promise<boolean>;
}

/** Connects the tab's data source the first time the tab is shown; never while it is hidden. */
export function useDsGate(dsId: string, active: boolean): DsGate {
  const ds = useDataSource(dsId);
  const conn = useConnection(dsId);
  const [attempted, setAttempted] = useState(false);
  const started = useRef(false);
  const exists = !!ds;

  useEffect(() => {
    if (!active || !exists || started.current) return;
    // (no cleanup on purpose: under StrictMode's double effect the one attempt must still report back)
    started.current = true;
    void useStore.getState().ensureConnected(dsId).finally(() => setAttempted(true));
  }, [active, exists, dsId]);

  const connect = useCallback(async () => {
    started.current = true;
    const ok = await useStore.getState().ensureConnected(dsId);
    setAttempted(true);
    return ok;
  }, [dsId]);

  return { ds, connected: conn?.status === "connected", connecting: conn?.status === "connecting" || (exists && active && !attempted && conn?.status !== "connected"), attempted, connect };
}

/**
 * The backend says the data source is not connected although the app thought it was (the server dropped it, the
 * app restarted the pool…): forget the stale state, so the next action reconnects through `ensureConnected`.
 */
export async function dropIfNotConnected(e: unknown, dsId: string): Promise<boolean> {
  if (asDbError(e).code !== "NOT_CONNECTED") return false;
  if (useStore.getState().connections[dsId]?.status === "connected") await useStore.getState().disconnect(dsId);
  return true;
}

const center = { flex: 1, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, minHeight: 0, padding: 24, textAlign: "center" } as const;

/** Shown instead of the tab content while the data source is not connected. */
export function ConnectPlaceholder({ gate, what }: { gate: DsGate; what: string }) {
  const conn = useConnection(gate.ds?.id ?? "");
  return (
    <div style={center}>
      <Icon name="database" size={28} color="var(--icon-muted)" />
      {gate.connecting ? (
        <div className="muted" style={{ display: "flex", alignItems: "center", gap: 8 }}><span className="spinner" /> Connecting to {gate.ds?.name}…</div>
      ) : (
        <>
          <div>
            <div>Not connected to <b>{gate.ds?.name}</b></div>
            <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>Connect to {what}.</div>
          </div>
          {conn?.status === "error" && <div style={{ color: "var(--error)", fontSize: 12, maxWidth: 520, userSelect: "text", WebkitUserSelect: "text", whiteSpace: "pre-wrap" }}>{conn.message}</div>}
          <button className="btn primary" onClick={() => { void gate.connect(); }}>Connect</button>
        </>
      )}
    </div>
  );
}

/**
 * Shown when the tab's data source is not in the list. Right after start the list is still loading,
 * so the message waits a moment before claiming the data source is gone.
 */
export function MissingDataSource({ what }: { what: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 1500);
    return () => clearTimeout(t);
  }, []);
  if (!late) return <div style={center} />;
  return (
    <div style={center}>
      <Icon name="warning" size={24} color="var(--warning)" />
      <div>
        <div>The data source of this tab no longer exists</div>
        <div className="muted" style={{ marginTop: 4, fontSize: 12 }}>{what} cannot be shown. Close this tab, or add the data source again and reopen it.</div>
      </div>
    </div>
  );
}

/**
 * A tab that was just shown takes the keyboard — unless the focus already is inside it or a dialog is open.
 * (Like an editor in IntelliJ: opening or switching to a tab lets you type right away.)
 */
export function shouldTakeFocus(root: HTMLElement | null): boolean {
  if (!root || root.offsetParent === null) return false;
  if (document.querySelector('[role="dialog"]')) return false;
  return !root.contains(document.activeElement);
}
