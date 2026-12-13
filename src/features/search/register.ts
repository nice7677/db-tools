// Registers this feature's editor tab in `ext.editorTabs` (see src/extensions.ts).
import { ext } from "../../extensions";
import { SearchTab } from "./SearchTab";

ext.editorTabs.search = SearchTab;
export {};
