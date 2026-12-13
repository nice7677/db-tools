import { describe, expect, it } from "vitest";
import type { Cell, ResultColumn } from "../../api/types";
import { formatBlock, sliceBlock, toCsv, toInsert, toJson, toTsv, uniqueNames } from "./copy";
import { findMatches, highlightSegments, makeMatcher, matchIndexFrom } from "./find";
import { columnsSignature, displayText, fitColumnWidth, formatElapsed, groupDigits, MAX_CELL_CHARS } from "./format";
import { clampSelection, columnAt, columnOffsets, moveSelection, rangeOf, selectAll, selectRows, visibleRange } from "./selection";
import { hexDump, parseBinaryCell, prettyJson } from "./valueFormat";

const col = (name: string, category: ResultColumn["category"] = "text", typeName = "VARCHAR"): ResultColumn => ({ name, typeName, category, table: "t" });

const COLS = [col("id", "number", "BIGINT UNSIGNED"), col("name"), col("note"), col("price", "number", "DECIMAL"), col("data", "binary", "BLOB")];
const ROWS: Cell[][] = [
  ["18446744073709551615", "O'Brien", null, "12.50", "0x00FF"],
  ["2", 'say "hi", ok', "line1\nline2", "0.1000000000000000000000000001", null],
  ["3", "", "NULL", "-7", "0x"],
];

describe("copy", () => {
  it("toCsvQuotes", () => {
    expect(toCsv({ columns: COLS, rows: ROWS })).toBe([
      "18446744073709551615,O'Brien,,12.50,0x00FF",
      '2,"say ""hi"", ok","line1\nline2",0.1000000000000000000000000001,',
      "3,,NULL,-7,0x",
    ].join("\n"));
    expect(toCsv({ columns: [col("a,b"), col('q"x')], rows: [[" padded ", "x\r\ny"]] }, true)).toBe('"a,b","q""x"\n" padded ","x\r\ny"');
  });

  it("toTsv quotes only what a paste would break on", () => {
    expect(toTsv({ columns: [col("a"), col("b")], rows: [["x,y", "tab\there"], [null, "multi\nline"]] }, true))
      .toBe('a\tb\nx,y\t"tab\there"\n\t"multi\nline"');
  });

  it("toInsertUsesNullAndEscapes", () => {
    expect(toInsert({ columns: COLS, rows: ROWS }, "`shop`.`t`")).toBe([
      "INSERT INTO `shop`.`t` (`id`, `name`, `note`, `price`, `data`) VALUES (18446744073709551615, 'O''Brien', NULL, 12.50, 0x00FF);",
      "INSERT INTO `shop`.`t` (`id`, `name`, `note`, `price`, `data`) VALUES (2, 'say \"hi\", ok', 'line1\nline2', 0.1000000000000000000000000001, NULL);",
      "INSERT INTO `shop`.`t` (`id`, `name`, `note`, `price`, `data`) VALUES (3, '', 'NULL', -7, '');",
    ].join("\n"));
    expect(toInsert({ columns: [col("we`ird"), col("path")], rows: [["a\\b", "C:\\x"]] })).toBe("INSERT INTO MY_TABLE (`we``ird`, `path`) VALUES ('a\\\\b', 'C:\\\\x');");
  });

  it("toJsonKeepsBigintAsString", () => {
    const json = toJson({ columns: COLS, rows: ROWS });
    expect(json).toContain('"id": "18446744073709551615"');
    expect(json).toContain('"id": 2');
    expect(json).toContain('"price": "12.50"'); // the scale is part of the value
    expect(json).toContain('"price": "0.1000000000000000000000000001"');
    expect(json).toContain('"price": -7');
    expect(json).toContain('"note": null');
    expect(json).toContain('"note": "NULL"');
    const parsed = JSON.parse(json);
    expect(parsed).toHaveLength(3);
    expect(parsed[0].id).toBe("18446744073709551615");
    expect(parsed[1].name).toBe('say "hi", ok');
    expect(parsed[1].note).toBe("line1\nline2");
    expect(parsed[2].name).toBe("");
    // numbers in a text column stay strings; 9007199254740993 does not survive a double
    expect(JSON.parse(toJson({ columns: [col("zip"), col("n", "number")], rows: [["00123", "9007199254740993"]] }))[0]).toEqual({ zip: "00123", n: "9007199254740993" });
    expect(toJson({ columns: COLS, rows: [] })).toBe("[]");
  });

  it("gives duplicate column names distinct JSON keys", () => {
    expect(uniqueNames([col("id"), col("id"), col("id_2"), col("id")])).toEqual(["id", "id_3", "id_2", "id_4"]);
    expect(JSON.parse(toJson({ columns: [col("id"), col("id")], rows: [["a", "b"]] }))[0]).toEqual({ id: "a", id_2: "b" });
  });

  it("copies a single cell as the bare value and a block as TSV", () => {
    const one = sliceBlock(COLS, ROWS, { r0: 1, r1: 1, c0: 2, c1: 2 });
    expect(formatBlock(one, "tsv")).toBe("line1\nline2");
    expect(formatBlock(sliceBlock(COLS, ROWS, { r0: 0, r1: 0, c0: 2, c1: 2 }), "tsv")).toBe("");
    const block = sliceBlock(COLS, ROWS, { r0: 0, r1: 1, c0: 0, c1: 1 });
    expect(block.columns.map((c) => c.name)).toEqual(["id", "name"]);
    expect(formatBlock(block, "tsv-header")).toBe('id\tname\n18446744073709551615\tO\'Brien\n2\tsay "hi", ok');
    // JSON text is pasted as it is; only a leading quote, a tab or a line break forces quoting
    expect(toTsv({ columns: [col("j"), col("q")], rows: [['{"a":"b"}', '"quoted" start']] })).toBe('{"a":"b"}\t"""quoted"" start"');
  });
});

describe("find", () => {
  const rows: Cell[][] = [["apple", null, "Pineapple"], ["x", "APPLE pie", ""], [null, "null", "y"]];
  it("findMatchesOrderRowMajor", () => {
    expect(findMatches(rows, "apple")).toEqual([{ row: 0, col: 0 }, { row: 0, col: 2 }, { row: 1, col: 1 }]);
    expect(findMatches(rows, "apple", { caseSensitive: true })).toEqual([{ row: 0, col: 0 }, { row: 0, col: 2 }]);
    // NULL is not the text "null"
    expect(findMatches(rows, "null")).toEqual([{ row: 2, col: 1 }]);
    expect(findMatches(rows, "")).toEqual([]);
    expect(findMatches(rows, "apple", {}, 2)).toHaveLength(2);
  });
  it("exact matcher compares the whole value", () => {
    const m = makeMatcher("Apple", { exact: true });
    expect(m("apple")).toBe(true);
    expect(m("apple pie")).toBe(false);
    expect(m(null)).toBe(false);
  });
  it("matchIndexFrom starts at the focused cell and wraps", () => {
    const ms = findMatches(rows, "apple");
    expect(matchIndexFrom(ms, null)).toBe(0);
    expect(matchIndexFrom(ms, { row: 0, col: 1 })).toBe(1);
    expect(matchIndexFrom(ms, { row: 1, col: 1 })).toBe(2);
    expect(matchIndexFrom(ms, { row: 2, col: 0 })).toBe(0);
    expect(matchIndexFrom([], { row: 0, col: 0 })).toBe(-1);
  });
  it("highlightSegments marks every occurrence", () => {
    expect(highlightSegments("Banana", "an")).toEqual([{ text: "B", hit: false }, { text: "an", hit: true }, { text: "an", hit: true }, { text: "a", hit: false }]);
    expect(highlightSegments("ABC", "b")).toEqual([{ text: "A", hit: false }, { text: "B", hit: true }, { text: "C", hit: false }]);
    expect(highlightSegments("ABC", "b", true)).toEqual([{ text: "ABC", hit: false }]);
  });
});

describe("format", () => {
  it("displayText is one line and bounded", () => {
    expect(displayText("a\r\nb\nc\td")).toBe("a↵b↵c→d");
    const big = "x".repeat(2_000_000);
    const shown = displayText(big);
    expect(shown.length).toBe(MAX_CELL_CHARS + 1);
    expect(shown.endsWith("…")).toBe(true);
    expect(displayText("  padded  ")).toBe("  padded  ");
  });
  it("groupDigits never rounds", () => {
    expect(groupDigits("18446744073709551615")).toBe("18,446,744,073,709,551,615");
    expect(groupDigits(1234567)).toBe("1,234,567");
    expect(groupDigits("999")).toBe("999");
    expect(groupDigits("-1234.5678")).toBe("-1,234.5678");
  });
  it("formatElapsed", () => {
    expect(formatElapsed(12)).toBe("12 ms");
    expect(formatElapsed(1530)).toBe("1.53 s");
    expect(formatElapsed(125_000)).toBe("2 m 5 s");
  });
  it("column widths stay within bounds without a canvas", () => {
    const w = fitColumnWidth(col("memo"), [["x".repeat(5000)], ["short"]], 0);
    expect(w).toBeLessThanOrEqual(420);
    expect(fitColumnWidth(col("a", "text", ""), [["1"]], 0)).toBeGreaterThanOrEqual(40);
    expect(columnsSignature([col("a"), col("b")])).not.toBe(columnsSignature([col("a"), col("c")]));
  });
});

describe("selection", () => {
  it("moves, extends and clamps", () => {
    const start = { anchor: { row: 2, col: 2 }, focus: { row: 2, col: 2 } };
    const o = { rows: 100, cols: 5, page: 10, extend: false, mod: false };
    expect(moveSelection(start, "ArrowDown", o).focus).toEqual({ row: 3, col: 2 });
    expect(moveSelection(start, "ArrowLeft", { ...o, mod: true }).focus).toEqual({ row: 2, col: 0 });
    expect(moveSelection(start, "End", { ...o, mod: true }).focus).toEqual({ row: 99, col: 4 });
    expect(moveSelection(start, "PageUp", o).focus).toEqual({ row: 0, col: 2 });
    const ext = moveSelection(start, "ArrowRight", { ...o, extend: true });
    expect(rangeOf(ext)).toEqual({ r0: 2, r1: 2, c0: 2, c1: 3 });
    expect(rangeOf(selectRows(5, 3, 4))).toEqual({ r0: 3, r1: 5, c0: 0, c1: 3 });
    expect(rangeOf(selectAll(10, 3))).toEqual({ r0: 0, r1: 9, c0: 0, c1: 2 });
    expect(clampSelection(selectAll(10, 3), 4, 2)).toEqual({ anchor: { row: 3, col: 1 }, focus: { row: 0, col: 0 } });
    expect(clampSelection(start, 0, 5)).toBeNull();
  });
  it("virtualizes rows and columns", () => {
    const offsets = columnOffsets([100, 50, 200, 80]);
    expect(offsets).toEqual([0, 100, 150, 350, 430]);
    expect(columnAt(offsets, 0)).toBe(0);
    expect(columnAt(offsets, 100)).toBe(1);
    expect(columnAt(offsets, 349)).toBe(2);
    expect(columnAt(offsets, 9999)).toBe(3);
    // 5,000 rows × 30 columns: only what is visible (plus overscan) is rendered
    const wide = columnOffsets(new Array(30).fill(120));
    const r = visibleRange({ top: 22 * 2500, left: 1200, width: 900, height: 600 }, 22, 5000, wide);
    expect(r.r0).toBe(2500 - 12);
    expect(r.r1 - r.r0).toBeLessThan(60);
    expect(r.c0).toBe(8);
    expect(r.c1 - r.c0).toBeLessThan(14);
    expect(visibleRange({ top: 0, left: 0, width: 900, height: 600 }, 22, 3, wide)).toMatchObject({ r0: 0, r1: 2 });
  });
});

describe("valueFormat", () => {
  it("prettyJson keeps every digit", () => {
    const src = '{"id":12345678901234567890,"price":1.10,"tags":["a","b"],"empty":{},"none":[ ],"s":"x,y:{z}\\"q"}';
    const out = prettyJson(src)!;
    expect(out).toBe([
      "{",
      '  "id": 12345678901234567890,',
      '  "price": 1.10,',
      '  "tags": [',
      '    "a",',
      '    "b"',
      "  ],",
      '  "empty": {},',
      '  "none": [],',
      '  "s": "x,y:{z}\\"q"',
      "}",
    ].join("\n"));
    expect(prettyJson("not json")).toBeNull();
    expect(prettyJson('{"a":')).toBeNull();
    expect(prettyJson("42")).toBeNull();
  });
  it("hexDump and binary cells", () => {
    expect(parseBinaryCell("0x89504E47")).toEqual({ hex: "89504E47", omittedBytes: 0 });
    expect(parseBinaryCell("0xFFEE…(+1000 bytes)")).toEqual({ hex: "FFEE", omittedBytes: 1000 });
    expect(parseBinaryCell("hello")).toBeNull();
    expect(hexDump("89504E470D0A1A0A0000000D4948445200")).toBe(
      "00000000  89 50 4E 47 0D 0A 1A 0A  00 00 00 0D 49 48 44 52  |.PNG........IHDR|\n" +
      "00000010  00                                                |.|");
  });
});
