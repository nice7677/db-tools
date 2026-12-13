import { describe, expect, it } from "vitest";
import type { ResultColumn } from "../../api/types";
import { isReadOnlyStatement } from "../../lib/sql/classify";
import { buildTableQuery } from "../../lib/sql/page";
import { splitStatements } from "../../lib/sql/split";
import { groupDigits } from "../grid/format";
import { chordLetter } from "../grid/keys";
import { pushFilter } from "./filterHistory";
import { completionAt } from "./FilterInput";
import { addFilter, addFilterByValue, filteredTitle, orderByText, pageLabel, referencedRowWhere, sortCycle, valueCondition } from "./tableState";

describe("tableState", () => {
  it("sortCycle", () => {
    // plain click: ascending → descending → none, and it replaces any other sort
    expect(sortCycle([], "id", false)).toEqual([{ column: "id", dir: "asc" }]);
    expect(sortCycle([{ column: "id", dir: "asc" }], "id", false)).toEqual([{ column: "id", dir: "desc" }]);
    expect(sortCycle([{ column: "id", dir: "desc" }], "id", false)).toEqual([]);
    expect(sortCycle([{ column: "id", dir: "desc" }], "name", false)).toEqual([{ column: "name", dir: "asc" }]);
    // Alt-click: other columns stay, in their order
    const two = sortCycle([{ column: "status", dir: "asc" }], "id", true);
    expect(two).toEqual([{ column: "status", dir: "asc" }, { column: "id", dir: "asc" }]);
    expect(sortCycle(two, "status", true)).toEqual([{ column: "status", dir: "desc" }, { column: "id", dir: "asc" }]);
    expect(sortCycle([{ column: "status", dir: "desc" }, { column: "id", dir: "asc" }], "status", true)).toEqual([{ column: "id", dir: "asc" }]);
    expect(orderByText([{ column: "status", dir: "desc" }, { column: "id", dir: "asc" }])).toBe("status DESC, id");
  });

  it("addFilterByValueAndsExisting", () => {
    expect(addFilterByValue("", "status", "NEW", "text")).toBe("`status` = 'NEW'");
    expect(addFilterByValue("qty > 1", "status", "NEW", "text")).toBe("qty > 1 AND `status` = 'NEW'");
    // an OR at the top level must be wrapped, one inside parentheses or a string must not
    expect(addFilterByValue("qty > 1 OR qty < 0", "id", "5", "number")).toBe("(qty > 1 OR qty < 0) AND `id` = 5");
    expect(addFilterByValue("(qty > 1 OR qty < 0)", "id", "5", "number")).toBe("(qty > 1 OR qty < 0) AND `id` = 5");
    expect(addFilterByValue("memo = 'a OR b'", "id", "5", "number")).toBe("memo = 'a OR b' AND `id` = 5");
    expect(addFilterByValue("a = 1 || b = 2", "id", "5", "number")).toBe("(a = 1 || b = 2) AND `id` = 5");
    // a trailing comment cannot swallow what is appended
    const w = addFilterByValue("qty > 1 -- only real orders", "id", "5", "number")!;
    expect(w).toBe("(qty > 1 -- only real orders\n) AND `id` = 5");
    expect(splitStatements(buildTableQuery({ schema: "s", table: "t", where: w, limit: 10 }))).toHaveLength(1);
    // the same condition is not added twice; a leading WHERE and trailing `;` are dropped
    expect(addFilterByValue("`status` = 'NEW'", "status", "NEW", "text")).toBe("`status` = 'NEW'");
    expect(addFilterByValue("qty > 1 AND `status` = 'NEW'", "status", "NEW", "text")).toBe("qty > 1 AND `status` = 'NEW'");
    expect(addFilterByValue("WHERE qty > 1;", "status", "NEW", "text")).toBe("qty > 1 AND `status` = 'NEW'");
  });

  it("writes values by column category without changing them", () => {
    expect(valueCondition("id", "18446744073709551615", "number")).toBe("`id` = 18446744073709551615");
    expect(valueCondition("amount", "1234.50", "number")).toBe("`amount` = 1234.50");
    expect(valueCondition("zip", "00123", "text")).toBe("`zip` = '00123'");
    expect(valueCondition("name", "O'Brien \\ x", "text")).toBe("`name` = 'O''Brien \\\\ x'");
    expect(valueCondition("name", "", "text")).toBe("`name` = ''");
    expect(valueCondition("name", "NULL", "text")).toBe("`name` = 'NULL'");
    expect(valueCondition("thumb", "0x89504E47", "binary")).toBe("`thumb` = 0x89504E47");
    expect(valueCondition("thumb", "0x8950…(+4000 bytes)", "binary")).toBeNull();
    expect(valueCondition("memo", "x".repeat(10_000), "text")).toBeNull();
    expect(valueCondition("ordered_at", "0000-00-00 00:00:00", "datetime")).toBe("`ordered_at` = '0000-00-00 00:00:00'");
    expect(valueCondition("attrs", '{"a": 1}', "json")).toBe("`attrs` = CAST('{\"a\": 1}' AS JSON)");
    expect(valueCondition("attrs", '{"a": 1}', "json", { mariaDb: true })).toBe("`attrs` = '{\"a\": 1}'");
    expect(valueCondition("we`ird col", "1", "number")).toBe("`we``ird col` = 1");
    expect(valueCondition("status", "NEW", "text", { exclude: true })).toBe("NOT (`status` <=> 'NEW')");
    // a value that only looks like SQL stays a string
    expect(valueCondition("n", "1; DROP TABLE t", "number")).toBe("`n` = '1; DROP TABLE t'");
    for (const cond of [valueCondition("n", "1; DROP TABLE t", "number")!, valueCondition("s", "'; DELETE FROM t; --", "text")!]) {
      const q = buildTableQuery({ schema: "s", table: "t", where: cond, limit: 10 });
      expect(splitStatements(q)).toHaveLength(1);
      expect(isReadOnlyStatement(q)).toBe(true);
    }
  });

  it("nullFilterUsesIsNull", () => {
    expect(addFilterByValue("", "email", null, "text")).toBe("`email` IS NULL");
    expect(addFilterByValue("city = 'Seoul'", "email", null, "text")).toBe("city = 'Seoul' AND `email` IS NULL");
    expect(addFilterByValue("", "email", null, "text", { exclude: true })).toBe("`email` IS NOT NULL");
    expect(addFilterByValue("", "n", null, "number")).toBe("`n` IS NULL");
  });

  it("addFilter keeps unrelated text intact", () => {
    expect(addFilter(null, "a = 1")).toBe("a = 1");
    expect(addFilter("x XOR y", "a = 1")).toBe("(x XOR y) AND a = 1");
    expect(addFilter("name LIKE '%or%'", "a = 1")).toBe("name LIKE '%or%' AND a = 1");
  });

  it("referencedRowWhere follows single and composite keys", () => {
    const cols: ResultColumn[] = [
      { name: "id", typeName: "BIGINT", category: "number", table: "orders" },
      { name: "customer_id", typeName: "BIGINT", category: "number", table: "orders" },
      { name: "region", typeName: "VARCHAR", category: "text", table: "orders" },
    ];
    const fk = { name: "fk", columns: ["customer_id"], refSchema: "shop", refTable: "customers", refColumns: ["id"] };
    expect(referencedRowWhere(fk, cols, ["1", "42", "kr"])).toBe("`id` = 42");
    expect(referencedRowWhere(fk, cols, ["1", null, "kr"])).toBeNull();
    const fk2 = { name: "fk2", columns: ["customer_id", "region"], refSchema: "shop", refTable: "accounts", refColumns: ["cust", "reg"] };
    expect(referencedRowWhere(fk2, cols, ["1", "42", "kr"])).toBe("`cust` = 42 AND `reg` = 'kr'");
    expect(referencedRowWhere({ ...fk, columns: ["missing"] }, cols, ["1", "42", "kr"])).toBeNull();
  });

  it("pageLabel shows what is known about the total", () => {
    const base = { offset: 0, shown: 500, hasMore: true, exact: null, estimate: 12345, filtered: false };
    expect(pageLabel(base, groupDigits)).toEqual({ range: "1–500", total: "~12,345", known: false });
    expect(pageLabel({ ...base, offset: 500 }, groupDigits).range).toBe("501–1,000");
    // a filter makes the table estimate meaningless
    expect(pageLabel({ ...base, filtered: true }, groupDigits)).toEqual({ range: "1–500", total: "500+", known: false });
    expect(pageLabel({ ...base, exact: "18446744073709551615" }, groupDigits).total).toBe("18,446,744,073,709,551,615");
    // the last page tells the exact total without counting
    expect(pageLabel({ ...base, offset: 1000, shown: 200, hasMore: false }, groupDigits)).toEqual({ range: "1,001–1,200", total: "1,200", known: true });
    expect(pageLabel({ ...base, shown: 0, hasMore: false }, groupDigits)).toEqual({ range: "0", total: "0", known: true });
    // a stale estimate never claims fewer rows than already seen
    expect(pageLabel({ ...base, offset: 20000, estimate: 100 }, groupDigits).total).toBe("~20,501");
  });

  it("filteredTitle tells a filtered tab from the plain one", () => {
    expect(filteredTitle("customers", "`id` = 42")).toBe("customers [id = 42]");
    expect(filteredTitle("orders", "`memo` LIKE '%a very long search text that goes on%'").length).toBeLessThanOrEqual("orders [".length + 29);
  });
});

describe("filter bar", () => {
  const columns = [{ name: "id" }, { name: "customer_id" }, { name: "status" }, { name: "order" }, { name: "주문 메모" }];
  const labels = (text: string) => completionAt(text, text.length, columns)?.items.map((i) => i.label) ?? null;

  it("completes column names and keywords at the caret", () => {
    expect(labels("cus")).toEqual(["customer_id"]);
    expect(labels("id = 1 AND st")).toEqual(["status", "customer_id"]); // prefix match first, then "cu-st-omer_id"
    expect(labels("status = 'NEW' a")).toEqual(["AND"]);
    expect(labels("stat")).toEqual(["status"]);
    expect(labels("id")).toEqual(["customer_id"]); // `id` itself is already complete
    // nothing inside a string, a comment, or after a number
    expect(labels("status = 'st")).toBeNull();
    expect(labels("id > 5 -- st")).toBeNull();
    expect(labels("id > 12")).toBeNull();
    expect(labels("")).toBeNull();
  });

  it("inserts names quoted when they need it", () => {
    const pick = (text: string, label: string) => completionAt(text, text.length, columns)!.items.find((i) => i.label === label)!.insert;
    expect(pick("ord", "order")).toBe("`order`"); // reserved word
    expect(pick("`주", "주문 메모")).toBe("`주문 메모`");
    expect(pick("sta", "status")).toBe("status");
    const c = completionAt("a = 1 AND `cu", 13, columns)!;
    expect([c.from, c.to]).toEqual([10, 13]); // replaces from the backtick
  });

  it("keeps recent filters, newest first, without duplicates", () => {
    let list: string[] = [];
    for (const w of ["a = 1", "b = 2", "a = 1", "  ", "c = 3"]) list = pushFilter(list, w);
    expect(list).toEqual(["c = 3", "a = 1", "b = 2"]);
    for (let i = 0; i < 40; i++) list = pushFilter(list, `x = ${i}`);
    expect(list).toHaveLength(20);
    expect(list[0]).toBe("x = 39");
  });

  it("chordLetter falls back to the physical key for non-Latin input sources", () => {
    expect(chordLetter({ key: "f", code: "KeyF" })).toBe("f");
    expect(chordLetter({ key: "F", code: "KeyF" })).toBe("f");
    expect(chordLetter({ key: "ㄹ", code: "KeyF" })).toBe("f");
    expect(chordLetter({ key: "u", code: "KeyF" })).toBe("u"); // a Latin layout decides by its own letter
    expect(chordLetter({ key: "Enter", code: "Enter" })).toBe("");
  });
});
