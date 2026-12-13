// What to suggest at a caret position in a SQL script — pure logic, no Monaco. The provider that feeds
// Monaco is in completionProvider.ts.
import type { TableColumns } from "../../api/types";
import { FUNCTIONS, KEYWORDS, RESERVED } from "../../lib/sql/keywords";
import { identName, isPunct, keywordOf, tokenize, type Token } from "../../lib/sql/lex";
import { splitStatements } from "../../lib/sql/split";

export interface TableRef { schema: string | null; table: string; alias: string | null }

const isName = (t: Token | undefined): t is Token => !!t && (t.type === "word" || t.type === "ident");

/**
 * Tables named after FROM / JOIN / UPDATE / INTO (with their aliases), in order of appearance.
 * Sub-queries are skipped as references but their own FROM clauses are found.
 */
export function extractTableRefs(sql: string): TableRef[] {
  const code = tokenize(sql).filter((t) => t.type !== "ws" && t.type !== "comment");
  const refs: TableRef[] = [];
  const name = (t: Token) => identName(sql, t);
  const reserved = (t: Token) => t.type === "word" && RESERVED.has(keywordOf(sql, t));
  for (let i = 0; i < code.length; i++) {
    const kw = keywordOf(sql, code[i]);
    if (kw !== "FROM" && kw !== "JOIN" && kw !== "UPDATE" && kw !== "INTO" && kw !== "STRAIGHT_JOIN") continue;
    let j = i + 1;
    for (;;) {
      const first = code[j];
      if (!isName(first) || reserved(first)) break;
      let schema: string | null = null;
      let table = name(first);
      j++;
      if (isPunct(sql, code[j], ".") && isName(code[j + 1])) { schema = table; table = name(code[j + 1]); j += 2; }
      let alias: string | null = null;
      if (keywordOf(sql, code[j]) === "AS" && isName(code[j + 1])) { alias = name(code[j + 1]); j += 2; }
      else if (isName(code[j]) && !reserved(code[j])) { alias = name(code[j]); j++; }
      refs.push({ schema, table, alias });
      // `FROM a, b` lists more tables; anything else ends this reference list
      if ((kw === "FROM" || kw === "UPDATE") && isPunct(sql, code[j], ",")) { j++; continue; }
      break;
    }
    i = j - 1;
  }
  return refs;
}

export type SuggestionKind = "column" | "table" | "view" | "schema" | "keyword" | "function";

export interface Suggestion {
  label: string;
  kind: SuggestionKind;
  /** shown dimmed next to the label: column type, owning table, … */
  detail?: string;
  /** lower sorts first */
  rank: number;
}

export interface CompletionSource {
  /** the console's current schema */
  schema: string | null;
  schemas: string[];
  /** cached tables + columns of a schema; undefined when not loaded yet */
  tablesOf(schema: string): TableColumns[] | undefined;
}

export interface CompletionResult {
  suggestions: Suggestion[];
  /** offset where the word being completed starts (the caret offset when nothing was typed yet) */
  from: number;
  /** the word started with a backtick: replace from the backtick and insert a quoted name */
  quoted: boolean;
  /** schemas whose metadata would improve the result but is not loaded */
  missing: string[];
}

const TABLE_CONTEXT = new Set(["FROM", "JOIN", "INTO", "UPDATE", "TABLE", "DESCRIBE", "DESC", "STRAIGHT_JOIN", "TRUNCATE"]);
const SCHEMA_CONTEXT = new Set(["USE", "DATABASE", "SCHEMA"]);
/** Offer the columns of every table (before a FROM clause exists) only while the schema is small. */
const ALL_COLUMNS_LIMIT = 3000;

const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function complete(text: string, offset: number, src: CompletionSource): CompletionResult {
  const none: CompletionResult = { suggestions: [], from: offset, quoted: false, missing: [] };
  // The statement the caret belongs to: the one it is in, or the one it follows with only whitespace/comments
  // in between (`SELECT * FROM |`). After a delimiter the caret starts a new, still empty statement.
  let base = 0;
  let fragment = text.slice(0, offset);
  let statement = fragment;
  let owner: { sql: string; start: number; end: number } | undefined;
  for (const s of splitStatements(text)) { if (s.start <= offset) owner = s; else break; }
  if (owner) {
    const gap = offset <= owner.end ? [] : tokenize(text.slice(owner.end, offset)).filter((t) => t.type !== "ws" && t.type !== "comment");
    if (gap.length === 0) {
      base = owner.start;
      fragment = text.slice(base, offset);
      statement = owner.sql;
    } else {
      base = owner.end + gap[gap.length - 1].end;
      fragment = text.slice(base, offset);
      statement = fragment;
    }
  }
  const before = tokenize(fragment);
  const last = before[before.length - 1];

  // inside a string or a comment: nothing to complete
  if (last && last.end === fragment.length) {
    if (last.type === "comment" && !(fragment.startsWith("/*", last.start) && fragment.endsWith("*/") && last.end - last.start >= 4)) return none;
    if (last.type === "string") {
      const q = fragment[last.start];
      const closed = last.end - last.start >= 2 && fragment[last.end - 1] === q && fragment[last.end - 2] !== "\\";
      if (!closed) return none;
    }
  }

  const code = before.filter((t) => t.type !== "ws" && t.type !== "comment");
  let k = code.length - 1;
  let from = offset;
  let quoted = false;
  const tail = code[k];
  if (tail && tail.end === fragment.length && (tail.type === "word" || tail.type === "ident")) {
    const raw = fragment.slice(tail.start, tail.end);
    if (tail.type === "ident" && raw.length > 1 && raw.endsWith("`")) return none; // a finished `name`
    if (tail.type === "word" && /^\d/.test(raw)) return none; // typing a number
    from = base + tail.start;
    quoted = tail.type === "ident";
    k--;
  }
  // qualifier chain before the word: a.  or  a.b.
  const quals: string[] = [];
  while (isPunct(fragment, code[k], ".") && isName(code[k - 1])) {
    quals.unshift(identName(fragment, code[k - 1]));
    k -= 2;
  }
  if (isPunct(fragment, code[k], ".")) return { ...none, from, quoted }; // `1.` or `).`: not a name

  const refs = extractTableRefs(statement);
  const missing: string[] = [];
  const tables = (schema: string | null): TableColumns[] => {
    if (!schema) return [];
    const t = src.tablesOf(schema);
    if (!t && !missing.includes(schema)) missing.push(schema);
    return t ?? [];
  };
  const findTable = (schema: string | null, table: string) => tables(schema).find((t) => eq(t.table, table));
  const columnsOf = (t: TableColumns, rank: number, withTable: boolean): Suggestion[] =>
    t.columns.map((c) => ({ label: c.name, kind: "column", detail: withTable ? `${t.table} · ${c.columnType}` : c.columnType, rank }));
  const tableItems = (schema: string | null, rank: number): Suggestion[] =>
    tables(schema).map((t) => ({ label: t.table, kind: t.kind === "view" ? "view" : "table", detail: t.kind === "view" ? "view" : schema ?? undefined, rank }));

  const out: Suggestion[] = [];
  if (quals.length >= 2) {
    // schema.table.<column>
    const t = findTable(quals[quals.length - 2], quals[quals.length - 1]);
    if (t) out.push(...columnsOf(t, 0, false));
  } else if (quals.length === 1) {
    const q = quals[0];
    const ref = refs.find((r) => r.alias !== null && eq(r.alias, q)) ?? refs.find((r) => r.alias === null && eq(r.table, q)) ?? refs.find((r) => eq(r.table, q));
    const schemaName = src.schemas.find((s) => eq(s, q));
    const t = ref ? findTable(ref.schema ?? src.schema, ref.table) : undefined;
    if (t) out.push(...columnsOf(t, 0, false));
    else if (schemaName) out.push(...tableItems(schemaName, 0));
    else {
      // `orders.` typed before the FROM clause exists
      const direct = findTable(src.schema, q);
      if (direct) out.push(...columnsOf(direct, 0, false));
    }
  } else {
    const prev = keywordOf(fragment, code[k]);
    const inFromList = isPunct(fragment, code[k], ",") && lastClause(fragment, code, k) === "FROM";
    if (SCHEMA_CONTEXT.has(prev)) {
      out.push(...src.schemas.map((s): Suggestion => ({ label: s, kind: "schema", rank: 0 })));
    } else if (TABLE_CONTEXT.has(prev) || inFromList) {
      out.push(...tableItems(src.schema, 0));
      out.push(...src.schemas.map((s): Suggestion => ({ label: s, kind: "schema", rank: 1 })));
      out.push(...KEYWORDS.map((w): Suggestion => ({ label: w, kind: "keyword", rank: 3 })));
    } else {
      const seen = new Set<string>();
      for (const r of refs) {
        const t = findTable(r.schema ?? src.schema, r.table);
        if (!t) continue;
        const id = `${r.schema ?? ""}.${t.table}`.toLowerCase();
        if (!seen.has(id)) { seen.add(id); out.push(...columnsOf(t, 0, refs.length > 1)); }
        if (r.alias) out.push({ label: r.alias, kind: "table", detail: `alias of ${t.table}`, rank: 1 });
      }
      const all = tables(src.schema);
      if (!refs.length && all.reduce((n, t) => n + t.columns.length, 0) <= ALL_COLUMNS_LIMIT) {
        for (const t of all) out.push(...columnsOf(t, 2, true));
      }
      out.push(...tableItems(src.schema, refs.length ? 3 : 1));
      out.push(...KEYWORDS.map((w): Suggestion => ({ label: w, kind: "keyword", rank: 4 })));
      out.push(...FUNCTIONS.map((f): Suggestion => ({ label: f, kind: "function", rank: 5 })));
      out.push(...src.schemas.map((s): Suggestion => ({ label: s, kind: "schema", rank: 6 })));
    }
  }
  return { suggestions: out, from, quoted, missing };
}

/** The clause keyword governing position `k` at the same parenthesis depth (FROM, WHERE, SELECT, …). */
function lastClause(text: string, code: Token[], k: number): string {
  let depth = 0;
  for (let i = k; i >= 0; i--) {
    const t = code[i];
    if (isPunct(text, t, ")")) depth++;
    else if (isPunct(text, t, "(")) { if (depth === 0) return ""; depth--; }
    else if (depth === 0 && t.type === "word") {
      const w = keywordOf(text, t);
      if (w === "FROM" || w === "WHERE" || w === "SELECT" || w === "ON" || w === "SET" || w === "GROUP" || w === "ORDER" || w === "HAVING" || w === "VALUES" || w === "JOIN" || w === "USING") return w;
    }
  }
  return "";
}
