// Formatting for the value viewer: JSON re-indented without touching a single digit, binary as a hex dump.

/**
 * Re-indents JSON text. Returns null when the text is not a JSON object/array.
 * Works on the characters, not on parsed values, so `12345678901234567890` and `1.10` stay exactly as stored.
 */
export function prettyJson(text: string, indent = "  "): string | null {
  const t = text.trim();
  if (t.length < 2 || (t[0] !== "{" && t[0] !== "[")) return null;
  try { JSON.parse(t); } catch { return null; }
  const out: string[] = [];
  const n = t.length;
  let depth = 0;
  const isWs = (c: string) => c === " " || c === "\n" || c === "\r" || c === "\t";
  for (let i = 0; i < n;) {
    const c = t[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && t[j] !== '"') j += t[j] === "\\" ? 2 : 1;
      out.push(t.slice(i, j + 1));
      i = j + 1;
    } else if (isWs(c)) {
      i++;
    } else if (c === "{" || c === "[") {
      let j = i + 1;
      while (j < n && isWs(t[j])) j++;
      if (t[j] === "}" || t[j] === "]") { out.push(c + t[j]); i = j + 1; continue; }
      depth++;
      out.push(c, "\n", indent.repeat(depth));
      i++;
    } else if (c === "}" || c === "]") {
      depth = Math.max(0, depth - 1);
      out.push("\n", indent.repeat(depth), c);
      i++;
    } else if (c === ",") {
      out.push(",\n", indent.repeat(depth));
      i++;
    } else if (c === ":") {
      out.push(": ");
      i++;
    } else {
      // a number or literal: copy it verbatim
      let j = i + 1;
      while (j < n && !isWs(t[j]) && !'{}[],:"'.includes(t[j])) j++;
      out.push(t.slice(i, j));
      i = j;
    }
  }
  return out.join("");
}

export interface BinaryCell {
  /** hex digits without the `0x` prefix */
  hex: string;
  /** bytes the backend left out of an oversized value */
  omittedBytes: number;
}

/** Binary cells arrive as `0x` + upper-case hex, cut off with `…(+N bytes)` when large. */
export function parseBinaryCell(v: string): BinaryCell | null {
  const m = /^0x((?:[0-9A-Fa-f]{2})*)(?:…\(\+(\d+) bytes\))?$/.exec(v);
  return m ? { hex: m[1], omittedBytes: m[2] ? Number(m[2]) : 0 } : null;
}

/** Classic dump: offset, 16 bytes in hex, printable ASCII. */
export function hexDump(hex: string, perLine = 16): string {
  const lines: string[] = [];
  const bytes = hex.length >> 1;
  for (let off = 0; off < bytes; off += perLine) {
    const cells: string[] = [];
    let ascii = "";
    for (let i = 0; i < perLine; i++) {
      if (i === perLine / 2) cells.push("");
      if (off + i >= bytes) { cells.push("  "); continue; }
      const h = hex.substr((off + i) * 2, 2).toUpperCase();
      const code = parseInt(h, 16);
      cells.push(h);
      ascii += code >= 0x20 && code < 0x7f ? String.fromCharCode(code) : ".";
    }
    lines.push(`${off.toString(16).padStart(8, "0")}  ${cells.join(" ")}  |${ascii}|`);
  }
  return lines.join("\n");
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}
