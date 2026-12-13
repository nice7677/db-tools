// CONTRACT FILE — cached database metadata shared by the tree, Go to Table, completion and the table view.
import { create } from "zustand";
import { api } from "./api/db";
import type { SchemaInfo, TableColumns, TableDetails, TableInfo } from "./api/types";

interface MetaState {
  /** key: dsId */
  schemas: Record<string, SchemaInfo[]>;
  /** key: `${dsId}/${schema}` */
  tables: Record<string, TableInfo[]>;
  /** key: `${dsId}/${schema}` */
  columns: Record<string, TableColumns[]>;
  /** key: `${dsId}/${schema}/${table}` */
  details: Record<string, TableDetails>;
}

export const useMeta = create<MetaState>(() => ({ schemas: {}, tables: {}, columns: {}, details: {} }));

export const schemaKey = (dsId: string, schema: string) => `${dsId}/${schema}`;
export const tableKey = (dsId: string, schema: string, table: string) => `${dsId}/${schema}/${table}`;

const inflight = new Map<string, Promise<unknown>>();

/** Cached load with in-flight de-duplication; `force` reloads. */
function cached<T>(slot: keyof MetaState, key: string, force: boolean, load: () => Promise<T>): Promise<T> {
  const have = (useMeta.getState()[slot] as Record<string, unknown>)[key] as T | undefined;
  if (have !== undefined && !force) return Promise.resolve(have);
  const id = `${slot}:${key}`;
  const running = inflight.get(id) as Promise<T> | undefined;
  if (running) return running;
  const p = load()
    .then((v) => {
      useMeta.setState((s) => ({ [slot]: { ...s[slot], [key]: v } }) as Partial<MetaState>);
      return v;
    })
    .finally(() => inflight.delete(id));
  inflight.set(id, p);
  return p;
}

export const ensureSchemas = (dsId: string, force = false) =>
  cached("schemas", dsId, force, () => api.schemas(dsId));
export const ensureTables = (dsId: string, schema: string, force = false) =>
  cached("tables", schemaKey(dsId, schema), force, () => api.tables(dsId, schema));
export const ensureSchemaColumns = (dsId: string, schema: string, force = false) =>
  cached("columns", schemaKey(dsId, schema), force, () => api.schemaColumns(dsId, schema));
export const ensureTableDetails = (dsId: string, schema: string, table: string, force = false) =>
  cached("details", tableKey(dsId, schema, table), force, () => api.tableDetails(dsId, schema, table));

/** Drop cached metadata of a data source (optionally only one schema) so the next `ensure*` reloads it. */
export function invalidateMeta(dsId: string, schema?: string) {
  const prefix = schema === undefined ? `${dsId}/` : `${dsId}/${schema}`;
  const hit = (k: string) => (schema === undefined ? k === dsId || k.startsWith(prefix) : k === prefix || k.startsWith(`${prefix}/`));
  const drop = <T,>(m: Record<string, T>) => Object.fromEntries(Object.entries(m).filter(([k]) => !hit(k)));
  useMeta.setState((s) => ({
    schemas: schema === undefined ? drop(s.schemas) : s.schemas,
    tables: drop(s.tables), columns: drop(s.columns), details: drop(s.details),
  }));
}
