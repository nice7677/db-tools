import { create } from "zustand";

/** What the Data Sources dialog should show when it opens. */
export interface DsDialogRequest {
  /** data source to select */
  selectId?: string;
  /** start with a new, unsaved data source */
  create?: boolean;
}

interface DsDialogState { request: DsDialogRequest | null }

export const useDsDialog = create<DsDialogState>(() => ({ request: null }));

/** Opens "Data Sources and Drivers". */
export function openDataSources(request: DsDialogRequest = {}) {
  useDsDialog.setState({ request });
}

export function closeDataSources() {
  useDsDialog.setState({ request: null });
}
