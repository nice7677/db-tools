// Pure keymap of the shell (no React, no store) so it can be unit-tested.

export type ShortcutAction = "toggleDatabase" | "newConsole" | "gotoTable" | "closeTab" | "nextTab" | "prevTab" | "dataSources";

export interface KeyLike { code: string; key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }

/**
 * IntelliJ default keymap for the shell actions (macOS / Windows-Linux):
 * ⌘1 / Alt+1 Database tool window · ⇧⌘L / Ctrl+Shift+L New Query Console · ⌘O / Ctrl+N Go to Table ·
 * ⌘W / Ctrl+F4 Close Tab · ⌃Tab / ⌃⇧Tab next / previous tab · ⌘; / Ctrl+Alt+Shift+S Data Sources and Drivers.
 *
 * Every binding is a modifier chord, so plain typing in an input or in Monaco never triggers one.
 * Letters are matched by physical key (`code`) so they also work while a non-Latin input source is active.
 */
export function shortcutAction(e: KeyLike, mac: boolean): ShortcutAction | null {
  const mods = (meta: boolean, ctrl: boolean, alt: boolean, shift: boolean) =>
    e.metaKey === meta && e.ctrlKey === ctrl && e.altKey === alt && e.shiftKey === shift;

  if (e.key === "Tab" && e.ctrlKey && !e.metaKey && !e.altKey) return e.shiftKey ? "prevTab" : "nextTab";

  if (mac) {
    if (mods(true, false, false, false)) {
      if (e.code === "Digit1") return "toggleDatabase";
      if (e.code === "KeyO") return "gotoTable";
      if (e.code === "KeyW") return "closeTab";
      if (e.code === "Semicolon") return "dataSources";
    }
    if (mods(true, false, false, true) && e.code === "KeyL") return "newConsole";
    return null;
  }
  if (mods(false, false, true, false) && e.code === "Digit1") return "toggleDatabase";
  if (mods(false, true, false, false)) {
    if (e.code === "KeyN") return "gotoTable";
    if (e.code === "F4") return "closeTab";
  }
  if (mods(false, true, false, true) && e.code === "KeyL") return "newConsole";
  if (mods(false, true, true, true) && e.code === "KeyS") return "dataSources";
  return null;
}

/** Shortcut text for tooltips and the empty-editor hints. */
export function shortcutLabels(mac: boolean): Record<ShortcutAction, string> {
  return mac
    ? { toggleDatabase: "⌘1", newConsole: "⇧⌘L", gotoTable: "⌘O", closeTab: "⌘W", nextTab: "⌃Tab", prevTab: "⌃⇧Tab", dataSources: "⌘;" }
    : { toggleDatabase: "Alt+1", newConsole: "Ctrl+Shift+L", gotoTable: "Ctrl+N", closeTab: "Ctrl+F4", nextTab: "Ctrl+Tab", prevTab: "Ctrl+Shift+Tab", dataSources: "Ctrl+Alt+Shift+S" };
}
