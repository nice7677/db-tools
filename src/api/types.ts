// CONTRACT FILE — shared by the Rust backend (serde camelCase) and every frontend feature.
// Do not change shapes here without updating src-tauri and src/api/mock.ts together.

export type DbKind = "mysql" | "mariadb";

export interface DataSource {
  id: string;
  name: string;
  kind: DbKind;
  host: string;
  port: number;
  user: string;
  /** default schema to select after connecting; null = none */
  database: string | null;
  /** backend rejects every statement that is not read-only */
  readOnly: boolean;
  /** keep the password in the OS keychain; false = ask on connect, keep in memory only */
  savePassword: boolean;
  /** require TLS (certificate is not verified) */
  useSsl: boolean;
}

/** `id === ""` creates a data source. `password === null` keeps the stored password. */
export interface DataSourceInput extends DataSource {
  password: string | null;
}

export interface ServerInfo {
  /** e.g. "11.4.2-MariaDB-ubu2404" or "8.4.3" */
  version: string;
  isMariaDb: boolean;
  /** e.g. "root@172.17.0.1" */
  currentUser: string;
}

export interface SchemaInfo {
  name: string;
  /** information_schema, mysql, performance_schema, sys */
  isSystem: boolean;
}

export type TableKind = "table" | "view";

export interface TableInfo {
  schema: string;
  name: string;
  kind: TableKind;
  engine: string | null;
  /** information_schema estimate; null for views */
  rowsEstimate: number | null;
  comment: string;
}

export interface ColumnInfo {
  name: string;
  /** 1-based position */
  ordinal: number;
  /** e.g. "varchar" */
  dataType: string;
  /** e.g. "varchar(255)", "bigint(20) unsigned" */
  columnType: string;
  nullable: boolean;
  defaultValue: string | null;
  key: "PRI" | "UNI" | "MUL" | "";
  /** e.g. "auto_increment" */
  extra: string;
  comment: string;
}

export interface IndexInfo {
  name: string;
  unique: boolean;
  columns: string[];
  /** e.g. "BTREE", "FULLTEXT" */
  indexType: string;
}

export interface ForeignKeyInfo {
  name: string;
  columns: string[];
  refSchema: string;
  refTable: string;
  refColumns: string[];
}

export interface TableDetails {
  columns: ColumnInfo[];
  indexes: IndexInfo[];
  foreignKeys: ForeignKeyInfo[];
}

/** Every table and view of a schema with its columns (one query) — for completion and Go to Table. */
export interface TableColumns {
  table: string;
  kind: TableKind;
  columns: { name: string; columnType: string; key: string }[];
}

export type ColumnCategory = "number" | "text" | "datetime" | "binary" | "json" | "other";

export interface ResultColumn {
  /** column label as returned by the server (alias if any) */
  name: string;
  /** server type, upper case, e.g. "BIGINT UNSIGNED", "VARCHAR", "DATETIME", "BLOB" */
  typeName: string;
  category: ColumnCategory;
  /** source table when the server reports one */
  table: string | null;
}

/** A cell is always text or SQL NULL. Binary values arrive as `0x` + upper-case hex. */
export type Cell = string | null;

export interface RowsResult {
  kind: "rows";
  columns: ResultColumn[];
  rows: Cell[][];
  /** the statement produced more than `maxRows` rows; only the first `maxRows` are here */
  truncated: boolean;
  elapsedMs: number;
}

export interface UpdateResult {
  kind: "update";
  affectedRows: number;
  lastInsertId: number | null;
  elapsedMs: number;
}

export type QueryResult = RowsResult | UpdateResult;

export interface ExecRequest {
  dsId: string;
  /** a console's dedicated server session (keeps USE, @variables, temp tables); null = borrow from the pool */
  sessionId: string | null;
  /** schema to make current before running; null = leave as is */
  schema: string | null;
  /** exactly one statement, without a trailing delimiter */
  sql: string;
  /** rows to return at most (the backend stops reading after this) */
  maxRows: number;
  /** caller-chosen id, pass it to `api.cancel` to stop the statement */
  queryId: string;
}

export type DbErrorCode = "PASSWORD_REQUIRED" | "NOT_CONNECTED" | "READ_ONLY" | "CANCELLED" | "MYSQL" | "IO" | "OTHER";

/** Every rejected `api.*` call carries this shape (see `asDbError`). */
export interface DbError {
  code: DbErrorCode;
  message: string;
  /** server error number (e.g. 1064) when code is "MYSQL" */
  mysqlCode: number | null;
  sqlState: string | null;
}
