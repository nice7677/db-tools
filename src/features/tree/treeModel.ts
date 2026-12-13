// Pure model of the Database tree (no React, no store): expansion state + cached metadata → visible rows.
import type { ColumnInfo, DataSource, ForeignKeyInfo, IndexInfo, SchemaInfo, TableDetails, TableInfo, TableKind } from "../../api/types";

export type NodeKind =
  | "ds" | "schema" | "folder" | "table" | "group" | "column" | "index" | "fk"
  /** placeholders: children being loaded / nothing to show / loading failed */
  | "loading" | "empty" | "error";

export type FolderKind = "tables" | "views";
export type GroupKind = "columns" | "indexes" | "foreignKeys";
export type ColumnRole = "pk" | "fk" | "index" | "plain";
export type ConnStatus = "connecting" | "connected" | "error";

/** What a `loading` row is waiting for; the tree view starts the load when such a row becomes visible. */
export type LoadRequest =
  | { type: "schemas"; dsId: string }
  | { type: "tables"; dsId: string; schema: string }
  | { type: "details"; dsId: string; schema: string; table: string };

export interface TreeRow {
  id: string;
  kind: NodeKind;
  depth: number;
  parentId: string | null;
  label: string;
  /** dimmed text after the label (type, count, estimated rows…) */
  hint?: string;
  expandable: boolean;
  expanded: boolean;
  dsId: string;
  schema?: string;
  table?: string;
  tableKind?: TableKind;
  folder?: FolderKind;
  group?: GroupKind;
  /** ds rows */
  conn?: ConnStatus;
  readOnly?: boolean;
  /** schema rows: information_schema, mysql, … (shown dimmed) */
  system?: boolean;
  /** column rows */
  column?: ColumnInfo;
  columnRole?: ColumnRole;
  index?: IndexInfo;
  foreignKey?: ForeignKeyInfo;
  load?: LoadRequest;
}

export interface TreeInput {
  dataSources: readonly DataSource[];
  /** absent = disconnected */
  connections: Readonly<Record<string, { status: ConnStatus } | undefined>>;
  /** same shapes and keys as `useMeta` */
  schemas: Readonly<Record<string, SchemaInfo[] | undefined>>;
  tables: Readonly<Record<string, TableInfo[] | undefined>>;
  details: Readonly<Record<string, TableDetails | undefined>>;
  expanded: ReadonlySet<string>;
  /** load failures by the id of the node whose children could not be loaded */
  errors?: Readonly<Record<string, string | undefined>>;
}

// Identifiers may contain any character except U+0000, so that is the only safe separator.
const SEP = "\u0000";
const join = (...parts: string[]) => parts.join(SEP);

export const nodeId = {
  ds: (dsId: string) => join("ds", dsId),
  schema: (dsId: string, schema: string) => join("schema", dsId, schema),
  folder: (dsId: string, schema: string, folder: FolderKind) => join("folder", dsId, schema, folder),
  table: (dsId: string, schema: string, table: string) => join("table", dsId, schema, table),
  group: (dsId: string, schema: string, table: string, group: GroupKind) => join("group", dsId, schema, table, group),
  leaf: (kind: "column" | "index" | "fk", dsId: string, schema: string, table: string, name: string) => join(kind, dsId, schema, table, name),
  placeholder: (kind: "loading" | "empty" | "error", parentId: string) => join(kind, parentId),
};

/** Data source a node id belongs to (placeholders excluded). */
export function dsIdOfNode(id: string): string | null {
  const parts = id.split(SEP);
  return parts.length >= 2 && parts[0] !== "loading" && parts[0] !== "empty" && parts[0] !== "error" ? parts[1] : null;
}

const metaSchemaKey = (dsId: string, schema: string) => `${dsId}/${schema}`;
const metaTableKey = (dsId: string, schema: string, table: string) => `${dsId}/${schema}/${table}`;

const byName = (a: string, b: string) => {
  const la = a.toLowerCase(), lb = b.toLowerCase();
  return la < lb ? -1 : la > lb ? 1 : a < b ? -1 : a > b ? 1 : 0;
};

/** User schemas by name, then system schemas (information_schema, mysql, …) by name. */
export function sortSchemas(schemas: readonly SchemaInfo[]): SchemaInfo[] {
  return [...schemas].sort((a, b) => (a.isSystem === b.isSystem ? byName(a.name, b.name) : a.isSystem ? 1 : -1));
}

/** "~12,345 rows" — information_schema only has an estimate; nothing for views. */
export function rowsHint(n: number | null): string | undefined {
  if (n === null || n === undefined || !Number.isFinite(n)) return undefined;
  const text = String(Math.max(0, Math.round(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return `~${text} ${n === 1 ? "row" : "rows"}`;
}

export function columnRole(c: ColumnInfo, details: TableDetails): ColumnRole {
  if (c.key === "PRI") return "pk";
  if (details.foreignKeys.some((fk) => fk.columns.includes(c.name))) return "fk";
  if (c.key !== "" || details.indexes.some((ix) => ix.columns.includes(c.name))) return "index";
  return "plain";
}

export function indexHint(ix: IndexInfo): string {
  const type = ix.indexType && ix.indexType.toUpperCase() !== "BTREE" ? ` ${ix.indexType.toUpperCase()}` : "";
  return `(${ix.columns.join(", ")})${ix.unique ? " UNIQUE" : ""}${type}`;
}

export function foreignKeyHint(fk: ForeignKeyInfo, ownSchema: string): string {
  const target = fk.refSchema && fk.refSchema !== ownSchema ? `${fk.refSchema}.${fk.refTable}` : fk.refTable;
  return `(${fk.columns.join(", ")}) → ${target} (${fk.refColumns.join(", ")})`;
}

/**
 * The rows the tree shows, top to bottom. A data source shows children only while connected;
 * children that are not cached yet appear as a single `loading` row carrying the `LoadRequest`.
 */
export function flattenVisibleRows(input: TreeInput): TreeRow[] {
  const { expanded, errors = {} } = input;
  const out: TreeRow[] = [];

  /** Pushes the placeholder for missing children; returns true when one was pushed. */
  const pending = (parent: TreeRow, have: unknown, load: LoadRequest): boolean => {
    if (have !== undefined) return false;
    const message = errors[parent.id];
    const base = { depth: parent.depth + 1, parentId: parent.id, expandable: false, expanded: false, dsId: parent.dsId, schema: parent.schema, table: parent.table };
    if (message !== undefined) out.push({ ...base, id: nodeId.placeholder("error", parent.id), kind: "error", label: message, load });
    else out.push({ ...base, id: nodeId.placeholder("loading", parent.id), kind: "loading", label: "Loading…", load });
    return true;
  };
  const emptyRow = (parent: TreeRow, label: string) => {
    out.push({ id: nodeId.placeholder("empty", parent.id), kind: "empty", depth: parent.depth + 1, parentId: parent.id, label, expandable: false, expanded: false, dsId: parent.dsId, schema: parent.schema, table: parent.table });
  };

  for (const ds of input.dataSources) {
    const conn = input.connections[ds.id]?.status;
    const dsOpen = conn === "connected" && expanded.has(nodeId.ds(ds.id));
    const dsRow: TreeRow = { id: nodeId.ds(ds.id), kind: "ds", depth: 0, parentId: null, label: ds.name, expandable: true, expanded: dsOpen, dsId: ds.id, conn, readOnly: ds.readOnly };
    out.push(dsRow);
    if (!dsOpen) continue;

    const schemas = input.schemas[ds.id];
    if (pending(dsRow, schemas, { type: "schemas", dsId: ds.id })) continue;
    if (schemas!.length === 0) { emptyRow(dsRow, "No schemas"); continue; }

    for (const s of sortSchemas(schemas!)) {
      const sid = nodeId.schema(ds.id, s.name);
      const sOpen = expanded.has(sid);
      const sRow: TreeRow = { id: sid, kind: "schema", depth: 1, parentId: dsRow.id, label: s.name, expandable: true, expanded: sOpen, dsId: ds.id, schema: s.name, system: s.isSystem };
      out.push(sRow);
      if (!sOpen) continue;

      const tables = input.tables[metaSchemaKey(ds.id, s.name)];
      if (pending(sRow, tables, { type: "tables", dsId: ds.id, schema: s.name })) continue;
      if (tables!.length === 0) { emptyRow(sRow, "No tables"); continue; }

      for (const folder of ["tables", "views"] as const) {
        const list = tables!.filter((t) => (t.kind === "view") === (folder === "views")).sort((a, b) => byName(a.name, b.name));
        if (list.length === 0) continue;
        const fid = nodeId.folder(ds.id, s.name, folder);
        const fOpen = expanded.has(fid);
        out.push({ id: fid, kind: "folder", depth: 2, parentId: sid, label: folder, hint: String(list.length), expandable: true, expanded: fOpen, dsId: ds.id, schema: s.name, folder });
        if (!fOpen) continue;

        for (const t of list) {
          const tid = nodeId.table(ds.id, s.name, t.name);
          const tOpen = expanded.has(tid);
          const tRow: TreeRow = { id: tid, kind: "table", depth: 3, parentId: fid, label: t.name, hint: rowsHint(t.rowsEstimate), expandable: true, expanded: tOpen, dsId: ds.id, schema: s.name, table: t.name, tableKind: t.kind };
          out.push(tRow);
          if (!tOpen) continue;

          const d = input.details[metaTableKey(ds.id, s.name, t.name)];
          if (pending(tRow, d, { type: "details", dsId: ds.id, schema: s.name, table: t.name })) continue;
          const details = d!;
          const common = { dsId: ds.id, schema: s.name, table: t.name, tableKind: t.kind };
          const groupRow = (group: GroupKind, label: string, count: number): boolean => {
            const gid = nodeId.group(ds.id, s.name, t.name, group);
            const open = expanded.has(gid);
            out.push({ ...common, id: gid, kind: "group", depth: 4, parentId: tid, label, hint: String(count), expandable: count > 0, expanded: open && count > 0, group });
            return open && count > 0;
          };
          const leaf = { ...common, depth: 5, expandable: false, expanded: false };

          if (groupRow("columns", "columns", details.columns.length)) {
            const gid = nodeId.group(ds.id, s.name, t.name, "columns");
            for (const c of [...details.columns].sort((a, b) => a.ordinal - b.ordinal)) {
              out.push({ ...leaf, id: nodeId.leaf("column", ds.id, s.name, t.name, c.name), kind: "column", parentId: gid, label: c.name, hint: c.columnType, column: c, columnRole: columnRole(c, details) });
            }
          }
          if (details.indexes.length > 0 && groupRow("indexes", "indexes", details.indexes.length)) {
            const gid = nodeId.group(ds.id, s.name, t.name, "indexes");
            for (const ix of details.indexes) {
              out.push({ ...leaf, id: nodeId.leaf("index", ds.id, s.name, t.name, ix.name), kind: "index", parentId: gid, label: ix.name, hint: indexHint(ix), index: ix });
            }
          }
          if (details.foreignKeys.length > 0 && groupRow("foreignKeys", "foreign keys", details.foreignKeys.length)) {
            const gid = nodeId.group(ds.id, s.name, t.name, "foreignKeys");
            for (const fk of details.foreignKeys) {
              out.push({ ...leaf, id: nodeId.leaf("fk", ds.id, s.name, t.name, fk.name), kind: "fk", parentId: gid, label: fk.name, hint: foreignKeyHint(fk, s.name), foreignKey: fk });
            }
          }
        }
      }
    }
  }
  return out;
}

/** Rows that can be selected / found by speed search (placeholders cannot). */
export const isRealNode = (r: TreeRow) => r.kind !== "loading" && r.kind !== "empty" && r.kind !== "error";

/** Start and end (exclusive) of the first case-insensitive occurrence of `query` in `label`. */
export function matchRange(label: string, query: string): [number, number] | null {
  if (!query) return null;
  const at = label.toLowerCase().indexOf(query.toLowerCase());
  return at < 0 ? null : [at, at + query.length];
}

/** Indices of the visible rows whose name contains `query` (case-insensitive). Empty query → no matches. */
export function speedSearchMatches(rows: readonly TreeRow[], query: string): number[] {
  if (!query) return [];
  const out: number[] = [];
  rows.forEach((r, i) => { if (isRealNode(r) && matchRange(r.label, query)) out.push(i); });
  return out;
}

/**
 * Where speed search goes next: the first match at or after `from` (after it when `inclusive` is false),
 * wrapping to the top; with `dir = -1` the nearest match above, wrapping to the bottom. -1 when nothing matches.
 */
export function nextSpeedMatch(matches: readonly number[], from: number, dir: 1 | -1, inclusive: boolean): number {
  if (matches.length === 0) return -1;
  if (dir === 1) {
    const hit = matches.find((m) => (inclusive ? m >= from : m > from));
    return hit ?? matches[0];
  }
  for (let i = matches.length - 1; i >= 0; i--) if (inclusive ? matches[i] <= from : matches[i] < from) return matches[i];
  return matches[matches.length - 1];
}

/** Index of a row's parent row, or -1 for top-level rows. */
export function parentIndex(rows: readonly TreeRow[], index: number): number {
  const parentId = rows[index]?.parentId;
  if (!parentId) return -1;
  for (let i = index - 1; i >= 0; i--) if (rows[i].id === parentId) return i;
  return -1;
}

/** Nodes opened when a data source connects: itself, its default schema and that schema's tables. */
export function connectExpansion(ds: Pick<DataSource, "id" | "database">): string[] {
  const ids = [nodeId.ds(ds.id)];
  if (ds.database) ids.push(nodeId.schema(ds.id, ds.database), nodeId.folder(ds.id, ds.database, "tables"));
  return ids;
}

/** Nodes opened together with `row` when the user expands it (a schema shows its tables, a table its columns). */
export function expansionFor(row: TreeRow): string[] {
  if (row.kind === "schema" && row.schema !== undefined) return [row.id, nodeId.folder(row.dsId, row.schema, "tables")];
  if (row.kind === "table" && row.schema !== undefined && row.table !== undefined) return [row.id, nodeId.group(row.dsId, row.schema, row.table, "columns")];
  return [row.id];
}

/** Drops the expansion state of data sources that no longer exist. */
export function pruneExpanded(expanded: ReadonlySet<string>, liveDsIds: ReadonlySet<string>): Set<string> {
  const out = new Set<string>();
  for (const id of expanded) {
    const ds = dsIdOfNode(id);
    if (ds !== null && liveDsIds.has(ds)) out.add(id);
  }
  return out;
}
