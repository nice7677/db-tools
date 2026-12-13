// Read-only classification of one SQL statement. This is the same algorithm as the backend's
// `sql_guard::inspect` (src-tauri/src/sql_guard.rs), kept in step with it: the console asks for confirmation
// exactly when the backend of a read-only data source would refuse.
//
// The decision is an allow-list on the first keyword after comments, whitespace and opening parentheses.
// Because the server's lexer depends on sql_mode (NO_BACKSLASH_ESCAPES, ANSI_QUOTES), the text is read under
// every interpretation of backslashes in quotes and must pass under all of them.
import { isPunct, keywordOf, tokenize } from "./lex";

type Tok = { t: "word"; w: string } | { t: "quoted" } | { t: "punct"; c: string } | { t: "semi" };

const isWordCode = (c: number) =>
  (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36 || c >= 0x80;

function lineEnd(s: string, from: number): number {
  const p = s.indexOf("\n", from);
  return p < 0 ? s.length : p + 1;
}

function lexGuard(sql: string, singleBackslash: boolean, doubleBackslash: boolean): { tokens: Tok[]; executableComment: boolean } {
  const tokens: Tok[] = [];
  let executableComment = false;
  const n = sql.length;
  let i = 0;
  while (i < n) {
    const ch = sql[i];
    const c = sql.charCodeAt(i);
    const next = sql[i + 1];
    if (c <= 0x20) { i++; continue; }
    if (ch === "#") { i = lineEnd(sql, i); continue; }
    if (ch === "-" && next === "-" && (i + 2 >= n || sql.charCodeAt(i + 2) <= 0x20)) { i = lineEnd(sql, i); continue; }
    if (ch === "/" && next === "*") {
      const third = sql[i + 2];
      const bang = third === "!" ? i + 3 : (third === "M" || third === "m") && sql[i + 3] === "!" ? i + 4 : -1;
      if (bang >= 0) {
        // executable comment: the server runs the contents, so they are lexed as code (its closing marker is skipped below)
        executableComment = true;
        let after = bang;
        while (after < n && sql[after] >= "0" && sql[after] <= "9") after++;
        i = after;
      } else {
        const end = sql.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
      }
      continue;
    }
    if (ch === "*" && next === "/") { i += 2; continue; }
    if (ch === "'" || ch === '"' || ch === "`") {
      const backslash = ch === "'" ? singleBackslash : ch === '"' ? doubleBackslash : false;
      i++;
      while (i < n) {
        if (sql[i] === "\\" && backslash) i += 2;
        else if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2; else break;
        } else i++;
      }
      i++;
      tokens.push({ t: "quoted" });
      continue;
    }
    if (ch === ";") { tokens.push({ t: "semi" }); i++; continue; }
    if (isWordCode(c)) {
      const start = i;
      while (i < n && isWordCode(sql.charCodeAt(i))) i++;
      tokens.push({ t: "word", w: sql.slice(start, i).toUpperCase() });
      continue;
    }
    tokens.push({ t: "punct", c: ch });
    i++;
  }
  return { tokens, executableComment };
}

const isWord = (t: Tok | undefined, w: string) => !!t && t.t === "word" && t.w === w;
const has = (stmt: Tok[], w: string) => stmt.some((t) => isWord(t, w));

/** A data-changing keyword anywhere (`INSERT(` and `REPLACE(` are string functions, `FOR UPDATE` is a locking read). */
function writes(stmt: Tok[]): boolean {
  return stmt.some((t, i) => {
    if (t.t !== "word") return false;
    if (t.w === "DELETE") return true;
    if (t.w === "INSERT" || t.w === "REPLACE") { const nx = stmt[i + 1]; return !(nx && nx.t === "punct" && nx.c === "("); }
    if (t.w === "UPDATE") return !isWord(stmt[i - 1], "FOR");
    return false;
  });
}

/**
 * SET of user variables and session settings is fine. Not fine: server-wide scope, statements that are really
 * writes (SET PASSWORD, SET DEFAULT ROLE), SET STATEMENT … FOR <any statement> (MariaDB), and anything that
 * could switch a read-only session back to read-write.
 */
const SET_FORBIDDEN = new Set(["GLOBAL", "PERSIST", "PERSIST_ONLY", "TRANSACTION", "TRANSACTION_READ_ONLY", "TX_READ_ONLY", "PASSWORD", "STATEMENT", "ROLE"]);

function readsOnly(keyword: string, stmt: Tok[]): boolean {
  // SELECT … INTO OUTFILE / DUMPFILE / @var, TABLE t INTO OUTFILE
  if (has(stmt, "INTO")) return false;
  switch (keyword) {
    case "SELECT": case "TABLE": case "VALUES": case "SHOW": case "USE":
      return true;
    // EXPLAIN ANALYZE (MySQL 8) runs the statement, so it is only as harmless as that statement
    case "EXPLAIN": case "DESCRIBE": case "DESC":
      return !has(stmt, "ANALYZE") || !writes(stmt);
    // WITH … SELECT reads; WITH … UPDATE / DELETE does not
    case "WITH":
      return !writes(stmt);
    case "SET":
      return !stmt.some((t) => t.t === "word" && SET_FORBIDDEN.has(t.w));
    default:
      return false;
  }
}

export interface Inspection {
  /** the statement can only read */
  readOnly: boolean;
  /** there is more text after a `;` */
  multiple: boolean;
  /** first keyword, upper case (null for empty text) */
  keyword: string | null;
}

function inspectMode(sql: string, singleBackslash: boolean, doubleBackslash: boolean): Inspection {
  const { tokens, executableComment } = lexGuard(sql, singleBackslash, doubleBackslash);
  let firstEnd = tokens.findIndex((t) => t.t === "semi");
  if (firstEnd < 0) firstEnd = tokens.length;
  const multiple = tokens.slice(firstEnd).some((t) => t.t !== "semi");
  const stmt = tokens.slice(0, firstEnd);
  let bodyStart = stmt.findIndex((t) => !(t.t === "punct" && t.c === "("));
  if (bodyStart < 0) bodyStart = stmt.length;
  const first = stmt[bodyStart];
  const keyword = first && first.t === "word" ? first.w : null;
  const readOnly = !executableComment && keyword !== null && readsOnly(keyword, stmt.slice(bodyStart));
  return { readOnly, multiple, keyword };
}

/** The statement as the server could read it under any sql_mode: read-only only if it is under all of them. */
export function inspectStatement(sql: string): Inspection {
  // default sql_mode · ANSI_QUOTES ("…" is an identifier) · NO_BACKSLASH_ESCAPES
  const out = inspectMode(sql, true, true);
  for (const [single, double] of [[true, false], [false, false]] as const) {
    const other = inspectMode(sql, single, double);
    out.readOnly = out.readOnly && other.readOnly;
    out.multiple = out.multiple || other.multiple;
  }
  return out;
}

/**
 * True when `sql` is exactly one statement that only reads — the console runs it without asking.
 * Passes every row of the table in docs/superpowers/plans/2026-12-12-db-tools.md, like the backend guard.
 */
export function isReadOnlyStatement(sql: string): boolean {
  const i = inspectStatement(sql);
  return i.readOnly && !i.multiple;
}

/** `USE x` / `` USE `x` `` → the schema name, otherwise null. */
export function parseUse(sql: string): string | null {
  const code = tokenize(sql).filter((t) => t.type !== "ws" && t.type !== "comment");
  if (keywordOf(sql, code[0]) !== "USE" || !code[1]) return null;
  if (code.slice(2).some((t) => !isPunct(sql, t, ";"))) return null;
  const t = code[1];
  if (t.type === "ident") return sql.slice(t.start + 1, t.end - 1).replace(/``/g, "`");
  return t.type === "word" ? sql.slice(t.start, t.end) : null;
}

/** First keyword of a statement, upper case ("" when there is none) — for titles and "does this change the schema". */
export function firstKeyword(sql: string): string {
  return inspectMode(sql, true, true).keyword ?? "";
}
