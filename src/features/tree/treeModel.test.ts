import { describe, expect, it } from "vitest";
import type { DataSource, SchemaInfo, TableDetails, TableInfo } from "../../api/types";
import { qualifiedName, quoteIdent, selectAllFrom } from "./names";
import {
  columnRole, connectExpansion, dsIdOfNode, expansionFor, flattenVisibleRows, foreignKeyHint, indexHint, matchRange, nextSpeedMatch, nodeId,
  parentIndex, pruneExpanded, rowsHint, sortSchemas, speedSearchMatches, TreeInput, TreeRow,
} from "./treeModel";

const ds = (id: string, name: string, extra: Partial<DataSource> = {}): DataSource =>
  ({ id, name, kind: "mariadb", host: "127.0.0.1", port: 3306, user: "root", database: null, readOnly: false, savePassword: true, useSsl: false, ...extra });
const tbl = (schema: string, name: string, kind: "table" | "view" = "table", rows: number | null = 10): TableInfo =>
  ({ schema, name, kind, engine: kind === "table" ? "InnoDB" : null, rowsEstimate: kind === "table" ? rows : null, comment: "" });
const colInfo = (name: string, ordinal: number, columnType: string, key: "PRI" | "UNI" | "MUL" | "" = "") =>
  ({ name, ordinal, dataType: columnType.replace(/\(.*/, ""), columnType, nullable: false, defaultValue: null, key, extra: "", comment: "" });

const SCHEMAS: SchemaInfo[] = [
  { name: "information_schema", isSystem: true }, { name: "shop", isSystem: false },
  { name: "mysql", isSystem: true }, { name: "blog", isSystem: false },
];
const ORDERS: TableDetails = {
  columns: [colInfo("customer_id", 2, "bigint(20) unsigned", "MUL"), colInfo("id", 1, "bigint(20) unsigned", "PRI"), colInfo("status", 3, "varchar(20)", "MUL"), colInfo("memo", 4, "text")],
  indexes: [{ name: "PRIMARY", unique: true, columns: ["id"], indexType: "BTREE" }, { name: "idx_status", unique: false, columns: ["status"], indexType: "BTREE" }],
  foreignKeys: [{ name: "fk_orders_customer", columns: ["customer_id"], refSchema: "shop", refTable: "customers", refColumns: ["id"] }],
};

function input(expanded: string[], over: Partial<TreeInput> = {}): TreeInput {
  return {
    dataSources: [ds("a", "local", { database: "shop" }), ds("b", "prod", { readOnly: true })],
    connections: { a: { status: "connected" } },
    schemas: { a: SCHEMAS },
    tables: { "a/shop": [tbl("shop", "orders", "table", 5000), tbl("shop", "v_summary", "view"), tbl("shop", "customers", "table", 1)] },
    details: { "a/shop/orders": ORDERS },
    expanded: new Set(expanded),
    ...over,
  };
}
const brief = (rows: TreeRow[]) => rows.map((r) => `${"  ".repeat(r.depth)}${r.kind}:${r.label}${r.hint ? ` [${r.hint}]` : ""}`);

describe("flattenVisibleRows", () => {
  it("shows only data sources when nothing is expanded", () => {
    const rows = flattenVisibleRows(input([]));
    expect(brief(rows)).toEqual(["ds:local", "ds:prod"]);
    expect(rows[0]).toMatchObject({ expandable: true, expanded: false, conn: "connected", readOnly: false });
    expect(rows[1]).toMatchObject({ conn: undefined, readOnly: true });
  });

  it("lists schemas of an expanded, connected data source", () => {
    expect(brief(flattenVisibleRows(input([nodeId.ds("a")])))).toEqual([
      "ds:local", "  schema:blog", "  schema:shop", "  schema:information_schema", "  schema:mysql", "ds:prod",
    ]);
  });

  it("keeps a disconnected data source collapsed even if it is remembered as expanded", () => {
    const rows = flattenVisibleRows(input([nodeId.ds("b"), nodeId.schema("b", "shop")], { schemas: { a: SCHEMAS, b: SCHEMAS } }));
    expect(brief(rows)).toEqual(["ds:local", "ds:prod"]);
    expect(rows[1].expanded).toBe(false);
    for (const status of ["connecting", "error"] as const) {
      const r = flattenVisibleRows(input([nodeId.ds("b")], { connections: { b: { status } }, schemas: { b: SCHEMAS } }));
      expect(brief(r)).toEqual(["ds:local", "ds:prod"]);
      expect(r[1].conn).toBe(status);
    }
  });

  it("puts tables and views in folders with counts, sorted by name, with estimated rows", () => {
    const rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables"), nodeId.folder("a", "shop", "views")]));
    expect(brief(rows)).toEqual([
      "ds:local", "  schema:blog", "  schema:shop",
      "    folder:tables [2]", "      table:customers [~1 row]", "      table:orders [~5,000 rows]",
      "    folder:views [1]", "      table:v_summary",
      "  schema:information_schema", "  schema:mysql", "ds:prod",
    ]);
    expect(rows.find((r) => r.label === "v_summary")).toMatchObject({ kind: "table", tableKind: "view", schema: "shop", table: "v_summary" });
  });

  it("shows columns, indexes and foreign keys of an expanded table", () => {
    const open = [nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables"), nodeId.table("a", "shop", "orders"),
      nodeId.group("a", "shop", "orders", "columns"), nodeId.group("a", "shop", "orders", "indexes"), nodeId.group("a", "shop", "orders", "foreignKeys")];
    const rows = flattenVisibleRows(input(open));
    const from = rows.findIndex((r) => r.label === "orders");
    expect(brief(rows.slice(from, from + 11))).toEqual([
      "      table:orders [~5,000 rows]",
      "        group:columns [4]",
      "          column:id [bigint(20) unsigned]", "          column:customer_id [bigint(20) unsigned]", "          column:status [varchar(20)]", "          column:memo [text]",
      "        group:indexes [2]",
      "          index:PRIMARY [(id) UNIQUE]", "          index:idx_status [(status)]",
      "        group:foreign keys [1]",
      "          fk:fk_orders_customer [(customer_id) → customers (id)]",
    ]);
    expect(rows.filter((r) => r.kind === "column").map((r) => r.columnRole)).toEqual(["pk", "fk", "index", "plain"]);
  });

  it("leaves out empty index / foreign key groups", () => {
    const details: TableDetails = { columns: [colInfo("a", 1, "int")], indexes: [], foreignKeys: [] };
    const open = [nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "views"), nodeId.table("a", "shop", "v_summary")];
    const rows = flattenVisibleRows(input(open, { details: { "a/shop/v_summary": details } }));
    expect(brief(rows).filter((l) => l.includes("group:"))).toEqual(["        group:columns [1]"]);
  });

  it("emits one loading row (with what to load) for children that are not cached", () => {
    let rows = flattenVisibleRows(input([nodeId.ds("a")], { schemas: {} }));
    expect(brief(rows)).toEqual(["ds:local", "  loading:Loading…", "ds:prod"]);
    expect(rows[1].load).toEqual({ type: "schemas", dsId: "a" });

    rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "blog")]));
    expect(rows[2]).toMatchObject({ kind: "loading", depth: 2, parentId: nodeId.schema("a", "blog"), load: { type: "tables", dsId: "a", schema: "blog" } });

    rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables"), nodeId.table("a", "shop", "customers")]));
    expect(rows.find((r) => r.kind === "loading")).toMatchObject({ depth: 4, load: { type: "details", dsId: "a", schema: "shop", table: "customers" } });
  });

  it("shows the failure instead of loading again", () => {
    const rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "blog")], { errors: { [nodeId.schema("a", "blog")]: "Access denied" } }));
    expect(rows[2]).toMatchObject({ kind: "error", label: "Access denied", load: { type: "tables", dsId: "a", schema: "blog" } });
    expect(rows.some((r) => r.kind === "loading")).toBe(false);
  });

  it("marks empty schemas and empty servers", () => {
    expect(brief(flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "blog")], { tables: { "a/blog": [] } }))).slice(0, 3))
      .toEqual(["ds:local", "  schema:blog", "    empty:No tables"]);
    expect(brief(flattenVisibleRows(input([nodeId.ds("a")], { schemas: { a: [] } })))).toEqual(["ds:local", "  empty:No schemas", "ds:prod"]);
  });

  it("gives every row a unique id, also for names that need quoting", () => {
    const odd = ["we`ird", "a.b", "a/b", "한글 테이블", "select", "a b"];
    const oddDetails: TableDetails = { columns: odd.map((n, i) => colInfo(n, i + 1, "int")), indexes: [], foreignKeys: [] };
    const tables = odd.map((n) => tbl("my.db", n));
    const open = [nodeId.ds("a"), nodeId.schema("a", "my.db"), nodeId.folder("a", "my.db", "tables"), ...odd.flatMap((n) => [nodeId.table("a", "my.db", n), nodeId.group("a", "my.db", n, "columns")])];
    const rows = flattenVisibleRows({
      dataSources: [ds("a", "local")], connections: { a: { status: "connected" } }, schemas: { a: [{ name: "my.db", isSystem: false }, { name: "my", isSystem: false }] },
      tables: { "a/my.db": tables }, details: Object.fromEntries(odd.map((n) => [`a/my.db/${n}`, oddDetails])), expanded: new Set(open),
    });
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows.filter((r) => r.kind === "table").map((r) => r.label).sort()).toEqual([...odd].sort());
    expect(rows.filter((r) => r.kind === "column")).toHaveLength(odd.length * odd.length);
  });
});

describe("systemSchemasSortLast", () => {
  it("orders user schemas by name, then system schemas by name", () => {
    expect(sortSchemas(SCHEMAS).map((s) => s.name)).toEqual(["blog", "shop", "information_schema", "mysql"]);
  });
  it("ignores case and does not change the input", () => {
    const list: SchemaInfo[] = [{ name: "sys", isSystem: true }, { name: "Zeta", isSystem: false }, { name: "alpha", isSystem: false }];
    expect(sortSchemas(list).map((s) => s.name)).toEqual(["alpha", "Zeta", "sys"]);
    expect(list[0].name).toBe("sys");
  });
});

describe("speedSearchMatches", () => {
  const open = [nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables")];
  const rows = flattenVisibleRows(input(open));
  const labels = (idx: number[]) => idx.map((i) => rows[i].label);

  it("finds visible rows containing the text, ignoring case", () => {
    expect(labels(speedSearchMatches(rows, "ORD"))).toEqual(["orders"]);
    expect(labels(speedSearchMatches(rows, "s"))).toEqual(["shop", "tables", "customers", "orders", "views", "information_schema", "mysql"]);
  });
  it("matches nothing for an empty query or unknown text", () => {
    expect(speedSearchMatches(rows, "")).toEqual([]);
    expect(speedSearchMatches(rows, "zzz")).toEqual([]);
  });
  it("never matches placeholder rows", () => {
    const loading = flattenVisibleRows(input([nodeId.ds("a")], { schemas: {} }));
    expect(speedSearchMatches(loading, "load")).toEqual([]);
  });
  it("reports where the match is for highlighting", () => {
    expect(matchRange("order_items", "ITEM")).toEqual([6, 10]);
    expect(matchRange("orders", "x")).toBeNull();
    expect(matchRange("orders", "")).toBeNull();
  });
  it("walks matches from the current row and wraps", () => {
    const m = [2, 5, 9];
    expect(nextSpeedMatch(m, 5, 1, true)).toBe(5);
    expect(nextSpeedMatch(m, 5, 1, false)).toBe(9);
    expect(nextSpeedMatch(m, 9, 1, false)).toBe(2);
    expect(nextSpeedMatch(m, 5, -1, false)).toBe(2);
    expect(nextSpeedMatch(m, 2, -1, false)).toBe(9);
    expect(nextSpeedMatch(m, -1, 1, true)).toBe(2);
    expect(nextSpeedMatch([], 0, 1, true)).toBe(-1);
  });
});

describe("tree helpers", () => {
  it("finds the parent row", () => {
    const rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables")]));
    const orders = rows.findIndex((r) => r.label === "orders");
    expect(rows[parentIndex(rows, orders)].label).toBe("tables");
    expect(parentIndex(rows, 0)).toBe(-1);
  });
  it("expands the default schema and its tables on connect", () => {
    expect(connectExpansion({ id: "a", database: "shop" })).toEqual([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables")]);
    expect(connectExpansion({ id: "a", database: null })).toEqual([nodeId.ds("a")]);
  });
  it("opens a schema with its tables and a table with its columns", () => {
    const rows = flattenVisibleRows(input([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.folder("a", "shop", "tables")]));
    expect(expansionFor(rows.find((r) => r.label === "blog")!)).toEqual([nodeId.schema("a", "blog"), nodeId.folder("a", "blog", "tables")]);
    expect(expansionFor(rows.find((r) => r.label === "orders")!)).toEqual([nodeId.table("a", "shop", "orders"), nodeId.group("a", "shop", "orders", "columns")]);
    expect(expansionFor(rows[0])).toEqual([nodeId.ds("a")]);
  });
  it("forgets the expansion state of removed data sources", () => {
    const kept = pruneExpanded(new Set([nodeId.ds("a"), nodeId.schema("a", "shop"), nodeId.ds("gone"), nodeId.table("gone", "s", "t")]), new Set(["a"]));
    expect([...kept]).toEqual([nodeId.ds("a"), nodeId.schema("a", "shop")]);
    expect(dsIdOfNode(nodeId.table("a", "s", "t"))).toBe("a");
    expect(dsIdOfNode(nodeId.placeholder("loading", nodeId.ds("a")))).toBeNull();
  });
  it("formats hints", () => {
    expect(rowsHint(null)).toBeUndefined();
    expect(rowsHint(0)).toBe("~0 rows");
    expect(rowsHint(1234567)).toBe("~1,234,567 rows");
    expect(indexHint({ name: "ft", unique: false, columns: ["title", "body"], indexType: "FULLTEXT" })).toBe("(title, body) FULLTEXT");
    expect(foreignKeyHint({ name: "fk", columns: ["a"], refSchema: "other", refTable: "t", refColumns: ["id"] }, "shop")).toBe("(a) → other.t (id)");
    expect(columnRole(colInfo("x", 1, "int"), { columns: [], indexes: [{ name: "i", unique: false, columns: ["x"], indexType: "BTREE" }], foreignKeys: [] })).toBe("index");
  });
});

describe("names", () => {
  it("quotes identifiers with backticks and doubles embedded backticks", () => {
    expect(quoteIdent("orders")).toBe("`orders`");
    expect(quoteIdent("we`ird")).toBe("`we``ird`");
    expect(quoteIdent("한글 테이블")).toBe("`한글 테이블`");
    expect(qualifiedName("my.db", "select")).toBe("`my.db`.`select`");
    expect(selectAllFrom("order items")).toBe("SELECT * FROM `order items`");
  });
});
