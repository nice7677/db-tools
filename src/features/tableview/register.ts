// Registers this feature's editor tab in `ext.editorTabs` (see src/extensions.ts).
import { ext } from "../../extensions";
import { TableTab } from "./TableTab";

ext.editorTabs.table = TableTab;
export {};
