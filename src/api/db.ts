// CONTRACT FILE — the only place the frontend talks to the backend.
import { invoke as tauriInvoke } from "@tauri-apps/api/core";
import { mockInvoke } from "./mock";
import type {
  DataSource, DataSourceInput, DbError, ExecRequest, QueryResult, SchemaInfo, ServerInfo,
  TableColumns, TableDetails, TableInfo, TableKind,
} from "./types";

/** True inside the Tauri app; false in a plain browser (`npm run dev`), where a fake backend answers. */
export const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return inTauri ? tauriInvoke<T>(cmd, args) : (mockInvoke(cmd, args ?? {}) as Promise<T>);
}

export const api = {
  dsList: () => invoke<DataSource[]>("ds_list"),
  dsSave: (input: DataSourceInput) => invoke<DataSource>("ds_save", { input }),
  dsDelete: (id: string) => invoke<void>("ds_delete", { id }),
  dsTest: (input: DataSourceInput) => invoke<ServerInfo>("ds_test", { input }),

  connect: (dsId: string, password: string | null) => invoke<ServerInfo>("db_connect", { dsId, password }),
  disconnect: (dsId: string) => invoke<void>("db_disconnect", { dsId }),

  schemas: (dsId: string) => invoke<SchemaInfo[]>("db_schemas", { dsId }),
  tables: (dsId: string, schema: string) => invoke<TableInfo[]>("db_tables", { dsId, schema }),
  tableDetails: (dsId: string, schema: string, table: string) => invoke<TableDetails>("db_table_details", { dsId, schema, table }),
  schemaColumns: (dsId: string, schema: string) => invoke<TableColumns[]>("db_schema_columns", { dsId, schema }),
  ddl: (dsId: string, schema: string, name: string, kind: TableKind) => invoke<string>("db_ddl", { dsId, schema, name, kind }),

  /** Runs one statement. Rejects with a `DbError` (`CANCELLED` when stopped through `cancel`). */
  execute: (req: ExecRequest) => invoke<QueryResult>("db_execute", { req }),
  cancel: (queryId: string) => invoke<void>("db_cancel", { queryId }),
  closeSession: (dsId: string, sessionId: string) => invoke<void>("db_close_session", { dsId, sessionId }),

  /** Streams the whole result of a read-only statement to a CSV file; resolves with the number of rows written. */
  exportCsv: (dsId: string, schema: string | null, sql: string, path: string, queryId: string) =>
    invoke<number>("db_export_csv", { dsId, schema, sql, path, queryId }),
  saveTextFile: (path: string, contents: string) => invoke<void>("save_text_file", { path, contents }),
};

export function asDbError(e: unknown): DbError {
  if (e && typeof e === "object" && "code" in e && "message" in e) {
    const o = e as Partial<DbError>;
    return { code: o.code ?? "OTHER", message: String(o.message), mysqlCode: o.mysqlCode ?? null, sqlState: o.sqlState ?? null };
  }
  return { code: "OTHER", message: e instanceof Error ? e.message : String(e), mysqlCode: null, sqlState: null };
}

/** Message for balloons and inline errors, e.g. "[1064] You have an error in your SQL syntax…". */
export function errText(e: unknown): string {
  const d = asDbError(e);
  return d.mysqlCode != null ? `[${d.mysqlCode}] ${d.message}` : d.message;
}

/** A fresh id for `ExecRequest.queryId`, console sessions and tabs. */
export function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}
