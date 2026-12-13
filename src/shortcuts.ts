import { useEffect } from "react";
import { ShortcutAction, shortcutAction, shortcutLabels } from "./components/keymap";
import { closeActiveTab, newQueryConsole, switchTab, toggleDatabaseToolWindow } from "./components/shellActions";
import { openDataSources, useDsDialog } from "./features/datasources/dialogStore";
import { useGoto } from "./features/goto/gotoStore";
import { isMac, useStore } from "./store";

/** Shortcut text for tooltips and the empty-editor hints. */
export const shortcutLabel = shortcutLabels(isMac);

export function runShortcut(action: ShortcutAction) {
  switch (action) {
    case "toggleDatabase": toggleDatabaseToolWindow(); break;
    case "newConsole": void newQueryConsole(); break;
    case "gotoTable": useGoto.getState().toggle(); break;
    case "closeTab": closeActiveTab(); break;
    case "nextTab": switchTab(1); break;
    case "prevTab": switchTab(-1); break;
    case "dataSources": openDataSources(); break;
  }
}

/**
 * Global shell shortcuts (see `components/keymap.ts`). All of them are modifier chords, so they are safe while
 * typing; ⌘Enter, ⌘F and the like belong to the console / grid and are deliberately not bound here.
 */
export function useShortcuts() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const action = shortcutAction(e, isMac);
      if (!action) return;
      // a modal dialog owns the keyboard; the Go to Table popup only reacts to its own shortcut (toggle)
      if (useStore.getState().dialog || useDsDialog.getState().request) return;
      if (useGoto.getState().open && action !== "gotoTable") return;
      e.preventDefault();
      e.stopPropagation(); // keep Monaco from also handling the chord (e.g. ⇧⌘L = select all occurrences)
      runShortcut(action);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);
}
