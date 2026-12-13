import { create } from "zustand";

interface ShellState {
  /** the first `loadDataSources()` has finished — before that an unknown data source id is not "removed" yet */
  dataSourcesLoaded: boolean;
}

/** Shell-only state that the app store (a contract file) does not carry. */
export const useShell = create<ShellState>(() => ({ dataSourcesLoaded: false }));
