// A console's text and chosen schema survive a restart, stored per consoleId.
const PREFIX = "db-tools.console.";
const LIMIT_KEY = "db-tools.console.rowLimit";

export const ROW_LIMITS = [100, 500, 1000, 5000, 10000];

const textKey = (consoleId: string) => `${PREFIX}${consoleId}`;
const schemaKeyOf = (consoleId: string) => `${PREFIX}${consoleId}.schema`;

/** Saved text of a console; null for a console that has never been saved (then `initialSql` seeds it). */
export function loadConsoleText(consoleId: string): string | null {
  try { return localStorage.getItem(textKey(consoleId)); } catch { return null; }
}

export function saveConsoleText(consoleId: string, text: string): void {
  try { localStorage.setItem(textKey(consoleId), text); } catch { /* storage full or unavailable: the text lives on in memory */ }
}

/** undefined = never chosen (use the tab's schema); null = "no schema" was chosen. */
export function loadConsoleSchema(consoleId: string): string | null | undefined {
  try {
    const v = localStorage.getItem(schemaKeyOf(consoleId));
    return v === null ? undefined : v === "" ? null : v;
  } catch {
    return undefined;
  }
}

export function saveConsoleSchema(consoleId: string, schema: string | null): void {
  try { localStorage.setItem(schemaKeyOf(consoleId), schema ?? ""); } catch { /* storage unavailable */ }
}

/** The console tab was closed for good: drop what was saved for it. */
export function forgetConsole(consoleId: string): void {
  try {
    localStorage.removeItem(textKey(consoleId));
    localStorage.removeItem(schemaKeyOf(consoleId));
  } catch { /* storage unavailable */ }
}

export function loadRowLimit(): number {
  try {
    const n = Number(localStorage.getItem(LIMIT_KEY));
    return ROW_LIMITS.includes(n) ? n : 500;
  } catch {
    return 500;
  }
}

export function saveRowLimit(n: number): void {
  try { localStorage.setItem(LIMIT_KEY, String(n)); } catch { /* storage unavailable */ }
}
