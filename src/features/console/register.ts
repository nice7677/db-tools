// Registers this feature's editor tab in `ext.editorTabs` (see src/extensions.ts).
import { ext } from "../../extensions";
import { ConsoleTab } from "./ConsoleTab";

ext.editorTabs.console = ConsoleTab;
export {};
