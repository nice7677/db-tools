import { describe, expect, it } from "vitest";
import type { Cell, ColumnCategory, ColumnInfo, ResultColumn, TableDetails } from "../../api/types";
import {
  addRow, buildStatements, buildView, deleteRows, editCounts, editSummary, hasEdits, isCutOff, isGeneratedColumn, keyColumns,
  MARK_CHANGED, MARK_DEFAULT, NO_EDITS, parseInput, revertRange, rowAddressable, setCell, type EditTarget,
} from "./edits";

const col = (name: string, category: ColumnCategory = "text"): ResultColumn => ({ name, typeName: category.toUpperCase(), category, table: "t" });
const info = (name: string, o: Partial<ColumnInfo> = {}): ColumnInfo =>
  ({ name, ordinal: 1, dataType: "int", columnType: "int", nullable: false, defaultValue: null, key: "", extra: "", comment: "", ...o });

const columns = [col("id", "number"), col("name"), col("qty", "number"), col("data", "binary")];
const rows: Cell[][] = [
  ["1", "apple", "3", "0xAB"],
  ["2", "it's", null, null],
  ["3", "pear", "7", "0x00FF"],
];
const target: EditTarget = { schema: "shop", table: "items", columns, rows, key: [0] };
const sql = (e: Parameters<typeof buildStatements>[0], t = target) => buildStatements(e, t).map((s) => s.sql);

describe("pending edits", () => {
  it("setting a loaded cell back to its loaded value removes the change", () => {
    let e = setCell(NO_EDITS, 3, 0, 1, "kiwi", "apple");
    expect(hasEdits(e)).toBe(true);
    e = setCell(e, 3, 0, 1, "apple", "apple");
    expect(hasEdits(e)).toBe(false);
    expect(e.updates).toEqual({});
  });

  it("NULL and the empty string are different values", () => {
    const e = setCell(NO_EDITS, 3, 1, 2, "", null);
    expect(e.updates[1][2]).toBe("");
    expect(hasEdits(setCell(NO_EDITS, 3, 1, 2, null, null))).toBe(false);
  });

  it("counts a row that is edited and deleted as deleted only", () => {
    let e = setCell(NO_EDITS, 3, 0, 1, "kiwi", "apple");
    e = setCell(e, 3, 2, 1, "plum", "pear");
    e = deleteRows(e, 3, [0]);
    e = addRow(e);
    expect(editCounts(e)).toEqual({ updated: 1, deleted: 1, added: 1, total: 3 });
    expect(editSummary(e)).toBe("1 updated, 1 added, 1 deleted");
  });

  it("deleting a new row removes it instead of marking it", () => {
    let e = addRow(addRow(NO_EDITS, { 1: "a" }), { 1: "b" });
    e = deleteRows(e, 3, [3]);
    expect(e.added).toEqual([{ 1: "b" }]);
    expect(e.deleted).toEqual({});
  });

  it("revert restores cells in the rectangle only, undeletes rows, and drops fully covered new rows", () => {
    let e = setCell(NO_EDITS, 3, 0, 1, "kiwi", "apple");
    e = setCell(e, 3, 0, 2, "9", "3");
    e = deleteRows(e, 3, [1]);
    e = addRow(e, { 1: "new", 2: "5" });
    const partial = revertRange(e, 3, { r0: 0, r1: 3, c0: 1, c1: 1 }, 4);
    expect(partial.updates).toEqual({ 0: { 2: "9" } });
    expect(partial.deleted).toEqual({});
    expect(partial.added).toEqual([{ 2: "5" }]);
    const all = revertRange(e, 3, { r0: 0, r1: 3, c0: 0, c1: 3 }, 4);
    expect(hasEdits(all)).toBe(false);
  });

  it("builds the rows the grid shows and keeps untouched rows by identity", () => {
    let e = setCell(NO_EDITS, 3, 0, 1, "kiwi", "apple");
    e = deleteRows(e, 3, [2]);
    e = addRow(e, { 1: "new" });
    const v = buildView(rows, e, 4);
    expect(v.rows).toHaveLength(4);
    expect(v.rows[0]).toEqual(["1", "kiwi", "3", "0xAB"]);
    expect(v.rows[1]).toBe(rows[1]);
    expect(v.rows[3]).toEqual([null, "new", null, null]);
    expect(v.state[2]).toBe("deleted");
    expect(v.state[3]).toBe("added");
    expect(Array.from(v.marks[0]!)).toEqual([0, MARK_CHANGED, 0, 0]);
    expect(Array.from(v.marks[3]!)).toEqual([MARK_DEFAULT, MARK_CHANGED, MARK_DEFAULT, MARK_DEFAULT]);
    expect(buildView(rows, NO_EDITS, 4).rows).toBe(rows);
  });

  it("empty input means NULL except in text columns", () => {
    expect(parseInput("", col("qty", "number"))).toBeNull();
    expect(parseInput("", col("at", "datetime"))).toBeNull();
    expect(parseInput("", col("name", "text"))).toBe("");
    expect(parseInput("0", col("qty", "number"))).toBe("0");
  });
});

describe("row key", () => {
  const details = (o: Partial<TableDetails>): TableDetails => ({ columns: [], indexes: [], foreignKeys: [], ...o });

  it("uses the primary key in index order", () => {
    expect(keyColumns(details({
      columns: [info("a", { key: "PRI" }), info("b", { key: "PRI" })],
      indexes: [{ name: "PRIMARY", unique: true, columns: ["b", "a"], indexType: "BTREE" }],
    }))).toEqual(["b", "a"]);
  });

  it("falls back to a unique index only when all its columns are NOT NULL", () => {
    const columns = [info("code"), info("alt", { nullable: true })];
    expect(keyColumns(details({ columns, indexes: [
      { name: "u_alt", unique: true, columns: ["alt"], indexType: "BTREE" },
      { name: "u_code", unique: true, columns: ["code"], indexType: "BTREE" },
    ] }))).toEqual(["code"]);
    expect(keyColumns(details({ columns, indexes: [{ name: "u_alt", unique: true, columns: ["alt"], indexType: "BTREE" }] }))).toBeNull();
    expect(keyColumns(details({ columns, indexes: [{ name: "i_code", unique: false, columns: ["code"], indexType: "BTREE" }] }))).toBeNull();
  });

  it("recognises generated columns but not expression defaults", () => {
    expect(isGeneratedColumn("VIRTUAL GENERATED")).toBe(true);
    expect(isGeneratedColumn("STORED GENERATED")).toBe(true);
    expect(isGeneratedColumn("PERSISTENT")).toBe(true);
    expect(isGeneratedColumn("DEFAULT_GENERATED")).toBe(false);
    expect(isGeneratedColumn("DEFAULT_GENERATED on update CURRENT_TIMESTAMP")).toBe(false);
    expect(isGeneratedColumn("auto_increment")).toBe(false);
  });

  it("a row whose key value was cut off cannot be addressed", () => {
    const t: EditTarget = { ...target, key: [3], rows: [["1", "a", "1", "0xAB…(+10 bytes)"], ["2", "b", "1", "0xCD"]] };
    expect(isCutOff(t.rows[0][3], columns[3])).toBe(true);
    expect(rowAddressable(t, 0)).toBe(false);
    expect(rowAddressable(t, 1)).toBe(true);
    expect(rowAddressable({ ...target, key: [] }, 0)).toBe(false);
  });
});

describe("statements", () => {
  it("updates one row by its key with the loaded key value, even when the key itself is edited", () => {
    let e = setCell(NO_EDITS, 3, 1, 0, "20", "2");
    e = setCell(e, 3, 1, 1, "o'brien \\ x", "it's");
    expect(sql(e)).toEqual(["UPDATE `shop`.`items` SET `id` = 20, `name` = 'o''brien \\\\ x' WHERE `id` = 2"]);
  });

  it("writes NULL, numbers unquoted, non-numeric text in a number column quoted, and binary as hex", () => {
    let e = setCell(NO_EDITS, 3, 0, 2, null, "3");
    e = setCell(e, 3, 0, 3, "0xDEADBEEF", "0xAB");
    e = setCell(e, 3, 2, 2, "abc", "7");
    e = setCell(e, 3, 2, 3, "0x", "0x00FF");
    expect(sql(e)).toEqual([
      "UPDATE `shop`.`items` SET `qty` = NULL, `data` = 0xDEADBEEF WHERE `id` = 1",
      "UPDATE `shop`.`items` SET `qty` = 'abc', `data` = '' WHERE `id` = 3",
    ]);
  });

  it("keeps big numbers digit for digit", () => {
    const e = setCell(NO_EDITS, 3, 0, 2, "18446744073709551615", "3");
    expect(sql(e)[0]).toContain("`qty` = 18446744073709551615 ");
  });

  it("orders deletes, updates, inserts and skips the update of a deleted row", () => {
    let e = setCell(NO_EDITS, 3, 0, 1, "kiwi", "apple");
    e = setCell(e, 3, 2, 1, "plum", "pear");
    e = deleteRows(e, 3, [2]);
    e = addRow(e, { 1: "new", 2: "5" });
    e = addRow(e);
    expect(buildStatements(e, target)).toEqual([
      { kind: "delete", sql: "DELETE FROM `shop`.`items` WHERE `id` = 3" },
      { kind: "update", sql: "UPDATE `shop`.`items` SET `name` = 'kiwi' WHERE `id` = 1" },
      { kind: "insert", sql: "INSERT INTO `shop`.`items` (`name`, `qty`) VALUES ('new', 5)" },
      { kind: "insert", sql: "INSERT INTO `shop`.`items` () VALUES ()" },
    ]);
  });

  it("addresses a row by every column of a composite key and quotes awkward names", () => {
    const t: EditTarget = {
      schema: "shop", table: "weird`name", columns: [col("order id", "number"), col("line", "number"), col("메모")],
      rows: [["7", "2", "x"]], key: [0, 1],
    };
    expect(sql(deleteRows(NO_EDITS, 1, [0]), t)).toEqual(["DELETE FROM `shop`.`weird``name` WHERE `order id` = 7 AND `line` = 2"]);
    expect(sql(setCell(NO_EDITS, 1, 0, 2, "한글", "x"), t)).toEqual(["UPDATE `shop`.`weird``name` SET `메모` = '한글' WHERE `order id` = 7 AND `line` = 2"]);
  });

  it("produces nothing when nothing is pending", () => {
    expect(buildStatements(NO_EDITS, target)).toEqual([]);
  });
});
