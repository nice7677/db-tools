// CONTRACT FILE — the kinds of editor tabs and what each needs to open.
import type { TableKind } from "./api/types";

export type TabSpec =
  /** Query console. `consoleId` also names its server session and its saved text. */
  | { kind: "console"; dsId: string; consoleId: string; schema: string | null; initialSql?: string }
  /** Table / view data. `where` is an initial filter (without the WHERE keyword). */
  | { kind: "table"; dsId: string; schema: string; table: string; where?: string }
  | { kind: "ddl"; dsId: string; schema: string; name: string; objectKind: TableKind }
  /** Full-text search over a schema. `tables` preselects the scope (default: all tables). */
  | { kind: "search"; dsId: string; schema: string; tables?: string[] };

export type TabKind = TabSpec["kind"];

export interface Tab {
  /** stable identity, equals `tabKey(spec)` */
  id: string;
  title: string;
  spec: TabSpec;
}

/** Two specs with the same key are the same tab (opening it again just activates it). */
export function tabKey(spec: TabSpec): string {
  switch (spec.kind) {
    case "console": return `console:${spec.consoleId}`;
    case "table": return `table:${spec.dsId}:${spec.schema}:${spec.table}:${spec.where ?? ""}`;
    case "ddl": return `ddl:${spec.dsId}:${spec.schema}:${spec.name}`;
    case "search": return `search:${spec.dsId}:${spec.schema}:${(spec.tables ?? []).join(",")}`;
  }
}

export function tabTitle(spec: TabSpec): string {
  switch (spec.kind) {
    case "console": return "console";
    case "table": return spec.table;
    case "ddl": return `${spec.name} [DDL]`;
    case "search": return `Search in ${spec.schema}`;
  }
}
