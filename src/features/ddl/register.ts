// Registers this feature's editor tab in `ext.editorTabs` (see src/extensions.ts).
import { ext } from "../../extensions";
import { DdlTab } from "./DdlTab";

ext.editorTabs.ddl = DdlTab;

export {};
