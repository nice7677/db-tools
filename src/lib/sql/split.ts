import { nextToken } from "./lex";

export interface Statement {
  /** the statement without its delimiter, leading/trailing whitespace and surrounding comments */
  sql: string;
  /** offsets of `sql` in the original text: `text.slice(start, end) === sql` */
  start: number;
  end: number;
}

/**
 * Splits a script into statements. `;` (or the delimiter set by a `DELIMITER xx` line, as in the mysql client)
 * separates statements unless it is inside a string, a quoted identifier or a comment.
 * Comments before a statement and after its last token are not part of it; text made only of comments yields nothing.
 */
export function splitStatements(text: string): Statement[] {
  const out: Statement[] = [];
  const n = text.length;
  let delim = ";";
  let start = -1;
  let end = -1;
  const flush = () => {
    if (start >= 0) out.push({ sql: text.slice(start, end), start, end });
    start = end = -1;
  };
  for (let i = 0; i < n;) {
    if (text.startsWith(delim, i)) { flush(); i += delim.length; continue; }
    const t = nextToken(text, i);
    if (t.type === "ws" || t.type === "comment") { i = t.end; continue; }
    if (start < 0 && t.type === "word" && t.end - t.start === 9 && text.slice(t.start, t.end).toUpperCase() === "DELIMITER") {
      // client command: the rest of the line names the new delimiter
      let eol = text.indexOf("\n", t.end);
      if (eol < 0) eol = n;
      const next = text.slice(t.end, eol).trim().split(/\s+/)[0];
      if (next) delim = next;
      i = eol;
      continue;
    }
    let stop = t.end;
    if (delim !== ";" && (t.type === "word" || t.type === "var" || t.type === "punct")) {
      // a custom delimiter such as `$$` or `//` can be glued to a word: END$$
      const k = text.indexOf(delim, t.start);
      if (k > t.start && k < stop) stop = k;
    }
    if (start < 0) start = t.start;
    end = stop;
    i = stop;
  }
  flush();
  return out;
}

/**
 * The statement to run for a caret at `offset`: the one the caret is in or touches; when the caret is in the
 * whitespace/comments between statements, the statement right before it (the first one if there is none before).
 */
export function statementAt(text: string, offset: number): Statement | null {
  const all = splitStatements(text);
  if (!all.length) return null;
  let before: Statement | null = null;
  for (const s of all) {
    if (offset >= s.start && offset <= s.end) return s;
    if (s.end < offset) before = s; else break;
  }
  return before ?? all[0];
}
