// Fake backend used when the UI runs in a plain browser (`npm run dev`) — lets screens be built and
// checked without the Tauri app. Understands just enough SQL for the table view, console and search.
import type {
  Cell, ColumnCategory, ColumnInfo, DataSource, DataSourceInput, DbError, ExecRequest, QueryResult,
  ResultColumn, SchemaInfo, ServerInfo, TableColumns, TableDetails, TableInfo,
} from "./types";

interface MockTable { info: TableInfo; details: TableDetails; rows: Cell[][] }

const col = (name: string, columnType: string, key: ColumnInfo["key"] = "", nullable = false): Omit<ColumnInfo, "ordinal"> =>
  ({ name, dataType: columnType.replace(/[( ].*$/, ""), columnType, nullable, defaultValue: null, key, extra: name === "id" ? "auto_increment" : "", comment: "" });

function table(schema: string, name: string, cols: Omit<ColumnInfo, "ordinal">[], rows: Cell[][], extra: Partial<TableDetails> = {}, kind: "table" | "view" = "table"): MockTable {
  const columns = cols.map((c, i) => ({ ...c, ordinal: i + 1 }));
  const pk = columns.filter((c) => c.key === "PRI").map((c) => c.name);
  return {
    info: { schema, name, kind, engine: kind === "table" ? "InnoDB" : null, rowsEstimate: kind === "table" ? rows.length : null, comment: "" },
    details: { columns, indexes: pk.length ? [{ name: "PRIMARY", unique: true, columns: pk, indexType: "BTREE" }] : [], foreignKeys: [], ...extra },
    rows,
  };
}

const CITIES = ["Seoul", "Busan", "Incheon", "Daegu", "Daejeon", "Gwangju", "Suwon", "Jeju"];
const STATUSES = ["NEW", "PAID", "SHIPPED", "DELIVERED", "CANCELLED"];
const pad = (n: number) => String(n).padStart(2, "0");

const customers: Cell[][] = Array.from({ length: 1200 }, (_, i) => [
  String(i + 1), `Customer ${i + 1}`, i % 7 === 0 ? null : `user${i + 1}@example.com`, CITIES[i % CITIES.length],
  i % 11 === 0 ? "" : `010-${1000 + (i % 9000)}-${pad(i % 100)}${pad((i * 7) % 100)}`,
  `2026-${pad((i % 12) + 1)}-${pad((i % 28) + 1)} ${pad(i % 24)}:${pad(i % 60)}:00`,
]);
const products: Cell[][] = Array.from({ length: 80 }, (_, i) => [
  String(i + 1), `Product ${i + 1}`, (1000 + i * 137.25).toFixed(2), String((i * 13) % 500),
  JSON.stringify({ color: ["red", "blue", "green"][i % 3], tags: ["a", "b"], weight: i * 10 }),
  i % 5 === 0 ? null : "0x89504E470D0A1A0A",
]);
const orders: Cell[][] = Array.from({ length: 5000 }, (_, i) => [
  String(i + 1), String((i % 1200) + 1), String((i % 80) + 1), String((i % 5) + 1), ((i % 80) * 137.25 + 1000).toFixed(2),
  STATUSES[i % STATUSES.length], i % 9 === 0 ? null : `memo line 1\nline 2 for order ${i + 1}`,
  `2026-${pad((i % 12) + 1)}-${pad((i % 28) + 1)} ${pad(i % 24)}:${pad(i % 60)}:${pad(i % 60)}`,
]);

const TABLES: MockTable[] = [
  table("shop", "customers", [col("id", "bigint(20) unsigned", "PRI"), col("name", "varchar(100)"), col("email", "varchar(255)", "UNI", true), col("city", "varchar(50)", "MUL"), col("phone", "varchar(30)"), col("created_at", "datetime")], customers,
    { indexes: [{ name: "PRIMARY", unique: true, columns: ["id"], indexType: "BTREE" }, { name: "uq_email", unique: true, columns: ["email"], indexType: "BTREE" }, { name: "idx_city", unique: false, columns: ["city"], indexType: "BTREE" }] }),
  table("shop", "products", [col("id", "bigint(20) unsigned", "PRI"), col("name", "varchar(100)"), col("price", "decimal(12,2)"), col("stock", "int(11)"), col("attrs", "json", "", true), col("thumb", "blob", "", true)], products),
  table("shop", "orders", [col("id", "bigint(20) unsigned", "PRI"), col("customer_id", "bigint(20) unsigned", "MUL"), col("product_id", "bigint(20) unsigned", "MUL"), col("qty", "int(11)"), col("amount", "decimal(12,2)"), col("status", "varchar(20)", "MUL"), col("memo", "text", "", true), col("ordered_at", "datetime")], orders,
    {
      indexes: [{ name: "PRIMARY", unique: true, columns: ["id"], indexType: "BTREE" }, { name: "idx_customer", unique: false, columns: ["customer_id"], indexType: "BTREE" }, { name: "idx_status_date", unique: false, columns: ["status", "ordered_at"], indexType: "BTREE" }],
      foreignKeys: [{ name: "fk_orders_customer", columns: ["customer_id"], refSchema: "shop", refTable: "customers", refColumns: ["id"] }, { name: "fk_orders_product", columns: ["product_id"], refSchema: "shop", refTable: "products", refColumns: ["id"] }],
    }),
  table("shop", "v_order_summary", [col("status", "varchar(20)"), col("orders", "bigint(21)"), col("total", "decimal(34,2)")], STATUSES.map((s, i) => [s, "1000", (1000000 + i * 1234.5).toFixed(2)]), {}, "view"),
  table("blog", "posts", [col("id", "int(11)", "PRI"), col("title", "varchar(200)"), col("body", "longtext"), col("published", "tinyint(1)")],
    Array.from({ length: 40 }, (_, i) => [String(i + 1), `글 제목 ${i + 1}`, `본문 ${i + 1} `.repeat(40), String(i % 2)])),
];

const SCHEMAS: SchemaInfo[] = [
  { name: "blog", isSystem: false }, { name: "shop", isSystem: false },
  { name: "information_schema", isSystem: true }, { name: "mysql", isSystem: true },
];

let sources: DataSource[] = [
  { id: "mock-1", name: "local-mariadb", kind: "mariadb", host: "127.0.0.1", port: 4307, user: "root", database: "shop", readOnly: false, savePassword: true, useSsl: false },
  { id: "mock-2", name: "prod (read-only)", kind: "mysql", host: "db.example.com", port: 3306, user: "reader", database: null, readOnly: true, savePassword: false, useSsl: true },
];
const connected = new Set<string>();
const cancelled = new Set<string>();
const INFO: ServerInfo = { version: "11.4.2-MariaDB (mock)", isMariaDb: true, currentUser: "root@localhost" };

const fail = (code: DbError["code"], message: string, mysqlCode: number | null = null): never => {
  throw { code, message, mysqlCode, sqlState: mysqlCode ? "42000" : null } satisfies DbError;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function category(columnType: string): ColumnCategory {
  const t = columnType.toLowerCase();
  if (/^(tinyint|smallint|mediumint|int|bigint|decimal|float|double)/.test(t)) return "number";
  if (/^(date|time|year)/.test(t)) return "datetime";
  if (/blob|binary/.test(t)) return "binary";
  if (t === "json") return "json";
  return "text";
}

function find(schema: string, name: string): MockTable {
  return TABLES.find((t) => t.info.schema === schema && t.info.name === name) ?? fail("MYSQL", `Table '${schema}.${name}' doesn't exist`, 1146);
}

const READ = /^\s*(\(|select|show|describe|desc|explain|use|set|with|table|values)\b/i;

async function execute(req: ExecRequest): Promise<QueryResult> {
  const started = performance.now();
  if (!connected.has(req.dsId)) fail("NOT_CONNECTED", "Data source is not connected");
  const sql = req.sql.trim();
  const ds = sources.find((s) => s.id === req.dsId);
  if (ds?.readOnly && !READ.test(sql)) fail("READ_ONLY", "Data source is read-only");
  const slow = /sleep\((\d+)\)/i.exec(sql);
  for (let waited = 0, total = slow ? Number(slow[1]) * 1000 : 60 + Math.random() * 120; waited < total; waited += 50) {
    await sleep(50);
    if (cancelled.delete(req.queryId)) fail("CANCELLED", "Query execution was interrupted", 1317);
  }
  const elapsedMs = () => Math.round(performance.now() - started);
  if (/\bsyntaxerror\b/i.test(sql)) fail("MYSQL", "You have an error in your SQL syntax; check the manual that corresponds to your MariaDB server version", 1064);
  if (!READ.test(sql)) return { kind: "update", affectedRows: 1, lastInsertId: null, elapsedMs: elapsedMs() };

  const from = /\bfrom\s+(?:`([^`]+)`|(\w+))(?:\s*\.\s*(?:`([^`]+)`|(\w+)))?/i.exec(sql);
  if (!from) {
    return { kind: "rows", columns: [{ name: "result", typeName: "VARCHAR", category: "text", table: null }], rows: [["1"]], truncated: false, elapsedMs: elapsedMs() };
  }
  const second = from[3] ?? from[4];
  const t = find(second ? (from[1] ?? from[2]) : (req.schema ?? "shop"), second ?? from[1] ?? from[2]);
  if (/^\s*select\s+count\(\*\)/i.test(sql)) {
    return { kind: "rows", columns: [{ name: "COUNT(*)", typeName: "BIGINT", category: "number", table: null }], rows: [[String(t.rows.length)]], truncated: false, elapsedMs: elapsedMs() };
  }
  const columns: ResultColumn[] = t.details.columns.map((c) => ({ name: c.name, typeName: c.dataType.toUpperCase(), category: category(c.columnType), table: t.info.name }));
  let rows = t.rows;
  const like = /like\s+'%?((?:[^'\\]|\\.)*?)%?'/i.exec(sql);
  if (like) { const needle = like[1].replace(/\\(.)/g, "$1").toLowerCase(); rows = rows.filter((r) => r.some((v) => v?.toLowerCase().includes(needle))); }
  const order = /order\s+by\s+`?(\w+)`?(\s+desc)?/i.exec(sql);
  if (order) {
    const i = columns.findIndex((c) => c.name === order[1]);
    if (i >= 0) {
      const num = columns[i].category === "number";
      rows = [...rows].sort((a, b) => (a[i] === null ? -1 : b[i] === null ? 1 : num ? Number(a[i]) - Number(b[i]) : a[i]!.localeCompare(b[i]!)) * (order[2] ? -1 : 1));
    }
  }
  const limit = /limit\s+(\d+)(?:\s+offset\s+(\d+))?/i.exec(sql);
  if (limit) rows = rows.slice(Number(limit[2] ?? 0), Number(limit[2] ?? 0) + Number(limit[1]));
  const truncated = rows.length > req.maxRows;
  return { kind: "rows", columns, rows: rows.slice(0, req.maxRows), truncated, elapsedMs: elapsedMs() };
}

export async function mockInvoke(cmd: string, a: Record<string, any>): Promise<unknown> {
  if (cmd !== "db_execute") await sleep(40);
  switch (cmd) {
    case "ds_list": return sources;
    case "ds_save": {
      const { password: _password, ...ds } = a.input as DataSourceInput;
      const saved: DataSource = { ...ds, id: ds.id || `mock-${Date.now()}` };
      sources = sources.some((s) => s.id === saved.id) ? sources.map((s) => (s.id === saved.id ? saved : s)) : [...sources, saved];
      return saved;
    }
    case "ds_delete": sources = sources.filter((s) => s.id !== a.id); connected.delete(a.id); return null;
    case "ds_test": if ((a.input as DataSourceInput).host === "fail") fail("MYSQL", "Access denied for user", 1045); return INFO;
    case "db_connect": {
      const ds = sources.find((s) => s.id === a.dsId) ?? fail("OTHER", "Unknown data source");
      if (!ds.savePassword && a.password == null) fail("PASSWORD_REQUIRED", "Password required");
      connected.add(a.dsId);
      return INFO;
    }
    case "db_disconnect": connected.delete(a.dsId); return null;
    case "db_schemas": if (!connected.has(a.dsId)) fail("NOT_CONNECTED", "Data source is not connected"); return SCHEMAS;
    case "db_tables": return TABLES.filter((t) => t.info.schema === a.schema).map((t) => t.info);
    case "db_table_details": return find(a.schema, a.table).details;
    case "db_schema_columns":
      return TABLES.filter((t) => t.info.schema === a.schema).map((t): TableColumns => ({
        table: t.info.name, kind: t.info.kind, columns: t.details.columns.map((c) => ({ name: c.name, columnType: c.columnType, key: c.key })),
      }));
    case "db_ddl": {
      const t = find(a.schema, a.name);
      if (t.info.kind === "view") return `CREATE VIEW \`${a.name}\` AS\nSELECT status, COUNT(*) AS orders, SUM(amount) AS total\nFROM orders\nGROUP BY status`;
      return `CREATE TABLE \`${a.name}\` (\n${t.details.columns.map((c) => `  \`${c.name}\` ${c.columnType}${c.nullable ? "" : " NOT NULL"}${c.extra ? " " + c.extra.toUpperCase() : ""}`).join(",\n")},\n  PRIMARY KEY (\`id\`)\n) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;
    }
    case "db_execute": return execute(a.req as ExecRequest);
    case "db_cancel": cancelled.add(a.queryId); return null;
    case "db_close_session": return null;
    case "db_export_csv": return 5000;
    case "save_text_file": console.info("[mock] save_text_file", a.path, `${String(a.contents).length} chars`); return null;
    default: return fail("OTHER", `mock backend: unknown command ${cmd}`);
  }
}
