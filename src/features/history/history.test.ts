import { describe, expect, it } from "vitest";
import { addEntry, filterHistory, HISTORY_LIMIT, MAX_STATEMENT_CHARS, parseHistory, type HistoryEntry } from "./history";

const entry = (sql: string, over: Partial<HistoryEntry> = {}): HistoryEntry =>
  ({ id: `${sql}-${over.at ?? 0}`, dsId: "ds1", dsName: "local", schema: "shop", sql, at: 0, elapsedMs: 5, ok: true, ...over });

describe("history", () => {
  it("historyCapsAt500", () => {
    let list: HistoryEntry[] = [];
    for (let i = 0; i < HISTORY_LIMIT + 120; i++) list = addEntry(list, entry(`SELECT ${i}`, { at: i }));
    expect(list).toHaveLength(HISTORY_LIMIT);
    // newest first; the oldest ones fell off
    expect(list[0].sql).toBe(`SELECT ${HISTORY_LIMIT + 119}`);
    expect(list[HISTORY_LIMIT - 1].sql).toBe("SELECT 120");
  });

  it("historyDedupesConsecutive", () => {
    let list = addEntry([], entry("SELECT 1", { at: 1 }));
    list = addEntry(list, entry("SELECT 1 ", { at: 2, elapsedMs: 9 }));
    expect(list).toHaveLength(1);
    expect(list[0].at).toBe(2); // the latest run is the one kept
    list = addEntry(list, entry("SELECT 2", { at: 3 }));
    list = addEntry(list, entry("SELECT 1", { at: 4 }));
    expect(list.map((e) => e.sql)).toEqual(["SELECT 1", "SELECT 2", "SELECT 1 "]); // not consecutive: both stay
    // the same text on another data source is a different run
    list = addEntry(list, entry("SELECT 1", { at: 5, dsId: "ds2" }));
    expect(list).toHaveLength(4);
  });

  it("ignores empty and oversized statements", () => {
    const base = [entry("SELECT 1")];
    expect(addEntry(base, entry("   "))).toBe(base);
    expect(addEntry(base, entry("x".repeat(MAX_STATEMENT_CHARS + 1)))).toBe(base);
  });

  it("filters by every word, and by data source", () => {
    const list = [entry("SELECT * FROM orders WHERE status = 'NEW'"), entry("SELECT * FROM customers", { dsId: "ds2", dsName: "prod" }), entry("SHOW TABLES")];
    expect(filterHistory(list, "from ORDERS")).toHaveLength(1);
    expect(filterHistory(list, "select")).toHaveLength(2);
    expect(filterHistory(list, "prod")).toHaveLength(1);
    expect(filterHistory(list, "", "ds2")).toHaveLength(1);
    expect(filterHistory(list, "")).toHaveLength(3);
    expect(filterHistory(list, "nothing-like-this")).toHaveLength(0);
  });

  it("survives damaged storage", () => {
    expect(parseHistory(null)).toEqual([]);
    expect(parseHistory("{broken")).toEqual([]);
    expect(parseHistory('{"not":"a list"}')).toEqual([]);
    const ok = parseHistory(JSON.stringify([{ sql: "SELECT 1", dsId: "a", at: 1 }, { nope: true }, null, 5]));
    expect(ok).toHaveLength(1);
    expect(ok[0]).toMatchObject({ sql: "SELECT 1", dsId: "a", ok: true, elapsedMs: 0, schema: null });
  });
});
