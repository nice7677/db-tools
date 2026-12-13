export type ThemePref = "light" | "dark" | "system";
export type Resolved = "light" | "dark";

/** Stored preference; anything unknown falls back to light (the default). */
export function parsePref(v: string | null): ThemePref {
  return v === "dark" || v === "system" || v === "light" ? v : "light";
}

export function resolveTheme(pref: ThemePref, systemDark: boolean): Resolved {
  return pref === "system" ? (systemDark ? "dark" : "light") : pref;
}

export function editorThemeFor(t: Resolved): string {
  return t === "light" ? "intellij-light" : "intellij-dark";
}
