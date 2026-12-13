import { useEffect, useRef, useState } from "react";
import { api, asDbError, errText } from "../../api/db";
import type { DataSource, DbKind, ServerInfo } from "../../api/types";
import { Modal } from "../../components/Dialog";
import { Icon } from "../../components/Icon";
import { invalidateMeta } from "../../meta";
import { confirmDialog, useStore } from "../../store";
import { useTree } from "../tree/treeStore";
import { nodeId } from "../tree/treeModel";
import { removeDataSource } from "./actions";
import { closeDataSources, DsDialogRequest, useDsDialog } from "./dialogStore";
import {
  draftOf, DsDraft, DsErrors, DsField, duplicateDraft, isModified, isValid, needsReconnect, newDraft, toSaveInput, toTestInput, validateDataSource,
} from "./validate";

interface Entry {
  /** stable list key (the draft's id changes from "" to the real id on the first save) */
  key: string;
  draft: DsDraft;
}

type TestState =
  | { key: string; status: "testing" }
  | { key: string; status: "ok"; info: ServerInfo }
  | { key: string; status: "error"; message: string };

let keySeq = 1;
const newKey = () => `new-${keySeq++}`;

function Field({ label, error, children, htmlFor }: { label: string; error?: string; children: React.ReactNode; htmlFor?: string }) {
  return (
    <>
      <label className="ds-label" htmlFor={htmlFor}>{label}</label>
      <div style={{ minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>{children}</div>
        {error && <div className="ds-error">{error}</div>}
      </div>
    </>
  );
}

function Form({ entry, original, errors, test, onChange, onTest }: {
  entry: Entry; original: DataSource | undefined; errors: DsErrors; test: TestState | null;
  onChange: (patch: Partial<DsDraft>) => void; onTest: () => void;
}) {
  const d = entry.draft;
  const nameRef = useRef<HTMLInputElement>(null);
  // a new data source starts with its name selected, ready to be typed over
  useEffect(() => {
    if (!d.id) { nameRef.current?.focus(); nameRef.current?.select(); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry.key]);
  const text = (field: keyof DsDraft) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ [field]: e.target.value } as Partial<DsDraft>);
  const invalid = (f: DsField) => (errors[f] ? " invalid" : "");
  const storedPassword = !!original?.savePassword && !d.passwordTouched;

  return (
    <div className="ds-form">
      <Field label="Name:" error={errors.name} htmlFor="ds-name">
        <input id="ds-name" ref={nameRef} className={"ds-input" + invalid("name")} style={{ flex: 1 }} value={d.name} onChange={text("name")} spellCheck={false} />
      </Field>
      <div className="ds-rule" />

      <Field label="Kind:" htmlFor="ds-kind">
        <select id="ds-kind" className="ds-input" style={{ width: 150 }} value={d.kind} onChange={(e) => onChange({ kind: e.target.value as DbKind })}>
          <option value="mysql">MySQL</option>
          <option value="mariadb">MariaDB</option>
        </select>
      </Field>
      <Field label="Host:" error={[errors.host, errors.port].filter(Boolean).join(" · ") || undefined} htmlFor="ds-host">
        <input id="ds-host" className={"ds-input" + invalid("host")} style={{ flex: 1, minWidth: 0 }} value={d.host} onChange={text("host")} spellCheck={false} placeholder="localhost" />
        <label className="ds-label" htmlFor="ds-port" style={{ minWidth: 0 }}>Port:</label>
        <input id="ds-port" className={"ds-input" + invalid("port")} style={{ width: 72 }} value={d.port} onChange={text("port")} inputMode="numeric" placeholder="3306" />
      </Field>
      <Field label="User:" error={errors.user} htmlFor="ds-user">
        <input id="ds-user" className={"ds-input" + invalid("user")} style={{ flex: 1 }} value={d.user} onChange={text("user")} spellCheck={false} autoComplete="off" />
      </Field>
      <Field label="Password:" htmlFor="ds-password">
        <input id="ds-password" className="ds-input" style={{ flex: 1, minWidth: 0 }} type="password" value={d.password} autoComplete="new-password"
          placeholder={storedPassword ? "<hidden>" : ""}
          onChange={(e) => onChange({ password: e.target.value, passwordTouched: true })} />
        <label className="ds-check"><input type="checkbox" checked={d.savePassword} onChange={(e) => onChange({ savePassword: e.target.checked })} />Save password</label>
      </Field>
      <div />
      <div className="ds-note">
        {d.savePassword
          ? "Stored in the system keychain, never in the settings file."
          : "Not stored: you are asked when connecting. A password typed here is only used by Test Connection."}
      </div>
      <Field label="Database:" htmlFor="ds-database">
        <input id="ds-database" className="ds-input" style={{ flex: 1 }} value={d.database} onChange={text("database")} spellCheck={false} placeholder="default schema (optional)" />
      </Field>
      <div className="ds-rule" />

      <div />
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <label className="ds-check">
          <input type="checkbox" checked={d.readOnly} onChange={(e) => onChange({ readOnly: e.target.checked })} />
          <Icon name="lock" size={13} color={d.readOnly ? "var(--warning)" : "var(--text-dim)"} />Read-only
        </label>
        <div className="ds-note" style={{ marginLeft: 22 }}>Every statement that changes data or schema is rejected for this data source.</div>
        <label className="ds-check" style={{ marginTop: 4 }}>
          <input type="checkbox" checked={d.useSsl} onChange={(e) => onChange({ useSsl: e.target.checked })} />Use SSL
        </label>
        <div className="ds-note" style={{ marginLeft: 22 }}>Require an encrypted connection (the server certificate is not verified).</div>
      </div>

      <div className="ds-test">
        <button className="ds-link" disabled={test?.status === "testing"} onClick={onTest}>Test Connection</button>
        {test?.status === "testing" && <span className="muted" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}><span className="spinner" />Connecting…</span>}
        {test?.status === "ok" && (
          <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
            <Icon name="check" size={14} color="var(--success)" />
            <span className="ellipsis" style={{ userSelect: "text", WebkitUserSelect: "text" }}>
              <span style={{ color: "var(--success)" }}>Succeeded</span>
              <span className="muted"> · {test.info.version} · {test.info.currentUser}</span>
            </span>
          </span>
        )}
        {test?.status === "error" && (
          <span style={{ display: "inline-flex", alignItems: "flex-start", gap: 6, minWidth: 0, color: "var(--error)" }}>
            <Icon name="warning" size={14} style={{ marginTop: 2 }} />
            <span style={{ userSelect: "text", WebkitUserSelect: "text", wordBreak: "break-word", maxHeight: 54, overflow: "auto" }}>{test.message}</span>
          </span>
        )}
      </div>
    </div>
  );
}

function Dialog({ request }: { request: DsDialogRequest }) {
  const dataSources = useStore((s) => s.dataSources);
  const [entries, setEntries] = useState<Entry[]>(() => {
    const list = dataSources.map((ds): Entry => ({ key: ds.id, draft: draftOf(ds) }));
    if (request.create) list.push({ key: newKey(), draft: newDraft(dataSources.map((d) => d.name)) });
    return list;
  });
  const [selKey, setSelKey] = useState<string | null>(() => {
    if (request.create) return entries[entries.length - 1].key;
    const wanted = request.selectId ?? useTree.getState().contextDsId;
    return (entries.find((e) => e.key === wanted) ?? entries[0])?.key ?? null;
  });
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  const [test, setTest] = useState<TestState | null>(null);
  const testSeq = useRef(0);

  const originalOf = (e: Entry) => (e.draft.id ? dataSources.find((d) => d.id === e.draft.id) : undefined);
  const selected = entries.find((e) => e.key === selKey) ?? null;
  const names = entries.map((e) => e.draft.name);
  const dirty = entries.filter((e) => isModified(e.draft, originalOf(e)));

  const change = (patch: Partial<DsDraft>) => {
    if (!selected) return;
    setEntries((list) => list.map((e) => (e.key === selected.key ? { ...e, draft: { ...e.draft, ...patch } } : e)));
    if (test?.key === selected.key) { testSeq.current++; setTest(null); }
  };

  const add = () => {
    const e: Entry = { key: newKey(), draft: newDraft(names) };
    setEntries((list) => [...list, e]);
    setSelKey(e.key);
    setShowErrors(false);
  };
  const duplicate = () => {
    if (!selected) return;
    const e: Entry = { key: newKey(), draft: duplicateDraft(selected.draft, names) };
    setEntries((list) => [...list, e]);
    setSelKey(e.key);
  };
  const remove = async () => {
    if (!selected) return;
    const original = originalOf(selected);
    if (original && !(await removeDataSource(original))) return; // saved ones ask first and are deleted right away
    const at = entries.findIndex((e) => e.key === selected.key);
    const rest = entries.filter((e) => e.key !== selected.key);
    setEntries(rest);
    setSelKey((rest[at] ?? rest[at - 1])?.key ?? null);
  };

  const runTest = async () => {
    if (!selected) return;
    if (!isValid(validateDataSource(selected.draft))) { setShowErrors(true); return; }
    const seq = ++testSeq.current;
    const key = selected.key;
    setTest({ key, status: "testing" });
    try {
      const info = await api.dsTest(toTestInput(selected.draft));
      if (seq === testSeq.current) setTest({ key, status: "ok", info });
    } catch (e) {
      if (seq !== testSeq.current) return;
      const message = asDbError(e).code === "PASSWORD_REQUIRED" ? "Enter the password to test the connection." : errText(e);
      setTest({ key, status: "error", message });
    }
  };

  /** Saves every modified data source. Resolves false when something is invalid or a save failed. */
  const apply = async (): Promise<boolean> => {
    const bad = dirty.find((e) => !isValid(validateDataSource(e.draft)));
    if (bad) { setSelKey(bad.key); setShowErrors(true); return false; }
    if (dirty.length === 0) return true;
    setBusy(true);
    const store = useStore.getState();
    let ok = true;
    let lastSavedId: string | null = null;
    for (const e of dirty) {
      const original = originalOf(e);
      try {
        const saved = await api.dsSave(toSaveInput(e.draft, original));
        lastSavedId = saved.id;
        setEntries((list) => list.map((x) => (x.key === e.key ? { ...x, draft: draftOf(saved) } : x)));
        // host, user, password, read-only… only apply to a new connection
        if (original && needsReconnect(e.draft, original) && useStore.getState().connections[original.id]) {
          await store.disconnect(original.id);
          invalidateMeta(original.id);
          store.notify("info", `Disconnected from ${saved.name}`, "The connection settings changed. Connect again to use them.");
        }
      } catch (err) {
        store.notify("error", `Cannot save data source '${e.draft.name.trim()}'`, errText(err));
        setSelKey(e.key);
        ok = false;
        break;
      }
    }
    await store.loadDataSources();
    // a data source created here becomes the current one in the tree
    if (ok && lastSavedId && dirty.some((e) => !e.draft.id)) useTree.getState().select(nodeId.ds(lastSavedId));
    setBusy(false);
    if (ok) setShowErrors(false);
    return ok;
  };

  const errors = selected && showErrors ? validateDataSource(selected.draft) : {};

  /** Escape / click outside: unlike the Cancel button this is easy to hit by accident, so unsaved edits are confirmed. */
  const dismiss = async () => {
    if (dirty.length === 0 || await confirmDialog("Discard Changes", "Close without saving the changes to your data sources?", { okLabel: "Discard" })) closeDataSources();
  };

  return (
    <Modal title="Data Sources and Drivers" width={800} bodyPadding="6px 0 0" onClose={() => void dismiss()} footer={<>
      <button className="btn" onClick={closeDataSources}>Cancel</button>
      <button className="btn" disabled={busy || dirty.length === 0} onClick={() => void apply()}>Apply</button>
      <button className="btn primary" disabled={busy} onClick={async () => { if (await apply()) closeDataSources(); }}>OK</button>
    </>}>
      <div className="ds-dialog">
        <div className="ds-list">
          <div className="ds-list-tools">
            <button className="icon-btn tool-btn" title="Add" onClick={add}><Icon name="plus" /></button>
            <button className="icon-btn tool-btn" title="Remove" disabled={!selected} onClick={() => void remove()}><Icon name="minus" /></button>
            <button className="icon-btn tool-btn" title="Duplicate" disabled={!selected} onClick={duplicate}><Icon name="copy" /></button>
          </div>
          <div className="ds-list-items focus-within-sel" role="listbox" aria-label="Data sources">
            {entries.map((e) => {
              const modified = isModified(e.draft, originalOf(e));
              const bad = showErrors && modified && !isValid(validateDataSource(e.draft));
              return (
                <div key={e.key} role="option" aria-selected={e.key === selKey} className={"row" + (e.key === selKey ? " selected focused" : "")}
                  style={{ padding: "0 10px", gap: 6 }} onMouseDown={() => setSelKey(e.key)}
                  title={modified ? (e.draft.id ? "Modified — not saved yet" : "New — not saved yet") : undefined}>
                  <Icon name="database" size={15} color="var(--icon-muted)" />
                  <span className="ellipsis" style={{ flex: 1, color: bad ? "var(--error)" : modified ? "var(--modified)" : undefined, fontStyle: e.draft.name.trim() ? undefined : "italic" }}>
                    {e.draft.name.trim() || "(no name)"}
                  </span>
                  {e.draft.readOnly && <Icon name="lock" size={12} color="var(--warning)" />}
                </div>
              );
            })}
            {entries.length === 0 && <div className="muted" style={{ padding: "10px 12px", lineHeight: 1.5 }}>No data sources.</div>}
          </div>
        </div>
        {selected
          ? <Form key={selected.key} entry={selected} original={originalOf(selected)} errors={errors} test={test?.key === selected.key ? test : null} onChange={change} onTest={() => void runTest()} />
          : (
            <div style={{ flex: 1, display: "grid", placeItems: "center", padding: 24, textAlign: "center" }}>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
                <Icon name="database" size={32} color="var(--text-dim)" style={{ strokeWidth: 1 }} />
                <div className="muted">Add a MySQL or MariaDB data source to get started.</div>
                <button className="btn primary" onClick={add}>New Data Source</button>
              </div>
            </div>
          )}
      </div>
    </Modal>
  );
}

/** "Data Sources and Drivers": create, edit, test and remove data sources. Rendered once in the app root. */
export function DataSourceDialog() {
  const request = useDsDialog((s) => s.request);
  return request ? <Dialog request={request} /> : null;
}
