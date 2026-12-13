// CONTRACT FILE — app-wide state: data sources, connections, editor tabs, balloons, menus, dialogs.
// Feature-specific state lives in the feature's own zustand store.
import { create } from "zustand";
import { api, asDbError, errText, newId } from "./api/db";
import type { DataSource, ServerInfo } from "./api/types";
import { Tab, TabSpec, tabKey, tabTitle } from "./tabs";

export type NoteKind = "success" | "error" | "info" | "warning";
export interface Note { id: number; kind: NoteKind; title: string; body?: string }
export interface MenuItem { label?: string; shortcut?: string; danger?: boolean; disabled?: boolean; separator?: boolean; onClick?: () => void; submenu?: MenuItem[] }

export type ConnState =
  | { status: "connecting" }
  | { status: "connected"; info: ServerInfo }
  | { status: "error"; message: string };

interface DialogReq {
  kind: "confirm" | "prompt";
  title: string;
  message?: string;
  okLabel?: string;
  danger?: boolean;
  initial?: string;
  /** prompt: mask the input and allow an empty value */
  password?: boolean;
  checkbox?: string;
  checkedDefault?: boolean;
  resolve: (v: { ok: boolean; value: string; checked: boolean }) => void;
}

const TABS_KEY = "db-tools.tabs";
let seq = 1;

interface AppState {
  dataSources: DataSource[];
  /** absent = disconnected */
  connections: Record<string, ConnState>;
  tabs: Tab[];
  activeTabId: string | null;
  leftTool: "database" | null;
  notes: Note[];
  menu: { x: number; y: number; items: MenuItem[] } | null;
  dialog: DialogReq | null;

  loadDataSources(): Promise<void>;
  /** Connects (asking for the password when it is not stored). Resolves false if it failed or was cancelled. */
  connect(dsId: string): Promise<boolean>;
  /** Like `connect`, but resolves true right away when already connected. */
  ensureConnected(dsId: string): Promise<boolean>;
  disconnect(dsId: string): Promise<void>;

  /** Opens the tab, or activates the existing tab with the same `tabKey`. */
  openTab(spec: TabSpec, title?: string): void;
  /** Opens a new query console tab named console, console_1, … */
  newConsole(dsId: string, schema?: string | null, initialSql?: string): void;
  closeTab(id: string): void;
  closeTabs(ids: string[]): void;
  setActiveTab(id: string): void;
  setLeftTool(t: "database" | null): void;

  notify(kind: NoteKind, title: string, body?: string): void;
  dismiss(id: number): void;
  showMenu(x: number, y: number, items: MenuItem[]): void;
  hideMenu(): void;
}

function loadTabs(): { tabs: Tab[]; activeTabId: string | null } {
  try {
    const v = JSON.parse(localStorage.getItem(TABS_KEY) ?? "null");
    if (v && Array.isArray(v.tabs)) {
      const tabs = (v.tabs as Tab[]).filter((t) => t && t.spec && typeof t.id === "string");
      return { tabs, activeTabId: tabs.some((t) => t.id === v.activeTabId) ? v.activeTabId : tabs[0]?.id ?? null };
    }
  } catch { /* nothing saved, or storage unavailable */ }
  return { tabs: [], activeTabId: null };
}

export const useStore = create<AppState>((set, get) => ({
  dataSources: [],
  connections: {},
  ...loadTabs(),
  leftTool: "database",
  notes: [],
  menu: null,
  dialog: null,

  async loadDataSources() {
    try {
      set({ dataSources: await api.dsList() });
    } catch (e) {
      get().notify("error", "Failed to load data sources", errText(e));
    }
  },

  async connect(dsId) {
    const ds = get().dataSources.find((d) => d.id === dsId);
    const setConn = (c: ConnState | null) => {
      const next = { ...get().connections };
      if (c) next[dsId] = c; else delete next[dsId];
      set({ connections: next });
    };
    setConn({ status: "connecting" });
    let password: string | null = null;
    for (;;) {
      try {
        const info = await api.connect(dsId, password);
        setConn({ status: "connected", info });
        return true;
      } catch (e) {
        const err = asDbError(e);
        if (err.code === "PASSWORD_REQUIRED" && password === null) {
          const r = await promptDialog(`Connect to ${ds?.name ?? "data source"}`, `Password for ${ds?.user ?? "user"}@${ds?.host ?? ""}`, "", { password: true, okLabel: "Connect" });
          if (!r) { setConn(null); return false; }
          password = r.value;
          continue;
        }
        setConn({ status: "error", message: errText(e) });
        get().notify("error", `Cannot connect to ${ds?.name ?? "data source"}`, errText(e));
        return false;
      }
    }
  },
  async ensureConnected(dsId) {
    const c = get().connections[dsId];
    if (c?.status === "connected") return true;
    if (c?.status === "connecting") {
      return new Promise<boolean>((resolve) => {
        const un = useStore.subscribe((s) => {
          const now = s.connections[dsId];
          if (now?.status === "connecting") return;
          un();
          resolve(now?.status === "connected");
        });
      });
    }
    return get().connect(dsId);
  },
  async disconnect(dsId) {
    try { await api.disconnect(dsId); } catch { /* already gone */ }
    const next = { ...get().connections };
    delete next[dsId];
    set({ connections: next });
  },

  openTab(spec, title) {
    const id = tabKey(spec);
    if (get().tabs.some((t) => t.id === id)) set({ activeTabId: id });
    else set({ tabs: [...get().tabs, { id, title: title ?? tabTitle(spec), spec }], activeTabId: id });
  },
  newConsole(dsId, schema = null, initialSql) {
    const used = new Set(get().tabs.filter((t) => t.spec.kind === "console" && t.spec.dsId === dsId).map((t) => t.title));
    let title = "console";
    for (let n = 1; used.has(title); n++) title = `console_${n}`;
    const ds = get().dataSources.find((d) => d.id === dsId);
    get().openTab({ kind: "console", dsId, consoleId: newId(), schema: schema ?? ds?.database ?? null, initialSql }, title);
  },
  closeTab(id) { get().closeTabs([id]); },
  closeTabs(ids) {
    const before = get().tabs;
    const tabs = before.filter((t) => !ids.includes(t.id));
    let activeTabId = get().activeTabId;
    if (activeTabId && ids.includes(activeTabId)) {
      // like IntelliJ: fall back to the nearest surviving tab on the left, else the first on the right
      const at = before.findIndex((t) => t.id === activeTabId);
      const left = before.slice(0, at).reverse().find((t) => !ids.includes(t.id));
      const right = before.slice(at + 1).find((t) => !ids.includes(t.id));
      activeTabId = (left ?? right)?.id ?? null;
    }
    set({ tabs, activeTabId });
  },
  setActiveTab(id) { set({ activeTabId: id }); },
  setLeftTool(t) { set({ leftTool: t }); },

  notify(kind, title, body) {
    const id = seq++;
    set({ notes: [...get().notes, { id, kind, title, body }] });
    if (kind !== "error") setTimeout(() => get().dismiss(id), 5000);
  },
  dismiss(id) { set({ notes: get().notes.filter((n) => n.id !== id) }); },
  showMenu(x, y, items) { set({ menu: { x, y, items } }); },
  hideMenu() { set({ menu: null }); },
}));

// open tabs survive a restart (a console's text is stored by the console feature under its consoleId)
useStore.subscribe((s, prev) => {
  if (s.tabs === prev.tabs && s.activeTabId === prev.activeTabId) return;
  try {
    // `initialSql` has been consumed by the time a tab is restored
    const tabs = s.tabs.map((t) => (t.spec.kind === "console" ? { ...t, spec: { ...t.spec, initialSql: undefined } } : t));
    localStorage.setItem(TABS_KEY, JSON.stringify({ tabs, activeTabId: s.activeTabId }));
  } catch { /* storage unavailable */ }
});

function openDialog(req: Omit<DialogReq, "resolve">) {
  return new Promise<{ ok: boolean; value: string; checked: boolean }>((resolve) => {
    useStore.setState({ dialog: { ...req, resolve } });
  });
}

export async function confirmDialog(title: string, message: string, opts: { okLabel?: string; danger?: boolean } = {}) {
  return (await openDialog({ kind: "confirm", title, message, ...opts })).ok;
}

export async function promptDialog(title: string, message: string, initial = "", opts: { okLabel?: string; password?: boolean; checkbox?: string; checkedDefault?: boolean } = {}) {
  const r = await openDialog({ kind: "prompt", title, message, initial, ...opts });
  return r.ok ? { value: r.value, checked: r.checked } : null;
}

/** Run an action, showing an error balloon on failure. Returns true on success. */
export async function attempt(title: string, f: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await f();
    if (success) useStore.getState().notify("success", success);
    return true;
  } catch (e) {
    useStore.getState().notify("error", title, errText(e));
    return false;
  }
}

/** The data source of a tab, or undefined once it has been removed. */
export function useDataSource(dsId: string): DataSource | undefined {
  return useStore((s) => s.dataSources.find((d) => d.id === dsId));
}

/** Connection state of a data source; undefined = disconnected. */
export function useConnection(dsId: string): ConnState | undefined {
  return useStore((s) => s.connections[dsId]);
}

export const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform || navigator.userAgent);
export const modKey = isMac ? "⌘" : "Ctrl+";
