// A small MySQL/MariaDB lexer — just enough to find statement boundaries, classify statements and
// drive completion. It never fails: unterminated strings/comments run to the end of the text.

export type TokenType =
  | "ws"
  // line comments (dash-dash-space, hash) and block comments
  | "comment"
  // executable comments (slash-star-bang, slash-star-M-bang): the server runs what is inside
  | "exec"
  /** '...' or "..." */
  | "string"
  /** `...` */
  | "ident"
  /** keyword, bare identifier or number */
  | "word"
  /** @user_var, @@system.var */
  | "var"
  /** any other single character */
  | "punct";

export interface Token { type: TokenType; start: number; end: number }

const isSpace = (c: string) => c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "\v" || c === "\u00a0";
const isDigit = (c: string) => c >= "0" && c <= "9";
const isWordChar = (c: string) =>
  (c >= "a" && c <= "z") || (c >= "A" && c <= "Z") || isDigit(c) || c === "_" || c === "$" || (c >= "\u0080" && c !== "\u00a0");

/** The token starting at `i` (`i < text.length`). */
export function nextToken(text: string, i: number): Token {
  const n = text.length;
  const c = text[i];
  const d = text[i + 1];
  if (isSpace(c)) {
    let j = i + 1;
    while (j < n && isSpace(text[j])) j++;
    return { type: "ws", start: i, end: j };
  }
  // `--` starts a comment only when followed by whitespace / a control character (or the end of the text)
  if ((c === "-" && d === "-" && (i + 2 >= n || text[i + 2] <= " ")) || c === "#") {
    let j = i + 1;
    while (j < n && text[j] !== "\n") j++;
    return { type: "comment", start: i, end: j };
  }
  if (c === "/" && d === "*") {
    const close = text.indexOf("*/", i + 2);
    const exec = text[i + 2] === "!" || (text[i + 2] === "M" && text[i + 3] === "!");
    return { type: exec ? "exec" : "comment", start: i, end: close < 0 ? n : close + 2 };
  }
  if (c === "'" || c === '"' || c === "`") {
    let j = i + 1;
    while (j < n) {
      const ch = text[j];
      if (ch === "\\" && c !== "`") { j += 2; continue; }
      if (ch === c) {
        if (text[j + 1] === c) { j += 2; continue; }
        j++;
        return { type: c === "`" ? "ident" : "string", start: i, end: j };
      }
      j++;
    }
    return { type: c === "`" ? "ident" : "string", start: i, end: n };
  }
  if (c === "@") {
    let j = i + 1;
    while (j < n && text[j] === "@") j++;
    while (j < n && (isWordChar(text[j]) || text[j] === ".")) j++;
    return { type: "var", start: i, end: j };
  }
  if (isWordChar(c)) {
    let j = i + 1;
    while (j < n && isWordChar(text[j])) j++;
    // 1.5 is one number; t1.col stays three tokens
    if (isDigit(c) && text[j] === "." && j + 1 < n && isDigit(text[j + 1])) {
      j++;
      while (j < n && isWordChar(text[j])) j++;
    }
    return { type: "word", start: i, end: j };
  }
  return { type: "punct", start: i, end: i + 1 };
}

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < text.length;) {
    const t = nextToken(text, i);
    out.push(t);
    i = t.end;
  }
  return out;
}

/** Tokens that are part of the statement: no whitespace, no plain comments. */
export function codeTokens(text: string): Token[] {
  return tokenize(text).filter((t) => t.type !== "ws" && t.type !== "comment");
}

export const tokenText = (text: string, t: Token) => text.slice(t.start, t.end);

/** Upper-cased text of a `word` token, "" for anything else. */
export const keywordOf = (text: string, t: Token | undefined) => (t && t.type === "word" ? text.slice(t.start, t.end).toUpperCase() : "");

export const isPunct = (text: string, t: Token | undefined, ch: string) => !!t && t.type === "punct" && text[t.start] === ch;

/** Name inside a backtick-quoted identifier token (or the bare word). */
export function identName(text: string, t: Token): string {
  const s = text.slice(t.start, t.end);
  if (t.type !== "ident") return s;
  return s.slice(1, s.endsWith("`") && s.length > 1 ? -1 : undefined).replace(/``/g, "`");
}
