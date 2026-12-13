import { describe, expect, it } from "vitest";
import type { TableColumns } from "../../api/types";
import { collectItems, GotoItem, matchName, SCORE, searchItems, wordStarts } from "./match";

const table = (name: string, schema = "shop", dsName = "local", kind: "table" | "view" = "table"): GotoItem =>
  ({ kind, name, table: name, tableKind: kind, schema, dsId: dsName, dsName });
const column = (name: string, tableName: string, schema = "shop", dsName = "local"): GotoItem =>
  ({ kind: "column", name, table: tableName, tableKind: "table", schema, dsId: dsName, dsName, columnType: "int" });
const names = (items: readonly GotoItem[], q: string) => searchItems(items, q).hits.map((h) => (h.item.kind === "column" ? `${h.item.table}.${h.item.name}` : h.item.name));

describe("matchesSubstring", () => {
  it("matches anywhere in the name, ignoring case", () => {
    expect(matchName("item", "order_items")).toEqual({ score: SCORE.wordStart, ranges: [[6, 10]] });
    expect(matchName("DER_IT", "order_items")).toEqual({ score: SCORE.inside, ranges: [[2, 8]] });
    expect(matchName("rder", "Orders")?.score).toBe(SCORE.inside);
  });
  it("distinguishes exact, prefix and inner matches", () => {
    expect(matchName("orders", "orders")).toEqual({ score: SCORE.exact, ranges: [[0, 6]] });
    expect(matchName("ord", "orders")).toEqual({ score: SCORE.prefix, ranges: [[0, 3]] });
    expect(matchName("ers", "orders")?.score).toBe(SCORE.inside);
  });
  it("returns null when nothing matches", () => {
    expect(matchName("xyz", "orders")).toBeNull();
    expect(matchName("orderss", "orders")).toBeNull();
  });
  it("matches everything for an empty query", () => {
    expect(matchName("  ", "orders")).toEqual({ score: 0, ranges: [] });
  });
  it("works for non-ASCII names", () => {
    expect(matchName("주문", "주문_상품")?.score).toBe(SCORE.prefix);
    expect(matchName("상품", "주문_상품")).toEqual({ score: SCORE.wordStart, ranges: [[3, 5]] });
  });
});

describe("matchesUnderscoreInitials", () => {
  it("matches consecutive word prefixes: ordit → order_items", () => {
    expect(matchName("ordit", "order_items")).toEqual({ score: SCORE.initials, ranges: [[0, 3], [6, 8]] });
    expect(matchName("oi", "order_items")).toEqual({ score: SCORE.initials, ranges: [[0, 1], [6, 7]] });
    expect(matchName("cid", "customer_id")).toEqual({ score: SCORE.initials, ranges: [[0, 1], [9, 11]] });
  });
  it("matches camel humps", () => {
    expect(wordStarts("orderItemsID")).toEqual([0, 5, 10]);
    expect(matchName("orit", "orderItems")).toEqual({ score: SCORE.initials, ranges: [[0, 2], [5, 7]] });
  });
  it("ignores separators typed in the query", () => {
    expect(matchName("ord_it", "order_items")?.score).toBe(SCORE.initials);
    expect(matchName("ord it", "order_items")?.score).toBe(SCORE.initials);
  });
  it("backs off a greedy prefix when the rest would not match", () => {
    // greedy "ss" on the first word leaves "t" unmatched; "s" + "st" works
    expect(matchName("sst", "ss_status")).toEqual({ score: SCORE.initials, ranges: [[0, 1], [3, 5]] });
  });
  it("may skip words, ranked lower", () => {
    expect(matchName("oid", "order_items_id")).toEqual({ score: SCORE.initialsSkipping, ranges: [[0, 1], [12, 14]] });
    expect(matchName("itid", "order_items_id")?.score).toBe(SCORE.initialsSkipping);
  });
  it("does not match letters in the wrong order or mid-word letters", () => {
    expect(matchName("itord", "order_items")).toBeNull();
    expect(matchName("oe", "order_items")).toBeNull();
    expect(matchName("ordx", "order_items")).toBeNull();
  });
});

describe("ranksPrefixFirst", () => {
  const items = [table("reorders"), table("order_items"), table("orders"), table("preorder_log"), table("customer_orders"), column("order_id", "payments"), column("id", "orders")];

  it("orders exact, prefix, word start, inside", () => {
    expect(names(items, "orders")).toEqual(["orders", "customer_orders", "reorders"]);
    expect(names(items, "ord")).toEqual(["orders", "order_items", "customer_orders", "payments.order_id", "reorders", "preorder_log"]);
  });
  it("puts shorter names first among equal matches and tables before columns", () => {
    expect(names([table("order_items"), table("orders"), column("orders", "x")], "or")).toEqual(["orders", "order_items", "x.orders"]);
  });
  it("ranks an abbreviation below a real prefix but above an inner match", () => {
    expect(names([table("fooordit"), table("order_items"), table("ordit_log")], "ordit")).toEqual(["ordit_log", "order_items", "fooordit"]);
  });
  it("lists only tables and views, by name, for an empty query", () => {
    expect(names([...items, table("v_summary", "shop", "local", "view")], "")).toEqual(["customer_orders", "order_items", "orders", "preorder_log", "reorders", "v_summary"]);
  });
  it("supports qualifier.name", () => {
    const all = [table("orders", "shop"), table("orders", "blog"), column("customer_id", "orders"), column("customer_id", "payments"), column("id", "orders")];
    expect(searchItems(all, "blog.ord").hits.map((h) => h.item.schema)).toEqual(["blog"]);
    expect(names(all, "orders.cust")).toEqual(["orders.customer_id"]);
    expect(names(all, "orders.")).toEqual(["orders.id", "orders.customer_id"]);
  });
  it("still finds a name that itself contains a dot", () => {
    expect(names([table("v1.2_export"), table("orders")], "v1.2")).toEqual(["v1.2_export"]);
  });
  it("caps the result and reports the total", () => {
    const many = Array.from({ length: 250 }, (_, i) => table(`t_${i}`));
    const r = searchItems(many, "t_", 100);
    expect(r.hits).toHaveLength(100);
    expect(r.total).toBe(250);
  });
});

describe("collectItems", () => {
  const cols: TableColumns[] = [
    { table: "orders", kind: "table", columns: [{ name: "id", columnType: "bigint", key: "PRI" }, { name: "status", columnType: "varchar(20)", key: "" }] },
    { table: "v_summary", kind: "view", columns: [{ name: "total", columnType: "decimal(34,2)", key: "" }] },
  ];
  it("takes tables, views and columns of connected data sources, skipping system schemas", () => {
    const items = collectItems(
      [{ id: "a", name: "local" }, { id: "b", name: "prod" }], new Set(["a"]),
      { a: [{ name: "shop", isSystem: false }, { name: "mysql", isSystem: true }], b: [{ name: "shop", isSystem: false }] },
      { "a/shop": cols, "a/mysql": cols, "b/shop": cols },
    );
    expect(items.map((i) => `${i.dsName}:${i.schema}:${i.kind}:${i.kind === "column" ? `${i.table}.` : ""}${i.name}`)).toEqual([
      "local:shop:table:orders", "local:shop:column:orders.id", "local:shop:column:orders.status",
      "local:shop:view:v_summary", "local:shop:column:v_summary.total",
    ]);
    expect(items[4]).toMatchObject({ tableKind: "view", columnType: "decimal(34,2)" });
  });
});
