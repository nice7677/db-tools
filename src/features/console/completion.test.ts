import { describe, expect, it } from "vitest";
import type { TableColumns } from "../../api/types";
import { complete, extractTableRefs, type CompletionSource } from "./completion";

const t = (table: string, cols: string[], kind: "table" | "view" = "table"): TableColumns =>
  ({ table, kind, columns: cols.map((name) => ({ name, columnType: name === "id" ? "bigint(20) unsigned" : "varchar(50)", key: name === "id" ? "PRI" : "" })) });

const META: Record<string, TableColumns[]> = {
  shop: [t("customers", ["id", "name", "email", "city"]), t("orders", ["id", "customer_id", "status", "amount"]), t("order items", ["id", "sku"]), t("v_order_summary", ["status", "total"], "view")],
  blog: [t("posts", ["id", "title", "body"])],
};
const src: CompletionSource = { schema: "shop", schemas: ["blog", "shop", "mysql"], tablesOf: (s) => META[s] };

/** `|` marks the caret. */
function at(sql: string, source = src) {
  const offset = sql.indexOf("|");
  const text = sql.replace("|", "");
  const r = complete(text, offset, source);
  const labels = (kind?: string) => r.suggestions.filter((s) => !kind || s.kind === kind).map((s) => s.label);
  return { ...r, labels, word: text.slice(r.from, offset) };
}

describe("extractTableRefs", () => {
  it("finds tables and aliases", () => {
    expect(extractTableRefs("SELECT * FROM orders o JOIN shop.customers AS c ON c.id = o.customer_id LEFT JOIN `order items` USING (id)")).toEqual([
      { schema: null, table: "orders", alias: "o" },
      { schema: "shop", table: "customers", alias: "c" },
      { schema: null, table: "order items", alias: null },
    ]);
    expect(extractTableRefs("select a.x from t1 a, `my db`.`t``2` b where a.id = b.id")).toEqual([
      { schema: null, table: "t1", alias: "a" },
      { schema: "my db", table: "t`2", alias: "b" },
    ]);
    // a keyword after the table is not an alias; sub-queries contribute their own tables
    expect(extractTableRefs("SELECT * FROM orders WHERE id IN (SELECT customer_id FROM customers c)")).toEqual([
      { schema: null, table: "orders", alias: null },
      { schema: null, table: "customers", alias: "c" },
    ]);
    expect(extractTableRefs("UPDATE orders o SET o.status = 'X'")).toEqual([{ schema: null, table: "orders", alias: "o" }]);
    expect(extractTableRefs("SELECT 'FROM fake f' FROM (SELECT 1) x")).toEqual([]);
    expect(extractTableRefs("SELECT 1")).toEqual([]);
  });
});

describe("complete", () => {
  it("aliasResolvesToTable", () => {
    const r = at("SELECT o.| FROM orders o JOIN customers c ON c.id = o.customer_id");
    expect(r.labels()).toEqual(["id", "customer_id", "status", "amount"]);
    expect(at("SELECT c.na| FROM orders o JOIN customers c ON c.id = o.customer_id").labels()).toEqual(["id", "name", "email", "city"]);
    expect(at("SELECT C.| FROM customers AS c").labels()).toEqual(["id", "name", "email", "city"]);
    // an alias hides the table of the same statement only by its own name
    expect(at("SELECT * FROM orders o WHERE o.st|").word).toBe("st");
    // the alias itself is offered where a column could go
    const general = at("SELECT | FROM orders o");
    expect(general.suggestions.find((s) => s.label === "o")).toMatchObject({ kind: "table", detail: "alias of orders" });
  });

  it("afterDotSuggestsColumns", () => {
    expect(at("SELECT * FROM orders WHERE orders.|").labels()).toEqual(["id", "customer_id", "status", "amount"]);
    expect(at("SELECT customers.| ").labels()).toEqual(["id", "name", "email", "city"]); // before a FROM clause exists
    expect(at("SELECT * FROM `order items` i WHERE i.|").labels()).toEqual(["id", "sku"]);
    expect(at("SELECT * FROM `order items` WHERE `order items`.|").labels()).toEqual(["id", "sku"]);
    // schema. → its tables; schema.table. → columns
    expect(at("SELECT * FROM blog.|").labels()).toEqual(["posts"]);
    expect(at("SELECT blog.posts.| FROM blog.posts").labels()).toEqual(["id", "title", "body"]);
    expect(at("SELECT p.ti| FROM blog.posts p").labels()).toEqual(["id", "title", "body"]);
    // unknown qualifier, number, or closing parenthesis: nothing
    expect(at("SELECT zzz.|").labels()).toEqual([]);
    expect(at("SELECT 1.|").labels()).toEqual([]);
    expect(at("SELECT (a).|").labels()).toEqual([]);
  });

  it("suggests tables after FROM / JOIN and in a FROM list", () => {
    const r = at("SELECT * FROM |");
    expect(r.labels("table")).toEqual(["customers", "orders", "order items"]);
    expect(r.labels("view")).toEqual(["v_order_summary"]);
    expect(r.labels("schema")).toEqual(["blog", "shop", "mysql"]);
    expect(r.labels("column")).toEqual([]);
    expect(at("SELECT * FROM orders o JOIN cu|").labels("table")).toContain("customers");
    expect(at("SELECT * FROM orders o, |").labels("column")).toEqual([]);
    expect(at("SELECT * FROM orders o, |").labels("table")).toContain("customers");
    expect(at("USE |").labels()).toEqual(["blog", "shop", "mysql"]);
  });

  it("ranks columns of the referenced tables first in a general position", () => {
    const r = at("SELECT * FROM orders WHERE st|");
    expect(r.word).toBe("st");
    const col = r.suggestions.find((s) => s.label === "status" && s.kind === "column")!;
    const kw = r.suggestions.find((s) => s.kind === "keyword")!;
    const tbl = r.suggestions.find((s) => s.label === "customers")!;
    expect(col.rank).toBeLessThan(tbl.rank);
    expect(tbl.rank).toBeLessThan(kw.rank);
    expect(r.labels("function")).toContain("COUNT");
    // two tables: the owning table is shown next to each column
    const two = at("SELECT | FROM orders o JOIN customers c ON 1");
    expect(two.suggestions.find((s) => s.label === "email")?.detail).toBe("customers · varchar(50)");
  });

  it("uses the statement at the caret only", () => {
    const r = at("SELECT * FROM customers;\nSELECT | FROM orders;\nSELECT * FROM blog.posts");
    expect(r.labels("column")).toEqual(["id", "customer_id", "status", "amount"]);
    // right after a delimiter a new statement starts: no columns from the previous one
    const fresh = at("SELECT * FROM blog.posts; |");
    expect(fresh.labels("column").includes("title")).toBe(false);
    expect(fresh.labels("keyword")).toContain("SELECT");
  });

  it("stays quiet inside strings, comments and numbers", () => {
    expect(at("SELECT * FROM orders WHERE status = 'NE|").labels()).toEqual([]);
    expect(at("SELECT * FROM orders -- pick st|").labels()).toEqual([]);
    expect(at("SELECT * FROM orders /* st|").labels()).toEqual([]);
    expect(at("SELECT * FROM orders # st|").labels()).toEqual([]);
    expect(at("SELECT * FROM orders LIMIT 10|").labels()).toEqual([]);
    expect(at("SELECT * FROM orders /* done */ WHERE |").labels("column")).toContain("status");
    expect(at("SELECT 'x' AS a, |  FROM orders").labels("column")).toContain("status");
  });

  it("handles a word started with a backtick", () => {
    const r = at("SELECT * FROM `ord|");
    expect(r.quoted).toBe(true);
    expect(r.word).toBe("`ord");
    expect(r.labels("table")).toContain("order items");
    expect(at("SELECT `id`|").labels()).toEqual([]);
  });

  it("reports schemas whose metadata is not loaded", () => {
    const cold: CompletionSource = { schema: "shop", schemas: ["shop", "blog"], tablesOf: () => undefined };
    expect(at("SELECT * FROM |", cold).missing).toEqual(["shop"]);
    expect(at("SELECT * FROM blog.|", cold).missing).toContain("blog");
    expect(at("SELECT * FROM |", { ...cold, schema: null }).missing).toEqual([]);
  });
});
