import { create } from "zustand";

interface GotoState { open: boolean; show(): void; hide(): void; toggle(): void }

/** Whether the Go to Table popup is showing. */
export const useGoto = create<GotoState>((set, get) => ({
  open: false,
  show: () => set({ open: true }),
  hide: () => set({ open: false }),
  toggle: () => set({ open: !get().open }),
}));
