import { describe, expect, it } from "vitest";
import { firstKeyword, inspectStatement, isReadOnlyStatement, parseUse } from "./classify";
import { tokenize } from "./lex";
import { buildCountQuery, buildSearchQuery, buildSearchWhere, buildTableQuery, cleanWhere, likeEscape } from "./page";
import { isHexLiteral, isNumericLiteral, qualified, quoteIdent, quoteIdentIfNeeded, sqlLiteral, sqlString } from "./quote";
import { splitStatements, statementAt } from "./split";
import { categoryOfColumnType } from "./types";

const sqls = (text: string) => splitStatements(text).map((s) => s.sql);

describe("splitStatements", () => {
  it("semicolonInsideStringAndBacktick", () => {
    expect(sqls("SELECT ';' AS a, \";\" AS b, `we;ird` FROM t; SELECT 2")).toEqual(["SELECT ';' AS a, \";\" AS b, `we;ird` FROM t", "SELECT 2"]);
    // escaped quotes do not end the string
    expect(sqls("SELECT 'it''s; here', 'a\\'; b'; SELECT 2;")).toEqual(["SELECT 'it''s; here', 'a\\'; b'", "SELECT 2"]);
    // a doubled backtick stays inside the identifier
    expect(sqls("SELECT `a``;b` FROM t;SELECT 3")).toEqual(["SELECT `a``;b` FROM t", "SELECT 3"]);
    // block comment with a semicolon inside a statement
    expect(sqls("SELECT /* ; */ 1; SELECT 2")).toEqual(["SELECT /* ; */ 1", "SELECT 2"]);
  });

  it("dashDashCommentWithoutNewline", () => {
    expect(sqls("SELECT 1; -- done; really")).toEqual(["SELECT 1"]);
    expect(sqls("SELECT 1 -- trailing; comment")).toEqual(["SELECT 1"]);
    expect(sqls("SELECT 1;\n--")).toEqual(["SELECT 1"]);
    // `--` without a following space is arithmetic, not a comment
    expect(sqls("SELECT 5--3; SELECT 2")).toEqual(["SELECT 5--3", "SELECT 2"]);
    expect(sqls("-- only a comment")).toEqual([]);
  });

  it("hashComment", () => {
    expect(sqls("# header; with semicolon\nSELECT 1; # tail; x\nSELECT 2 # end")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(sqls("SELECT '#' , 1; SELECT 2")).toEqual(["SELECT '#' , 1", "SELECT 2"]);
  });

  it("delimiterBlock", () => {
    const text = [
      "SELECT 1;",
      "DELIMITER $$",
      "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END$$",
      "SELECT 3$$",
      "delimiter ;",
      "SELECT 4; SELECT 5",
    ].join("\n");
    expect(sqls(text)).toEqual(["SELECT 1", "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT 2; END", "SELECT 3", "SELECT 4", "SELECT 5"]);
    expect(sqls("DELIMITER //\nSELECT 1 //\nSELECT '//' //")).toEqual(["SELECT 1", "SELECT '//'"]);
  });

  it("reports offsets of each statement", () => {
    const text = "  SELECT 1 ;\n/* c */ SELECT 2;";
    for (const s of splitStatements(text)) expect(text.slice(s.start, s.end)).toBe(s.sql);
    expect(splitStatements(text).map((s) => [s.start, s.end])).toEqual([[2, 10], [21, 29]]);
  });

  it("keeps executable comments and survives unterminated input", () => {
    expect(sqls("/*!50000 DROP TABLE t */; SELECT 1")).toEqual(["/*!50000 DROP TABLE t */", "SELECT 1"]);
    expect(sqls("SELECT 'unterminated; SELECT 2")).toEqual(["SELECT 'unterminated; SELECT 2"]);
    expect(sqls("SELECT 1 /* open; SELECT 2")).toEqual(["SELECT 1"]);
    expect(sqls(";;  ;")).toEqual([]);
    expect(sqls("")).toEqual([]);
  });
});

describe("statementAt", () => {
  const text = "SELECT 1;\n\n  -- note\nSELECT 2;\nSELECT 3";
  //            0123456789 0 1234567890 1234567890 12345678
  it("caretBetweenStatements", () => {
    expect(statementAt(text, 3)?.sql).toBe("SELECT 1");
    expect(statementAt(text, 8)?.sql).toBe("SELECT 1"); // right before the `;`
    expect(statementAt(text, 9)?.sql).toBe("SELECT 1"); // right after the `;`
    expect(statementAt(text, 10)?.sql).toBe("SELECT 1"); // empty line between statements
    expect(statementAt(text, 15)?.sql).toBe("SELECT 1"); // inside the comment
    expect(statementAt(text, 21)?.sql).toBe("SELECT 2"); // first character of the next statement
    expect(statementAt(text, text.length)?.sql).toBe("SELECT 3");
  });
  it("falls back to the first statement before any, and null when empty", () => {
    expect(statementAt("\n\n  SELECT 1; SELECT 2", 0)?.sql).toBe("SELECT 1");
    expect(statementAt("  -- nothing", 3)).toBeNull();
    expect(statementAt("SELECT 1;   ", 12)?.sql).toBe("SELECT 1");
  });
});

describe("isReadOnlyStatement", () => {
  // the table from docs/superpowers/plans/2026-12-12-db-tools.md — the Rust guard is tested against the same rows
  const READ_ONLY = [
    "SELECT 1", "select * from t", "(SELECT 1) UNION (SELECT 2)",
    "SHOW TABLES", "DESCRIBE t", "DESC t", "EXPLAIN UPDATE t SET a=1",
    "USE shop", "SET @a = 1", "SET NAMES utf8mb4",
    "WITH c AS (SELECT 1) SELECT * FROM c",
    "/* c */ -- x\nSELECT 1", "SELECT 'DELETE FROM t'",
    "TABLE t", "VALUES ROW(1)",
  ];
  const NOT_READ_ONLY = [
    "UPDATE t SET a=1", "DELETE FROM t", "INSERT INTO t VALUES (1)", "REPLACE INTO t VALUES (1)",
    "CREATE TABLE x (a int)", "DROP TABLE t", "ALTER TABLE t ADD b int", "TRUNCATE t",
    "SET GLOBAL max_connections = 10", "SET PERSIST x = 1", "SET @@global.x = 1",
    "WITH c AS (SELECT 1) DELETE FROM t WHERE id IN (SELECT * FROM c)",
    "/*!50000 DROP TABLE t */", "SELECT * FROM t INTO OUTFILE '/tmp/x'",
    "CALL p()", "ANALYZE UPDATE t SET a=1", "GRANT ALL ON *.* TO u", "LOCK TABLES t WRITE", "",
  ];
  it.each(READ_ONLY)("read-only: %s", (sql) => expect(isReadOnlyStatement(sql)).toBe(true));
  it.each(NOT_READ_ONLY)("not read-only: %s", (sql) => expect(isReadOnlyStatement(sql)).toBe(false));

  // The cases below mirror the tests of src-tauri/src/sql_guard.rs: the two guards run the same algorithm.
  const ro = (list: string[]) => { for (const sql of list) expect(isReadOnlyStatement(sql), sql).toBe(true); };
  const notRo = (list: string[]) => { for (const sql of list) expect(isReadOnlyStatement(sql), sql).toBe(false); };

  it("comments and whitespace before the keyword", () => {
    ro(["  \n\t select 1", "# note\nselect 1", "-- note\r\nselect 1", "/* a */ /* b */ ( ( select 1 ) )", "--\nselect 1", "select 1 -- trailing", "select 1;", "select 1 ; ; "]);
    notRo(["--x\nselect 1", "   ", "-- only a comment", "/* nothing */", ";", "((("]);
  });

  it("executable comments anywhere are not read-only", () => {
    notRo(["SELECT 1 /*! , sleep(1) */", "SELECT /*!80000 1 */", "/*M!100100 DROP TABLE t */", "SELECT 1 /*m! x */", "SELECT 1 /*!*/"]);
    ro(["SELECT /*+ MAX_EXECUTION_TIME(1000) */ * FROM t /* done */", "SELECT '/*! DROP TABLE t */'"]);
  });

  it("keywords inside strings, identifiers and comments do not count", () => {
    ro([
      "SELECT 'x INTO OUTFILE y'", "SELECT `into` FROM `delete`", "SELECT 1 /* INTO OUTFILE */", 'SELECT "; DROP TABLE t"',
      "SELECT 'it''s; fine', 'a\\\; b'", "WITH c AS (SELECT 'DELETE' AS `update`) SELECT * FROM c", "SET @a = 'GLOBAL'",
    ]);
  });

  it("SELECT … INTO is not read-only", () => {
    notRo(["SELECT 1 INTO @a", "SELECT a FROM t INTO DUMPFILE '/tmp/x'", "select 1 into outfile 'x'", "TABLE t INTO OUTFILE '/tmp/x'", "(SELECT 1 INTO OUTFILE 'x')"]);
  });

  it("WITH and EXPLAIN follow the inner statement", () => {
    ro([
      "WITH RECURSIVE n AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 5) SELECT * FROM n",
      "WITH c AS (SELECT 1) SELECT * FROM c FOR UPDATE",
      "WITH c AS (SELECT REPLACE('a', 'a', 'b'), INSERT('abc', 1, 1, 'x')) SELECT * FROM c",
      "EXPLAIN SELECT * FROM t", "EXPLAIN FORMAT=JSON DELETE FROM t", "EXPLAIN ANALYZE SELECT * FROM t", "DESC ANALYZE SELECT * FROM t FOR UPDATE",
      "EXPLAIN ANALYZE FORMAT=TREE SELECT * FROM t",
    ]);
    notRo([
      "WITH c AS (SELECT 1) UPDATE t SET a = 1", "with c as (select 1) insert into t select * from c", "WITH c AS (SELECT 1) REPLACE INTO t SELECT * FROM c",
      "EXPLAIN ANALYZE DELETE t1 FROM t1 JOIN t2 ON t1.a = t2.a", "explain analyze update t set a = 1", "DESCRIBE ANALYZE DELETE FROM t",
      "WITH c AS (SELECT 1) SELECT * FROM c INTO OUTFILE '/tmp/x'",
    ]);
  });

  it("SET statements", () => {
    ro(["SET @a = 1, @b = 'x'", "SET NAMES utf8mb4", "SET SESSION sql_mode = 'ANSI_QUOTES'", "SET autocommit = 1", "SET @@session.max_execution_time = 1000", "SET CHARACTER SET utf8mb4"]);
    notRo([
      "SET GLOBAL x = 1", "set @@GLOBAL.x = 1", "SET @@global . x = 1", "SET @a = 1, GLOBAL x = 2", "SET PERSIST_ONLY x = 1", "SET @@persist.x = 1",
      // these would undo a read-only session
      "SET SESSION TRANSACTION READ WRITE", "SET TRANSACTION READ WRITE", "SET transaction_read_only = 0", "SET @@session.transaction_read_only = OFF", "SET SESSION tx_read_only = 0",
      // writes in disguise
      "SET PASSWORD = 'x'", "SET PASSWORD FOR 'u'@'%' = 'x'", "SET DEFAULT ROLE r TO u", "SET ROLE r", "SET STATEMENT max_statement_time = 1 FOR DELETE FROM t",
    ]);
  });

  it("transaction control and everything else is not read-only", () => {
    notRo([
      "BEGIN", "START TRANSACTION READ WRITE", "COMMIT", "ROLLBACK", "DO SLEEP(1)", "KILL 1", "FLUSH TABLES", "OPTIMIZE TABLE t", "ANALYZE TABLE t",
      "LOAD DATA INFILE 'x' INTO TABLE t", "RENAME TABLE a TO b", "CREATE VIEW v AS SELECT 1", "HANDLER t OPEN", "PREPARE s FROM 'DELETE FROM t'", "EXECUTE s",
      "XA START 'x'", "INSTALL PLUGIN x SONAME 'y'", "SHUTDOWN", "selectx 1",
    ]);
  });

  it("several statements are detected", () => {
    for (const sql of ["SELECT 1; DROP TABLE t", "SELECT 1;SELECT 2", "SELECT 1; -- c\n SELECT 2", "SELECT 1 /*! ; DROP TABLE t */", ";SELECT 1"]) {
      expect(inspectStatement(sql).multiple, sql).toBe(true);
      expect(isReadOnlyStatement(sql), sql).toBe(false);
    }
    for (const sql of ["SELECT 1;", "SELECT ';' ; ", "SELECT 1 -- ; not a delimiter", "SELECT `a;b` /* ; */ FROM t # ;"]) {
      expect(inspectStatement(sql).multiple, sql).toBe(false);
    }
  });

  it("backslash ambiguity is resolved pessimistically", () => {
    // with NO_BACKSLASH_ESCAPES the string ends at \' and the server would see a second statement
    const a = "SELECT '\\'; DROP TABLE t; -- '";
    expect(inspectStatement(a).multiple).toBe(true);
    expect(isReadOnlyStatement(a)).toBe(false);
    // ANSI_QUOTES: "..." is an identifier without backslash escapes
    const b = 'SELECT "\\"; DELETE FROM t; -- "';
    expect(inspectStatement(b).multiple).toBe(true);
    expect(isReadOnlyStatement(b)).toBe(false);
    // an unterminated quote swallows the rest under every reading
    expect(isReadOnlyStatement("SELECT 'abc; DROP TABLE t")).toBe(true);
  });

  it("reports the first keyword", () => {
    expect(inspectStatement(" /* x */ (select 1)").keyword).toBe("SELECT");
    expect(inspectStatement("set @a = 1").keyword).toBe("SET");
    expect(inspectStatement("").keyword).toBeNull();
    expect(inspectStatement("'x'").keyword).toBeNull();
  });

  it("parseUse / firstKeyword", () => {
    expect(parseUse("USE shop")).toBe("shop");
    expect(parseUse("use `my``db`;")).toBe("my`db");
    expect(parseUse("/* x */ USE blog -- y")).toBe("blog");
    expect(parseUse("SELECT 1")).toBeNull();
    expect(parseUse("USE a b")).toBeNull();
    expect(firstKeyword("-- c\n(select 1)")).toBe("SELECT");
    expect(firstKeyword("")).toBe("");
  });
});

describe("quote", () => {
  it("quoteIdentEscapesBacktick", () => {
    expect(quoteIdent("orders")).toBe("`orders`");
    expect(quoteIdent("weird`name")).toBe("`weird``name`");
    expect(quoteIdent("``")).toBe("``````");
    expect(quoteIdent("주문 내역")).toBe("`주문 내역`");
    expect(qualified("my.db", "order")).toBe("`my.db`.`order`");
  });
  it("quotes by hand only when needed", () => {
    expect(quoteIdentIfNeeded("customer_id")).toBe("customer_id");
    expect(quoteIdentIfNeeded("order")).toBe("`order`");
    expect(quoteIdentIfNeeded("Select")).toBe("`Select`");
    expect(quoteIdentIfNeeded("1st")).toBe("`1st`");
    expect(quoteIdentIfNeeded("한글")).toBe("`한글`");
    expect(quoteIdentIfNeeded("a b")).toBe("`a b`");
  });
  it("sqlString escapes quote and backslash", () => {
    expect(sqlString("it's")).toBe("'it''s'");
    expect(sqlString("C:\\dir")).toBe("'C:\\\\dir'");
    expect(sqlString("\\'")).toBe("'\\\\'''");
    expect(sqlString("line1\nline2")).toBe("'line1\nline2'");
    expect(sqlString("")).toBe("''");
    // the literal is one string token again
    for (const v of ["it's", "\\", "a\\'b", "'; DROP TABLE t; --", "''", "\\\\'"]) {
      const lit = sqlString(v);
      expect(tokenize(lit).map((t) => t.type)).toEqual(["string"]);
    }
  });
  it("sqlLiteral follows the column category and keeps digits", () => {
    expect(sqlLiteral(null, "text")).toBe("NULL");
    expect(sqlLiteral("18446744073709551615", "number")).toBe("18446744073709551615");
    expect(sqlLiteral("-12.500000000000000000000000000001", "number")).toBe("-12.500000000000000000000000000001");
    expect(sqlLiteral("1e10", "number")).toBe("1e10");
    expect(sqlLiteral("1 OR 1=1", "number")).toBe("'1 OR 1=1'");
    expect(sqlLiteral("", "number")).toBe("''");
    expect(sqlLiteral("007", "text")).toBe("'007'");
    expect(sqlLiteral("NULL", "text")).toBe("'NULL'");
    expect(sqlLiteral("0x89504E47", "binary")).toBe("0x89504E47");
    expect(sqlLiteral("0x", "binary")).toBe("''");
    expect(sqlLiteral("0x8950…(+12 bytes)", "binary")).toBe("'0x8950…(+12 bytes)'");
    expect(sqlLiteral("2026-01-01 00:00:00", "datetime")).toBe("'2026-01-01 00:00:00'");
    expect(sqlLiteral('{"a":1}', "json")).toBe("'{\"a\":1}'");
    expect(isNumericLiteral("1.")).toBe(true);
    expect(isNumericLiteral("0x10")).toBe(false);
    expect(isNumericLiteral(" 1")).toBe(false);
    expect(isHexLiteral("0xABC")).toBe(false);
  });
});

describe("page", () => {
  it("buildTableQuery quotes names and pages", () => {
    expect(buildTableQuery({ schema: "shop", table: "orders", limit: 501 })).toBe("SELECT * FROM `shop`.`orders`\nLIMIT 501");
    expect(buildTableQuery({ schema: "my.db", table: "we`ird", where: " status = 'NEW' ; ", limit: 101, offset: 200 }))
      .toBe("SELECT * FROM `my.db`.`we``ird`\nWHERE status = 'NEW'\nLIMIT 101 OFFSET 200");
    // no limit = everything (export)
    expect(buildTableQuery({ schema: "s", table: "t", where: "", orderBy: [] })).toBe("SELECT * FROM `s`.`t`");
    // a trailing line comment in the condition cannot comment out the paging
    const q = buildTableQuery({ schema: "s", table: "t", where: "id > 5 -- recent", limit: 11 });
    expect(splitStatements(q)).toHaveLength(1);
    expect(q.endsWith("\nLIMIT 11")).toBe(true);
    expect(cleanWhere("WHERE a = 1;")).toBe("a = 1");
  });
  it("orderByMultipleColumns", () => {
    expect(buildTableQuery({ schema: "shop", table: "orders", orderBy: [{ column: "status", dir: "asc" }, { column: "ordered`at", dir: "desc" }], limit: 501, offset: 500 }))
      .toBe("SELECT * FROM `shop`.`orders`\nORDER BY `status` ASC, `ordered``at` DESC\nLIMIT 501 OFFSET 500");
  });
  it("buildCountQuery keeps the filter", () => {
    expect(buildCountQuery({ schema: "shop", table: "orders" })).toBe("SELECT COUNT(*) FROM `shop`.`orders`");
    expect(buildCountQuery({ schema: "shop", table: "orders", where: "qty > 1" })).toBe("SELECT COUNT(*) FROM `shop`.`orders`\nWHERE qty > 1");
  });
  it("likeEscapesPercentUnderscore", () => {
    expect(likeEscape("50%_off\\")).toBe("50\\%\\_off\\\\");
    const where = buildSearchWhere([{ name: "memo", text: true }], "50%_", "contains");
    // pattern 50\%\_ written as a string literal: every backslash doubled
    expect(where).toBe("`memo` LIKE '%50\\\\%\\\\_%'");
    expect(buildSearchWhere([{ name: "memo", text: true }], "it's", "contains")).toBe("`memo` LIKE '%it''s%'");
  });
  it("buildSearchQuery casts non-text columns and ORs the columns", () => {
    const columns = [{ name: "name", text: true }, { name: "id", text: false, numeric: true }, { name: "created`at", text: false }];
    expect(buildSearchQuery({ schema: "shop", table: "customers", columns, text: "42", mode: "contains", limit: 51 })).toBe(
      "SELECT * FROM `shop`.`customers`\nWHERE `name` LIKE '%42%' OR CAST(`id` AS CHAR) LIKE '%42%' OR CAST(`created``at` AS CHAR) LIKE '%42%'\nLIMIT 51");
    expect(buildSearchWhere(columns, "42", "exact")).toBe("`name` = '42' OR `id` = 42 OR CAST(`created``at` AS CHAR) = '42'");
    expect(buildSearchWhere(columns, "4%2", "exact")).toBe("`name` = '4%2' OR CAST(`id` AS CHAR) = '4%2' OR CAST(`created``at` AS CHAR) = '4%2'");
  });
});

describe("categoryOfColumnType", () => {
  it("maps DDL types", () => {
    expect(categoryOfColumnType("bigint(20) unsigned")).toBe("number");
    expect(categoryOfColumnType("decimal(65,30)")).toBe("number");
    expect(categoryOfColumnType("varchar(255)")).toBe("text");
    expect(categoryOfColumnType("enum('a','b')")).toBe("text");
    expect(categoryOfColumnType("longtext")).toBe("text");
    expect(categoryOfColumnType("datetime(6)")).toBe("datetime");
    expect(categoryOfColumnType("varbinary(16)")).toBe("binary");
    expect(categoryOfColumnType("mediumblob")).toBe("binary");
    expect(categoryOfColumnType("json")).toBe("json");
    expect(categoryOfColumnType("uuid")).toBe("other");
  });
});
