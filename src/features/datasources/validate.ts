// Pure form logic of the Data Sources dialog (no React) so it can be unit-tested.
import type { DataSource, DataSourceInput, DbKind } from "../../api/types";

/** What the form edits. `port` is the raw text of the field; `password` is whatever was typed. */
export interface DsDraft {
  /** "" until the data source has been saved once */
  id: string;
  name: string;
  kind: DbKind;
  host: string;
  port: string;
  user: string;
  password: string;
  /** the user typed in the password field (even if they cleared it again) */
  passwordTouched: boolean;
  savePassword: boolean;
  database: string;
  readOnly: boolean;
  useSsl: boolean;
}

export type DsField = "name" | "host" | "port" | "user";
export type DsErrors = Partial<Record<DsField, string>>;

export const DEFAULT_PORT = 3306;

/** Port number of the field text, or null when it is not a whole number in 1–65535. */
export function parsePort(text: string): number | null {
  const t = text.trim();
  if (!/^\d{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= 1 && n <= 65535 ? n : null;
}

/** Name, host and user are required; the port must be 1–65535. An empty object means valid. */
export function validateDataSource(d: Pick<DsDraft, DsField>): DsErrors {
  const e: DsErrors = {};
  if (!d.name.trim()) e.name = "Name is required";
  if (!d.host.trim()) e.host = "Host is required";
  else if (/\s/.test(d.host.trim())) e.host = "Host must not contain spaces";
  if (!d.user.trim()) e.user = "User is required";
  if (!d.port.trim()) e.port = "Port is required";
  else if (parsePort(d.port) === null) e.port = "Port must be a number from 1 to 65535";
  return e;
}

export const isValid = (e: DsErrors) => Object.keys(e).length === 0;

export function newDraft(existingNames: readonly string[]): DsDraft {
  return {
    id: "", name: uniqueName("localhost", existingNames), kind: "mysql", host: "localhost", port: String(DEFAULT_PORT), user: "root",
    password: "", passwordTouched: false, savePassword: true, database: "", readOnly: false, useSsl: false,
  };
}

export function draftOf(ds: DataSource): DsDraft {
  return {
    id: ds.id, name: ds.name, kind: ds.kind, host: ds.host, port: String(ds.port), user: ds.user,
    password: "", passwordTouched: false, savePassword: ds.savePassword, database: ds.database ?? "", readOnly: ds.readOnly, useSsl: ds.useSsl,
  };
}

/** A copy that will be saved as a new data source. The stored password cannot be read back, so it starts empty. */
export function duplicateDraft(d: DsDraft, existingNames: readonly string[]): DsDraft {
  return { ...d, id: "", name: uniqueName(d.name.trim() || "localhost", existingNames), password: d.passwordTouched ? d.password : "", passwordTouched: d.passwordTouched };
}

/** `name`, or `name [2]`, `name [3]`… when taken (IntelliJ's naming of duplicates). */
export function uniqueName(base: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  if (!taken.has(base)) return base;
  const stem = base.replace(/ \[\d+\]$/, "");
  for (let n = 2; ; n++) {
    const candidate = `${stem} [${n}]`;
    if (!taken.has(candidate)) return candidate;
  }
}

function common(d: DsDraft): DataSource {
  return {
    id: d.id, name: d.name.trim(), kind: d.kind, host: d.host.trim(), port: parsePort(d.port) ?? DEFAULT_PORT, user: d.user.trim(),
    database: d.database.trim() || null, readOnly: d.readOnly, savePassword: d.savePassword, useSsl: d.useSsl,
  };
}

/**
 * What `ds_save` receives. The password is never sent when "Save password" is off (it is asked on connect);
 * an untouched field keeps the password already stored for `original`; otherwise the typed text is stored
 * (an empty password is a valid password).
 */
export function toSaveInput(d: DsDraft, original: DataSource | undefined): DataSourceInput {
  let password: string | null;
  if (!d.savePassword) password = null;
  else if (d.passwordTouched) password = d.password;
  else password = original?.savePassword ? null : "";
  return { ...common(d), password };
}

/**
 * What `ds_test` receives: the typed password when there is one, otherwise `null` for a saved data source
 * (the backend then uses the password it already has) and the empty password for a new one.
 */
export function toTestInput(d: DsDraft): DataSourceInput {
  return { ...common(d), password: d.passwordTouched ? d.password : d.id ? null : "" };
}

/** True when the draft differs from the saved data source (or has never been saved). */
export function isModified(d: DsDraft, original: DataSource | undefined): boolean {
  if (!original) return true;
  if (d.passwordTouched) return true;
  const now = common(d);
  return (Object.keys(now) as (keyof DataSource)[]).some((k) => now[k] !== original[k]) || String(original.port) !== d.port.trim();
}

/** True when a change only takes effect on a new connection (so a live connection has to be dropped). */
export function needsReconnect(d: DsDraft, original: DataSource): boolean {
  const now = common(d);
  return d.passwordTouched || (["kind", "host", "port", "user", "database", "readOnly", "useSsl"] as const).some((k) => now[k] !== original[k]);
}
