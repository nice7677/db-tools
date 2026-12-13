// CONTRACT FILE — how features plug into the shell without editing shared components.
import type { ComponentType } from "react";
import type { Tab, TabKind } from "./tabs";

/**
 * Props of an editor tab component. Tabs stay mounted while hidden (so a console keeps its text,
 * results and scroll position); `active` tells the component whether it is the visible one —
 * use it to skip work while hidden and to re-layout Monaco when shown again.
 */
export interface EditorTabProps { tab: Tab; active: boolean }

export const ext = {
  /** Renderer per tab kind. Register from a feature's `register.ts`, imported in `features/register.ts`. */
  editorTabs: {} as Partial<Record<TabKind, ComponentType<EditorTabProps>>>,
  /** Global dialogs / popups rendered once in the app root. */
  overlays: [] as ComponentType[],
};
