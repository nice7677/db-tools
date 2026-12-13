import { describe, expect, it } from "vitest";
import type { TableColumns } from "../../api/types";
import { isReadOnlyStatement } from "../../lib/sql/classify";
import { buildSearchQuery } from "../../lib/sql/page";
import { splitStatements } from "../../lib/sql/split";
import { planSearch, runPool, searchableColumns, SEARCH_CONCURRENCY } from "./plan";

const cols = [
  { name: "id", columnType: "bigint(20) unsigned" },
  { name: "name", columnType: "varchar(100)" },
  { name: "price", columnType: "decimal(12,2)" },
  { name: "attrs", columnType: "json" },
  { name: "thumb", columnType: "blob" },
  { name: "hash", columnType: "varbinary(32)" },
  { name: "created_at", columnType: "datetime" },
  { name: "kind", columnType: "enum('a','b')" },
  { name: "token", columnType: "uuid" },
];

describe("search plan", () => {
  it("skipsBinaryColumns", () => {
    const names = (text: string) => searchableColumns(cols, text).map((c) => c.name);
    for (const text of ["Seoul", "42", "2026-01-01", "0x89"]) {
      expect(names(text)).not.toContain("thumb");
      expect(names(text)).not.toContain("hash");
    }
    // plain text: character-like columns only
    expect(names("Seoul")).toEqual(["name", "attrs", "kind", "token"]);
    expect(searchableColumns(cols, "Seoul").find((c) => c.name === "name")).toEqual({ name: "name", text: true });
    expect(searchableColumns(cols, "Seoul").find((c) => c.name === "attrs")).toEqual({ name: "attrs", text: false });
    expect(searchableColumns([{ name: "b", columnType: "longblob" }], "x")).toEqual([]);
  });

  it("numericTextIncludesNumberColumns", () => {
    const found = searchableColumns(cols, "42");
    expect(found.map((c) => c.name)).toEqual(["id", "name", "price", "attrs", "created_at", "kind", "token"]);
    expect(found.find((c) => c.name === "id")).toEqual({ name: "id", text: false, numeric: true });
    expect(searchableColumns(cols, " 12.5 ").map((c) => c.name)).toContain("price");
    expect(searchableColumns(cols, "12abc").map((c) => c.name)).not.toContain("price");
    // a date fragment reaches date columns but not number columns
    const date = searchableColumns(cols, "2026-01").map((c) => c.name);
    expect(date).toContain("created_at");
    expect(date).not.toContain("id");
  });

  it("plans the selected tables and leaves views out by default", () => {
    const tables: TableColumns[] = [
      { table: "customers", kind: "table", columns: [{ name: "name", columnType: "varchar(100)", key: "" }] },
      { table: "blobs", kind: "table", columns: [{ name: "data", columnType: "blob", key: "" }] },
      { table: "v_summary", kind: "view", columns: [{ name: "status", columnType: "varchar(20)", key: "" }] },
      { table: "orders", kind: "table", columns: [{ name: "memo", columnType: "text", key: "" }] },
    ];
    const all = new Set(tables.map((t) => t.table));
    expect(planSearch(tables, "x", all, false).map((t) => t.table)).toEqual(["customers", "blobs", "orders"]);
    expect(planSearch(tables, "x", all, true).map((t) => t.table)).toEqual(["customers", "blobs", "v_summary", "orders"]);
    expect(planSearch(tables, "x", new Set(["orders"]), true).map((t) => t.table)).toEqual(["orders"]);
    expect(planSearch(tables, "x", all, false).find((t) => t.table === "blobs")?.columns).toEqual([]);
  });

  it("generates one read-only statement per table whatever the search text is", () => {
    for (const text of ["O'Brien", "100%", "a_b", "back\\slash", "'; DROP TABLE x; --", "/* c */", "`tick`", "줄\n바꿈"]) {
      const sql = buildSearchQuery({ schema: "sh`op", table: "we;ird", columns: searchableColumns(cols, text), text, mode: "contains", limit: 51 });
      expect(splitStatements(sql)).toHaveLength(1);
      expect(isReadOnlyStatement(sql)).toBe(true);
    }
  });

  it("runPool never runs more than the limit at once, keeps order, survives failures", async () => {
    let running = 0;
    let peak = 0;
    const started: number[] = [];
    const done: number[] = [];
    await runPool(Array.from({ length: 20 }, (_, i) => i), SEARCH_CONCURRENCY, async (i) => {
      started.push(i);
      running++;
      peak = Math.max(peak, running);
      await new Promise((r) => setTimeout(r, i % 3));
      running--;
      if (i === 5) throw new Error("no privilege");
      done.push(i);
    });
    expect(peak).toBe(3);
    expect(started).toEqual(Array.from({ length: 20 }, (_, i) => i));
    expect(done).toHaveLength(19);
  });

  it("runPool starts nothing new once stopped", async () => {
    let stop = false;
    const started: number[] = [];
    await runPool([0, 1, 2, 3, 4, 5, 6, 7], 3, async (i) => {
      started.push(i);
      await new Promise((r) => setTimeout(r, 2));
      if (i === 1) stop = true;
    }, () => stop);
    expect(started.length).toBeLessThanOrEqual(5);
    expect(started).not.toContain(7);
    await runPool([], 3, async () => { throw new Error("never"); });
  });
});
