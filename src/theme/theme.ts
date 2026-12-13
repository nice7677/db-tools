import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { monaco } from "../monacoSetup";
import { editorThemeFor, parsePref, Resolved, resolveTheme, ThemePref } from "./themeLogic";

const KEY = "db-tools.theme";
const media = typeof window !== "undefined" && window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;

function readPref(): ThemePref {
  try { return parsePref(localStorage.getItem(KEY)); } catch { return "light"; }
}

function apply(resolved: Resolved) {
  document.documentElement.dataset.theme = resolved;
  monaco.editor.setTheme(editorThemeFor(resolved));
  // native title bar follows the app theme (ignored outside Tauri)
  try { getCurrentWindow().setTheme(resolved).catch(() => {}); } catch { /* not in Tauri */ }
}

interface ThemeState { pref: ThemePref; resolved: Resolved; setPref(p: ThemePref): void }

const initialPref = readPref();
export const useTheme = create<ThemeState>((set) => ({
  pref: initialPref,
  resolved: resolveTheme(initialPref, !!media?.matches),
  setPref(pref) {
    try { localStorage.setItem(KEY, pref); } catch { /* storage unavailable: keep for this session */ }
    const resolved = resolveTheme(pref, !!media?.matches);
    set({ pref, resolved });
    apply(resolved);
  },
}));

apply(useTheme.getState().resolved);

// follow the OS when "system" is chosen
media?.addEventListener("change", () => {
  const { pref } = useTheme.getState();
  if (pref !== "system") return;
  const resolved = resolveTheme(pref, !!media?.matches);
  useTheme.setState({ resolved });
  apply(resolved);
});

// keep every window  in sync
window.addEventListener("storage", (e) => {
  if (e.key !== KEY) return;
  const pref = parsePref(e.newValue);
  const resolved = resolveTheme(pref, !!media?.matches);
  useTheme.setState({ pref, resolved });
  apply(resolved);
});

/** Monaco theme name for the current app theme. */
export function useEditorTheme(): string {
  return useTheme((s) => editorThemeFor(s.resolved));
}
