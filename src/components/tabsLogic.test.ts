import { beforeEach, describe, expect, it } from "vitest";
import { useStore } from "../store";
import type { Tab, TabSpec } from "../tabs";
import { tabKey, tabTitle } from "../tabs";
import { ambiguousTabIds, cycleTab, nextTabAfterClose, otherTabIds, tabTooltip } from "./tabsLogic";

const ids = (...names: string[]) => names.map((id) => ({ id }));
const tab = (spec: TabSpec, title?: string): Tab => ({ id: tabKey(spec), title: title ?? tabTitle(spec), spec });

describe("nextTabAfterClose", () => {
  const tabs = ids("a", "b", "c", "d");

  it("keeps the active tab when it is not being closed", () => {
    expect(nextTabAfterClose(tabs, "b", ["c", "d"])).toBe("b");
  });
  it("falls back to the nearest tab on the left", () => {
    expect(nextTabAfterClose(tabs, "c", ["c"])).toBe("b");
  });
  it("skips closed tabs on the left", () => {
    expect(nextTabAfterClose(tabs, "c", ["b", "c"])).toBe("a");
  });
  it("takes the first tab on the right when nothing is left of it", () => {
    expect(nextTabAfterClose(tabs, "a", ["a"])).toBe("b");
    expect(nextTabAfterClose(tabs, "b", ["a", "b", "c"])).toBe("d");
  });
  it("is null when every tab closes", () => {
    expect(nextTabAfterClose(tabs, "b", ["a", "b", "c", "d"])).toBeNull();
    expect(nextTabAfterClose([], null, [])).toBeNull();
  });
  it("picks the first survivor when the active id is unknown", () => {
    expect(nextTabAfterClose(tabs, "zzz", ["a"])).toBe("b");
    expect(nextTabAfterClose(tabs, null, [])).toBe("a");
  });

  // the store implements the same rule; the tab bar relies on both agreeing
  describe("agrees with useStore.closeTabs", () => {
    const specs: TabSpec[] = ["t1", "t2", "t3", "t4", "t5"].map((table) => ({ kind: "table", dsId: "ds", schema: "shop", table }));
    beforeEach(() => {
      const tabs = specs.map((s) => tab(s));
      useStore.setState({ tabs, activeTabId: tabs[2].id });
    });
    const cases: number[][] = [[2], [1, 2], [0, 1, 2], [2, 3, 4], [0, 1, 2, 3, 4], [0], [3, 4]];
    for (const closing of cases) {
      it(`closing ${JSON.stringify(closing)} with the third tab active`, () => {
        const before = useStore.getState();
        const closeIds = closing.map((i) => before.tabs[i].id);
        const expected = nextTabAfterClose(before.tabs, before.activeTabId, closeIds);
        before.closeTabs(closeIds);
        expect(useStore.getState().activeTabId).toBe(expected);
        expect(useStore.getState().tabs.map((t) => t.id)).toEqual(before.tabs.filter((t) => !closeIds.includes(t.id)).map((t) => t.id));
      });
    }
  });
});

describe("cycleTab", () => {
  const tabs = ids("a", "b", "c");
  it("moves forward and wraps", () => {
    expect(cycleTab(tabs, "a", 1)).toBe("b");
    expect(cycleTab(tabs, "c", 1)).toBe("a");
  });
  it("moves backward and wraps", () => {
    expect(cycleTab(tabs, "b", -1)).toBe("a");
    expect(cycleTab(tabs, "a", -1)).toBe("c");
  });
  it("handles no tabs, one tab and an unknown active tab", () => {
    expect(cycleTab([], null, 1)).toBeNull();
    expect(cycleTab(ids("only"), "only", 1)).toBe("only");
    expect(cycleTab(tabs, null, 1)).toBe("a");
    expect(cycleTab(tabs, null, -1)).toBe("c");
  });
});

describe("otherTabIds", () => {
  it("returns everything except the kept tab", () => {
    expect(otherTabIds(ids("a", "b", "c"), "b")).toEqual(["a", "c"]);
  });
});

describe("ambiguousTabIds", () => {
  it("flags equal titles from different data sources only", () => {
    const a = tab({ kind: "table", dsId: "one", schema: "shop", table: "orders" });
    const b = tab({ kind: "table", dsId: "two", schema: "shop", table: "orders" });
    const c = tab({ kind: "table", dsId: "one", schema: "shop", table: "customers" });
    const d = tab({ kind: "table", dsId: "one", schema: "blog", table: "customers" });
    expect([...ambiguousTabIds([a, b, c, d])].sort()).toEqual([a.id, b.id].sort());
  });
});

describe("tabTooltip", () => {
  it("names the data source and the object", () => {
    expect(tabTooltip(tab({ kind: "table", dsId: "d", schema: "shop", table: "orders" }), "local")).toBe("local — shop.orders");
    expect(tabTooltip(tab({ kind: "table", dsId: "d", schema: "shop", table: "orders", where: "id = 1" }), "local")).toBe("local — shop.orders WHERE id = 1");
    expect(tabTooltip(tab({ kind: "ddl", dsId: "d", schema: "shop", name: "orders", objectKind: "table" }), "local")).toBe("local — DDL of shop.orders");
    expect(tabTooltip(tab({ kind: "console", dsId: "d", consoleId: "x", schema: "shop" }, "console_1"), undefined)).toBe("(removed data source) — console_1 (shop)");
  });
});
